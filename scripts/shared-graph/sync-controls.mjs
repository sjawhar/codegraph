import { spawn } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PUBLIC_FIXTURE, REPO, Fixture, Unknown, sweepFile } from './repair-fixture.mjs';
import { defineCheck, isCheckFailure } from './check-failure.mjs';
import { compareRows } from './rows.mjs';

const require = createRequire(import.meta.url);
const faultPreload = fileURLToPath(new URL('./faults.cjs', import.meta.url));
const initArgs = ['init', '--yes', '--local-only'];
const pendingReason = 'verification did not finish';
const anchor = 'fixtureAnchor';
const provider = 'def existing_action():\n    return 1\n';
const addedSymbol = 'sweepAdded';
const siblingSymbol = 'sweepSibling';
const decoySymbol = 'standaloneDecoy';
const addedPath = 'src/added.ts';
const siblingPath = 'sibling.ts';
const decoyPath = 'decoy.ts';
const statusArgs = ['status', '--strict', '--json'];
const graphTables = ['files', 'nodes', 'edges', 'unresolved_refs'];
const readyTimeoutMs = 30_000;
const pauseTimeoutMs = 90_000;

// This input sequence reaches the keyed dependency patch in
// __tests__/shared-dependency-execution.test.ts (fixture and runIntact).
// Adding one unrelated TypeScript file does not establish a WAL predecessor.
const background = Array.from({ length: 4 }, (_, i) => i);
const walFiles = {
  'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
  'changing_provider.py': provider,
  'go.mod': 'module example.com/background\n\ngo 1.22\n',
  ...Object.fromEntries(background.map((i) => [`background${i}.go`,
    `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`])),
};
const established = Object.fromEntries(background.map((i) => [`established${i}.go`,
  `package background\nfunc unrelatedTarget${i}() {}\n`]));
const walSubject = {
  files: walFiles, old: 'existing_action', oldPath: 'changing_provider.py',
  added: 'new_action', path: 'changing_provider.py', body: `${provider}\ndef new_action():\n    return 2\n`,
};
const publicSubject = {
  files: PUBLIC_FIXTURE, old: anchor, oldPath: 'src/core.ts',
  added: addedSymbol, path: addedPath, body: sweepFile([addedSymbol]),
};

const stale = defineCheck('sync.pending-refusal', 'STALE_READ');
const stopped = defineCheck('sync.failed-marker-write', 'STALE_READ');
const beforePublish = defineCheck('sync.previous-reader', 'FALSE_REFUSAL');
const unchangedGraph = defineCheck('sync.previous-graph', 'ROW_MISMATCH');
const recovery = defineCheck('sync.retry', 'FALSE_REFUSAL');
const recoveredGraph = defineCheck('sync.retry-graph', 'ROW_MISMATCH');
const older = defineCheck('sync.older-reader', 'STALE_READ');

const CASES = Object.freeze({
  'pending-write-failure': { storage: true },
  'kill-after-pending': { window: 'initial-verification', at: 'start' },
  'kill-initial-verification': { window: 'initial-verification', at: 12 },
  'kill-late-wal': { window: 'late-revalidation', route: 'wal', publish: 'commit', at: 3, warm: true },
  'rearm-fallback': { window: 'late-revalidation', route: 'private-swap', publish: 'backup', at: 1, warm: true, fallback: true },
  'kill-late-private-swap': { window: 'late-revalidation', route: 'private-swap', publish: 'backup', at: 3, warm: true, fallback: true },
  'kill-pre-commit': { window: 'publication', route: 'wal', publish: 'commit', at: 'start', warm: true },
  'kill-pre-backup': { window: 'publication', route: 'private-swap', publish: 'backup', at: 'start', warm: true, fallback: true },
  'kill-pre-rename': { window: 'publication', route: 'private-swap', publish: 'rename', rename: true },
  'kill-mid-backup': { window: 'publication', route: 'private-swap', publish: 'backup', at: 'backup', warm: true, fallback: true },
  'older-reader': { older: true },
});

const packaged = (cli, file) => join(dirname(realpathSync(cli)), '..', 'lib', 'dist', file);
const query = (symbol) => ['query', symbol, '--json'];
const json = (stdout) => {
  try { return JSON.parse(stdout); } catch { return null; }
};
const resultNames = (result) => {
  const value = result.status === 0 ? json(result.stdout) : null;
  return Array.isArray(value) ? value.map(({ node }) => `${node?.name}@${node?.filePath}`) : null;
};
function captures(file) {
  if (!existsSync(file)) return [];
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    throw new Unknown(`cannot read phase or fault receipts at ${file}: ${error.message}`);
  }
}
const outcome = ({ status, signal }) => signal ?? status;

