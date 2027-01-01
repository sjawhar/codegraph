import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { openSharedIndex, overlayPath, refusalMarkerPath } from '../src/shared/store';

// Ruling 220: a pending-verification marker that cannot be stored is a failed
// sync. The sync refuses and names the failure, publishes nothing and stores
// no refusal, so readers keep the previously published graph and the next sync
// retries. Only a marker that a stopped writer left unsettled makes readers
// refuse as pending verification.

const repo = 'github.com/example/pending-marker-write';
const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const injected = 'injected pending marker write failure';
const temporary: string[] = [];
const restores: Array<() => void> = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests; reads here need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pending-marker-write-'));
  temporary.push(directory);
  const root = path.join(directory, 'checkout');
  const storeDir = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
  vi.stubEnv('CODEGRAPH_SHARED_DIR', storeDir);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store: storeDir, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, '.gitignore', '/.codegraph/\nnode_modules/\n');
  write(root, 'src/main.ts', 'export function publishedAnchor() { return 9; }\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  const overlay = overlayPath(checkout);
  const marker = refusalMarkerPath(overlay);
  // The marker as the writer reaches it: through its directory's real path.
  const realMarker = path.join(fs.realpathSync(path.dirname(marker)), path.basename(marker));
  return { directory, root, checkout, generation, overlay, marker, realMarker };
}

/** An edit that a published sync would make readable. */
function addUnpublished(root: string): void {
  write(root, 'src/added.ts', 'export function addedAfterFailure() { return 2; }\n');
}

function names(checkout: SharedCheckout, symbol: string): string[] {
  const { status, connection } = openSharedIndex(checkout);
  if (!connection) throw new Error(`Fresh read refused: ${status.state} ${status.refusal ?? ''}`);
  try {
    return connection.getDb().prepare('SELECT file_path AS path FROM nodes WHERE name = ? ORDER BY file_path')
      .all(symbol).map(row => String(row.path));
  } finally { connection.close(); }
}

function storedRefusal(overlay: string): string | undefined {
  const { db } = createDatabase(overlay, { readOnly: true });
  try {
    return db.prepare("SELECT value FROM project_metadata WHERE key = 'shared_refusal'").get()?.value as string | undefined;
  } finally { db.close(); }
}

function realPath(filename: string): string {
  try { return path.join(fs.realpathSync(path.dirname(filename)), path.basename(filename)); } catch { return filename; }
}

function run(root: string, args: string[], extra: { preload?: string; env?: Record<string, string> } = {}) {
  return spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, ...(extra.preload ? ['--require', extra.preload] : []), cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0', ...extra.env },
  });
}

function status(root: string): { state?: string; refusal?: string; generation?: string } {
  const result = run(root, ['status', '--json']);
  return JSON.parse(result.stdout);
}

test.runIf(process.platform === 'linux')('a failed pending-marker write fails the sync, names the failure and leaves the previous graph readable', async () => {
  const { directory, root, checkout, generation, overlay, marker, realMarker } = await fixture();
  // The previously published graph, as the CLI reads it before the edit.
  const before = { anchor: run(root, ['query', 'publishedAnchor', '--json']), added: run(root, ['query', 'addedAfterFailure', '--json']) };
  expect(before.anchor.status, before.anchor.stderr).toBe(0);
  expect(before.anchor.stdout).toContain('publishedAnchor');
  expect(before.added.status, before.added.stderr).toBe(0);
  expect(before.added.stdout).not.toContain('addedAfterFailure');
  addUnpublished(root);

  const receipts = path.join(directory, 'injected.jsonl');
  const windows = path.join(directory, 'windows.jsonl');
  const preload = path.join(directory, 'fail-pending-write.cjs');
  fs.writeFileSync(preload, `
const fs = require('node:fs');
const path = require('node:path');
const marker = ${JSON.stringify(realMarker)};
const write = fs.writeFileSync;
const real = file => { try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch { return file; } };
fs.writeFileSync = function (file, data, ...rest) {
  if (typeof file === 'string' && file.endsWith('.tmp') && real(file).startsWith(marker + '.') &&
      JSON.parse(String(data)).pending === true) {
    fs.appendFileSync(${JSON.stringify(receipts)}, JSON.stringify({ pid: process.pid, path: file }) + '\\n');
    throw Object.assign(new Error('EACCES: ${injected}'), { code: 'EACCES', path: file });
  }
  return write.call(this, file, data, ...rest);
};
require('node:module').syncBuiltinESMExports();
`);
  const failed = run(root, ['sync'], {
    preload, env: { CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts: windows }) },
  });
  expect(failed.status, failed.stderr + failed.stdout).toBe(1);
  expect(failed.stderr).toContain(injected);
  expect(fs.readFileSync(receipts, 'utf8').trim().split('\n')).toHaveLength(1);
  // The failed sync started no verification.
  expect(fs.existsSync(windows) ? fs.readFileSync(windows, 'utf8') : '').toBe('');

  expect(fs.existsSync(marker), 'a failed marker write left a marker').toBe(false);
  expect(storedRefusal(overlay), 'a failed marker write was stored as a refusal').toBeUndefined();
  expect(status(root)).toMatchObject({ state: 'ready', generation });
  for (const [symbol, expected] of [['publishedAnchor', before.anchor], ['addedAfterFailure', before.added]] as const) {
    const read = run(root, ['query', symbol, '--json']);
    expect(read.status, `${symbol}: ${read.stderr}`).toBe(0);
    expect(read.stdout, `${symbol}: the CLI read a different graph after the failed sync`).toBe(expected.stdout);
  }
  expect(names(checkout, 'publishedAnchor')).toEqual(['src/main.ts']);
  expect(names(checkout, 'addedAfterFailure')).toEqual([]);

  // The next sync retries and publishes the edit.
  const retry = run(root, ['sync']);
  expect(retry.status, retry.stderr + retry.stdout).toBe(0);
  expect(fs.existsSync(marker)).toBe(false);
  expect(names(checkout, 'addedAfterFailure')).toEqual(['src/added.ts']);
}, 240_000);

