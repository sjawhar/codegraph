/**
 * The timed-run gate of the public R9 case runner (INFRA-6812, ruling 191a;
 * repair plan section 4.2, test design section 4, U1-U5).
 *
 * Each timed shared `sync` writes one record (`CODEGRAPH_SYNC_RECORD`), and
 * the gate judges the run by those records: a missing, partial, unreadable or
 * misbound record is UNKNOWN; a route other than the sample's own, or any
 * whole-population counter, is FAIL. The visited-to-population ratio is
 * reported and never gated. A record is bound to its run when the spawned
 * process wrote it (`pid`) or relaunched the process that wrote it
 * (`launcherPid`). The record fixtures below are written in the record's
 * contract shape (`brief-common.md`, "Record JSON"), not read from the module.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run as runCommand } from '../scripts/shared-graph/command.mjs';
import * as performance from '../scripts/shared-graph/performance.mjs';
import * as gate from '../scripts/shared-graph/timed-run-gate.mjs';
import { WHOLE_SCANS } from '../src/shared/sync-record';

const MODULE = path.resolve(__dirname, '..', 'scripts', 'shared-graph', 'timed-run-gate.mjs');

type Json = Record<string, any>;
type Reading = string | null | { error: string };
interface Run { timing: Json; companion: Json; timingExit: number; companionExit: number; records: Record<string, Reading> }

const PHASES = ['raw', 'post-extract', 'resolve-and-link', 'final', 'reopened', 'cli'];

/** A complete record for a keyed sync with no whole-population work. */
function keyedRecord(invocation: string, pid: number): Json {
  return {
    version: 1, invocation, pid, launcherPid: null, route: 'keyed', reason: null,
    counters: {
      replayRuns: 1, exactAttempts: 4, resolveOneCalls: 6, exactReplays: 0,
      wholeGraphSynthesisCalls: 0, wholeProjectPythonFingerprints: 0,
      wholeScansDuringResolve: Object.fromEntries(WHOLE_SCANS.map(scan => [scan, 0])),
    },
    visited: 12, population: 4000, complete: true,
  };
}

/** A run whose timing, companion and every record are clean: the gate passes it. */
function cleanRun(): Run {
  const records: Record<string, Reading> = {};
  let pid = 4100;
  const bind = (name: string, edit = true) => {
    const syncRecord = { invocation: `run-7f3a/${name}`, path: `sync-records/${name}.json`, pid: ++pid, edit };
    records[syncRecord.path] = JSON.stringify(keyedRecord(syncRecord.invocation, syncRecord.pid));
    return syncRecord;
  };
  const samples = [1, 2, 3, 4, 5].map(trial => ({
    trial, order: trial % 2 ? ['shared', 'stock'] : ['stock', 'shared'],
    arms: {
      shared: { seconds: 1.5, exit: 0, signal: null, syncRecord: bind(`timing-shared-trial-${trial}`) },
      stock: { seconds: 2.5, exit: 0, signal: null },
    },
    checkedIndexedChanges: true,
  }));
  const timing = {
    samples,
    medians: { stock: 2.5, shared: 1.5, ratio: 0.6, exceedsStock: false, failsOnePointFive: false },
    redControl: { delay: 4.75, stockSeconds: 2.5, sharedSeconds: 6.3, rejected: true, syncRecord: bind('timing-shared-delay-control') },
  };
  const replay = { type: 'replayOverlay', work: {
    dependencyExecution: { route: 'keyed', reason: null, exactAttempts: 4, producerVisits: 9 },
    rawReferencePopulation: 4000, rawReferencesVisited: 12, sealReferencesVisited: 3,
  } };
  const companion = {
    work: { tracedExit: 0, records: [replay, { type: 'settleBundleSynthesis', globalPasses: [] }], syncRecord: bind('companion-shared') },
    verdicts: Object.fromEntries(PHASES.map(phase => [phase, { state: 'pass' }])),
    gitSubprocesses: { checkedIndexedChanges: true, shared: { state: 'observed', calls: 7 }, stock: { state: 'observed', calls: 5 } },
  };
  return { timing, companion, timingExit: 0, companionExit: 0, records };
}