function locatePair(fixture) {
  const local = join(fixture.checkout, '.codegraph');
  const overlays = readdirSync(local).filter((entry) => /^overlay-.+\.db$/.test(entry));
  if (overlays.length !== 1) throw new Unknown(`expected one attached overlay in ${local}, saw ${overlays.length}`, fixture);
  const overlay = join(local, overlays[0]);
  const repoDir = join(fixture.store, REPO);
  const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
  if (!generation) throw new Unknown('the base store has no published generation', fixture);
  return { overlay, generation, marker: `${overlay}.refusal`, base: join(repoDir, 'bases', generation, 'codegraph.db') };
}

function expectReady(result, label, fixture) {
  if (result.status !== 0) throw new Unknown(`${label} exited ${outcome(result)}`, fixture);
  return result;
}

// Prove that the decoy would answer from the same checkout in standalone mode.
function installDecoy(fixture) {
  const cwd = join(fixture.root, 'decoy');
  const extra = { CODEGRAPH_SHARED_CONFIG: undefined, XDG_CONFIG_HOME: fixture.freshXdg };
  mkdirSync(cwd);
  writeFileSync(join(cwd, decoyPath), `export function ${decoySymbol}() { return 17; }\n`);
  expectReady(fixture.codegraph(cwd, initArgs, { label: 'decoy-init', extra }), 'decoy init', fixture);
  copyFileSync(join(cwd, '.codegraph', 'codegraph.db'), join(fixture.checkout, '.codegraph', 'codegraph.db'));
  const decoy = fixture.codegraph(fixture.checkout, query(decoySymbol), { label: 'decoy-positive', extra });
  if (!isDeepStrictEqual(resultNames(decoy), [`${decoySymbol}@${decoyPath}`])) {
    throw new Unknown('standalone positive control did not read the copied decoy', fixture);
  }
}

