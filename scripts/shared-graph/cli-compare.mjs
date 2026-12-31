/**
 * CLI comparator for shared parity (INFRA-6812, Requirement 9; tester item 3).
 *
 * Runs a fixed list of read commands against two indexes of the same tree, a
 * shared overlay and a fresh standalone index, and compares each read's stdout,
 * stderr and exit status byte for byte, with each side's root path written as
 * `<ROOT>`. Ported from the tester's harness
 * (`/work/r9l2-tester.0Sl62L/cli/compare.cjs`, used by `cli-flow.sh` and
 * `run-cli.py`), so a vitest test and the managed CLI flow use one comparator.
 *
 * Changes from the tester's comparator (repair plan 7.1, T6):
 * - C2: each read is answered by its own exit contract (`cycles` exits 1 when
 *   it lists circular imports), and the reads are useful only when every fresh
 *   read answers.
 * - C3: each difference carries a multiset label, `order-only` or `content`,
 *   beside the byte comparison, which stays the gate.
 * - C4: in the managed flow each sync's own record (`CODEGRAPH_SYNC_RECORD`,
 *   plan 4.2, from part b1) is cross-checked against the preload observer;
 *   without a record the check is UNKNOWN, which never passes.
 *
 * Library use: `runReads` on each side, then `compareReads(shared, fresh)`.
 * Command line (the managed flow's evidence layout):
 *   node cli-compare.mjs reads <cli> <project dir> <output dir>
 *   node cli-compare.mjs verdict <evidence dir>
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ROOT_MARK = '<ROOT>';

/** A read answered when it exits 0 and prints something. */
export function answeredOnZero({ status, out }) {
  return status === 0 && out.length > 0;
}

/**
 * `cycles` exits 1 when it lists circular imports and 0 when it lists none:
 * that is its contract, so `codegraph cycles || exit 1` works as a CI check
 * (src/bin/codegraph.ts). Its JSON answer is read either way; the exit status
 * must agree with the count it prints.
 */
export function cyclesAnswered({ status, out }) {
  let answer;
  try { answer = JSON.parse(out); } catch { return false; }
  if (!answer || !Number.isInteger(answer.count) || !Array.isArray(answer.cycles) || answer.cycles.length !== answer.count) return false;
  return status === (answer.count > 0 ? 1 : 0);
}

/** A read: the CLI arguments after the command, and the test that its output answers. */
export function readSpec(args, answered = args[0] === 'cycles' ? cyclesAnswered : answeredOnZero) {
  return { args, answered };
}

/**
 * The reads of the tester's flow on codegraph's own tree: the 25 it started
 * with, and an explore in plain words (tester concern 1 on part a), whose
 * name-substring lookups list names of equal length in the reader's order.
 */
export const CODEGRAPH_TREE_READS = [
  ['query', 'isCurrentOverlay', '--json', '--limit', '50'],
  ['query', 'hasCurrentDependencyOrder', '--json', '--limit', '50'],
  ['query', 'readProvenPriorCoverage', '--json', '--limit', '50'],
  ['query', 'requireProvenPriorReceipts', '--json', '--limit', '50'],
  ['query', 'dependencyReceipt', '--json', '--limit', '50'],
  ['query', 'readBaseDependencySchedule', '--json', '--limit', '50'],
  ['callers', 'dependencyReceipt', '--json', '--limit', '200'],
  ['callers', 'readBaseDependencySchedule', '--json', '--limit', '200'],
  ['callers', 'readBaseSynthesisEdgeSpan', '--json', '--limit', '200'],
  ['callers', 'requirePatch', '--json', '--limit', '500'],
  ['callers', 'DEPENDENCY_COVERAGE', '--json', '--limit', '200'],
  ['callees', 'tryDependencyPatch', '--json', '--limit', '500'],
  ['callees', 'publishOverlay', '--json', '--limit', '200'],
  ['callees', 'isCurrentOverlay', '--json', '--limit', '50'],
  ['impact', 'readBaseSynthesisEdgeSpan', '--json'],
  ['impact', 'dependencyReceipt', '--json'],
  ['node', '--file', 'src/shared/init.ts', '--symbols-only'],
  ['node', '--file', 'src/shared/replay-dependency-patch.ts', '--symbols-only'],
  ['node', 'isCurrentOverlay'],
  ['files', '--json', '--filter', 'src/shared'],
  ['affected', 'src/shared/replay-base-schedule.ts', '--json'],
  ['affected', 'src/shared/replay-dependency-schedule.ts', '--json'],
  ['explore', 'isCurrentOverlay', 'readProvenPriorCoverage', 'tryDependencyPatch'],
  ['explore', 'dependency receipt coverage of the predecessor proof'],
  ['context', 'how an unchanged shared sync decides to keep the overlay', '--format', 'json', '--no-code'],
  ['cycles', '--json'],
].map(args => readSpec(args));

