/**
 * Ruling 197 (option A): `engine.baseFormat` moves from 2 to 3 in PR c2. c2
 * removes the ('scope','project') catch-all: no resolver posts it and no
 * selection reads it. A base that an engine of format 2 sealed can hold readers
 * whose only record of a read is that key, so a keyed sync on such a base would
 * miss an edit that only the old contact selected. The current engine must
 * refuse that base; after `base build` replaces it, the published graph must
 * equal a fresh index. Control: a base the current engine builds opens and
 * takes the keyed route.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_POSTINGS, dependencyReceipt } from '../src/shared/resolution-dependencies';
import { generationDirectory, META, openSharedIndex, overlayPath, SharedIndexError } from '../src/shared/store';

const repo = 'github.com/example/base-format';

// The call in a.ts resolves only after the edit adds `alpha` to lib.ts.
const before = {
  'lib.ts': 'export function beta() {}\n',
  'a.ts': "import { alpha } from './lib';\nexport function first() {\n  alpha();\n}\n",
};
const change = { 'lib.ts': 'export function beta() {}\nexport function alpha() {}\n' };

/** The format an engine before c2 wrote. Written as a literal, never read from `engine`. */
const OLDER_BASE_FORMAT = 2;

interface GraphRows {
  edges: string[];
  refs: string[];
}

interface Fixture {
  directory: string;
  root: string;
  store: string;
  parentCommit: string;
  checkout: SharedCheckout;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;

function readRows(db: SqliteDatabase): GraphRows {
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES), refs: rows(REFS) };
}

function digest(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-base-format-'));
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const root = path.join(directory, 'checkout');
    const store = path.join(directory, 'store');
    const config = path.join(directory, 'config');
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    writeFiles(root, before);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    await run({ directory, root, store, parentCommit: git(root, ['rev-parse', 'HEAD']), checkout });
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** A standalone index of the parent commit, with or without the change, in its own clone. */
async function freshIndex(fixture: Fixture, withChange: boolean): Promise<GraphRows> {
  const which = withChange ? 'target' : 'parent';
  const oracleRoot = path.join(fixture.directory, `oracle-${which}`);
  git(fixture.directory, ['clone', '-q', '--no-hardlinks', fixture.root, oracleRoot]);
  git(oracleRoot, ['checkout', '-q', fixture.parentCommit]);
  if (withChange) writeFiles(oracleRoot, change);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(fixture.directory, `unused-store-${which}`));
  try {
    const graph = await CodeGraph.init(oracleRoot);
    try {
      expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    } finally { graph.close(); }
  } finally { vi.stubEnv('CODEGRAPH_SHARED_DIR', fixture.store); }
  const db = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
  try { return readRows(db); } finally { db.close(); }
}

function publishedRows(checkout: SharedCheckout, generation: string): GraphRows {
  const { status, connection } = openSharedIndex(checkout);
  expect(status, 'the published overlay opens on its base').toMatchObject({ state: 'ready', generation });
  if (!connection) throw new Error(`The published overlay did not open (${status.state})`);
  try { return readRows(connection.getDb()); } finally { connection.close(); }
}

/** Run a write while a read-only file is briefly writable, then restore its mode. */
function writable(file: string, write: () => void): void {
  const { mode } = fs.statSync(file);
  fs.chmodSync(file, 0o600);
  try { write(); } finally { fs.chmodSync(file, mode & 0o777); }
}

function setEngine(database: string, engineId: string): void {
  const { db } = createDatabase(database);
  try {
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    expect(db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(engineId, META.engine).changes,
      `${path.basename(database)} records its engine`).toBe(1);
  } finally { db.close(); }
}

/**
 * Leave every reader in `file` as an engine before c2 could: its only posting
 * besides ('node', caller) is ('scope','project'). The seal row goes back after
 * the rewrite, as the older engine sealed its own postings.
 */