const trial = (run: Run, n: number) => run.timing.samples[n - 1].arms.shared.syncRecord;

/** Rewrite one record's JSON text in place. */
function editRecord(run: Run, syncRecord: Json, change: (record: Json) => void) {
  const record = JSON.parse(run.records[syncRecord.path] as string);
  change(record);
  run.records[syncRecord.path] = JSON.stringify(record);
}

const judge = (run: Run) => gate.judgeTimedRun(run);
const syncOf = (result: Json, syncRecord: Json) =>
  (result.report.syncs ?? []).find((sync: Json) => sync.invocation === syncRecord.invocation);

describe('timed-run gate: the test design\'s U1-U5', () => {
  it('U1: a timed sample with one whole-graph synthesis call fails while the companion is clean', () => {
    const run = cleanRun();
    editRecord(run, trial(run, 3), record => { record.counters.wholeGraphSynthesisCalls = 1; });
    const result = judge(run);
    expect(result.state).toBe('FAIL');
    expect(syncOf(result, trial(run, 3))?.failures).toEqual(['wholeGraphSynthesisCalls']);
    expect(syncOf(result, run.companion.work.syncRecord)?.state).toBe('PASS');
  });

  it('U2: a timed sample whose record is missing is UNKNOWN', () => {
    const run = cleanRun();
    delete run.records[trial(run, 1).path];
    const result = judge(run);
    expect(result.state).toBe('UNKNOWN');
    expect(syncOf(result, trial(run, 1))?.unknowns).toEqual(['missing']);
  });

  it('U3: a truncated record, and a complete record lacking a counter, are each UNKNOWN', () => {
    const truncated = cleanRun();
    const text = truncated.records[trial(truncated, 2).path] as string;
    truncated.records[trial(truncated, 2).path] = text.slice(0, Math.floor(text.length / 2));
    expect(judge(truncated).state).toBe('UNKNOWN');
    expect(syncOf(judge(truncated), trial(truncated, 2))?.unknowns).toEqual(['unreadable']);

    const lacking = cleanRun();
    editRecord(lacking, trial(lacking, 4), record => { delete record.counters.exactReplays; });
    expect(judge(lacking).state).toBe('UNKNOWN');
    expect(syncOf(judge(lacking), trial(lacking, 4))?.unknowns).toEqual(['schema-invalid: counters.exactReplays']);
  });

  it('U4: a root-config edit that visits every reference on the keyed route with zero counters passes, ratio reported', () => {
    const run = cleanRun();
    for (const n of [1, 2, 3, 4, 5]) editRecord(run, trial(run, n), record => { record.visited = 4000; record.population = 4000; });
    const attempt = run.companion.work.records[0].work;
    attempt.rawReferencesVisited = attempt.rawReferencePopulation;
    const result = judge(run);
    expect(result.state).toBe('PASS');
    for (const n of [1, 2, 3, 4, 5]) {
      expect(syncOf(result, trial(run, n))).toMatchObject({ state: 'PASS', visited: 4000, population: 4000, ratio: 1 });
    }
  });

  it('U5: a clean run passes (positive control)', () => {
    expect(judge(cleanRun()).state).toBe('PASS');
  });
});

type Rule = { name: string; state: 'PASS' | 'FAIL' | 'UNKNOWN'; finding?: string; change: (run: Run, target: Json) => void };
const setRecord = (change: (record: Json) => void) => (run: Run, target: Json) => editRecord(run, target, change);
// The record's whole scans, from the engine's list (src/shared/sync-record.ts).
const scans: readonly string[] = WHOLE_SCANS;

