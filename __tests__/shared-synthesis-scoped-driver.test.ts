/**
 * The scoped synthesis driver (INFRA-6812 R9, PR c3, D6 step 3, design 3.5):
 * `settleSynthesisPartitioners` over fixture partitioners, with stored reads in a
 * real base and prior overlay.
 *
 * - Selection: met partitions plus `candidates`, minus '' and '#domain'; the
 *   partitioner is evaluated once over exactly that selection, with each
 *   partition's stored reads; only the selected partitions' reads, proposals and
 *   pairs are replaced; a pass with nothing selected is settled with no call; an
 *   active pass with no partitioner, or with no current receipt, is left to refuse.
 * - Risk 7.1: the pass's winner at a pair two partitions propose does not depend
 *   on which partitions a run evaluates: it is the fresh merge's winner (the
 *   evaluator run as the base build runs it, first edge at the pair).
 * - An unordered pass (run-order ordinals) that proposes one pair from a re-run
 *   partition and from another refuses with `unordered-synthesis-shared-pair`.
 * - An emit that carries its pass's own order (`order`, priority and tie included)
 *   is stored with that order, at a base build and in a scoped run, so the winner
 *   at a pair is decided by that order, as a settler stores it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { QueryBuilder } from '../src/db/queries';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import {
  DOMAIN_PARTITION, RECEIPT_PARTITION, runSynthPassEvaluator, SYNTH_PASS_BOUNDARY, SYNTH_PASS_RECEIPT,
  type CapturedView, type SynthesisChange, type SynthesisEmit, type SynthPassEvaluator,
} from '../src/resolution/synthesis-pass-evaluators';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import type { ResolutionContext } from '../src/resolution/types';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import { UnprovedOverlayPatch } from '../src/shared/replay-patch-proof';
import { ResolutionDependencyCapture, writeDerivedReads, type DerivedRead } from '../src/shared/resolution-dependencies';
import {
  activeSynthesisPasses, compareSynthesisProposals, partitionerCapture, settleSynthesisPartitioners, synthesisActivityReads,
  SYNTH_PASS_PAIR_KIND,
} from '../src/shared/scoped-synthesis';
import { compareSynthesisProposalOrders, type SynthesisProposal } from '../src/shared/synthesis-proposals';
import type { Edge } from '../src/types';
import { expectedRedTableTest } from './expected-red';

// No test of this file is expected to fail.
expectedRedTableTest({});

const NO_QUERIES = {} as QueryBuilder;
const NO_CONTEXT = {} as ResolutionContext;
const noYield = () => undefined;

/** One proposal of a fixture item: an ordered pass gives its own stable ordinal. */
type Item = { source: string; target: string; ordinal?: number };
interface Fixture {
  pass: string;
  ordered: boolean;
  /** The keys in the pass's order; `item(key)` is what one key proposes now. */
  domain(): string[];
  item(key: string): Item[];
  candidates(change: SynthesisChange): string[];
}
interface Calls {
  partitions: string[];
  priorReads: Record<string, string[]>;
}

const edgeOf = (key: string, { source, target }: Item): Edge =>
  ({ source, target, kind: 'calls', provenance: 'heuristic', metadata: { synthesizedBy: 'fixture', key } });

/** `evaluateAll` is `evaluate` over the domain; each key reads its own file, in its own partition. */
function fixtureEvaluator(fixture: Fixture, calls: Calls[]): SynthPassEvaluator {
  const runKeys = (keys: readonly string[], view: CapturedView, emit: SynthesisEmit) => {
    let ordinal = 0;
    for (const key of keys) {
      view.reads.inPartition(key, () => view.reads.read('source', `${key}.ts`));
      for (const item of fixture.item(key)) {
        emit({ partition: key, source: item.source, target: item.target, edge: edgeOf(key, item), ordered: fixture.ordered,
          ordinal: fixture.ordered ? item.ordinal! : ordinal++ });
      }
    }
  };
  return {
    pass: fixture.pass, boundary: SYNTH_PASS_BOUNDARY, version: 1,
    evaluateAll: async (view, emit) => {
      const keys = view.reads.inPartition(DOMAIN_PARTITION, () => {
        view.reads.read('source-order', '');
        return fixture.domain();
      });
      runKeys(keys, view, emit);
    },
    partitioner: {
      candidates: change => fixture.candidates(change),
      evaluate: async (selection, view, emit) => {
        const partitions = [...selection.partitions].sort();
        calls.push({ partitions, priorReads: Object.fromEntries(partitions.map(partition =>
          [partition, selection.priorReads(partition).map(({ kind, key }) => JSON.stringify([kind, key])).sort()])) });
        runKeys(partitions, view, emit);
      },
    },
  };
}

