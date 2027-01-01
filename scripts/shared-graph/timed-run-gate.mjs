// Judges a timed shared-sync run (INFRA-6812, Requirement 9, ruling 191a; repair
// plan section 4.2). The public R9 case runner (`case-worker.sh`) calls the
// command line below; its `case.mjs` binds each timed shared sync with
// `bindSyncRecord` and `keepSyncRecord`. `performance.mjs` keeps its timed
// shared syncs in a `syncRecordLedger`. Unit tests:
// `__tests__/shared-timed-run-gate.test.ts`.
//
// Each timed shared `sync` writes one record (`CODEGRAPH_SYNC_RECORD=<file>`,
// `CODEGRAPH_SYNC_RECORD_ID=<invocation>`), and the run is judged by those
// records, never by phase traces:
// - A record that is missing, unreadable, partial (empty, or no
//   `complete: true`) or outside the record's shape, or whose `invocation` is
//   not its invocation's, is UNKNOWN. So is a record that neither the spawned
//   process wrote (`pid`) nor a process it relaunched (`launcherPid`: the CLI
//   relaunches itself with `--liftoff-only` unless the flag is given).
// - The allowed route is `keyed` for an edit sample and `unchanged` for a
//   no-edit sample. `rebuild:<reason>`, `edit-shape-fallback` and the other
//   allowed route are FAIL, and the record stays in the report as evidence;
//   `refused:<reason>` is UNKNOWN (plan section 9, OD-1).
// - Any nonzero `exactReplays`, `wholeGraphSynthesisCalls`,
//   `wholeProjectPythonFingerprints` or whole scan during resolve is FAIL, and
//   so is `replayRuns` or `resolveOneCalls` on the `unchanged` route.
// - The visited-to-population ratio is reported for each sync, never gated.
// UNKNOWN and FAIL are distinct states and both fail the gate: the command
// line exits 0 for PASS, 1 for FAIL and 2 for UNKNOWN. A run with both is
// FAIL, and its report lists both.
//
// The companion checks in `judgeTimedRun` are the ones `case-worker.sh` held
// inline in Python, moved here unchanged by this module's first commit and
// still read the way the Python read them (`dict.get`, `[]`, truthiness,
// numeric comparison); only the ratio clause of `noWholePopulation` is gone.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The record contract version this gate reads (`src/shared/sync-record.ts`). */
export const SYNC_RECORD_VERSION = 1;
export const SYNC_RECORD_ENV = 'CODEGRAPH_SYNC_RECORD';
export const SYNC_RECORD_ID_ENV = 'CODEGRAPH_SYNC_RECORD_ID';

// The record's counters (`brief-common.md`, "Record JSON").
const WORK_COUNTERS = ['replayRuns', 'exactAttempts', 'resolveOneCalls', 'exactReplays', 'wholeGraphSynthesisCalls',
  'wholeProjectPythonFingerprints'];
// The whole-population store reads the record counts while resolution runs
// (src/shared/sync-record.ts WHOLE_SCANS, F3's census); nonzero fails a timed
// sync. shared-timed-run-gate.test.ts requires the two lists to be equal.
export const WHOLE_SCANS = [
  'getAllFilePaths', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes', 'getAllFiles', 'getNodesByKind',
  'iterateNodesByKind', 'iterateNodesByKindIn', 'iterateNodesByLanguageWithDecorator',
  'getFilePathsOfLanguage', 'getDistinctFileLanguages', 'getNodeNamesOfKinds', 'getCppIncludeNodes',
  'getCppIncludeEdges', 'getTopLevelSignaturesMentioning', 'getNodeAndEdgeCount', 'getResolvedNavigations',
  'getRouteEdgesMovedBy', 'getFailedModuleKeys', 'getFailedPythonAttrRefKeys',
  'getResolutionEdgesBySourceLanguage', 'getEdgesWithTypeFrom', 'readLoweredNodePaths',
  'readQualifiedNameRuns', 'readNameSubstringIndex', 'searchAllByFilters', 'getUnresolvedReferences',
  'getFailedScopedImports', 'getFailedFolderImports', 'getStats', 'getTopDependedOn', 'getTopCallingFiles',
  'getCrossFileDependencyPairs', 'getFileImportPairs', 'aggregateModuleGraph', 'computeDominantFile',
  'getRoutingManifest', 'getUnreferencedNodes', 'getLanguagesWithExports', 'getTopRouteFile',
  'getLastIndexedAt', 'getIndexRevision', 'getParsedFileCounts', 'countGeneratedFiles',
  'getFilesWithoutNodesOrWithErrors',
];
// Work over the whole population: nonzero fails any timed sync (ruling 191 item 3; ruling 136 section 5).
const WHOLE_POPULATION = ['exactReplays', 'wholeGraphSynthesisCalls', 'wholeProjectPythonFingerprints'];
// Work an unchanged sync must not do.
const UNCHANGED_WORK = ['replayRuns', 'resolveOneCalls'];
// A reason or a record name is a code: never a path (no `/`) or a message (no space).
const CODE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXIT = { PASS: 0, FAIL: 1, UNKNOWN: 2 };

