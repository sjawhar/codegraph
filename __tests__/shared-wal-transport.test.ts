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
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { readOverlayPublicationRevision, SHARED_OVERLAY_WAL_VERIFICATION } from '../src/shared/attachment';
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

async function baseFixture(sources: Record<string, string>) {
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
  for (const [file, source] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '--', ...Object.keys(sources)]);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Missing shared configuration');
  const { generation } = await buildBase(repository);
  await initShared(checkout);
  return { checkout, generation, directory };
}

async function fixture() {
  const { checkout, generation } = await baseFixture({ 'base.go': 'package fixture\nfunc baseSymbol() {}\n' });
  const { root } = checkout;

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
      // A shared read open in this process makes uninit refuse at once, naming
      // the lock it would otherwise wait for (rulings 120 and 204).
      expect(() => uninitShared(checkout))
        .toThrow(`Could not lock ${fs.realpathSync(lock)}: this process already holds a shared lock on it`);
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

test.runIf(process.platform === 'linux')('reports sync success when registration lock cleanup fails after a WAL commit', async () => {
  const sourceFile = 'changing_provider.py';
  const source = 'def existing_action():\n    return 1\n';
  const sources: Record<string, string> = {
    [sourceFile]: source,
    'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
    'go.mod': 'module example.com/background\n\ngo 1.22\n',
  };
  const background = 4;
  for (let i = 0; i < background; i++) {
    sources[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  }
  const { checkout, generation, directory } = await baseFixture(sources);
  // Establish a real dependency replay predecessor before editing the Python provider.
  for (let i = 0; i < background; i++) {
    fs.writeFileSync(path.join(checkout.root, `established${i}.go`), `package background\nfunc unrelatedTarget${i}() {}\n`);
  }
  expect(await syncShared(checkout)).toBe(generation);

  const overlay = fs.realpathSync.native(overlayPath(checkout));
  const marker = refusalMarkerPath(overlay);
  const { dev, ino } = fs.statSync(overlay, { bigint: true });
  const before = openSnapshot(checkout, generation);
  let revision: number | null;
  try {
    expect(before.getDb().pragma('main.journal_mode', { simple: true })).toBe('wal');
    revision = readOverlayPublicationRevision(before.getDb());
  } finally { before.close(); }
  if (revision === null) throw new Error('The WAL predecessor has no publication revision');

  const registrationLock = path.join(checkout.repoDir, 'overlay-registration.lock');
  const preload = path.join(directory, 'registration-lock-fault.cjs');
  const evidence = path.join(directory, 'registration-lock-fault.json');
  const cli = path.resolve(__dirname, '../dist/bin/codegraph.js');
  const scorer = path.resolve(__dirname, '../dist/db/fts-scorer.js');
  fs.writeFileSync(preload, `
require(${JSON.stringify(scorer)}).loadFtsScorer = db => db.enableLoadExtension(false);
if (process.argv[2] === 'sync') {
  const fs = require('node:fs');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const marker = ${JSON.stringify(marker)};
  const unlink = fs.unlinkSync;
  const open = fs.openSync;
  let removedMarker;
  fs.unlinkSync = filename => {
    if (path.basename(filename) !== path.basename(marker) ||
        fs.realpathSync.native(path.dirname(filename)) !== path.dirname(marker)) return unlink(filename);
    const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
    unlink(filename);
    if (record.pending === true && typeof record.attempt === 'string') removedMarker = record;
  };
  fs.openSync = (filename, ...args) => {
    if (filename !== ${JSON.stringify(registrationLock)} || !removedMarker) return open(filename, ...args);
    const { attempt, generation } = removedMarker;
    removedMarker = undefined;
    const error = Object.assign(new Error('injected EIO opening ' + filename), { code: 'EIO', path: filename, syscall: 'open' });
    const db = new DatabaseSync(${JSON.stringify(overlay)}, { readOnly: true });
    try {
      const metadata = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?');
      fs.writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({
        code: error.code, lock: filename, attempt, generation, markerPresent: fs.existsSync(marker),
        revision: metadata.get(${JSON.stringify(META.publicationRevision)})?.value,
        receipt: JSON.parse(metadata.get(${JSON.stringify(SHARED_OVERLAY_WAL_VERIFICATION)})?.value ?? 'null'),
      }));
    } finally { db.close(); }
    throw error;
  };
}
`);
  const run = (...args: string[]) => spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, ...args], {
    cwd: checkout.root, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0' },
  });
  const queryProvider = () => {
    const query = run('query', 'kind:function', '--json', '--limit', '30');
    expect(query.status, query.error?.message ?? query.stderr).toBe(0);
    const results = JSON.parse(query.stdout) as Array<{ node: { filePath: string; name: string } }>;
    return results.filter(({ node }) => node.filePath === sourceFile).map(({ node }) => node.name).sort();
  };

  expect(queryProvider()).toEqual(['existing_action']);
  expect(fs.existsSync(marker)).toBe(false);
  fs.appendFileSync(path.join(checkout.root, sourceFile), '\ndef new_action():\n    return 2\n');
  const sync = run('sync', '--quiet');
  expect(fs.existsSync(evidence), sync.error?.message ?? sync.stderr).toBe(true);
  const fault = JSON.parse(fs.readFileSync(evidence, 'utf8'));
  expect(fault).toMatchObject({
    code: 'EIO', lock: registrationLock, generation, markerPresent: false,
    attempt: expect.any(String), revision: String(revision + 1),
  });
  expect(fault.receipt).toEqual([fault.attempt, expect.any(String), expect.any(String), generation]);
  expect(fs.statSync(overlay, { bigint: true })).toMatchObject({ dev, ino });
  expect(queryProvider()).toEqual(['existing_action', 'new_action']);
  expect(sync.status, `The incremental commit is visible after the registration lock returned EIO.\n${sync.stderr}`).toBe(0);
}, 90_000);
