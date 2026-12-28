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
import * as replay from '../src/shared/replay';
import { seekOverlayReferenceProducers } from '../src/shared/overlay-reference-dependencies';
import { snapshot } from '../src/shared/snapshot';
import { openSharedIndex, overlayPath } from '../src/shared/store';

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
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation };
}

function callTargets(db: SqliteDatabase) {
  return db.prepare(`SELECT t.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
    JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND s.file_path = 'reader.go' ORDER BY e.id`).all();
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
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
    const clean = openPublished(checkout);
    try {
      const { result, scheduledAllFiles } = await measureSync(checkout, generation, clean.getDb());
      expect(result.replayWork).toMatchObject({
        affectedExecution: { result: 'used', producers: 0 },
        rawReferencePopulation: count + 1,
        rawReferencesVisited: 0,
        groupReferencesAdmitted: count + 1,
      });
      expect(result.referenceReuse.resolved).toBe(0);
      expect(scheduledAllFiles).toBe(false);
    } finally { clean.close(); }
    const before = openPublished(checkout);
    try {
      const db = before.getDb();
      expect(db.prepare('SELECT count(*) AS n FROM main.raw_files').get()).toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM base.resolution_reference_producers WHERE outcome = 'failed'`).get())
        .toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM base.raw_unresolved_refs`).get()).toEqual({ n: count + 1 });
      expect(db.prepare(`SELECT count(*) AS n FROM unresolved_refs WHERE status = 'failed'`).get()).toEqual({ n: count + 1 });
      expect(callTargets(db)).toEqual([]);
      write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
      const added = await measureSync(checkout, generation, db);
      expect(callTargets(db)).toEqual([]);
      const after = openPublished(checkout);
      try {
        const resolved = after.getDb();
        expect(callTargets(resolved)).toEqual([{ path: 'provider.go' }]);
        await expectFresh(checkout, resolved);
        fs.unlinkSync(path.join(checkout.root, 'provider.go'));
        write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
        const replaced = await measureSync(checkout, generation, db);
        expect(callTargets(resolved)).toEqual([{ path: 'provider.go' }]);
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
        expect(beforeWork.overlayAffectedReferences).toMatchObject({ pathsCompared: count + 2, pathsVisited: 1,
          producers: 0, postingsVisited: 0 });
        expect(afterWork.overlayAffectedReferences).toMatchObject({ pathsCompared: count + 3, pathsVisited: 2, producers: 1 });
        expect(beforeWork.affectedReferences).toMatchObject({ postingsVisited: 1, producers: 1, fallback: null });
        expect(afterWork.affectedReferences).toMatchObject({ postingsVisited: 1, producers: 1, fallback: null });
        expect(afterWork.overlayAffectedReferences!.postingsVisited).toBeGreaterThan(0);
        measured.push([beforeWork.overlayAffectedReferences!.postingsVisited, afterWork.overlayAffectedReferences!.postingsVisited]);
      } finally { after.close(); }
    } finally { before.close(); }
  }
  expect(measured[1]).toEqual(measured[0]);
}, 90_000);

