import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { attachBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { ReferenceWitnesses } from '../src/shared/reference-witnesses';
import * as referenceGroups from '../src/shared/replay-reference-groups';
import * as replay from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { openLockFreeStorageSnapshot } from './shared-storage-snapshot';

const repo = 'github.com/example/sync-work';
const temporary: string[] = [];
const callerSource = "import { run } from './barrel';\nexport function caller() { return run(); }\n";
const edit = "export { run } from './second';\n";

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

function backgroundSource(index: number, caller = 'backgroundCaller'): string {
  return `function backgroundTarget${index}() { return ${index}; }\n` +
    `export function ${caller}${index}() { return backgroundTarget${index}(); }\n`;
}

function requireSharedCheckout(root: string): SharedCheckout {
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error(`Fixture is not configured for shared CodeGraph: ${root}`);
  return checkout;
}

async function fixture(count: number, layout: 'one file' | 'independent files', sourcesToAdd: Record<string, string> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-sync-work-'));
  temporary.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'codegraph', 'shared.json'));
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, 'caller.ts', callerSource);
  write(root, 'barrel.ts', "export { run } from './first';\n");
  write(root, 'first.ts', 'export function run() { return 1; }\n');
  write(root, 'second.ts', 'export function run() { return 2; }\n');
  const sources = Array.from({ length: count }, (_, index) => backgroundSource(index));
  if (layout === 'one file') write(root, 'background.js', sources.join('\n'));
  else sources.forEach((source, index) => write(root, `background${index}.js`, source));
  for (const [file, source] of Object.entries(sourcesToAdd)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);

  const checkout = requireSharedCheckout(root);
  const { generation } = await buildBase(repo);
  const basePath = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const { db } = createDatabase(basePath, { readOnly: true });
  try {
    expect(db.prepare(`SELECT count(*) AS refs, count(DISTINCT file_path) AS paths
      FROM raw_unresolved_refs WHERE file_path GLOB 'background*.js' AND reference_kind = 'calls'`).get())
      .toEqual({ refs: count, paths: layout === 'one file' ? 1 : count });
  } finally { db.close(); }
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory, basePath };
}

// A product reader holds shared-init.lock shared, and a sync in this process
// refuses while one is open (ruling 204). So each reader closes before the next
// sync, and the test opens a new one to read what the sync published.
function readPublished<T>(checkout: SharedCheckout, refusal: string, read: (db: SqliteDatabase) => T): T {
  const reader = openSharedIndex(checkout, 'verify').connection;
  if (!reader) throw new Error(refusal);
  try { return read(reader.getDb()); } finally { reader.close(); }
}

function inspectOverlay<T>(checkout: SharedCheckout, generation: string, differences: number, inspect: (db: SqliteDatabase) => T): T {
  const { status, connection } = openSharedIndex(checkout, 'verify');
  try {
    expect(status).toMatchObject({ state: 'ready', generation, differences });
    expect(status.refusal).toBeUndefined();
    if (!connection) throw new Error('Ready overlay did not open');
    return inspect(connection.getDb());
  } finally { connection?.close(); }
}

test('keeps the Go synthesis receipt in the base when initializing a clean overlay', async () => {
  const { checkout, generation } = await fixture(0, 'independent files', {
    'go.mod': 'module example.com/sync-work\n\ngo 1.22\n',
    'job.go': `package work
type Job struct { fn func() int }
func Handler() int { return 1 }
func newJob() *Job { return &Job{fn: Handler} }
func (j *Job) Run() int { return j.fn() }
`,
  });
  inspectOverlay(checkout, generation, 0, db => {
    const base = db.prepare(`SELECT value FROM base.project_metadata
      WHERE key = 'shared_go_func_field_proposals'`).get();
    expect(JSON.parse(String(base?.value)).edges).toEqual([
      expect.objectContaining({ metadata: expect.objectContaining({ synthesizedBy: 'go-func-field' }) }),
    ]);
    expect(db.prepare(`SELECT key FROM main.project_metadata
      WHERE key = 'shared_go_func_field_proposals'`).get()).toBeUndefined();
  });
});

function callerTargets(db: SqliteDatabase) {
  return db.prepare(`SELECT t.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
    JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND s.file_path = 'caller.ts' AND e.kind = 'calls'`).all();
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter((name) => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

async function expectFreshRows(checkout: SharedCheckout, expected: Record<string, unknown[]>) {
  const fresh = await CodeGraph.init(checkout.root);
  try {
    const result = await fresh.indexAll();
    expect(result).toMatchObject({ success: true, filesErrored: 0 });
    expect(result.filesIndexed).toBeGreaterThan(0);
  } finally { fresh.close(); }
  const oracle = getDatabasePath(checkout.root);
  const { db } = createDatabase(oracle, { readOnly: true });
  try { expect(expected).toEqual(graphRows(db)); } finally {
    db.close();
    fs.unlinkSync(oracle);
  }
}

async function expectFreshGraph(checkout: SharedCheckout, generation: string, priorDifferences: number) {
  const shared = inspectOverlay(checkout, generation, priorDifferences + 1, (db) => {
    expect(callerTargets(db)).toEqual([{ path: 'second.ts' }]);
    return graphRows(db);
  });
  await expectFreshRows(checkout, shared);
}

async function referenceVisits(count: number, layout: 'one file' | 'independent files') {
  const { checkout, generation } = await fixture(count, layout);
  expect(inspectOverlay(checkout, generation, 0, callerTargets)).toEqual([{ path: 'first.ts' }]);
  write(checkout.root, 'barrel.ts', edit);

  const visits: number[] = [];
  const original = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async (options) => {
    const result = await original({ ...options, measureReplayWork: true });
    expect(result.replayWork.measured).toBe(true);
    visits.push(result.replayWork.rawReferencesVisited);
    return result;
  });
  try { expect(await syncShared(checkout)).toBe(generation); } finally { observer.mockRestore(); }

  await expectFreshGraph(checkout, generation, 0);
  expect(visits).toHaveLength(1);
  expect(visits[0]).toBeGreaterThan(0);
  return visits[0]!;
}

test.runIf(process.platform === 'linux').each(['one file', 'independent files'] as const)(
  'shared sync visits no more references when unrelated calls grow in %s', async (layout) => {
    const small = await referenceVisits(4, layout);
    const large = await referenceVisits(128, layout);
    expect(large, 'raw references visited by shared sync').toBeLessThanOrEqual(small);
  }, 60_000,
);

test.runIf(process.platform === 'linux')('shared sync keeps unrelated occurrences in a dependent Go file inherited', async () => {
  async function measure(count: number) {
    const before = Array.from({ length: count }, () => '  steadyTarget()');
    const missing = Array.from({ length: count }, (_, i) => `unrelatedMissing${String(i).padStart(3, '0')}`);
    const after = missing.map(name => `  ${name}()`);
    const { checkout, generation, basePath } = await fixture(0, 'independent files', {
      'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
      'client.go': ['package contacts', 'func steadyTarget() {}', 'func reader() {',
        ...before, '  editedTarget()', ...after, '}', ''].join('\n'),
    });
    const { db: base } = createDatabase(basePath, { readOnly: true });
    try {
      const raw = base.prepare(`SELECT reference_name AS name, count(*) AS population FROM raw_unresolved_refs
        WHERE file_path = 'client.go' AND reference_kind = 'calls' GROUP BY reference_name ORDER BY reference_name`);
      expect(raw.all()).toEqual([
        { name: 'editedTarget', population: 1 },
        { name: 'steadyTarget', population: count },
        ...missing.map(name => ({ name, population: 1 })),
      ]);
      expect(base.prepare(`SELECT sum(population) AS population, sum(failed) AS failed FROM reference_group
        WHERE path = 'client.go'`).get()).toEqual({ population: 2 * count + 1, failed: count + 1 });
    } finally { base.close(); }

    const results: replay.OverlayReplay[] = [];
    const original = replay.replayOverlay;
    const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await original({ ...options, measureReplayWork: true });
      results.push(result);
      return result;
    });
    const verify = vi.spyOn(ReferenceResolver.prototype, 'verifyReferenceGroupProbe');
    let unrelatedClaims: number;
    write(checkout.root, 'provider.go', 'package contacts\nfunc editedTarget() {}\n');
    try {
      expect(await syncShared(checkout)).toBe(generation);
      unrelatedClaims = verify.mock.calls.filter(([probe]) => {
        const [method, [language, name]] = JSON.parse(probe) as [string, string[]];
        return method === 'frameworkClaim' && language === 'go' && name?.startsWith('unrelatedMissing');
      }).length;
    } finally {
      verify.mockRestore();
      observe.mockRestore();
    }
    const shared = inspectOverlay(checkout, generation, 1, db => {
      expect(db.prepare(`SELECT source.name AS source, target.name AS target FROM edges e
        JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
        WHERE source.file_path = 'client.go' AND target.file_path = 'provider.go' AND e.kind = 'calls'`).all())
        .toEqual([{ source: 'reader', target: 'editedTarget' }]);
      return graphRows(db);
    });
    await expectFreshRows(checkout, shared);
    expect(results).toHaveLength(1);
    const { replayWork, referenceReuse } = results[0]!;
    expect(replayWork.groupRejections.contactChanged).toBeGreaterThan(0);
    return { visits: replayWork.rawReferencesVisited, resolved: referenceReuse.resolved, reused: referenceReuse.reused, unrelatedClaims };
  }

  const small = await measure(4);
  const large = await measure(128);
  expect(large).toEqual(small);
  expect(large.unrelatedClaims).toBe(0);
}, 60_000);