/**
 * Run each read in `cwd`. `command` is the CLI as an argument vector: the
 * packaged `bin/codegraph`, or `[process.execPath, 'dist/bin/codegraph.js']`.
 * Returns the raw bytes; `root` is the path written as `<ROOT>` when compared.
 */
export function runReads({ command, cwd, env = process.env, reads = CODEGRAPH_TREE_READS, root = cwd, timeout = 600_000 }) {
  if (!Array.isArray(command) || command.length === 0) throw new Error('runReads: command must be a non-empty argument vector');
  const rows = reads.map((spec, i) => {
    const started = process.hrtime.bigint();
    const run = spawnSync(command[0], [...command.slice(1), ...spec.args], {
      cwd, env: { ...env, NO_COLOR: '1' }, maxBuffer: 1 << 30, timeout,
    });
    return {
      i, args: spec.args, status: run.status, signal: run.signal, error: run.error ? String(run.error.message) : null,
      ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      stdout: run.stdout ?? Buffer.alloc(0), stderr: run.stderr ?? Buffer.alloc(0),
    };
  });
  return { root, rows };
}

/** The managed flow's layout: `index.json` plus `<i>.out` and `<i>.err` per read. */
export function writeReads(dir, { root, rows }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const row of rows) {
    fs.writeFileSync(path.join(dir, `${row.i}.out`), row.stdout);
    fs.writeFileSync(path.join(dir, `${row.i}.err`), row.stderr);
  }
  const index = rows.map(({ i, args, status, signal, ms, stdout, stderr }) =>
    ({ i, args, status, signal, ms, stdoutBytes: stdout.length, stderrBytes: stderr.length }));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ root, index }, null, 2));
}

export function loadReads(dir) {
  const { root, index } = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  return { root, rows: index.map(row => ({ ...row,
    stdout: fs.readFileSync(path.join(dir, `${row.i}.out`)), stderr: fs.readFileSync(path.join(dir, `${row.i}.err`)) })) };
}

export function normalizeRoot(bytes, root) {
  return bytes.toString('utf8').split(root).join(ROOT_MARK);
}

function normalized({ root, rows }) {
  return rows.map(row => ({ ...row, out: normalizeRoot(row.stdout, root), err: normalizeRoot(row.stderr, root) }));
}

