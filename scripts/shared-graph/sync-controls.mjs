import { spawn } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PUBLIC_FIXTURE, REPO, Fixture, Unknown, sweepFile } from './repair-fixture.mjs';
import { defineCheck, isCheckFailure } from './check-failure.mjs';
import { openLegacyIndex } from './legacy-index.mjs';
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
// Readers that start while the writer is paused in its build answer well inside its pause.
const buildReadTimeoutMs = 30_000;
// Readers that start while the writer is paused in its publication must still wait this long.
const publicationHoldMs = 2_000;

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
// A reader must not answer while a writer publishes: it could read a half-published state.
const publicationWait = defineCheck('sync.publication-wait', 'STALE_READ');
// A reader must not wait for a writer's build (ruling 219, spec R6).
const buildRead = defineCheck('sync.build-read', 'READ_BUDGET');

const CASES = Object.freeze({
  'pending-write-failure': { storage: true },
  'kill-after-pending': { window: 'initial-verification', at: 'start' },
  'kill-initial-verification': { window: 'initial-verification', at: 12 },
  // The WAL route checks its inputs inside its publication transaction, before COMMIT.
  'kill-publication-wal': { window: 'publication', route: 'wal', publish: 'commit', at: 3, warm: true },
  'rearm-fallback': { window: 'late-revalidation', route: 'private-swap', publish: 'rename', at: 1, warm: true, fallback: true },
  'kill-late-private-swap': { window: 'late-revalidation', route: 'private-swap', publish: 'rename', at: 3, warm: true, fallback: true },
  'kill-pre-commit': { window: 'publication', route: 'wal', publish: 'commit', at: 'start', warm: true },
  'kill-pre-rename': { window: 'publication', route: 'private-swap', publish: 'rename', rename: true },
  'older-reader': { older: true },
});

const sweepRoutes = Object.freeze({
  initial: { window: 'initial-verification' },
  // The WAL route's input checks, COMMIT and cleanup, all in its publication window.
  'publication-wal': { window: 'publication', route: 'wal', publish: 'commit', warm: true },
  'late-private-swap': { window: 'late-revalidation', route: 'private-swap', publish: 'rename' },
  // The private-swap late revalidation that a forced WAL fallback reaches.
  'late-fallback': { window: 'late-revalidation', route: 'private-swap', publish: 'rename', warm: true, fallback: true },
});
const sweepCase = /^fault-sweep-(initial|publication-wal|late-private-swap|late-fallback)-(census|EACCES|ELOOP|EIO|EMFILE|Error)(?:-([1-9]\d*)-([1-9]\d*))?$/;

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

// A WAL publication adds the ID of its attempt, a random UUID, to the pending marker.
const attemptId = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
function markerIsPending(pair) {
  if (!existsSync(pair.marker) || !statSync(pair.marker).isFile()) return false;
  const value = json(readFileSync(pair.marker, 'utf8'));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const { attempt, ...marker } = value;
  return (attempt === undefined || (typeof attempt === 'string' && attemptId.test(attempt))) &&
    isDeepStrictEqual(marker, { generation: pair.generation, pending: true, reason: pendingReason });
}

// Task 0's inventory follows the real marker API. Intercept only the requested
// overlay's atomic temporary-file write, before the first verification receipt.
// The writer may name the overlay directory through a descriptor it holds
// (/proc/self/fd/N/<name>), so compare real directories.
function storagePreload(fixture, pair, ready, release) {
  const file = join(fixture.root, 'fail-pending-write.cjs');
  const marker = join(realpathSync(dirname(pair.marker)), basename(pair.marker));
  writeFileSync(file, `const { isMainThread } = require('node:worker_threads');
if (isMainThread) {
  const fs = require('node:fs');
  const { basename, dirname, join } = require('node:path');
  const write = fs.writeFileSync;
  const marker = ${JSON.stringify(marker)};
  const ready = ${JSON.stringify(ready)};
  const release = ${JSON.stringify(release)};
  const real = (path) => {
    try { return join(fs.realpathSync(dirname(path)), basename(path)); } catch { return path; }
  };
  fs.writeFileSync = function (path, data, ...args) {
    if (typeof path === 'string' && path.endsWith('.tmp') && real(path).startsWith(marker + '.') &&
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

// Stops the writer once `whilePaused` settles, and returns performance.now() at the stop.
async function withStoppedWriter(fixture, pair, spec, whilePaused) {
  let stoppedAt;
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
  if (spec.fallback) Object.assign(plan, fallbackPlan(fixture));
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
    await whilePaused();
    stoppedAt = performance.now();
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
  return stoppedAt;
}

function fallbackPlan(fixture) {
  const patchModule = packaged(fixture.cli, 'shared/replay-patch-storage.js');
  if (!existsSync(patchModule)) throw new Unknown(`missing packaged fallback class at ${patchModule}`, fixture);
  return { transition: 'unproved-patch', patchModule };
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
  const insideVerification = Number.isInteger(at) && at > 1;
  if (!insideVerification && !spec.fallback) return;
  const records = captures(join(fixture.root, `faults.${pid}.jsonl`)).filter(({ thread }) => thread === 0);
  if (insideVerification && !records.some((r) => r.kind === 'call' && r.window === window && r.route === route &&
      r.argv?.includes('ls-files') && r.argv.includes(fixture.checkout) && r.threw === false)) {
    throw new Unknown(`writer ${pid} paused before enumerating the checkout's inputs in ${window}`, fixture);
  }
  if (!spec.fallback) return;
  assertFallback(fixture, pair, records);
}