/** What the base build stores for an evaluator: its captured reads and proposals (`partitionerCapture`). */
async function baseCapture(evaluator: SynthPassEvaluator, keys: readonly string[]): Promise<{ reads: DerivedRead[]; proposals: SynthesisProposal[] }> {
  const reads = new SynthesisReads(evaluator.boundary, evaluator.pass);
  const emits: Parameters<SynthesisEmit>[0][] = [];
  await evaluator.evaluateAll({ reads, ctx: NO_CONTEXT, queries: NO_QUERIES }, emit => { emits.push(emit); }, noYield);
  return partitionerCapture(evaluator, emits, [DOMAIN_PARTITION, ...keys].flatMap(partition => reads.reads(partition)));
}

/** The pass's first edge at a pair as the fresh merge takes it: the evaluator's edges, in the base build's order. */
async function freshWinner(evaluator: SynthPassEvaluator, source: string, target: string): Promise<Edge | undefined> {
  const { edges } = await runSynthPassEvaluator(evaluator, { queries: NO_QUERIES, ctx: NO_CONTEXT, onYield: noYield, capture: false }, true);
  return edges.find(edge => edge.source === source && edge.target === target);
}

const receipt = (pass: string): DerivedRead =>
  ({ boundary: SYNTH_PASS_BOUNDARY, pass, partition: RECEIPT_PARTITION, lookupKind: SYNTH_PASS_RECEIPT, lookupKey: '1', empty: false });
const stored = (pass: string, partition: string, lookupKind: string, lookupKey: string): DerivedRead =>
  ({ boundary: SYNTH_PASS_BOUNDARY, pass, partition, lookupKind, lookupKey, empty: false });

let root: string;
let db: SqliteDatabase;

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

/** A seek over stored proposals by pair; every pair sought is recorded. */
function proposalSeek(proposals: readonly SynthesisProposal[]): { seek(source: string, target: string): SynthesisProposal[]; sought: string[] } {
  const sought: string[] = [];
  return {
    sought,
    seek(source, target) {
      sought.push(JSON.stringify([source, target]));
      return proposals.filter(proposal => proposal.edge.source === source && proposal.edge.target === target);
    },
  };
}

async function settle(evaluators: SynthPassEvaluator[], proposals: readonly SynthesisProposal[], change: SynthesisChange) {
  const prior = priorDerivedReads(db);
  const activity = activeSynthesisPasses(synthesisActivityReads(db, prior), prior, change, { previous: new Set(), next: new Set() }, evaluators);
  const seek = proposalSeek(proposals);
  const result = await settleSynthesisPartitioners({
    queries: NO_QUERIES, context: NO_CONTEXT, prior, seekProposals: seek.seek, change, activity, onYield: noYield,
  }, evaluators);
  return { result, sought: seek.sought.sort() };
}

