/**
 * Whole-population reads in each c4 evaluator's scoped run (INFRA-6812 R9, D6,
 * PR c4; design rules 2-4). A read made by `partitioner.evaluate` or
 * `partitioner.candidates` outside every partition is neither recorded nor
 * refused, so a capture test cannot see a scoped run that enumerates a kind, a
 * language or the file set; the counter in tail-synthesis/whole-scans.ts does,
 * on every `TAIL_EVALUATORS` entry. One row per pass on the c4 side of
 * `synthPassSplit` (read at run time): fresh indexes of the pass's fixture and
 * of its one-file meeting edit, the base's stored reads from `evaluateAll`, then
 * `candidates` and `evaluate` of the partitions a scoped sync would run (the
 * candidates, and the base keys whose stored reads name a changed file, node id
 * or node name). The row fails unless the count is zero. The control test plants
 * reads in an evaluator of its own and shows the counter can fail.
 */
import { expect } from 'vitest';
import type { CapturedView, SynthesisChange, SynthesisSelection } from '../src/resolution/synthesis-pass-evaluators';
import { TAIL_SYNTH_PASS_BOUNDARY, TAIL_SYNTH_PASS_VERSION, type PartitionedEvaluator } from '../src/resolution/tail-synthesis/partitioned';
import { countingWholeScans, takeTailWholeScans } from '../src/resolution/tail-synthesis/whole-scans';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';
import { synthPassSplit } from './shared-synthesis-pass-fixtures';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import {
  applyEdit,
  capturingView,
  domainKeys,
  evaluateAllCaptured,
  evaluateCaptured,
  fixtureIndex,
  indexChange,
  tailEvaluator,
  UNRELATED,
  type Files,
} from './tail-synthesis-harness';

const ROW_MS = 120_000;

/** A row's check: throws with the sites when the scoped run read a whole population. */
function assertNoWholeScans(pass: string, scans: Readonly<Record<string, number>>): void {
  if (Object.keys(scans).length > 0) throw new Error(`whole-population scans in ${pass}'s scoped run: ${JSON.stringify(scans)}`);
}

const MANIFEST_EDIT_ROW = 'whole scans: arkuiEmitter (manifest edit)';

const EXPECTED_RED: ExpectedRedTable = {
  // A table pass's `evaluate` rebuilds its table from the whole domain with no
  // partition active (partitioned.ts partitionedTableEvaluator); it waits on the
  // posting-kind ruling, which gives per-key lookups in place of the table.
  'whole scans: vueEdges': {
    pr: 'c4',
    reason: /^whole-population scans in vueEdges's scoped run: \{"evaluate iterateNodesByKind node-kind \[component\]":1\}$/,
  },
  'whole scans: testRequestEdges': {
    pr: 'c4',
    reason: /^whole-population scans in testRequestEdges's scoped run: \{"evaluate getNodesByKind node-kind \[route\]":1\}$/,
  },
  'whole scans: svelteKitPageEdges': {
    pr: 'c4',
    reason: /^whole-population scans in svelteKitPageEdges's scoped run: \{"evaluate getNodesByKind node-kind \[route\]":1\}$/,
  },
  'whole scans: svelteKitLinkEdges': {
    pr: 'c4',
    reason: /^whole-population scans in svelteKitLinkEdges's scoped run: \{"evaluate getNodesByKind node-kind \[route\]":1\}$/,
  },
  // A workspace manifest edit reads every `.ets` file in `candidates`
  // (channel.ts arkuiEmitterManifestCandidates); it waits on the `workspace-dir` kind.
  [MANIFEST_EDIT_ROW]: {
    pr: 'c4',
    reason: /^whole-population scans in arkuiEmitter's scoped run: \{"candidates getAllFiles source-order \[\]":1\}$/,
  },
  // The activation gate still checks Rust decorators across the language's functions.
  'whole scans: tauriEdges': {
    pr: 'c4',
    reason: /^whole-population scans in tauriEdges's scoped run: \{"candidates hasDecoratedFunction language-kind \[\[\\"rust\\",\\"function\\"\]\]":1,"evaluate hasDecoratedFunction language-kind \[\[\\"rust\\",\\"function\\"\]\]":1\}$/,
  },
};

const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

/** What a scoped sync finds of the edit in a stored read's key: the changed files, and each changed node's id and names. */
function changedKeys(change: SynthesisChange): Set<string> {
  const keys = new Set<string>(change.changedFiles);
  for (const node of change.changedNodes) {
    keys.add(node.id).add(node.name).add(node.name.toLowerCase()).add(node.qualifiedName);
    keys.add(JSON.stringify([node.filePath, node.name]));
  }
  return keys;
}

/**
 * The whole-population reads of `pass`'s scoped run over its fixture and a
 * one-file edit, by site. A run whose edit selects no partition and that read
 * no whole population is UNKNOWN (evaluate never ran): it throws.
 */