test.runIf(process.platform === 'linux')('seeks affected failed producers in order as unrelated references grow', async () => {
  vi.stubEnv('CODEGRAPH_TRACE_REPLAY_WORK', '0');
  const expected = [
    { path: 'client.go', phase: 'dependent', batch: 1, outcome: 'failed', name: 'editedFirst' },
    { path: 'client.go', phase: 'dependent', batch: 1, outcome: 'failed', name: 'editedSecond' },
  ];
  const results = [];
  for (const count of [4, 128]) {
    const baseCalls = Array.from({ length: count }, (_, i) => `backgroundMissing${i}`);
    const localCalls = Array.from({ length: count }, (_, i) => `localMissing${i}`);
    const { checkout, generation, basePath } = await fixture(0, 'independent files', {
      'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
      'client.go': ['package contacts', 'func steadyTarget() {}', 'func reader() {',
        '  editedFirst()', '  steadyTarget()', '  editedSecond()', ...baseCalls.map(name => `  ${name}()`), '}', ''].join('\n'),
    });

    const base = createDatabase(basePath, { readOnly: true }).db;
    let rawIds: number[];
    try {
      const raw = base.prepare(`SELECT id, reference_name AS name FROM raw_unresolved_refs
        WHERE file_path = 'client.go' AND reference_kind = 'calls' ORDER BY id`).all();
      expect(raw.map(row => row.name)).toEqual(['editedFirst', 'steadyTarget', 'editedSecond', ...baseCalls]);
      rawIds = [raw[0]!.id, raw[2]!.id];
      expect(base.prepare(`SELECT reference_name AS name FROM unresolved_refs
        WHERE file_path = 'client.go' AND status = 'failed' ORDER BY id`).all().map(row => row.name))
        .toEqual(['editedFirst', 'editedSecond', ...baseCalls]);
    } finally { base.close(); }

    write(checkout.root, 'prior.go', ['package contacts', 'func priorReader() {',
      ...localCalls.map(name => `  ${name}()`), '}', ''].join('\n'));
    expect(await syncShared(checkout)).toBe(generation);

    const callsToProvider = (db: SqliteDatabase) => db.prepare(`SELECT s.name AS source, t.name AS target, e.line
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE s.file_path = 'client.go' AND t.file_path = 'provider.go' AND e.kind = 'calls'
      ORDER BY e.id`).all();
    const { population, covered } = readPublished(checkout, 'The previously published overlay did not open', db => {
      const population = db.prepare(`SELECT count(*) AS n FROM base.resolution_reference_producers`).get().n;
      const covered = db.prepare(`SELECT sum(population) AS n FROM base.reference_group`).get().n;
      expect(covered).toBeGreaterThanOrEqual(count + 3);
      expect(population).toBeGreaterThan(covered);
      expect(db.prepare(`SELECT path FROM main.raw_extraction_reuse_v1 WHERE path = 'prior.go'`).all())
        .toEqual([{ path: 'prior.go' }]);
      expect(db.prepare(`SELECT reference_name AS name FROM main.raw_unresolved_refs
        WHERE file_path = 'prior.go' ORDER BY id`).all().map(row => row.name)).toEqual(localCalls);
      expect(db.prepare(`SELECT reference_name AS name FROM main.unresolved_refs
        WHERE file_path = 'prior.go' AND status = 'failed' ORDER BY id`).all().map(row => row.name)).toEqual(localCalls);
      expect(() => db.prepare('SELECT raw_id FROM main.resolution_reference_producers LIMIT 1').all())
        .toThrow(/no such table: main\.resolution_reference_producers/);
      expect(callsToProvider(db)).toEqual([]);
      return { population, covered };
    });

    // A lock-free storage snapshot, not a product reader: it keeps the state from
    // before the syncs, to show that they leave it as it was and to seek the
    // affected producers in that state for comparison with the sync's work.
    const storageBeforeSync = openLockFreeStorageSnapshot(checkout, generation);
    try {
      const db = storageBeforeSync.getDb();
      const observed: replay.OverlayReplay[] = [];
      const run = replay.replayOverlay;
      const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
        const result = await run({ ...options, measureReplayWork: true });
        observed.push(result);
        return result;
      });
      write(checkout.root, 'provider.go', 'package contacts\nfunc editedFirst() {}\nfunc editedSecond() {}\n');
      const producerQuery = /\b(?:FROM|JOIN)\s+base\.resolution_reference_producers\b/i;
      const postingQuery = /\bJOIN base\.reference_group_contact_range\b/i;
      const adapter = Object.getPrototypeOf(db) as SqliteDatabase;
      const prepareSql = adapter.prepare;
      const replayPlans: string[][] = [];
      const prepareReplay = vi.spyOn(adapter, 'prepare').mockImplementation(function (this: SqliteDatabase, sql) {
        if (postingQuery.test(sql)) {
          replayPlans.push(prepareSql.call(this, `EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
        }
        return prepareSql.call(this, sql);
      });
      try {
        try { expect(await syncShared(checkout)).toBe(generation); } finally { observe.mockRestore(); }
        expect(prepareReplay.mock.calls).toContainEqual([expect.stringMatching(producerQuery)]);

        prepareReplay.mockClear();
        expect(await syncShared(checkout)).toBe(generation);
        expect(prepareReplay.mock.calls.filter(([sql]) => postingQuery.test(sql))).toHaveLength(1);
        expect(prepareReplay.mock.calls).not.toContainEqual([expect.stringMatching(producerQuery)]);
      } finally { prepareReplay.mockRestore(); }
      expect(replayPlans).toHaveLength(2);
      for (const plan of replayPlans) {
        expect(plan).toContainEqual(expect.stringMatching(/SEARCH c USING PRIMARY KEY \(kind=\? AND key=\?\)/));
        expect(plan).toContainEqual(expect.stringMatching(/SEARCH p .* \(path=\?\)/));
        expect(plan).toContainEqual(expect.stringMatching(/USE TEMP B-TREE .*ORDER BY/));
      }
      expect(callsToProvider(db)).toEqual([]);
      await expectFreshRows(checkout, inspectOverlay(checkout, generation, 2, current => {
        expect(callsToProvider(current)).toEqual([
          { source: 'reader', target: 'editedFirst', line: 4 },
          { source: 'reader', target: 'editedSecond', line: 6 },
        ]);
        return graphRows(current);
      }));

      expect(observed).toHaveLength(1);
      expect(observed[0]!.replayWork.affectedReferences, 'normal shared replay must consume the affected producer seek')
        .toMatchObject({ postingsVisited: 2, producers: 2, fallback: 'missing-overlay-proof' });
      expect(observed[0]!.replayWork.groupRejections.contactChanged).toBe(2);
      expect(db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE name = 'replay_reference_files'`).get()).toBeUndefined();

      const prepare = vi.spyOn(db, 'prepare');
      const selected = referenceGroups.seekAffectedReferenceProducers(db, [
        ['name', 'editedSecond'], ['name', 'editedFirst'], ['name', 'editedSecond'], ['name', 'neverLookedUp'],
      ]);
      const statements = prepare.mock.calls.map(([sql]) => sql);
      prepare.mockRestore();
      expect(selected.coverage).toEqual({ population, covered });
      expect(selected.fallback).toBe('uncovered-base-producers');
      expect(selected.postingsVisited).toBe(2);
      expect(selected.ranges?.get('client.go')).toEqual(rawIds.map(id => ({ first: id, last: id })));
      const nameOf = db.prepare(`SELECT reference_name AS name FROM base.raw_unresolved_refs
        WHERE file_path = ? AND id = ?`);
      const producers = selected.producers.map(({ rawId, ...producer }) =>
        ({ ...producer, name: nameOf.get(producer.path, rawId).name }));
      expect(producers).toEqual(expected);
      expect(selected.producers.map(row => row.rawId)).toEqual(rawIds);

      const absent = referenceGroups.seekAffectedReferenceProducers(db, [['name', 'neverLookedUp']]);
      expect(absent.producers).toEqual([]);
      expect(absent.postingsVisited).toBe(0);
      const postingSql = statements.find(sql => postingQuery.test(sql));
      const producerSql = statements.find(sql => producerQuery.test(sql));
      if (!postingSql || !producerSql) throw new Error('The affected seek did not issue both SQL statements');
      const postingPlan = db.prepare(`EXPLAIN QUERY PLAN ${postingSql}`)
        .all(JSON.stringify([['name', 'editedFirst']])).map(row => row.detail);
      const producerPlan = db.prepare(`EXPLAIN QUERY PLAN ${producerSql}`)
        .all('client.go', rawIds[0], rawIds[0]).map(row => row.detail);
      expect(postingPlan).toContainEqual(expect.stringMatching(/SCAN x VIRTUAL TABLE INDEX/));
      expect(postingPlan).toContainEqual(expect.stringMatching(/SEARCH c USING PRIMARY KEY \(kind=\? AND key=\?\)/));
      expect(postingPlan).toContainEqual(expect.stringMatching(/USE TEMP B-TREE .*ORDER BY/));
      expect(producerPlan).toEqual([
        expect.stringMatching(/SEARCH .*raw_unresolved_refs_file \(file_path=\? AND id>\? AND id<\?\)/),
        expect.stringMatching(/SEARCH .*INTEGER PRIMARY KEY \(rowid=\?\)/),
      ]);
      results.push({ producers, rawIds, postingsVisited: selected.postingsVisited });
    } finally { storageBeforeSync.close(); }
  }
  expect(results[0]).toEqual(results[1]);
}, 60_000);

test.runIf(process.platform === 'linux').each([
  ['a renamed producer outcome column',
    'ALTER TABLE resolution_reference_producers RENAME COLUMN outcome TO unavailable'],
  ['an unsupported producer version',
    `DROP TABLE resolution_producer_version;
     CREATE TABLE resolution_producer_version (version INTEGER PRIMARY KEY);
     INSERT INTO resolution_producer_version VALUES (3)`],
  ['a renamed coverage column',
    'ALTER TABLE reference_producer_coverage RENAME COLUMN covered TO unavailable'],
] as const)('uses exact-capable sync after %s in a private base', async (_damage, corrupt) => {
  const { checkout, generation, basePath } = await fixture(0, 'independent files', {
    'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
    'client.go': 'package contacts\nfunc reader() { editedTarget() }\n',
    'replaced.go': 'package contacts\nfunc replacedReader() { editedTarget() }\n',
  });
  const contact = [['name', 'editedTarget']] as const;
  inspectOverlay(checkout, generation, 0, db => {
    const intact = referenceGroups.seekAffectedReferenceProducers(db, contact);
    expect(intact.postingsVisited).toBe(2);
    expect(intact.producers.map(row => row.path).sort()).toEqual(['client.go', 'replaced.go']);
  });

  const mode = fs.statSync(basePath).mode & 0o777;
  fs.chmodSync(basePath, mode | 0o200);
  try {
    const { db } = createDatabase(basePath);
    try {
      expect(db.prepare('SELECT version FROM resolution_producer_version').all()).toEqual([{ version: 2 }]);
      db.exec(corrupt);
      expect(db.prepare('SELECT version FROM reference_producer_coverage').all()).toEqual([{ version: 1 }]);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(basePath, mode); }

  const work: replay.OverlayReplay['replayWork'][] = [];
  const run = replay.replayOverlay;
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await run({ ...options, measureReplayWork: true });
    work.push(result.replayWork);
    return result;
  });
  write(checkout.root, 'provider.go', 'package contacts\nfunc editedTarget() {}\n');
  write(checkout.root, 'replaced.go', 'package contacts\nfunc replacedReader() {}\n');
  try { expect(await syncShared(checkout)).toBe(generation); } finally { observe.mockRestore(); }
  expect(work).toHaveLength(1);
  expect(work[0]!.affectedReferences).toEqual({ postingsVisited: 1, producers: 0, fallback: 'missing-base-proof' });
  expect(work[0]!.groupRejections.contactChanged).toBe(1);

  await expectFreshRows(checkout, inspectOverlay(checkout, generation, 2, db => {
    const explicit = referenceGroups.seekAffectedReferenceProducers(db, contact);
    expect(explicit).toMatchObject({ postingsVisited: 2, producers: [], fallback: 'missing-base-proof' });
    expect(explicit.coverage).toBeUndefined();
    expect(db.prepare(`SELECT s.name AS source, t.name AS target
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND t.file_path = 'provider.go'`).all())
      .toEqual([{ source: 'reader', target: 'editedTarget' }]);
    return graphRows(db);
  }));
});

