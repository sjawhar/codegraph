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
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { DOMAIN_PARTITION, RECEIPT_PARTITION, type SynthesisChange } from '../src/resolution/synthesis-pass-evaluators';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import {
  derivedLookupKindSeek, ResolutionDependencyCapture, writeDerivedReads, type DerivedRead,
} from '../src/shared/resolution-dependencies';
import {
  metSynthesisPartitions, synthesisActivityReads, synthesisSelection, touchedByKind,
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
