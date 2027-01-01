/**
 * Synthesis activity by lookup (INFRA-6812 R9, PR c3, D6 step 2 and decision C)
 * and the shared selection a partitioner evaluates (`SynthesisSelection`).
 *
 * - The kind-presence seek (`derivedLookupKindSeek`) answers from one prefix
 *   seek per schema and tells `node` from `node-kind`.
 * - `metSynthesisPartitions` consults every stored kind, reads the base and the
 *   prior overlay minus replaced partitions, never selects '' or '#domain', and
 *   seeks a touched address only when the pass stores its kind: a touched kind the
 *   pass lacks costs its presence seeks and nothing per address.
 * - `synthesisSelection` refuses a reserved or empty selection and returns a
 *   partition's effective stored reads (base, or the prior overlay's replacement).
 * - `activeSynthesisPasses`: a pass with no current receipt is active and
 *   unproved; otherwise it is active when a stored read under its boundaries is
 *   touched. Only a gate read (`language-kind` JSON[l,'file'] in '' under
 *   `SYNTH_PASS_BOUNDARY`) is narrowed to a change of its language's presence; a
 *   `language-kind` read in a pass's own partition, or under its own boundary, is
 *   met whenever its address is touched.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import {
  DOMAIN_PARTITION, RECEIPT_PARTITION, SYNTH_PASS_BOUNDARY, SYNTH_PASS_GATE_KIND, SYNTH_PASS_READ_BOUNDARY, SYNTH_PASS_RECEIPT,
  WHOLE_RUN_PARTITION, type SynthesisChange, type SynthPassEvaluator,
} from '../src/resolution/synthesis-pass-evaluators';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import {
  derivedLookupKindSeek, ResolutionDependencyCapture, writeDerivedReads, type DerivedRead,
} from '../src/shared/resolution-dependencies';
import {
  activeSynthesisPasses, metSynthesisPartitions, synthesisActivityReads, synthesisSelection, touchedByKind,
} from '../src/shared/scoped-synthesis';
import { expectedRedTableTest } from './expected-red';

// No test of this file is expected to fail.
expectedRedTableTest({});

const of = { pass: 'pinned', boundary: 'synthesis-pass-v1' };
const read = (partition: string, lookupKind: string, lookupKey: string): DerivedRead =>
  ({ ...of, partition, lookupKind, lookupKey, empty: false });
const change: SynthesisChange = { changedFiles: [], changedNodes: [], touched: [] };

let root: string;
let db: SqliteDatabase;

/** Base: partitions a, b, '#domain' and ''. Prior overlay: b replaced by nothing, c added. */
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-synthesis-activity-'));
  const base = createDatabase(path.join(root, 'base.db')).db;
  const prior = createDatabase(path.join(root, 'prior.db')).db;
  try {
    const sealBase = new ResolutionDependencyCapture(base);
    writeDerivedReads(base, [
      read('a', 'source', 'a.ts'), read('a', 'node', 'n1'),
      read('b', 'name', 'Foo'),
      read(DOMAIN_PARTITION, 'source-order', ''),
      read(RECEIPT_PARTITION, 'language-kind', '["go","file"]'),
      { ...read('a', 'source', 'a.ts'), pass: 'other' },
    ]);
    sealBase.seal();
    const sealPrior = new ResolutionDependencyCapture(prior);
    publishDerivedPartitions(prior, [
      { ...of, partition: 'b', reads: [] },
      { ...of, partition: 'c', reads: [read('c', 'name', 'Bar')] },
    ]);
    sealPrior.seal();
  } finally {
    prior.close();
    base.close();
  }
  db = createDatabase(':memory:').db;
  db.prepare('ATTACH DATABASE ? AS base').run(path.join(root, 'base.db'));
  db.prepare('ATTACH DATABASE ? AS prior_overlay').run(path.join(root, 'prior.db'));
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the kind-presence seek finds a stored kind in its schema only, and tells node from node-kind', () => {
  const base = derivedLookupKindSeek(db, 'base');
  const overlay = derivedLookupKindSeek(db, 'prior_overlay');
  expect([base(of.boundary, of.pass, 'node'), base(of.boundary, of.pass, 'name'), overlay(of.boundary, of.pass, 'name')])
    .toEqual([true, true, true]);
  expect([base(of.boundary, of.pass, 'node-kind'), base(of.boundary, of.pass, 'nod'), overlay(of.boundary, of.pass, 'node'),
    base(of.boundary, 'pinne', 'node'), base('synthesis-pass-v', of.pass, 'node')]).toEqual([false, false, false, false, false]);
});

