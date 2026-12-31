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
import { prepareOverlayInputReceipt } from '../src/shared/overlay-input-receipt';
import { snapshot } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath, readManifest } from '../src/shared/store';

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

async function createCheckout(count: number, usesPrerequisites = false, earlierCaller = false) {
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
  // A base without a dependency schedule: repair plan D2 makes every sync on it the section 5
  // rebuild from the base (no keyed predecessor can be proved), with parity with a fresh index.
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

/** Source files whose bytes differ from the base commit, or that it does not hold. */
function changedSinceBase(root: string): string[] {
  const tracked = new Set(git(root, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean));
  return fs.readdirSync(root).filter(file => file.endsWith('.go') && (!tracked.has(file) ||
    git(root, ['show', `HEAD:${file}`]) !== fs.readFileSync(path.join(root, file), 'utf8'))).sort();
}

type Sync = { result: replay.OverlayReplay; parsed: string[]; priorDelta: boolean };

async function measureSync(checkout: SharedCheckout, generation: string,
  changeOptions: (options: replay.ReplayOverlayOptions) => replay.ReplayOverlayOptions = options => options): Promise<Sync> {
  const results: { result: replay.OverlayReplay; parsed: string[] }[] = [];
  const priorDelta = fs.existsSync(overlayPath(checkout)) && readOverlayDelta(checkout);
  const run = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const parsed: string[] = [];
    const changed = changeOptions(options);
    const result = await run({ ...changed, measureReplayWork: true,
      onParse: file => { parsed.push(file); changed.onParse?.(file); } });
    results.push({ result, parsed });
    return result;
  });
  const executions = vi.spyOn(ReferenceResolver.prototype, 'resolveFullIndex');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(results).toHaveLength(1);
    expect(executions).toHaveBeenCalledTimes(1);
    return { ...results[0]!, priorDelta };
  } finally {
    observer.mockRestore();
    executions.mockRestore();
  }
}

function readOverlayDelta(checkout: SharedCheckout): boolean {
  const { db } = createDatabase(overlayPath(checkout), { readOnly: true });
  try { return db.prepare('SELECT 1 FROM main.files LIMIT 1').get() !== undefined; } finally { db.close(); }
}

/**
 * Repair plan D2: on this base the sync is the sealed rebuild from the base. It reports the
 * fallback route with the refusal that took it off the keyed route (the base's missing schedule,
 * or a prior overlay that this base could not give dependency coverage), and it never reuses a
 * prior overlay's extraction: every source file that differs from the base is parsed again.
 */
function expectRebuild(sync: Sync, checkout: SharedCheckout): void {
  expect(sync.result.replayWork.dependencyExecution).toMatchObject({ route: 'fallback',
    reason: sync.priorDelta ? 'missing-prior-dependency-coverage' : 'missing-base-dependency-schedule' });
  expect(sync.result.replayWork.dependencyExecution!.exactAttempts).toBeGreaterThan(0);
  expect([...new Set(sync.parsed)].sort()).toEqual(expect.arrayContaining(changedSinceBase(checkout.root)));
}

test.runIf(process.platform === 'linux')('rebuilds from the base when adding and replacing a provider', async () => {
  for (const count of [4, 128]) {
    const { checkout, generation } = await createCheckout(count);
    write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
    for (let i = 0; i < count; i++) {
      write(checkout.root, `established${i}.go`, `package affected\nfunc established${i}() {}\n`);
    }
    expectRebuild(await measureSync(checkout, generation), checkout);
    const before = openPublished(checkout);
    try {
      const db = before.getDb();
      expect(db.prepare(`SELECT count(*) AS n FROM base.resolution_reference_producers WHERE outcome = 'failed'`).get())
        .toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM base.raw_unresolved_refs`).get()).toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM unresolved_refs WHERE status = 'failed'`).get()).toEqual({ n: count + 1 });
      expect(callTargets(db)).toEqual([]);
      write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
      expectRebuild(await measureSync(checkout, generation), checkout);
      expect(callTargets(db)).toEqual([]);
      const after = openPublished(checkout);
      try {
        const resolved = after.getDb();
        expect(callTargets(resolved)).toEqual([{ path: 'provider.go' }]);
        await expectFresh(checkout, resolved);
        fs.unlinkSync(path.join(checkout.root, 'provider.go'));
        write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
        expectRebuild(await measureSync(checkout, generation), checkout);
        expect(callTargets(resolved)).toEqual([{ path: 'provider.go' }]);
        const latest = openPublished(checkout);
        try {
          expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
          await expectFresh(checkout, latest.getDb());
        } finally { latest.close(); }
      } finally { after.close(); }
    } finally { before.close(); }
  }
}, 90_000);