async function syncWithOverlayWork(checkout: SharedCheckout, generation: string) {
  const work: replay.OverlayReplay['replayWork'][] = [];
  const run = replay.replayOverlay;
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await run({ ...options, measureReplayWork: true });
    work.push(result.replayWork);
    return result;
  });
  try { expect(await syncShared(checkout)).toBe(generation); } finally { observe.mockRestore(); }
  expect(work).toHaveLength(1);
  return work[0]!;
}

function goCallTargets(db: SqliteDatabase, file: string) {
  return db.prepare(`SELECT t.id, t.name FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = ? AND e.kind = 'calls' ORDER BY e.line`).all(file);
}

test.runIf(process.platform === 'linux')('seeks a published local negative call without visiting unrelated overlay producers', async () => {
  const visits = [];
  const contact = [['name', 'laterProvider']] as const;
  for (const count of [4, 64]) {
    const { checkout, generation } = await fixture(0, 'independent files', {
      'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
    });
    write(checkout.root, 'reader.go', 'package contacts\nfunc reader() { laterProvider() }\n');
    expect(await syncShared(checkout)).toBe(generation);
    // Lock-free storage snapshots, not product readers: they keep the state after
    // the first and second syncs, to show that later syncs leave it as it was and
    // to seek the producers in that state for comparison with the sync's work.
    const storageAfterFirst = openLockFreeStorageSnapshot(checkout, generation);
    try {
      const oldDb = storageAfterFirst.getDb();
      const rawId = (db: SqliteDatabase) => db.prepare(`SELECT id FROM main.raw_unresolved_refs
        WHERE file_path = 'reader.go' AND reference_name = 'laterProvider'`).get().id;
      const initialRawId = rawId(oldDb);
      const background = Array.from({ length: count }, (_, i) => `  unrelatedMissing${i}()`);
      write(checkout.root, 'a-background.go', ['package contacts', 'func background() {', ...background, '}', ''].join('\n'));
      expect(await syncShared(checkout)).toBe(generation);
      const grown = readPublished(checkout, 'The grown overlay did not open', priorDb => {
        expect(rawId(priorDb)).not.toBe(initialRawId);
        expect(priorDb.prepare(`SELECT count(*) AS n FROM main.raw_unresolved_refs
          WHERE file_path = 'a-background.go' AND reference_kind = 'calls'`).get().n).toBe(count);
        expect(priorDb.prepare(`SELECT status FROM unresolved_refs
          WHERE file_path = 'reader.go' AND reference_name = 'laterProvider'`).all()).toEqual([{ status: 'failed' }]);
        return graphRows(priorDb);
      });
      await expectFreshRows(checkout, grown);
      const storageAfterSecond = openLockFreeStorageSnapshot(checkout, generation);
      try {
        const priorDb = storageAfterSecond.getDb();
        write(checkout.root, 'provider.go', 'package contacts\nfunc laterProvider() {}\n');
        const work = await syncWithOverlayWork(checkout, generation);
        expect(goCallTargets(priorDb, 'reader.go')).toEqual([]);
        expect(goCallTargets(oldDb, 'reader.go')).toEqual([]);
        await expectFreshRows(checkout, inspectOverlay(checkout, generation, 3, db => {
          expect(goCallTargets(db, 'reader.go')).toEqual([expect.objectContaining({ name: 'laterProvider' })]);
          return graphRows(db);
        }));

        expect(work.overlayAffectedReferences).toMatchObject({ postingsVisited: 1, producers: 1 });
        const selected = referenceGroups.seekOverlayReferenceProducers(priorDb, contact);
        const extraction = priorDb.prepare(`SELECT digest, signature FROM main.raw_extraction_reuse_v1 WHERE path = 'reader.go'`).get();
        expect(selected.producers).toEqual([expect.objectContaining({
          identity: { origin: 'local', path: 'reader.go', ordinal: 1, ...extraction }, outcome: 'failed',
        })]);
        expect(selected.postingsVisited).toBe(1);
        expect(referenceGroups.seekOverlayReferenceProducers(oldDb, contact).producers).toEqual(selected.producers);
        expect(referenceGroups.seekOverlayReferenceProducers(priorDb, [['name', 'neverLookedUp']]))
          .toMatchObject({ producers: [], postingsVisited: 0, fallback: 'incomplete-overlay-proof' });
        visits.push(selected.postingsVisited);
      } finally { storageAfterSecond.close(); }
    } finally { storageAfterFirst.close(); }
  }
  expect(visits).toEqual([1, 1]);
}, 90_000);

