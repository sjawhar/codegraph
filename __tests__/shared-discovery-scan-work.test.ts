import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { scanDirectory } from '../src/extraction';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { IncompatibleOrDamaged } from '../src/shared/replay-refusals';
import { snapshot } from '../src/shared/snapshot';
import { openSharedIndex, overlayPath } from '../src/shared/store';

const repo = 'github.com/example/discovery-scan';
const temporary: string[] = [];
const trackedSources = ['barrel.ts', 'caller.ts', 'first.ts', 'second.ts'];
const addedSource = 'export function addedProbe() { return missingAdded(); }\n';

const write = (root: string, file: string, content: string) => fs.writeFileSync(path.join(root, file), content);

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-discovery-scan-'));
  temporary.push(directory);
  const source = path.join(directory, 'source');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(source);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: source, defaultBranch: 'main' }],
  }));
  git(source, ['init', '-q', '--initial-branch=main']);
  git(source, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(source, 'barrel.ts', "export { run } from './first';\n");
  write(source, 'caller.ts', "import { run } from './barrel';\nexport function caller() { return run(); }\n");
  write(source, 'first.ts', 'export function run() { return 1; }\n');
  write(source, 'second.ts', 'export function run() { return 2; }\n');
  git(source, ['add', '.']);
  git(source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const { generation } = await buildBase(repo);

  function worktree(name: string): SharedCheckout {
    const root = path.join(directory, name);
    git(source, ['worktree', 'add', '-q', '--detach', root, 'HEAD']);
    expect(fs.statSync(path.join(root, '.git')).isFile()).toBe(true);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error(`Fixture is not configured for shared CodeGraph: ${root}`);
    return checkout;
  }
  return { directory, generation, worktree };
}

function editSources(root: string): void {
  write(root, 'barrel.ts', "export { run } from './second';\nexport function trackedProbe() { return missingTracked(); }\n");
  write(root, 'added.ts', addedSource);
}

function inspectOverlay<T>(
  checkout: SharedCheckout, generation: string, differences: number, read: (db: SqliteDatabase) => T, refusal?: string,
): T {
  const { status, connection } = openSharedIndex(checkout, 'verify');
  try {
    expect(status).toMatchObject({ state: 'ready', generation, differences });
    expect(status.refusal).toBe(refusal);
    if (!connection) throw new Error('Ready overlay did not open');
    return read(connection.getDb());
  } finally { connection?.close(); }
}

function callerTargets(db: SqliteDatabase) {
  return db.prepare(`SELECT t.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
    JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND s.file_path = 'caller.ts' AND e.kind = 'calls'`).all();
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

async function expectFreshRows(checkout: SharedCheckout, expected: Record<string, unknown[]>) {
  const fresh = await CodeGraph.init(checkout.root);
  try {
    expect(await fresh.indexAll()).toMatchObject({ success: true, filesIndexed: 5, filesErrored: 0 });
  } finally { fresh.close(); }
  const { db } = createDatabase(getDatabasePath(checkout.root), { readOnly: true });
  try { expect(graphRows(db)).toEqual(expected); } finally { db.close(); }
}

function rawProbeOrder(db: SqliteDatabase) {
  return db.prepare(`SELECT file_path FROM main.raw_unresolved_refs
    WHERE reference_kind = 'calls' AND reference_name IN ('missingAdded', 'missingTracked') ORDER BY id`)
    .all().map(({ file_path }) => file_path);
}

async function traceGitLists(bin: string, checkout: SharedCheckout, operation: () => Promise<string>, generation: string) {
  const previousPath = process.env.PATH;
  const realGit = path.resolve(execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trimEnd());
  const trace = path.join(bin, 'scans');
  write(bin, 'scans', '');
  vi.stubEnv('CODEGRAPH_TEST_SCAN_ROOT', checkout.root);
  vi.stubEnv('CODEGRAPH_TEST_SCAN_TRACE', trace);
  vi.stubEnv('CODEGRAPH_TEST_REAL_GIT', realGit);
  const pathEntries = (previousPath ?? '').split(path.delimiter).map(entry => path.resolve(entry));
  vi.stubEnv('PATH', [bin, ...pathEntries].join(path.delimiter));
  try {
    expect(snapshot(checkout.root).sourcePaths).toEqual([...trackedSources, 'added.ts']);
    expect.soft(fs.readFileSync(trace, 'utf8').trim().split('\n')).toEqual(['combined', 'listing-config']);
    write(bin, 'scans', '');
    expect(scanDirectory(checkout.root)).toEqual([...trackedSources, 'added.ts']);
    expect(fs.readFileSync(trace, 'utf8')).toMatch(/^scan-staged\n(?:scan-staged-fallback\n)?scan-untracked\nexcludes-config\n$/);
    write(bin, 'scans', '');
    expect(await operation()).toBe(generation);
    return fs.readFileSync(trace, 'utf8').trim().split('\n');
  } finally { vi.stubEnv('PATH', previousPath); }
}

test.runIf(process.platform === 'linux' && process.getuid?.() !== 0)(
  'shared snapshot refuses a Git listing with unreadable directories',
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-unreadable-'));
    temporary.push(root);
    git(root, ['init', '-q']);
    write(root, 'tracked.ts', 'export const tracked = 1;\n');
    git(root, ['add', 'tracked.ts']);
    const unreadable = path.join(root, 'unreadable');
    fs.mkdirSync(unreadable);
    write(unreadable, 'source.ts', 'export const additional = 2;\n');
    expect(snapshot(root).sourcePaths).toEqual(['tracked.ts', 'unreadable/source.ts']);

    fs.chmodSync(unreadable, 0o000);
    try {
      expect(() => fs.readdirSync(unreadable)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(() => snapshot(root)).toThrow(/Cannot enumerate extraction inputs.*could not open directory/);
    } finally {
      fs.chmodSync(unreadable, 0o755);
    }
  },
);

test('shared snapshot uses the effective configured exclude file for tracked and untracked inputs', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-excludes-'));
  temporary.push(directory);
  const root = path.join(directory, 'checkout');
  fs.mkdirSync(root);
  const first = path.join(directory, 'first excludes');
  const last = path.join(directory, 'last excludes');
  fs.writeFileSync(first, '/keep.ts\n');
  fs.writeFileSync(last, '/skip.ts\n/untracked.ts\n');
  git(root, ['init', '-q']);
  for (const file of ['keep.ts', 'skip.ts', 'untracked.ts']) write(root, file, 'export const number = 1;\n');
  git(root, ['add', '-f', '--', 'keep.ts', 'skip.ts']);
  git(root, ['config', '--add', 'core.excludesFile', first]);
  git(root, ['config', '--add', 'core.excludesFile', last]);
  expect(scanDirectory(root)).toEqual(['keep.ts']);
  expect(snapshot(root)).toMatchObject({
    paths: ['keep.ts', 'skip.ts'],
    sourcePaths: ['keep.ts'],
  });
});

test.runIf(process.platform === 'linux')('dirty shared init and sync each read two independent Git censuses', async () => {
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const name of ['GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_TEST_FSMONITOR', 'GIT_FSMONITOR_TEST',
    ...Object.keys(process.env).filter(name => name.startsWith('GIT_TRACE'))]) {
    vi.stubEnv(name, undefined);
  }
  const { directory, generation, worktree } = await fixture();
  const init = worktree('dirty-init');
  const sync = worktree('dirty-sync');
  expect(await initShared(sync)).toBe(generation);
  expect(inspectOverlay(sync, generation, 0, callerTargets)).toEqual([{ path: 'first.ts' }]);
  editSources(init.root);
  editSources(sync.root);

  const bin = path.join(directory, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
if [ "$1" = --no-optional-locks ] && [ "$2" = -C ] && [ "$3" = "$CODEGRAPH_TEST_SCAN_ROOT" ]; then
  case "$4:$5" in
    config:--null)
      if [ "$6" = --get-regexp ]; then printf 'listing-config\\n'; fi
      ;;
    config:--get)
      if [ "$6" = core.fsmonitor ]; then printf 'monitor-config\\n'; fi
      ;;
    -c:core.fsmonitor=)
      if [ "$6" = ls-files ] && [ "$9" = --others ]; then printf 'combined\\n'; fi
      ;;
    ls-files:--stage)
      if [ "$7" = --others ]; then printf 'combined\\n'
      else printf 'legacy-staged\\n'
      fi
      ;;
    ls-files:--others) printf 'legacy-untracked\\n' ;;
  esac >> "$CODEGRAPH_TEST_SCAN_TRACE" || exit 1