test.runIf(process.platform === 'linux')('rebuilds from the base when a middle call moves to a later file', async () => {
  for (const count of [4, 128]) {
    const { checkout, generation } = await createCheckout(count);
    write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
    const established = Array.from({ length: count }, (_, i) => ({ path: `established${i}.go` }));
    for (const [i, file] of established.entries()) {
      write(checkout.root, file.path, `package affected\nfunc absentBackground${i}() {}\n`);
    }
    const backgroundTargets = (db: SqliteDatabase) => db.prepare(`SELECT t.file_path AS path FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND s.file_path = 'background.go' ORDER BY abs(e.id)`).all();
    expect(await syncShared(checkout)).toBe(generation);
    const prior = openPublished(checkout);
    try {
      const db = prior.getDb();
      expect(callTargets(db)).toEqual([{ path: 'provider.go' }]);
      expect(backgroundTargets(db)).toEqual(established);
      fs.unlinkSync(path.join(checkout.root, 'provider.go'));
      write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
      expectRebuild(await measureSync(checkout, generation), checkout);
      const current = openPublished(checkout);
      try {
        expect(callTargets(current.getDb())).toEqual([{ path: 'replacement.go' }]);
        expect(backgroundTargets(current.getDb())).toEqual(established);
        await expectFresh(checkout, current.getDb());
        const middle = Math.floor(count / 2);
        fs.unlinkSync(path.join(checkout.root, established[middle]!.path));
        write(checkout.root, 'later.go', `package affected\nfunc absentBackground${middle}() {}\n`);
        expectRebuild(await measureSync(checkout, generation), checkout);
        const latest = openPublished(checkout);
        try {
          expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
          expect(backgroundTargets(latest.getDb())).toEqual(established.map((file, i) => i === middle ? { path: 'later.go' } : file));
          await expectFresh(checkout, latest.getDb());
        } finally { latest.close(); }
        expect(backgroundTargets(current.getDb())).toEqual(established);
      } finally { current.close(); }
      expect(callTargets(db)).toEqual([{ path: 'provider.go' }]);
      expect(backgroundTargets(db)).toEqual(established);
    } finally { prior.close(); }
  }
}, 90_000);

test.runIf(process.platform === 'linux')('compares every live rebuild phase with a fresh index', async () => {
  const { checkout, generation } = await createCheckout(4);
  const provider = 'package affected\nfunc editedTarget() {}\n';
  write(checkout.root, 'provider.go', provider);
  write(checkout.root, 'established.go', 'package affected\nfunc absentBackground0() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', provider);
  const rebuilt = fs.mkdtempSync(path.join(path.dirname(checkout.root), 'rebuilt-phases-'));
  const exact = fs.mkdtempSync(path.join(path.dirname(checkout.root), 'fresh-phases-'));
  vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', rebuilt);
  const sync = await measureSync(checkout, generation).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
  expectRebuild(sync, checkout);
  const current = openPublished(checkout);
  try {
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', exact);
    await expectFresh(checkout, current.getDb());
  } finally {
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
    current.close();
  }
  const phases = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
  const tables = ['files', 'nodes', 'edges', 'unresolved_refs'];
  expect(fs.readdirSync(rebuilt).sort()).toEqual(phases);
  expect(fs.readdirSync(exact).sort()).toEqual(phases);
  for (const phase of phases) {
    const actual = createDatabase(path.join(rebuilt, phase), { readOnly: true }).db;
    const oracle = createDatabase(path.join(exact, phase), { readOnly: true }).db;
    try {
      expect(graphRows(actual, tables), phase).toEqual(graphRows(oracle, tables));
      const calls = (db: SqliteDatabase) => db.prepare(`SELECT source, target, line, col FROM edges
        WHERE kind = 'calls' ORDER BY abs(id)`).all();
      expect(calls(actual), phase).toEqual(calls(oracle));
    } finally {
      actual.close();
      oracle.close();
    }
  }
});