const isDict = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function get(object, key, fallback = null) {
  if (!isDict(object)) throw new TypeError(`cannot read ${key} from ${JSON.stringify(object)}`);
  return Object.hasOwn(object, key) ? object[key] : fallback;
}

function item(object, key) {
  if (!isDict(object) || !Object.hasOwn(object, key)) throw new TypeError(`missing ${key}`);
  return object[key];
}

function truthy(value) {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return true;
}

function number(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return Number(value);
  throw new TypeError(`cannot compare ${JSON.stringify(value)} with a number`);
}

function length(value) {
  if (Array.isArray(value) || typeof value === 'string') return value.length;
  if (isDict(value)) return Object.keys(value).length;
  throw new TypeError(`${JSON.stringify(value)} has no length`);
}

function list(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value === '') return [];
  if (isDict(value) && Object.keys(value).length === 0) return [];
  throw new TypeError('expected a list');
}

const equalsZero = value => value === 0 || value === false;

/**
 * Judge one run from its parsed `timing.json` and `companion.json`, the exit
 * statuses of the two case-runner steps, and the text of each record file,
 * keyed by the record path its binding names (absent: missing; `{ error }`:
 * the file could not be read).
 *
 * @param {{ timing: any, companion: any, timingExit: string | number, companionExit: string | number,
 *   records?: Record<string, string | null | { error: string }> }} input
 * @returns {{ state: 'PASS' | 'FAIL' | 'UNKNOWN', report: Record<string, any> }}
 */