const winnerOf = (proposals: readonly SynthesisProposal[]) =>
  proposals.reduce<SynthesisProposal | undefined>((first, proposal) => !first || compareSynthesisProposals(proposal, first) < 0 ? proposal : first, undefined)?.edge;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-synthesis-driver-'));
  db = createDatabase(':memory:').db;
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the driver evaluates met partitions plus candidates, never a reserved one, and replaces only those', async () => {
  // Five registry names, read at run time: the fixtures stand in for those passes.
  const [keyedPass, quietPass, plainPass, idlePass, unprovedPass] = SYNTH_PASSES.map(({ name }) => name);
  let edited = false;
  const keyedCalls: Calls[] = [];
  const keyed = fixtureEvaluator({
    pass: keyedPass, ordered: false,
    domain: () => edited ? ['k1', 'k2', 'k3'] : ['k1', 'k2'],
    item: key => ({
      k1: [{ source: 's1', target: edited ? 't9' : 't1' }],
      k2: [{ source: 's2', target: 't2' }],
      k3: edited ? [{ source: 's3', target: 't3' }] : [],
    } as Record<string, Item[]>)[key] ?? [],
    // The changed file k3.ts creates key k3; the fixture also names both reserved partitions.
    candidates: change => [RECEIPT_PARTITION, DOMAIN_PARTITION, ...change.changedFiles.map(file => file.replace(/\.ts$/, ''))
      .filter(key => key === 'k3')],
  }, keyedCalls);
  const quietCalls: Calls[] = [];
  const quiet = fixtureEvaluator({ pass: quietPass, ordered: false, domain: () => ['q1'], item: () => [], candidates: () => [] }, quietCalls);
  const idleCalls: Calls[] = [];
  // idle: no read met; its candidates name i1 only when i1.ts changes.
  const idle = fixtureEvaluator({ pass: idlePass, ordered: false, domain: () => ['i1'], item: () => [],
    candidates: change => change.changedFiles.includes('i1.ts') ? ['i1'] : [] }, idleCalls);
  const unprovedCalls: Calls[] = [];
  const unproved = fixtureEvaluator({ pass: unprovedPass, ordered: false, domain: () => ['u1'], item: () => [], candidates: () => ['u1'] }, unprovedCalls);
  const plain: SynthPassEvaluator = { pass: plainPass, boundary: SYNTH_PASS_BOUNDARY, version: 1, evaluateAll: async () => {} };

  const base = await baseCapture(keyed, ['k1', 'k2']);
  const other: SynthesisProposal = { pass: quietPass, ordinal: 0, edge: edgeOf('other', { source: 's1', target: 't1' }) };
  openPrior([
    receipt(keyedPass), ...base.reads,
    receipt(quietPass), stored(quietPass, DOMAIN_PARTITION, 'source-order', ''),
    receipt(idlePass), stored(idlePass, 'i1', 'source', 'i1.ts'),
    stored(unprovedPass, 'u1', 'source', 'k1.ts'),
    receipt(plainPass), stored(plainPass, '*', 'source', 'k1.ts'),
  ]);

  edited = true;
  // k1.ts changed (met: k1), k3.ts was added (candidate k3; the file inventory meets every '#domain').
  const change: SynthesisChange = {
    changedFiles: ['k1.ts', 'k3.ts'], changedNodes: [],
    touched: [{ kind: 'source', key: 'k1.ts' }, { kind: 'source', key: 'k3.ts' }, { kind: 'source-order', key: '' }],
  };
  const { result, sought } = await settle([keyed, quiet, plain, idle, unproved], [...base.proposals, other], change);

  expect(keyedCalls).toEqual([{ partitions: ['k1', 'k3'], priorReads: {
    k1: [JSON.stringify(['source', 'k1.ts']), JSON.stringify([SYNTH_PASS_PAIR_KIND, JSON.stringify(['s1', 't1'])])].sort(),
    k3: [],
  } }]);
  expect([quietCalls, idleCalls, unprovedCalls]).toEqual([[], [], []]);
  expect(result.settledPasses).toEqual([keyedPass, quietPass]);
  expect(result.work).toEqual({
    [keyedPass]: { partitionsSelected: ['k1', 'k3'], partitionsEvaluated: ['k1', 'k3'], evaluatorCalls: 1 },
    [quietPass]: { partitionsSelected: [], partitionsEvaluated: [], evaluatorCalls: 0 },
  });
  const readsOf = (partition: string) => result.derivedPartitions.find(update => update.partition === partition)?.reads
    .map(read => [read.boundary, read.pass, read.lookupKind, read.lookupKey]).sort();
  expect(result.derivedPartitions.map(({ pass, partition }) => [pass, partition])).toEqual([[keyedPass, 'k1'], [keyedPass, 'k3']]);
  expect(readsOf('k1')).toEqual([[SYNTH_PASS_BOUNDARY, keyedPass, 'source', 'k1.ts'],
    [SYNTH_PASS_BOUNDARY, keyedPass, SYNTH_PASS_PAIR_KIND, JSON.stringify(['s1', 't9'])]]);
  expect(readsOf('k3')).toEqual([[SYNTH_PASS_BOUNDARY, keyedPass, 'source', 'k3.ts'],
    [SYNTH_PASS_BOUNDARY, keyedPass, SYNTH_PASS_PAIR_KIND, JSON.stringify(['s3', 't3'])]]);
  expect(result.proposalReplacements.map(({ pass, partition, proposals }) =>
    [pass, partition, proposals.map(({ edge, order }) => [edge.source, edge.target, order?.partition])])).toEqual([
    [keyedPass, 'k1', [['s1', 't9', 'k1']]],
    [keyedPass, 'k3', [['s3', 't3', 'k3']]],
  ]);
  // The old pair of k1 (now proposed by nobody in the pass) and both new pairs; k2's pair is not sought.
  expect(sought).toEqual([JSON.stringify(['s1', 't1']), JSON.stringify(['s1', 't9']), JSON.stringify(['s3', 't3'])]);
  expect(result.registryUpdates.map(({ source, target, pass, proposals }) =>
    [source, target, pass, proposals.map(({ edge }) => `${edge.source}>${edge.target}`)]).sort()).toEqual([
    ['s1', 't1', keyedPass, []],
    ['s1', 't9', keyedPass, ['s1>t9']],
    ['s3', 't3', keyedPass, ['s3>t3']],
  ]);
});

