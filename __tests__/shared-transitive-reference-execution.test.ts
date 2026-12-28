import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { generationDirectory, openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/transitive-reference';
const directories: string[] = [];

const barrel = (side: 'Left' | 'Right') => `export { ${side} as Parent } from './${side.toLowerCase()}';\n`;

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function fixture(background: number) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-transitive-'));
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
  write(root, 'left.ts', 'export class Left { inheritedSignal() {} }\n');
  write(root, 'right.ts', 'export class Right { inheritedSignal() {} }\n');
  write(root, 'barrel.ts', barrel('Left'));
  write(root, 'derived.ts', [
    "import { Parent } from './barrel';",
    'export class Derived extends Parent {',
    '  runViaSuper() { return super.inheritedSignal(); }',
    '}',
    '',
  ].join('\n'));
  write(root, 'reader.ts', "import { Derived } from './derived';\nexport function run(value: Derived) { value.inheritedSignal(); }\n");
  write(root, 'background.ts', [
    ...Array.from({ length: background }, (_, i) => `class Background${i} extends AbsentParent${i} {}`),
    'export function background() {',
    ...Array.from({ length: background }, (_, i) => `  absentBackground${i}();`), '}', '',
  ].join('\n'));
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  write(root, 'established.ts', 'export function established() {}\n');
  expect(await syncShared(checkout)).toBe(generation);
  return { checkout, generation, base: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db') };
}

function openPublished(checkout: SharedCheckout) {
  const { connection, status } = openSharedIndex(checkout, 'verify');
  if (!connection) throw new Error(`The published fixture did not open (${status.state})`);
  return connection;
}

function targetEdges(db: SqliteDatabase) {
  return db.prepare(`SELECT s.name AS fromName, e.kind, t.qualified_name AS target,
    json_extract(e.metadata, '$.resolvedBy') AS resolvedBy FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE (s.name = 'Derived' AND e.kind = 'extends') OR (s.name IN ('run', 'runViaSuper') AND e.kind = 'calls')
    ORDER BY s.file_path, e.line, e.col, t.id`).all();
}

function expectedEdges(side: 'Left' | 'Right') {
  return [
    { fromName: 'Derived', kind: 'extends', target: side, resolvedBy: 'import' },
    { fromName: 'runViaSuper', kind: 'calls', target: `${side}::inheritedSignal`, resolvedBy: 'instance-method' },
    { fromName: 'run', kind: 'calls', target: `${side}::inheritedSignal`, resolvedBy: 'instance-method' },
  ];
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
  try { expect(graphRows(db)).toEqual(graphRows(oracle)); }
  finally { oracle.close(); fs.unlinkSync(filename); }
}

function baseProducers(db: SqliteDatabase) {
  return db.prepare(`SELECT r.file_path AS path, r.reference_name AS name, r.reference_kind AS kind,
    p.raw_id AS rawId, p.phase, p.batch, p.outcome FROM base.raw_unresolved_refs r
    CROSS JOIN base.resolution_reference_producers p ON p.raw_id = r.id ORDER BY p.batch, p.raw_id`).all();
}

async function measureSync(checkout: SharedCheckout, generation: string, db: SqliteDatabase) {
  const derivedId = db.prepare("SELECT id FROM nodes WHERE file_path = 'derived.ts' AND name = 'Derived'").get().id;
  const rightId = db.prepare("SELECT id FROM nodes WHERE file_path = 'right.ts' AND name = 'Right'").get().id;
  const edgeReaderId = db.prepare("SELECT id FROM nodes WHERE file_path = 'derived.ts' AND name = 'runViaSuper'").get().id;
  const results: replay.OverlayReplay[] = [];
  if (process.env.CODEGRAPH_INSPECT_TRANSITIVE === '1') {
    console.error('[transitive-ledger]', JSON.stringify(db.prepare(`SELECT r.file_path, r.reference_kind, r.reference_name,
      p.raw_id, p.outcome AS reference_outcome, a.outcome AS edge_outcome, a.uses_final_edge, a.edge_id
      FROM base.raw_unresolved_refs r JOIN base.resolution_reference_producers p ON p.raw_id = r.id
      LEFT JOIN base.resolution_edge_admission a ON a.raw_id = p.raw_id
      WHERE r.file_path <> 'background.ts' ORDER BY p.batch, p.raw_id`).all()));
  }
  const run = replay.replayOverlay;
  const executor = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await run({ ...options, measureReplayWork: true });
    results.push(result);
    return result;
  });
  const events: Array<{ event: string; targets?: string[] }> = [];
  const exact: Array<{ path: string; name: string; kind: string; rowId?: number }> = [];
  const edgeReads: Array<{ kinds?: readonly string[]; fromEdgeReader: boolean }> = [];
  let isReader = false;
  const resolveOne = ReferenceResolver.prototype.resolveOne;
  const attempts = vi.spyOn(ReferenceResolver.prototype, 'resolveOne').mockImplementation(function (this: ReferenceResolver, ref, view) {
    const outer = isReader;
    isReader = ref.fromNodeId === edgeReaderId && ref.referenceKind === 'calls';
    exact.push({ path: ref.filePath, name: ref.referenceName, kind: ref.referenceKind, rowId: ref.rowId });
    try { return resolveOne.call(this, ref, view); }
    finally { isReader = outer; }
  });
  const getOutgoingEdges = QueryBuilder.prototype.getOutgoingEdges;
  const reads = vi.spyOn(QueryBuilder.prototype, 'getOutgoingEdges').mockImplementation(function (this: QueryBuilder, id, kinds, provenance, limit) {
    const edges = getOutgoingEdges.call(this, id, kinds, provenance, limit);
    if (id === derivedId) edgeReads.push({ kinds, fromEdgeReader: isReader });
    if (isReader && id === derivedId && kinds?.includes('extends')) {
      events.push({ event: 'reader read parents', targets: edges.filter(edge => edge.kind === 'extends').map(edge => edge.target) });
    }
    return edges;
  });
  const insertEdges = QueryBuilder.prototype.insertEdges;
  const admissions = vi.spyOn(QueryBuilder.prototype, 'insertEdges').mockImplementation(function (this: QueryBuilder, edges, observe) {
    const result = insertEdges.call(this, edges, observe);
    if (edges.some(edge => edge.source === derivedId && edge.kind === 'extends' && edge.target === rightId)) {
      events.push({ event: 'right prerequisite admitted' });
    }
    return result;
  });
  const adapter = Object.getPrototypeOf(db) as SqliteDatabase;
  const scripts = vi.spyOn(adapter, 'exec');
  const full = vi.spyOn(ReferenceResolver.prototype, 'resolveFullIndex');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(results).toHaveLength(1);
    expect(full).toHaveBeenCalledTimes(1);
    expect(events[0]).toEqual({ event: 'right prerequisite admitted' });
    expect(events.slice(1), JSON.stringify({ exact, edgeReads })).toEqual(
      expect.arrayContaining([{ event: 'reader read parents', targets: [rightId] }]),
    );
    expect(events.slice(1).every(event => event.targets?.length === 1 && event.targets[0] === rightId)).toBe(true);
    return {
      result: results[0]!, exact,
      scheduledAllFiles: scripts.mock.calls.some(([sql]) => /INSERT INTO temp\.replay_reference_files/.test(sql)),
    };
  } finally {
    executor.mockRestore();
    attempts.mockRestore();
    reads.mockRestore();
    admissions.mockRestore();
    scripts.mockRestore();
    full.mockRestore();
  }
}