elif [ "$1" = -C ] && [ "$2" = "$CODEGRAPH_TEST_SCAN_ROOT" ] && [ "$3" = config ] &&
     [ "$4" = --get ] && [ "$5" = core.excludesFile ]; then
  printf 'excludes-config\\n' >> "$CODEGRAPH_TEST_SCAN_TRACE" || exit 1
elif [ "$PWD" = "$CODEGRAPH_TEST_SCAN_ROOT" ] && [ "$1" = ls-files ] && [ "$2" = -z ]; then
  case "$3" in
    -s)
      if [ "$5" = --recurse-submodules ]; then printf 'scan-staged\\n'
      else printf 'scan-staged-fallback\\n'
      fi
      ;;
    -o) printf 'scan-untracked\\n' ;;
  esac >> "$CODEGRAPH_TEST_SCAN_TRACE" || exit 1
fi
exec "$CODEGRAPH_TEST_REAL_GIT" "$@"
`, { mode: 0o755 });
  for (const [checkout, operation] of [[init, initShared], [sync, syncShared]] as const) {
    expect.soft(await traceGitLists(bin, checkout, () => operation(checkout), generation))
      .toEqual(['combined', 'listing-config', 'excludes-config', 'excludes-config', 'combined', 'listing-config']);
  }

  for (const checkout of [init, sync]) {
    const rows = inspectOverlay(checkout, generation, 2, db => {
      expect(callerTargets(db)).toEqual([{ path: 'second.ts' }]);
      expect(rawProbeOrder(db)).toEqual(['barrel.ts', 'added.ts']);
      return graphRows(db);
    });
    await expectFreshRows(checkout, rows);
  }
}, 60_000);

test.runIf(process.platform === 'linux')('shared sync rejects a source order change after replay', async () => {
  const { generation, worktree } = await fixture();
  const checkout = worktree('staged-during-replay');
  expect(await initShared(checkout)).toBe(generation);
  editSources(checkout.root);
  expect(scanDirectory(checkout.root)).toEqual([...trackedSources, 'added.ts']);
  const before = snapshot(checkout.root).inputs;
  expect(before.map(([file]) => file)).toEqual(['added.ts', ...trackedSources]);

  const original = replay.replayOverlay;
  const stageAfterReplay = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original(options);
    git(checkout.root, ['add', '--', 'added.ts']);
    return result;
  });
  const settled = await Promise.allSettled([syncShared(checkout)]).finally(() => stageAfterReplay.mockRestore());

  expect(git(checkout.root, ['diff', '--cached', '--name-only'])).toBe('added.ts\n');
  expect(fs.readFileSync(path.join(checkout.root, 'added.ts'), 'utf8')).toBe(addedSource);
  expect(scanDirectory(checkout.root)).toEqual(['added.ts', ...trackedSources]);
  expect(snapshot(checkout.root).inputs).toEqual(before);
  expect(settled).toEqual([{ status: 'rejected', reason: expect.objectContaining({
    message: expect.stringMatching(/Checkout changed during overlay build/),
  }) }]);
  expect(inspectOverlay(checkout, generation, 0, callerTargets, 'Checkout changed during overlay build: source discovery order'))
    .toEqual([{ path: 'first.ts' }]);

  expect(await syncShared(checkout)).toBe(generation);
  const rows = inspectOverlay(checkout, generation, 2, db => {
    expect(callerTargets(db)).toEqual([{ path: 'second.ts' }]);
    expect(rawProbeOrder(db)).toEqual(['added.ts', 'barrel.ts']);
    return graphRows(db);
  });
  await expectFreshRows(checkout, rows);
}, 60_000);

test.runIf(process.platform === 'linux')('shared sync observes a changed excludes file setting after the late listing', async () => {
  const { directory, generation, worktree } = await fixture();
  const checkout = worktree('excludes-changed-during-late-listing');
  const oldExcludes = path.join(directory, 'old-excludes');
  const newExcludes = path.join(directory, 'new-excludes');
  fs.writeFileSync(oldExcludes, '');
  fs.writeFileSync(newExcludes, '/first.ts\n');
  git(checkout.root, ['config', 'core.excludesFile', oldExcludes]);
  expect(await initShared(checkout)).toBe(generation);
  editSources(checkout.root);
  expect(scanDirectory(checkout.root)).toContain('first.ts');

  const bin = path.join(directory, 'excludes-bin');
  fs.mkdirSync(bin);
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trimEnd();
  vi.stubEnv('CODEGRAPH_TEST_SCAN_ROOT', checkout.root);
  vi.stubEnv('CODEGRAPH_TEST_REAL_GIT', realGit);
  vi.stubEnv('CODEGRAPH_TEST_EXCLUDES', newExcludes);
  const trace = path.join(directory, 'excludes-listings');
  vi.stubEnv('CODEGRAPH_TEST_SCAN_TRACE', trace);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
if [ "$1" = --no-optional-locks ] && [ "$3" = "$CODEGRAPH_TEST_SCAN_ROOT" ] &&
   { [ "$4:$5:$7" = ls-files:--stage:--others ] ||
     [ "$6:$7:$9" = ls-files:--stage:--others ]; }; then
  if [ -e "$CODEGRAPH_TEST_SCAN_TRACE" ]; then
    "$CODEGRAPH_TEST_REAL_GIT" -C "$3" config core.excludesFile "$CODEGRAPH_TEST_EXCLUDES" || exit 1
  fi
  printf 'combined\\n' >> "$CODEGRAPH_TEST_SCAN_TRACE" || exit 1
fi
exec "$CODEGRAPH_TEST_REAL_GIT" "$@"
`, { mode: 0o755 });
  const previousPath = (process.env.PATH ?? '').split(path.delimiter).map(entry => path.resolve(entry));
  vi.stubEnv('PATH', [bin, ...previousPath].join(path.delimiter));

  const settled = await Promise.allSettled([syncShared(checkout)]);
  expect(fs.readFileSync(trace, 'utf8')).toBe('combined\ncombined\n');
  expect(git(checkout.root, ['config', '--get', 'core.excludesFile']).trimEnd()).toBe(newExcludes);
  expect(scanDirectory(checkout.root)).not.toContain('first.ts');
  expect(settled).toEqual([{ status: 'rejected', reason: expect.objectContaining({
    message: expect.stringContaining('Checkout changed during overlay build: first.ts'),
  }) }]);
  expect(inspectOverlay(checkout, generation, 0, callerTargets, 'Checkout changed during overlay build: first.ts'))
    .toEqual([{ path: 'first.ts' }]);
}, 60_000);