// The writer can reach the overlay directory through a descriptor it holds
// (/proc/self/fd/N/<name>). Name such a path by the writer's own open of N, in
// record order. A path with the marker's file name that no open names is UNKNOWN.
const descriptorPath = /^\/proc\/([^/]+)\/fd\/(\d+)(?:\/(.*))?$/;
function nameDescriptorPaths(fixture, records, fileName) {
  const opened = new Map();
  return records.map((record) => {
    const name = (file) => {
      const match = typeof file === 'string' ? descriptorPath.exec(file) : null;
      if (!match) return file;
      const directory = match[1] === 'self' || match[1] === String(record.pid) ? opened.get(Number(match[2])) : undefined;
      if (directory !== undefined) return match[3] === undefined ? directory : join(directory, match[3]);
      if (basename(file) === fileName) throw new Unknown(`no open on record names descriptor path ${file}`, fixture);
      return file;
    };
    const named = { ...record, path: name(record.path), dest: name(record.dest) };
    if (record.kind === 'call' && !record.threw && Number.isInteger(record.fd)) {
      if (/^(?:promises\.)?open(?:Sync)?$/.test(record.op)) opened.set(record.fd, named.path);
      else if (/^close(?:Sync)?$/.test(record.op)) opened.delete(record.fd);
    }
    return named;
  });
}

const markerReads = /^(?:promises\.)?(?:l?stat|exists|access|readFile|realpath)(?:Sync)?(?:\.native)?$/;

export function assertFallback(fixture, pair, records) {
  const detail = { subject: fixture.caseName, path: pair.marker };
  const isStaged = (r, edge) => r.kind === 'window' && r.window === 'late-revalidation' && r.route === 'private-swap' &&
    r.edge === edge && r.publish === 'rename';
  const wal = records.findIndex((r) => r.kind === 'window' && r.window === 'late-revalidation' && r.route === 'wal' &&
    r.edge === 'start' && r.publish === 'commit');
  const transitions = records.flatMap((r, i) => r.kind === 'transition' && r.transition === 'unproved-patch' ? [i] : []);
  const staged = records.findIndex((r) => isStaged(r, 'start'));
  if (wal < 0 || transitions.length !== 1 || !(wal < transitions[0] && transitions[0] < staged)) {
    throw new Unknown('the first WAL late receipt did not trigger one packaged fallback into private-swap verification', fixture);
  }
  const stagedEnd = records.findIndex((r, i) => i > staged && isStaged(r, 'end'));
  // Compare real directories: a sibling checkout's overlay has the same file name.
  const canonical = (file) => {
    try { return join(realpathSync(dirname(file)), basename(file)); } catch { return resolve(file); }
  };
  const fileName = basename(pair.marker);
  const marker = canonical(pair.marker);
  const isMarker = (file) => typeof file === 'string' && basename(file) === fileName && canonical(file) === marker;
  const named = nameDescriptorPaths(fixture, records, fileName);
  // Every call on the marker except a successful read: a write, a removal, a
  // rename either way, or a read that found no marker.
  const changes = (from, to) => named.slice(from, to).filter((r) => r.kind === 'call' &&
    (isMarker(r.path) || isMarker(r.dest)) && (r.threw || !markerReads.test(r.op)));
  const arms = (r) => r.op === 'renameSync' && !r.threw && isMarker(r.dest) && !isMarker(r.path);
  // The WAL route armed the marker before its late revalidation. From the
  // fallback through the private-swap revalidation, only a rename that arms
  // it again may change it.
  const armed = changes(0, transitions[0]).at(-1);
  const kept = changes(transitions[0] + 1, stagedEnd < 0 ? named.length : stagedEnd);
  stale.assert(armed !== undefined && arms(armed) && kept.every(arms), detail,
    'fallback reached private-swap verification without its pending marker in place');
}