test('risk 7.1: a pair two partitions propose keeps the fresh merge\'s winner, whichever partition re-runs alone', async () => {
  const [pass] = SYNTH_PASSES.map(({ name }) => name);
  // Domain order k1, k2, k3. k2 and k3 both propose s>t; k3's proposal has the lower
  // stable ordinal, so the fresh merge keeps it though k3 comes last.
  const items: Record<string, Item[]> = {
    k1: [{ source: 'a', target: 'b', ordinal: 1 }],
    k2: [{ source: 's', target: 't', ordinal: 7 }],
    k3: [{ source: 's', target: 't', ordinal: 4 }, { source: 's', target: 'u', ordinal: 9 }],
  };
  const calls: Calls[] = [];
  const evaluator = fixtureEvaluator({ pass, ordered: true, domain: () => ['k1', 'k2', 'k3'], item: key => items[key] ?? [], candidates: () => [] }, calls);
  const base = await baseCapture(evaluator, ['k1', 'k2', 'k3']);
  openPrior([receipt(pass), ...base.reads]);
  const fresh = await freshWinner(evaluator, 's', 't');
  expect(fresh?.metadata?.key, 'the fixture\'s fresh winner is the later partition\'s').toBe('k3');
  for (const key of ['k2', 'k3']) {
    const { result } = await settle([evaluator], base.proposals,
      { changedFiles: [`${key}.ts`], changedNodes: [], touched: [{ kind: 'source', key: `${key}.ts` }] });
    expect(result.work[pass]?.partitionsEvaluated, key).toEqual([key]);
    const update = result.registryUpdates.find(({ source, target }) => source === 's' && target === 't');
    expect(update?.proposals.map(({ edge }) => edge.metadata?.key).sort(), key).toEqual(['k2', 'k3']);
    expect(winnerOf(update!.proposals), `${key} re-run alone`).toEqual(fresh);
  }
});

test('an unordered pass that proposes one pair from a re-run partition and another refuses with a typed reason', async () => {
  const [pass] = SYNTH_PASSES.map(({ name }) => name);
  const evaluator = fixtureEvaluator({
    pass, ordered: false, domain: () => ['k1', 'k2'],
    item: key => [{ source: 's', target: 't' }, ...(key === 'k2' ? [{ source: 's', target: 'v' }] : [])], candidates: () => [],
  }, []);
  const base = await baseCapture(evaluator, ['k1', 'k2']);
  openPrior([receipt(pass), ...base.reads]);
  const refusal = await settle([evaluator], base.proposals, { changedFiles: [], changedNodes: [], touched: [{ kind: 'source', key: 'k2.ts' }] })
    .then(() => undefined, (error: unknown) => error);
  expect(refusal).toBeInstanceOf(UnprovedOverlayPatch);
  expect((refusal as Error).message).toBe(`unordered-synthesis-shared-pair: ${pass}`);
  // Re-running both partitions decides the pair from this run alone.
  const both = await settle([evaluator], base.proposals, { changedFiles: [], changedNodes: [],
    touched: [{ kind: 'source', key: 'k1.ts' }, { kind: 'source', key: 'k2.ts' }] });
  expect(both.result.work[pass]?.partitionsEvaluated).toEqual(['k1', 'k2']);
});

