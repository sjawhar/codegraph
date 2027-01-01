import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-dependency-schedule';
import { createReplayWork } from '../src/shared/replay-facts';
import { patchWork } from '../src/shared/replay-patch-storage';
import { authorizedSourceScan } from '../src/shared/snapshot';
import { openSharedIndex, overlayPath, refusalMarkerPath } from '../src/shared/store';

// Ruling 220 on the in-place WAL route. That route stores a second pending
// marker, one that names its attempt, just before its COMMIT. When that write
// fails, the sync publishes nothing: it fails and names the failure, stores no
// refusal, and leaves the marker as it was before this sync, so readers keep
// the previously published graph and the next sync retries.

const repo = 'github.com/example/wal-pending-marker-write';
const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const injected = 'injected WAL pending marker write failure';
const directories: string[] = [];
const restores: Array<() => void> = [];
const realReplay = replay.replayOverlay;

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

function realPath(filename: string): string {
  try { return path.join(fs.realpathSync(path.dirname(filename)), path.basename(filename)); } catch { return filename; }
}

/** The attempt a marker text names, or undefined for a marker without one. */
function attemptOf(text: string): unknown {
  let record: unknown;
  try { record = JSON.parse(text); } catch { return undefined; }
  return record && typeof record === 'object' && 'attempt' in record ? record.attempt : undefined;
}

/**
 * A WAL overlay with `oldProvider` published, and `provider.go` edited to
 * `newProvider`. `patch()` makes the next sync take the in-place WAL route
 * with a patch that renames the function, as the WAL transport tests do.
 */
async function walCheckout() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wal-pending-marker-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  // The native scorer is built by the bundle tests; reads here need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, '.gitignore', '/.codegraph/\n');
  write(root, 'base.go', 'package fixture\nfunc baseSymbol() {}\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);

  const stage = vi.spyOn(replay, 'replayOverlay').mockImplementationOnce(async options => {
    const result = await realReplay({ ...options, forceExactReplay: true, publicationPageSize: 8192 });
    const { db } = createDatabase(result.stageDbPath);
    try {
      // The transport opts in on a dependency schedule; supply its marker on this small fixture.
      db.exec(`CREATE TABLE IF NOT EXISTS ${DEPENDENCY_COVERAGE} (version INTEGER PRIMARY KEY);
        INSERT OR IGNORE INTO ${DEPENDENCY_COVERAGE}(version) VALUES (1)`);
    } finally { db.close(); }
    return result;
  });
  write(root, 'provider.go', 'package fixture\nfunc oldProvider() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const overlay = overlayPath(checkout);
  const { db } = createDatabase(overlay, { readOnly: true });
  try {
    // The next sync can patch this overlay in place only while it is a WAL database.
    expect(db.pragma('main.journal_mode', { simple: true })).toBe('wal');
  } finally { db.close(); }
  write(root, 'provider.go', 'package fixture\nfunc newProvider() {}\n');

  const rename = (candidate: SqliteDatabase) => {
    expect(candidate.prepare("UPDATE main.nodes SET name = 'newProvider', qualified_name = 'newProvider' " +
      "WHERE file_path = 'provider.go' AND kind = 'function'").run().changes).toBe(1);
  };
  const patch = () => {
    stage.mockImplementationOnce(async options => {
      const scan = authorizedSourceScan(options.checkoutRoot, options.verificationInputs);
      if (!scan || !options.discovery) throw new Error('Missing authorized discovery for the patch fixture');
      return {
        changedPaths: [...options.discovery.paths], sourcePaths: scan.paths,
        stageDbPath: path.join(options.workArea, 'unused.db'), witnesses: [],
        referenceReuse: { reused: 0, invalidated: 0, resolved: 0, lineInputsDigested: 0 },
        referenceWrites: { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 },
        replayWork: createReplayWork(false, false),
        publication: { kind: 'patched', apply: rename, validate() {}, discardSnapshots() {}, work: patchWork(0) },
      } as unknown as replay.OverlayReplay;
    });
  };
  const marker = refusalMarkerPath(overlay);
  return { root, checkout, generation, overlay, marker, realMarker: realPath(marker), patch };
}

// A reader open in this process makes a sync refuse (ruling 204), so each read closes at once.
function definedIn(checkout: SharedCheckout, symbol: string): string[] {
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

function run(root: string, args: string[]) {
  return spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
  });
}

function status(root: string): { state?: string; refusal?: string; generation?: string } {
  const result = run(root, ['status', '--json']);
  return JSON.parse(result.stdout);
}

