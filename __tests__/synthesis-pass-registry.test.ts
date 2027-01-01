/**
 * The synthesis pass evaluator registry (INFRA-6812 R9, PR c3, design section 3.1).
 *
 * - One evaluator per `SYNTH_PASSES` entry, in registry order.
 * - A pass named both in `TAIL_EVALUATORS` (c4) and among c3's own evaluators is
 *   an error when the registry is built; a tail entry for any other pass takes
 *   that pass's place (the control: the check does not refuse every tail entry).
 * - The default evaluator records a pass's reads in one partition, including the
 *   reads it makes after an `await`, and proposes the pass's edges in run order.
 * - An evaluator with a partitioner stores its base capture as a scoped run
 *   stores it (`partitionerCapture`): each proposal ordered by its partition, and
 *   one pair read per partition and pair.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { SYNTH_PASSES, type SynthPassDef } from '../src/resolution/callback-synthesizer';
// A namespace import, so this file loads at a head without the registry and its tests fail for that reason.
import * as evaluators from '../src/resolution/synthesis-pass-evaluators';
import { SYNTH_PASS_PAIR_KIND } from '../src/shared/scoped-synthesis';
import type { ResolutionContext } from '../src/resolution/types';
import type { Edge } from '../src/types';

function registryExists(): void {
  expect(typeof evaluators.buildSynthPassEvaluators, 'the evaluator registry exists').toBe('function');
}

test('the registry holds one evaluator per SYNTH_PASSES entry, in registry order', () => {
  registryExists();
  expect(evaluators.synthPassEvaluators().map(evaluator => evaluator.pass)).toEqual(SYNTH_PASSES.map(pass => pass.name));
});

test('a pass named both in TAIL_EVALUATORS and among c3\'s own evaluators fails the registry build', () => {
  registryExists();
  const own = evaluators.ownSynthPassCaptures();
  const ownNames = Object.keys(own);
  const others = SYNTH_PASSES.filter(pass => !ownNames.includes(pass.name));
  // Both kinds of pass exist, or one half of this test says nothing.
  expect(ownNames.length, 'passes with their own capture').toBeGreaterThan(0);
  expect(others.length, 'passes without their own capture').toBeGreaterThan(0);
  const stand = (pass: string) => ({ ...evaluators.defaultSynthPassEvaluator(SYNTH_PASSES.find(p => p.name === pass)!) });
  const clash = ownNames[0]!;
  expect(() => evaluators.buildSynthPassEvaluators(SYNTH_PASSES, own, { [clash]: stand(clash) }))
    .toThrow(new RegExp(`${clash} named both in TAIL_EVALUATORS`));
  // Control: a tail entry for a pass with no own capture replaces its default evaluator.
  const free = others[0]!.name;
  const replacement = stand(free);
  const built = evaluators.buildSynthPassEvaluators(SYNTH_PASSES, own, { [free]: replacement });
  expect(built.map(evaluator => evaluator.pass)).toEqual(SYNTH_PASSES.map(pass => pass.name));
  expect(built[SYNTH_PASSES.findIndex(pass => pass.name === free)]).toBe(replacement);
  // A tail entry for no registry pass, or holding another pass's evaluator, also fails.
  expect(() => evaluators.buildSynthPassEvaluators(SYNTH_PASSES, own, { 'no-such-pass': stand(free) })).toThrow(/not in SYNTH_PASSES/);
  expect(() => evaluators.buildSynthPassEvaluators(SYNTH_PASSES, own, { [others[1]!.name]: stand(free) }))
    .toThrow(/another pass's evaluator/);
  // A partitioned evaluator (a settler that became a partitioner) is a c3 evaluator too.
  const partitioned = evaluators.partitionedSynthPassEvaluators();
  const [part] = Object.keys(partitioned);
  expect(part, 'a partitioned c3 evaluator').toBeDefined();
  expect(() => evaluators.buildSynthPassEvaluators(SYNTH_PASSES, own, { [part!]: stand(part!) }, partitioned))
    .toThrow(new RegExp(`${part} named both in TAIL_EVALUATORS`));
  expect(evaluators.buildSynthPassEvaluators(SYNTH_PASSES, own, {}, partitioned)[SYNTH_PASSES.findIndex(pass => pass.name === part)])
    .toBe(partitioned[part!]);
});

test('the default evaluator records the whole run\'s reads in one partition and proposes its edges in run order', async () => {
  registryExists();
  const edges: Edge[] = [
    { source: 'b', target: 'a', kind: 'calls' },
    { source: 'a', target: 'b', kind: 'calls' },
  ];
  const planted: SynthPassDef = {
    name: 'plantedPass',
    gate: () => true,
    run: async (_queries, ctx, onYield) => {
      ctx.getNodesByName('before');
      await onYield();
      ctx.readFile('after.ts');
      return edges;
    },
  };
  const ctx = {
    getNodesByName: () => [],
    readFile: () => 'text',
  } as unknown as ResolutionContext;
  const evaluator = evaluators.defaultSynthPassEvaluator(planted);
  // The planted pass reads no QueryBuilder; an empty object stands in for one behind the capture facade.
  const environment = { queries: {} as never, ctx, onYield: async () => undefined };
  const captured = await evaluators.runSynthPassEvaluator(evaluator, { ...environment, capture: true }, true);
  expect(captured.edges).toEqual(edges);
  expect(captured.capture?.proposals).toEqual(edges.map(edge => ({ edge })));
  expect(captured.capture?.reads.map(read => [read.boundary, read.pass, read.partition, read.lookupKind, read.lookupKey, read.empty]))
    .toEqual([
      [evaluator.boundary, 'plantedPass', evaluators.WHOLE_RUN_PARTITION, 'name', 'before', true],
      [evaluator.boundary, 'plantedPass', evaluators.WHOLE_RUN_PARTITION, 'source', 'after.ts', false],
    ]);
  const plain = await evaluators.runSynthPassEvaluator(evaluator, { ...environment, capture: false }, true);
  expect(plain).toEqual({ edges });
  // A closed gate runs nothing; with capture it still leaves an empty capture for the seal.
  expect(await evaluators.runSynthPassEvaluator(evaluator, { ...environment, capture: true }, false))
    .toEqual({ edges: [], capture: { reads: [], proposals: [] } });
});

test('a gate\'s reads are the languages it asked, up to the first present one of each call', () => {
  registryExists();
  const gate = { gate: (has: (...ls: string[]) => boolean) => has('rust') && has('vue', 'typescript', 'go') };
  expect(evaluators.recordSynthPassGate(gate, new Set(['typescript', 'rust', 'go'])))
    .toEqual({ open: true, asked: [['rust', true], ['vue', false], ['typescript', true]] });
  expect(evaluators.recordSynthPassGate(gate, new Set(['typescript'])))
    .toEqual({ open: false, asked: [['rust', false]] });
});

test('an evaluator with a partitioner stores each proposal ordered by its partition, with one pair read per partition and pair', async () => {
  registryExists();
  const edge = (source: string, target: string): Edge => ({ source, target, kind: 'calls' });
  // Two partitions; the pair (a, b) is proposed in both and twice in one of them. Emit order is not ordinal order.
  const emits = [
    { partition: 'p2', edge: edge('a', 'b'), ordinal: 2 },
    { partition: 'p1', edge: edge('a', 'b'), ordinal: 0 },
    { partition: 'p1', edge: edge('c', 'd'), ordinal: 1 },
    { partition: 'p1', edge: edge('a', 'b'), ordinal: 3 },
  ];
  const base = evaluators.defaultSynthPassEvaluator({ name: 'plantedPartitioned', gate: () => true, run: async () => [] });
  const partitioned: evaluators.SynthPassEvaluator = {
    ...base,
    evaluateAll: async (view, emit) => {
      for (const { partition, edge: e, ordinal } of emits) {
        view.reads.inPartition(partition, () => view.ctx.readFile(`${partition}.ts`));
        emit({ partition, source: e.source, target: e.target, edge: e, ordered: true, ordinal });
      }
    },
    partitioner: { candidates: () => [], evaluate: async () => undefined },
  };
  const ctx = { readFile: () => 'text' } as unknown as ResolutionContext;
  const environment = { queries: {} as never, ctx, onYield: async () => undefined };
  const run = await evaluators.runSynthPassEvaluator(partitioned, { ...environment, capture: true }, true);
  const byOrdinal = [...emits].sort((a, b) => a.ordinal - b.ordinal);
  expect(run.edges).toEqual(byOrdinal.map(e => e.edge));
  expect(run.capture?.proposals).toEqual(byOrdinal.map(e => ({
    edge: e.edge, order: { partition: e.partition, file: '', offset: 0, ordinal: e.ordinal },
  })));
  const reads = (run.capture?.reads ?? []).map(read => [read.partition, read.lookupKind, read.lookupKey]);
  expect(reads.filter(([, kind]) => kind === SYNTH_PASS_PAIR_KIND).sort()).toEqual([
    ['p1', SYNTH_PASS_PAIR_KIND, JSON.stringify(['a', 'b'])],
    ['p1', SYNTH_PASS_PAIR_KIND, JSON.stringify(['c', 'd'])],
    ['p2', SYNTH_PASS_PAIR_KIND, JSON.stringify(['a', 'b'])],
  ]);
  // The evaluator's own reads are kept beside the pair reads.
  expect(reads.filter(([, kind]) => kind === 'source').sort()).toEqual([['p1', 'source', 'p1.ts'], ['p2', 'source', 'p2.ts']]);
  // Control: the same evaluator with no partitioner keeps the default capture, proposals with no order.
  const { partitioner: _partitioner, ...plain } = partitioned;
  const unpartitioned = await evaluators.runSynthPassEvaluator(plain, { ...environment, capture: true }, true);
  expect(unpartitioned.capture?.proposals).toEqual(byOrdinal.map(e => ({ edge: e.edge })));
});

test('the pass boundary, default version and receipt and domain partitions live in a module that imports nothing, re-exported by the registry', async () => {
  // c4's tail evaluators load inside the TAIL_EVALUATORS import cycle, where a constant of a module still loading reads undefined.
  const file = path.join(__dirname, '..', 'src', 'resolution', 'synthesis-pass-constants.ts');
  expect(fs.existsSync(file), 'src/resolution/synthesis-pass-constants.ts exists').toBe(true);
  expect(fs.readFileSync(file, 'utf8')).not.toMatch(/^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b)|\brequire\(/m);
  // A path the transform cannot resolve ahead, so a head without the module fails the assertion above, not the file's load.
  const constants = await import(file) as Record<string, unknown>;
  const names = ['SYNTH_PASS_BOUNDARY', 'DEFAULT_SYNTH_PASS_VERSION', 'RECEIPT_PARTITION', 'DOMAIN_PARTITION'] as const;
  expect(names.map(name => constants[name])).toEqual(['synthesis-pass-v1', 1, '', '#domain']);
  expect(names.map(name => (evaluators as Record<string, unknown>)[name])).toEqual(names.map(name => constants[name]));
});