async function scopedWholeScans(pass: string, files: Files, edit: Files): Promise<Record<string, number>> {
  const edited = Object.keys(edit);
  if (edited.length !== 1) throw new Error(`${pass}: the edit must change exactly one file, not ${JSON.stringify(edited)}`);
  const evaluator = tailEvaluator(pass);
  const baseFiles: Files = { ...files, ...UNRELATED };
  const base = await fixtureIndex(applyEdit(baseFiles, {}));
  try {
    const after = await fixtureIndex(applyEdit(baseFiles, edit));
    try {
      const change = indexChange(base, after);
      const stored = await evaluateAllCaptured(evaluator, base);
      const keys = domainKeys(evaluator, base);
      takeTailWholeScans();
      const selection = new Set(evaluator.partitioner.candidates(change, capturingView(after, pass)));
      const named = changedKeys(change);
      for (const key of keys) {
        if (stored.reads.reads(key).some((read) => named.has(read.lookupKey))) selection.add(key);
      }
      if (selection.size > 0) await evaluateCaptured(evaluator, after, [...selection], { reads: stored.reads, change });
      const scans = takeTailWholeScans()[pass] ?? {};
      if (selection.size === 0 && Object.keys(scans).length === 0) {
        throw new Error(`UNKNOWN: ${pass}'s edit of ${edited[0]} selects no partition, so evaluate did not run`);
      }
      return scans;
    } finally {
      after.close();
    }
  } finally {
    base.close();
  }
}

for (const pass of synthPassSplit().c4) {
  test(`whole scans: ${pass}`, async () => {
    const fixture = TAIL_PASS_FIXTURES[pass];
    if (!fixture) throw new Error(`no TAIL_PASS_FIXTURES entry for ${pass}`);
    assertNoWholeScans(pass, await scopedWholeScans(pass, fixture.files, fixture.meetingEdit));
  }, ROW_MS);
}

test(MANIFEST_EDIT_ROW, async () => {
  // A workspace manifest added beside the fixture's bus.
  const fixture = TAIL_PASS_FIXTURES.arkuiEmitter!;
  assertNoWholeScans('arkuiEmitter', await scopedWholeScans('arkuiEmitter', fixture.files, {
    'oh-package.json5': '{\n  "name": "entry",\n  "dependencies": {}\n}\n',
  }));
}, ROW_MS);

/** An evaluator whose partitioner runs `reads` in `candidates` and `evaluate`, counted. */
function plantedEvaluator(pass: string, reads: (view: CapturedView) => void): PartitionedEvaluator {
  return countingWholeScans<PartitionedEvaluator>({
    pass,
    boundary: TAIL_SYNTH_PASS_BOUNDARY,
    version: TAIL_SYNTH_PASS_VERSION,
    domain: () => [],
    evaluateAll: async () => {},
    partitioner: {
      candidates: (_change, view) => {
        reads(view);
        return [];
      },
      evaluate: async (_selection, view) => reads(view),
    },
  });
}

test('whole scans: the counter counts a population read outside every partition, and no read inside one or keyed', async () => {
  const index = await fixtureIndex({ 'src/a.py': 'def alpha():\n    return 1\n' });
  try {
    const change: SynthesisChange = { changedFiles: [], changedNodes: [], touched: [] };
    const selection: SynthesisSelection = { partitions: new Set(['k']), change, priorReads: () => [] };
    const run = async (evaluator: PartitionedEvaluator) => {
      const view = capturingView(index, evaluator.pass);
      evaluator.partitioner.candidates(change, view);
      await evaluator.partitioner.evaluate(selection, view, () => {}, async () => {});
      return view.reads;
    };
    takeTailWholeScans();

    // Outside every partition: a kind, the file set (context) and an unmapped scan each count once per call.
    const outside = plantedEvaluator('plantedOutside', (view) => {
      expect(view.queries.getNodesByKind('function').length).toBeGreaterThan(0);
      expect(view.ctx.getAllFiles().length).toBeGreaterThan(0);
      view.queries.getAllNodes();
    });
    await run(outside);
    const counted = takeTailWholeScans();
    expect(counted).toEqual({
      plantedOutside: {
        'candidates getNodesByKind node-kind [function]': 1,
        'candidates getAllFiles source-order []': 1,
        'candidates getAllNodes whole-scan []': 1,
        'evaluate getNodesByKind node-kind [function]': 1,
        'evaluate getAllFiles source-order []': 1,
        'evaluate getAllNodes whole-scan []': 1,
      },
    });
    expect(() => assertNoWholeScans('plantedOutside', counted.plantedOutside ?? {}))
      .toThrow(/^whole-population scans in plantedOutside's scoped run: \{"candidates getNodesByKind node-kind \[function\]":1,/);

    // The same reads inside a partition, and keyed reads outside: none counts, and the partition recorded its reads.
    const quiet = plantedEvaluator('plantedQuiet', (view) => {
      view.reads.inPartition('k', () => {
        view.queries.getNodesByKind('function');
        view.ctx.getAllFiles();
      });
      expect(view.queries.getNodesByName('alpha').length).toBe(1);
      expect(view.ctx.getNodesByName('alpha').length).toBe(1);
    });
    const reads = await run(quiet);
    const none = takeTailWholeScans();
    expect(none).toEqual({});
    expect(() => assertNoWholeScans('plantedQuiet', none.plantedQuiet ?? {})).not.toThrow();
    expect(reads.reads('k').map((read) => [read.lookupKind, read.lookupKey])).toEqual(expect.arrayContaining([
      ['node-kind', 'function'], ['source-order', ''],
    ]));
  } finally {
    index.close();
  }
}, ROW_MS);