// One row per scorer rule that U1-U5 do not cover. Each row changes timed
// sample 2 of a clean run; `finding` is what the gate must name for it.
const RULES: Rule[] = [
  { name: 'a record file that cannot be read', state: 'UNKNOWN', finding: 'unreadable',
    change: (run, target) => { run.records[target.path] = { error: 'EACCES' }; } },
  { name: 'an empty record file, left by a sync that never exited', state: 'UNKNOWN', finding: 'partial',
    change: (run, target) => { run.records[target.path] = ''; } },
  { name: 'a record without complete', state: 'UNKNOWN', finding: 'partial',
    change: setRecord(record => { delete record.complete; }) },
  { name: 'a record with complete false', state: 'UNKNOWN', finding: 'partial',
    change: setRecord(record => { record.complete = false; }) },
  { name: 'a record lacking a whole scan', state: 'UNKNOWN', finding: 'schema-invalid: counters.wholeScansDuringResolve.getAllFiles',
    change: setRecord(record => { delete record.counters.wholeScansDuringResolve.getAllFiles; }) },
  { name: 'a negative counter', state: 'UNKNOWN', finding: 'schema-invalid: counters.replayRuns',
    change: setRecord(record => { record.counters.replayRuns = -1; }) },
  { name: 'a counter that is not a number', state: 'UNKNOWN', finding: 'schema-invalid: counters.exactReplays',
    change: setRecord(record => { record.counters.exactReplays = '0'; }) },
  { name: 'counters that are not an object', state: 'UNKNOWN', finding: 'schema-invalid: counters',
    change: setRecord(record => { record.counters = null; }) },
  { name: 'whole scans that are not an object', state: 'UNKNOWN', finding: 'schema-invalid: counters.wholeScansDuringResolve',
    change: setRecord(record => { record.counters.wholeScansDuringResolve = [0, 0, 0, 0, 0]; }) },
  { name: 'a counter the record does not define', state: 'UNKNOWN', finding: 'schema-invalid: counters.fullReplays',
    change: setRecord(record => { record.counters.fullReplays = 0; }) },
  { name: 'a whole scan the record does not define', state: 'UNKNOWN', finding: 'schema-invalid: counters.wholeScansDuringResolve.getAllEdges',
    change: setRecord(record => { record.counters.wholeScansDuringResolve.getAllEdges = 0; }) },
  { name: 'a visited count that is not a count', state: 'UNKNOWN', finding: 'schema-invalid: visited',
    change: setRecord(record => { record.visited = '12'; }) },
  { name: 'a reason that is a message', state: 'UNKNOWN', finding: 'schema-invalid: reason',
    change: setRecord(record => { record.route = 'rebuild:damaged-dependency-receipt'; record.reason = 'the receipt is damaged'; }) },
  { name: 'a reason that is not its route\'s', state: 'UNKNOWN', finding: 'schema-invalid: reason',
    change: setRecord(record => { record.route = 'rebuild:damaged-dependency-receipt'; record.reason = 'damaged-prior-dependency-guard'; }) },
  { name: 'a keyed record with a reason', state: 'UNKNOWN', finding: 'schema-invalid: reason',
    change: setRecord(record => { record.reason = 'damaged-dependency-receipt'; }) },
  { name: 'an edit-shape fallback without a reason', state: 'UNKNOWN', finding: 'schema-invalid: reason',
    change: setRecord(record => { record.route = 'edit-shape-fallback'; }) },
  { name: 'an edit-shape fallback whose reason is a message', state: 'UNKNOWN', finding: 'schema-invalid: reason',
    change: setRecord(record => { record.route = 'edit-shape-fallback'; record.reason = 'the overlay patch is unproved'; }) },
  { name: 'a record without launcherPid', state: 'UNKNOWN', finding: 'schema-invalid: launcherPid',
    change: setRecord(record => { delete record.launcherPid; }) },
  { name: 'a launcherPid that is not a pid', state: 'UNKNOWN', finding: 'schema-invalid: launcherPid',
    change: setRecord(record => { record.launcherPid = String(record.pid); }) },
  { name: 'a record of another version', state: 'UNKNOWN', finding: 'schema-invalid: version',
    change: setRecord(record => { record.version = 2; }) },
  { name: 'a route outside the record\'s routes', state: 'UNKNOWN', finding: 'schema-invalid: route',
    change: setRecord(record => { record.route = 'fallback'; }) },
  { name: 'a record whose pid is not the spawned pid', state: 'UNKNOWN', finding: 'pid',
    change: setRecord(record => { record.pid += 1; }) },
  { name: 'pid match: the spawned process wrote it, whatever launched that (positive control)', state: 'PASS',
    change: setRecord(record => { record.launcherPid = 1; }) },
  { name: 'launcherPid match: the process the spawned one relaunched wrote it (positive control)', state: 'PASS',
    change: setRecord(record => { record.launcherPid = record.pid; record.pid += 1000; }) },
  { name: 'neither: another process wrote it and another relaunched that', state: 'UNKNOWN', finding: 'pid',
    change: setRecord(record => { record.launcherPid = record.pid + 1; record.pid += 2; }) },
  { name: 'a record whose invocation is another invocation\'s', state: 'UNKNOWN', finding: 'invocation',
    change: setRecord(record => { record.invocation = 'run-7f3a/timing-shared-trial-1'; }) },
  { name: 'a sample without the pid spawnSync returned', state: 'UNKNOWN', finding: 'pid',
    change: (_run, target) => { delete target.pid; } },
  { name: 'a rebuild route', state: 'FAIL', finding: 'rebuild:damaged-dependency-receipt',
    change: setRecord(record => { record.route = 'rebuild:damaged-dependency-receipt'; record.reason = 'damaged-dependency-receipt'; }) },
  { name: 'a refused route', state: 'UNKNOWN', finding: 'refused:overlay-lock-unavailable',
    change: setRecord(record => { record.route = 'refused:overlay-lock-unavailable'; record.reason = 'overlay-lock-unavailable'; }) },
  { name: 'an edit-shape fallback', state: 'FAIL', finding: 'edit-shape-fallback',
    change: setRecord(record => { record.route = 'edit-shape-fallback'; record.reason = 'unproved-overlay-patch'; }) },
  { name: 'the unchanged route on an edit sample', state: 'FAIL', finding: 'unchanged',
    change: setRecord(record => { record.route = 'unchanged'; }) },
  { name: 'one exact replay', state: 'FAIL', finding: 'exactReplays',
    change: setRecord(record => { record.counters.exactReplays = 1; }) },
  { name: 'one whole-project Python fingerprint', state: 'FAIL', finding: 'wholeProjectPythonFingerprints',
    change: setRecord(record => { record.counters.wholeProjectPythonFingerprints = 1; }) },
  ...scans.map((scan): Rule => ({ name: `one ${scan} scan during resolve`, state: 'FAIL', finding: `wholeScansDuringResolve.${scan}`,
    change: setRecord(record => { record.counters.wholeScansDuringResolve[scan] = 1; }) })),
  { name: 'the keyed route replaying and resolving its own reach (positive control)', state: 'PASS',
    change: setRecord(record => { Object.assign(record.counters, { replayRuns: 3, exactAttempts: 40, resolveOneCalls: 90 }); }) },
  { name: 'a no-edit sample on the unchanged route (positive control)', state: 'PASS',
    change: (run, target) => { target.edit = false; editRecord(run, target, record => Object.assign(record, { route: 'unchanged' },
      { counters: { ...record.counters, replayRuns: 0, exactAttempts: 0, resolveOneCalls: 0 } })); } },
  { name: 'a no-edit sample on the keyed route', state: 'FAIL', finding: 'keyed',
    change: (_run, target) => { target.edit = false; } },
  { name: 'a no-edit sample that replays', state: 'FAIL', finding: 'replayRuns',
    change: (run, target) => { target.edit = false; editRecord(run, target, record => Object.assign(record, { route: 'unchanged' },
      { counters: { ...record.counters, replayRuns: 1, resolveOneCalls: 0 } })); } },
  { name: 'a no-edit sample that resolves', state: 'FAIL', finding: 'resolveOneCalls',
    change: (run, target) => { target.edit = false; editRecord(run, target, record => Object.assign(record, { route: 'unchanged' },
      { counters: { ...record.counters, replayRuns: 0, resolveOneCalls: 2 } })); } },
];

