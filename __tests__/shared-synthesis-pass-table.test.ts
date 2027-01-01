/**
 * The per-pass acceptance table for D6 (INFRA-6812 R9 repair plan, section 3,
 * item 5; PRs c3 and c4): a synthesis pass is active for an edit only when one of
 * its captured reads meets the edit, and an active pass re-runs only the
 * partitions the edit meets (ruling 191 item 1).
 *
 * The pass names come from `SYNTH_PASSES` at run time and each one is looked up
 * in the fixture map, c3's `C3_PASS_FIXTURES` and c4's `TAIL_PASS_FIXTURES`
 * (imported statically; until c4 lands it is an empty record, so every c4 pass is
 * named as missing). Rows per pass, each its own test:
 * - emits: the fixture's named edge (node names, kind, `metadata.synthesizedBy`)
 *   is in a fresh index of the fixture; a pass that emits nothing is UNKNOWN and
 *   fails;
 * - base capture: the base build stores at least one derived read under the
 *   pass's name, not counting the admission boundary or the input-membership
 *   boundary (admission writes rows for passes it never evaluated);
 * - arm (i): an unrelated ordinary edit (only `zz_unrelated/other.py`, which
 *   every fixture gets, unless the fixture names another) is keyed (route and
 *   reason from `replayWork.dependencyExecution`, as the presence and matrix tests
 *   read them), the pass has 0 evaluations (`replayWork.synthesis.passes[P]`)
 *   and `synthesizeCallbackEdges` ran 0 times;
 * - arm (ii): the meeting edit, in a second checkout of the same base, stays
 *   keyed, re-runs exactly the partitions it selects (no `''`, no `'#domain'`,
 *   and the fixture's `meetingPartitions` when it names them), runs no
 *   whole-graph synthesis, and the published overlay equals a fresh index of the
 *   edited tree (`compareRows`, as the presence test compares).
 * The spy on `synthesizeCallbackEdges` is live only if it counted the base
 * build's own call; a count of 0 there makes arm (i) and (ii) UNKNOWN.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { SYNTHESIS_ADMISSION_BOUNDARY } from '../src/shared/scoped-synthesis-admission';
import { SYNTHESIS_MEMBERSHIP } from '../src/shared/scoped-synthesis-membership';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import { C3_PASS_FIXTURES, synthPassSplit, type PassFixture } from './shared-synthesis-pass-fixtures';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import {
  allDerivedReads, baseAndInit, fixtureFiles, freshIndex, keyedOnly, matchingEdges, measuredSync, message, routesText,
  secondCheckout, sharedFixture, synthesizedEdges, UNRELATED_EDIT, writeFiles, type MeasuredSync, type NamedEdge, type PassWork,
} from './shared-synthesis-pass-harness';

const PASSES = SYNTH_PASSES.map(pass => pass.name);
const SPLIT = synthPassSplit();
const FIXTURES: Readonly<Record<string, PassFixture>> = { ...TAIL_PASS_FIXTURES, ...C3_PASS_FIXTURES };
/** Boundaries whose rows are not the pass's own reads. */
const NOT_PASS_READS: ReadonlySet<string> = new Set([SYNTHESIS_ADMISSION_BOUNDARY, SYNTHESIS_MEMBERSHIP.boundary]);
const RESERVED_PARTITIONS: ReadonlySet<string> = new Set(['', '#domain']);

const REGISTRY_ROW = 'every registry pass has a fixture';
const ROWS = {
  emits: (pass: string) => `${pass}: emits its named edge in a fresh index`,
  base: (pass: string) => `${pass}: captures derived reads under its name at base build`,
  armI: (pass: string) => `${pass}: arm (i) an unrelated edit stays keyed with 0 evaluations of the pass and 0 whole-graph synthesis calls`,
  armII: (pass: string) => `${pass}: arm (ii) a meeting edit re-runs exactly the met partitions, keyed, with parity with a fresh index`,
} as const;
type RowKind = keyof typeof ROWS;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red row of this
// file, the pull request that turns it green, and the failure it shows until then
// (every pattern is the failure seen in Job c3-tab3-red3). `expectedRedTest`
// checks the reason on every run; the PR that turns a row green deletes its entry.
//
// Rows green at this head, each with its reason:
// - the registry row: C3_PASS_FIXTURES and TAIL_PASS_FIXTURES cover the split;
// - every emits row: each fixture emits its named edge in a fresh index;
// - every base capture row: each pass's evaluator (synthesis-pass-evaluators.ts)
//   writes derived reads under the pass's name at base build (C3Driver4, Job
//   c3-drv4-i7-m2h). Both arms of the passes a scoped writer of the c3 base
//   already captured (arm (i) only for reactRouterLinkEdges) turned green with
//   ReplayWork.synthesis.passes (C3Activity, Job c3-act-table-1).
/** c3 passes with no partitioner at this head: every sync refuses them by name. */
const UNPROVED = ['closureCollEdges', 'pascalEdges', 'goGrpcEdges', 'rnEventEdgesList', 'fabricNativeEdges', 'rnXPlatEdges', 'ginEdges', 'thunkEdges', 'rtkEdges', 'piniaEdges', 'celeryEdges', 'goframeEdges'];

