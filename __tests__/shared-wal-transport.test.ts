import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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
import { patchWork, UnprovedOverlayPatch } from '../src/shared/replay-patch-storage';
import { authorizedSourceScan } from '../src/shared/snapshot';
import { generationDirectory, META, overlayPath, refusalMarkerPath } from '../src/shared/store';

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

function openSnapshot(checkout: SharedCheckout, generation: string) {
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  return DatabaseConnection.openShared(overlayPath(checkout), base);
}

function snapshotProviderNames(db: SqliteDatabase): string[] {
  return db.prepare("SELECT name FROM main.nodes WHERE file_path = ? AND kind = 'function'").all(provider)
    .map(row => row.name);
}

function readPublication(checkout: SharedCheckout, generation: string) {
  const connection = openSnapshot(checkout, generation);
  try {
    const db = connection.getDb();
    const match = db.prepare('SELECT rowid FROM main.nodes_fts WHERE nodes_fts MATCH ?');
    return {
      journal: db.pragma('journal_mode', { simple: true }),
      pageSize: db.pragma('main.page_size', { simple: true }),
      differences: connection.sharedDifferenceCount,
      searchable: ['oldProvider', 'newProvider', 'provisionalProvider', 'exactProvider']
        .filter(name => match.get(`name:${name}`) !== undefined),
      receipt: receipt(db),
      sentinel: db.prepare("SELECT value FROM main.project_metadata WHERE key = 'transport_probe'").get()?.value,
      names: snapshotProviderNames(db),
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
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(repoConfig, 'shared.json'));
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
  const before = readPublication(checkout, generation);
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
  const lock = path.join(path.dirname(overlay), 'shared-init.lock');
  expect(fs.statSync(lock).isFile()).toBe(true);
  const inode = fs.statSync(overlay).ino;
  // These SQLite snapshots observe transaction visibility while the writer owns the checkout.
  const held = openSnapshot(checkout, generation);
  const unpinned = openSnapshot(checkout, generation);
  unpinned.getDb().exec('COMMIT');
  try {
    putSource('newProvider');
    patch(db => {
      updateProvider(db, 'newProvider');
      expect(readPublication(checkout, generation)).toEqual(before);
    });
    expect(await syncShared(checkout)).toBe(generation);
    expect(fs.statSync(overlay).ino).toBe(inode);
    expect(snapshotProviderNames(unpinned.getDb())).toEqual(['newProvider']);
    expect(snapshotProviderNames(held.getDb())).toEqual(['oldProvider']);
    const committed = readPublication(checkout, generation);
    expect(committed).toMatchObject({ journal: 'wal', differences: 1, names: ['newProvider'],
      searchable: ['newProvider'], sentinel: 'newProvider' });
    expect(committed.receipt).not.toBe(before.receipt);
    const { graph: fresh, status } = openGraph(checkout);
    try {
      expect(providerNames(fresh)).toEqual(['newProvider']);
      expect(status).toMatchObject({ generation, differences: 1 });
      expect(spawnSync('flock', ['-xn', lock, 'true']).status).toBe(1);
    } finally { fresh.close(); }
  } finally { unpinned.close(); held.close(); }
  expect(spawnSync('flock', ['-xn', lock, 'true']).status).toBe(0);
  expect(fs.existsSync(refusalMarkerPath(overlay))).toBe(false);
  uninitShared(checkout);
  expect(fs.existsSync(overlay)).toBe(false);
  expect(fs.existsSync(`${overlay}-wal`)).toBe(false);
  expect(fs.existsSync(`${overlay}-shm`)).toBe(false);
  expect(await initShared(checkout)).toBe(generation);
  const { graph: reopened } = openGraph(checkout);
  try { expect(providerNames(reopened)).toEqual(['newProvider']); } finally { reopened.close(); }
});

test.runIf(process.platform === 'linux')('rolls back the rows and receipt before publishing the exact replay by rename', async () => {
  const { checkout, generation, overlay, before, patch, putSource, stage } = await fixture();
  const inode = fs.statSync(overlay).ino;
  const held = openSnapshot(checkout, generation);
  try {
    putSource('exactProvider');
    fs.writeFileSync(path.join(checkout.root, 'additional.go'), 'package fixture\nfunc additional() {}\n');
    patch(db => updateProvider(db, 'provisionalProvider'), db => {
      expect(receipt(db)).not.toBe(before.receipt);
      expect(db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(META.differences)?.value).toBe('2');
      expect(db.prepare("SELECT value FROM main.project_metadata WHERE key = 'transport_probe'").get()?.value)
        .toBe('provisionalProvider');
      throw new UnprovedOverlayPatch('injected final publication rejection');
    });
    let restarted = false;
    stage.mockImplementationOnce(async options => {
      expect(options.forceExactReplay).toBe(true);
      expect(options.publicationPageSize).toBe(8192);
      expect(readPublication(checkout, generation)).toEqual(before);
      expect(snapshotProviderNames(held.getDb())).toEqual(['oldProvider']);
      held.close();
      restarted = true;
      return replayOverlay(options);
    });
    expect(await syncShared(checkout)).toBe(generation);
    expect(restarted).toBe(true);
    expect(fs.statSync(overlay).ino).not.toBe(inode);
    expect(readPublication(checkout, generation)).toMatchObject({ journal: 'wal', pageSize: 8192, differences: 2,
      names: ['exactProvider'], searchable: ['exactProvider'], sentinel: undefined });
    const { graph: fresh } = openGraph(checkout);
    try {
      expect(providerNames(fresh)).toEqual(['exactProvider']);
      expect(fresh.getNodesInFile('additional.go').some(node => node.name === 'additional')).toBe(true);
    } finally { fresh.close(); }
  } finally { held.close(); }
});

test.runIf(process.platform === 'linux')('a committed WAL receipt survives marker cleanup failure and authenticates its attempt', async () => {
  const { checkout, generation, overlay, patch, putSource } = await fixture();
  const marker = refusalMarkerPath(overlay);
  const unlink = fs.unlinkSync;
  putSource('newProvider');
  patch(db => updateProvider(db, 'newProvider'));
  let cleanupFailures = 0;
  fs.unlinkSync = (filename) => {
    if (path.basename(String(filename)) === path.basename(marker)) {
      cleanupFailures++;
      throw new Error('injected marker cleanup failure');
    }
    return unlink(filename);
  };
  syncBuiltinESMExports();
  try {
    expect(await syncShared(checkout)).toBe(generation);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  expect(cleanupFailures).toBe(1);
  const saved = fs.readFileSync(marker, 'utf8');
  const { graph } = openGraph(checkout);
  try { expect(providerNames(graph)).toEqual(['newProvider']); } finally { graph.close(); }

  const changed = JSON.parse(saved);
  changed.attempt = '01234567-89ab-cdef-0123-456789abcdef';
  fs.writeFileSync(marker, JSON.stringify(changed));
  const refused = CodeGraph.openShared(checkout);
  try {
    expect(refused.graph).toBeNull();
    expect(refused.status.state).toBe('needs-rebase');
  } finally {
    refused.graph?.close();
    fs.writeFileSync(marker, saved);
  }
  expect(await syncShared(checkout)).toBe(generation);
  expect(fs.existsSync(marker)).toBe(false);
});