function transitiveWork({ replayWork }: replay.OverlayReplay): unknown {
  return 'transitiveExecution' in replayWork ? replayWork.transitiveExecution : undefined;
}

test.runIf(process.platform === 'linux')('schedules the unchanged reader from the retargeted prerequisite edge', async () => {
  const samples = [];
  for (const background of [4, 128]) {
    const { checkout, generation } = await fixture(background);
    const prior = openPublished(checkout);
    try {
      const db = prior.getDb();
      expect(targetEdges(db)).toEqual(expectedEdges('Left'));
      const producers = baseProducers(db);
      for (const phase of ['prerequisite', 'dependent']) {
        expect(producers.filter(row => row.path === 'background.ts' && row.phase === phase && row.outcome === 'failed'))
          .toHaveLength(background);
      }
      const prerequisite = producers.find(row => row.path === 'derived.ts' && row.kind === 'extends');
      const dependent = producers.find(row => row.path === 'derived.ts' && row.kind === 'calls');
      const directReader = producers.find(row => row.path === 'reader.ts' && row.kind === 'calls');
      expect(prerequisite).toMatchObject({ name: 'Parent', phase: 'prerequisite', outcome: 'resolved' });
      expect(dependent).toMatchObject({ name: 'inheritedSignal', phase: 'dependent', outcome: 'resolved' });
      expect(directReader).toMatchObject({ name: 'value.inheritedSignal', phase: 'dependent', outcome: 'resolved' });
      expect(prerequisite!.batch).toBeLessThan(dependent!.batch);
      expect(fs.readFileSync(path.join(checkout.root, 'reader.ts'), 'utf8')).not.toContain('./barrel');
      write(checkout.root, 'barrel.ts', barrel('Right'));
      const { result, exact, scheduledAllFiles } = await measureSync(checkout, generation, db);
      expect(targetEdges(db)).toEqual(expectedEdges('Left'));
      const latest = openPublished(checkout);
      try {
        expect(targetEdges(latest.getDb())).toEqual(expectedEdges('Right'));
        await expectFresh(checkout, latest.getDb());
      } finally { latest.close(); }
      samples.push({ result, exact, scheduledAllFiles,
        prerequisiteId: prerequisite!.rawId, edgeReaderId: dependent!.rawId, directReaderId: directReader!.rawId });
    } finally { prior.close(); }
  }
  const work = samples.map(({ result }) => ({
    visits: result.replayWork.rawReferencesVisited, attempts: result.referenceReuse.resolved,
  }));
  for (const { result, exact, scheduledAllFiles, prerequisiteId, edgeReaderId, directReaderId } of samples) {
    expect(transitiveWork(result), JSON.stringify(work)).toMatchObject({ result: 'used',
      directProducers: expect.arrayContaining([prerequisiteId, directReaderId]), edgeProducers: [edgeReaderId],
      edgeKeysVisited: 1, edgePostingsVisited: 1 });
    expect(transitiveWork(result)).toMatchObject({ directProducers: expect.not.arrayContaining([edgeReaderId]) });
    expect(scheduledAllFiles).toBe(false);
    expect(exact.filter(row => row.path === 'background.ts')).toEqual([]);
    expect(exact.find(row => row.path === 'derived.ts' && row.kind === 'extends')?.rowId).toBe(prerequisiteId);
    expect(exact.find(row => row.path === 'derived.ts' && row.kind === 'calls')?.rowId).toBe(edgeReaderId);
    expect(exact.find(row => row.path === 'reader.ts' && row.kind === 'calls')?.rowId).toBe(directReaderId);
  }
  expect(work[0]!.visits).toBeGreaterThanOrEqual(3);
  expect(work[0]!.attempts).toBeGreaterThanOrEqual(3);
  expect(work[1]).toEqual(work[0]);
}, 90_000);

test.runIf(process.platform === 'linux')('settles the same graph through exact replay when a prerequisite producer proof is missing', async () => {
  const { checkout, generation, base } = await fixture(4);
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      const removed = db.prepare(`DELETE FROM resolution_reference_producers WHERE raw_id IN (
        SELECT id FROM raw_unresolved_refs WHERE file_path = 'derived.ts' AND reference_kind = 'extends')`).run();
      expect(removed.changes).toBe(1);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }

  const prior = openPublished(checkout);
  try {
    expect(targetEdges(prior.getDb())).toEqual(expectedEdges('Left'));
    write(checkout.root, 'barrel.ts', barrel('Right'));
    const { result, scheduledAllFiles } = await measureSync(checkout, generation, prior.getDb());
    expect(targetEdges(prior.getDb())).toEqual(expectedEdges('Left'));
    const latest = openPublished(checkout);
    try {
      expect(targetEdges(latest.getDb())).toEqual(expectedEdges('Right'));
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(transitiveWork(result)).toMatchObject({ result: 'fallback' });
    expect(scheduledAllFiles).toBe(true);
    expect(result.replayWork.rawReferencesVisited).toBeGreaterThanOrEqual(6);
  } finally { prior.close(); }
});