const EXPECTED_RED: ExpectedRedTable = {
  ...c3Entries(),
  ...c4Entries(),
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

function c3Entries(): ExpectedRedTable {
  const c3 = (reason: RegExp): ExpectedRed => ({ pr: 'c3', reason });
  const refusedI = c3(/^arm \(i\) not keyed: routes \[\{"route":"fallback","reason":"unproved-synthesis-passes: [^"]+"\}\]; /);
  const refusedII = c3(/^unproved-synthesis-passes: [^;]+; arm \(ii\) routes /);
  return {
    ...Object.fromEntries(UNPROVED.map(pass => [ROWS.armII(pass), refusedII])),
    // Activity by lookup (C3Activity2, Job c3-act2-green2): an unrelated edit meets no
    // read of the other passes, so their arm (i) stays keyed. celeryEdges' run reads
    // the Python files (language-kind JSON['python','file'] in its own partition),
    // which the unrelated Python edit touches, so it is active and, with no
    // partitioner, refused.
    [ROWS.armI('celeryEdges')]: refusedI,
    // A scoped writer keeps its base reads and arm (i), but the meeting edit (a new
    // <Link to>) asks for the pass's proof, which has no partitioner yet.
    [ROWS.armII('reactRouterLinkEdges')]: refusedII,
    // The meeting edit (the helper's file) refuses with unselected-incident-edge although the call site's
    // partition is met: not yet diagnosed (C3PartG1, Jobs c3-g1-greena1 and c3-g1-green4).
    [ROWS.armII('expoRouterReturnEdges')]: c3(/^unselected-incident-edge; arm \(ii\) routes /),
    // The JSX settler throws on the edited Home.jsx, which has no import: its capture reads an empty import
    // list as an unreadable source (C3PartG1, Job c3-g1-diag2), before vueRouterLinkEdges settles.
    [ROWS.armII('vueRouterLinkEdges')]: c3(/^failed-derived-edge-synthesis; arm \(ii\) routes /),
  };
}

/**
 * Every c4 pass (the split's c4 side, at run time) has no partitioner until c4
 * lands: the meeting edit refuses it. Its arm (i) stays keyed: the unrelated edit
 * meets no read of it (activity by lookup, C3Activity2, Job c3-act2-green2).
 */
function c4Entries(): ExpectedRedTable {
  const c4 = (reason: RegExp): ExpectedRed => ({ pr: 'c4', reason });
  return Object.fromEntries(SPLIT.c4.map(pass => [ROWS.armII(pass), c4(/^unproved-synthesis-passes: /)]));
}

interface PassRun {
  readonly emits: { matches: NamedEdge[]; ofSynthesizer: NamedEdge[] } | { error: string };
  readonly base: { reads: DerivedRead[]; excluded: number; wholeGraphCalls: number } | { error: string };
  readonly armI: MeasuredSync | { error: string };
  readonly armII: (MeasuredSync & { parity: string }) | { error: string };
}

const runs = new Map<string, Promise<PassRun>>();

function passRun(pass: string): Promise<PassRun> {
  let run = runs.get(pass);
  if (!run) runs.set(pass, run = measurePass(pass, FIXTURES[pass]!));
  return run;
}

/** Fresh indexes, the base, arm (i) in the fixture's checkout and arm (ii) in a second checkout; each stage's failure is kept as its UNKNOWN. */
async function measurePass(pass: string, fixture: PassFixture): Promise<PassRun> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-pass-table-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const NOT_REACHED = { error: 'UNKNOWN: not reached' };
  let emits: PassRun['emits'] = NOT_REACHED;
  let base: PassRun['base'] = NOT_REACHED;
  let armI: PassRun['armI'] = NOT_REACHED;
  let armII: PassRun['armII'] = NOT_REACHED;
  try {
    const shared = sharedFixture(directory, `github.com/example/c3-pass-table-${pass.toLowerCase()}`, fixtureFiles(fixture));
    const targetPath = await freshIndex(shared, 'target', fixture.meetingEdit);
    try {
      const parent = createDatabase(await freshIndex(shared, 'parent', {}), { readOnly: true }).db;
      try {
        emits = {
          matches: matchingEdges(parent, 'main', fixture.edge),
          ofSynthesizer: synthesizedEdges(parent, 'main').filter(edge => edge.synthesizedBy === fixture.edge.synthesizedBy),
        };
      } finally { parent.close(); }
    } catch (error) { emits = { error: `UNKNOWN: the fresh index failed: ${message(error)}` }; }

    const { generation, baseWholeGraphCalls } = await baseAndInit(shared);
    try {
      const baseDb = createDatabase(path.join(generationDirectory(shared.checkout.repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
      try {
        const mine = allDerivedReads(baseDb, 'main').filter(read => read.pass === pass);
        base = { reads: mine.filter(read => !NOT_PASS_READS.has(read.boundary)), excluded: mine.filter(read => NOT_PASS_READS.has(read.boundary)).length,
          wholeGraphCalls: baseWholeGraphCalls };
      } finally { baseDb.close(); }
    } catch (error) { base = { error: `UNKNOWN: the base's derived reads did not read: ${message(error)}` }; }
    const spyBlind = baseWholeGraphCalls === 0
      ? 'UNKNOWN: the synthesizeCallbackEdges spy counted no call in the base build, so a count of 0 proves nothing' : undefined;

    try {
      const meeting = await secondCheckout(shared, 'meeting', generation);
      writeFiles(shared.root, fixture.unrelatedEdit ?? UNRELATED_EDIT);
      const unrelated = await measuredSync(shared.checkout, generation);
      armI = spyBlind ? { error: spyBlind } : unrelated;
      writeFiles(meeting.root, fixture.meetingEdit);
      const met = await measuredSync(meeting, generation);
      let parity = 'not compared';
      if (met.refused === undefined) {
        const target = createDatabase(targetPath, { readOnly: true }).db;
        const { connection, status } = openSharedIndex(meeting);
        try {
          if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
          compareRows(target, connection.getDb(), 'temp', `${pass} overlay`, { published: true, zero: ['unresolved_refs'] });
          parity = 'equal';
        } catch (error) {
          parity = `differs: ${message(error)}`;
        } finally {
          connection?.close();
          target.close();
        }
      }
      armII = spyBlind ? { error: spyBlind } : { ...met, parity };
    } catch (error) {
      const unknown = { error: `UNKNOWN: the arms did not run: ${message(error)}` };
      if (armI === NOT_REACHED) armI = unknown;
      armII = unknown;
    }
  } catch (error) {
    const unknown = { error: `UNKNOWN: the fixture did not build: ${message(error)}` };
    if (emits === NOT_REACHED) emits = unknown;
    if (base === NOT_REACHED) base = unknown;
    if (armI === NOT_REACHED) armI = unknown;
    if (armII === NOT_REACHED) armII = unknown;
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  return { emits, base, armI, armII };
}

function show(edge: NamedEdge): string {
  return `${edge.sourceQualified ?? edge.source} -> ${edge.targetQualified ?? edge.target} (${edge.kind}, ${edge.synthesizedBy})`;
}

/** The pass's synthesis work in the sync's only replay, or the distinct absence reason. */
function passWork(sync: MeasuredSync, pass: string): PassWork | string {
  const synthesis = sync.runs[0]?.synthesis;
  if (!synthesis?.passes) return 'counter absent: ReplayWork.synthesis.passes';
  return synthesis.passes[pass] ?? {};
}

function checkEmits(pass: string, fixture: PassFixture, run: PassRun): void {
  if (fixture.edge.synthesizedBy === undefined) throw new Error(`UNKNOWN: the fixture for ${pass} names no synthesizedBy, so its edge need not be the pass's`);
  if ('error' in run.emits) throw new Error(run.emits.error);
  if (run.emits.matches.length === 0) {
    throw new Error(`UNKNOWN: ${pass} emits no named edge in a fresh index: wanted ${JSON.stringify(fixture.edge)}; ` +
      `edges by ${fixture.edge.synthesizedBy}: ${JSON.stringify(run.emits.ofSynthesizer.map(show))}`);
  }
}

function checkBase(pass: string, run: PassRun): void {
  if ('error' in run.base) throw new Error(run.base.error);
  if (run.base.reads.length === 0) {
    throw new Error(`base capture: ${pass} has no derived read at base build outside ${[...NOT_PASS_READS].join(' and ')} ` +
      `(${run.base.excluded} rows there)`);
  }
}

function checkArmI(pass: string, run: PassRun): void {
  if ('error' in run.armI) throw new Error(run.armI.error);
  const sync = run.armI;
  if (!keyedOnly(sync)) {
    throw new Error(`arm (i) not keyed: routes ${routesText(sync)}; refused ${sync.refused ?? 'no'}; whole-graph synthesis calls ${sync.wholeGraphCalls}`);
  }
  const work = passWork(sync, pass);
  if (typeof work === 'string') throw new Error(`arm (i) ${work} (keyed; whole-graph synthesis calls ${sync.wholeGraphCalls})`);
  const evaluated = work.partitionsEvaluated ?? [];
  if ((work.evaluatorCalls ?? 0) !== 0 || evaluated.length !== 0 || sync.wholeGraphCalls !== 0) {
    throw new Error(`arm (i) evaluated the pass: evaluatorCalls ${work.evaluatorCalls ?? 'absent'}; partitions ${JSON.stringify(evaluated)}; ` +
      `whole-graph synthesis calls ${sync.wholeGraphCalls}`);
  }
}

function checkArmII(pass: string, fixture: PassFixture, run: PassRun): void {
  if ('error' in run.armII) throw new Error(run.armII.error);
  const sync = run.armII;
  if (!keyedOnly(sync)) {
    const first = sync.refused !== undefined ? `refused: ${sync.refused}` : (sync.runs[0]?.reason ?? `route ${sync.runs[0]?.route ?? 'none'}`);
    throw new Error(`${first}; arm (ii) routes ${routesText(sync)}; parity ${sync.parity}`);
  }
  const work = passWork(sync, pass);
  if (typeof work === 'string') throw new Error(`arm (ii) ${work} (keyed; parity ${sync.parity})`);
  const evaluated = [...(work.partitionsEvaluated ?? [])].sort();
  const selected = [...(work.partitionsSelected ?? [])].sort();
  const wanted = fixture.meetingPartitions ? [...fixture.meetingPartitions].sort() : undefined;
  const problems: string[] = [];
  if (evaluated.length === 0) problems.push('no partition evaluated');
  if (evaluated.some(partition => RESERVED_PARTITIONS.has(partition))) problems.push('a reserved partition evaluated');
  if (JSON.stringify(evaluated) !== JSON.stringify(selected)) problems.push('evaluated is not the selected set');
  if (wanted && JSON.stringify(evaluated) !== JSON.stringify(wanted)) problems.push('evaluated is not the meeting partitions');
  if (sync.wholeGraphCalls !== 0) problems.push('whole-graph synthesis ran');
  if (sync.parity !== 'equal') problems.push('no parity');
  if (problems.length) {
    throw new Error(`arm (ii) ${problems.join(', ')}: evaluated ${JSON.stringify(evaluated)}; selected ${JSON.stringify(selected)}; ` +
      `wanted ${JSON.stringify(wanted ?? null)}; whole-graph synthesis calls ${sync.wholeGraphCalls}; parity ${sync.parity}`);
  }
}

test(REGISTRY_ROW, () => {
  if (PASSES.length === 0) throw new Error('UNKNOWN: SYNTH_PASSES is empty');
  const registry = new Set(PASSES);
  const problems: string[] = [];
  const both = Object.keys(C3_PASS_FIXTURES).filter(pass => Object.hasOwn(TAIL_PASS_FIXTURES, pass));
  if (both.length) problems.push(`fixtures in both maps: ${both.join(', ')}`);
  const c3Side = new Set(SPLIT.c3);
  const c4Side = new Set(SPLIT.c4);
  const wrongC3 = Object.keys(C3_PASS_FIXTURES).filter(pass => registry.has(pass) && !c3Side.has(pass));
  if (wrongC3.length) problems.push(`c3 fixtures for passes on the c4 side: ${wrongC3.join(', ')}`);
  const wrongTail = Object.keys(TAIL_PASS_FIXTURES).filter(pass => registry.has(pass) && !c4Side.has(pass));
  if (wrongTail.length) problems.push(`tail fixtures for passes on the c3 side: ${wrongTail.join(', ')}`);
  const unknown = Object.keys(FIXTURES).filter(pass => !registry.has(pass));
  if (unknown.length) problems.push(`fixtures for no registry pass: ${unknown.join(', ')}`);
  const missing = PASSES.filter(pass => !Object.hasOwn(FIXTURES, pass));
  if (missing.length) problems.push(`passes with no fixture: ${missing.join(', ')}`);
  if (problems.length) throw new Error(problems.join('; '));
});

const CHECKS: Record<RowKind, (pass: string, fixture: PassFixture, run: PassRun) => void> = {
  emits: checkEmits,
  base: (pass, _fixture, run) => checkBase(pass, run),
  armI: (pass, _fixture, run) => checkArmI(pass, run),
  armII: checkArmII,
};

for (const pass of PASSES) {
  for (const kind of Object.keys(ROWS) as RowKind[]) {
    test.runIf(process.platform === 'linux')(ROWS[kind](pass), async () => {
      const fixture = Object.hasOwn(FIXTURES, pass) ? FIXTURES[pass] : undefined;
      if (!fixture) throw new Error(`no fixture for ${pass}`);
      const run = await passRun(pass);
      try {
        CHECKS[kind](pass, fixture, run);
      } finally {
        if (kind === 'armII') runs.delete(pass);
      }
    }, 300_000);
  }
}
