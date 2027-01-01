import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import CodeGraph from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { holdLock } from '../src/shared/files';
import { initShared } from '../src/shared/init';
import { overlayPath } from '../src/shared/store';

// A flock lock belongs to one open file description. Two descriptions that one
// process opened on one file exclude each other as two processes do, so a
// blocking request that conflicts with a lock this process holds never ends.
// Each probe runs in a child process that the test kills by process group, so
// a probe that blocks fails the test instead of stopping the worker.
const DIST = path.resolve(__dirname, '../dist');
const PROBE_LIMIT_MS = 20_000;
// The quickest wait that can end on its own is flock's 120 s exclusive wait.
const PROMPT_MS = 5_000;
// A probe that also builds or syncs an overlay gets the time a loaded runner
// needs for that work; the test itself outlasts the probe's deadline.
const SYNC_PROBE_LIMIT_MS = 150_000;
const SYNC_TEST_MS = 300_000;
// How long a read in this process stays open while a sync in another process
// waits for it, after the sync's request is seen in the lock's queue.
const HOLD_MS = 2_000;
const directories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(prefix: string): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

interface Probe {
  timedOut: boolean;
  /** The step whose deadline killed the probe, and how long that step had run. */
  waitingFor?: string;
  waitedMs?: number;
  code: number | null;
  stdout: string;
  stderr: string;
}

/** A line `{"step": name, "bound": ms}` from a probe gives that step its own deadline. */
function stepDeadline(line: string): { step: string; bound: number } | undefined {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    return typeof value.step === 'string' && typeof value.bound === 'number' ? { step: value.step, bound: value.bound } : undefined;
  } catch { return undefined; }
}

function probe(
  script: string, args: string[], onLine?: (line: string) => void, limitMs = PROBE_LIMIT_MS,
): Promise<Probe> {
  const { promise, resolve, reject } = Promise.withResolvers<Probe>();
  const child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script, ...args], {
    detached: true, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let pending = '';
  let stderr = '';
  let timedOut = false;
  let step = { name: 'start', started: Date.now() };
  let waitingFor: string | undefined;
  let waitedMs: number | undefined;
  // A deadline, not a wait: it kills a probe whose lock request never returns.
  // A synchronous flock blocks the probe's only thread, so only a kill from
  // outside can end it.
  const expire = () => {
    timedOut = true;
    waitingFor = step.name;
    waitedMs = Date.now() - step.started;
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
  };
  let timer = setTimeout(expire, limitMs);
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    pending += chunk.toString();
    const complete = pending.split('\n');
    pending = complete.pop()!;
    for (const line of complete) {
      const deadline = stepDeadline(line);
      if (deadline && !timedOut) {
        clearTimeout(timer);
        step = { name: deadline.step, started: Date.now() };
        timer = setTimeout(expire, deadline.bound);
      }
      onLine?.(line);
    }
  });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('error', reject);
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ timedOut, waitingFor, waitedMs, code, stdout, stderr });
  });
  return promise;
}

function lines(output: string): Array<Record<string, unknown>> {
  return output.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.step === undefined);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readLink(link: string): string | undefined {
  try { return fs.readlinkSync(link); } catch { return undefined; }
}

/**
 * The process that waits now for an exclusive flock lock on this file on behalf
 * of a process whose arguments name `owner`. holdLock runs flock(1) on a
 * descriptor it passes in, so the waiter is that flock process, asleep with the
 * lock file open. /proc/locks cannot show it here: a flock lock records the
 * process that took it, which for holdLock is a flock process that has ended,
 * and outside the first PID namespace /proc/locks leaves out such a lock
 * together with every request that waits for it.
 */
function exclusiveLockWaiter(file: string, owner: string): number | undefined {
  const lock = fs.realpathSync(file);
  for (const pid of fs.readdirSync('/proc').filter(entry => /^\d+$/.test(entry))) {
    try {
      const [command, ...flags] = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (path.basename(command ?? '') !== 'flock' || !flags.includes('-x')) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const [state, parent] = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
      if (state !== 'S') continue;
      if (!fs.readdirSync(`/proc/${pid}/fd`).some(fd => readLink(`/proc/${pid}/fd/${fd}`) === lock)) continue;
      if (fs.readFileSync(`/proc/${parent}/cmdline`, 'utf8').split('\0').includes(owner)) return Number(pid);
    } catch { /* the process ended while it was read */ }
  }
  return undefined;
}

