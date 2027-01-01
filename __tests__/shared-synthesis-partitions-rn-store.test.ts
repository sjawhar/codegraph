/**
 * Partitioners of six c3 synthesis passes (INFRA-6812 R9, PR c3, D6 step 3):
 * rnEventEdgesList, fabricNativeEdges, rnXPlatEdges, thunkEdges, rtkEdges and
 * piniaEdges. Each scenario edits a base built from the pass's pass-table
 * fixture (plus the files it names) and checks what the table's arm (ii) does
 * not reach: a deleted item, an item that moves to another partition, a constant
 * event name that moves a site of an unchanged file. A keyed scenario must stay
 * keyed, re-run the pass (exactly the named partitions when it names them) and
 * publish an overlay equal to a fresh index of the edited tree; a refusing
 * scenario must fall back with its reason.
 *
 * Growth: for each pass, a background of SIZES copies of its fixture and one
 * added file; the pass's evaluated partitions must stay at the smallest size's
 * count. Its control plants a `source-order ''` read in every partition a
 * `SynthesisReads` opens (what an in-partition `getAllFiles` records), so every
 * addition meets every partition: the counts must grow.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { openSharedIndex } from '../src/shared/store';
import { C3_PASS_FIXTURES } from './shared-synthesis-pass-fixtures';
import {
  baseAndInit, freshIndex, keyedOnly, measuredSync, message, routesText, secondCheckout, sharedFixture, writeFiles,
  type Files, type MeasuredSync,
} from './shared-synthesis-pass-harness';

const SIZES = [2, 4, 8] as const;
const RESERVED_PARTITIONS: ReadonlySet<string> = new Set(['', '#domain']);

interface Scenario {
  readonly pass: string;
  readonly title: string;
  /** Files beside the pass's fixture at base build (null drops a fixture file). */
  readonly extra?: Files;
  readonly edit: Files;
  /** The partitions the edit must re-run, when their names are stable. */
  readonly partitions?: readonly string[];
  /** A partition the edit must re-run among others. */
  readonly includes?: string;
  /** The fallback reason, for an edit the pass cannot settle keyed. */
  readonly refused?: string;
}

const RN_EVENTS = "export const LOCATION = 'locationUpdate';\nexport const OTHER = 1;\n";
const RN_TRACKER = "import { LOCATION } from './events';\nfunction onTrack(payload) {\n    return payload;\n}\nemitter.addListener(LOCATION, onTrack);\n";
const thunks = C3_PASS_FIXTURES.thunkEdges?.files['thunks.ts'] ?? '';
const rtkApi = C3_PASS_FIXTURES.rtkEdges?.files['fiatRampApi.ts'] ?? '';
const piniaAuth = C3_PASS_FIXTURES.piniaEdges?.files['authStore.ts'] ?? '';

const SCENARIOS: readonly Scenario[] = [
  { pass: 'rnEventEdgesList', title: 'a deleted listener file re-runs its event alone', edit: { 'App.js': null }, partitions: ['event:locationUpdate'] },
  {
    pass: 'rnEventEdgesList', title: 'a listener that moves to another event re-runs both events',
    edit: { 'App.js': "function onLocation(payload) {\n    console.log(payload);\n}\nemitter.addListener('batteryUpdate', onLocation);\n" },
    partitions: ['event:batteryUpdate', 'event:locationUpdate'],
  },
  {
    pass: 'rnEventEdgesList', title: "a constant that names another event moves an unchanged file's listener",
    extra: { 'events.js': RN_EVENTS, 'Tracker.js': RN_TRACKER },
    edit: { 'events.js': "export const LOCATION = 'batteryUpdate';\nexport const OTHER = 1;\n" },
    partitions: ['event:batteryUpdate', 'event:locationUpdate'],
  },
  {
    pass: 'rnEventEdgesList', title: 'a constant declared after its listener re-runs the pending file and the event',
    extra: { 'events.js': 'export const OTHER = 1;\n', 'Tracker.js': RN_TRACKER },
    edit: { 'events.js': RN_EVENTS },
    partitions: ['event:locationUpdate', 'pending:Tracker.js'],
  },
  {
    pass: 'rnEventEdgesList', title: "a constant whose declaration goes leaves an unchanged file's listener unresolved: falls back",
    extra: { 'events.js': RN_EVENTS, 'Tracker.js': RN_TRACKER },
    edit: { 'events.js': 'export const OTHER = 1;\n' },
    refused: 'unselected-synthesis-partition: rnEventEdgesList',
  },
  { pass: 'fabricNativeEdges', title: 'a deleted native view re-runs its component', edit: { 'ios/MyView.mm': null } },
  { pass: 'rnXPlatEdges', title: 'a deleted iOS impl re-runs its method name', edit: { 'RNThing.m': null }, partitions: ['uniquePingMethod'] },
  {
    pass: 'thunkEdges', title: 'a deleted dispatching thunk re-runs its thunk',
    edit: { 'thunks.ts': thunks.slice(0, thunks.indexOf('export const outerThunk')) },
  },
  {
    pass: 'rtkEdges', title: 'a generated hook dropped from the export re-runs its hook',
    edit: { 'fiatRampApi.ts': rtkApi.replace('useGetFiatRampsQuery, usePlaceOrderMutation', 'useGetFiatRampsQuery') },
  },
  {
    pass: 'piniaEdges', title: 'a renamed factory re-runs the consumer that binds the old name',
    edit: { 'authStore.ts': piniaAuth.replace('useAuthStore', 'useSessionStore') }, includes: 'init.ts',
  },
  {
    pass: 'piniaEdges', title: 'a consumer that drops a store re-runs that consumer alone',
    edit: { 'init.ts': "import { useChatStore } from './chatStore';\nexport function init() {\n  const chatStore = useChatStore();\n  chatStore.getList();\n}\n" },
    partitions: ['init.ts'],
  },
];