export function judgeTimedRun({ timing, companion, timingExit, companionExit, records = {} }) {
  const samples = get(timing, 'samples', []);
  const checks = {
    timingCommandSucceeded: String(timingExit) === '0',
    companionCommandSucceeded: String(companionExit) === '0' && equalsZero(get(get(companion, 'work', {}), 'tracedExit')),
    underOnePointFive: get(get(timing, 'medians', {}), 'failsOnePointFive') === false,
    timingControlRejected: get(get(timing, 'redControl', {}), 'rejected') === true,
    pureTrialsVerified: length(samples) === 5 && list5(samples).every(sample => get(sample, 'checkedIndexedChanges') === true),
  };
  const work = get(companion, 'work', {});
  const traced = list(get(work, 'records', []));
  const replays = traced.filter(entry => item(entry, 'type') === 'replayOverlay').map(entry => item(entry, 'work'));
  const synthesis = traced.filter(entry => ['settleBundleSynthesis', 'synthesizeCallbackEdges'].includes(item(entry, 'type')));
  const routes = replays.map(attempt => get(attempt, 'dependencyExecution'));
  const observed = routes.length > 0 && routes.every(route => route !== null);
  const scoped = observed && routes.every(route => get(route, 'route') === 'keyed');
  checks.scopeMeasured = observed && synthesis.length > 0 && equalsZero(get(work, 'tracedExit'));
  checks.noFallback = scoped && !routes.some((route, index) => {
    const attempt = replays[index];
    if (truthy(get(route, 'reason'))) return true;
    if (truthy(get(attempt, 'sparsePublicationFallback'))) return true;
    const transitive = get(attempt, 'transitiveExecution');
    return truthy(get(truthy(transitive) ? transitive : {}, 'reason'));
  });
  // The visited-to-population clause that stood here is reported for each sync instead (plan 4.2).
  checks.noWholePopulation = scoped && synthesis.length > 0 && !synthesis.some(entry =>
    truthy(get(entry, 'wholeGraphEvaluator')) || truthy(get(entry, 'globalPasses')) || truthy(get(entry, 'unscopedPasses')));
  checks.positiveIncrementalWork = scoped && number(item(routes.at(-1), 'exactAttempts')) > 0
    && number(item(routes.at(-1), 'producerVisits')) > 0;
  const verdicts = get(companion, 'verdicts', {});
  for (const name of ['raw', 'post-extract', 'resolve-and-link', 'final', 'reopened', 'cli']) {
    checks[name] = get(get(verdicts, name, {}), 'state') === 'pass';
  }
  const git = get(companion, 'gitSubprocesses', {});
  for (const [name, check] of [['shared', 'gitShared'], ['stock', 'gitStock']]) {
    const arm = get(git, name, {});
    const calls = get(arm, 'calls');
    checks[check] = get(git, 'checkedIndexedChanges') === true && get(arm, 'state') === 'observed'
      && Number.isInteger(calls) && calls > 0;
  }
  const atOrBelowStock = get(get(timing, 'medians', {}), 'exceedsStock') === false;
  const failures = Object.entries(checks).filter(([, passed]) => !passed).map(([name]) => name);
  const unknowns = [];
  const syncs = [];
  for (const { label, role, binding } of timedBindings(timing, companion)) {
    if (!isDict(binding)) {
      unknowns.push(`${label}: no record binding`);
      continue;
    }
    const sync = { label, role, ...judgeSync(binding, records[binding.path]) };
    syncs.push(sync);
    failures.push(...sync.failures.map(finding => `${label}: ${finding}`));
    unknowns.push(...sync.unknowns.map(finding => `${label}: ${finding}`));
  }
  // An empty enumeration is not a pass.
  if (!syncs.some(({ role }) => role !== 'companion')) unknowns.push('no timed shared invocation');
  const state = failures.length ? 'FAIL' : unknowns.length ? 'UNKNOWN' : 'PASS';
  return { state, report: { state, failures, unknowns, checks, atOrBelowStock, syncs } };
}

// Python iterated `samples` only after `len(samples) == 5`; any list of five is read entry by entry.
function list5(samples) {
  if (!Array.isArray(samples)) throw new TypeError('expected a list of samples');
  return samples;
}

/**
 * Every shared sync the run must hold a record for: each timed sample's shared
 * arm, the delay control's shared run, and the companion's traced sync.
 */
function timedBindings(timing, companion) {
  const bindings = [];
  const samples = isDict(timing) && Array.isArray(timing.samples) ? timing.samples : [];
  samples.forEach((sample, index) => bindings.push({ label: `timed sample ${index + 1}`, role: 'timed',
    binding: isDict(sample) && isDict(sample.arms) && isDict(sample.arms.shared) ? sample.arms.shared.syncRecord : undefined }));
  if (isDict(timing) && isDict(timing.redControl)) {
    bindings.push({ label: 'delay control', role: 'delay-control', binding: timing.redControl.syncRecord });
  }
  const work = isDict(companion) && isDict(companion.work) ? companion.work : {};
  bindings.push({ label: 'companion', role: 'companion', binding: work.syncRecord });
  return bindings;
}

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isPid = value => Number.isSafeInteger(value) && value > 0;