const lockProbe = `
const { holdLock } = require(process.argv[1] + '/shared/files.js');
const [file, firstMode, secondMode] = process.argv.slice(2);
const first = holdLock(file, firstMode);
const started = Date.now();
const result = {};
try {
  holdLock(file, secondMode)();
  result.outcome = 'granted';
} catch (error) {
  result.outcome = 'refused';
  result.message = String(error && error.message);
}
result.ms = Date.now() - started;
first();
try { holdLock(file, 'try-exclusive')(); result.afterRelease = 'granted'; }
catch (error) { result.afterRelease = String(error && error.message); }
process.stdout.write(JSON.stringify(result) + '\\n');
`;

describe.runIf(process.platform === 'linux')('a lock this process already holds', () => {
  test.each([
    ['shared', 'wait-exclusive'],
    ['shared', 'exclusive'],
    ['wait-exclusive', 'shared'],
    ['wait-exclusive', 'wait-exclusive'],
  ] as const)('refuses %s then %s at once, naming the lock file', async (first, second) => {
    const file = path.join(temporaryDirectory('codegraph-self-lock-'), 'shared-init.lock');
    fs.writeFileSync(file, '');
    const result = await probe(lockProbe, [DIST, file, first, second]);
    expect(result.timedOut, `the ${second} request still waited after ${PROBE_LIMIT_MS} ms`).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    const [outcome] = lines(result.stdout);
    expect(outcome).toMatchObject({ outcome: 'refused', afterRelease: 'granted' });
    expect(outcome!.ms).toBeLessThan(PROMPT_MS);
    expect(outcome!.message).toContain(file);
  });

  test('still grants a second shared lock in the same process', async () => {
    const file = path.join(temporaryDirectory('codegraph-self-lock-'), 'shared-init.lock');
    fs.writeFileSync(file, '');
    const result = await probe(lockProbe, [DIST, file, 'shared', 'shared']);
    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(lines(result.stdout)).toEqual([expect.objectContaining({ outcome: 'granted', afterRelease: 'granted' })]);
  });

  test('still waits for a shared lock that another process holds, then grants the exclusive lock', () => {
    const directory = temporaryDirectory('codegraph-other-lock-');
    const file = path.join(directory, 'shared-init.lock');
    const released = path.join(directory, 'released');
    fs.writeFileSync(file, '');
    const holder = spawn('flock', ['-s', file, 'sh', '-c', `sleep 2; : > "${released}"`], { stdio: 'ignore' });
    try {
      const deadline = Date.now() + 10_000;
      while (spawnSync('flock', ['-xn', file, 'true']).status === 0 && Date.now() < deadline) {
        spawnSync('sleep', ['0.05']);
      }
      // Precondition: the other process holds the shared lock now.
      expect(spawnSync('flock', ['-xn', file, 'true']).status).toBe(1);
      expect(fs.existsSync(released)).toBe(false);
      const release = holdLock(file, 'wait-exclusive');
      try { expect(fs.existsSync(released)).toBe(true); } finally { release(); }
    } finally { holder.kill('SIGKILL'); }
  });
});

const repo = 'github.com/example/self-lock';