/** JSON with every array's members and every object's keys in one order, or the sorted lines of text. */
function canonical(text) {
  const sorted = value => {
    if (Array.isArray(value)) return value.map(sorted).map(item => JSON.stringify(item)).sort().map(item => JSON.parse(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
    }
    return value;
  };
  try { return `json:${JSON.stringify(sorted(JSON.parse(text)))}`; } catch { return `lines:${JSON.stringify(text.split('\n').sort())}`; }
}

/**
 * C3: what kind of difference two outputs hold. `order-only` when sorting every
 * JSON array (or the lines of text) makes them equal, else `content`. The byte
 * comparison stays the gate; this label only says what it found.
 */
export function multisetLabel(shared, fresh) {
  return canonical(shared) === canonical(fresh) ? 'order-only' : 'content';
}

function differenceLabel(a, b, fields) {
  if (fields.includes('status')) return 'content';
  return fields.every(field => multisetLabel(a[field], b[field]) === 'order-only') ? 'order-only' : 'content';
}

/** Compare two sides' reads. `state` is `equal`, `differ` or `UNKNOWN`. */
export function compareReads(shared, fresh, reads = CODEGRAPH_TREE_READS) {
  const a = normalized(shared);
  const b = normalized(fresh);
  const misaligned = [a, b].some(rows => rows.length !== reads.length ||
    rows.some((row, i) => JSON.stringify(row.args) !== JSON.stringify(reads[i].args)));
  if (misaligned) {
    return { state: 'UNKNOWN', reason: `the reads do not match the ${reads.length} expected (${a.length} shared, ${b.length} fresh)`,
      compared: Math.min(a.length, b.length), differences: [], emptyFresh: [], failedFresh: [], failingShared: [], failingFresh: [],
      labels: {} };
  }
  const differences = [];
  for (let i = 0; i < reads.length; i++) {
    const fields = ['status', 'out', 'err'].filter(field => a[i][field] !== b[i][field]);
    if (fields.length) {
      const first = [...a[i].out].findIndex((ch, k) => ch !== b[i].out[k]);
      differences.push({ args: reads[i].args, fields, label: differenceLabel(a[i], b[i], fields),
        sharedStatus: a[i].status, freshStatus: b[i].status,
        firstStdoutDifference: first, shared: a[i].out.slice(Math.max(0, first - 120), first + 240),
        fresh: b[i].out.slice(Math.max(0, first - 120), first + 240), sharedErr: a[i].err.slice(0, 400), freshErr: b[i].err.slice(0, 400) });
    }
  }
  const emptyFresh = b.filter(row => row.out.length === 0).map(row => row.args);
  const failedFresh = b.filter(row => row.status !== 0).map(row => ({ args: row.args, status: row.status }));
  // C2: a read is failing when its output does not answer by its own exit contract.
  const failing = rows => rows.filter((row, i) => !(reads[i].answered ?? answeredOnZero)(row))
    .map(row => ({ args: row.args, status: row.status, stdoutBytes: row.out.length }));
  const labels = {};
  for (const { label } of differences) labels[label] = (labels[label] ?? 0) + 1;
  return { state: differences.length ? 'differ' : 'equal', compared: reads.length, differences, labels, emptyFresh, failedFresh,
    failingShared: failing(a), failingFresh: failing(b) };
}

/**
 * C2: reads that fail or print nothing compare equal on both sides and prove
 * nothing, so every fresh read must answer. A symbol a state lacks is a read to
 * replace, not a failure to allow.
 */
export function readsUseful(comparison, reads = CODEGRAPH_TREE_READS) {
  return comparison.state !== 'UNKNOWN' && comparison.compared === reads.length && comparison.failingFresh.length === 0;
}

/** One line per difference, for an assertion message. */
export function describeDifferences(comparison) {
  if (comparison.state === 'UNKNOWN') return `UNKNOWN: ${comparison.reason}`;
  return comparison.differences.map(d => `${d.args.join(' ')}: ${d.fields.join('+')}`
    + `${d.label ? ` (${d.label})` : ''} at stdout ${d.firstStdoutDifference}`
    + ` shared ${JSON.stringify(d.shared.slice(0, 200))} fresh ${JSON.stringify(d.fresh.slice(0, 200))}`).join(' | ');
}

function compareStates(evidence, shared, fresh, reads) {
  return compareReads(loadReads(path.join(evidence, 'reads', shared)), loadReads(path.join(evidence, 'reads', fresh)), reads);
}

function jsonLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

/** The preload observer's rows for one observed command (`observe.cjs` in the managed flow). */
export function loadTrace(evidence, label) {
  const rows = jsonLines(path.join(evidence, `${label}-trace.jsonl`));
  const replays = rows.filter(row => row.event === 'replayOverlay');
  const exits = rows.filter(row => row.event === 'exit');
  return { replays: replays.map(row => row.dependencyExecution), discovery: replays.map(row => row.discovery),
    fallbacks: replays.map(row => row.sparsePublicationFallback ?? null),
    wholeGraphSynthesis: rows.filter(row => row.event === 'wholeGraphSynthesis').length,
    resolveOne: exits.reduce((n, row) => n + row.resolveOne, 0), processes: exits.length,
    maxRssKb: Math.max(0, ...exits.map(row => row.maxRssKb ?? 0)),
    status: JSON.parse(fs.readFileSync(path.join(evidence, `${label}-status.json`), 'utf8')) };
}

/** The reason code of a reason text: `unproved-synthesis-passes: a, b` is `unproved-synthesis-passes`. */
function reasonCode(reason) {
  return typeof reason === 'string' && reason.length ? reason.split(':')[0].trim() : null;
}

/** The route the preload observer saw: `unchanged` (no replay), `keyed`, or `fallback` with its reason code. */
export function observedRoute(trace) {
  if (trace.replays.length === 0) return { route: 'unchanged', reason: null };
  const last = trace.replays.length - 1;
  if (trace.replays.every(work => work && work.route === 'keyed' && !work.reason)) return { route: 'keyed', reason: null };
  return { route: 'fallback', reason: reasonCode(trace.replays[last]?.reason ?? trace.fallbacks?.[last] ?? null) };
}

/** The record's route in the observer's terms (plan 4.2: keyed, unchanged, rebuild:<reason>, refused:<reason>, edit-shape-fallback). */
function recordedRoute(route) {
  if (route === 'keyed' || route === 'unchanged') return route;
  if (route === 'edit-shape-fallback' || (typeof route === 'string' && route.startsWith('rebuild:'))) return 'fallback';
  // A refused sync publishes no replay: the observer sees none complete.
  if (typeof route === 'string' && route.startsWith('refused:')) return 'unchanged';
  return null;
}

/**
 * C4: the product's own per-invocation sync record (`CODEGRAPH_SYNC_RECORD`,
 * repair plan 4.2, written from part b1) against the preload observer of the
 * same sync: route, reason and the whole-graph synthesis count must agree.
 * `agree`, `disagree` (with the fields), or `UNKNOWN` when there is no record,
 * the record is partial or unreadable, or a field cannot be compared. UNKNOWN
 * is never a pass.
 */
export function crossCheckRecord(record, trace) {
  if (record === undefined || record === null) return { state: 'UNKNOWN', reason: 'no sync record', disagreements: [] };
  if (typeof record !== 'object' || record.complete !== true) {
    return { state: 'UNKNOWN', reason: 'a partial or unreadable sync record', disagreements: [] };
  }
  const observed = { ...observedRoute(trace), wholeGraphSynthesisCalls: trace.wholeGraphSynthesis };
  const recorded = { route: recordedRoute(record.route), reason: record.reason ?? null,
    wholeGraphSynthesisCalls: record.counters?.wholeGraphSynthesisCalls };
  const unknown = [];
  const disagreements = [];
  if (recorded.route === null) unknown.push(`route ${JSON.stringify(record.route)} is not a record route`);
  else if (recorded.route !== observed.route) disagreements.push('route');
  if (observed.route === 'fallback' && observed.reason === null) unknown.push('the observer saw no reason for the fallback');
  else if ((recorded.reason ?? null) !== observed.reason) disagreements.push('reason');
  if (!Number.isInteger(recorded.wholeGraphSynthesisCalls)) unknown.push('the record has no wholeGraphSynthesisCalls counter');
  else if (recorded.wholeGraphSynthesisCalls !== observed.wholeGraphSynthesisCalls) disagreements.push('wholeGraphSynthesisCalls');
  const state = disagreements.length ? 'disagree' : unknown.length ? 'UNKNOWN' : 'agree';
  return { state, disagreements, ...(unknown.length ? { reason: unknown.join('; ') } : {}), recorded, observed };
}

/** A sync's record file in the evidence directory: the parsed record, `undefined` when absent, `null` when unreadable. */
export function loadRecord(evidence, label) {
  const file = path.join(evidence, `${label}-record.json`);
  if (!fs.existsSync(file)) return undefined;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export const OBSERVED_SYNCS = ['init', 'sync-0-unchanged', 'sync-a', 'sync-a-unchanged', 'sync-b', 'sync-b-unchanged', 'sync-r', 'sync-r-unchanged'];

/** The managed flow's verdict: parity, controls, routes, unchanged syncs and the shared status. */
export function verdict(evidence, { reads = CODEGRAPH_TREE_READS } = {}) {
  const parity = {
    base: compareStates(evidence, 'shared-0', 'fresh-0', reads),
    editA: compareStates(evidence, 'shared-a', 'fresh-a', reads),
    editB: compareStates(evidence, 'shared-b', 'fresh-b', reads),
    revert: compareStates(evidence, 'shared-r', 'fresh-0', reads),
  };
  // Controls: the comparator must report a difference between trees that differ.
  const controls = {
    editAAgainstBase: compareStates(evidence, 'shared-a', 'fresh-0', reads),
    editBAgainstEditA: compareStates(evidence, 'shared-b', 'fresh-a', reads),
  };
  const traces = Object.fromEntries(OBSERVED_SYNCS.map(label => [label, loadTrace(evidence, label)]));
  const keyed = label => traces[label].processes > 0 && traces[label].replays.length > 0 && traces[label].replays.every(work =>
    work && work.route === 'keyed' && !work.reason && work.exactAttempts > 0) && traces[label].wholeGraphSynthesis === 0;
  // The resolver counter must count somewhere, or zero on an unchanged sync proves nothing.
  const counterLive = traces['sync-a'].resolveOne > 0 || traces['sync-b'].resolveOne > 0 || traces['sync-r'].resolveOne > 0;
  const unchanged = label => counterLive && traces[label].processes > 0 && traces[label].replays.length === 0 &&
    traces[label].resolveOne === 0;
  const generations = Object.values(traces).map(t => t.status.generation);
  const digest = name => fs.readFileSync(path.join(evidence, `digest-${name}.txt`), 'utf8').trim();
  const checks = {
    resolverCounterLive: counterLive,
    parityBase: parity.base.state === 'equal',
    parityEditA: parity.editA.state === 'equal',
    parityEditB: parity.editB.state === 'equal',
    parityRevert: parity.revert.state === 'equal',
    freshReadsUseful: Object.values(parity).every(p => readsUseful(p, reads)),
    sameTreeBase: digest('shared-0') === digest('fresh-0'),
    sameTreeEditA: digest('shared-a') === digest('fresh-a'),
    sameTreeEditB: digest('shared-b') === digest('fresh-b'),
    sameTreeRevert: digest('shared-r') === digest('fresh-0'),
    treesDiffer: new Set(['shared-0', 'shared-a', 'shared-b'].map(digest)).size === 3,
    controlEditADiffers: controls.editAAgainstBase.state === 'differ',
    controlEditBDiffers: controls.editBAgainstEditA.state === 'differ',
    syncAKeyed: keyed('sync-a'),
    syncBKeyed: keyed('sync-b'),
    unchangedAfterInit: unchanged('sync-0-unchanged'),
    unchangedAfterA: unchanged('sync-a-unchanged'),
    unchangedAfterB: unchanged('sync-b-unchanged'),
    unchangedAfterRevert: unchanged('sync-r-unchanged'),
    sharedMode: Object.values(traces).every(t => t.status.mode === 'shared'),
    sharedReady: Object.values(traces).every(t => t.status.state === 'ready'),
    noPendingChanges: Object.values(traces).every(t => t.status.pendingChanges &&
      t.status.pendingChanges.added + t.status.pendingChanges.modified + t.status.pendingChanges.removed === 0),
    oneGeneration: generations.length > 0 && generations.every(g => g && g === generations[0]),
  };
  const fresh = ['fresh-0', 'fresh-a', 'fresh-b'].map(name =>
    JSON.parse(fs.readFileSync(path.join(evidence, `${name}-status.json`), 'utf8')));
  checks.freshNotShared = fresh.every(status => status.mode !== 'shared');
  // C4: each sync's own record against the observer. A missing record is UNKNOWN, which never passes.
  const records = Object.fromEntries(OBSERVED_SYNCS.filter(label => label.startsWith('sync-'))
    .map(label => [label, crossCheckRecord(loadRecord(evidence, label), traces[label])]));
  const recordStates = Object.entries(records);
  checks.recordMatchesObserver = recordStates.some(([, r]) => r.state === 'disagree') ? false
    : recordStates.some(([, r]) => r.state === 'UNKNOWN')
      ? `UNKNOWN: ${recordStates.filter(([, r]) => r.state === 'UNKNOWN').map(([label, r]) => `${label} (${r.reason})`).join(', ')}`
      : true;
  const durationsFile = path.join(evidence, 'durations.jsonl');
  const durations = fs.existsSync(durationsFile) ? jsonLines(durationsFile) : [];
  const memory = durations.map(row => {
    const file = path.join(evidence, `${row.label}-trace.jsonl`);
    const exits = fs.existsSync(file) ? jsonLines(file).filter(r => r.event === 'exit') : [];
    return { ...row, maxRssKb: exits.length ? Math.max(...exits.map(r => r.maxRssKb ?? 0)) : null,
      heapLimitBytes: exits.find(r => r.mainThread)?.heapLimitBytes ?? null };
  });
  return { pass: Object.values(checks).every(value => value === true), checks,
    failing: Object.entries(checks).filter(([, value]) => value !== true).map(([name, value]) => (value === false ? name : `${name}: ${value}`)),
    parity, controls: Object.fromEntries(
      Object.entries(controls).map(([k, v]) => [k, { state: v.state, differing: v.differences.map(d => `${d.args.join(' ')} (${d.label})`) }])),
    records, traces, durations: memory, fresh: fresh.map(s => ({ mode: s.mode, state: s.state })) };
}

function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === 'reads') {
    const [cli, dir, out] = rest;
    writeReads(out, runReads({ command: [cli], cwd: dir, root: dir }));
  } else if (mode === 'verdict') {
    process.stdout.write(JSON.stringify(verdict(rest[0]), null, 2) + '\n');
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2));