test.runIf(process.platform === 'linux')('seeks the new target dependency of a published inherited producer', async () => {
  const { checkout, generation } = await fixture(0, 'independent files', {
    'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
    'client.go': 'package contacts\nfunc reader() { editedTarget() }\n',
  });
  const rawId = inspectOverlay(checkout, generation, 0, db => {
    expect(goCallTargets(db, 'client.go')).toEqual([]);
    expect(db.prepare(`SELECT status FROM unresolved_refs
      WHERE file_path = 'client.go' AND reference_name = 'editedTarget'`).all()).toEqual([{ status: 'failed' }]);
    return db.prepare(`SELECT id FROM base.raw_unresolved_refs
      WHERE file_path = 'client.go' AND reference_name = 'editedTarget'`).get().id;
  });
  write(checkout.root, 'provider.go', 'package contacts\nfunc editedTarget() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  const { targets, key, resolved } = readPublished(checkout, 'The resolved overlay did not open', priorDb => {
    const targets = goCallTargets(priorDb, 'client.go');
    expect(targets).toEqual([expect.objectContaining({ name: 'editedTarget' })]);
    const key = [['node', targets[0]!.id]] as const;
    expect(referenceGroups.seekAffectedReferenceProducers(priorDb, key).producers).toEqual([]);
    return { targets, key, resolved: graphRows(priorDb) };
  });
  await expectFreshRows(checkout, resolved);

  // A lock-free storage snapshot, not a product reader: it keeps the state from
  // before the sync, to show that the sync leaves it as it was and to seek the
  // producer in that state for comparison with the sync's work.
  const storageBeforeSync = openLockFreeStorageSnapshot(checkout, generation);
  try {
    const priorDb = storageBeforeSync.getDb();
    write(checkout.root, 'provider.go', 'package contacts\nfunc unrelatedTarget() {}\n');
    const work = await syncWithOverlayWork(checkout, generation);
    expect(goCallTargets(priorDb, 'client.go')).toEqual(targets);
    await expectFreshRows(checkout, inspectOverlay(checkout, generation, 1, db => {
      expect(goCallTargets(db, 'client.go')).toEqual([]);
      expect(db.prepare(`SELECT status FROM unresolved_refs
        WHERE file_path = 'client.go' AND reference_name = 'editedTarget'`).all()).toEqual([{ status: 'failed' }]);
      return graphRows(db);
    }));

    expect(work.overlayAffectedReferences).toMatchObject({ producers: 1 });
    const selected = referenceGroups.seekOverlayReferenceProducers(priorDb, key);
    expect(selected.postingsVisited).toBe(1);
    expect(selected.producers).toEqual([expect.objectContaining({
      identity: { origin: 'base', path: 'client.go', rawId }, outcome: 'resolved', targetNodeId: targets[0]!.id,
    })]);
    inspectOverlay(checkout, generation, 1, db => {
      expect(referenceGroups.seekOverlayReferenceProducers(db, key))
        .toMatchObject({ producers: [], postingsVisited: 0, fallback: 'incomplete-overlay-proof' });
    });
  } finally { storageBeforeSync.close(); }
});