async function sharedFixture() {
  const directory = temporaryDirectory('codegraph-shared-self-lock-');
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  fs.writeFileSync(path.join(root, 'main.ts'), 'export function main() { return helper(); }\nfunction helper() { return 1; }\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error(`Fixture is not configured for shared CodeGraph: ${root}`);
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  // The lock that init, sync and uninit take exclusively and reads take shared.
  const lock = path.join(path.dirname(overlayPath(checkout)), 'shared-init.lock');
  expect(fs.statSync(lock).isFile()).toBe(true);
  return { checkout, generation, root, lock };
}

// Before each step the probe names the step and its bound, and the test kills
// the probe at that bound: a writer that waits for this process's own read
// blocks the probe's only thread in a synchronous flock.
const readerThenWriters = `
const dist = process.argv[1];
const root = process.argv[2];
const [promptMs, syncMs] = process.argv.slice(3).map(Number);
const CodeGraph = require(dist + '/index.js').default;
const { sharedCheckout } = require(dist + '/shared/config.js');
const { initShared, syncShared, uninitShared } = require(dist + '/shared/init.js');
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
(async () => {
  const checkout = sharedCheckout(root);
  const { graph, status } = CodeGraph.openShared(checkout);
  if (!graph) throw new Error('The reader did not open: ' + status.state);
  out({ name: 'reader', outcome: 'open', nodes: graph.searchNodes('helper').length });
  for (const [name, run] of [
    ['sync', () => syncShared(checkout)],
    ['init', () => initShared(checkout)],
    ['uninit', async () => uninitShared(checkout)],
  ]) {
    out({ step: name, bound: promptMs });
    const started = Date.now();
    try { await run(); out({ name, outcome: 'completed', ms: Date.now() - started }); }
    catch (error) { out({ name, outcome: 'refused', message: String(error && error.message), ms: Date.now() - started }); }
  }
  graph.close();
  out({ step: 'sync after close', bound: syncMs });
  out({ name: 'sync after close', outcome: 'completed', generation: await syncShared(checkout) });
})().catch((error) => { process.stderr.write(String(error && error.stack)); process.exit(2); });
`;

const syncInAnotherProcess = `
const dist = process.argv[1];
const root = process.argv[2];
const { sharedCheckout } = require(dist + '/shared/config.js');
const { syncShared } = require(dist + '/shared/init.js');
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
(async () => {
  const checkout = sharedCheckout(root);
  out({ name: 'syncing', at: Date.now() });
  try { out({ name: 'sync', outcome: 'completed', generation: await syncShared(checkout), at: Date.now() }); }
  catch (error) { out({ name: 'sync', outcome: 'refused', message: String(error && error.message), at: Date.now() }); }
})().catch((error) => { process.stderr.write(String(error && error.stack)); process.exit(2); });
`;

function mainNames(graph: CodeGraph): string[] {
  return graph.getNodesInFile('main.ts').filter(node => node.kind === 'function').map(node => node.name).sort();
}

describe.runIf(process.platform === 'linux')('a shared index read open in the same process', () => {
  // Ruling 120 in one process: sync, init and uninit take shared-init.lock
  // exclusively, so each would wait for this process's own read forever. Each
  // refuses at once instead, and the probe is killed at PROMPT_MS if it waits.
  test(`makes sync, init and uninit refuse within ${PROMPT_MS} ms, and sync completes once the read closes`, async () => {
    const { generation, root, lock, checkout } = await sharedFixture();
    const result = await probe(readerThenWriters, [DIST, root, String(PROMPT_MS), String(SYNC_PROBE_LIMIT_MS)],
      undefined, SYNC_PROBE_LIMIT_MS);
    expect(result.timedOut, `${result.waitingFor} still waited after ${result.waitedMs} ms: ${result.stdout}`).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    const steps = lines(result.stdout);
    expect(steps.map(step => [step.name, step.outcome])).toEqual([
      ['reader', 'open'], ['sync', 'refused'], ['init', 'refused'], ['uninit', 'refused'], ['sync after close', 'completed'],
    ]);
    expect(steps[0]!.nodes).toBeGreaterThan(0);
    for (const step of steps.slice(1, 4)) {
      expect(step.ms).toBeLessThan(PROMPT_MS);
      expect(step.message).toContain(`Could not lock ${lock}: this process already holds a shared lock on it`);
    }
    expect(steps[4]!.generation).toBe(generation);
    // The refused uninit removed nothing.
    expect(fs.statSync(overlayPath(checkout)).isFile()).toBe(true);
  }, SYNC_TEST_MS);

  // Ruling 120 across processes: a sync in another process waits while this
  // process's read is open, then completes once the read closes.
  test('sync in another process waits while the read is open, then completes once it closes', async () => {
    const { checkout, generation, root, lock } = await sharedFixture();
    // This fixture reads graph rows without needing the bundled scorer.
    const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
    const { graph, status } = CodeGraph.openShared(checkout);
    if (!graph) throw new Error(`The reader did not open: ${status.state}`);
    let closedAt: number | undefined;
    const close = () => {
      if (closedAt !== undefined) return;
      graph.close();
      closedAt = Date.now();
    };
    let writer: Promise<Probe> | undefined;
    try {
      const before = mainNames(graph);
      expect(before).toEqual(['helper', 'main']);
      fs.appendFileSync(path.join(root, 'main.ts'), 'export function added() { return 2; }\n');
      const writerLines: Array<Record<string, unknown>> = [];
      const syncing = Promise.withResolvers<void>();
      let writerEnded = false;
      writer = probe(syncInAnotherProcess, [DIST, root], line => {
        writerLines.push(...lines(line));
        if (lines(line)[0]?.name === 'syncing') syncing.resolve();
      }, SYNC_PROBE_LIMIT_MS);
      writer.then(() => { writerEnded = true; }, () => { writerEnded = true; });
      await Promise.race([syncing.promise, writer.then(r => { throw new Error(`The sync ended before it started: ${r.stdout}${r.stderr}`); })]);
      // Precondition: the other process's exclusive request waits in the lock's
      // queue behind this process's read.
      const deadline = Date.now() + PROBE_LIMIT_MS;
      let waiter = exclusiveLockWaiter(lock, root);
      while (waiter === undefined && !writerEnded && Date.now() < deadline) {
        await delay(100);
        waiter = exclusiveLockWaiter(lock, root);
      }
      expect(waiter, `no exclusive request waits on ${lock}: ${JSON.stringify(writerLines)}`).toBeDefined();
      // The read stays open a while longer, and the sync still waits: it has
      // neither completed nor refused, and the same request is still asleep.
      await delay(HOLD_MS);
      expect(writerEnded).toBe(false);
      expect(writerLines.map(line => line.name)).toEqual(['syncing']);
      expect(exclusiveLockWaiter(lock, root)).toBe(waiter);
      // The open read sees no change.
      expect(mainNames(graph)).toEqual(before);
      close();
    } finally {
      close();
      scorer.mockRestore();
    }
    const result = await writer!;
    expect(result.timedOut, `the sync still waited ${result.waitedMs} ms after the read closed: ${result.stdout}`).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    const synced = lines(result.stdout).find(line => line.name === 'sync');
    expect(synced).toMatchObject({ outcome: 'completed', generation });
    expect(synced!.at).toBeGreaterThanOrEqual(closedAt!);
    // A read opened after the sync sees what it published.
    const reopened = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
    const { graph: after } = CodeGraph.openShared(checkout);
    try {
      if (!after) throw new Error('The reader did not open after the sync');
      expect(mainNames(after)).toEqual(['added', 'helper', 'main']);
    } finally {
      after?.close();
      reopened.mockRestore();
    }
  }, SYNC_TEST_MS);
});

// Ruling 219: a reader that starts while a sync builds reads the last published
// graph at once. It waits at most for the publication step, never for the build.
const READ_BOUND_MS = 1_000;
// A reader that waits for the sync is killed here, long after it missed READ_BOUND_MS.
const READER_LIMIT_MS = 10_000;
// How long the paused sync waits for the test before it goes on by itself.
const PAUSE_LIMIT_MS = 60_000;

// The sync pauses where its initial verification starts: after it wrote its
// pending marker and before it reads the checkout's inputs or builds anything.
// The product calls the hook synchronously, so the pause blocks the sync.
const pausedSync = `
const dist = process.argv[1];
const root = process.argv[2];
const resume = process.argv[3];
const limit = Number(process.argv[4]);
const fs = require('node:fs');
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const gate = new Int32Array(new SharedArrayBuffer(4));
let paused = false;
globalThis[Symbol.for('codegraph.harness.verification-window')] = (receipt) => {
  if (paused || receipt.window !== 'initial-verification' || receipt.edge !== 'start') return;
  paused = true;
  out({ name: 'paused', pid: process.pid, at: Date.now() });
  const deadline = Date.now() + limit;
  while (!fs.existsSync(resume) && Date.now() < deadline) Atomics.wait(gate, 0, 0, 25);
  out({ name: 'resumed', byTest: fs.existsSync(resume), at: Date.now() });
};
const { sharedCheckout } = require(dist + '/shared/config.js');
const { syncShared } = require(dist + '/shared/init.js');
(async () => {
  try { out({ name: 'sync', outcome: 'completed', generation: await syncShared(sharedCheckout(root)), at: Date.now() }); }
  catch (error) { out({ name: 'sync', outcome: 'refused', message: String(error && error.message), at: Date.now() }); }
})().catch((error) => { process.stderr.write(String(error && error.stack)); process.exit(2); });
`;

// A product reader in its own process: the time from the open to the answer.
const timedReader = `
const dist = process.argv[1];
const root = process.argv[2];
const CodeGraph = require(dist + '/index.js').default;
const { sharedCheckout } = require(dist + '/shared/config.js');
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const checkout = sharedCheckout(root);
const started = Date.now();
const { graph, status } = CodeGraph.openShared(checkout);
if (!graph) {
  out({ name: 'read', outcome: 'refused', state: status.state, refusal: status.refusal, ms: Date.now() - started });
} else {
  const nodes = graph.getNodesInFile('main.ts').map(node => [node.kind, node.name, node.qualifiedName, node.startLine, node.endLine])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const ms = Date.now() - started;
  graph.close();
  out({ name: 'read', outcome: 'answered', nodes, ms });
}
`;

/** The nodes of main.ts in a fresh standalone index of a copy of the checkout's tree now. */
async function freshNodes(root: string): Promise<unknown[]> {
  const copy = path.join(temporaryDirectory('codegraph-fresh-tree-'), 'tree');
  fs.cpSync(root, copy, { recursive: true, filter: source => !['.git', '.codegraph'].includes(path.basename(source)) });
  const fresh = await CodeGraph.init(copy);
  try {
    expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    return fresh.getNodesInFile('main.ts').map(node => [node.kind, node.name, node.qualifiedName, node.startLine, node.endLine])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  } finally { fresh.close(); }
}

describe.runIf(process.platform === 'linux')('a shared index read that starts while a sync builds', () => {
  test(`answers within ${READ_BOUND_MS} ms with the graph of the last completed sync, and with the new graph after the sync`, async () => {
    const { checkout, generation, root } = await sharedFixture();
    const before = await freshNodes(root);
    fs.appendFileSync(path.join(root, 'main.ts'), 'export function added() { return 2; }\n');
    const after = await freshNodes(root);
    // Precondition: the edit changes the graph, so the two answers differ.
    expect(after).not.toEqual(before);
    vi.stubEnv('CODEGRAPH_HARNESS_FAULT', '{}');
    const resume = path.join(temporaryDirectory('codegraph-sync-resume-'), 'resume');
    const writerLines: Array<Record<string, unknown>> = [];
    const paused = Promise.withResolvers<void>();
    let writerEnded = false;
    const writer = probe(pausedSync, [DIST, root, resume, String(PAUSE_LIMIT_MS)], line => {
      writerLines.push(...lines(line));
      if (lines(line)[0]?.name === 'paused') paused.resolve();
    }, SYNC_PROBE_LIMIT_MS);
    writer.then(() => { writerEnded = true; }, () => { writerEnded = true; });
    try {
      await Promise.race([paused.promise, writer.then(r => { throw new Error(`The sync ended before it paused: ${r.stdout}${r.stderr}`); })]);
      // Precondition: the sync is paused in its build, after it wrote its pending marker.
      expect(writerEnded).toBe(false);
      expect(JSON.parse(fs.readFileSync(`${overlayPath(checkout)}.refusal`, 'utf8'))).toMatchObject({ generation, pending: true });
      const during = await probe(timedReader, [DIST, root], undefined, READER_LIMIT_MS);
      const read = lines(during.stdout).find(line => line.name === 'read');
      expect(read?.ms ?? Number.POSITIVE_INFINITY, during.timedOut
        ? `the reader was still waiting after ${during.waitedMs} ms` : `${during.stdout}${during.stderr}`).toBeLessThan(READ_BOUND_MS);
      expect(read).toMatchObject({ outcome: 'answered', nodes: before });
      // The sync was still paused in its build while the reader answered.
      expect(writerLines.map(line => line.name)).toEqual(['paused']);
    } finally {
      fs.writeFileSync(resume, '');
    }
    const result = await writer;
    expect(result.timedOut, `the sync did not end: ${result.stdout}`).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(lines(result.stdout).map(line => [line.name, line.outcome ?? line.byTest])).toEqual([
      ['paused', undefined], ['resumed', true], ['sync', 'completed'],
    ]);
    expect(lines(result.stdout).at(-1)!.generation).toBe(generation);
    // A reader that starts after the publication reads the new graph.
    const published = await probe(timedReader, [DIST, root], undefined, READER_LIMIT_MS);
    expect(published.code, published.stderr).toBe(0);
    expect(lines(published.stdout).find(line => line.name === 'read')).toMatchObject({ outcome: 'answered', nodes: after });
  }, SYNC_TEST_MS);

  // Only a writer that started while readers could read lets them past its own
  // pending marker. After a killed sync, readers refuse, and they keep refusing
  // while the next sync builds.
  test('keeps refusing, without waiting, while a sync builds after a killed sync left its marker', async () => {
    const { checkout, generation, root } = await sharedFixture();
    fs.appendFileSync(path.join(root, 'main.ts'), 'export function added() { return 2; }\n');
    const after = await freshNodes(root);
    vi.stubEnv('CODEGRAPH_HARNESS_FAULT', '{}');
    const resume = path.join(temporaryDirectory('codegraph-sync-resume-'), 'resume');
    const startPaused = async () => {
      const seen: Array<Record<string, unknown>> = [];
      const paused = Promise.withResolvers<number>();
      const writer = probe(pausedSync, [DIST, root, resume, String(PAUSE_LIMIT_MS)], line => {
        seen.push(...lines(line));
        const [first] = lines(line);
        if (first?.name === 'paused') paused.resolve(first.pid as number);
      }, SYNC_PROBE_LIMIT_MS);
      const pid = await Promise.race([paused.promise,
        writer.then(r => { throw new Error(`The sync ended before it paused: ${r.stdout}${r.stderr}`); })]);
      return { writer, pid, seen };
    };
    // A reader that waited for the build would be killed at READER_LIMIT_MS, long
    // before the test resumes the sync; the 1 s bound is the first test's.
    const readNow = async () => {
      const reader = await probe(timedReader, [DIST, root], undefined, READER_LIMIT_MS);
      expect(reader.timedOut, `the reader was still waiting after ${reader.waitedMs} ms`).toBe(false);
      expect(reader.code, reader.stderr).toBe(0);
      return lines(reader.stdout).find(line => line.name === 'read');
    };
    const killed = await startPaused();
    process.kill(-killed.pid, 'SIGKILL');
    expect((await killed.writer).code).toBeNull();
    // Precondition: the killed sync left its pending marker, and readers refuse.
    expect(JSON.parse(fs.readFileSync(`${overlayPath(checkout)}.refusal`, 'utf8'))).toMatchObject({ generation, pending: true });
    expect(await readNow()).toMatchObject({ outcome: 'refused', state: 'needs-rebase' });
    const next = await startPaused();
    try {
      expect(await readNow()).toMatchObject({ outcome: 'refused', state: 'needs-rebase' });
      expect(next.seen.map(line => line.name)).toEqual(['paused']);
    } finally {
      fs.writeFileSync(resume, '');
    }
    const result = await next.writer;
    expect(result.code, result.stderr).toBe(0);
    expect(lines(result.stdout).at(-1)).toMatchObject({ name: 'sync', outcome: 'completed', generation });
    expect(await readNow()).toMatchObject({ outcome: 'answered', nodes: after });
  }, SYNC_TEST_MS);
});