test('activity selects the touched partitions of the effective reads, never a reserved one', () => {
  const reads = synthesisActivityReads(db, priorDerivedReads(db));
  const touched = touchedByKind([
    { kind: 'source', key: 'a.ts' }, { kind: 'name', key: 'Foo' }, { kind: 'name', key: 'Bar' },
    { kind: 'source-order', key: '' }, { kind: 'language-kind', key: '["go","file"]' },
  ]);
  const { met, partitions } = metSynthesisPartitions(reads, of, touched);
  // b's base read of Foo is replaced by nothing; c is the prior overlay's.
  expect({ met, partitions: [...partitions].sort() }).toEqual({ met: true, partitions: ['a', 'c'] });

  const reserved = metSynthesisPartitions(synthesisActivityReads(db), of,
    touchedByKind([{ kind: 'source-order', key: '' }, { kind: 'language-kind', key: '["go","file"]' }]));
  expect({ met: reserved.met, partitions: [...reserved.partitions] }).toEqual({ met: true, partitions: [] });

  const untouched = metSynthesisPartitions(synthesisActivityReads(db), of, touchedByKind([{ kind: 'source', key: 'b.ts' }]));
  expect({ met: untouched.met, partitions: [...untouched.partitions] }).toEqual({ met: false, partitions: [] });
});

test('activity seeks a touched address only when the pass stores its kind', () => {
  const keys = Array.from({ length: 50 }, (_, i) => `n${i + 2}`);
  // Each presence check: the prior overlay, then the base when the overlay lacks the kind.
  // Each address: one seek per schema.
  const count = (touched: { kind: string; key: string }[]) => {
    const reads = synthesisActivityReads(db);
    const result = metSynthesisPartitions(reads, of, touchedByKind(touched));
    return { seeks: reads.work.activitySeeks, partitions: [...result.partitions].sort() };
  };
  // `node` is stored (partition a): a presence check (2) and 50 addresses (100).
  expect(count(keys.map(key => ({ kind: 'node', key })))).toEqual({ seeks: 102, partitions: [] });
  // `node-kind` is not stored: its presence check, and no address seek.
  expect(count(keys.map(key => ({ kind: 'node-kind', key })))).toEqual({ seeks: 2, partitions: [] });
  // `name` is in the prior overlay (c): one presence seek, then its address.
  expect(count([{ kind: 'name', key: 'Bar' }])).toEqual({ seeks: 3, partitions: ['c'] });
});

test('the shared selection holds the selected partitions and each partition\'s effective stored reads', () => {
  const prior = priorDerivedReads(db);
  const selection = synthesisSelection(prior, of, ['a', 'c'], change);
  expect([...selection.partitions].sort()).toEqual(['a', 'c']);
  expect(selection.change).toBe(change);
  expect([...selection.priorReads('a')].sort((x, y) => x.kind.localeCompare(y.kind)))
    .toEqual([{ kind: 'node', key: 'n1' }, { kind: 'source', key: 'a.ts' }]);
  expect(selection.priorReads('b')).toEqual([]);
  expect(selection.priorReads('c')).toEqual([{ kind: 'name', key: 'Bar' }]);
  expect(selection.priorReads(DOMAIN_PARTITION)).toEqual([{ kind: 'source-order', key: '' }]);

  expect(() => synthesisSelection(prior, of, ['a', DOMAIN_PARTITION], change)).toThrow(/reserved partition/);
  expect(() => synthesisSelection(prior, of, [RECEIPT_PARTITION], change)).toThrow(/reserved partition/);
  expect(() => synthesisSelection(prior, of, [], change)).toThrow(/at least one partition/);
});

