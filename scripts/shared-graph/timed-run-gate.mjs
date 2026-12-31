// Judges a timed shared-sync run of the public R9 case runner (INFRA-6812, ruling
// 191a). The case runner's scoring step (`case-worker.sh`) calls the command
// line below; its unit tests are `__tests__/shared-timed-run-gate.test.ts`.
//
// This version is the scorer that `case-worker.sh` held inline in Python,
// moved here unchanged: the same inputs, checks, gate.json and exit code. The
// helpers below read JSON values the way the Python did (`dict.get`, `[]`,
// truthiness, numeric comparison), so malformed input still stops the scorer
// with exit 1 where the Python stopped.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
 * Judge one run from its parsed `timing.json` and `companion.json` and the exit
 * statuses of the two case-runner steps. Returns the gate report and its state.
 *
 * @param {{ timing: unknown, companion: unknown, timingExit: string | number, companionExit: string | number }} input
 * @returns {{ state: 'PASS' | 'FAIL', report: Record<string, boolean> }}
 */
export function judgeTimedRun({ timing, companion, timingExit, companionExit }) {
  const samples = get(timing, 'samples', []);
  const checks = {
    timingCommandSucceeded: String(timingExit) === '0',
    companionCommandSucceeded: String(companionExit) === '0' && equalsZero(get(get(companion, 'work', {}), 'tracedExit')),
    underOnePointFive: get(get(timing, 'medians', {}), 'failsOnePointFive') === false,
    timingControlRejected: get(get(timing, 'redControl', {}), 'rejected') === true,
    pureTrialsVerified: length(samples) === 5 && list5(samples).every(sample => get(sample, 'checkedIndexedChanges') === true),
  };
  const work = get(companion, 'work', {});
  const records = list(get(work, 'records', []));
  const replays = records.filter(entry => item(entry, 'type') === 'replayOverlay').map(entry => item(entry, 'work'));
  const synthesis = records.filter(entry => ['settleBundleSynthesis', 'synthesizeCallbackEdges'].includes(item(entry, 'type')));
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
  checks.noWholePopulation = scoped && synthesis.length > 0 && !synthesis.some(entry =>
    truthy(get(entry, 'wholeGraphEvaluator')) || truthy(get(entry, 'globalPasses')) || truthy(get(entry, 'unscopedPasses')),
  ) && !replays.some(attempt => number(get(attempt, 'rawReferencePopulation', 0)) > 0 &&
    Math.max(number(get(attempt, 'rawReferencesVisited', 0)), number(get(attempt, 'sealReferencesVisited', 0)))
      >= number(item(attempt, 'rawReferencePopulation')));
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
  const report = { ...checks, atOrBelowStock: get(get(timing, 'medians', {}), 'exceedsStock') === false };
  return { state: Object.values(checks).every(Boolean) ? 'PASS' : 'FAIL', report };
}

// Python iterated `samples` only after `len(samples) == 5`; any list of five is read entry by entry.
function list5(samples) {
  if (!Array.isArray(samples)) throw new TypeError('expected a list of samples');
  return samples;
}

/** Python's `json.dumps` spacing, for the line the scorer prints. */
function pythonLine(report) {
  return `{${Object.entries(report).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(', ')}}`;
}

/**
 * `node timed-run-gate.mjs <results> <timing exit> <companion exit>`: reads
 * `<results>/timing.json` and `<results>/companion.json`, prints the report,
 * writes `<results>/gate.json` and exits 0 on PASS, 1 otherwise.
 */
export function main(argv) {
  if (argv.length < 3) throw new TypeError('usage: timed-run-gate.mjs <results> <timing exit> <companion exit>');
  const [results, timingExit, companionExit] = argv;
  const read = name => JSON.parse(readFileSync(join(results, name), 'utf8'));
  const { state, report } = judgeTimedRun({ timing: read('timing.json'), companion: read('companion.json'), timingExit, companionExit });
  console.log(pythonLine(report));
  writeFileSync(join(results, 'gate.json'), JSON.stringify(report, null, 2) + '\n');
  return state === 'PASS' ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