function prepareWriterFixture(fixture, spec, subject) {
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
  const pair = { ...locatePair(fixture), sourceCommit: fixture.git(fixture.source, ['rev-parse', 'HEAD']).trim() };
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
  return { pair, detail, read, sibling, oldCli, absentCli, siblingCli, absentDecoy };
}

function assertSibling(read, sibling, expected, when, detail) {
  const actual = read(siblingSymbol, `${when}-sibling`, sibling);
  unchangedGraph.assert(sameStreams(actual, expected), detail, `${when}: the populated sibling checkout changed`);
}

const sameStreams = (a, b) => a.status === b.status && a.stdout === b.stdout && a.stderr === b.stderr;

function assertPublishedRows(fixture, spec, pair, detail, DatabaseConnection, label) {
  const current = openReader(DatabaseConnection, pair);
  try {
    const oracle = openLegacyIndex(DatabaseConnection, join(fixture.fresh, '.codegraph', 'codegraph.db'));
    try {
      const counts = compareRows(oracle, current.getDb(), 'temp', fixture.caseName, {
        zero: spec.warm ? ['unresolved_refs'] : [],
      });
      writeFileSync(join(fixture.root, `${label}-rows.json`), JSON.stringify(counts));
    } catch (error) {
      if (isCheckFailure(error)) throw error;
      throw recoveredGraph.fail(detail, error.message);
    } finally { oracle.close(); }
  } finally { current.close(); }
}