test('an emit with its own order is stored with that order, and a scoped re-run of one partition keeps the fresh winner', async () => {
  const [pass] = SYNTH_PASSES.map(({ name }) => name);
  type Order = NonNullable<SynthesisProposal['order']>;
  // The pass's own order decides each winner: at s>t, k3's priority 0 beats two
  // earlier files; at p>q, k2's tie 'a' beats k1's 'b' at the same priority, file
  // and offset, though k1 comes first in the domain and has the lower order ordinal.
  const items: Record<string, { source: string; target: string; order: Omit<Order, 'partition'> }[]> = {
    k1: [{ source: 's', target: 't', order: { priority: 1, file: 'a.ts', offset: 0, tie: 'c', ordinal: 0 } },
      { source: 'p', target: 'q', order: { priority: 2, file: 'm.ts', offset: 4, tie: 'b', ordinal: 0 } }],
    k2: [{ source: 's', target: 't', order: { priority: 1, file: 'a.ts', offset: 0, tie: 'b', ordinal: 7 } },
      { source: 'p', target: 'q', order: { priority: 2, file: 'm.ts', offset: 4, tie: 'a', ordinal: 3 } }],
    k3: [{ source: 's', target: 't', order: { priority: 0, file: 'z.ts', offset: 9, tie: 'z', ordinal: 9 } }],
  };
  const orderOf = (key: string, i: number): Order => ({ partition: key, ...items[key]![i]!.order });
  const ordersOf = (key: string): Order[] => items[key]!.map((_, i) => orderOf(key, i));
  // Every run emits in the pass's own order; `ordinal` is the place in this run only.
  const run = (keys: Iterable<string>, view: CapturedView, emit: SynthesisEmit) => {
    const proposals = [...keys].flatMap(key => {
      view.reads.inPartition(key, () => view.reads.read('source', `${key}.ts`));
      return items[key]!.map((item, i) => ({ key, item, order: orderOf(key, i) }));
    }).sort((a, b) => compareSynthesisProposalOrders(a.order, b.order));
    for (const [ordinal, { key, item, order }] of proposals.entries()) {
      emit({ partition: key, source: item.source, target: item.target, edge: edgeOf(key, item), ordered: true, ordinal, order });
    }
  };
  const evaluator: SynthPassEvaluator = {
    pass, boundary: SYNTH_PASS_BOUNDARY, version: 1,
    evaluateAll: async (view, emit) => run(Object.keys(items), view, emit),
    partitioner: { candidates: () => [], evaluate: async (selection, view, emit) => run(selection.partitions, view, emit) },
  };
  const base = await baseCapture(evaluator, Object.keys(items));
  const all = Object.keys(items).flatMap(ordersOf);
  // Soft: a dropped order shows here and in the winners below.
  expect.soft(base.proposals.map(({ order }) => order), 'the base stores each emitted order unchanged').toEqual(expect.arrayContaining(all));
  expect.soft(base.proposals).toHaveLength(all.length);
  openPrior([receipt(pass), ...base.reads]);
  const pairs = [['s', 't'], ['p', 'q']] as const;
  const fresh = await Promise.all(pairs.map(([source, target]) => freshWinner(evaluator, source, target)));
  expect(fresh.map(edge => edge?.metadata?.key), 'the fixture\'s fresh winners come from the pass\'s own order').toEqual(['k3', 'k2']);
  for (const key of Object.keys(items)) {
    const { result } = await settle([evaluator], base.proposals,
      { changedFiles: [`${key}.ts`], changedNodes: [], touched: [{ kind: 'source', key: `${key}.ts` }] });
    expect(result.work[pass]?.partitionsEvaluated, key).toEqual([key]);
    const rows = result.proposalReplacements.find(({ partition }) => partition === key)?.proposals ?? [];
    expect.soft(rows.map(({ order }) => order), `${key} re-run alone: the stored rows keep the emitted order`).toEqual(expect.arrayContaining(ordersOf(key)));
    expect.soft(rows).toHaveLength(items[key]!.length);
    for (const [i, [source, target]] of pairs.entries()) {
      const update = result.registryUpdates.find(update => update.source === source && update.target === target);
      const proposals = update?.proposals ?? base.proposals.filter(({ edge }) => edge.source === source && edge.target === target);
      expect(winnerOf(proposals), `${key} re-run alone: winner at ${source}>${target}`).toEqual(fresh[i]);
    }
  }
  // An order names its own emit's partition, and only an ordered emit carries one.
  const emitWith = (order: Order, ordered: boolean) =>
    ({ partition: 'k1', source: 's', target: 't', edge: edgeOf('k1', { source: 's', target: 't' }), ordered, ordinal: 0, order });
  expect(() => partitionerCapture(evaluator, [emitWith({ ...orderOf('k1', 0), partition: 'k2' }, true)], [])).toThrow(/order/);
  expect(() => partitionerCapture(evaluator, [emitWith(orderOf('k1', 0), false)], [])).toThrow(/order/);
});
