import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph from '../src';
import { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared, uninitShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-dependency-schedule';
import { createReplayWork } from '../src/shared/replay-facts';
import { IncompatibleOrDamaged } from '../src/shared/replay-refusals';
import { patchWork } from '../src/shared/replay-patch-storage';
import { authorizedSourceScan } from '../src/shared/snapshot';
import { META, openSharedIndex, overlayPath } from '../src/shared/store';

const repository = 'github.com/example/wal-transport';
const provider = 'provider.go';
const receiptKey = 'shared_overlay_input_root_v1';
const fixtures: string[] = [];
const replayOverlay = replay.replayOverlay;

function providerNames(graph: CodeGraph): string[] {
  return graph.getNodesInFile(provider).filter(node => node.kind === 'function').map(node => node.name);
}

function openGraph(checkout: SharedCheckout) {
  const { graph, status } = CodeGraph.openShared(checkout);
  if (!graph) throw new Error(`Could not open the fixture: ${status.state} ${status.refusal ?? ''}`);
  return { graph, status };
}

function receipt(db: SqliteDatabase): string {
  const { value } = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(receiptKey);
  const [prefix, digest] = JSON.parse(value) as [string, string];
  expect(prefix).toBe('');
  expect(db.prepare('SELECT payload FROM main.overlay_input_receipt WHERE digest = ?').get(digest)).toBeDefined();
  return value;
}

function readPublication(checkout: SharedCheckout) {
  const { connection, status } = openSharedIndex(checkout, 'verify');
  if (!connection) throw new Error(`Could not verify the fixture: ${status.state}`);
  try {
    const db = connection.getDb();
    const match = db.prepare('SELECT rowid FROM main.nodes_fts WHERE nodes_fts MATCH ?');
    return {
      journal: db.pragma('journal_mode', { simple: true }),
      pageSize: db.pragma('main.page_size', { simple: true }),
      differences: status.differences,
      searchable: ['oldProvider', 'newProvider', 'provisionalProvider', 'exactProvider']
        .filter(name => match.get(`name:${name}`) !== undefined),
      receipt: receipt(db),
      sentinel: db.prepare("SELECT value FROM main.project_metadata WHERE key = 'transport_probe'").get()?.value,
      names: db.prepare("SELECT name FROM main.nodes WHERE file_path = ? AND kind = 'function'").all(provider)
        .map(row => row.name),
    };
  } finally { connection.close(); }
}

async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-wal-transport-'));
  fixtures.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  const repoConfig = path.join(config, 'codegraph');
  fs.mkdirSync(root);
  fs.mkdirSync(repoConfig, { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  // This fixture checks graph and SQLite FTS data without needing the bundled scorer.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  fs.writeFileSync(path.join(repoConfig, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo: repository, defaultBranch: 'main', sourceClone: root }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['remote', 'add', 'origin', `https://${repository}.git`]);
  fs.writeFileSync(path.join(root, 'base.go'), 'package fixture\nfunc baseSymbol() {}\n');
  git(root, ['add', 'base.go']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Missing shared configuration');
  const { generation } = await buildBase(repository);
  await initShared(checkout);

  const putSource = (name: string) => fs.writeFileSync(path.join(root, provider), `package fixture\nfunc ${name}() {}\n`);
  const stage = vi.spyOn(replay, 'replayOverlay').mockImplementationOnce(async options => {
    const result = await replayOverlay({ ...options, forceExactReplay: true, publicationPageSize: 8192 });
    const { db } = createDatabase(result.stageDbPath);
    try {
      // The transport opts in on a dependency schedule. Let the resolver build
      // everything else, and supply this marker even on a small fixture.
      db.exec(`CREATE TABLE IF NOT EXISTS ${DEPENDENCY_COVERAGE} (version INTEGER PRIMARY KEY);
        INSERT OR IGNORE INTO ${DEPENDENCY_COVERAGE}(version) VALUES (1)`);
    } finally { db.close(); }
    return result;
  });
  putSource('oldProvider');
  expect(await syncShared(checkout)).toBe(generation);
  const overlay = overlayPath(checkout);
  const before = readPublication(checkout);
  expect(before).toMatchObject({
    journal: 'wal', pageSize: 8192, differences: 1, names: ['oldProvider'], searchable: ['oldProvider'],
  });

  function patch(apply: (db: SqliteDatabase) => void, validate: (db: SqliteDatabase) => void = () => {}) {
    stage.mockImplementationOnce(async options => {
      const scan = authorizedSourceScan(options.checkoutRoot, options.verificationInputs);
      if (!scan || !options.discovery) throw new Error('Missing authorized discovery for the patch fixture');
      return {
        changedPaths: [...options.discovery.paths],
        sourcePaths: scan.paths,
        stageDbPath: path.join(options.workArea, 'unused.db'),
        witnesses: [],
        referenceReuse: { reused: 0, invalidated: 0, resolved: 0, lineInputsDigested: 0 },
        referenceWrites: { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 },
        replayWork: createReplayWork(false, false),
        publication: { kind: 'patched', apply, validate, discardSnapshots() {}, work: patchWork(0) },
      };
    });
  }
  return { checkout, generation, overlay, before, patch, putSource, stage };
}

function updateProvider(db: SqliteDatabase, name: string): void {
  expect(db.prepare("UPDATE main.nodes SET name = ?, qualified_name = ? WHERE file_path = ? AND kind = 'function'")
    .run(name, name, provider).changes).toBe(1);
  db.prepare("INSERT INTO main.project_metadata VALUES ('transport_probe', ?, 0)").run(name);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of fixtures.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

test.runIf(process.platform === 'linux')('publishes a patch without a stage database and pins readers before their first query', async () => {
  const { checkout, generation, overlay, before, patch, putSource } = await fixture();
  const inode = fs.statSync(overlay).ino;
  const { graph: held } = openGraph(checkout);
  const openShared = DatabaseConnection.openShared;
  const removeSnapshot = vi.spyOn(DatabaseConnection, 'openShared').mockImplementationOnce((...args) => {
    const connection = openShared(...args);
    // Keep the temporary views and release the snapshot before the writer runs.
    connection.getDb().exec('COMMIT');
    return connection;
  });
  const { graph: unpinned } = openGraph(checkout);
  removeSnapshot.mockRestore();
  try {
    putSource('newProvider');
    patch(db => {
      updateProvider(db, 'newProvider');
      expect(readPublication(checkout)).toEqual(before);
    });
    expect(await syncShared(checkout)).toBe(generation);
    expect(fs.statSync(overlay).ino).toBe(inode);
    expect(providerNames(unpinned)).toEqual(['newProvider']);
    expect(providerNames(held)).toEqual(['oldProvider']);
    const committed = readPublication(checkout);
    expect(committed).toMatchObject({ journal: 'wal', differences: 1, names: ['newProvider'],
      searchable: ['newProvider'], sentinel: 'newProvider' });
    expect(committed.receipt).not.toBe(before.receipt);
    const { graph: fresh, status } = openGraph(checkout);
    try {
      expect(providerNames(fresh)).toEqual(['newProvider']);
      expect(status).toMatchObject({ generation, differences: 1 });
    } finally { fresh.close(); }
    expect(() => uninitShared(checkout)).toThrow('Could not lock');
  } finally { unpinned.close(); held.close(); }
  uninitShared(checkout);
  expect(fs.existsSync(overlay)).toBe(false);
  expect(fs.existsSync(`${overlay}-wal`)).toBe(false);
  expect(fs.existsSync(`${overlay}-shm`)).toBe(false);
  expect(await initShared(checkout)).toBe(generation);
  const { graph: reopened } = openGraph(checkout);
  try { expect(providerNames(reopened)).toEqual(['newProvider']); } finally { reopened.close(); }
});

test.runIf(process.platform === 'linux')('rolls back the rows and receipt before the rebuild from the base on the same WAL database', async () => {
  const { checkout, generation, overlay, before, patch, putSource, stage } = await fixture();
  const inode = fs.statSync(overlay).ino;
  const exits = path.join(path.dirname(checkout.root), 'census');
  const record = path.join(path.dirname(checkout.root), 'record.json');
  const { graph: held } = openGraph(checkout);
  try {
    putSource('exactProvider');
    fs.writeFileSync(path.join(checkout.root, 'additional.go'), 'package fixture\nfunc additional() {}\n');
    patch(db => updateProvider(db, 'provisionalProvider'), db => {
      expect(receipt(db)).not.toBe(before.receipt);
      expect(db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(META.differences)?.value).toBe('2');
      expect(db.prepare("SELECT value FROM main.project_metadata WHERE key = 'transport_probe'").get()?.value)
        .toBe('provisionalProvider');
      // No real check at this step raises a typed refusal: the dependency patch's own validate throws
      // a plain Error (a defect). A damaged dependency receipt is the IncompatibleOrDamaged the sink rebuilds from.
      throw new IncompatibleOrDamaged('damaged-dependency-receipt');
    });
    // Repair plan D2: a damaged receipt that refuses the publication over a prior overlay means the
    // predecessor is damaged, so the sync rebuilds from the base on the keyed route (no forced exact
    // replay, no prior overlay) and the rebuild reports the refusal.
    let restart: { forced: boolean; previousOverlay: boolean; rebuildReason?: string; pageSize?: number } | undefined;
    stage.mockImplementationOnce(async options => {
      restart = { forced: options.forceExactReplay === true, previousOverlay: options.previousOverlayPath !== undefined,
        rebuildReason: options.rebuildReason, pageSize: options.publicationPageSize };
      expect(readPublication(checkout)).toEqual(before);
      return replayOverlay(options);
    });
    vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
    expect(await syncShared(checkout)).toBe(generation);
    vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
    expect(restart, 'the restart after the damaged receipt').toEqual({
      forced: false, previousOverlay: false, rebuildReason: 'damaged-dependency-receipt', pageSize: 8192,
    });
    const sink = fs.readFileSync(path.join(__dirname, '..', 'src/shared/init.ts'), 'utf8').split('\n')
      .flatMap((line, i) => line.includes('const refused = leaveKeyedRoute(error);') ? [`src/shared/init.ts:${i + 1}`] : []);
    expect(sink).toHaveLength(1);
    const lines = fs.readFileSync(path.join(exits, `exits-${process.pid}.jsonl`), 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line));
    expect(lines).toEqual([expect.objectContaining({
      version: 1, class: 'IncompatibleOrDamaged', reason: 'damaged-dependency-receipt', condition: 'verified-corruption',
      site: expect.stringMatching(/__tests__\/shared-wal-transport\.test\.ts:\d+$/), sink: sink[0],
      testFile: '__tests__/shared-wal-transport.test.ts', testName: expect.getState().currentTestName,
      pid: process.pid, inSharedSync: true,
    })]);
    expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({
      route: 'rebuild:damaged-dependency-receipt', reason: 'damaged-dependency-receipt',
    });
    expect(fs.statSync(overlay).ino).toBe(inode);
    expect(providerNames(held)).toEqual(['oldProvider']);
    expect(readPublication(checkout)).toMatchObject({ journal: 'wal', pageSize: 8192, differences: 2,
      names: ['exactProvider'], searchable: ['exactProvider'], sentinel: undefined });
    const { graph: fresh } = openGraph(checkout);
    try {
      expect(providerNames(fresh)).toEqual(['exactProvider']);
      expect(fresh.getNodesInFile('additional.go').some(node => node.name === 'additional')).toBe(true);
    } finally { fresh.close(); }
  } finally { held.close(); }
});