test('a pass is active by lookup: no current receipt, or a touched read under a boundary its receipt lists; only a gate read waits for a presence change', () => {
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-synthesis-activity-receipts-'));
  const receipt = (pass: string, lookupKind: string, lookupKey: string, empty = false): DerivedRead =>
    ({ boundary: SYNTH_PASS_BOUNDARY, pass, partition: RECEIPT_PARTITION, lookupKind, lookupKey, empty });
  const own = (pass: string, partition: string, lookupKind: string, lookupKey: string): DerivedRead =>
    ({ boundary: 'own-boundary', pass, partition, lookupKind, lookupKey, empty: false });
  const stale = { ...own('unlisted', 'x', 'source', 'a.ts'), boundary: 'not-listed' };
  const db2 = createDatabase(':memory:').db;
  try {
    for (const schema of ['base', 'prior_overlay'] as const) {
      const attached = createDatabase(path.join(root2, `${schema}.db`)).db;
      const seal = new ResolutionDependencyCapture(attached);
      if (schema === 'base') {
        writeDerivedReads(attached, [
          // owned: reads under its own boundary, listed by its receipt; gated on go, present.
          receipt('owned', SYNTH_PASS_RECEIPT, '1'), receipt('owned', SYNTH_PASS_READ_BOUNDARY, 'own-boundary'),
          receipt('owned', SYNTH_PASS_GATE_KIND, '["go","file"]'), own('owned', 'a', 'source', 'a.ts'),
          // gated: gated out (kotlin absent); no other read.
          receipt('gated', SYNTH_PASS_RECEIPT, '1'), receipt('gated', SYNTH_PASS_GATE_KIND, '["kotlin","file"]', true),
          // unlisted: its read's boundary is not in its receipt.
          receipt('unlisted', SYNTH_PASS_RECEIPT, '1'), stale,
          // old: a receipt of another version. missing: no receipt.
          receipt('old', SYNTH_PASS_RECEIPT, '0'),
          // decorated: its run asked hasDecoratedFunction('rust', ...), a language-kind
          // read of another kind in its own partition; rust stays present.
          receipt('decorated', SYNTH_PASS_RECEIPT, '1'), receipt('decorated', SYNTH_PASS_GATE_KIND, '["rust","file"]'),
          { ...receipt('decorated', SYNTH_PASS_GATE_KIND, '["rust","function"]'), partition: WHOLE_RUN_PARTITION },
          // enumerates: its run read the Go files, JSON[l,'file'] in its own partition.
          receipt('enumerates', SYNTH_PASS_RECEIPT, '1'),
          { ...receipt('enumerates', SYNTH_PASS_GATE_KIND, '["go","file"]'), partition: WHOLE_RUN_PARTITION },
          // ownGate: JSON[l,'file'] in '' under its own boundary, which its receipt lists.
          receipt('ownGate', SYNTH_PASS_RECEIPT, '1'), receipt('ownGate', SYNTH_PASS_READ_BOUNDARY, 'own-boundary'),
          own('ownGate', RECEIPT_PARTITION, SYNTH_PASS_GATE_KIND, '["go","file"]'),
        ]);
      }
      seal.seal();
      attached.close();
      db2.prepare(`ATTACH DATABASE ? AS ${schema}`).run(path.join(root2, `${schema}.db`));
    }
    const evaluators = ['owned', 'gated', 'unlisted', 'old', 'missing', 'decorated', 'enumerates', 'ownGate'].map(pass =>
      ({ pass, boundary: SYNTH_PASS_BOUNDARY, version: 1, evaluateAll: async () => {} }) satisfies SynthPassEvaluator);
    const prior = priorDerivedReads(db2);
    const run = (touched: { kind: string; key: string }[], previous: string[], next: string[]) => Object.fromEntries(
      [...activeSynthesisPasses(synthesisActivityReads(db2, prior), prior, { ...change, touched },
        { previous: new Set(previous), next: new Set(next) }, evaluators)]
        .map(([pass, { active, unproved, met }]) => [pass, { active, unproved, met: [...met].sort() }]));
    const inactive = { active: false, unproved: false, met: [] };
    const unproved = { active: true, unproved: true, met: [] };
    const idle = { owned: inactive, gated: inactive, unlisted: inactive, old: unproved, missing: unproved,
      decorated: inactive, enumerates: inactive, ownGate: inactive };
    // A Go file node changed: the gate address is touched, no language appeared or left.
    // The gate reads in '' stay quiet; the Go-file reads in a pass's own partition, or
    // under its own boundary, are met.
    expect(run([{ kind: 'source', key: 'b.ts' }, { kind: SYNTH_PASS_GATE_KIND, key: '["go","file"]' }], ['go'], ['go']))
      .toEqual({ ...idle, enumerates: { active: true, unproved: false, met: [WHOLE_RUN_PARTITION] },
        ownGate: { active: true, unproved: false, met: [] } });
    expect(run([{ kind: 'source', key: 'a.ts' }], ['go'], ['go']))
      .toEqual({ ...idle, owned: { active: true, unproved: false, met: ['a'] } });
    // The first Kotlin file: the gated pass's gate read meets the edit, with no partition to select.
    expect(run([{ kind: SYNTH_PASS_GATE_KIND, key: '["kotlin","file"]' }], ['go'], ['go', 'kotlin']))
      .toEqual({ ...idle, gated: { active: true, unproved: false, met: [] } });
    // A Rust function gains a decorator: rust stays present, the in-run read is met.
    expect(run([{ kind: SYNTH_PASS_GATE_KIND, key: '["rust","function"]' }, { kind: SYNTH_PASS_GATE_KIND, key: '["rust","file"]' }],
      ['go', 'rust'], ['go', 'rust']))
      .toEqual({ ...idle, decorated: { active: true, unproved: false, met: [WHOLE_RUN_PARTITION] } });
    // The last Go file leaves: owned's gate read in '' meets the edit (its language's presence changed).
    expect(run([{ kind: SYNTH_PASS_GATE_KIND, key: '["go","file"]' }], ['go'], []))
      .toEqual({ ...idle, owned: { active: true, unproved: false, met: [] },
        enumerates: { active: true, unproved: false, met: [WHOLE_RUN_PARTITION] }, ownGate: { active: true, unproved: false, met: [] } });
  } finally {
    db2.close();
    fs.rmSync(root2, { recursive: true, force: true });
  }
});