async function checkWriterWindow(fixture, spec, subject, DatabaseConnection) {
  const { pair, detail, read, sibling, oldCli, absentCli, siblingCli, absentDecoy } = prepareWriterFixture(fixture, spec, subject);
  const { checkout } = fixture;
  const { old, added, path } = subject;
  const reader = openReader(DatabaseConnection, pair);
  try {
    const previous = graphRows(reader);
    if (previous.some((rows) => rows.length === 0)) throw new Unknown('held reader did not enumerate all four graph tables', fixture);
    // A WAL publication keeps its pending marker until its COMMIT (rulings 144 and 148).
    const pending = !spec.storage && (spec.window !== 'publication' || spec.route === 'wal');
    // A writer holds shared-init.lock shared while it builds, and exclusively from its
    // late revalidation, which runs inside the registration lock with the publication
    // (rulings 144 and 219), and while it writes its pending marker.
    const publishing = spec.storage || spec.rename || spec.window !== 'initial-verification';
    // Readers run in the background: one that waits for the writer must not stop the harness.
    const startReaders = (when) => ({
      old: fixture.codegraphStarted(checkout, query(old), { label: `${when}-old` }),
      unpublished: fixture.codegraphStarted(checkout, query(added), { label: `${when}-new` }),
      decoy: fixture.codegraphStarted(checkout, query(decoySymbol), { label: `${when}-decoy` }),
      status: fixture.codegraphStarted(checkout, statusArgs, { label: `${when}-strict` }),
      sibling: fixture.codegraphStarted(sibling, query(siblingSymbol), { label: `${when}-sibling` }),
    });
    const settled = async (readers) => Object.fromEntries(await Promise.all(
      Object.entries(readers).map(async ([name, result]) => [name, await result])));
    const assertUnchanged = (when, r) => {
      unchangedGraph.assert(sameStreams(r.sibling, siblingCli), detail, `${when}: the populated sibling checkout changed`);
      unchangedGraph.assert(isDeepStrictEqual(graphRows(reader), previous), detail, `${when}: the held snapshot changed`);
    };
    const assertPreviousGraph = (when, r) => {
      unchangedGraph.assert(r.old.stdout === oldCli.stdout && r.old.stderr === oldCli.stderr &&
        r.unpublished.stdout === absentCli.stdout && r.unpublished.stderr === absentCli.stderr &&
        r.decoy.stdout === absentDecoy.stdout && r.decoy.stderr === absentDecoy.stderr, detail,
      `${when}: the CLI read a different graph before publication`);
      const freshReader = openReader(DatabaseConnection, pair);
      try {
        unchangedGraph.assert(isDeepStrictEqual(graphRows(freshReader), previous), detail,
          `${when}: fresh graph rows changed before publication`);
      } finally { freshReader.close(); }
    };
    // What readers answer once the writer is stopped.
    const assertStoppedAnswers = (when, r) => {
      if (pending) {
        const hasPendingMarker = markerIsPending(pair);
        if (hasPendingMarker) copyFileSync(pair.marker, join(fixture.root, `${when}-pending.json`));
        const state = json(r.status.stdout);
        stale.assert(hasPendingMarker && [r.old, r.unpublished, r.decoy].every((x) => x.status === 1 && x.stdout === '') &&
          r.status.status === 1 && state?.state === 'needs-rebase' && state.mode === 'shared' &&
          state.generation === pair.generation && state.refusal === pendingReason, detail,
        `${when}: shared query or strict status did not refuse the pending generation`);
      } else {
        beforePublish.assert(!existsSync(pair.marker) && [r.old, r.unpublished, r.decoy].every((x) => x.status === 0), detail,
          `${when}: a fresh reader could not read the previously published graph`);
        assertPreviousGraph(when, r);
      }
      assertUnchanged(when, r);
    };
    let paused;
    try {
      const stoppedAt = await withStoppedWriter(fixture, pair, spec, async () => {
        paused = startReaders('paused');
        const { sibling: _sibling, ...checkoutReaders } = paused;
        if (publishing) {
          // Publication is exclusive: the checkout's readers wait for it.
          const early = await Promise.race([
            ...Object.values(checkoutReaders).map((result) => result.then(() => true)),
            delay(publicationHoldMs).then(() => false),
          ]);
          publicationWait.assert(!early, detail, 'paused: a reader answered while the writer held its publication');
          return;
        }
        // The writer is alive in its build, after its pending marker: readers read the
        // previously published graph and do not wait for the build (ruling 219).
        const answers = await Promise.race([settled(paused), delay(buildReadTimeoutMs).then(() => null)]);
        buildRead.assert(answers !== null, detail, `paused: readers still waited for the build after ${buildReadTimeoutMs} ms`);
        beforePublish.assert((!pending || markerIsPending(pair)) && [answers.old, answers.unpublished, answers.decoy]
          .every((x) => x.status === 0) && json(answers.status.stdout)?.state === 'ready', detail,
        'paused: a reader during the build could not read the previously published graph');
        assertPreviousGraph('paused', answers);
        assertUnchanged('paused', answers);
      });
      if (publishing) {
        const answers = await settled(paused);
        const { sibling: _sibling, ...checkoutAnswers } = answers;
        publicationWait.assert(Object.values(checkoutAnswers).every((x) => x.endedAt >= stoppedAt), detail,
          'paused: a reader answered before the writer stopped');
        assertStoppedAnswers('paused', answers);
      }
    } finally {
      if (paused) await Promise.allSettled(Object.values(paused));
    }
    assertStoppedAnswers('stopped', await settled(startReaders('stopped')));
    const retry = fixture.codegraph(checkout, ['sync'], { label: 'retry-sync' });
    const published = read(added, 'retry-new');
    const stillAbsent = read(decoySymbol, 'retry-decoy');
    recovery.assert(retry.status === 0 && !existsSync(pair.marker) &&
      resultNames(published)?.includes(`${added}@${path}`) && isDeepStrictEqual(resultNames(stillAbsent), []),
    detail, 'healthy retry did not publish the edit and remove the refusal marker');
    assertPublishedRows(fixture, spec, pair, detail, DatabaseConnection, 'retry');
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
  if (caseName?.startsWith('fault-sweep-')) return runOrdinalSweep({ cli, baseline, source, scratch, caseName });
  const executed = [], unknown = [];
  mkdirSync(scratch, { recursive: true });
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

function sweepWriter(fixture, spec, plan) {
  const receipts = join(fixture.root, 'windows.jsonl');
  const faultPlan = { ...plan, dir: fixture.root, ...(spec.fallback ? fallbackPlan(fixture) : {}) };
  writeFileSync(join(fixture.root, 'fault-plan.json'), JSON.stringify(faultPlan));
  const sync = fixture.codegraph(fixture.checkout, ['sync'], { label: 'sweep-sync', extra: {
    NODE_OPTIONS: `--require ${JSON.stringify(faultPreload)}`,
    CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts }),
    CODEGRAPH_FAULT_PLAN: JSON.stringify(faultPlan),
  } });
  if (!Number.isInteger(sync.pid) || !Number.isInteger(sync.status) || sync.signal) {
    throw new Unknown(`sweep writer did not exit normally (${outcome(sync)})`, fixture);
  }
  const file = join(fixture.root, `faults.${sync.pid}.jsonl`);
  const records = captures(file);
  const windows = captures(receipts).filter((record) => record.pid === sync.pid);
  if (records.length === 0 || windows.length === 0 || records.some((record) => record.pid !== sync.pid)) {
    throw new Unknown(`no matching inventory and phase receipts from writer ${sync.pid}`, fixture);
  }
  return { sync, windows, records };
}