describe('timed-run gate: one row per rule', () => {
  it('holds every row it was written with', () => {
    // 38 written rows, and one row for each whole scan the engine counts.
    expect(RULES).toHaveLength(38 + WHOLE_SCANS.length);
    expect(new Set(RULES.map(rule => rule.name)).size).toBe(RULES.length);
  });

  // A record holds every scan the engine counts and the gate judges exactly
  // those: a scan the gate lacks makes every record schema-invalid, and one
  // it judges that the engine does not count is never nonzero.
  it('judges the same whole scans the engine counts', () => {
    expect(WHOLE_SCANS.length).toBeGreaterThan(5);
    expect([...gate.WHOLE_SCANS]).toEqual([...WHOLE_SCANS]);
  });

  it.each(RULES)('$name: $state', ({ state, finding, change }) => {
    const run = cleanRun();
    change(run, trial(run, 2));
    const result = judge(run);
    expect(result.state).toBe(state);
    const sync = syncOf(result, trial(run, 2));
    expect(sync?.state).toBe(state);
    const named = state === 'FAIL' ? sync?.failures : sync?.unknowns;
    if (finding) expect(named).toContain(finding);
    else expect([...(sync?.failures ?? ['absent']), ...(sync?.unknowns ?? [])]).toEqual([]);
  });

  it('keeps a rebuild record and its reason as evidence', () => {
    const run = cleanRun();
    editRecord(run, trial(run, 2), record => { record.route = 'rebuild:damaged-prior-dependency-receipt'; record.reason = 'damaged-prior-dependency-receipt'; });
    const sync = syncOf(judge(run), trial(run, 2));
    expect(sync).toMatchObject({ state: 'FAIL', route: 'rebuild:damaged-prior-dependency-receipt', reason: 'damaged-prior-dependency-receipt' });
    expect(sync.record).toEqual(JSON.parse(run.records[trial(run, 2).path] as string));
  });

  it('judges the delay control\'s record and the companion\'s own record by the same rules', () => {
    const delay = cleanRun();
    delete delay.records[delay.timing.redControl.syncRecord.path];
    expect(judge(delay).state).toBe('UNKNOWN');

    const companion = cleanRun();
    editRecord(companion, companion.companion.work.syncRecord, record => { record.counters.wholeGraphSynthesisCalls = 1; });
    const result = judge(companion);
    expect(result.state).toBe('FAIL');
    expect(syncOf(result, companion.companion.work.syncRecord)?.failures).toEqual(['wholeGraphSynthesisCalls']);
  });

  it('is UNKNOWN when a timed sample has no record binding, and names an empty enumeration', () => {
    const run = cleanRun();
    delete run.timing.samples[0].arms.shared.syncRecord;
    const result = judge(run);
    expect(result.state).toBe('UNKNOWN');
    expect(result.report.unknowns).toContain('timed sample 1: no record binding');

    const empty = cleanRun();
    empty.timing.samples = [];
    delete empty.timing.redControl.syncRecord;
    const none = judge(empty);
    expect(none.state).not.toBe('PASS');
    expect(none.report.unknowns).toContain('no timed shared invocation');
  });

  it('reports a FAIL over an UNKNOWN in the same run, and lists both', () => {
    const run = cleanRun();
    delete run.records[trial(run, 1).path];
    editRecord(run, trial(run, 5), record => { record.counters.exactReplays = 2; });
    const result = judge(run);
    expect(result.state).toBe('FAIL');
    expect(result.report.unknowns.length).toBeGreaterThan(0);
    expect(result.report.failures.length).toBeGreaterThan(0);
  });
});