/** Fails every write of a WAL attempt marker before its rename. Returns how many it failed. */
function failWalMarkerWrite(realMarker: string): { count: number } {
  const failures = { count: 0 };
  const writeFile = fs.writeFileSync;
  fs.writeFileSync = function (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) {
    if (typeof file === 'string' && file.endsWith('.tmp') && realPath(file).startsWith(`${realMarker}.`) &&
        attemptOf(String(data)) !== undefined) {
      failures.count++;
      throw Object.assign(new Error(`EACCES: ${injected}`), { code: 'EACCES', path: file });
    }
    return Reflect.apply(writeFile, this, [file, data, ...rest]);
  } as typeof fs.writeFileSync;
  syncBuiltinESMExports();
  restores.push(() => { fs.writeFileSync = writeFile; syncBuiltinESMExports(); });
  return failures;
}

/**
 * Renames the WAL attempt marker into place and then fails, as a write whose
 * directory sync fails does. Returns how many writes it failed.
 */
function failWalMarkerAfterRename(realMarker: string): { count: number } {
  const failures = { count: 0 };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const result = rename(from, to);
    if (realPath(String(to)) === realMarker && String(from).endsWith('.tmp') &&
        attemptOf(fs.readFileSync(realMarker, 'utf8')) !== undefined) {
      failures.count++;
      throw Object.assign(new Error(`EIO: ${injected} after its rename`), { code: 'EIO' });
    }
    return result;
  };
  syncBuiltinESMExports();
  restores.push(() => { fs.renameSync = rename; syncBuiltinESMExports(); });
  return failures;
}

test.runIf(process.platform === 'linux')('a failed WAL pending-marker write fails the sync, names the failure and leaves the previous graph readable', async () => {
  const { root, checkout, generation, overlay, marker, realMarker, patch } = await walCheckout();
  // The previously published graph, as the CLI reads it before the failed sync.
  const before = { old: run(root, ['query', 'oldProvider', '--json']), edited: run(root, ['query', 'newProvider', '--json']) };
  expect(before.old.status, before.old.stderr).toBe(0);
  expect(before.old.stdout).toContain('oldProvider');
  expect(before.edited.status, before.edited.stderr).toBe(0);
  expect(before.edited.stdout).not.toContain('newProvider');
  expect(fs.existsSync(marker)).toBe(false);
  expect(status(root)).toMatchObject({ state: 'ready', generation });

  patch();
  const failures = failWalMarkerWrite(realMarker);
  await expect(syncShared(checkout)).rejects.toThrow(injected);
  restores.pop()!();
  // Only the WAL route writes a marker that names an attempt, so the sync reached it once.
  expect(failures.count).toBe(1);

  expect(fs.existsSync(marker), 'a failed WAL marker write left a marker').toBe(false);
  expect(storedRefusal(overlay), 'a failed WAL marker write was stored as a refusal').toBeUndefined();
  expect(status(root)).toMatchObject({ state: 'ready', generation });
  for (const [symbol, expected] of [['oldProvider', before.old], ['newProvider', before.edited]] as const) {
    const read = run(root, ['query', symbol, '--json']);
    expect(read.status, `${symbol}: ${read.stderr}`).toBe(0);
    expect(read.stdout, `${symbol}: the CLI read a different graph after the failed sync`).toBe(expected.stdout);
  }
  expect(definedIn(checkout, 'oldProvider')).toEqual(['provider.go']);
  expect(definedIn(checkout, 'newProvider')).toEqual([]);

  // The next sync retries on the same route and publishes the edit.
  patch();
  expect(await syncShared(checkout)).toBe(generation);
  expect(fs.existsSync(marker)).toBe(false);
  expect(definedIn(checkout, 'newProvider')).toEqual(['provider.go']);
  expect(definedIn(checkout, 'oldProvider')).toEqual([]);
}, 240_000);

test.runIf(process.platform === 'linux')('a WAL pending-marker write that fails after its rename puts back the refusal found before the sync', async () => {
  const { root, checkout, generation, overlay, marker, realMarker, patch } = await walCheckout();
  const reason = 'planted refusal before a failed WAL marker write';
  const planted = JSON.stringify({ generation, head: git(root, ['rev-parse', 'HEAD']).trim(), reason });
  fs.writeFileSync(marker, planted, { mode: 0o600 });
  const refusedBefore = openSharedIndex(checkout);
  refusedBefore.connection?.close();
  expect(refusedBefore.connection).toBeNull();
  expect(refusedBefore.status).toMatchObject({ state: 'needs-rebase', refusal: reason });

  patch();
  const failures = failWalMarkerAfterRename(realMarker);
  await expect(syncShared(checkout)).rejects.toThrow(injected);
  restores.pop()!();
  expect(failures.count).toBe(1);

  expect(fs.readFileSync(marker, 'utf8'), 'the refusal found before the sync was not put back').toBe(planted);
  expect(storedRefusal(overlay)).toBeUndefined();
  const refusedAfter = openSharedIndex(checkout);
  refusedAfter.connection?.close();
  expect(refusedAfter.connection).toBeNull();
  expect(refusedAfter.status).toMatchObject({ state: 'needs-rebase', refusal: reason });
}, 240_000);