function isSweepWindow(record, spec) {
  return record.window === spec.window && record.route === (spec.route ?? null) &&
    (record.publish ?? undefined) === spec.publish;
}

function sweepWindow(fixture, spec, writer, complete) {
  const { windows, records } = writer;
  const edges = windows.filter((record) => isSweepWindow(record, spec)).map(({ edge }) => edge);
  const started = isDeepStrictEqual(edges, ['start']);
  const finished = isDeepStrictEqual(edges, ['start', 'end']);
  if (!finished && (complete || !started)) {
    throw new Unknown(`writer did not reach exactly one ${spec.window}/${spec.route ?? '-'}/${spec.publish ?? '-'} window`, fixture);
  }
  const main = records.filter((record) => record.thread === 0);
  const start = main.findIndex((record) => record.kind === 'window' && record.edge === 'start' && isSweepWindow(record, spec));
  if (start < 0) throw new Unknown('fault log did not locate the phase start', fixture);
  // Call records keep their window from entry, even if a callback finishes
  // after the end receipt.
  const calls = main.slice(start + 1).filter((record) => record.kind === 'call' && isSweepWindow(record, spec));
  if (calls.length === 0) throw new Unknown('the reached sweep window had no main-thread calls', fixture);
  return calls;
}

const ordinalOf = (call, spec) => spec.route ? call.routeOrdinal : call.ordinal;

export function sweepOperation(call, fixture, pair) {
  const privatePrefix = join(dirname(pair.overlay), '.overlay-');
  const normalize = (value) => {
    if (typeof value !== 'string') return value;
    if (value.startsWith(privatePrefix)) {
      // Each fixture gets its own mkdtemp suffixes. Keep the operation and
      // basename intact so an injection at a different file still fails.
      const relative = value.slice(privatePrefix.length)
        .replace(/^[A-Za-z0-9]{6}(?=\/|$)/, '<staged>')
        .replace(/^<staged>\/\.replay-[A-Za-z0-9]{6}(?=\/|$)/, '<staged>/.replay-<work>');
      value = privatePrefix + relative;
    }
    return value.replaceAll(fixture.root, '<fixture>').replaceAll(pair.generation, '<generation>');
  };
  const argv = call.argv?.map(normalize);
  // Each independent fixture commits the same source separately. Only its
  // known base commit in the git diff revision slot represents the same read.
  if (argv?.[0] === 'git' && argv[1] === '--no-optional-locks' && argv[2] === '-C' &&
      argv[4] === 'diff' && argv.at(-1) === '--' && pair.sourceCommit && argv.at(-2) === pair.sourceCommit) {
    argv[argv.length - 2] = '<base-commit>';
  }
  return { op: call.op, path: normalize(call.path), dest: normalize(call.dest), argv };
}

function readySweepGraph(fixture, spec, subject, setup, DatabaseConnection, when) {
  const { pair, read, detail } = setup;
  const { old, oldPath, added, path } = subject;
  const queries = [read(old, `${when}-old`), read(added, `${when}-new`), read(decoySymbol, `${when}-decoy`)];
  const status = fixture.codegraph(fixture.checkout, statusArgs, { label: `${when}-strict` });
  const state = json(status.stdout);
  recovery.assert(!existsSync(pair.marker) && resultNames(queries[0])?.includes(`${old}@${oldPath}`) &&
    resultNames(queries[1])?.includes(`${added}@${path}`) && isDeepStrictEqual(resultNames(queries[2]), []) &&
    status.status === 0 && state?.mode === 'shared' && state.state === 'ready' && state.generation === pair.generation,
  detail, `${when}: the shared checkout did not publish the expected graph`);
  assertPublishedRows(fixture, spec, pair, detail, DatabaseConnection, when);
  return queries;
}