describe('timed-run gate: command line', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  /** Write a run as the case runner leaves it: timing.json, companion.json and one file per record. */
  function writeRun(run: Run) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timed-run-gate-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify(run.timing));
    fs.writeFileSync(path.join(dir, 'companion.json'), JSON.stringify(run.companion));
    for (const [file, text] of Object.entries(run.records)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text as string);
    }
    return dir;
  }
  const score = (dir: string) => {
    const child = spawnSync(process.execPath, [MODULE, dir, '0', '0'], { encoding: 'utf8' });
    const written = path.join(dir, 'gate.json');
    return { status: child.status, gate: fs.existsSync(written) ? JSON.parse(fs.readFileSync(written, 'utf8')) : undefined };
  };

  it('exits 0 with state PASS for a clean run (positive control)', () => {
    const { status, gate: written } = score(writeRun(cleanRun()));
    expect(status).toBe(0);
    expect(written?.state ?? 'PASS').toBe('PASS');
  });

  it('reads each record when it scores: a record removed after the run is UNKNOWN, exit 2', () => {
    const run = cleanRun();
    const dir = writeRun(run);
    fs.rmSync(path.join(dir, trial(run, 3).path));
    const { status, gate: written } = score(dir);
    expect(written?.state).toBe('UNKNOWN');
    expect(status).toBe(2);
  });

  it('a record truncated after the run is UNKNOWN, exit 2', () => {
    const run = cleanRun();
    const dir = writeRun(run);
    const file = path.join(dir, trial(run, 3).path);
    fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2));
    const { status, gate: written } = score(dir);
    expect(written?.state).toBe('UNKNOWN');
    expect(status).toBe(2);
  });

  it('a run whose timing.json cannot be read is UNKNOWN, exit 2', () => {
    const dir = writeRun(cleanRun());
    fs.rmSync(path.join(dir, 'timing.json'));
    const { status, gate: written } = score(dir);
    expect(written?.state).toBe('UNKNOWN');
    expect(status).toBe(2);
  });

  it('a whole-population counter is FAIL, exit 1, distinct from UNKNOWN', () => {
    const run = cleanRun();
    editRecord(run, trial(run, 3), record => { record.counters.exactReplays = 1; });
    const { status, gate: written } = score(writeRun(run));
    expect(written?.state).toBe('FAIL');
    expect(status).toBe(1);
  });
});