test.runIf(process.platform === 'linux')('shared discovery sees a hidden edit and rebuilds a damaged input receipt', async () => {
  const { generation, worktree } = await fixture();
  const checkout = worktree('hidden-edit');
  expect(await initShared(checkout)).toBe(generation);
  editSources(checkout.root);
  expect(await syncShared(checkout)).toBe(generation);

  const filename = path.join(checkout.root, 'first.ts');
  const timestamp = new Date(1_700_000_000_000);
  fs.utimesSync(filename, timestamp, timestamp);
  git(checkout.root, ['update-index', '--assume-unchanged', 'first.ts']);
  const before = fs.statSync(filename);
  write(checkout.root, 'first.ts', 'export function run() { return 9; }\n');
  fs.utimesSync(filename, timestamp, timestamp);
  const after = fs.statSync(filename);
  expect({ size: after.size, mtimeMs: after.mtimeMs }).toEqual({ size: before.size, mtimeMs: before.mtimeMs });
  expect(git(checkout.root, ['diff', 'HEAD', '--', 'first.ts'])).toBe('');

  const replayOverlay = replay.replayOverlay;
  // Each replay call: its discovery, its predecessor, the refusal it rebuilds after, and its route or error.
  const calls: Array<{ paths?: readonly string[]; from: string; rebuildReason?: string; outcome: string }> = [];
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const call = { paths: options.discovery?.paths && [...options.discovery.paths].sort(),
      from: options.previousOverlayPath ? 'prior' : options.basePredecessor ? 'base' : 'none',
      rebuildReason: options.rebuildReason, outcome: 'running' };
    calls.push(call);
    try {
      const result = await replayOverlay(options);
      const execution = result.replayWork.dependencyExecution;
      call.outcome = execution ? [execution.route, execution.reason].filter(Boolean).join(': ') : 'no route';
      return result;
    } catch (error) {
      call.outcome = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw error;
    }
  });
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(calls.map(call => call.paths)).toEqual([['first.ts']]);

    const { db } = createDatabase(overlayPath(checkout));
    try {
      const removed = db.prepare(`DELETE FROM overlay_input_receipt WHERE digest = (
        SELECT json_extract(value, '$[1]') FROM project_metadata WHERE key = 'shared_overlay_input_root_v1')`).run();
      expect(removed.changes).toBe(1);
      expect(db.prepare("SELECT value FROM project_metadata WHERE key = 'shared_overlay_input_root_v1'").get())
        .toBeUndefined();
    } finally { db.close(); }

    write(checkout.root, 'second.ts', 'export function run() { return 3; }\n');
    expect(await syncShared(checkout)).toBe(generation);
    // A receipt with no root row is the damage b1's reason table names `damaged-overlay-input-receipt`
    // ("the prior overlay's input receipt has no root", verified corruption, src/shared/replay-refusals.ts).
    const reason = 'damaged-overlay-input-receipt';
    expect(new IncompatibleOrDamaged(reason).condition).toBe('verified-corruption');
    // The damaged receipt proves no discovery against the prior overlay, so the sync drops the prior
    // overlay and rebuilds from the base on the keyed route (repair plan D2, ruling 136 section 5): one
    // replay from the base, which reports the fallback with the refusal that caused it and reads only
    // the paths that differ from the base. It never replays from the refused prior overlay.
    expect(calls.slice(1), `replays after the damaged receipt: ${JSON.stringify(calls.slice(1))}`).toEqual([
      { paths: ['added.ts', 'barrel.ts', 'first.ts', 'second.ts'], from: 'base', rebuildReason: reason,
        outcome: `fallback: ${reason}` },
    ]);
    const rows = inspectOverlay(checkout, generation, 4, graphRows);
    await expectFreshRows(checkout, rows);
  } finally { observe.mockRestore(); }
}, 60_000);
