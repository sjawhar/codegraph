/**
 * The settler adapter of the scoped synthesis driver (INFRA-6812 R9, PR c3, D6,
 * design 3.5 "Existing settlers"; C3Lead4's decision): a pass whose scoped run
 * keeps its own replacement code declares `SynthPassEvaluator.settler`, and
 * `settleSynthesisPartitioners` dispatches it. Over a real base:
 * - the settler is called only when a stored read of its pass meets the edit or
 *   its `candidates` name something, with the met partitions by boundary; it may
 *   replace more than the met partitions; the driver keeps its counters
 *   (selected = met plus replaced, evaluated = replaced) and its replacements;
 * - a met partition the settler does not replace takes the typed edit-shape exit
 *   `unsettled-synthesis-partition: <pass>`, never a silent keep.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import {
  RECEIPT_PARTITION, SYNTH_PASS_BOUNDARY, SYNTH_PASS_READ_BOUNDARY, SYNTH_PASS_RECEIPT,
  type SynthesisChange, type SynthPassEvaluator,
} from '../src/resolution/synthesis-pass-evaluators';
import type { ResolutionContext } from '../src/resolution/types';
import { priorDerivedReads, publishDerivedPartitions, type DerivedPartitionUpdate } from '../src/shared/replay-derived-dependencies';
import { UnprovedOverlayPatch } from '../src/shared/replay-patch-proof';
import { ResolutionDependencyCapture, writeDerivedReads, type DerivedRead } from '../src/shared/resolution-dependencies';
import { activeSynthesisPasses, settleSynthesisPartitioners, synthesisActivityReads } from '../src/shared/scoped-synthesis';
import { expectedRedTableTest } from './expected-red';

// No test of this file is expected to fail.
expectedRedTableTest({});

const NO_QUERIES = {} as QueryBuilder;
const NO_CONTEXT = {} as ResolutionContext;
const BOUNDARY = 'fixture-settler-v1';
const noYield = () => undefined;

let root: string;
let db: SqliteDatabase;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-settler-adapter-'));
  db = createDatabase(':memory:').db;
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Attach a base holding `reads` and an empty prior overlay. */
function openPrior(reads: DerivedRead[]): void {
  for (const schema of ['base', 'prior_overlay'] as const) {
    const attached = createDatabase(path.join(root, `${schema}.db`)).db;
    const seal = new ResolutionDependencyCapture(attached);
    if (schema === 'base') writeDerivedReads(attached, reads);
    else publishDerivedPartitions(attached, [{ boundary: 'unrelated', pass: 'unrelated', partition: 'x', reads: [] }]);
    seal.seal();
    attached.close();
    db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(path.join(root, `${schema}.db`));
  }
}

const row = (pass: string, boundary: string, partition: string, lookupKind: string, lookupKey: string): DerivedRead =>
  ({ boundary, pass, partition, lookupKind, lookupKey, empty: false });

interface Call { met: Record<string, string[]>; candidates: string[] }

/** A settler over items k1, k2 (each reads its own file) that replaces `replace(met, candidates)`. */
function fixture(pass: string, calls: Call[], replace: (met: string[], candidates: string[]) => string[], candidates: string[] = []): SynthPassEvaluator {
  return {
    pass, boundary: BOUNDARY, version: 1,
    evaluateAll: async () => undefined,
    settler: {
      candidates: () => candidates,
      async settle(input) {
        const met = Object.fromEntries([...input.met].map(([boundary, partitions]) => [boundary, [...partitions].sort()]));
        calls.push({ met, candidates: [...input.candidates].sort() });
        const partitions: DerivedPartitionUpdate[] = replace(met[BOUNDARY] ?? [], [...input.candidates])
          .map(partition => ({ boundary: BOUNDARY, pass, partition, reads: [row(pass, BOUNDARY, partition, 'source', `${partition}.ts`)] }));
        return { derivedPartitions: partitions, proposalReplacements: partitions.map(({ partition }) => ({ pass, partition, proposals: [] })), registryUpdates: [] };
      },
    },
  };
}