function openReader(DatabaseConnection, pair) {
  const connection = DatabaseConnection.openShared(pair.overlay, pair.base);
  try {
    const db = connection.getDb();
    // The shared connection pins WAL snapshots itself. A sealed overlay also
    // needs an explicit read transaction to keep its original inode pinned.
    if (db.pragma('main.journal_mode', { simple: true }) !== 'wal') db.exec('BEGIN');
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

function graphRows(connection) {
  const db = connection.getDb();
  return graphTables.map((table) => db.prepare(`SELECT * FROM temp.${table}`).all().map((row) => JSON.stringify(row)).sort());
}

function markerIsPending(pair) {
  return existsSync(pair.marker) && statSync(pair.marker).isFile() && isDeepStrictEqual(
    json(readFileSync(pair.marker, 'utf8')), { generation: pair.generation, pending: true, reason: pendingReason });
}

// Task 0's inventory follows the real marker API. Intercept only the requested
// overlay's atomic temporary-file write, before the first verification receipt.
function storagePreload(fixture, pair, ready, release) {
  const file = join(fixture.root, 'fail-pending-write.cjs');
  writeFileSync(file, `const { isMainThread } = require('node:worker_threads');
if (isMainThread) {
  const fs = require('node:fs');
  const write = fs.writeFileSync;
  const marker = ${JSON.stringify(pair.marker)};
  const ready = ${JSON.stringify(ready)};
  const release = ${JSON.stringify(release)};
  fs.writeFileSync = function (path, data, ...args) {
    if (typeof path === 'string' && path.startsWith(marker + '.') && path.endsWith('.tmp') &&
        JSON.parse(data).pending === true) {
      write(ready, JSON.stringify({ pid: process.pid, path, attempted: JSON.parse(data) }), { flag: 'wx' });
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + ${pauseTimeoutMs};
      while (!fs.existsSync(release) && performance.now() < deadline) Atomics.wait(gate, 0, 0, 10);
      if (!fs.existsSync(release)) throw new Error('pending marker fault gate expired');
      write(ready + '.injected.receipt', JSON.stringify({ pid: process.pid, path, code: 'EACCES' }), { flag: 'wx' });
      throw Object.assign(new Error('EACCES: injected pending marker write failure'), { code: 'EACCES', path });
    }
    return write.call(this, path, data, ...args);
  };
  require('node:module').syncBuiltinESMExports();
}
`);
  return file;
}

async function withStoppedWriter(fixture, pair, spec, whilePaused) {
  const ready = join(fixture.root, 'writer-ready.receipt');
  const release = join(fixture.root, 'writer-release');
  const receipts = join(fixture.root, 'windows.jsonl');
  const { window, route, at } = spec;
  const preload = [faultPreload];
  const harness = { receipts };
  const plan = spec.storage || spec.rename ? { mode: 'inventory', dir: fixture.root } : {
    mode: 'pause', window, ...(route ? { route } : {}), at, ready, release, timeoutMs: pauseTimeoutMs, dir: fixture.root,
  };
  if (spec.rename) Object.assign(harness, { kind: 'overlay', ready, release });
  if (spec.fallback) {
    const patchModule = packaged(fixture.cli, 'shared/replay-patch-storage.js');
    if (!existsSync(patchModule)) throw new Unknown(`missing packaged fallback class at ${patchModule}`, fixture);
    Object.assign(plan, { transition: 'unproved-patch', patchModule });
  }
  if (spec.storage) preload.push(storagePreload(fixture, pair, ready, release));
  const child = spawn(fixture.cli, ['sync'], { cwd: fixture.checkout, env: fixture.env(fixture.checkout, {
    NODE_OPTIONS: preload.map((path) => `--require ${JSON.stringify(path)}`).join(' '),
    CODEGRAPH_HARNESS_FAULT: JSON.stringify(harness), CODEGRAPH_FAULT_PLAN: JSON.stringify(plan),
  }), stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [], stderr = [];
  child.stdout.on('data', (data) => stdout.push(data));
  child.stderr.on('data', (data) => stderr.push(data));
  let closed = false, spawnError;
  child.once('error', (error) => { spawnError = error; });
  const completion = new Promise((resolve) => child.once('close', (status, signal) => {
    closed = true;
    const label = 'interrupted-sync';
    const result = { status, signal, pid: child.pid, stdout: join(fixture.root, `${label}.stdout`),
      stderr: join(fixture.root, `${label}.stderr`) };
    writeFileSync(result.stdout, Buffer.concat(stdout));
    writeFileSync(result.stderr, Buffer.concat(stderr));
    writeFileSync(join(fixture.root, `${label}.json`), JSON.stringify(result));
    fixture.streams.push({ label, ...result });
    resolve(result);
  }));
  const deadlineTimer = setTimeout(() => child.kill('SIGKILL'), readyTimeoutMs + pauseTimeoutMs);

  try {
    const deadline = performance.now() + readyTimeoutMs;
    let readyRecord;
    while (readyRecord == null && !closed && performance.now() < deadline) {
      if (existsSync(ready)) readyRecord = json(readFileSync(ready, 'utf8'));
      if (readyRecord == null) await delay(10);
    }
    const childPid = spec.rename ? readyRecord : readyRecord?.pid;
    if (closed || !Number.isInteger(childPid) || childPid !== child.pid) {
      throw new Unknown(`writer did not pause at ${window ?? 'pending write'}/${route ?? '-'}/${at ?? (spec.rename ? 'rename' : '-')}` +
        (spawnError ? ` (${spawnError.message})` : ''), fixture);
    }
    const windows = captures(receipts).filter(({ pid }) => pid === child.pid);
    verifyPause(fixture, pair, spec, readyRecord, windows, child.pid);
    whilePaused();
    if (spec.storage) writeFileSync(release, 'release');
    else if (!child.kill('SIGKILL')) throw new Unknown(`could not signal writer PID ${child.pid}`, fixture);
    const result = await completion;
    if (spec.storage) {
      const injected = `${ready}.injected.receipt`;
      if (!existsSync(injected) || !isDeepStrictEqual(json(readFileSync(injected, 'utf8')),
        { pid: child.pid, path: readyRecord.path, code: 'EACCES' })) {
        throw new Unknown(`writer ${child.pid} did not inject the marker write error`, fixture);
      }
      if (result.status === null) throw new Unknown(`marker fault writer exited by ${result.signal}`, fixture);
      const detail = { subject: 'pending-write-failure', path: pair.marker };
      stopped.assert(result.status !== 0 && captures(receipts).length === 0, detail,
        'sync accepted the failed marker write or started verification after the failure');
    } else if (result.signal !== 'SIGKILL') {
      throw new Unknown(`writer ${child.pid} exited ${outcome(result)} instead of SIGKILL`, fixture);
    }
  } finally {
    clearTimeout(deadlineTimer);
    if (!closed) child.kill('SIGKILL');
    await completion;
  }
}

function verifyPause(fixture, pair, spec, ready, windows, pid) {
  const { window, route = null, publish, at } = spec;
  const detail = { subject: fixture.caseName, path: pair.marker };
  if (spec.storage) {
    stopped.assert(isDeepStrictEqual(ready.attempted, { generation: pair.generation, pending: true, reason: pendingReason }) &&
      windows.length === 0, detail, 'a pending write was attempted with the wrong marker or after verification started');
    return;
  }
  const last = windows.at(-1);
  if (last?.edge !== 'start' || last.window !== window || last.route !== route || last.publish !== publish ||
      (!spec.rename && (ready.thread !== 0 || ready.window !== window || ready.route !== route ||
        (ready.publish ?? undefined) !== publish || ready.at !== at)) ||
      (Number.isInteger(at) && (typeof ready.op !== 'string' || !Number.isInteger(ready.ordinal) || ready.ordinal < at))) {
    throw new Unknown(`writer ${pid} did not reach the expected ${window}/${route ?? '-'}/${publish ?? '-'} receipt`, fixture);
  }
  if (at === 'backup' && (ready.op !== 'sqlite.backup' || ready.path !== pair.overlay ||
      !Number.isInteger(ready.remainingPages) || !Number.isInteger(ready.totalPages) ||
      !(0 < ready.remainingPages && ready.remainingPages < ready.totalPages))) {
    throw new Unknown('SQLite backup did not report pages copied and pages remaining for the live overlay', fixture);
  }
  const insideVerification = Number.isInteger(at) && at > 1;
  if (!insideVerification && !spec.fallback) return;
  const records = captures(join(fixture.root, `faults.${pid}.jsonl`)).filter(({ thread }) => thread === 0);
  if (insideVerification && !records.some((r) => r.kind === 'call' && r.window === window && r.route === route &&
      r.argv?.includes('ls-files') && r.argv.includes(fixture.checkout) && r.threw === false)) {
    throw new Unknown(`writer ${pid} paused before enumerating the checkout's inputs in ${window}`, fixture);
  }
  if (!spec.fallback) return;
  const wal = records.findIndex((r) => r.kind === 'window' && r.window === 'late-revalidation' && r.route === 'wal' &&
    r.edge === 'start' && r.publish === 'commit');
  const transitions = records.flatMap((r, i) => r.kind === 'transition' && r.transition === 'unproved-patch' ? [i] : []);
  const staged = records.findIndex((r) => r.kind === 'window' && r.window === 'late-revalidation' && r.route === 'private-swap' &&
    r.edge === 'start' && r.publish === 'backup');
  if (wal < 0 || transitions.length !== 1 || !(wal < transitions[0] && transitions[0] < staged)) {
    throw new Unknown('the first WAL late receipt did not trigger one packaged fallback into private-swap verification', fixture);
  }
  stale.assert(records.slice(transitions[0] + 1, staged).some((r) => r.op === 'renameSync' && r.dest === pair.marker && !r.threw),
    detail, 'fallback entered private-swap verification without rewriting the pending marker');
}

async function checkWriterWindow(fixture, spec, subject, DatabaseConnection) {
  const { checkout, fresh } = fixture;
  const sibling = join(fixture.root, 'sibling');
  fixture.git(fixture.source, ['worktree', 'add', '-q', '--detach', sibling, 'HEAD']);
  writeFileSync(join(sibling, siblingPath), `export function ${siblingSymbol}() { return 7; }\n`);
  expectReady(fixture.codegraph(sibling, initArgs, { label: 'sibling-init' }), 'sibling init', fixture);
  if (spec.warm) {
    for (const [path, body] of Object.entries(established)) {
      writeFileSync(join(checkout, path), body);
      writeFileSync(join(fresh, path), body);
    }
    expectReady(fixture.codegraph(checkout, ['sync'], { label: 'warm-sync' }), 'warm sync', fixture);
  }
  installDecoy(fixture);
  const pair = locatePair(fixture);
  const { old, oldPath, added, path, body } = subject;
  const detail = { subject: fixture.caseName, path: pair.overlay };
  const read = (symbol, label, cwd = checkout) => fixture.codegraph(cwd, query(symbol), { label });
  const oldCli = read(old, 'before-old');
  const absentCli = read(added, 'before-new');
  const siblingCli = read(siblingSymbol, 'before-sibling', sibling);
  const absentDecoy = read(decoySymbol, 'before-decoy');
  if (!resultNames(oldCli)?.includes(`${old}@${oldPath}`) || !isDeepStrictEqual(resultNames(absentCli), []) ||
      !isDeepStrictEqual(resultNames(absentDecoy), []) || !resultNames(siblingCli)?.includes(`${siblingSymbol}@${siblingPath}`) ||
      existsSync(pair.marker)) {
    throw new Unknown('the old graph, sibling, decoy, or absent edit did not match the fixture', fixture);
  }

  writeFileSync(join(checkout, path), body);
  writeFileSync(join(fresh, path), body);
  expectReady(fixture.codegraph(fresh, initArgs, { label: 'oracle-init' }), 'independent fresh index', fixture);
  const reader = openReader(DatabaseConnection, pair);
  try {
    const previous = graphRows(reader);
    if (previous.some((rows) => rows.length === 0)) throw new Unknown('held reader did not enumerate all four graph tables', fixture);
    const pending = !spec.storage && spec.window !== 'publication';
    const assertReaders = (when) => {
      const actual = read(old, `${when}-old`);
      const decoy = read(decoySymbol, `${when}-decoy`);
      if (pending) {
        const hasPendingMarker = markerIsPending(pair);
        if (hasPendingMarker) copyFileSync(pair.marker, join(fixture.root, `${when}-pending.json`));
        const status = fixture.codegraph(checkout, statusArgs, { label: `${when}-strict` });
        const state = json(status.stdout);
        stale.assert(hasPendingMarker && [actual, decoy].every((r) => r.status === 1 && r.stdout === '') &&
          status.status === 1 && state?.state === 'needs-rebase' && state.mode === 'shared' &&
          state.generation === pair.generation && state.refusal === pendingReason, detail,
        `${when}: shared query or strict status did not refuse the pending generation`);
      } else {
        const unpublished = read(added, `${when}-new`);
        beforePublish.assert(!existsSync(pair.marker) && [actual, unpublished, decoy].every((r) => r.status === 0), detail,
          `${when}: a fresh reader could not read the previously published graph`);
        unchangedGraph.assert(actual.stdout === oldCli.stdout && actual.stderr === oldCli.stderr &&
          unpublished.stdout === absentCli.stdout && unpublished.stderr === absentCli.stderr &&
          decoy.stdout === absentDecoy.stdout && decoy.stderr === absentDecoy.stderr, detail,
        `${when}: the CLI read a different graph before publication`);
        const freshReader = openReader(DatabaseConnection, pair);
        try {
          unchangedGraph.assert(isDeepStrictEqual(graphRows(freshReader), previous), detail,
            `${when}: fresh graph rows changed before publication`);
        } finally { freshReader.close(); }
      }
      const neighbor = read(siblingSymbol, `${when}-sibling`, sibling);
      unchangedGraph.assert(neighbor.status === 0 && neighbor.stdout === siblingCli.stdout && neighbor.stderr === siblingCli.stderr,
        detail, `${when}: the populated sibling checkout changed`);
      unchangedGraph.assert(isDeepStrictEqual(graphRows(reader), previous), detail, `${when}: the held snapshot changed`);
    };
    await withStoppedWriter(fixture, pair, spec, () => assertReaders('paused'));
    assertReaders('stopped');
    const retry = fixture.codegraph(checkout, ['sync'], { label: 'retry-sync' });
    const published = read(added, 'retry-new');
    const stillAbsent = read(decoySymbol, 'retry-decoy');
    recovery.assert(retry.status === 0 && !existsSync(pair.marker) &&
      resultNames(published)?.includes(`${added}@${path}`) && isDeepStrictEqual(resultNames(stillAbsent), []),
    detail, 'healthy retry did not publish the edit and remove the refusal marker');
    const current = openReader(DatabaseConnection, pair);
    try {
      const oracle = new DatabaseSync(join(fresh, '.codegraph', 'codegraph.db'), { readOnly: true });
      try {
        const counts = compareRows(oracle, current.getDb(), 'temp', fixture.caseName, {
          zero: spec.warm ? ['unresolved_refs'] : [],
        });
        writeFileSync(join(fixture.root, 'retry-rows.json'), JSON.stringify(counts));
      } catch (error) {
        if (isCheckFailure(error)) throw error;
        throw recoveredGraph.fail(detail, error.message);
      } finally { oracle.close(); }
    } finally { current.close(); }
    unchangedGraph.assert(isDeepStrictEqual(graphRows(reader), previous), detail, 'healthy retry changed the held graph');
  } finally { reader.close(); }
}

function checkOlderReader(fixture, cli) {
  installDecoy(fixture);
  const pair = locatePair(fixture);
  const { beginVerification, endVerification } = require(packaged(cli, 'shared/store.js'));
  if (typeof beginVerification !== 'function' || typeof endVerification !== 'function') {
    throw new Unknown('packaged pending marker writer is unavailable', fixture);
  }
  const read = (symbol, label) => fixture.codegraph(fixture.checkout, query(symbol), { label });
  const healthy = read(anchor, 'older-before');
  const absent = read(decoySymbol, 'older-before-decoy');
  if (!resultNames(healthy)?.includes(`${anchor}@src/core.ts`) || !isDeepStrictEqual(resultNames(absent), [])) {
    throw new Unknown('baseline could not read its own attached graph with the standalone decoy present', fixture);
  }
  // The exact older CLI owns this base and overlay. Write the new format beside
  // that overlay using the candidate package, even when its engine ID differs.
  beginVerification(pair.overlay, pair.generation);
  try {
    if (!markerIsPending(pair)) throw new Unknown('candidate did not place its pending marker on the baseline overlay', fixture);
    copyFileSync(pair.marker, join(fixture.root, 'older-pending.json'));
    const refused = [read(anchor, 'older-pending-old'), read(decoySymbol, 'older-pending-decoy')];
    older.assert(refused.every((r) => r.status === 1 && r.stdout === ''), { subject: fixture.caseName, path: pair.marker },
      'the older CLI answered while the new pending marker and populated standalone decoy were present');
  } finally { endVerification(pair.overlay); }
  const restored = read(anchor, 'older-restored');
  recovery.assert(restored.status === healthy.status && restored.stdout === healthy.stdout && restored.stderr === healthy.stderr,
    { subject: fixture.caseName, path: pair.overlay }, 'the old shared graph did not return after removing the marker');
}

export async function runSyncControls({ cli, baseline, source, scratch, caseName }) {
  const executed = [], unknown = [];
  const names = caseName === undefined ? Object.keys(CASES) : [caseName];
  for (const name of names) {
    if (!Object.hasOwn(CASES, name)) {
      unknown.push(`${name}: no such sync control`);
      continue;
    }
    const spec = CASES[name];
    if (spec.older && !baseline) {
      unknown.push(`${name}: exact older CLI was not supplied`);
      continue;
    }
    const cell = mkdtempSync(join(scratch, `${name}-`));
    let fixture;
    let verdict;
    try {
      const subject = spec.warm ? walSubject : publicSubject;
      fixture = new Fixture(cell, 'fixture', subject.files, { cli: spec.older ? baseline : cli,
        extraEnv: { GIT_ALLOW_PROTOCOL: 'file' } });
      fixture.caseName = name;
      fixture.setUp();
      if (spec.older) checkOlderReader(fixture, cli);
      else await checkWriterWindow(fixture, spec, subject, require(packaged(cli, 'db/index.js')).DatabaseConnection);
      executed.push(name);
      verdict = { result: 'pass' };
    } catch (error) {
      if (isCheckFailure(error)) {
        error.fixture = fixture;
        verdict = { result: 'fail', code: error.code, check: error.check, detail: error.detail, message: error.message };
        throw error;
      }
      if (error instanceof Unknown || ['ETIMEDOUT', 'ENOENT', 'ENOTDIR', 'EACCES', 'MODULE_NOT_FOUND'].includes(error.code)) {
        unknown.push(`${name}: ${error.message} (${fixture?.root ?? cell})`);
        verdict = { result: 'unknown', message: error.message };
        continue;
      }
      throw error;
    } finally {
      writeFileSync(join(cell, 'case-result.json'), JSON.stringify({
        case: name, source, cli: fixture?.cli, ...(verdict ?? { result: 'unknown', message: 'control did not finish' }),
        streams: fixture?.streams ?? [],
      }, null, 2));
    }
  }
  return { executed, unknown };
}