test.runIf(process.platform === 'linux')('rebuilds when a replacement can synthesize a Go implementation edge', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', `package affected
type Ready interface { IsReady() bool }
type worker struct {}
func (worker) IsReady() bool { return true }
func editedTarget() {}
`);
  expectRebuild(await measureSync(checkout, generation), checkout);
  const current = openPublished(checkout);
  try {
    expect(current.getDb().prepare(`SELECT source.name AS source, target.name AS target FROM edges e
      JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
      WHERE e.kind = 'implements'`).all()).toContainEqual({ source: 'worker', target: 'Ready' });
    await expectFresh(checkout, current.getDb());
  } finally { current.close(); }
});

test.runIf(process.platform === 'linux')('rebuilds the complete tree when discovery omits a newly added file', async () => {
  const { checkout, generation } = await createCheckout(4);
  const provider = 'package affected\nfunc editedTarget() {}\n';
  write(checkout.root, 'provider.go', provider);
  expect(await syncShared(checkout)).toBe(generation);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', provider);
  write(checkout.root, 'hidden.go', 'package affected\nfunc absentBackground0() {}\n');
  const sync = await measureSync(checkout, generation, options => ({
    ...options, discovery: options.discovery && {
      ...options.discovery, paths: options.discovery.paths.filter(file => file !== 'hidden.go'),
    },
  }));
  expectRebuild(sync, checkout);
  const current = openPublished(checkout);
  try { await expectFresh(checkout, current.getDb()); } finally { current.close(); }
});

test.runIf(process.platform === 'linux')('checks the source again just before publishing a rebuild', async () => {
  const { checkout, generation } = await createCheckout(4);
  const provider = 'package affected\nfunc editedTarget() {}\n';
  write(checkout.root, 'provider.go', provider);
  expect(await syncShared(checkout)).toBe(generation);
  const location = overlayPath(checkout);
  const before = fs.statSync(location).ino;
  const prior = openPublished(checkout);
  const attempts: replay.OverlayReplay[] = [];
  const build = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await build(options);
    attempts.push(result);
    write(checkout.root, 'replacement.go', `${provider}\nfunc late() {}\n`);
    return result;
  });
  try {
    fs.unlinkSync(path.join(checkout.root, 'provider.go'));
    write(checkout.root, 'replacement.go', provider);
    await expect(syncShared(checkout)).rejects.toThrow('Checkout changed during overlay build: replacement.go');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.replayWork.dependencyExecution).toMatchObject({ route: 'fallback' });
    expect(fs.statSync(location).ino).toBe(before);
    expect(callTargets(prior.getDb())).toEqual([{ path: 'provider.go' }]);
  } finally {
    observer.mockRestore();
    prior.close();
  }
});

test.runIf(process.platform === 'linux')('never reuses a damaged call edge of the prior overlay', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  write(checkout.root, 'established.go', 'package affected\nfunc absentBackground0() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const backgroundCalls = (graph: SqliteDatabase) => graph.prepare(`SELECT t.file_path AS path FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND s.file_path = 'background.go'`).all();
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare(`DELETE FROM main.edges WHERE kind = 'calls' AND target IN (
      SELECT id FROM main.nodes WHERE file_path = 'established.go')`).run().changes).toBe(1);
  } finally { db.close(); }
  const prior = openPublished(checkout);
  try {
    expect(backgroundCalls(prior.getDb())).toEqual([]);
    fs.unlinkSync(path.join(checkout.root, 'provider.go'));
    write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
    expectRebuild(await measureSync(checkout, generation), checkout);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
      expect(backgroundCalls(latest.getDb())).toEqual([{ path: 'established.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('rebuilds when the base contains prerequisite producers', async () => {
  const { checkout, generation } = await createCheckout(4, true);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const prior = openPublished(checkout);
  try {
    expect(prior.getDb().prepare(`SELECT count(*) AS n FROM base.resolution_reference_producers WHERE phase = 'prerequisite'`).get())
      .toEqual({ n: 1 });
    write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
    expectRebuild(await measureSync(checkout, generation), checkout);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('rebuilds when the published extraction digest schema is incompatible', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const { db } = createDatabase(overlayPath(checkout));
  try { db.exec('ALTER TABLE raw_extraction_reuse_v1 RENAME COLUMN digest TO wrong_digest'); } finally { db.close(); }
  const prior = openPublished(checkout);
  try {
    expect(callTargets(prior.getDb())).toEqual([{ path: 'provider.go' }]);
    fs.unlinkSync(path.join(checkout.root, 'provider.go'));
    write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
    expectRebuild(await measureSync(checkout, generation), checkout);
    expect(callTargets(prior.getDb())).toEqual([{ path: 'provider.go' }]);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('rebuilds if a prior discovery receipt claims a provider was already present', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  const { extractionInputs } = readManifest(checkout.repoDir, generation);
  const claimedPrior = snapshot(checkout.root).inputs;
  const { db } = createDatabase(overlayPath(checkout));
  try {
    const claimed = prepareOverlayInputReceipt(extractionInputs, claimedPrior, db);
    expect(claimed.discovery?.paths).toEqual(['provider.go']);
    expect(claimed.publish(db, true).receiptWritten).toBeGreaterThan(0);
  } finally { db.close(); }
  const prior = openPublished(checkout);
  try {
    expect(callTargets(prior.getDb())).toEqual([]);
    expectRebuild(await measureSync(checkout, generation), checkout);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(callTargets(prior.getDb())).toEqual([]);
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('matches fresh edge order when an inherited caller is untracked without a byte change', async () => {
  const { checkout, generation } = await createCheckout(4, false, true);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const original = fs.readFileSync(path.join(checkout.root, 'a-reader.go'));
  git(checkout.root, ['rm', '--cached', '--', 'a-reader.go']);
  expect(fs.readFileSync(path.join(checkout.root, 'a-reader.go'))).toEqual(original);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  expect(snapshot(checkout.root).sourcePaths.filter(file => file === 'a-reader.go' || file === 'reader.go'))
    .toEqual(['reader.go', 'a-reader.go']);
  expectRebuild(await measureSync(checkout, generation), checkout);
  const latest = openPublished(checkout);
  try {
    expect(latest.getDb().prepare(`SELECT s.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND t.file_path = 'provider.go' ORDER BY abs(e.id)`).all())
      .toEqual([{ path: 'reader.go' }, { path: 'a-reader.go' }]);
    await expectFresh(checkout, latest.getDb());
  } finally { latest.close(); }
});