describe('timed-run gate: what the case runner keeps for each timed invocation', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
  const results = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timed-run-bind-')); dirs.push(dir); return dir; };

  it('binds each invocation to its own record path through names the timed arm accepts', () => {
    const dir = results();
    const first = gate.bindSyncRecord({ results: dir, name: 'timing-shared-trial-1', run: 'run-7f3a', edit: true });
    const second = gate.bindSyncRecord({ results: dir, name: 'timing-shared-trial-2', run: 'run-7f3a', edit: true });
    expect(Object.keys(first.env).sort()).toEqual(['CODEGRAPH_SYNC_RECORD', 'CODEGRAPH_SYNC_RECORD_ID']);
    // The timed arm refuses these names (case.mjs:187).
    for (const name of Object.keys(first.env)) {
      expect(name.includes('TRACE') || name.includes('SNAPSHOT') || name === 'NODE_OPTIONS').toBe(false);
    }
    expect(first.env.CODEGRAPH_SYNC_RECORD).not.toBe(second.env.CODEGRAPH_SYNC_RECORD);
    expect(first.env.CODEGRAPH_SYNC_RECORD_ID).not.toBe(second.env.CODEGRAPH_SYNC_RECORD_ID);
    expect(path.resolve(dir, first.syncRecord.path)).toBe(first.env.CODEGRAPH_SYNC_RECORD);
    expect(first.syncRecord).toMatchObject({ invocation: first.env.CODEGRAPH_SYNC_RECORD_ID, edit: true });
    expect(fs.existsSync(first.env.CODEGRAPH_SYNC_RECORD)).toBe(false);
    // A name is a code, so it cannot reach outside the record directory.
    expect(() => gate.bindSyncRecord({ results: dir, name: '../trial-1', run: 'run-7f3a', edit: true })).toThrow(TypeError);
  });

  it('keeps the record, or missing, partial or unreadable, with the spawned pid', () => {
    const dir = results();
    const keep = (name: string, text?: string) => {
      const { env, syncRecord } = gate.bindSyncRecord({ results: dir, name, run: 'run-7f3a', edit: true });
      if (text !== undefined) fs.writeFileSync(env.CODEGRAPH_SYNC_RECORD, text);
      return gate.keepSyncRecord(dir, syncRecord, 4242);
    };
    const record = keyedRecord('x', 4242);
    expect(keep('present', JSON.stringify(record))).toMatchObject({ pid: 4242, captured: record });
    expect(keep('missing').captured).toBe('missing');
    expect(keep('truncated', JSON.stringify(record).slice(0, 20)).captured).toBe('unreadable');
    const { complete, ...partial } = record;
    expect(complete).toBe(true);
    expect(keep('partial', JSON.stringify(partial)).captured).toBe('partial');
  });
});

