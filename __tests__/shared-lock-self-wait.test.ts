import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { holdLock } from '../src/shared/files';
import { initShared, syncShared } from '../src/shared/init';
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

interface Probe { timedOut: boolean; code: number | null; stdout: string; stderr: string }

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
  // A deadline, not a wait: it kills a probe whose lock request never returns.
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
  }, limitMs);
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    pending += chunk.toString();
    const complete = pending.split('\n');
    pending = complete.pop()!;
    if (onLine) for (const line of complete) onLine(line);
  });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('error', reject);
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ timedOut, code, stdout, stderr });
  });
  return promise;
}

function lines(output: string): Array<Record<string, unknown>> {
  return output.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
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

const readerThenWriters = `
const dist = process.argv[1];
const root = process.argv[2];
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
    const started = Date.now();
    try { await run(); out({ name, outcome: 'completed', ms: Date.now() - started }); }
    catch (error) { out({ name, outcome: 'refused', message: String(error && error.message), ms: Date.now() - started }); }
  }
  graph.close();
  out({ name: 'sync after close', outcome: 'completed', generation: await syncShared(checkout) });
})().catch((error) => { process.stderr.write(String(error && error.stack)); process.exit(2); });
`;

const readerForAWhile = `
const dist = process.argv[1];
const root = process.argv[2];
const CodeGraph = require(dist + '/index.js').default;
const { sharedCheckout } = require(dist + '/shared/config.js');
const { graph, status } = CodeGraph.openShared(sharedCheckout(root));
if (!graph) throw new Error('The reader did not open: ' + status.state);
process.stdout.write(JSON.stringify({ name: 'holding' }) + '\\n');
// The test's own sync blocks its thread while this read is held, so only a
// clock can end the read; the test checks the order of events, not the delay.
setTimeout(() => {
  graph.close();
  process.stdout.write(JSON.stringify({ name: 'released', at: Date.now() }) + '\\n');
}, 2_000);
`;

describe.runIf(process.platform === 'linux')('a shared index read open in the same process', () => {
  test('makes sync, init and uninit refuse at once, and sync completes once the read closes', async () => {
    const { generation, root, lock, checkout } = await sharedFixture();
    const result = await probe(readerThenWriters, [DIST, root], undefined, SYNC_PROBE_LIMIT_MS);
    expect(result.timedOut, `a writer still waited after ${SYNC_PROBE_LIMIT_MS} ms: ${result.stdout}`).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    const steps = lines(result.stdout);
    expect(steps.map(step => [step.name, step.outcome])).toEqual([
      ['reader', 'open'], ['sync', 'refused'], ['init', 'refused'], ['uninit', 'refused'], ['sync after close', 'completed'],
    ]);
    expect(steps[0]!.nodes).toBeGreaterThan(0);
    for (const step of steps.slice(1, 4)) {
      expect(step.ms).toBeLessThan(PROMPT_MS);
      expect(step.message).toContain(lock);
    }
    expect(steps[4]!.generation).toBe(generation);
    // The refused uninit removed nothing.
    expect(fs.statSync(overlayPath(checkout)).isFile()).toBe(true);
  }, SYNC_TEST_MS);

  test('sync in another process still waits for the read and then completes', async () => {
    const { checkout, generation, root, lock } = await sharedFixture();
    const held = Promise.withResolvers<void>();
    const reader = probe(readerForAWhile, [DIST, root], line => {
      if (lines(line)[0]?.name === 'holding') held.resolve();
    }, SYNC_PROBE_LIMIT_MS);
    await Promise.race([held.promise, reader.then(r => { throw new Error(`The reader ended before it held: ${r.stdout}${r.stderr}`); })]);
    // Precondition: another process holds the read lock now.
    expect(spawnSync('flock', ['-xn', lock, 'true']).status).toBe(1);
    expect(await syncShared(checkout)).toBe(generation);
    const finished = Date.now();
    const result = await reader;
    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    const released = lines(result.stdout).find(step => step.name === 'released');
    expect(released?.at).toBeLessThanOrEqual(finished);
  }, SYNC_TEST_MS);
});
