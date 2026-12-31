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
import { seekOverlayReferenceProducers } from '../src/shared/overlay-reference-dependencies';
import { prepareOverlayInputReceipt } from '../src/shared/overlay-input-receipt';
import { snapshot } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath, readManifest } from '../src/shared/store';
import { openLockFreeStorageSnapshot } from './shared-storage-snapshot';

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

// A product reader holds shared-init.lock shared, and a sync in this process
// refuses while one is open (ruling 204). So each reader closes before the next
// sync, and the test opens a new one to read what the sync published.
function readPublished<T>(checkout: SharedCheckout, read: (db: SqliteDatabase) => T): T {
  const reader = openPublished(checkout);
  try { return read(reader.getDb()); } finally { reader.close(); }
}

// The prototype that every SQLite connection shares, the sync's own included.
// measureSync spies on its prepare and exec.
function sqliteAdapter(db: SqliteDatabase): SqliteDatabase {
  return Object.getPrototypeOf(db) as SqliteDatabase;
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
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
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
  // These assertions exercise the legacy affected feed and its own receipts.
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

async function measureSync(checkout: SharedCheckout, generation: string, adapter: SqliteDatabase,
  changeOptions: (options: replay.ReplayOverlayOptions) => replay.ReplayOverlayOptions = options => options) {
  const results: replay.OverlayReplay[] = [];
  const run = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await run({ ...changeOptions(options), measureReplayWork: true });
    results.push(result);
    return result;
  });
  const prepare = adapter.prepare;
  const priorPlans: Partial<Record<'postings' | 'nodes', string[]>> = {};
  const statements = vi.spyOn(adapter, 'prepare').mockImplementation(function (this: SqliteDatabase, sql) {
    if (sql.includes('FROM prior_overlay.overlay_reference_posting k')) {
      priorPlans.postings = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all('name', 'editedTarget').map(row => row.detail);
    }
    if (sql.includes('CROSS JOIN prior_overlay.raw_nodes n')) {
      priorPlans.nodes = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all('["provider.go"]').map(row => row.detail);
    }
    return prepare.call(this, sql);
  });
  const scripts = vi.spyOn(adapter, 'exec');
  const executions = vi.spyOn(ReferenceResolver.prototype, 'resolveFullIndex');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(results).toHaveLength(1);
    expect(executions).toHaveBeenCalledTimes(1);
    return {
      result: results[0]!,
      priorPlans,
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

test.runIf(process.platform === 'linux')('executes only affected producers when adding and replacing a provider', async () => {
  const measured = [];
  for (const count of [4, 128]) {
    const { checkout, generation } = await createCheckout(count);
    write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
    for (let i = 0; i < count; i++) {
      write(checkout.root, `established${i}.go`, `package affected\nfunc established${i}() {}\n`);
    }
    const adapter = readPublished(checkout, sqliteAdapter);
    const { result, scheduledAllFiles } = await measureSync(checkout, generation, adapter);
    expect(result.replayWork).toMatchObject({
      affectedExecution: { result: 'used', producers: 0 },
      rawReferencePopulation: count + 1,
      rawReferencesVisited: 0,
      groupReferencesAdmitted: count + 1,
    });
    expect(result.referenceReuse.resolved).toBe(0);
    expect(scheduledAllFiles).toBe(false);
    readPublished(checkout, db => {
      expect(db.prepare('SELECT count(*) AS n FROM main.raw_files').get()).toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM base.resolution_reference_producers WHERE outcome = 'failed'`).get())
        .toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM base.raw_unresolved_refs`).get()).toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM unresolved_refs WHERE status = 'failed'`).get()).toEqual({ n: count + 1 });
      expect(callTargets(db)).toEqual([]);
    });
    // Lock-free storage snapshots keep the state from before each sync, to show
    // that a publish leaves it as it was. They are not product readers.
    const storageBeforeAdd = openLockFreeStorageSnapshot(checkout, generation);
    try {
      write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
      const added = await measureSync(checkout, generation, adapter);
      expect(callTargets(storageBeforeAdd.getDb())).toEqual([]);
      const after = openPublished(checkout);
      try {
        const resolved = after.getDb();
        expect(callTargets(resolved)).toEqual([{ path: 'provider.go' }]);
        await expectFresh(checkout, resolved);
      } finally { after.close(); }
      const storageBeforeReplace = openLockFreeStorageSnapshot(checkout, generation);
      try {
        fs.unlinkSync(path.join(checkout.root, 'provider.go'));
        write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
        const replaced = await measureSync(checkout, generation, adapter);
        expect(callTargets(storageBeforeReplace.getDb())).toEqual([{ path: 'provider.go' }]);
        const latest = openPublished(checkout);
        try {
          expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
          await expectFresh(checkout, latest.getDb());
        } finally { latest.close(); }
        for (const { result, scheduledAllFiles, priorPlans } of [added, replaced]) {
          expect(result.replayWork.affectedExecution).toMatchObject({ result: 'used', producers: 1 });
          expect(scheduledAllFiles).toBe(false);
          expect(result.replayWork.rawReferencesVisited).toBe(1);
          expect(result.referenceReuse.resolved).toBe(1);
          expect(priorPlans.postings).toContainEqual(expect.stringMatching(/SEARCH k USING PRIMARY KEY \(kind=\? AND key=\?\)/));
          expect(priorPlans.postings).toContainEqual(expect.stringMatching(/SEARCH p USING INTEGER PRIMARY KEY \(rowid=\?\)/));
          expect(priorPlans.nodes).toContainEqual(expect.stringMatching(/SEARCH r USING PRIMARY KEY \(path=\?\)/));
          expect(priorPlans.nodes).toContainEqual(expect.stringMatching(/SEARCH n USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/));
          expect(priorPlans.nodes!.filter(detail => /SEARCH n USING INTEGER PRIMARY KEY/.test(detail))).toHaveLength(2);
          expect(priorPlans.nodes).not.toContainEqual(expect.stringMatching(/SCAN [nr]\b/));
        }
        const beforeWork = added.result.replayWork;
        const afterWork = replaced.result.replayWork;
        expect(beforeWork.overlayAffectedReferences).toMatchObject({ pathsCompared: 1, pathsVisited: 1,
          producers: 0, postingsVisited: 0 });
        expect(afterWork.overlayAffectedReferences).toMatchObject({ pathsCompared: 2, pathsVisited: 2, producers: 1 });
        expect(beforeWork.affectedReferences).toMatchObject({ postingsVisited: 1, producers: 1, fallback: null });
        expect(afterWork.affectedReferences).toMatchObject({ postingsVisited: 1, producers: 1, fallback: null });
        expect(afterWork.overlayAffectedReferences!.postingsVisited).toBeGreaterThan(0);
        measured.push([beforeWork.overlayAffectedReferences!.postingsVisited, afterWork.overlayAffectedReferences!.postingsVisited]);
      } finally { storageBeforeReplace.close(); }
    } finally { storageBeforeAdd.close(); }
  }
  expect(measured[1]).toEqual(measured[0]);
}, 90_000);

test.runIf(process.platform === 'linux')('patches the published overlay for a middle call without copying unrelated rows', async () => {
  const samples = [];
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
    const measured = (result: replay.OverlayReplay, scheduledAllFiles: boolean, donorBytes: number) => ({
      execution: result.replayWork.affectedExecution,
      rawVisits: result.replayWork.rawReferencesVisited,
      exactAttempts: result.referenceReuse.resolved,
      scheduledAllFiles,
      publication: result.publication,
      fallback: result.replayWork.sparsePublicationFallback,
      donorBytes,
    });
    expect(await syncShared(checkout)).toBe(generation);
    const adapter = readPublished(checkout, db => {
      expect(callTargets(db)).toEqual([{ path: 'provider.go' }]);
      expect(backgroundTargets(db)).toEqual(established);
      expect(db.prepare('SELECT replacements FROM overlay_keyed_failure_batch').get()).toEqual({ replacements: count + 1 });
      return sqliteAdapter(db);
    });
    // Lock-free storage snapshots keep the state from before each sync, to show
    // that a patch leaves it as it was. They are not product readers.
    const storageBeforeFirst = openLockFreeStorageSnapshot(checkout, generation);
    try {
      fs.unlinkSync(path.join(checkout.root, 'provider.go'));
      write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
      const firstDonorBytes = fs.statSync(overlayPath(checkout)).size;
      const first = await measureSync(checkout, generation, adapter);
      const middle = Math.floor(count / 2);
      const carriedPath = established[middle]!.path;
      const current = openPublished(checkout);
      try {
        expect(callTargets(current.getDb())).toEqual([{ path: 'replacement.go' }]);
        expect(backgroundTargets(current.getDb())).toEqual(established);
        await expectFresh(checkout, current.getDb());

        const carriedDb = current.getDb();
        const target = carriedDb.prepare('SELECT id FROM nodes WHERE file_path = ? AND kind = ?').get(carriedPath, 'function').id;
        const carriedReceipt = seekOverlayReferenceProducers(carriedDb, [['node', target]]);
        expect(carriedReceipt.producers).toEqual([expect.objectContaining({
          identity: expect.objectContaining({ origin: 'base', path: 'background.go' }), targetNodeId: target, outcome: 'resolved',
        })]);
      } finally { current.close(); }
      const storageBeforeRepeat = openLockFreeStorageSnapshot(checkout, generation);
      try {
        fs.unlinkSync(path.join(checkout.root, carriedPath));
        write(checkout.root, 'later.go', `package affected\nfunc absentBackground${middle}() {}\n`);
        const repeatDonorBytes = fs.statSync(overlayPath(checkout)).size;
        const repeat = await measureSync(checkout, generation, adapter);
        const latest = openPublished(checkout);
        try {
          expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
          expect(backgroundTargets(latest.getDb())).toEqual(established.map((file, i) => i === middle ? { path: 'later.go' } : file));
          await expectFresh(checkout, latest.getDb());
        } finally { latest.close(); }
        expect(backgroundTargets(storageBeforeRepeat.getDb())).toEqual(established);
        expect(callTargets(storageBeforeRepeat.getDb())).toEqual([{ path: 'replacement.go' }]);
        samples.push({
          actual: measured(first.result, first.scheduledAllFiles, firstDonorBytes), count,
        }, {
          actual: measured(repeat.result, repeat.scheduledAllFiles, repeatDonorBytes), count,
        });
      } finally { storageBeforeRepeat.close(); }
      expect(callTargets(storageBeforeFirst.getDb())).toEqual([{ path: 'provider.go' }]);
      expect(backgroundTargets(storageBeforeFirst.getDb())).toEqual(established);
    } finally { storageBeforeFirst.close(); }
  }
  expect(samples).toHaveLength(4);
  const trace = process.env.CODEGRAPH_TRACE_SHARED_PHASES;
  if (trace) fs.appendFileSync(trace, JSON.stringify({ phase: 'affected-growth-test',
    samples: samples.map(({ actual, count }) => ({ count, work: actual.publication?.work })) }) + '\n');
  for (const { actual } of samples) {
    expect(actual, JSON.stringify(samples)).toMatchObject({
      execution: { result: 'used', producers: 1, retainedProducersCopied: 0,
        retainedEdgePayloadsCopied: 0, retainedPostingsCopied: 0 },
      exactAttempts: 1, rawVisits: 1, scheduledAllFiles: false,
      publication: { kind: 'patched', work: { donorBytes: actual.donorBytes } },
    });
  }
  for (const edit of [0, 1]) {
    const small = samples[edit]!.actual;
    const large = samples[edit + 2]!.actual;
    expect(large.donorBytes).toBeGreaterThan(small.donorBytes);
    const smallTables = small.publication!.work.tables;
    const largeTables = large.publication!.work.tables;
    const { overlay_input_receipt: smallInputs, ...smallGraph } = smallTables;
    const { overlay_input_receipt: largeInputs, ...largeGraph } = largeTables;
    expect(largeGraph).toEqual(smallGraph);
    expect(largeGraph.edges!.written).toBeGreaterThan(0);
    expect(largeGraph.overlay_reference_posting!.written).toBeGreaterThan(0);
    for (const receipt of [smallInputs, largeInputs]) {
      expect(receipt).toBeDefined();
      expect(receipt!.read).toBeGreaterThan(0);
      expect(receipt!.written).toBeGreaterThan(0);
      const pathDepthBound = 2 * ('established64.go'.length + 'replacement.go'.length + 2);
      expect(receipt!.read).toBeLessThanOrEqual(pathDepthBound);
      expect(receipt!.written).toBeLessThanOrEqual(pathDepthBound);
    }
  }
}, 90_000);

test.runIf(process.platform === 'linux')('compares all live sparse patch phases with a fresh index', async () => {
  const { checkout, generation } = await createCheckout(4);
  const provider = 'package affected\nfunc editedTarget() {}\n';
  write(checkout.root, 'provider.go', provider);
  write(checkout.root, 'established.go', 'package affected\nfunc absentBackground0() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const adapter = readPublished(checkout, sqliteAdapter);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', provider);
  const patched = fs.mkdtempSync(path.join(path.dirname(checkout.root), 'patched-phases-'));
  const exact = fs.mkdtempSync(path.join(path.dirname(checkout.root), 'fresh-phases-'));
  vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', patched);
  const { result } = await measureSync(checkout, generation, adapter)
    .finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
  expect(result, result.replayWork.sparsePublicationFallback).toHaveProperty('publication.kind', 'patched');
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
  expect(fs.readdirSync(patched).sort()).toEqual(phases);
  expect(fs.readdirSync(exact).sort()).toEqual(phases);
  for (const phase of phases) {
    const actual = createDatabase(path.join(patched, phase), { readOnly: true }).db;
    const oracle = createDatabase(path.join(exact, phase), { readOnly: true }).db;
    try {
      expect(graphRows(actual, tables), phase).toEqual(graphRows(oracle, tables));
      const calls = (db: SqliteDatabase) => db.prepare(`SELECT source, target, line, col FROM edges
        WHERE kind = 'calls' ORDER BY abs(id)`).all();
      expect(calls(actual), phase).toEqual(calls(oracle));
    }
    finally {
      actual.close();
      oracle.close();
    }
  }
});

test.runIf(process.platform === 'linux')('uses exact publication when a replacement can synthesize a Go implementation edge', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const adapter = readPublished(checkout, sqliteAdapter);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', `package affected
type Ready interface { IsReady() bool }
type worker struct {}
func (worker) IsReady() bool { return true }
func editedTarget() {}
`);
  const { result } = await measureSync(checkout, generation, adapter);
  const current = openPublished(checkout);
  try {
    expect(current.getDb().prepare(`SELECT source.name AS source, target.name AS target FROM edges e
      JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
      WHERE e.kind = 'implements'`).all()).toContainEqual({ source: 'worker', target: 'Ready' });
    await expectFresh(checkout, current.getDb());
  } finally { current.close(); }
  expect(result.replayWork).toMatchObject({ sparsePublicationFallback: 'unproved-derived-output' });
  expect(result).not.toHaveProperty('publication');
});

test.runIf(process.platform === 'linux')('checks the complete predecessor when discovery omits a newly added file', async () => {
  const { checkout, generation } = await createCheckout(4);
  const provider = 'package affected\nfunc editedTarget() {}\n';
  write(checkout.root, 'provider.go', provider);
  expect(await syncShared(checkout)).toBe(generation);
  const adapter = readPublished(checkout, sqliteAdapter);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', provider);
  write(checkout.root, 'hidden.go', 'package affected\nfunc absentBackground0() {}\n');
  const { result } = await measureSync(checkout, generation, adapter, options => ({
    ...options, discovery: options.discovery && {
      ...options.discovery, paths: options.discovery.paths.filter(file => file !== 'hidden.go'),
    },
  }));
  const current = openPublished(checkout);
  try { await expectFresh(checkout, current.getDb()); } finally { current.close(); }
  expect(result.replayWork.sparsePublicationFallback).toBe('incomplete-prior-inputs');
  expect(result.publication).toBeUndefined();
});

test.runIf(process.platform === 'linux').each(['source', 'edge'] as const)(
  'checks the %s again just before publishing a sparse candidate', async damage => {
    const { checkout, generation } = await createCheckout(4);
    const provider = 'package affected\nfunc editedTarget() {}\n';
    write(checkout.root, 'provider.go', provider);
    expect(await syncShared(checkout)).toBe(generation);
    const location = overlayPath(checkout);
    const before = fs.statSync(location).ino;
    // A lock-free storage snapshot, not a product reader: it keeps the state from
    // before the sync to show that neither attempt changes what it reads.
    const storageBeforeSync = openLockFreeStorageSnapshot(checkout, generation);
    const attempts: replay.OverlayReplay[] = [];
    const build = replay.replayOverlay;
    const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await build(options);
      attempts.push(result);
      if (result.publication && damage === 'source') {
        write(checkout.root, 'replacement.go', `${provider}\nfunc late() {}\n`);
      } else if (result.publication) {
        const { db } = createDatabase(result.stageDbPath);
        try {
          expect(db.prepare(`DELETE FROM main.edges WHERE id IN (SELECT edge_id FROM main.overlay_reference_edge)`)
            .run().changes).toBe(1);
        } finally { db.close(); }
      }
      return result;
    });
    try {
      fs.unlinkSync(path.join(checkout.root, 'provider.go'));
      write(checkout.root, 'replacement.go', provider);
      if (damage === 'source') {
        await expect(syncShared(checkout)).rejects.toThrow('Checkout changed during overlay build: replacement.go');
        expect(attempts).toHaveLength(1);
        expect(fs.statSync(location).ino).toBe(before);
      } else {
        expect(await syncShared(checkout)).toBe(generation);
        expect(attempts).toHaveLength(2);
        expect(attempts[1]?.replayWork.sparsePublicationFallback).toBe('provider-edge-closure');
        expect(fs.statSync(location).ino).not.toBe(before);
        const current = openPublished(checkout);
        try { await expectFresh(checkout, current.getDb()); } finally { current.close(); }
      }
      expect(attempts[0]?.publication?.kind).toBe('patched');
      expect(callTargets(storageBeforeSync.getDb())).toEqual([{ path: 'provider.go' }]);
    } finally {
      observer.mockRestore();
      storageBeforeSync.close();
    }
  });

test.runIf(process.platform === 'linux')('uses exact replay when a carried edge payload is missing', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  write(checkout.root, 'established.go', 'package affected\nfunc absentBackground0() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const { db } = createDatabase(overlayPath(checkout));
  try {
    const removed = db.prepare(`DELETE FROM edges WHERE id IN (
      SELECT r.edge_id FROM overlay_reference_edge r JOIN overlay_reference_producers p ON p.base_raw_id = r.raw_id
      WHERE p.path = 'background.go'
    )`).run();
    expect(removed.changes).toBe(1);
    expect(db.prepare('SELECT replacements FROM overlay_keyed_failure_batch').get()).toBeUndefined();
  } finally { db.close(); }
  const adapter = readPublished(checkout, sqliteAdapter);
  fs.unlinkSync(path.join(checkout.root, 'provider.go'));
  write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
  const { result, scheduledAllFiles } = await measureSync(checkout, generation, adapter);
  expect(result.replayWork.affectedExecution).toMatchObject({ result: 'fallback', reason: 'missing-overlay-batch-proof' });
  expect(scheduledAllFiles).toBe(true);
  const latest = openPublished(checkout);
  try {
    expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
    await expectFresh(checkout, latest.getDb());
  } finally { latest.close(); }
});

test.runIf(process.platform === 'linux')('keeps exact replay when the base contains prerequisite producers', async () => {
  const { checkout, generation } = await createCheckout(4, true);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const adapter = readPublished(checkout, db => {
    expect(db.prepare(`SELECT count(*) AS n FROM base.resolution_reference_producers WHERE phase = 'prerequisite'`).get())
      .toEqual({ n: 1 });
    return sqliteAdapter(db);
  });
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  const { result, scheduledAllFiles } = await measureSync(checkout, generation, adapter);
  const latest = openPublished(checkout);
  try {
    expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
    await expectFresh(checkout, latest.getDb());
  } finally { latest.close(); }
  expect(result.replayWork.affectedExecution).toMatchObject({ result: 'fallback' });
  expect(scheduledAllFiles).toBe(true);
});

test.runIf(process.platform === 'linux').each([
  ['producer target', 'ALTER TABLE overlay_reference_producers RENAME COLUMN target_node_id TO wrong_target'],
  ['extraction digest', 'ALTER TABLE raw_extraction_reuse_v1 RENAME COLUMN digest TO wrong_digest'],
])('uses exact replay when the published %s schema is incompatible', async (_receipt, corrupt) => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare('SELECT version FROM overlay_reference_proof').get()).toEqual({ version: 1 });
    db.exec(corrupt);
  } finally { db.close(); }
  const adapter = readPublished(checkout, db => {
    expect(callTargets(db)).toEqual([{ path: 'provider.go' }]);
    return sqliteAdapter(db);
  });
  // A lock-free storage snapshot, not a product reader: it keeps the state from
  // before the sync to show that the publish leaves it as it was.
  const storageBeforeSync = openLockFreeStorageSnapshot(checkout, generation);
  try {
    fs.unlinkSync(path.join(checkout.root, 'provider.go'));
    write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
    const { result, scheduledAllFiles } = await measureSync(checkout, generation, adapter);
    expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'missing-overlay-proof' });
    expect(result.replayWork.overlayAffectedReferences).toMatchObject({ postingsVisited: 0, producers: 0 });
    expect(scheduledAllFiles).toBe(true);
    expect(callTargets(storageBeforeSync.getDb())).toEqual([{ path: 'provider.go' }]);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
  } finally { storageBeforeSync.close(); }
});

test.runIf(process.platform === 'linux')('falls back if a prior discovery receipt claims a provider was already present', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  const { extractionInputs } = readManifest(checkout.repoDir, generation);
  const claimedPrior = snapshot(checkout.root).inputs;
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare('SELECT replacements FROM overlay_keyed_failure_batch').get()).toEqual({ replacements: 0 });
    const claimed = prepareOverlayInputReceipt(extractionInputs, claimedPrior, db);
    expect(claimed.discovery?.paths).toEqual(['provider.go']);
    expect(claimed.publish(db, true).receiptWritten).toBeGreaterThan(0);
  } finally { db.close(); }
  const adapter = readPublished(checkout, db => {
    expect(callTargets(db)).toEqual([]);
    return sqliteAdapter(db);
  });
  // A lock-free storage snapshot, not a product reader: it keeps the state from
  // before the sync to show that the publish leaves it as it was.
  const storageBeforeSync = openLockFreeStorageSnapshot(checkout, generation);
  try {
    const { result } = await measureSync(checkout, generation, adapter);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'changed-input-stream' });
    expect(callTargets(storageBeforeSync.getDb())).toEqual([]);
  } finally { storageBeforeSync.close(); }
});

test.runIf(process.platform === 'linux')('matches fresh edge order when an inherited caller is untracked without a byte change', async () => {
  const { checkout, generation } = await createCheckout(4, false, true);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const adapter = readPublished(checkout, sqliteAdapter);
  const original = fs.readFileSync(path.join(checkout.root, 'a-reader.go'));
  git(checkout.root, ['rm', '--cached', '--', 'a-reader.go']);
  expect(fs.readFileSync(path.join(checkout.root, 'a-reader.go'))).toEqual(original);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  expect(snapshot(checkout.root).sourcePaths.filter(file => file === 'a-reader.go' || file === 'reader.go'))
    .toEqual(['reader.go', 'a-reader.go']);
  const { result } = await measureSync(checkout, generation, adapter);
  const latest = openPublished(checkout);
  try {
    expect(latest.getDb().prepare(`SELECT s.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND t.file_path = 'provider.go' ORDER BY abs(e.id)`).all())
      .toEqual([{ path: 'reader.go' }, { path: 'a-reader.go' }]);
    await expectFresh(checkout, latest.getDb());
  } finally { latest.close(); }
  expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'changed-reference-order' });
});

test.runIf(process.platform === 'linux')('uses exact replay if the optional prior batch marker is not a table', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare('SELECT replacements FROM overlay_keyed_failure_batch').get()).toEqual({ replacements: 0 });
    db.exec(`ALTER TABLE overlay_keyed_failure_batch RENAME TO stored_failure_batch;
      CREATE VIEW overlay_keyed_failure_batch AS
        SELECT version, abs(-9223372036854775808) AS replacements FROM stored_failure_batch`);
  } finally { db.close(); }
  const adapter = readPublished(checkout, sqliteAdapter);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  const { result } = await measureSync(checkout, generation, adapter);
  expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'missing-overlay-batch-proof' });
  const latest = openPublished(checkout);
  try {
    expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
    await expectFresh(checkout, latest.getDb());
  } finally { latest.close(); }
});