function scenarioFiles(scenario: Scenario): Files {
  const fixture = C3_PASS_FIXTURES[scenario.pass];
  if (!fixture) throw new Error(`UNKNOWN: no pass-table fixture for ${scenario.pass}`);
  return { ...fixture.files, ...scenario.extra };
}

interface PassWork { partitionsSelected?: readonly string[]; partitionsEvaluated?: readonly string[]; evaluatorCalls?: number }

function passWork(sync: MeasuredSync, pass: string): PassWork | undefined {
  return sync.runs[0]?.synthesis?.passes?.[pass] as PassWork | undefined;
}

async function inFixture<T>(name: string, run: (directory: string) => Promise<T>): Promise<T> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-c3-g2-${name}-`));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    return await run(directory);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

for (const scenario of SCENARIOS) {
  test.runIf(process.platform === 'linux')(`${scenario.pass}: ${scenario.title}`, async () => {
    await inFixture(scenario.pass.toLowerCase(), async directory => {
      const shared = sharedFixture(directory, `github.com/example/c3-g2-${scenario.pass.toLowerCase()}`, scenarioFiles(scenario));
      const targetPath = scenario.refused === undefined ? await freshIndex(shared, 'target', scenario.edit) : undefined;
      const { generation } = await baseAndInit(shared);
      const checkout = await secondCheckout(shared, 'edit', generation);
      writeFiles(checkout.root, scenario.edit);
      const sync = await measuredSync(checkout, generation);
      const route = routesText(sync);
      const work = passWork(sync, scenario.pass);
      const evaluated = [...(work?.partitionsEvaluated ?? [])].sort();
      console.log(`C3_G2_SCENARIO ${JSON.stringify({ pass: scenario.pass, title: scenario.title, route, refused: sync.refused ?? null, work: work ?? null })}`);
      if (scenario.refused !== undefined) {
        const reasons = sync.runs.map(run => run.reason);
        if (!reasons.includes(scenario.refused)) throw new Error(`expected the fallback ${scenario.refused}; routes ${route}; refused ${sync.refused ?? 'no'}`);
        return;
      }
      if (!keyedOnly(sync)) throw new Error(`not keyed: routes ${route}; refused ${sync.refused ?? 'no'}`);
      const problems: string[] = [];
      if (!work) problems.push('counter absent');
      if (evaluated.length === 0) problems.push('no partition evaluated');
      if (evaluated.some(partition => RESERVED_PARTITIONS.has(partition))) problems.push('a reserved partition evaluated');
      if (scenario.partitions && JSON.stringify(evaluated) !== JSON.stringify([...scenario.partitions].sort())) problems.push('evaluated is not the named partitions');
      if (scenario.includes && !evaluated.includes(scenario.includes)) problems.push(`${scenario.includes} not evaluated`);
      if (sync.wholeGraphCalls !== 0) problems.push('whole-graph synthesis ran');
      const target = createDatabase(targetPath!, { readOnly: true }).db;
      const { connection, status } = openSharedIndex(checkout);
      try {
        if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
        compareRows(target, connection.getDb(), 'temp', `${scenario.pass} overlay`, { published: true, zero: ['unresolved_refs'] });
      } catch (error) {
        problems.push(`parity differs: ${message(error)}`);
      } finally {
        connection?.close();
        target.close();
      }
      if (problems.length) throw new Error(`${problems.join('; ')}: evaluated ${JSON.stringify(evaluated)}; routes ${route}`);
    });
  }, 300_000);
}

const GROWTH_PASSES = [...new Set(SCENARIOS.map(scenario => scenario.pass))];

/** SIZES copies of the pass's fixture, each in its own directory; a root package.json stays at the root once. */
function background(pass: string, copies: number): Files {
  const files: Files = {};
  for (const [file, text] of Object.entries(C3_PASS_FIXTURES[pass]!.files)) {
    if (file === 'package.json') files[file] = text;
    else for (let k = 0; k < copies; k++) files[`bg${k}/${file}`] = text;
  }
  return files;
}

/** The first fixture file in path order that is not package.json, as a new directory's file. */
function addedFile(pass: string): [string, string] {
  const [file, text] = Object.entries(C3_PASS_FIXTURES[pass]!.files).filter(([name]) => name !== 'package.json').sort(([a], [b]) => a.localeCompare(b))[0]!;
  return [`bgnew/${file}`, text];
}

/** Plant a `source-order ''` read in every non-reserved partition a SynthesisReads opens; returns the undo. */
function plantAllFilesRead(): () => void {
  type Opener = (this: SynthesisReads, partition: string, run: () => unknown) => unknown;
  const prototype = SynthesisReads.prototype as unknown as Record<'inPartition' | 'inPartitionAsync', Opener>;
  const spies = (['inPartition', 'inPartitionAsync'] as const).map(name => {
    const original = prototype[name];
    return vi.spyOn(prototype, name).mockImplementation(function (this: SynthesisReads, partition: string, run: () => unknown) {
      return original.call(this, partition, () => {
        if (!RESERVED_PARTITIONS.has(partition)) this.read('source-order', '', false);
        return run();
      });
    });
  });
  return () => { for (const spy of spies) spy.mockRestore(); };
}

async function growth(pass: string, planted: boolean): Promise<{ counts: number[]; routes: string[] }> {
  const counts: number[] = [];
  const routes: string[] = [];
  for (const size of SIZES) {
    await inFixture(`growth-${pass.toLowerCase()}`, async directory => {
      const undo = planted ? plantAllFilesRead() : undefined;
      try {
        const shared = sharedFixture(directory, `github.com/example/c3-g2-growth-${pass.toLowerCase()}-${size}`, background(pass, size));
        const { generation } = await baseAndInit(shared);
        const [file, text] = addedFile(pass);
        writeFiles(shared.checkout.root, { [file]: text });
        const sync = await measuredSync(shared.checkout, generation);
        const work = passWork(sync, pass);
        routes.push(routesText(sync));
        if (!work) throw new Error(`UNKNOWN: ${pass} has no counter at ${size}: routes ${routesText(sync)}; refused ${sync.refused ?? 'no'}`);
        counts.push(work.partitionsEvaluated?.length ?? 0);
      } finally { undo?.(); }
    });
  }
  console.log(`C3_G2_GROWTH ${JSON.stringify({ pass, planted, counts, routes })}`);
  return { counts, routes };
}

for (const pass of GROWTH_PASSES) {
  test.runIf(process.platform === 'linux')(`${pass}: growth, a file addition in a background of copies re-runs the same number of partitions`, async () => {
    const { counts, routes } = await growth(pass, false);
    if (counts[0] === 0 || counts.some(count => count !== counts[0])) throw new Error(`evaluations ${JSON.stringify(counts)}; routes ${JSON.stringify(routes)}`);
  }, 900_000);

  test.runIf(process.platform === 'linux')(`${pass}: growth control, a planted in-partition getAllFiles read grows the evaluations`, async () => {
    const { counts, routes } = await growth(pass, true);
    if (!counts.every((count, i) => i === 0 || count > counts[i - 1]!)) throw new Error(`control did not grow: evaluations ${JSON.stringify(counts)}; routes ${JSON.stringify(routes)}`);
  }, 900_000);
}