function base(pass: string): DerivedRead[] {
  return [
    row(pass, SYNTH_PASS_BOUNDARY, RECEIPT_PARTITION, SYNTH_PASS_RECEIPT, '1'),
    row(pass, SYNTH_PASS_BOUNDARY, RECEIPT_PARTITION, SYNTH_PASS_READ_BOUNDARY, BOUNDARY),
    row(pass, BOUNDARY, 'k1', 'source', 'k1.ts'),
    row(pass, BOUNDARY, 'k2', 'source', 'k2.ts'),
  ];
}

async function settle(evaluator: SynthPassEvaluator, change: SynthesisChange) {
  const prior = priorDerivedReads(db);
  const languages = { previous: new Set<string>(), next: new Set<string>() };
  const activity = activeSynthesisPasses(synthesisActivityReads(db, prior), prior, change, languages, [evaluator]);
  return settleSynthesisPartitioners({
    queries: NO_QUERIES, context: NO_CONTEXT, prior, seekProposals: () => [], change, activity, languages, onYield: noYield,
  }, [evaluator]);
}

const touching = (...files: string[]): SynthesisChange =>
  ({ changedFiles: files, changedNodes: [], touched: files.map(key => ({ kind: 'source', key })) });

test('a settler adapter settles its met partitions and what it grows to, and the driver keeps its counters', async () => {
  // A registry name, read at run time: the fixture stands in for that pass.
  const pass = SYNTH_PASSES[0]!.name;
  openPrior(base(pass));
  const calls: Call[] = [];
  const evaluator = fixture(pass, calls, met => [...met, 'k3']);
  const met = await settle(evaluator, touching('k1.ts'));
  expect(calls).toEqual([{ met: { [BOUNDARY]: ['k1'] }, candidates: [] }]);
  expect(met.settledPasses).toEqual([pass]);
  expect(met.work[pass]).toEqual({ partitionsSelected: ['k1', 'k3'], partitionsEvaluated: ['k1', 'k3'], evaluatorCalls: 1 });
  expect(met.derivedPartitions.map(update => update.partition)).toEqual(['k1', 'k3']);
  expect(met.proposalReplacements.map(replacement => replacement.partition)).toEqual(['k1', 'k3']);

  // No stored read met and no candidate: the settler is not called.
  const quiet = await settle(evaluator, touching('elsewhere.ts'));
  expect(calls).toHaveLength(1);
  expect(quiet.settledPasses).toEqual([]);

  // A candidate alone calls it, with no met partition.
  const born: Call[] = [];
  const created = await settle(fixture(pass, born, (partitions, candidates) => [...partitions, ...candidates], ['k9']), touching('elsewhere.ts'));
  expect(born).toEqual([{ met: {}, candidates: ['k9'] }]);
  expect(created.work[pass]).toEqual({ partitionsSelected: ['k9'], partitionsEvaluated: ['k9'], evaluatorCalls: 1 });
});

test('a met partition the settler adapter does not replace takes the typed exit unsettled-synthesis-partition', async () => {
  const pass = SYNTH_PASSES[0]!.name;
  openPrior(base(pass));
  const calls: Call[] = [];
  // The settler replaces k2 only; the edit meets k1 and k2.
  const skipping = fixture(pass, calls, () => ['k2']);
  const error = await settle(skipping, touching('k1.ts', 'k2.ts')).then(() => undefined, (caught: unknown) => caught);
  expect(calls).toEqual([{ met: { [BOUNDARY]: ['k1', 'k2'] }, candidates: [] }]);
  expect(error).toBeInstanceOf(UnprovedOverlayPatch);
  expect((error as Error).message).toBe(`unsettled-synthesis-partition: ${pass}`);
  // Control: the same settler replacing both met partitions settles.
  const whole = await settle(fixture(pass, [], met => met), touching('k1.ts', 'k2.ts'));
  expect(whole.work[pass]?.partitionsEvaluated).toEqual(['k1', 'k2']);
});