function plantCatchAllReaders(base: string, file: string): void {
  writable(base, () => {
    const { db } = createDatabase(base);
    try {
      const readers = db.prepare(`SELECT id, from_node_id AS caller, reference_name AS name, reference_kind AS kind
        FROM raw_unresolved_refs WHERE file_path = ? ORDER BY id`).all(file) as Array<{ id: number; caller: string; name: string; kind: string }>;
      expect(readers.filter(({ name, kind }) => name === 'alpha' && kind === 'calls'), `the call in ${file} is a base reader`)
        .toHaveLength(1);
      const keep = db.prepare(`DELETE FROM ${DEPENDENCY_POSTINGS} WHERE producer = ? AND NOT (kind = 'node' AND key = ?)`);
      const plant = db.prepare(`INSERT OR IGNORE INTO ${DEPENDENCY_POSTINGS} (kind, key, producer, empty) VALUES ('scope', 'project', ?, 0)`);
      db.transaction(() => {
        for (const { id, caller } of readers) {
          keep.run(id, caller);
          plant.run(id);
        }
        db.exec('INSERT OR IGNORE INTO resolution_dependency_seal VALUES (1)');
      })();
      const postings = db.prepare(`SELECT kind, key FROM ${DEPENDENCY_POSTINGS} WHERE producer = ? ORDER BY kind, key`);
      for (const { id, caller } of readers) {
        expect(postings.all(id).map(({ kind, key }) => [kind, key]), `planted postings of producer ${id}`)
          .toEqual(expect.arrayContaining([['scope', 'project']]));
        expect(postings.all(id).every(({ kind, key }) => (kind === 'scope' && key === 'project') || (kind === 'node' && key === caller)),
          `producer ${id} posts nothing but ('node', caller) and ('scope','project')`).toBe(true);
      }
      expect(dependencyReceipt(db, 'main'), 'the planted base keeps its dependency seal').toBe('sealed');
    } finally { db.close(); }
  });
}

/**
 * Rewrite the base and the checkout's overlay as an engine of the older base
 * format leaves them: the manifest's engine, the engine both databases record,
 * and the overlay's name, which an engine derives from its own identity.
 * Returns the older engine's overlay path.
 */
function leaveAsOlderFormat(checkout: SharedCheckout, generation: string): string {
  const directory = generationDirectory(checkout.repoDir, generation);
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const olderEngine = { ...manifest.engine, baseFormat: OLDER_BASE_FORMAT };
  const olderEngineId = JSON.stringify(olderEngine);
  writable(manifestPath, () => fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, engine: olderEngine })));
  const base = path.join(directory, 'codegraph.db');
  writable(base, () => setEngine(base, olderEngineId));
  const overlay = overlayPath(checkout);
  setEngine(overlay, olderEngineId);
  const older = path.join(path.dirname(overlay), `overlay-${createHash('sha256').update(olderEngineId).digest('hex')}.db`);
  if (older !== overlay) {
    const prefix = path.basename(overlay);
    for (const name of fs.readdirSync(path.dirname(overlay))) {
      if (name.startsWith(prefix)) fs.renameSync(path.join(path.dirname(overlay), name), older + name.slice(prefix.length));
    }
  }
  expect(fs.existsSync(older), 'the older engine overlay is in place').toBe(true);
  return older;
}

async function refusal(action: () => Promise<unknown>): Promise<{ state: string; detail: string } | 'accepted'> {
  try {
    await action();
  } catch (error) {
    if (error instanceof SharedIndexError) return { state: error.state, detail: error.detail };
    throw error;
  }
  return 'accepted';
}