/**
 * Renames the pending marker into place and then fails, as a write whose
 * directory sync fails does. Returns how many writes it failed.
 */
function failAfterPendingRename(realMarker: string): { count: number } {
  const failures = { count: 0 };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const result = rename(from, to);
    if (realPath(String(to)) === realMarker && String(from).endsWith('.tmp') &&
        JSON.parse(fs.readFileSync(realMarker, 'utf8')).pending === true) {
      failures.count++;
      throw Object.assign(new Error(`EIO: ${injected} after its rename`), { code: 'EIO' });
    }
    return result;
  };
  syncBuiltinESMExports();
  restores.push(() => { fs.renameSync = rename; syncBuiltinESMExports(); });
  return failures;
}

test.runIf(process.platform === 'linux')('a pending-marker write that fails after its rename leaves no marker and the previous graph readable', async () => {
  const { root, checkout, generation, overlay, marker, realMarker } = await fixture();
  addUnpublished(root);
  const failures = failAfterPendingRename(realMarker);
  await expect(syncShared(checkout)).rejects.toThrow(injected);
  restores.pop()!();
  expect(failures.count).toBe(1);

  expect(fs.existsSync(marker), 'the partial pending marker was left in place').toBe(false);
  expect(storedRefusal(overlay)).toBeUndefined();
  const { status: state, connection } = openSharedIndex(checkout);
  connection?.close();
  expect(state).toMatchObject({ state: 'ready', generation });
  expect(names(checkout, 'publishedAnchor')).toEqual(['src/main.ts']);
  expect(names(checkout, 'addedAfterFailure')).toEqual([]);

  expect(await syncShared(checkout)).toBe(generation);
  expect(names(checkout, 'addedAfterFailure')).toEqual(['src/added.ts']);
}, 120_000);

test.runIf(process.platform === 'linux')('a pending-marker write that fails after its rename puts back the refusal it replaced', async () => {
  const { root, checkout, generation, overlay, marker, realMarker } = await fixture();
  const reason = 'planted refusal before a failed marker write';
  const planted = JSON.stringify({ generation, head: git(root, ['rev-parse', 'HEAD']).trim(), reason });
  fs.writeFileSync(marker, planted, { mode: 0o600 });
  const refusedBefore = openSharedIndex(checkout);
  refusedBefore.connection?.close();
  expect(refusedBefore.connection).toBeNull();
  expect(refusedBefore.status).toMatchObject({ state: 'needs-rebase', refusal: reason });

  const failures = failAfterPendingRename(realMarker);
  await expect(syncShared(checkout)).rejects.toThrow(injected);
  restores.pop()!();
  expect(failures.count).toBe(1);

  expect(fs.readFileSync(marker, 'utf8'), 'the refusal the failed write replaced was not put back').toBe(planted);
  expect(storedRefusal(overlay)).toBeUndefined();
  const refusedAfter = openSharedIndex(checkout);
  refusedAfter.connection?.close();
  expect(refusedAfter.connection).toBeNull();
  expect(refusedAfter.status).toMatchObject({ state: 'needs-rebase', refusal: reason });
}, 120_000);

test.runIf(process.platform === 'linux')('a writer stopped after its pending marker and before COMMIT leaves fresh readers refusing until the next sync', async () => {
  const { directory, root, checkout, generation, marker } = await fixture();
  addUnpublished(root);
  const stops = path.join(directory, 'stops.log');
  const preload = path.join(directory, 'stop-after-pending.cjs');
  // SIGKILL runs no exception handler or rollback, as a crash does.
  fs.writeFileSync(preload, `
const fs = require('node:fs');
globalThis[Symbol.for('codegraph.harness.verification-window')] = ({ window, edge }) => {
  if (window === 'initial-verification' && edge === 'start') {
    fs.appendFileSync(${JSON.stringify(stops)}, fs.readFileSync(${JSON.stringify(marker)}, 'utf8') + '\\n');
    process.kill(process.pid, 'SIGKILL');
  }
};
`);
  const stopped = run(root, ['sync'], {
    preload, env: { CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts: path.join(directory, 'windows.jsonl') }) },
  });
  expect(stopped.signal, stopped.stderr + stopped.stdout).toBe('SIGKILL');
  const left = JSON.parse(fs.readFileSync(marker, 'utf8'));
  // The writer stopped with its own pending marker stored.
  expect(fs.readFileSync(stops, 'utf8')).toBe(`${fs.readFileSync(marker, 'utf8')}\n`);
  expect(left).toMatchObject({ generation, pending: true });

  const read = run(root, ['query', 'publishedAnchor', '--json']);
  expect(read, 'a reader answered from a graph whose verification did not finish').toMatchObject({ status: 1, stdout: '' });
  expect(status(root)).toMatchObject({ state: 'needs-rebase', generation, refusal: left.reason });

  const retry = run(root, ['sync']);
  expect(retry.status, retry.stderr + retry.stdout).toBe(0);
  expect(fs.existsSync(marker)).toBe(false);
  expect(names(checkout, 'addedAfterFailure')).toEqual(['src/added.ts']);
}, 240_000);