/** The first field of a complete record that is outside the record's shape, or undefined. */
function invalidField(record) {
  if (record.version !== SYNC_RECORD_VERSION) return 'version';
  if (record.launcherPid !== null && !isPid(record.launcherPid)) return 'launcherPid';
  const { counters } = record;
  if (!isDict(counters)) return 'counters';
  for (const counter of WORK_COUNTERS) if (!isCount(counters[counter])) return `counters.${counter}`;
  const scans = counters.wholeScansDuringResolve;
  if (!isDict(scans)) return 'counters.wholeScansDuringResolve';
  for (const scan of WHOLE_SCANS) if (!isCount(scans[scan])) return `counters.wholeScansDuringResolve.${scan}`;
  // A counter this gate does not know is one it cannot judge.
  const extra = Object.keys(counters).find(key => key !== 'wholeScansDuringResolve' && !WORK_COUNTERS.includes(key));
  if (extra !== undefined) return `counters.${extra}`;
  const extraScan = Object.keys(scans).find(key => !WHOLE_SCANS.includes(key));
  if (extraScan !== undefined) return `counters.wholeScansDuringResolve.${extraScan}`;
  for (const field of ['visited', 'population']) if (record[field] !== null && !isCount(record[field])) return field;
  const { route, reason } = record;
  if (reason !== null && !(typeof reason === 'string' && CODE.test(reason))) return 'reason';
  if (route === 'keyed' || route === 'unchanged') return reason === null ? undefined : 'reason';
  if (route === 'edit-shape-fallback') return reason === null ? 'reason' : undefined;
  const exit = typeof route === 'string' ? /^(?:rebuild|refused):(.+)$/.exec(route) : null;
  if (!exit || !CODE.test(exit[1])) return 'route';
  return reason === exit[1] ? undefined : 'reason';
}

/** One record file's text read as missing, unreadable, partial, or a complete record. */
function readingOf(text) {
  if (text === undefined || text === null) return { state: 'missing' };
  if (typeof text !== 'string') return { state: 'unreadable', error: String(isDict(text) ? text.error : text) };
  // The sync creates its record file when it starts and fills it when it exits.
  if (text === '') return { state: 'partial' };
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { state: 'unreadable', error: 'invalid-json' };
  }
  if (!isDict(record) || record.complete !== true) return { state: 'partial', record };
  return { state: 'present', record };
}

/**
 * Judge one shared sync from its binding (`{ invocation, path, pid, edit }`:
 * `pid` is the pid `spawnSync` returned, `edit` whether the sample edited the
 * checkout) and the text of its record file. The record is that sync's when
 * its `pid` or its `launcherPid` is the spawned pid. Returns the sync's
 * state, its failures and unknowns, its route, reason and ratio, and the
 * record itself.
 */
export function judgeSync(binding, text) {
  const failures = [];
  const unknowns = [];
  const edit = binding.edit !== false;
  const reading = readingOf(text);
  const sync = { invocation: binding.invocation, path: binding.path, pid: binding.pid, edit, failures, unknowns };
  if (reading.record !== undefined) sync.record = reading.record;
  const done = () => ({ ...sync, state: failures.length ? 'FAIL' : unknowns.length ? 'UNKNOWN' : 'PASS' });
  if (reading.state !== 'present') {
    unknowns.push(reading.state);
    return done();
  }
  const { record } = reading;
  const invalid = invalidField(record);
  if (invalid) {
    unknowns.push(`schema-invalid: ${invalid}`);
    return done();
  }
  Object.assign(sync, { route: record.route, reason: record.reason, visited: record.visited, population: record.population,
    ratio: record.visited !== null && record.population ? record.visited / record.population : null });
  if (record.invocation !== binding.invocation) unknowns.push('invocation');
  if (!isPid(binding.pid) || (record.pid !== binding.pid && record.launcherPid !== binding.pid)) unknowns.push('pid');
  if (unknowns.length) return done();
  const { route, counters } = record;
  if (route.startsWith('refused:')) unknowns.push(route);
  else if (route !== (edit ? 'keyed' : 'unchanged')) failures.push(route);
  for (const counter of WHOLE_POPULATION) if (counters[counter] > 0) failures.push(counter);
  for (const scan of WHOLE_SCANS) if (counters.wholeScansDuringResolve[scan] > 0) failures.push(`wholeScansDuringResolve.${scan}`);
  if (route === 'unchanged') for (const counter of UNCHANGED_WORK) if (counters[counter] > 0) failures.push(counter);
  return done();
}

/** One record file's text: null when the file does not exist, `{ error }` when it cannot be read. */
export function readRecordText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? null : { error: String(error?.code ?? 'read-failed') };
  }
}

/**
 * Give one timed shared invocation its own record path, `<results>/sync-records/<name>.json`,
 * and its own invocation name, `<run>/<name>`. Returns the two variables for
 * that sync's environment and the binding the harness keeps with the sample.
 */
