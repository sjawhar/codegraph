import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_STAGE_EDGES } from '../src/shared/replay-dependency-stage';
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

async function fixture(background: number, { middle = false, legacy = false, additionDamage = '', oversize = false } = {}) {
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
  if (middle) {
    write(root, 'middle.ts', "import { Parent } from './barrel';\nexport class Middle extends Parent {}\n");
  }
  write(root, 'derived.ts', [
    middle ? "import { Middle as Parent } from './middle';" : "import { Parent } from './barrel';",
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
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  if (legacy) {
    // Keep the phase-posting controls on their own route now that a complete
    // common dependency schedule takes precedence.
    const mode = fs.statSync(base).mode & 0o777;
    fs.chmodSync(base, mode | 0o200);
    try {
      const db = createDatabase(base).db;
      try {
        expect(db.prepare('DELETE FROM resolution_dependency_schedule').run().changes).toBe(1);
        db.pragma('journal_mode = DELETE');
      } finally { db.close(); }
    } finally { fs.chmodSync(base, mode); }
  }
  expect(await initShared(checkout)).toBe(generation);
  if (additionDamage) {
    const mode = fs.statSync(base).mode & 0o777;
    fs.chmodSync(base, mode | 0o200);
    try {
      const db = createDatabase(base).db;
      try {
        db.exec(additionDamage);
        db.pragma('journal_mode = DELETE');
      } finally { db.close(); }
    } finally { fs.chmodSync(base, mode); }
  }
  // The old builder's own work: a first edit that stores a Go file over the
  // source limit leaves the keyed route ('unproved-go-unread-file-change'),
  // so the old builder publishes it from engine-written state.
  if (oversize) write(root, 'oversize.go', `package transitive\n// ${'x'.repeat(MAX_SOURCE_FILE_SIZE_BYTES + 16)}\n`);
  write(root, 'established.ts', 'export function established() {}\n');
  const record = path.join(directory, 'first-sync.json');
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  expect(await syncShared(checkout)).toBe(generation);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
  const firstSync: unknown = JSON.parse(fs.readFileSync(record, 'utf8'));
  return { checkout, generation, base, firstSync };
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
    WHERE (s.name IN ('Derived', 'Middle') AND e.kind = 'extends') OR (s.name IN ('run', 'runViaSuper') AND e.kind = 'calls')
    ORDER BY s.file_path, e.line, e.col, t.id`).all();
}

function expectedEdges(side: 'Left' | 'Right', middle = false) {
  return [
    { fromName: 'Derived', kind: 'extends', target: middle ? 'Middle' : side, resolvedBy: 'import' },
    { fromName: 'runViaSuper', kind: 'calls', target: `${side}::inheritedSignal`, resolvedBy: 'instance-method' },
    ...(middle ? [{ fromName: 'Middle', kind: 'extends', target: side, resolvedBy: 'import' }] : []),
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

test.runIf(process.platform === 'linux').each([
  ['a renamed outcome column', 'ALTER TABLE resolution_reference_producers RENAME COLUMN outcome TO unavailable'],
  ['an oversized producer version', `DROP TABLE resolution_producer_version;
    CREATE TABLE resolution_producer_version (version INTEGER PRIMARY KEY);
    INSERT INTO resolution_producer_version VALUES (9007199254740992)`],
] as const)('settles the first reference-free addition with %s', async (_description, additionDamage) => {
  const { checkout } = await fixture(4, { additionDamage });
  const published = openPublished(checkout);
  try {
    expect(published.getDb().prepare("SELECT 1 FROM files WHERE path = 'established.ts'").get()).toBeDefined();
    await expectFresh(checkout, published.getDb());
  } finally { published.close(); }
});

function baseProducers(db: SqliteDatabase) {
  return db.prepare(`SELECT r.file_path AS path, r.reference_name AS name, r.reference_kind AS kind,
    p.raw_id AS rawId, p.phase, p.batch, p.outcome FROM base.raw_unresolved_refs r
    CROSS JOIN base.resolution_reference_producers p ON p.raw_id = r.id ORDER BY p.batch, p.raw_id`).all();
}

async function measureSync(checkout: SharedCheckout, generation: string, db: SqliteDatabase, stages = 1, middle = false) {
  const derivedId = db.prepare("SELECT id FROM nodes WHERE file_path = 'derived.ts' AND name = 'Derived'").get().id;
  const prerequisiteOwner = middle
    ? db.prepare("SELECT id FROM nodes WHERE file_path = 'middle.ts' AND name = 'Middle'").get().id
    : derivedId;
  const rightId = db.prepare("SELECT id FROM nodes WHERE file_path = 'right.ts' AND name = 'Right'").get().id;
  const edgeReaderId = db.prepare("SELECT id FROM nodes WHERE file_path = 'derived.ts' AND name = 'runViaSuper'").get().id;
  const results: replay.OverlayReplay[] = [];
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
    if (isReader && id === prerequisiteOwner && kinds?.includes('extends')) {
      events.push({ event: 'reader read parents', targets: edges.filter(edge => edge.kind === 'extends').map(edge => edge.target) });
    }
    return edges;
  });
  const insertEdges = QueryBuilder.prototype.insertEdges;
  const admissions = vi.spyOn(QueryBuilder.prototype, 'insertEdges').mockImplementation(function (this: QueryBuilder, edges, observe) {
    const result = insertEdges.call(this, edges, observe);
    if (edges.some(edge => edge.source === prerequisiteOwner && edge.kind === 'extends' && edge.target === rightId)) {
      events.push({ event: 'right prerequisite admitted' });
    }
    return result;
  });
  const adapter = Object.getPrototypeOf(db) as SqliteDatabase;
  const scripts = vi.spyOn(adapter, 'exec');
  const prepare = adapter.prepare;
  const postingPlans: string[][] = [];
  const statements = vi.spyOn(adapter, 'prepare').mockImplementation(function (this: SqliteDatabase, sql) {
    const statement = prepare.call(this, sql);
    if (sql.includes('FROM base.reference_phase_contact')) {
      postingPlans.push(prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all('extends', derivedId).map(row => row.detail));
    }
    if (sql.startsWith(`INSERT INTO main.${DEPENDENCY_STAGE_EDGES} (`)) {
      // Bundle replay publishes its edge winners directly to the stage.
      const writeEdge = statement.run;
      statement.run = (...params) => {
        const result = writeEdge.apply(statement, params);
        const [source, target, kind] = params;
        if (result.changes === 1 && source === prerequisiteOwner && target === rightId && kind === 'extends') {
          events.push({ event: 'right prerequisite admitted' });
        }
        return result;
      };
    }
    return statement;
  });
  const full = vi.spyOn(ReferenceResolver.prototype, 'resolveFullIndex');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(results).toHaveLength(1);
    expect(full).toHaveBeenCalledTimes(stages);
    expect(events.slice(0, stages)).toEqual(
      Array.from({ length: stages }, () => ({ event: 'right prerequisite admitted' })),
    );
    expect(events.slice(stages), JSON.stringify({ exact, edgeReads })).toEqual(
      expect.arrayContaining([{ event: 'reader read parents', targets: [rightId] }]),
    );
    expect(events.slice(stages).every(event => event.targets?.length === 1 && event.targets[0] === rightId)).toBe(true);
    return {
      result: results[0]!, exact, edgeReads,
      postingPlans,
      scheduledAllFiles: [...scripts.mock.calls, ...statements.mock.calls]
        .some(([sql]) => /INSERT INTO temp\.replay_(?:reference_files|ref_order)/.test(sql)),
    };
  } finally {
    executor.mockRestore();
    attempts.mockRestore();
    reads.mockRestore();
    admissions.mockRestore();
    scripts.mockRestore();
    statements.mockRestore();
    full.mockRestore();
  }
}

function transitiveWork({ replayWork }: replay.OverlayReplay) {
  return replayWork.transitiveExecution;
}

test.runIf(process.platform === 'linux')('schedules the unchanged reader from the retargeted prerequisite edge', async () => {
  const samples = [];
  for (const background of [4, 128]) {
    const { checkout, generation } = await fixture(background, { oversize: true });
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
      const { result, exact, scheduledAllFiles, postingPlans } = await measureSync(checkout, generation, db);
      expect(targetEdges(db)).toEqual(expectedEdges('Left'));
      const latest = openPublished(checkout);
      try {
        expect(targetEdges(latest.getDb())).toEqual(expectedEdges('Right'));
        await expectFresh(checkout, latest.getDb());
      } finally { latest.close(); }
      expect(postingPlans).toEqual([[expect.stringMatching(/SEARCH (?:base\.)?reference_phase_contact USING PRIMARY KEY \(kind=\? AND key=\?\)/)]]);
      samples.push({ result, exact, scheduledAllFiles,
        prerequisiteId: prerequisite!.rawId, edgeReaderId: dependent!.rawId, directReaderId: directReader!.rawId });
    } finally { prior.close(); }
  }
  const work = samples.map(({ result }) => {
    const phase = transitiveWork(result);
    return {
      visits: result.replayWork.rawReferencesVisited, attempts: result.referenceReuse.resolved,
      ...(phase?.result === 'used' ? {
        directPostings: phase.directPostingsVisited, producerRows: phase.producerRowsVisited,
        edgeQueries: phase.edgeQueries, edgeRows: phase.edgeRowsVisited,
      } : {}),
    };
  });
  const evidence = JSON.stringify(samples.map(({ result }) => transitiveWork(result)));
  for (const { result, exact, scheduledAllFiles, prerequisiteId, edgeReaderId, directReaderId } of samples) {
    expect(transitiveWork(result), evidence).toMatchObject({ result: 'used',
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
  expect(work[0]!.attempts).toBe(work[0]!.visits);
  expect(work[0]!.producerRows).toBe(work[0]!.visits);
  expect(work[0]!.directPostings).toBeGreaterThan(0);
  expect(work[0]!.edgeRows).toBeGreaterThan(0);
  expect(work[0]!.edgeQueries).toBeGreaterThan(0);
  expect(work[1]).toEqual(work[0]);
}, 90_000);

test.runIf(process.platform === 'linux').each([
  { middle: false, background: 4 },
  { middle: false, background: 128 },
  { middle: true, background: 4 },
])('reads a retargeted prerequisite (middle class: $middle, unrelated producers per phase: $background)', async ({ middle, background }) => {
  const { checkout, generation } = await fixture(background, { middle });
  const prior = openPublished(checkout);
  try {
    const db = prior.getDb();
    expect(targetEdges(db)).toEqual(expectedEdges('Left', middle));
    const producers = baseProducers(db);
    for (const phase of ['prerequisite', 'dependent']) {
      expect(producers.filter(row => row.path === 'background.ts' && row.phase === phase)).toHaveLength(background);
    }
    const reader = producers.find(row => row.path === 'derived.ts' && row.kind === 'calls');
    expect(reader).toMatchObject({ phase: 'dependent', name: 'inheritedSignal' });
    const derived = db.prepare("SELECT id FROM nodes WHERE file_path = 'derived.ts' AND name = 'Derived'").get();
    expect(db.prepare(`SELECT producer FROM base.resolution_dependency_posting
      WHERE kind = 'extends' AND key = ? AND producer = ?`).get(derived.id, reader!.rawId))
      .toEqual({ producer: reader!.rawId });
    if (middle) {
      const parent = db.prepare("SELECT id FROM nodes WHERE file_path = 'middle.ts' AND name = 'Middle'").get();
      expect(db.prepare(`SELECT producer FROM base.resolution_dependency_posting
        WHERE kind = 'extends' AND key = ? AND producer = ?`).get(parent.id, reader!.rawId))
        .toEqual({ producer: reader!.rawId });
    }
    write(checkout.root, 'barrel.ts', barrel('Right'));
    const { result, exact, edgeReads } = await measureSync(checkout, generation, db, 1, middle);
    expect(targetEdges(db)).toEqual(expectedEdges('Left', middle));
    const latest = openPublished(checkout);
    try {
      expect(targetEdges(latest.getDb())).toEqual(expectedEdges('Right', middle));
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(exact.find(row => row.path === 'derived.ts' && row.kind === 'calls')?.rowId).toBe(reader!.rawId);
    expect(result.replayWork.dependencySelection?.producers).not.toContain(reader!.rawId);
    expect(exact.some(row => row.path === 'background.ts')).toBe(false);
    expect(edgeReads.some(row => row.fromEdgeReader && row.kinds?.includes('extends'))).toBe(true);
    expect(result.replayWork.dependencyExecution).toMatchObject({
      route: 'keyed', producerVisits: 7, postingReads: 9, exactAttempts: 7, donorBytes: 0,
    });
    expect(result.publication?.work.clone).toBe('in-place');
  } finally { prior.close(); }
}, 120_000);

const sealedProofs = [
  { proof: 'extends', reason: 'missing-phase-proof' },
  { proof: 'calls', reason: 'missing-prior-phase-proof' },
  { proof: 'posting index', reason: 'missing-prior-phase-proof' },
  { proof: 'edge payload', reason: 'missing-phase-proof' },
];

test.runIf(process.platform === 'linux').each(sealedProofs)('settles the fresh graph without the sealed $proof proof', async ({ proof, reason }) => {
  expect(sealedProofs).toHaveLength(4);
  const { checkout, generation, base, firstSync } = await fixture(4, { legacy: true });
  // The legacy base is rebuilt from the base (ruling 136 §5), so the prior overlay holds no phase proof.
  expect(firstSync).toMatchObject({
    route: 'rebuild:missing-base-dependency-schedule', reason: 'missing-base-dependency-schedule',
  });
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      if (proof === 'posting index') {
        db.exec(`ALTER TABLE reference_phase_contact RENAME TO indexed_phase_contact;
          CREATE TABLE reference_phase_contact AS SELECT * FROM indexed_phase_contact`);
      } else if (proof === 'edge payload') {
        const removed = db.prepare(`DELETE FROM edges WHERE id IN (
          SELECT a.edge_id FROM resolution_edge_admission a JOIN raw_unresolved_refs r ON r.id = a.raw_id
          WHERE r.file_path = 'reader.ts' AND r.reference_kind = 'imports' AND r.reference_name = './derived'
            AND a.uses_final_edge = 1)`).run();
        expect(removed.changes).toBe(1);
      } else {
        if (proof === 'calls') {
          // Keep the marker, so the base still claims a phase proof for the
          // producer it no longer holds.
          db.exec('DROP TRIGGER phase_proof_resolution_reference_producers_delete');
        }
        const removed = db.prepare(`DELETE FROM resolution_reference_producers WHERE raw_id IN (
          SELECT id FROM raw_unresolved_refs WHERE file_path = 'derived.ts' AND reference_kind = ?)`).run(proof);
        expect(removed.changes).toBe(1);
      }
      if (proof !== 'edge payload') {
        expect(db.prepare('SELECT version FROM reference_phase_proof').get())
          .toEqual(proof === 'extends' ? undefined : { version: 1 });
      }
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }

  const prior = openPublished(checkout);
  try {
    expect(targetEdges(prior.getDb())).toEqual(expectedEdges('Left'));
    write(checkout.root, 'barrel.ts', barrel('Right'));
    const snapshots = fs.mkdtempSync(path.join(path.dirname(checkout.root), 'snapshots-'));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', snapshots);
    const { result, scheduledAllFiles } = await measureSync(checkout, generation, prior.getDb())
      .finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
    expect(fs.readdirSync(snapshots).sort()).toEqual([
      '0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db',
    ]);
    expect(targetEdges(prior.getDb())).toEqual(expectedEdges('Left'));
    const latest = openPublished(checkout);
    try {
      expect(targetEdges(latest.getDb())).toEqual(expectedEdges('Right'));
      await expectFresh(checkout, latest.getDb());
    } finally { latest.close(); }
    expect(transitiveWork(result)).toEqual({ result: 'fallback', reason });
    expect(scheduledAllFiles).toBe(true);
    expect(result.replayWork.rawReferencesVisited).toBeGreaterThanOrEqual(6);
  } finally { prior.close(); }
});

test.runIf(process.platform === 'linux')('drops phase reuse when a retained method lookup row changes', async () => {
  const { checkout, generation, base } = await fixture(4, { legacy: true });
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      const updated = db.prepare(`UPDATE nodes SET qualified_name = 'Left::otherName'
        WHERE file_path = 'left.ts' AND qualified_name = 'Left::inheritedSignal'`).run();
      expect(updated.changes).toBe(1);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
  write(checkout.root, 'independent.ts', 'export function independent() {}\n');

  const replayOverlay = replay.replayOverlay;
  const work: Array<ReturnType<typeof transitiveWork>> = [];
  const run = async (forceExactReplay: boolean) => {
    const executor = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const outcome = await replayOverlay({ ...options, forceExactReplay, measureReplayWork: true });
      work.push(transitiveWork(outcome));
      return outcome;
    });
    try { expect(await syncShared(checkout)).toBe(generation); }
    finally { executor.mockRestore(); }
    const ready = openPublished(checkout);
    try { return { graph: graphRows(ready.getDb()), targets: targetEdges(ready.getDb()) }; }
    finally { ready.close(); }
  };
  const candidate = await run(false);
  const exact = await run(true);
  expect(exact.targets.find(row => row.fromName === 'runViaSuper')).toBeUndefined();
  expect(candidate).toEqual(exact);
  expect(work[0]).toEqual({ result: 'fallback', reason: 'missing-phase-proof' });
});