function censusSweep(fixture, spec, subject, setup, DatabaseConnection) {
  const writer = sweepWriter(fixture, spec, { mode: 'inventory' });
  expectReady(writer.sync, 'unfaulted inventory sync', fixture);
  const calls = sweepWindow(fixture, spec, writer, true).sort((a, b) => ordinalOf(a, spec) - ordinalOf(b, spec));
  if (spec.publish && !writer.windows.some((record) => record.window === 'publication' && record.edge === 'end' &&
      record.route === spec.route && record.publish === spec.publish)) {
    throw new Unknown('the unfaulted sync did not publish on the enumerated route', fixture);
  }
  if (calls.some((call, index) => ordinalOf(call, spec) !== index + 1) ||
      writer.records.some((record) => record.injected)) {
    throw new Unknown('inventory did not enumerate contiguous, uninjected ordinals for the requested route', fixture);
  }
  const { pair, detail, read, sibling, siblingCli } = setup;
  if (spec.fallback) assertFallback(fixture, pair, writer.records.filter((record) => record.thread === 0));
  let queries;
  try {
    queries = readySweepGraph(fixture, spec, subject, setup, DatabaseConnection, 'census');
    assertSibling(read, sibling, siblingCli, 'census', detail);
  } catch (error) {
    if (isCheckFailure(error)) throw new Unknown(`unfaulted control could not establish the expected graph: ${error.message}`, fixture);
    throw error;
  }
  const ordinals = calls.map((call) => sweepOperation(call, fixture, pair));
  writeFileSync(join(fixture.root, 'census.json'), JSON.stringify({
    writer: writer.sync.pid, window: spec.window, route: spec.route ?? null, publish: spec.publish ?? null,
    population: ordinals.length, ordinals: ordinals.map((call, index) => ({ ordinal: index + 1, ...call })),
  }, null, 2));
  return { ordinals, queries };
}

function injectSweep(fixture, spec, subject, setup, DatabaseConnection, census, at, error) {
  const { pair, detail, read, sibling, siblingCli } = setup;
  const writer = sweepWriter(fixture, spec, {
    mode: 'throw', window: spec.window, ...(spec.route ? { route: spec.route } : {}), at, error,
  });
  const calls = sweepWindow(fixture, spec, writer, false);
  const injected = writer.records.filter((record) => record.injected);
  if (injected.length !== 1 || !calls.includes(injected[0]) || injected[0].threw !== true ||
      ordinalOf(injected[0], spec) !== at ||
      !isDeepStrictEqual(sweepOperation(injected[0], fixture, pair), census.ordinals[at - 1])) {
    throw new Unknown(`ordinal ${at} did not inject ${error} exactly once at the enumerated call`, fixture);
  }
  if (spec.fallback) assertFallback(fixture, pair, writer.records.filter((record) => record.thread === 0));
  fixture.evidence = { injection: injected[0], error, writerStatus: writer.sync.status };
  assertSibling(read, sibling, siblingCli, 'fault', detail);

  let queries;
  if (writer.sync.status === 0) {
    // An optional read can handle the injected error. The live graph still
    // has to equal the independently indexed graph before a retry can hide it.
    queries = readySweepGraph(fixture, spec, subject, setup, DatabaseConnection, 'handled');
  } else {
    if (existsSync(pair.marker)) copyFileSync(pair.marker, join(fixture.root, 'fault-refusal.json'));
    const refused = [read(subject.old, 'fault-old'), read(subject.added, 'fault-new'), read(decoySymbol, 'fault-decoy')];
    const status = fixture.codegraph(fixture.checkout, statusArgs, { label: 'fault-strict' });
    const state = json(status.stdout);
    stale.assert(refused.every((result) => Number.isInteger(result.status) && result.status > 0 && result.stdout === '') &&
      status.status === 1 && state?.mode === 'shared' && ['needs-rebase', 'not-initialized', 'incompatible'].includes(state.state) &&
      state.initialized === false && state.generation === pair.generation,
    detail, `fresh reads did not refuse the attached generation after the injected ${error}`);
    const retry = fixture.codegraph(fixture.checkout, ['sync'], { label: 'retry-sync' });
    recovery.assert(retry.status === 0, detail, `healthy retry exited ${outcome(retry)}`);
    queries = readySweepGraph(fixture, spec, subject, setup, DatabaseConnection, 'retry');
    assertSibling(read, sibling, siblingCli, 'retry', detail);
  }
  unchangedGraph.assert(queries.every((result, index) => sameStreams(result, census.queries[index])), detail,
    'the published query streams differ from the unfaulted shared sync');
  return writer.sync.status === 0 ? 'handled' : 'refused-and-retried';
}