describe('timed-run gate: the records a harness run keeps for its timed syncs (performance.mjs)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  /**
   * A stand-in CLI in the shape of the real one: a launcher that execs node
   * (as `scripts/build-bundle.sh` does), and a CLI that relaunches itself, so
   * the process that writes the record is a child of the spawned pid. It
   * writes the record in the contract shape, with the route `FAKE_SYNC_ROUTE`
   * names (`none`: no record), and exits with `FAKE_EXIT` (default 0).
   */
  function fakeCli() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timed-run-ledger-'));
    dirs.push(dir);
    const cli = path.join(dir, 'cli.mjs');
    fs.writeFileSync(cli, `
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
if (!process.env.FAKE_RELAUNCHED) {
  const child = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit',
    env: { ...process.env, FAKE_RELAUNCHED: '1', CODEGRAPH_LAUNCHER_PID: String(process.pid) } });
  process.exit(child.status ?? 1);
}
const route = process.env.FAKE_SYNC_ROUTE;
if (process.env.CODEGRAPH_SYNC_RECORD && route !== 'none') {
  const scans = ${JSON.stringify(Object.fromEntries(WHOLE_SCANS.map(scan => [scan, 0])))};
  writeFileSync(process.env.CODEGRAPH_SYNC_RECORD, JSON.stringify({
    version: 1, invocation: process.env.CODEGRAPH_SYNC_RECORD_ID, pid: process.pid,
    launcherPid: Number(process.env.CODEGRAPH_LAUNCHER_PID), route,
    reason: route.startsWith('rebuild:') ? route.slice('rebuild:'.length) : null,
    counters: { replayRuns: 1, exactAttempts: 2, resolveOneCalls: 3, exactReplays: 0, wholeGraphSynthesisCalls: 0,
      wholeProjectPythonFingerprints: 0, wholeScansDuringResolve: scans },
    visited: 3, population: 40, complete: true,
  }), { flag: 'wx' });
}
process.exit(Number(process.env.FAKE_EXIT ?? 0));
`);
    const launcher = path.join(dir, 'codegraph');
    fs.writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o755 });
    const results = path.join(dir, 'results');
    fs.mkdirSync(results);
    const spawn = (route: string, wrap = false) => (env: Record<string, string>) => {
      const options = { env: { ...process.env, ...env, FAKE_SYNC_ROUTE: route }, encoding: 'utf8' as const };
      // A shell that runs the CLI and then exits itself does not exec it, so the CLI is the shell's child.
      return wrap ? spawnSync('sh', ['-c', '"$@"; exit $?', 'wrapper', launcher, 'sync'], options)
        : spawnSync(launcher, ['sync'], options);
    };
    return { dir, launcher, results, spawn };
  }

  it('binds each sync to its own record, written by the process the spawned CLI relaunched', () => {
    const { results, spawn } = fakeCli();
    const ledger = gate.syncRecordLedger(results, 'run-7f3a');
    const first = ledger.sync('newest PR 12 trial 1', true, spawn('keyed'));
    const second = ledger.sync('newest PR 12 trial 1', true, spawn('keyed'));
    expect([first.status, second.status]).toEqual([0, 0]);
    const verdict = ledger.verdict();
    expect(verdict).toMatchObject({ state: 'PASS', failures: [], unknowns: [] });
    expect(verdict.syncs).toHaveLength(2);
    const [one, two] = verdict.syncs;
    expect(one.path).not.toBe(two.path);
    expect(one.invocation).not.toBe(two.invocation);
    expect(one).toMatchObject({ label: 'newest PR 12 trial 1', pid: first.pid, state: 'PASS', route: 'keyed', ratio: 3 / 40 });
    expect(one.record.launcherPid).toBe(first.pid);
    expect(one.record.pid).not.toBe(first.pid);
  });

  it('fails the run on a rebuild record and keeps the record as evidence', () => {
    const { results, spawn } = fakeCli();
    const ledger = gate.syncRecordLedger(results);
    ledger.sync('trial 1', true, spawn('keyed'));
    ledger.sync('trial 2', true, spawn('rebuild:damaged-dependency-receipt'));
    const verdict = ledger.verdict();
    expect(verdict.state).toBe('FAIL');
    expect(verdict.failures).toEqual(['trial 2: rebuild:damaged-dependency-receipt']);
    expect(verdict.syncs[1].record).toMatchObject({ route: 'rebuild:damaged-dependency-receipt', reason: 'damaged-dependency-receipt' });
  });

  it('is UNKNOWN for a sync that wrote no record, and for a run that kept no sync', () => {
    const { results, spawn } = fakeCli();
    const ledger = gate.syncRecordLedger(results);
    ledger.sync('trial 1', true, spawn('keyed'));
    ledger.sync('trial 2', true, spawn('none'));
    expect(ledger.verdict()).toMatchObject({ state: 'UNKNOWN', failures: [], unknowns: ['trial 2: missing'] });
    expect(gate.syncRecordLedger(results).verdict()).toMatchObject({ state: 'UNKNOWN', unknowns: ['no timed shared invocation'] });
  });

  it('performance.mjs measures a profile under a shell and binds its record to the command the shell started', () => {
    const { dir, launcher, results } = fakeCli();
    const ledger = gate.syncRecordLedger(results);
    const measure = (label: string, exit: string) => ledger.sync(label, true, env => performance.measuredSync(runCommand,
      path.join(dir, `${label}.io`), launcher, ['sync'],
      { cwd: dir, env: { ...process.env, ...env, FAKE_SYNC_ROUTE: 'keyed', FAKE_EXIT: exit } }, { permitFailure: true }));
    const profile = measure('profile', '0');
    expect(profile.status).toBe(0);
    // The shell reads the I/O its waited child did, after the wait.
    expect(fs.readFileSync(path.join(dir, 'profile.io'), 'utf8')).toMatch(/^write_bytes: \d+$/m);
    expect(measure('failed', '3').status).toBe(3);
    const verdict = ledger.verdict();
    expect(verdict).toMatchObject({ state: 'PASS', failures: [], unknowns: [] });
    expect(verdict.syncs.map((sync: Json) => sync.record.launcherPid)).toEqual([profile.pid, verdict.syncs[1].pid]);
    expect(Number.isSafeInteger(profile.pid) && profile.pid > 0).toBe(true);
  });

  it('is UNKNOWN when the spawned pid is a shell that did not exec the CLI', () => {
    const { results, spawn } = fakeCli();
    const ledger = gate.syncRecordLedger(results);
    const result = ledger.sync('profile', true, spawn('keyed', true));
    expect(result.status).toBe(0);
    const verdict = ledger.verdict();
    expect(verdict).toMatchObject({ state: 'UNKNOWN', unknowns: ['profile: pid'] });
    expect(verdict.syncs[0].record.launcherPid).not.toBe(result.pid);
  });
});
