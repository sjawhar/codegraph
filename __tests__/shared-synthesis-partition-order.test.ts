/**
 * A partitioned synthesis pass's published edge positions (INFRA-6812 R9, PR c3; c4's finding in Job
 * c4-c5i-fix1). The keyed overlay orders a synthesized edge by its stored order. A partitioned pass's
 * default order is its partition and its ordinal within that partition, and the position key holds the
 * partition, so a scoped re-run of one partition gives each edge the position the fresh index gives it:
 * the fresh run takes a partitioned pass's partitions in byte order.
 *
 * The row replaces one registry pass's evaluator with a fixture partitioner: one partition per file
 * under `p/`, whose first function proposes a `calls` edge to each later function of the file. The full
 * run visits the files in reverse byte order, with one run-counter ordinal, and the last two edges of a
 * file come from one site (one emit ordinal). The edit re-runs `p/a.ts`, the partition the full run
 * visits last, so a run-counter ordinal restarts at 0 in the scoped run.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import * as passEvaluators from '../src/resolution/synthesis-pass-evaluators';
import { DOMAIN_PARTITION, SYNTH_PASS_BOUNDARY, type CapturedView, type SynthesisEmit, type SynthPassEvaluator } from '../src/resolution/synthesis-pass-evaluators';
import { openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';
import { baseAndInit, freshIndex, measuredSync, sharedFixture, synthesizedEdges, writeFiles } from './shared-synthesis-pass-harness';

const ROW = 'a scoped re-run of the partition a full run visits last keeps unique positions and the fresh index\'s order';
const EXPECTED_RED: ExpectedRedTable = {
  // The position key has no partition and the default ordinal is the run counter (c3 fixes both).
  [ROW]: { pr: 'c3', reason: /^(the keyed sync did not publish|the published overlay differs from a fresh index)/ },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const REPO = 'github.com/example/synthesis-partition-order';
const FIXTURE_DIR = 'p/';
const SYNTHESIZED_BY = 'partition-order-fixture';
const functions = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `export function ${prefix}${i}(): number { return ${i}; }\n`).join('');
const FILES = { 'p/a.ts': functions('a', 4), 'p/b.ts': functions('b', 3), 'p/c.ts': functions('c', 4), 'other.ts': 'export const other = 1;\n' };
// The first sync only adds a file, so its overlay captures the base's dependency slots and covers the
// keyed route; the second sync is the keyed sync under test.
const FIRST_EDIT = { 'extra.ts': 'export const extra = 1;\n' };
const EDIT = { 'p/a.ts': functions('a', 5) };

/** The first registry pass a TypeScript project opens that captured before c3 through no own capture. */
const PASS = SYNTH_PASSES.find(pass => pass.gate((...languages) => languages.includes('typescript')) &&
  !Object.hasOwn(passEvaluators.ownSynthPassCaptures(), pass.name))!.name;

function fixtureEvaluator(): SynthPassEvaluator {
  const runFiles = (files: readonly string[], view: CapturedView, emit: SynthesisEmit) => {
    let ordinal = 0;
    for (const file of files) {
      const [site, ...targets] = view.reads.inPartition(file, () => view.ctx.getNodesInFile(file)
        .filter(node => node.kind === 'function').sort((a, b) => a.startLine - b.startLine));
      for (const [i, target] of targets.entries()) {
        // The last two edges of a file come from one site: one emit ordinal.
        const at = i > 0 && i === targets.length - 1 ? ordinal - 1 : ordinal++;
        emit({
          partition: file, source: site!.id, target: target.id, ordered: true, ordinal: at,
          edge: { source: site!.id, target: target.id, kind: 'calls', provenance: 'heuristic', line: site!.startLine,
            metadata: { synthesizedBy: SYNTHESIZED_BY } },
        });
      }
    }
  };
  return {
    pass: PASS, boundary: SYNTH_PASS_BOUNDARY, version: 1,
    evaluateAll: async (view, emit) => {
      const files = view.reads.inPartition(DOMAIN_PARTITION, () => view.ctx.getAllFiles())
        .filter(file => file.startsWith(FIXTURE_DIR)).sort().reverse();
      runFiles(files, view, emit);
    },
    partitioner: {
      candidates: change => change.changedFiles.filter(file => file.startsWith(FIXTURE_DIR)),
      evaluate: async (selection, view, emit) => runFiles([...selection.partitions].sort().reverse(), view, emit),
    },
  };
}