function recordSweepCase({ cli, source, scratch }, spec, name, run) {
  const cell = mkdtempSync(join(scratch, `${name}-`));
  const subject = spec.warm ? walSubject : publicSubject;
  let fixture, verdict;
  try {
    fixture = new Fixture(cell, 'fixture', subject.files, { cli, extraEnv: { GIT_ALLOW_PROTOCOL: 'file' } });
    fixture.caseName = name;
    fixture.setUp();
    const { DatabaseConnection } = require(packaged(cli, 'db/index.js'));
    const setup = prepareWriterFixture(fixture, spec, subject);
    const value = run(fixture, subject, setup, DatabaseConnection);
    verdict = { result: 'pass', ...(typeof value === 'string' ? { observation: value } : { population: value.ordinals.length }) };
    return { value, path: cell };
  } catch (error) {
    if (isCheckFailure(error)) {
      error.fixture = fixture;
      verdict = { result: 'fail', code: error.code, check: error.check, detail: error.detail, message: error.message };
      throw error;
    }
    verdict = { result: 'unknown', message: error.message };
    return { unknown: `${name}: ${error.message} (${cell})`, path: cell };
  } finally {
    writeFileSync(join(cell, 'case-result.json'), JSON.stringify({
      case: name, source, cli, ...verdict, evidence: fixture?.evidence, streams: fixture?.streams ?? [],
    }, null, 2));
  }
}

export async function runOrdinalSweep({ cli, baseline, source, scratch, caseName }) {
  const executed = [], unknown = [];
  const selected = sweepCase.exec(caseName ?? '');
  if (caseName !== 'fault-sweep-census' && (!selected || (selected[2] === 'census' && selected[3]))) {
    return { executed, unknown: [`${caseName}: expected fault-sweep-<route>-<error>[-<first>-<last>] or a census case`] };
  }
  mkdirSync(scratch, { recursive: true });
  const options = { cli, source, scratch };
  const routes = selected ? [selected[1]] : Object.keys(sweepRoutes);
  const populations = {};
  try {
    for (const route of routes) {
      const spec = sweepRoutes[route];
      const censusName = `fault-sweep-${route}-census`;
      const census = recordSweepCase(options, spec, censusName,
        (fixture, subject, setup, db) => censusSweep(fixture, spec, subject, setup, db));
      if (census.unknown) {
        unknown.push(census.unknown);
        continue;
      }
      const { ordinals } = census.value;
      populations[route] = { count: ordinals.length, casePath: census.path };
      if (!selected || selected[2] === 'census') {
        executed.push(censusName);
        continue;
      }
      const [, , error, from, to] = selected;
      const first = from === undefined ? 1 : Number(from);
      const last = to === undefined ? ordinals.length : Number(to);
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last || last > ordinals.length) {
        unknown.push(`${caseName}: requested range must fit the census of ${ordinals.length} ordinals`);
        continue;
      }
      for (let at = first; at <= last; at++) {
        const name = `fault-sweep-${route}-${error}-${at}`;
        const result = recordSweepCase(options, spec, name,
          (fixture, subject, setup, db) => injectSweep(fixture, spec, subject, setup, db, census.value, at, error));
        if (result.unknown) unknown.push(result.unknown);
        else executed.push(name);
      }
    }
  } finally {
    const cell = mkdtempSync(join(scratch, 'ordinal-results-'));
    writeFileSync(join(cell, 'ordinal-results.json'), JSON.stringify({ caseName, cli, baseline, source, populations, executed, unknown }, null, 2));
  }
  return { executed, unknown };
}