export function bindSyncRecord({ results, name, run, edit }) {
  if (!CODE.test(name) || typeof run !== 'string' || run === '') throw new TypeError(`invalid record name ${name} in ${run}`);
  const path = `sync-records/${name}.json`;
  mkdirSync(join(results, 'sync-records'), { recursive: true });
  const invocation = `${run}/${name}`;
  return { env: { [SYNC_RECORD_ENV]: resolve(results, path), [SYNC_RECORD_ID_ENV]: invocation },
    syncRecord: { invocation, path, edit: edit !== false } };
}

/**
 * After the sync exits: its binding with the pid `spawnSync` returned and what
 * the record file held then (the record, or `missing`, `partial` or
 * `unreadable`). The gate reads the file again when it scores.
 */
export function keepSyncRecord(results, syncRecord, pid) {
  const reading = readingOf(readRecordText(resolve(results, syncRecord.path)));
  return { ...syncRecord, pid, captured: reading.state === 'present' ? reading.record : reading.state };
}

/**
 * The records of one harness run's timed shared syncs, under
 * `<results>/sync-records/`. `sync(label, edit, spawn)` gives one sync its own
 * record: it calls `spawn` with the two variables for that sync's
 * environment, keeps the binding with the pid of the process `spawn` started
 * (its result's `pid`), judges the record and returns `spawn`'s result.
 * `verdict()` judges the run by every sync kept: FAIL if any failed,
 * otherwise UNKNOWN if any is unknown or none was kept, otherwise PASS.
 */
export function syncRecordLedger(results, run = randomUUID()) {
  const syncs = [];
  return {
    sync(label, edit, spawn) {
      const name = `${syncs.length + 1}-${String(label).replace(/[^A-Za-z0-9._-]+/g, '-')}`;
      const { env, syncRecord } = bindSyncRecord({ results, name, run, edit });
      const result = spawn(env);
      const kept = { ...syncRecord, pid: result?.pid };
      syncs.push({ label, ...judgeSync(kept, readRecordText(resolve(results, kept.path))) });
      return result;
    },
    verdict() {
      const failures = syncs.flatMap(sync => sync.failures.map(finding => `${sync.label}: ${finding}`));
      const unknowns = syncs.flatMap(sync => sync.unknowns.map(finding => `${sync.label}: ${finding}`));
      // An empty enumeration is not a pass.
      if (!syncs.length) unknowns.push('no timed shared invocation');
      const state = failures.length ? 'FAIL' : unknowns.length ? 'UNKNOWN' : 'PASS';
      return { state, failures, unknowns, syncs: [...syncs] };
    },
  };
}

/** Read a run as the case runner leaves it: the two JSON files and every record file they bind. */
export function loadTimedRun(results, timingExit, companionExit) {
  const read = name => JSON.parse(readFileSync(join(results, name), 'utf8'));
  const timing = read('timing.json');
  const companion = read('companion.json');
  const records = {};
  for (const { binding } of timedBindings(timing, companion)) {
    if (isDict(binding) && typeof binding.path === 'string') records[binding.path] = readRecordText(resolve(results, binding.path));
  }
  return { timing, companion, timingExit, companionExit, records };
}

/**
 * `node timed-run-gate.mjs <results> <timing exit> <companion exit>`: judges the
 * run in `<results>`, writes `<results>/gate.json`, prints its state, failures
 * and unknowns, and exits 0 (PASS), 1 (FAIL) or 2 (UNKNOWN). A run it cannot
 * read is UNKNOWN.
 */
export function main(argv) {
  if (argv.length < 3) throw new TypeError('usage: timed-run-gate.mjs <results> <timing exit> <companion exit>');
  const [results, timingExit, companionExit] = argv;
  let report;
  try {
    ({ report } = judgeTimedRun(loadTimedRun(results, timingExit, companionExit)));
  } catch (error) {
    report = { state: 'UNKNOWN', failures: [], unknowns: [`the gate could not read the run: ${String(error?.message ?? error)}`],
      checks: {}, syncs: [] };
  }
  console.log(JSON.stringify({ state: report.state, failures: report.failures, unknowns: report.unknowns }));
  writeFileSync(join(results, 'gate.json'), JSON.stringify(report, null, 2) + '\n');
  return EXIT[report.state];
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