test.runIf(process.platform === 'linux')('retains unrelated published call targets without settling their producers again', async () => {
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
    const expectedCopiedPostings = (graph: SqliteDatabase, excludedTarget: string) => graph.prepare(`SELECT count(*) AS n
      FROM overlay_reference_posting k JOIN overlay_reference_producers p ON p.id = k.producer_id
      JOIN nodes t ON t.id = p.target_node_id WHERE t.file_path <> ?`).get(excludedTarget).n;
    const measured = (result: replay.OverlayReplay, scheduledAllFiles: boolean) => ({
      execution: result.replayWork.affectedExecution,
      rawVisits: result.replayWork.rawReferencesVisited,
      exactAttempts: result.referenceReuse.resolved,
      scheduledAllFiles,
    });
    expect(await syncShared(checkout)).toBe(generation);
    const prior = openPublished(checkout);
    try {
      const db = prior.getDb();
      expect(callTargets(db)).toEqual([{ path: 'provider.go' }]);
      expect(backgroundTargets(db)).toEqual(established);
      expect(db.prepare('SELECT replacements FROM overlay_keyed_failure_batch').get()).toEqual({ replacements: count + 1 });

      fs.unlinkSync(path.join(checkout.root, 'provider.go'));
      write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
      const first = await measureSync(checkout, generation, db);
      const firstPostingCount = expectedCopiedPostings(db, 'provider.go');
      const current = openPublished(checkout);
      try {
        expect(callTargets(current.getDb())).toEqual([{ path: 'replacement.go' }]);
        expect(backgroundTargets(current.getDb())).toEqual(established);
        await expectFresh(checkout, current.getDb());

        const middle = Math.floor(count / 2);
        const carriedPath = established[middle]!.path;
        const carriedDb = current.getDb();
        const target = carriedDb.prepare('SELECT id FROM nodes WHERE file_path = ? AND kind = ?').get(carriedPath, 'function').id;
        const carriedReceipt = seekOverlayReferenceProducers(carriedDb, [['node', target]]);
        expect(carriedReceipt.producers).toEqual([expect.objectContaining({
          identity: expect.objectContaining({ origin: 'base', path: 'background.go' }), targetNodeId: target, outcome: 'resolved',
        })]);
        const secondPostingCount = expectedCopiedPostings(carriedDb, carriedPath);
        fs.unlinkSync(path.join(checkout.root, carriedPath));
        write(checkout.root, 'later.go', `package affected\nfunc absentBackground${middle}() {}\n`);
        const repeat = await measureSync(checkout, generation, carriedDb);
        const latest = openPublished(checkout);
        try {
          expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
          expect(backgroundTargets(latest.getDb())).toEqual(established.map((file, i) => i === middle ? { path: 'later.go' } : file));
          await expectFresh(checkout, latest.getDb());
        } finally { latest.close(); }
        expect(backgroundTargets(carriedDb)).toEqual(established);
        expect(callTargets(carriedDb)).toEqual([{ path: 'replacement.go' }]);
        samples.push({
          actual: measured(first.result, first.scheduledAllFiles), count, expectedPostings: firstPostingCount,
        }, {
          actual: measured(repeat.result, repeat.scheduledAllFiles), count, expectedPostings: secondPostingCount,
        });
      } finally { current.close(); }
      expect(callTargets(db)).toEqual([{ path: 'provider.go' }]);
      expect(backgroundTargets(db)).toEqual(established);
    } finally { prior.close(); }
  }
  expect(samples).toHaveLength(4);
  for (const { actual, count, expectedPostings } of samples) {
    expect(expectedPostings).toBeGreaterThan(count);
    expect(actual, JSON.stringify(samples)).toMatchObject({
      execution: { result: 'used', producers: 1, retainedProducersCopied: count,
        retainedEdgePayloadsCopied: count, retainedPostingsCopied: expectedPostings },
      exactAttempts: 1, rawVisits: 1, scheduledAllFiles: false,
    });
  }
}, 90_000);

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
  const prior = openPublished(checkout);
  try {
    fs.unlinkSync(path.join(checkout.root, 'provider.go'));
    write(checkout.root, 'replacement.go', 'package affected\nfunc editedTarget() {}\n');
    const { result, scheduledAllFiles } = await measureSync(checkout, generation, prior.getDb());
    expect(result.replayWork.affectedExecution).toMatchObject({ result: 'fallback', reason: 'missing-overlay-batch-proof' });
    expect(scheduledAllFiles).toBe(true);
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'replacement.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('keeps exact replay when the base contains prerequisite producers', async () => {
  const { checkout, generation } = await createCheckout(4, true);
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

test.runIf(process.platform === 'linux')('falls back if a prior discovery receipt claims a provider was already present', async () => {
  const { checkout, generation } = await createCheckout(4);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
  const claimedPrior = snapshot(checkout.root).inputs.filter(([file]) => file === 'placeholder.go' || file === 'provider.go');
  expect(claimedPrior.map(([file]) => file)).toEqual(['placeholder.go', 'provider.go']);
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare('SELECT replacements FROM overlay_keyed_failure_batch').get()).toEqual({ replacements: 0 });
    const changed = db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?')
      .run(JSON.stringify(claimedPrior), 'shared_overlay_input_differences_v1');
    expect(changed.changes).toBe(1);
  } finally { db.close(); }
  const prior = openPublished(checkout);
  try {
    expect(callTargets(prior.getDb())).toEqual([]);
    const { result } = await measureSync(checkout, generation, prior.getDb());
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'changed-input-stream' });
    expect(callTargets(prior.getDb())).toEqual([]);
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('matches fresh edge order when an inherited caller is untracked without a byte change', async () => {
  const { checkout, generation } = await createCheckout(4, false, true);
  write(checkout.root, 'placeholder.go', 'package affected\nfunc placeholder() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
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
    expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'changed-reference-order' });
  } finally { prior.close(); }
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
  const prior = openPublished(checkout);
  try {
    write(checkout.root, 'provider.go', 'package affected\nfunc editedTarget() {}\n');
    const { result } = await measureSync(checkout, generation, prior.getDb());
    expect(result.replayWork.affectedExecution).toEqual({ result: 'fallback', reason: 'missing-overlay-batch-proof' });
    const latest = openPublished(checkout);
    try {
      expect(callTargets(latest.getDb())).toEqual([{ path: 'provider.go' }]);
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
  } finally { prior.close(); }
});
