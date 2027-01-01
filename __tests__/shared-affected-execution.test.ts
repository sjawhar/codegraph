import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { DEPENDENCY_SCHEDULE } from '../src/shared/replay-dependency-schedule';
import * as replay from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';

const repo = 'github.com/example/affected-execution';
const directories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

function openPublished(checkout: SharedCheckout) {
  const { connection, status } = openSharedIndex(checkout, 'verify');
  if (!connection) throw new Error(`The published fixture did not open (${status.state})`);
  return connection;
}

async function createCheckout(count: number, usesPrerequisites = false, earlierCaller = false, legacy = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-affected-execution-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, 'go.mod', 'module example.com/affected\n\ngo 1.22\n');
  write(root, 'reader.go', 'package affected\nfunc reader() { editedTarget() }\n');
  if (earlierCaller) write(root, 'a-reader.go', 'package affected\nfunc earlierReader() { editedTarget() }\n');
  write(root, 'background.go', ['package affected', 'func background() {',
    ...Array.from({ length: count }, (_, i) => `  absentBackground${i}()`), '}', ''].join('\n'));
  if (usesPrerequisites) write(root, 'prerequisite.go', 'package affected\nimport "fmt"\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  // Without `legacy`, the test writes its first edit before the first init.
  // That init has no keyed predecessor ('no-keyed-predecessor'), so the old
  // builder publishes the edit with no prior overlay, from engine-written state.
  if (!legacy) return { checkout, generation };
  // A base without its dependency schedule has an older engine's format: a
  // sync rebuilds it from the base ('missing-base-dependency-schedule').
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const mode = fs.statSync(base).mode;
  fs.chmodSync(base, mode | 0o200);
  try {
    const { db } = createDatabase(base);
    try {
      expect(db.prepare(`DELETE FROM ${DEPENDENCY_SCHEDULE}`).run().changes).toBe(1);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation };
}

function callTargets(db: SqliteDatabase) {
  return db.prepare(`SELECT t.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
    JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND s.file_path = 'reader.go' ORDER BY e.id`).all();
}

function graphRows(db: SqliteDatabase, tables?: readonly string[]) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).filter(([table]) => !tables || tables.includes(table)).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

async function expectFresh(checkout: SharedCheckout, db: SqliteDatabase): Promise<void> {
  const fresh = await CodeGraph.init(checkout.root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
  finally { fresh.close(); }
  const filename = getDatabasePath(checkout.root);
  const oracle = createDatabase(filename, { readOnly: true }).db;
  try {
    expect(graphRows(db)).toEqual(graphRows(oracle));
    const orderedFailures = (graph: SqliteDatabase) =>
      graph.prepare('SELECT file_path, line, col, reference_name FROM unresolved_refs ORDER BY abs(id)').all();
    expect(orderedFailures(db)).toEqual(orderedFailures(oracle));
  } finally { oracle.close(); fs.unlinkSync(filename); }
}

async function measureSync(checkout: SharedCheckout, generation: string, db: SqliteDatabase) {
  const results: replay.OverlayReplay[] = [];
  const run = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await run({ ...options, measureReplayWork: true });
    results.push(result);
    return result;
  });
  const adapter = Object.getPrototypeOf(db) as SqliteDatabase;
  const statements = vi.spyOn(adapter, 'prepare');
  const scripts = vi.spyOn(adapter, 'exec');
  const executions = vi.spyOn(ReferenceResolver.prototype, 'resolveFullIndex');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(results).toHaveLength(1);
    expect(executions).toHaveBeenCalledTimes(1);
    return {
      result: results[0]!,
      scheduledAllFiles: [...statements.mock.calls, ...scripts.mock.calls]
        .some(([sql]) => /INSERT INTO temp\.replay_reference_files/.test(sql)),
    };
  } finally {
    observer.mockRestore();
    statements.mockRestore();
    scripts.mockRestore();
    executions.mockRestore();
  }
}

test.runIf(process.platform === 'linux')('keeps exact replay when the base contains prerequisite producers', async () => {
  const { checkout, generation } = await createCheckout(4, true, false, true);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const prior = openPublished(checkout);
  try {
    expect(prior.getDb().prepare(`SELECT count(*) AS n FROM base.resolution_reference_producers WHERE phase = 'prerequisite'`).get())
      .toEqual({ n: 1 });
    write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
    const { result, scheduledAllFiles } = await measureSync(checkout, generation, prior.getDb());
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(result.replayWork.affectedExecution).toMatchObject({ result: 'fallback' });
    expect(scheduledAllFiles).toBe(true);
  } finally { prior.close(); }
});

const incompatibleSchemas: Array<[string, string]> = [
  ['producer target', 'ALTER TABLE overlay_reference_producers RENAME COLUMN target_node_id TO wrong_target'],
  ['extraction digest', 'ALTER TABLE raw_extraction_reuse_v1 RENAME COLUMN digest TO wrong_digest'],
];

test.runIf(process.platform === 'linux').each(incompatibleSchemas)('uses exact replay when the published %s schema is incompatible', async (_receipt, corrupt) => {
  expect(incompatibleSchemas).toHaveLength(2);
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  expect(await initShared(checkout)).toBe(generation);
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare('SELECT version FROM overlay_reference_proof').get()).toEqual({ version: 1 });
    db.exec(corrupt);
  } finally { db.close(); }
  const prior = openPublished(checkout);
  try {
    expect(callTargets(prior.getDb())).toEqual([{ path: 'provider.go' }]);
    fs.unlinkSync(path.join(checkout.root, 'provider.go'));
    write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
    const { result, scheduledAllFiles } = await measureSync(checkout, generation, prior.getDb());
    expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'missing-overlay-proof' });
    expect(result.replayWork.overlayAffectedReferences).toMatchObject({ postingsVisited: 0, producers: 0 });
    expect(scheduledAllFiles).toBe(true);
    expect(callTargets(prior.getDb())).toEqual([{ path: 'provider.go' }]);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('matches fresh edge order when an inherited caller is untracked without a byte change', async () => {
  const { checkout, generation } = await createCheckout(4, false, true, true);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  const firstSync = path.join(path.dirname(checkout.root), 'first-sync.json');
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', firstSync);
  expect(await syncShared(checkout)).toBe(generation);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
  // The legacy base is rebuilt from the base, so the prior overlay holds no overlay reference proof.
  expect(JSON.parse(fs.readFileSync(firstSync, 'utf8'))).toMatchObject({
    route: 'rebuild:missing-base-dependency-schedule', reason: 'missing-base-dependency-schedule',
  });
  const prior = openPublished(checkout);
  try {
    const original = fs.readFileSync(path.join(checkout.root, 'a-reader.go'));
    git(checkout.root, ['rm', '--cached', '--', 'a-reader.go']);
    expect(fs.readFileSync(path.join(checkout.root, 'a-reader.go'))).toEqual(original);
    write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
    expect(snapshot(checkout.root).sourcePaths.filter(file => file === 'a-reader.go' || file === 'reader.go'))
      .toEqual(['reader.go', 'a-reader.go']);
    const { result } = await measureSync(checkout, generation, prior.getDb());
    const latest = openPublished(checkout);
    try {
      expect(latest.getDb().prepare(`SELECT s.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
        JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND t.file_path = 'provider.go' ORDER BY abs(e.id)`).all())
        .toEqual([{ path: 'reader.go' }, { path: 'a-reader.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'missing-overlay-proof' });
  } finally { prior.close(); }
});