const directories: string[] = [];

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

function useFixtureEvaluator(): void {
  const registry = passEvaluators.synthPassEvaluators().map(evaluator => evaluator.pass === PASS ? fixtureEvaluator() : evaluator);
  vi.spyOn(passEvaluators, 'synthPassEvaluators').mockReturnValue(registry);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

test.runIf(process.platform === 'linux')(ROW, async () => {
  useFixtureEvaluator();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-partition-order-'));
  directories.push(directory);
  const fixture = sharedFixture(directory, REPO, FILES);
  const { generation } = await baseAndInit(fixture);
  writeFiles(fixture.root, FIRST_EDIT);
  const first = await measuredSync(fixture.checkout, generation);
  writeFiles(fixture.root, EDIT);
  const sync = await measuredSync(fixture.checkout, generation);
  const targetPath = await freshIndex(fixture, 'target', { ...FIRST_EDIT, ...EDIT });
  const evidence = JSON.stringify({ pass: PASS, first, sync });
  console.log(`R9_C3_PARTITION_ORDER ${evidence}`);
  expect(first.refused, `the first sync did not publish: ${evidence}`).toBeUndefined();
  expect(sync.refused, `the keyed sync did not publish: ${evidence}`).toBeUndefined();
  expect(sync.runs.map(run => run.route), evidence).toEqual(['keyed']);
  expect(sync.runs[0]!.synthesis?.passes?.[PASS]?.partitionsEvaluated, evidence).toEqual(['p/a.ts']);
  // Each file under p/ proposes one edge per function after its first (fixture text, after the edit).
  const edited: Record<string, string> = { ...FILES, ...FIRST_EDIT, ...EDIT };
  const proposed = Object.entries(edited).filter(([file]) => file.startsWith(FIXTURE_DIR))
    .reduce((sum, [, text]) => sum + text.split('export function ').length - 2, 0);
  const target = createDatabase(targetPath, { readOnly: true }).db;
  const { connection, status } = openSharedIndex(fixture.checkout);
  try {
    if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
    const fresh = synthesizedEdges(target, 'main').filter(edge => edge.synthesizedBy === SYNTHESIZED_BY);
    expect(fresh.length, `the fresh index holds the fixture pass's edges: ${JSON.stringify(fresh)}`).toBe(proposed);
    try {
      compareRows(target, connection.getDb(), 'temp', 'partition order overlay', { published: true, zero: ['unresolved_refs'] });
    } catch (error) {
      throw new Error(`the published overlay differs from a fresh index: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    connection?.close();
    target.close();
  }
}, 180_000);

// Diagnostic (scratch): the same two syncs with the registry's own evaluators, to see whether the first
// sync's route depends on the fixture evaluator.
test.runIf(process.platform === 'linux')('diagnostic: the same syncs without the fixture evaluator', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-partition-order-'));
  directories.push(directory);
  const fixture = sharedFixture(directory, REPO, FILES);
  const { generation } = await baseAndInit(fixture);
  writeFiles(fixture.root, FIRST_EDIT);
  const first = await measuredSync(fixture.checkout, generation);
  writeFiles(fixture.root, EDIT);
  const sync = await measuredSync(fixture.checkout, generation);
  console.log(`R9_C3_PARTITION_ORDER_DIAG ${JSON.stringify({ first, sync })}`);
}, 180_000);