test.runIf(process.platform === 'linux')(
  "refuses a format-2 base whose reader posts only ('scope','project'), and a replaced base matches a fresh index",
  async () => withFixture(async fixture => {
    const { checkout } = fixture;
    const { generation } = await buildBase(repo);
    const directory = generationDirectory(checkout.repoDir, generation);
    const base = path.join(directory, 'codegraph.db');
    plantCatchAllReaders(base, 'a.ts');
    expect(await initShared(checkout)).toBe(generation);
    const olderOverlay = leaveAsOlderFormat(checkout, generation);
    const untouched = { base: digest(base), manifest: digest(path.join(directory, 'manifest.json')), overlay: digest(olderOverlay) };
    writeFiles(fixture.root, change);

    const replays = vi.spyOn(replay, 'replayOverlay');
    try {
      expect(await refusal(() => syncShared(checkout)), 'sync refuses the older engine overlay and its base')
        .toEqual({ state: 'not-initialized', detail: 'Run "codegraph init" in this checkout' });
      expect(await refusal(() => initShared(checkout)), 'init refuses the format-2 base')
        .toEqual({ state: 'incompatible', detail: `Invalid base manifest for ${generation}` });
      const opened = openSharedIndex(checkout);
      expect(opened.connection, 'no reader opens the older engine pair').toBeNull();
      expect(opened.status).toMatchObject({ state: 'not-initialized', generation });
      expect(replays, 'no keyed patch ran on the format-2 base').not.toHaveBeenCalled();
    } finally { replays.mockRestore(); }
    expect({ base: digest(base), manifest: digest(path.join(directory, 'manifest.json')), overlay: digest(olderOverlay) },
      'the refused pair is left as the older engine wrote it').toEqual(untouched);

    const replaced = await buildBase(repo);
    expect(replaced.generation, 'base build seals a new base in place of the format-2 base').not.toBe(generation);
    expect(fs.readFileSync(path.join(checkout.repoDir, 'newest'), 'utf8').trim()).toBe(replaced.generation);
    expect(await initShared(checkout)).toBe(replaced.generation);
    const synced = publishedRows(checkout, replaced.generation);
    expect(digest(base), 'the format-2 base was not written').toBe(untouched.base);

    const target = await freshIndex(fixture, true);
    const parent = await freshIndex(fixture, false);
    expect(target.edges.some(edge => edge.startsWith('["a.ts:first","calls","lib.ts:alpha"')),
      'the change gives the call in a.ts its target').toBe(true);
    expect(parent, 'the change moves the fresh graph').not.toEqual(target);
    expect(synced.edges, 'published edges against a fresh index of the target').toEqual(target.edges);
    expect(synced.refs, 'published references against a fresh index of the target').toEqual(target.refs);
  }),
  120_000,
);

test.runIf(process.platform === 'linux')('control: a base the current engine builds opens and takes the keyed route', async () =>
  withFixture(async fixture => {
    const { checkout } = fixture;
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    const opened = openSharedIndex(checkout);
    try {
      expect(opened.status).toMatchObject({ state: 'ready', generation });
      expect(opened.connection, 'the current engine opens its own base').not.toBeNull();
    } finally { opened.connection?.close(); }
    writeFiles(fixture.root, change);

    const routes: Array<{ route?: string; reason?: string }> = [];
    const replayOverlay = replay.replayOverlay;
    const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await replayOverlay({ ...options, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
      routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
      return result;
    });
    try {
      expect(await syncShared(checkout)).toBe(generation);
    } finally { observed.mockRestore(); }
    expect(routes.length, `sync replay runs ${JSON.stringify(routes)}`).toBeGreaterThan(0);
    for (const route of routes) expect(route, `sync replay routes ${JSON.stringify(routes)}`).toEqual({ route: 'keyed', reason: undefined });
    const synced = publishedRows(checkout, generation);

    const target = await freshIndex(fixture, true);
    const parent = await freshIndex(fixture, false);
    expect(parent, 'the change moves the fresh graph').not.toEqual(target);
    expect(synced.edges, 'published edges against a fresh index of the target').toEqual(target.edges);
    expect(synced.refs, 'published references against a fresh index of the target').toEqual(target.refs);
  }), 120_000);