test.runIf(process.platform === 'linux')('keeps Go lookups when upgrading an older keyed predecessor', async () => {
  const { checkout, generation } = await fixture(0, 'independent files', {
    'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
    'client.go': 'package contacts\nfunc reader() { editedTarget() }\n',
    'steady-reader.go': 'package contacts\nfunc steadyReader() { steadyTarget() }\n',
  });
  write(checkout.root, 'provider.go', 'package contacts\nfunc editedTarget() {}\n');
  write(checkout.root, 'steady-provider.go', 'package contacts\nfunc steadyTarget() {}\n');
  expect(await syncShared(checkout)).toBe(generation);

  const donor = createDatabase(overlayPath(checkout)).db;
  try {
    donor.exec('DROP INDEX main.overlay_reference_posting_by_producer');
  } finally { donor.close(); }

  const { key, retained } = readPublished(checkout, 'The overlay with the older receipt schema did not open', previous => {
    const target = goCallTargets(previous, 'steady-reader.go');
    expect(target).toEqual([expect.objectContaining({ name: 'steadyTarget' })]);
    const key = [['node', target[0]!.id]] as const;
    const retained = referenceGroups.seekOverlayReferenceProducers(previous, key);
    expect(retained.producers).toEqual([expect.objectContaining({ targetNodeId: target[0]!.id })]);
    expect(retained.postingsVisited).toBe(1);
    return { key, retained };
  });

  // A lock-free storage snapshot, not a product reader: it keeps the state from
  // before the sync, to show that the upgrade leaves it as it was.
  const storageBeforeSync = openLockFreeStorageSnapshot(checkout, generation);
  try {
    const previous = storageBeforeSync.getDb();
    write(checkout.root, 'provider.go', 'package contacts\nfunc unrelatedTarget() {}\n');
    const work = await syncWithOverlayWork(checkout, generation);
    expect(work.dependencyExecution).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(goCallTargets(previous, 'client.go')).toEqual([expect.objectContaining({ name: 'editedTarget' })]);
    expect(referenceGroups.seekOverlayReferenceProducers(previous, key)).toEqual(retained);
    await expectFreshRows(checkout, inspectOverlay(checkout, generation, 2, db => {
      expect(goCallTargets(db, 'client.go')).toEqual([]);
      expect(referenceGroups.seekOverlayReferenceProducers(db, key)).toEqual(retained);
      expect(db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'index'
        AND name = 'overlay_reference_posting_by_producer'`).get()).toBeDefined();
      return graphRows(db);
    }));
  } finally { storageBeforeSync.close(); }
});

test.runIf(process.platform === 'linux')('keeps a Go negative receipt when an unrelated masked base name matches it', async () => {
  const { checkout, generation } = await fixture(0, 'independent files', {
    'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
    'client.go': 'package contacts\nfunc reader() { missingOriginal() }\n',
    'provider.go': 'package contacts\nfunc oldName() {}\n',
  });
  write(checkout.root, 'client.go', 'package contacts\nfunc reader() { oldName() }\n');
  write(checkout.root, 'provider.go', 'package contacts\nfunc middleName() {}\n');
  expect((await syncWithOverlayWork(checkout, generation)).dependencyExecution).toMatchObject({ route: 'keyed' });
  const key = [['name', 'oldName']] as const;
  const prior = inspectOverlay(checkout, generation, 2, db => referenceGroups.seekOverlayReferenceProducers(db, key));
  expect(prior.producers).toEqual([expect.objectContaining({
    identity: expect.objectContaining({ path: 'client.go', origin: 'local' }), outcome: 'failed',
  })]);

  write(checkout.root, 'provider.go', 'package contacts\nfunc newName() {}\n');
  expect((await syncWithOverlayWork(checkout, generation)).dependencyExecution).toMatchObject({ route: 'keyed' });
  await expectFreshRows(checkout, inspectOverlay(checkout, generation, 2, db => {
    expect(referenceGroups.seekOverlayReferenceProducers(db, key)).toEqual(prior);
    return graphRows(db);
  }));
}, 60_000);

test.runIf(process.platform === 'linux')('records keyed Go postings without hashing unrelated declarations', async () => {
  const { checkout, generation } = await fixture(0, 'independent files', {
    'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
    'client.go': 'package contacts\nfunc reader() { editedTarget() }\n',
    'provider.go': 'package contacts\nfunc stableTarget() {}\n',
    'unrelated.d.ts': 'declare module \"unrelated\" { export function sample(): void; }\n',
  });
  write(checkout.root, 'provider.go', 'package contacts\nfunc stableTarget() {}\nfunc editedTarget() {}\n');
  const resolver = ReferenceResolver.prototype as unknown as { fingerprintAmbientInputs(): string };
  const fingerprint = vi.spyOn(resolver, 'fingerprintAmbientInputs');
  try {
    expect((await syncWithOverlayWork(checkout, generation)).dependencyExecution).toMatchObject({ route: 'keyed' });
    expect(fingerprint).not.toHaveBeenCalled();
  } finally { fingerprint.mockRestore(); }
  await expectFreshRows(checkout, inspectOverlay(checkout, generation, 1, db => {
    const targets = goCallTargets(db, 'client.go');
    expect(targets).toEqual([expect.objectContaining({ name: 'editedTarget' })]);
    expect(referenceGroups.seekOverlayReferenceProducers(db, [['node', targets[0]!.id]]).producers)
      .toEqual([expect.objectContaining({ targetNodeId: targets[0]!.id })]);
    return graphRows(db);
  }));
}, 60_000);

function pythonTargets(db: SqliteDatabase, filePattern: string, kind = 'calls') {
  return db.prepare(`SELECT s.file_path AS file, t.file_path AS target, t.name AS name
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path GLOB ? AND e.kind = ? ORDER BY file, target, name`).all(filePattern, kind);
}

function failedPythonCalls(db: SqliteDatabase, filePattern: string) {
  return db.prepare(`SELECT file_path AS file, reference_name AS name, status
    FROM unresolved_refs WHERE file_path GLOB ? AND language = 'python' AND reference_kind = 'calls'
    ORDER BY file, name`).all(filePattern);
}

async function pythonReferenceWork(count: number) {
  const clients = Array.from({ length: count }, (_, index) => {
    const suffix = String(index).padStart(3, '0');
    return { file: `stable_client_${suffix}.py`, missing: `absent_action_${suffix}` };
  });
  const background = Object.fromEntries(clients.map(({ file, missing }) => [file,
    `import steady_provider\n\ndef call_steady():\n    steady_provider.steady_action()\n    return ${missing}()\n`,
  ]));
  const provider = 'def local_value():\n    return 1\n';
  const { checkout, generation, basePath } = await fixture(0, 'independent files', {
    ...background,
    'steady_provider.py': 'def steady_action():\n    return 42\n',
    'changing_provider.py': provider,
    'affected.py': 'import changing_provider\n\ndef call_new_action():\n    return changing_provider.new_action()\n',
  });
  const clientFiles = 'stable_client_*.py';
  const { db: base } = createDatabase(basePath, { readOnly: true });
  let backgroundRefs: number;
  let affected: unknown[];
  try {
    const raw = base.prepare(`SELECT file_path AS file, reference_kind AS kind, reference_name AS name
      FROM raw_unresolved_refs WHERE file_path GLOB ? AND language = 'python'
      ORDER BY file, kind, name`);
    const stable = raw.all(clientFiles);
    expect(stable).toEqual(clients.flatMap(({ file, missing }) => [
      { file, kind: 'calls', name: missing },
      { file, kind: 'calls', name: 'steady_provider.steady_action' },
      { file, kind: 'imports', name: 'steady_provider' },
    ]));
    backgroundRefs = stable.length;
    affected = raw.all('affected.py').filter(({ kind }) => kind === 'calls');
    expect(affected).toEqual([{ file: 'affected.py', kind: 'calls', name: 'changing_provider.new_action' }]);
  } finally { base.close(); }

  const expectStable = (db: SqliteDatabase) => {
    expect(pythonTargets(db, clientFiles, 'imports')).toEqual(clients.map(({ file }) =>
      ({ file, target: 'steady_provider.py', name: 'steady_provider.py' })));
    expect(pythonTargets(db, clientFiles)).toEqual(clients.map(({ file }) =>
      ({ file, target: 'steady_provider.py', name: 'steady_action' })));
    expect(failedPythonCalls(db, clientFiles)).toEqual(clients.map(({ file, missing }) =>
      ({ file, name: missing, status: 'failed' })));
  };
  const before = inspectOverlay(checkout, generation, 0, (db) => {
    expectStable(db);
    expect(pythonTargets(db, 'affected.py')).toEqual([]);
    expect(failedPythonCalls(db, 'affected.py')).toEqual([
      { file: 'affected.py', name: 'changing_provider.new_action', status: 'failed' },
    ]);
    return graphRows(db);
  });

  write(checkout.root, 'changing_provider.py', `${provider}\ndef new_action():\n    return local_value()\n`);
  const results: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    results.push(result);
    return result;
  });
  // Reuse statistics omit missed witnesses. Observe the real lookup entry point.
  const lookups = vi.spyOn(ReferenceWitnesses.prototype, 'reuse');
  const groupChecks = vi.spyOn(ReferenceResolver.prototype, 'verifyReferenceGroupProbe');
  let witnessLookups: number;
  let backgroundWitnessLookups: number;
  let backgroundSourceChecks: number;
  try {
    expect(await syncShared(checkout)).toBe(generation);
    witnessLookups = lookups.mock.calls.length;
    backgroundWitnessLookups = lookups.mock.calls.filter(([ref]) => ref.filePath.startsWith('stable_client_')).length;
    backgroundSourceChecks = groupChecks.mock.calls.filter(([probe]) => {
      const [method, [file]] = JSON.parse(probe) as [string, string[]];
      return (method === 'readFile' || method === 'getFileLines') && file?.startsWith('stable_client_');
    }).length;
  } finally {
    lookups.mockRestore();
    groupChecks.mockRestore();
    observer.mockRestore();
  }

  const after = inspectOverlay(checkout, generation, 1, db => {
    expectStable(db);
    expect(pythonTargets(db, 'affected.py')).toEqual([
      { file: 'affected.py', target: 'changing_provider.py', name: 'new_action' },
    ]);
    expect(failedPythonCalls(db, 'affected.py')).toEqual([]);
    expect(pythonTargets(db, 'changing_provider.py')).toEqual([
      { file: 'changing_provider.py', target: 'changing_provider.py', name: 'local_value' },
    ]);
    const edited = db.prepare(`SELECT file_path AS file, reference_kind AS kind, reference_name AS name
      FROM main.raw_unresolved_refs WHERE file_path = 'changing_provider.py' AND language = 'python'`).all();
    expect(edited).toEqual([{ file: 'changing_provider.py', kind: 'calls', name: 'local_value' }]);
    return { edited, rows: graphRows(db) };
  });
  await expectFreshRows(checkout, after.rows);

  write(checkout.root, 'changing_provider.py', provider);
  expect(await syncShared(checkout)).toBe(generation);
  expect(inspectOverlay(checkout, generation, 0, graphRows)).toEqual(before);

  expect(results).toHaveLength(1);
  const { replayWork, referenceReuse } = results[0]!;
  expect(replayWork.measured).toBe(true);
  // One unchanged caller gains its target, and the edited provider adds its own call.
  const affectedKeys = [...affected, ...after.edited];
  expect(replayWork.rawReferencesVisited).toBeGreaterThanOrEqual(affectedKeys.length);
  expect(referenceReuse.resolved).toBeGreaterThanOrEqual(affectedKeys.length);
  return {
    affectedKeys, backgroundRefs, rawVisits: replayWork.rawReferencesVisited,
    exactAttempts: referenceReuse.resolved, witnessLookups, backgroundWitnessLookups, backgroundSourceChecks,
  };
}

test.runIf(process.platform === 'linux')('shared sync work stays flat when unrelated Python imports and calls grow', async () => {
  const small = await pythonReferenceWork(4);
  const large = await pythonReferenceWork(64);
  expect(large.affectedKeys).toEqual(small.affectedKeys);
  expect(small.backgroundRefs).toBeGreaterThan(0);
  expect(large.backgroundRefs).toBeGreaterThan(small.backgroundRefs);
  expect.soft(large.rawVisits, 'raw references visited by shared sync').toBe(small.rawVisits);
  expect.soft(large.exactAttempts, 'exact resolution attempts by shared sync').toBe(small.exactAttempts);
  expect.soft(large.witnessLookups, 'witness lookups by shared sync').toBe(small.witnessLookups);
  expect.soft(small.backgroundWitnessLookups, 'witness lookups for unrelated Python calls in the small checkout').toBe(0);
  expect.soft(large.backgroundWitnessLookups, 'witness lookups for unrelated Python calls in the large checkout').toBe(0);
  expect.soft(small.backgroundSourceChecks, 'group text probes for verified unchanged Python sources').toBe(0);
  expect.soft(large.backgroundSourceChecks, 'group text probes after the unrelated Python population grows').toBe(0);
}, 60_000);

test.runIf(process.platform === 'linux')('shared sync distinguishes an unrelated Python module from a shadowing package', async () => {
  const { checkout, generation } = await fixture(0, 'independent files', {
    'client.py': 'import provider\n\ndef call_provider():\n    return provider.action()\n',
    'provider.py': 'def action():\n    return 1\n',
  });
  const inspectProvider = (differences: number, target: string) => inspectOverlay(checkout, generation, differences, db => {
    expect(pythonTargets(db, 'client.py', 'imports').map(row => row.target)).toEqual([target]);
    return graphRows(db);
  });
  inspectProvider(0, 'provider.py');

  const lookups = vi.spyOn(ReferenceWitnesses.prototype, 'reuse');
  let unrelatedLookups: string[];
  try {
    write(checkout.root, 'unrelated_module.py', 'def standalone():\n    return 2\n');
    expect(await syncShared(checkout)).toBe(generation);
    unrelatedLookups = lookups.mock.calls.flatMap(([ref]) => ref.filePath === 'client.py' ? [ref.referenceName] : []);
  } finally { lookups.mockRestore(); }
  await expectFreshRows(checkout, inspectProvider(1, 'provider.py'));

  fs.mkdirSync(path.join(checkout.root, 'provider'));
  write(checkout.root, 'provider/__init__.py', 'def other():\n    return 3\n');
  expect(await syncShared(checkout)).toBe(generation);
  await expectFreshRows(checkout, inspectProvider(2, 'provider/__init__.py'));

  fs.unlinkSync(path.join(checkout.root, 'provider', '__init__.py'));
  expect(await syncShared(checkout)).toBe(generation);
  await expectFreshRows(checkout, inspectProvider(1, 'provider.py'));
  expect(unrelatedLookups).toEqual([]);
}, 60_000);

test.runIf(process.platform === 'linux')('shared sync discovers and parses one new edit over 100 indexed differences', async () => {
  const { checkout: clean, generation, directory } = await fixture(100, 'independent files');
  const root = path.join(directory, 'with-prior-edits');
  git(clean.root, ['worktree', 'add', '-q', '--detach', root, 'HEAD']);
  const withPrior = requireSharedCheckout(root);
  expect(await initShared(withPrior)).toBe(generation);
  const priorPaths = Array.from({ length: 100 }, (_, index) => `background${index}.js`);
  priorPaths.forEach((file, index) => write(root, file, backgroundSource(index, 'priorCaller')));
  expect(await syncShared(withPrior)).toBe(generation);

  const arms = [{ checkout: clean, differences: 0 }, { checkout: withPrior, differences: 100 }];
  for (const { checkout, differences } of arms) {
    inspectOverlay(checkout, generation, differences, (db) => {
      expect(callerTargets(db)).toEqual([{ path: 'first.ts' }]);
      const paths = db.prepare("SELECT file_path FROM nodes WHERE name GLOB 'priorCaller[0-9]*' ORDER BY file_path")
        .all().map(({ file_path }) => file_path);
      expect(paths).toEqual(differences === 100 ? [...priorPaths].sort() : []);
    });
  }

  const parsed: string[][] = [];
  const discovered: Array<{ paths: readonly string[]; compared: number; branches?: number;
    visited?: number; priorRows?: number; verifiedInputs: number }> = [];
  const replayOverlay = replay.replayOverlay;
  for (const { checkout, differences } of arms) {
    write(checkout.root, 'barrel.ts', edit);
    const trace = path.join(directory, `parse-${differences}.txt`);
    vi.stubEnv('CODEGRAPH_TRACE_PARSE', trace);
    const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(options => {
      expect(options.discovery).toBeDefined();
      const discovery = options.discovery!;
      discovered.push({ paths: discovery.paths, compared: discovery.comparisons,
        branches: discovery.branchesCompared, visited: discovery.nodesVisited, priorRows: discovery.priorRowsRead,
        verifiedInputs: options.verificationInputs.length });
      return replayOverlay(options);
    });
    try { expect(await syncShared(checkout)).toBe(generation); }
    finally {
      observe.mockRestore();
      vi.stubEnv('CODEGRAPH_TRACE_PARSE', undefined);
    }
    parsed.push(fs.readFileSync(trace, 'utf8').trim().split('\n').sort());
    await expectFreshGraph(checkout, generation, differences);
  }
  expect(parsed[0]).toEqual(['barrel.ts']);
  expect(parsed[1]).toEqual(['barrel.ts']);
  expect(discovered.map(sample => sample.paths)).toEqual([['barrel.ts'], ['barrel.ts']]);
  expect(discovered[0]!.verifiedInputs).toBeGreaterThanOrEqual(100);
  expect(discovered[1]!.verifiedInputs).toBe(discovered[0]!.verifiedInputs);
  expect(discovered[1]!.compared, 'path comparisons beyond the source verification scan').toBe(discovered[0]!.compared);
  expect(discovered[0]!.branches).toBeGreaterThan(1);
  expect(discovered[1]!.branches, 'branch digest comparisons').toBe(discovered[0]!.branches);
  expect(discovered[0]!.visited).toBeGreaterThan(1);
  expect(discovered[1]!.visited, 'nonmatching branches visited').toBe(discovered[0]!.visited);
  expect(discovered[1]!.priorRows).toBeGreaterThan(0);
  expect(discovered[1]!.priorRows).toBeLessThanOrEqual(discovered[1]!.visited!);
}, 60_000);

test.runIf(process.platform === 'linux').each(['missing', 'competing'] as const)(
  'shared sync reevaluates a grouped JavaScript call when it gets a %s candidate', async kind => {
    const hasTarget = kind === 'competing';
    const { checkout, generation, directory } = await fixture(4, 'independent files', {
      'call.js': 'export function wake() { return lateTarget(); }\n',
      ...(hasTarget ? { 'old.js': 'export function lateTarget() { return 1; }\n' } : {}),
    });
    const call = `SELECT t.file_path AS path FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE s.name = 'wake' AND s.file_path = 'call.js' AND e.kind = 'calls'`;
    const pending = `SELECT status FROM unresolved_refs WHERE file_path = 'call.js' AND reference_name = 'lateTarget'`;
    inspectOverlay(checkout, generation, 0, db => {
      expect(db.prepare(call).all()).toEqual(hasTarget ? [{ path: 'old.js' }] : []);
      expect(db.prepare(pending).all()).toEqual(hasTarget ? [] : [{ status: 'failed' }]);
    });

    write(checkout.root, 'added.js', 'export function lateTarget() { return 42; }\n');
    const observed: number[] = [];
    const original = replay.replayOverlay;
    const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await original({ ...options, measureReplayWork: true });
      observed.push(result.replayWork.groupRejections.contactChanged);
      return result;
    });
    try { expect(await syncShared(checkout)).toBe(generation); } finally { observer.mockRestore(); }
    const actual = inspectOverlay(checkout, generation, 1, db => {
      if (hasTarget) {
        expect(db.prepare("SELECT file_path FROM nodes WHERE name = 'lateTarget' ORDER BY file_path").all())
          .toEqual([{ file_path: 'added.js' }, { file_path: 'old.js' }]);
      } else {
        expect(db.prepare(call).all()).toEqual([{ path: 'added.js' }]);
        expect(db.prepare(pending).all()).toEqual([]);
      }
      return graphRows(db);
    });
    const baseDbPath = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
    const exact = await replay.replayOverlay({
      checkoutRoot: checkout.root, baseDbPath, workArea: directory, added: ['added.js'], changed: [], deleted: [],
      verificationInputs: snapshot(checkout.root).inputs, forceExactReplay: true,
    });
    const exactDb = createDatabase(exact.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(exactDb, baseDbPath);
      expect(actual).toEqual(graphRows(exactDb));
    } finally { exactDb.close(); }
    await expectFreshRows(checkout, actual);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toBeGreaterThan(0);
  }, 60_000,
);

test.runIf(process.platform === 'linux')('shared sync replaces a retained file after a same-stat edit and preserves raw order', async () => {
  const { checkout, generation, directory } = await fixture(4, 'independent files', {
    'a.js': 'export function pick() { return probeA(); }\n',
    'b.js': 'export function pick() { return probeB(); }\n',
    'choose.js': 'export function choose() { return pick(); }\n',
  });
  const before = 'export function pick() { return probeA(); }\n// prior edit\n';
  write(checkout.root, 'a.js', before);
  write(checkout.root, 'b.js', 'export function pick() { return probeB(); }\n// prior edit\n');
  const file = path.join(checkout.root, 'a.js');
  const stamp = new Date(1_700_000_000_000);
  fs.utimesSync(file, stamp, stamp);
  expect(await syncShared(checkout)).toBe(generation);
  inspectOverlay(checkout, generation, 2, db => {
    expect(db.prepare("SELECT file_path FROM nodes WHERE name = 'pick' ORDER BY file_path").all())
      .toEqual([{ file_path: 'a.js' }, { file_path: 'b.js' }]);
  });

  git(checkout.root, ['update-index', '--assume-unchanged', 'a.js']);
  const original = fs.statSync(file);
  write(checkout.root, 'a.js', before.replace('pick()', 'skip()'));
  fs.utimesSync(file, stamp, stamp);
  expect(fs.statSync(file)).toMatchObject({ size: original.size, mtimeMs: original.mtimeMs });
  expect(git(checkout.root, ['diff', '--name-only', 'HEAD', '--', 'a.js'])).toBe('');

  const trace = path.join(directory, 'same-stat.parse');
  vi.stubEnv('CODEGRAPH_TRACE_PARSE', trace);
  try { expect(await syncShared(checkout)).toBe(generation); } finally { vi.stubEnv('CODEGRAPH_TRACE_PARSE', undefined); }
  const call = `SELECT t.file_path AS path FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.name = 'choose' AND e.kind = 'calls'`;
  const rawOrder = `SELECT file_path, reference_name FROM main.raw_unresolved_refs
    WHERE file_path IN ('a.js', 'b.js') ORDER BY id`;
  const actual = inspectOverlay(checkout, generation, 2, db => {
    expect(db.prepare(call).all()).toEqual([{ path: 'b.js' }]);
    expect(db.prepare(rawOrder).all()).toEqual([
      { file_path: 'a.js', reference_name: 'probeA' },
      { file_path: 'b.js', reference_name: 'probeB' },
    ]);
    return graphRows(db);
  });
  await expectFreshRows(checkout, actual);
  expect(fs.readFileSync(trace, 'utf8').trim().split('\n')).toEqual(['a.js']);
}, 60_000);

test.runIf(process.platform === 'linux')('shared sync reparses a retained file if its proof lookup fails', async () => {
  const { checkout, generation, directory } = await fixture(4, 'independent files', {
    'a.js': 'export function a() { return 1; }\n',
    'b.js': 'export function b() { return 2; }\n',
  });
  write(checkout.root, 'a.js', 'export function a() { return probeA(); }\n');
  write(checkout.root, 'b.js', 'export function b() { return probeB(); }\n');
  expect(await syncShared(checkout)).toBe(generation);

  const { db: prior } = createDatabase(overlayPath(checkout));
  try {
    expect(prior.prepare('SELECT path FROM raw_extraction_reuse_v1 ORDER BY path').all())
      .toEqual([{ path: 'a.js' }, { path: 'b.js' }]);
    prior.exec(`ALTER TABLE raw_files RENAME TO retained_files;
      CREATE VIEW raw_files AS
      SELECT path, content_hash, language, size, modified_at, indexed_at, errors, generated,
        CASE WHEN path = 'a.js' THEN abs(-9223372036854775808) ELSE node_count END AS node_count
      FROM retained_files`);
    const readNodeCount = prior.prepare('SELECT node_count FROM raw_files WHERE path = ?');
    expect(() => readNodeCount.get('a.js')).toThrow('integer overflow');
    expect(readNodeCount.get('b.js')?.node_count).toBeGreaterThan(0);
  } finally { prior.close(); }
  expect(inspectOverlay(checkout, generation, 2, callerTargets)).toEqual([{ path: 'first.ts' }]);

  write(checkout.root, 'barrel.ts', edit);
  const trace = path.join(directory, 'unreadable-proof.parse');
  vi.stubEnv('CODEGRAPH_TRACE_PARSE', trace);
  try { expect(await syncShared(checkout)).toBe(generation); } finally { vi.stubEnv('CODEGRAPH_TRACE_PARSE', undefined); }
  expect(fs.readFileSync(trace, 'utf8').trim().split('\n').sort()).toEqual(['a.js', 'barrel.ts']);
  const actual = inspectOverlay(checkout, generation, 3, db => {
    expect(callerTargets(db)).toEqual([{ path: 'second.ts' }]);
    expect(db.prepare(`SELECT file_path, reference_name FROM main.raw_unresolved_refs
      WHERE file_path IN ('a.js', 'b.js') ORDER BY id`).all()).toEqual([
      { file_path: 'a.js', reference_name: 'probeA' },
      { file_path: 'b.js', reference_name: 'probeB' },
    ]);
    return graphRows(db);
  });
  await expectFreshRows(checkout, actual);
}, 60_000);
