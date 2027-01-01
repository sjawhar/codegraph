import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import * as sqliteAdapter from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-dependency-schedule';
import * as proof from '../src/shared/replay-predecessor-proof';
import * as refusals from '../src/shared/replay-refusals';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';

// One predecessor proof (repair plan 1.2 items 5 and 6; reviewer section 3;
// tester T4). Each route that keeps a prior overlay's rows must refuse a
// damaged overlay with an IncompatibleOrDamaged reason that names the failed
// check, and then rebuild from the base:
// - the unchanged-sync shortcut (no edit),
// - keyed replay (an edit),
// - tryPatchOverlay, the Go patch (a rename of one plain Go file).
// The damage rows are every guard that removes the seal row in each published
// overlay, read from that overlay's own schema at run time, whichever code
// created the guard. No list in this file or in the code under test decides them.

type SqliteDatabase = sqliteAdapter.SqliteDatabase;
const { createDatabase } = sqliteAdapter;

const repo = 'github.com/example/predecessor-proof';
const readerPath = 'reader.py';
const providerPath = 'changing_provider.py';
const reader = (target: string) => `import changing_provider\n\ndef read_provider():\n    return changing_provider.${target}()\n`;
const synthesisFiles = {
  [providerPath]: 'def existing_action():\n    return 1\n\ndef alternate_action():\n    return 2\n\ndef intermediate_action():\n    return 3\n',
  [readerPath]: reader('existing_action'),
  'go.mod': 'module example.com/background\n\ngo 1.22\n',
  'owners.go': 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n',
  'methods.go': 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n',
};
const goFiles = {
  'go.mod': 'module example.com/affected\n\ngo 1.22\n',
  'reader.go': 'package affected\nfunc reader() { editedTarget() }\n',
  'background.go': 'package affected\nfunc background() {\n  absentBackground0()\n}\n',
};
const goProvider = 'package affected\nfunc editedTarget() {}\n';
const GUARD = 'damaged-prior-dependency-guard';
const SOURCE_ORDER = 'unproved-predecessor-source-order';
const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

/**
 * A shared checkout on a fresh base. With `edit`, the edit is in the checkout
 * before the first init, so the first init replays it from the base with no
 * prior overlay.
 */
async function sharedFixture(files: Record<string, string>, edit?: (root: string) => void) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-predecessor-proof-'));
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
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  edit?.(root);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory, base: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db') };
}

interface DependencyExecution { route: 'keyed' | 'fallback'; reason?: string }

function dependencyExecution(result: replay.OverlayReplay): DependencyExecution | undefined {
  return (result.replayWork as { dependencyExecution?: DependencyExecution }).dependencyExecution;
}

async function observeSync(checkout: SharedCheckout) {
  const runs: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  try {
    const error = await syncShared(checkout).then(() => undefined, (failure: unknown) => failure ?? 'undefined error');
    return { runs, error };
  } finally { observed.mockRestore(); }
}

/** What a sync did: kept the overlay, or each replay's route and reason. */
function outcome({ runs, error }: Awaited<ReturnType<typeof observeSync>>): string {
  if (error !== undefined) return `error: ${error instanceof Error ? error.message : String(error)}`;
  if (!runs.length) return 'kept';
  return runs.map(result => {
    const execution = dependencyExecution(result);
    const route = execution === undefined ? 'old builder'
      : execution.route === 'keyed' ? 'keyed' : `fallback ${execution.reason}`;
    const patch = result.replayWork.sparsePublicationFallback;
    return patch === undefined ? route : `patch ${patch}, ${route}`;
  }).join(' then ');
}

interface Trigger { name: string; table: string; sql: string }

function triggersOf(db: SqliteDatabase): Map<string, Trigger> {
  return new Map(db.prepare(`SELECT name, tbl_name AS "table", sql FROM main.sqlite_schema WHERE type = 'trigger'`)
    .all().map(row => [row.name as string, row as Trigger]));
}

/** A guard whose body removes the seal row, so a write past it cannot go unrecorded. */
const SEAL_GUARD = /\bDELETE\s+FROM\s+(?:main\.)?"?resolution_dependency_seal"?\s*;/i;

/**
 * Every guard in the published overlay that removes the seal row, whichever
 * code created it, read from the overlay's own schema: the population every
 * damage row comes from. `covered`: the overlay has dependency coverage, the
 * only overlay whose rows the predecessor proof can vouch for.
 */
function publishedGuards(checkout: SharedCheckout, label: string): { covered: boolean; guards: Trigger[] } {
  const { db } = createDatabase(overlayPath(checkout));
  try {
    const covered = db.prepare('SELECT 1 FROM main.sqlite_schema WHERE type = ? AND name = ?')
      .get('table', DEPENDENCY_COVERAGE) !== undefined;
    const guards = [...triggersOf(db).values()].filter(trigger => SEAL_GUARD.test(trigger.sql))
      .sort((left, right) => left.name.localeCompare(right.name));
    if (covered) {
      expect(guards.map(trigger => trigger.name), `${label}: the overlay guards mask_node`).toContain('dependency_mask_node_delete');
    }
    return { covered, guards };
  } finally { db.close(); }
}

/**
 * The IncompatibleOrDamaged reasons raised while `run` runs. requireIntact is
 * the only code that raises the class (src/shared/replay-refusals.ts).
 */
async function typedRefusals<T>(run: () => Promise<T>): Promise<{ value: T; reasons: string[] }> {
  const reasons: string[] = [];
  const original: (held: unknown, reason: refusals.IntactReason) => void = refusals.requireIntact;
  const spy = vi.spyOn(refusals, 'requireIntact').mockImplementation(((held: unknown, reason: refusals.IntactReason) => {
    if (!held) reasons.push(reason);
    original(held, reason);
  }) as typeof refusals.requireIntact);
  try { return { value: await run(), reasons }; } finally { spy.mockRestore(); }
}

type Observed = Awaited<ReturnType<typeof observeSync>>;

/** A sync in one word, with the typed refusals it raised: kept, replayed, or the error that escaped. */
function cell({ value, reasons }: { value: Observed; reasons: readonly string[] }): string {
  const typed = [...new Set(reasons)].sort().join(', ') || 'none';
  if (value.error !== undefined) {
    const error = value.error;
    return `error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}; typed: ${typed}`;
  }
  return `${value.runs.length ? 'replayed' : 'kept'}; typed: ${typed}`;
}

function sidecars(file: string): string[] {
  return ['-wal', '-shm', '-journal'].map(suffix => file + suffix).filter(sidecar => fs.existsSync(sidecar));
}

/** Copy the published overlay now; the returned function puts these bytes back. */
function keepPristine(checkout: SharedCheckout, directory: string): () => void {
  const overlay = overlayPath(checkout);
  // The last read-write connection to close checkpoints a WAL overlay and removes its sidecars.
  createDatabase(overlay).db.close();
  expect(sidecars(overlay)).toEqual([]);
  const copy = path.join(fs.mkdtempSync(path.join(directory, 'pristine-')), 'overlay.db');
  fs.copyFileSync(overlay, copy);
  return () => {
    for (const sidecar of sidecars(overlay)) fs.unlinkSync(sidecar);
    fs.copyFileSync(copy, overlay);
  };
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * The row a guard watches, read from the guard's own WHEN clause
 * (`OLD.column = 'literal'` or `NEW.column = 'literal'`); no filter for a
 * guard on every row of its table. A write past the dropped guard must touch
 * that row: a write to any other row does not fire the guard.
 */
function watchedRow(trigger: Trigger): { where: string; values: string[] } {
  const when = /\bWHEN\s+([\s\S]+?)\s+BEGIN\b/i.exec(trigger.sql)?.[1];
  if (when === undefined) return { where: '', values: [] };
  const match = /\b(?:OLD|NEW)\.("?)(\w+)\1\s*=\s*'((?:[^']|'')*)'/i.exec(when);
  expect(match, `the guard's WHEN clause names one row: ${trigger.sql}`).not.toBeNull();
  return { where: `WHERE ${quote(match![2]!)} = ?`, values: [match![3]!.replaceAll("''", "'")] };
}

/**
 * Drop one guard, then write into its table with that guard's operation, on
 * the row the guard watches. The write keeps the row's values but leaves the
 * seal row in place, as a write past a missing guard does. Returns the rows
 * written and whether the seal stayed.
 */
function dropGuardAndWrite(overlay: string, trigger: Trigger): { written: number; sealed: boolean } {
  const operation = /\bAFTER\s+(INSERT|UPDATE|DELETE)\s+ON\b/i.exec(trigger.sql)?.[1]?.toUpperCase();
  expect(operation, trigger.sql).toBeDefined();
  const watched = watchedRow(trigger);
  const { db } = createDatabase(overlay);
  try {
    // A foreign-key cascade (nodes to edges) would also write another sealed
    // table and remove the seal row, which the receipt check already sees.
    // The cell writes only the table whose guard it dropped.
    db.pragma('foreign_keys = OFF');
    db.exec(`DROP TRIGGER main.${quote(trigger.name)}`);
    const table = `main.${quote(trigger.table)}`;
    const row = db.prepare(`SELECT * FROM ${table} ${watched.where} LIMIT 1`).get(...watched.values) as
      Record<string, unknown> | undefined;
    let written = 0;
    if (row) {
      const columns = Object.keys(row);
      const values = columns.map(column => row[column]);
      const match = columns.map(column => `${quote(column)} IS ?`).join(' AND ');
      written = operation === 'DELETE' ? db.prepare(`DELETE FROM ${table} WHERE ${match}`).run(...values).changes
        : operation === 'UPDATE'
          ? db.prepare(`UPDATE ${table} SET ${quote(columns[0]!)} = ${quote(columns[0]!)} WHERE ${match}`).run(...values).changes
          : db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.map(quote).join(', ')})
            VALUES (${columns.map(() => '?').join(', ')})`).run(...values).changes;
    }
    const sealed = db.prepare('SELECT 1 FROM main.resolution_dependency_seal WHERE version = 1').get() !== undefined;
    return { written: Number(written), sealed };
  } finally { db.close(); }
}

/**
 * K1: record source paths that disagree with the recorded source order, with
 * every guard and the seal row left in place. Only K1 can see this damage.
 */
function breakSourceOrder(overlay: string): void {
  const { db } = createDatabase(overlay);
  try {
    const guards = db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`)
      .all(DEPENDENCY_COVERAGE) as { name: string; sql: string }[];
    expect(guards.length, 'the coverage row has guards').toBeGreaterThan(0);
    const row = db.prepare(`SELECT source_paths FROM main.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
    const paths = JSON.parse(row.source_paths) as string[];
    expect(paths.length).toBeGreaterThan(1);
    db.transaction(() => {
      for (const { name } of guards) db.exec(`DROP TRIGGER main.${quote(name)}`);
      expect(db.prepare(`UPDATE main.${DEPENDENCY_COVERAGE} SET source_paths = ? WHERE version = 1`)
        .run(JSON.stringify([...paths].reverse())).changes).toBe(1);
      for (const { sql } of guards) db.exec(sql);
    })();
    expect(triggersOf(db).size).toBeGreaterThan(0);
    expect(db.prepare('SELECT 1 FROM main.resolution_dependency_seal WHERE version = 1').get()).toBeDefined();
  } finally { db.close(); }
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

function graphRows(db: SqliteDatabase) {
  const omitted: Record<string, readonly string[]> = {
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  };
  return Object.fromEntries(Object.entries(omitted).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

function orderedRows(db: SqliteDatabase, table: 'edges' | 'unresolved_refs', columns: string, tail: string) {
  const order = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
  const schema = db.prepare('SELECT 1 FROM temp.sqlite_schema WHERE name = ?').get(order) ? 'temp'
    : db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(order) ? 'main' : undefined;
  const join = schema ? `LEFT JOIN ${schema}.${order} o ON o.id = r.id` : '';
  const position = schema ? 'o.ordinal' : 'abs(r.id)';
  return db.prepare(`SELECT ${columns}, ${position} AS ordinal FROM ${table} r ${join} ${tail} ORDER BY ordinal`).all()
    .map(({ ordinal: _ordinal, ...payload }) => payload);
}

function compareGraphs(actual: SqliteDatabase, expected: SqliteDatabase, label: string): void {
  expect(graphRows(actual), label).toEqual(graphRows(expected));
  const calls = (db: SqliteDatabase) => orderedRows(db, 'edges', 'r.source, r.target, r.line, r.col', "WHERE r.kind = 'calls'");
  const failures = (db: SqliteDatabase) => orderedRows(db, 'unresolved_refs', 'r.file_path, r.line, r.col, r.reference_name', '');
  const synthesis = (db: SqliteDatabase) => orderedRows(db, 'edges', `s.qualified_name AS source, t.qualified_name AS target,
    r.kind, r.line, r.col, r.metadata`, `JOIN nodes s ON s.id = r.source JOIN nodes t ON t.id = r.target
    WHERE json_extract(r.metadata, '$.synthesizedBy') IS NOT NULL`);
  expect(calls(actual), `${label} call order`).toEqual(calls(expected));
  expect(failures(actual), `${label} reference order`).toEqual(failures(expected));
  expect(synthesis(actual), `${label} synthesis order`).toEqual(synthesis(expected));
}

/** The published overlay equals a fresh index of a copy of the checkout. */
async function expectFresh(checkout: SharedCheckout, directory: string, generation: string, label: string): Promise<void> {
  const freshRoot = path.join(fs.mkdtempSync(path.join(directory, 'fresh-')), 'checkout');
  git(directory, ['clone', '-q', '--no-hardlinks', checkout.root, freshRoot]);
  for (const entry of fs.readdirSync(freshRoot)) {
    if (entry !== '.git') fs.rmSync(path.join(freshRoot, entry), { recursive: true, force: true });
  }
  fs.cpSync(checkout.root, freshRoot, { recursive: true,
    filter: source => source === checkout.root || !['.git', '.codegraph'].includes(path.basename(source)) });
  const fresh = await CodeGraph.init(freshRoot);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  const published = openPublished(checkout, generation);
  try { compareGraphs(published.getDb(), oracle, label); } finally { published.close(); oracle.close(); }
}

/** Like expectFresh, but returns the first line of a difference instead of failing here. */
function parity(checkout: SharedCheckout, directory: string, generation: string, label: string): Promise<string> {
  return expectFresh(checkout, directory, generation, label).then(() => 'equal',
    (error: unknown) => `differs: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`);
}

function mutateBase(base: string, mutate: (db: SqliteDatabase) => void): void {
  const mode = fs.statSync(base).mode;
  fs.chmodSync(base, mode | 0o200);
  try {
    const { db } = createDatabase(base);
    try {
      mutate(db);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
}

/** Drop one guard and write nothing. */
function dropGuard(overlay: string, trigger: Trigger): void {
  const { db } = createDatabase(overlay);
  try { db.exec(`DROP TRIGGER main.${quote(trigger.name)}`); } finally { db.close(); }
}

/** Whether the guard's table holds the row the guard watches, which a write past the dropped guard can rewrite. */
function hasRow(overlay: string, trigger: Trigger): boolean {
  const watched = watchedRow(trigger);
  const { db } = createDatabase(overlay);
  try {
    return db.prepare(`SELECT 1 FROM main.${quote(trigger.table)} ${watched.where} LIMIT 1`).get(...watched.values) !== undefined;
  } finally { db.close(); }
}

function expectJournal(checkout: SharedCheckout, mode: 'delete' | 'wal'): void {
  const { db } = createDatabase(overlayPath(checkout));
  try { expect(db.pragma('journal_mode', { simple: true })).toBe(mode); } finally { db.close(); }
}

/** A covered Go-only overlay published without WAL, as a runtime without SQLite backup publishes it (M8). */
async function nonWalFixture() {
  vi.spyOn(sqliteAdapter, 'canBackupDatabase').mockReturnValue(false);
  const fixture = await sharedFixture(goFiles);
  write(fixture.checkout.root, 'provider.go', goProvider);
  expect(outcome(await observeSync(fixture.checkout)), 'the first edit is keyed from the base').toBe('keyed');
  expectJournal(fixture.checkout, 'delete');
  return fixture;
}

const renameProvider = (root: string) => {
  fs.unlinkSync(path.join(root, 'provider.go'));
  write(root, 'replacement.go', goProvider);
  return () => {
    fs.unlinkSync(path.join(root, 'replacement.go'));
    write(root, 'provider.go', goProvider);
  };
};

const WITNESS_RECEIPT = 'shared_replay_input_witnesses';

/**
 * Delete the overlay's replay-input witnesses. The next sync cannot inherit
 * resolution from it and rebuilds by exact replay with that prior overlay
 * (the route of __tests__/shared-reader-edge-order.test.ts).
 */
async function exactReplayWithPrior(checkout: SharedCheckout): Promise<void> {
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(WITNESS_RECEIPT).changes,
      'the overlay held its replay-input witnesses').toBe(1);
  } finally { db.close(); }
  const runs: Array<{ forced: boolean; previous: boolean }> = [];
  const original = replay.replayOverlay;
  const spy = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    runs.push({ forced: Boolean(options.forceExactReplay), previous: options.previousOverlayPath !== undefined });
    return original(options);
  });
  try { await syncShared(checkout); } finally { spy.mockRestore(); }
  expect(runs, 'one exact replay with the prior overlay').toEqual([{ forced: true, previous: true }]);
}

type Route = 'shortcut' | 'keyed' | 'go patch';
type Published = { checkout: SharedCheckout; generation: string; directory: string };

async function keyedSynthesis(target = 'intermediate_action'): Promise<Published> {
  const fixture = await sharedFixture(synthesisFiles);
  write(fixture.checkout.root, readerPath, reader(target));
  expect(outcome(await observeSync(fixture.checkout)), 'the first edit is keyed from the base').toBe('keyed');
  return fixture;
}

/** Publish the first edit of `files` by keyed replay from the base. */
async function keyedEdit(files: Record<string, string>, file: string, source: string): Promise<Published> {
  const fixture = await sharedFixture(files);
  write(fixture.checkout.root, file, source);
  expect(outcome(await observeSync(fixture.checkout)), 'the first edit is keyed from the base').toBe('keyed');
  return fixture;
}

const pythonFiles = { [providerPath]: synthesisFiles[providerPath], [readerPath]: reader('existing_action') };
const mount = (prefix: string) =>
  `import express from 'express';\nimport routes from './routes';\nconst app = express();\napp.use('${prefix}', routes);\n`;
/** An Express router mounted at `/`. Remounting it renames its route in Express's post-extract step. */
const expressFiles = {
  ...pythonFiles,
  'package.json': JSON.stringify({ dependencies: { express: '^5.0.0' } }),
  'app.ts': mount('/'),
  'routes.ts': "import { Router } from 'express';\nconst routes = Router();\nfunction item(req, res) { res.send('item'); }\nroutes.get('/item', item);\nexport default routes;\n",
};
const screenApp = (body: string) => `import { Screen } from './Screen';\n\nexport function App() {\n  return ${body};\n}\n`;
/** A React component that renders another: JSX synthesis proposes an edge from App to Screen. */
const jsxFiles = {
  ...pythonFiles,
  'package.json': JSON.stringify({ dependencies: { react: '^19.0.0' } }),
  'Screen.tsx': 'export function Screen() {\n  return <main>Screen</main>;\n}\n',
  'App.tsx': screenApp('<Screen />'),
};
/** A Ruby parameter flow: the one call site of Reference#add_to passes a TableDefinition as `table`. */
const rubyFlowFiles = {
  ...synthesisFiles,
  'lib/reference.rb': 'class Reference\n  def add_to(table)\n    table.column(:a)\n  end\nend\n',
  'lib/tables.rb': 'class TableDefinition\n  def references(name)\n    Reference.new.add_to(self)\n  end\n\n  def column(name)\n    name\n  end\nend\n',
};
/** A Go file whose path sorts before the others: removing it moves the base edges after its own. */
const earlyGo = 'package affected\nfunc early() {\n  background()\n}\n';

/**
 * Each way an overlay with prior rows is published, the routes that may keep
 * its rows, whether it has dependency coverage, and whether it holds a seal.
 * Exact replay writes coverage only when it captured the base's reference
 * slots or published an initial reference order, and does neither with a
 * prior overlay or with synthesis output (src/shared/replay.ts, the seal at
 * the end of the replay). Without coverage it can still seal its extraction
 * tables, and the replay after it reuses that extraction and reads those rows,
 * so each of those guards is checked as a covered overlay's guards are. An
 * overlay without a seal has no guard to drop: its intact cell is the check.
 */
const guardFixtures: Array<{
  label: string; routes: readonly Route[]; covered: boolean; sealed: boolean; build: () => Promise<Published>;
  /** The table whose guards this fixture exists to put in the population, asserted before any cell runs. */
  holds?: string;
}> = [
  { label: 'keyed publication, first edit from the base', routes: ['shortcut', 'keyed'], covered: true, sealed: true,
    build: () => keyedSynthesis() },
  { label: 'keyed publication, second edit on a prior overlay', routes: ['shortcut', 'keyed'], covered: true, sealed: true, build: async () => {
    const fixture = await keyedSynthesis('alternate_action');
    write(fixture.checkout.root, readerPath, reader('intermediate_action'));
    expect(outcome(await observeSync(fixture.checkout)), 'the second edit is keyed from the prior overlay').toBe('keyed');
    return fixture;
  } },
  { label: 'exact replay, first init with an edit and no prior overlay', routes: ['shortcut', 'keyed'], covered: false, sealed: true,
    build: () => sharedFixture(synthesisFiles, root => write(root, readerPath, reader('intermediate_action'))) },
  { label: 'exact replay with a prior overlay', routes: ['shortcut', 'keyed'], covered: false, sealed: false, build: async () => {
    const fixture = await keyedSynthesis();
    await exactReplayWithPrior(fixture.checkout);
    return fixture;
  } },
  { label: 'Go keyed publication without WAL', routes: ['go patch'], covered: true, sealed: true, build: () => nonWalFixture() },
  { label: 'Go exact replay, first init with an edit and no prior overlay, without WAL', routes: ['go patch'], covered: true, sealed: true,
    build: async () => {
    vi.spyOn(sqliteAdapter, 'canBackupDatabase').mockReturnValue(false);
    const fixture = await sharedFixture(goFiles, root => write(root, 'provider.go', goProvider));
    expectJournal(fixture.checkout, 'delete');
    return fixture;
  } },
  { label: 'Go exact replay with a prior overlay, without WAL', routes: ['go patch'], covered: false, sealed: false, build: async () => {
    const fixture = await nonWalFixture();
    await exactReplayWithPrior(fixture.checkout);
    expectJournal(fixture.checkout, 'delete');
    return fixture;
  } },
  // Each fixture below publishes a covered overlay that holds one more kind of
  // guard, which `holds` names and the test asserts in the population read from the schema.
  { label: 'keyed Express remount, a post-extract node override', routes: ['shortcut', 'keyed'], covered: true, sealed: true,
    holds: 'overlay_post_extract_nodes', build: () => keyedEdit(expressFiles, 'app.ts', mount('/new')) },
  // A Ruby file turns on the gate of sidekiqEdges, a synthesis pass keyed
  // replay does not settle yet (review control B5, expected red until PR c3),
  // so every edit in a project with a Ruby file falls back to exact replay,
  // which writes no flow-order row. The gate is off for this whole case (the
  // base, every sync and the fresh index), as the shared memo cases turn it off.
  { label: 'keyed publication with a Ruby parameter flow, the flow-order row', routes: ['shortcut', 'keyed'], covered: true,
    sealed: true, holds: 'project_metadata', build: () => {
    const sidekiq = callbackSynthesis.SYNTH_PASSES.find(pass => pass.name === 'sidekiqEdges');
    if (!sidekiq) throw new Error('No synthesis pass named sidekiqEdges');
    vi.spyOn(sidekiq, 'gate').mockReturnValue(false);
    return keyedEdit(rubyFlowFiles, readerPath, reader('intermediate_action'));
  } },
  { label: 'keyed JSX synthesis, proposal replacements', routes: ['shortcut', 'keyed'], covered: true, sealed: true,
    holds: 'synthesis_proposal_replacements', build: () => keyedEdit(jsxFiles, 'App.tsx', screenApp('<section><Screen /></section>')) },
  { label: 'Go exact replay with coverage and a shifted base edge order, without WAL', routes: ['shortcut', 'go patch'],
    covered: true, sealed: true, holds: 'overlay_base_edge_order', build: async () => {
    vi.spyOn(sqliteAdapter, 'canBackupDatabase').mockReturnValue(false);
    const fixture = await sharedFixture({ ...goFiles, 'a_early.go': earlyGo }, root => {
      fs.unlinkSync(path.join(root, 'a_early.go'));
      write(root, 'provider.go', goProvider);
    });
    expectJournal(fixture.checkout, 'delete');
    return fixture;
  } },
];

/** The checkout change a route needs; returns the function that undoes it. */
function editFor(route: Route, root: string): () => void {
  if (route === 'shortcut') return () => undefined;
  if (route === 'go patch') return renameProvider(root);
  const file = path.join(root, readerPath);
  const before = fs.readFileSync(file, 'utf8');
  write(root, readerPath, reader(before.includes('alternate_action') ? 'existing_action' : 'alternate_action'));
  return () => write(root, readerPath, before);
}

const TYPED_GUARD = `replayed; typed: ${GUARD}`;
/** A DELETE past each of these guards made the overlay's open fail with an untyped error before the fix. */
const OPEN_FAILURES = ['dependency_overlay_reference_order_nodes_delete', 'dependency_overlay_reference_order_receipt_delete',
  'dependency_overlay_edge_order_receipt_delete'];

for (const fixture of guardFixtures) {
  test.runIf(process.platform === 'linux')(`predecessor proof: every seal guard (${fixture.label})`, async () => {
    const { checkout, generation, directory } = await fixture.build();
    const { covered, guards } = publishedGuards(checkout, fixture.label);
    expect(covered, `${fixture.label}: dependency coverage`).toBe(fixture.covered);
    expect(guards.length > 0, `${fixture.label}: a seal with guards`).toBe(fixture.sealed);
    const overlay = overlayPath(checkout);
    const restore = keepPristine(checkout, directory);
    const withRows = new Set(guards.filter(guard => hasRow(overlay, guard)).map(guard => guard.name));
    const population: Record<string, string[]> = {};
    for (const guard of guards) (population[guard.table] ??= []).push(guard.name);
    console.log(JSON.stringify({ check: 'predecessor-guard-population', fixture: fixture.label, population, withRows: [...withRows] }));
    if (fixture.holds) {
      // The precondition: the population read from the overlay holds a guard
      // on every write to this table, each over a row that a write can reach.
      const held = guards.filter(guard => guard.table === fixture.holds);
      const operations = held.map(guard => /\bAFTER\s+(INSERT|UPDATE|DELETE)\s+ON\b/i.exec(guard.sql)?.[1]?.toUpperCase()).sort();
      expect(operations, `${fixture.label}: the overlay guards every write to ${fixture.holds}`).toEqual(['DELETE', 'INSERT', 'UPDATE']);
      expect(held.filter(guard => !withRows.has(guard.name)).map(guard => guard.name),
        `${fixture.label}: ${fixture.holds} holds the row each of its guards watches`).toEqual([]);
    }
    // A rebuild after damage must equal a fresh index. Checked on the first
    // damage with a write on each route, on each damage that made the open
    // itself fail before the fix, and, for an overlay without coverage, on
    // the intact overlay too.
    const firstWritten = guards.find(guard => withRows.has(guard.name))?.name;
    const checkParity = (name: string) => (!covered && name === 'intact') ||
      [firstWritten, 'dependency_mask_node_delete', ...OPEN_FAILURES]
        .some(guard => guard !== undefined && name === `${guard} dropped, then a write`);
    const cells: Record<string, string> = {};
    const expected: Record<string, string> = {};
    const routes: Record<string, string> = {};
    const damage: Record<string, { written: number; sealed: boolean }> = {};
    const parities: Record<string, string> = {};
    const attempt = async (route: Route, name: string, apply: () => void, want: string) => {
      restore();
      apply();
      const revert = editFor(route, checkout.root);
      try {
        const observed = await typedRefusals(() => observeSync(checkout));
        cells[`${route}: ${name}`] = cell(observed);
        routes[`${route}: ${name}`] = outcome(observed.value);
        if (checkParity(name)) parities[`${route}: ${name}`] = await parity(checkout, directory, generation, `${route} after ${name}`);
      } finally { revert(); }
      expected[`${route}: ${name}`] = want;
    };

    for (const route of fixture.routes) {
      await attempt(route, 'intact', () => undefined, covered && route === 'shortcut' ? 'kept; typed: none' : 'replayed; typed: none');
      for (const guard of guards) {
        await attempt(route, `${guard.name} dropped`, () => dropGuard(overlay, guard), TYPED_GUARD);
        if (!withRows.has(guard.name)) continue;
        await attempt(route, `${guard.name} dropped, then a write`, () => {
          damage[`${route}: ${guard.name}`] = dropGuardAndWrite(overlay, guard);
        }, TYPED_GUARD);
      }
      if (covered) await attempt(route, 'K1 source paths', () => breakSourceOrder(overlay), `replayed; typed: ${SOURCE_ORDER}`);
    }
    restore();
    const tables: Record<string, number> = {};
    for (const guard of guards) tables[guard.table] = (tables[guard.table] ?? 0) + 1;
    console.log(JSON.stringify({ check: 'predecessor-guard-cells', fixture: fixture.label, covered, guards: guards.length, tables,
      withRows: withRows.size, damage, cells, routes, parities }));
    expect(Object.values(damage).every(({ written, sealed }) => written > 0 && sealed), JSON.stringify(damage)).toBe(true);
    expect(cells).toEqual(expected);
    expect(Object.keys(parities).length, 'a rebuilt overlay was compared with a fresh index').toBeGreaterThan(0);
    expect(parities).toEqual(Object.fromEntries(Object.keys(parities).map(name => [name, 'equal'])));
  }, 1_200_000);
}

test.runIf(process.platform === 'linux')('M8: unchanged sync keeps a covered non-WAL overlay', async () => {
  const { checkout, generation, directory } = await nonWalFixture();
  const restore = keepPristine(checkout, directory);
  const unchanged = outcome(await observeSync(checkout));
  const kept = await parity(checkout, directory, generation, 'non-WAL overlay after an unchanged sync');
  // The other two routes on the same overlay, recorded for the report: keyed
  // replay patches in place only through WAL, and the Go patch has no donor proof.
  restore();
  write(checkout.root, 'provider.go', `${goProvider}func otherTarget() {}\n`);
  const edited = outcome(await observeSync(checkout));
  write(checkout.root, 'provider.go', goProvider);
  restore();
  const revert = renameProvider(checkout.root);
  const renamed = outcome(await observeSync(checkout));
  revert();
  console.log(JSON.stringify({ check: 'predecessor-proof-m8', unchanged, kept, edited, renamed }));
  expect(unchanged, 'an unchanged sync of a covered non-WAL overlay').toBe('kept');
  expect(kept).toBe('equal');
}, 300_000);

const SPAN_SUBSTITUTE = `ALTER TABLE synthesis_edge_span RENAME TO former_synthesis_edge_span;
  CREATE TABLE synthesis_edge_span AS SELECT 1 AS version, 0 AS after_id, 0 AS through_id, 1 AS closed;`;

// Tester T4: the no-edit rows of probe v2 (/work/r9l2-tester.0Sl62L/noedit-probe-v2.patch),
// green since 39a206ad, kept green through the proof refactor.
test.runIf(process.platform === 'linux').each([
  { scenario: 'intact', reason: null, mutation: null, spans: 1 },
  { scenario: 'truncated', reason: 'unproved-predecessor-derived-output',
    mutation: 'UPDATE synthesis_edge_span SET after_id = after_id + 1 WHERE closed = 1', spans: 1 },
  { scenario: 'unreadable', reason: 'unproved-predecessor-derived-output',
    mutation: 'INSERT INTO synthesis_edge_span VALUES (2, 0, 9007199254740992, 0)', spans: 2 },
  { scenario: 'substituted', reason: 'unproved-predecessor-derived-output', mutation: SPAN_SUBSTITUTE, spans: 1 },
  { scenario: 'proposal', reason: null, mutation: 'UPDATE synthesis_proposal_receipt SET version = 999', spans: 1 },
] as const)('T4 no-edit row ($scenario)', async ({ scenario, reason, mutation, spans }) => {
  const { checkout, generation, directory, base } = await sharedFixture(synthesisFiles);
  write(checkout.root, readerPath, reader('intermediate_action'));
  expect(outcome(await observeSync(checkout))).toBe('keyed');
  if (mutation) {
    mutateBase(base, db => {
      if (mutation === SPAN_SUBSTITUTE) db.exec(mutation);
      else expect(db.prepare(mutation).run().changes).toBe(1);
      expect(db.prepare('SELECT count(*) AS n FROM synthesis_edge_span').get().n).toBe(spans);
    });
  }
  const measured = await observeSync(checkout);
  expect(outcome(measured), scenario).toBe(reason === null ? 'kept' : `fallback ${reason}`);
  await expectFresh(checkout, directory, generation, `${scenario} after an unchanged sync`);
}, 120_000);

// The proposal-receipt case (repair-plan-test-design.md, part a): an unchanged
// sync keeps the overlay, which equals a fresh index; the next edit refuses
// with the reason that its refusal site gives (replay-bundle-synthesis.ts,
// settleBundleSynthesis).
test.runIf(process.platform === 'linux')('proposal receipt pin', async () => {
  const { checkout, generation, directory, base } = await sharedFixture(synthesisFiles);
  write(checkout.root, readerPath, reader('intermediate_action'));
  expect(outcome(await observeSync(checkout))).toBe('keyed');
  mutateBase(base, db => {
    expect(db.prepare('UPDATE synthesis_proposal_receipt SET version = 999').run().changes).toBe(1);
  });
  expect(outcome(await observeSync(checkout)), 'unchanged sync').toBe('kept');
  await expectFresh(checkout, directory, generation, 'kept overlay');
  write(checkout.root, readerPath, reader('alternate_action'));
  const edited = await observeSync(checkout);
  // Part a pins the reason string only. Part b1 (repair plan 1.1, the
  // replay-refusals.ts row) retypes this refusal site and tightens this
  // assertion to the typed class (ruling 136 §5: IncompatibleOrDamaged).
  expect(outcome(edited), 'next edit').toBe('fallback unproved-synthesis-proposal-receipt');
  await expectFresh(checkout, directory, generation, 'rebuilt overlay');
}, 120_000);

/** What the shortcut's proof calls raised while `run` ran: function, schema, class and message. */
async function proofRaises<T>(run: () => Promise<T>): Promise<{ value: T; raised: string[] }> {
  const raised: string[] = [];
  const names = ['readProvenBaseSchedule', 'requireProvenPriorReceipts', 'readProvenPriorCoverage'] as const;
  const spies = names.map(name => {
    const original = proof[name] as (...args: unknown[]) => unknown;
    return vi.spyOn(proof, name).mockImplementation(((...args: unknown[]) => {
      try { return original(...args); } catch (error) {
        const failure = error instanceof Error ? `${error.constructor.name} ${error.message}` : String(error);
        raised.push(`${name}(${typeof args[1] === 'string' ? args[1] : 'base'}): ${failure}`);
        throw error;
      }
    }) as never);
  });
  try { return { value: await run(), raised }; } finally { for (const spy of spies) spy.mockRestore(); }
}

// M1 (review of PR #18): the unchanged-sync shortcut (src/shared/init.ts,
// isCurrentOverlay) turns only a typed refusal into the replay route (repair
// plan 1.3 D1, every sink; 7.2 R1). Any other error is a defect and propagates.
// An I/O or SQLite error of a read is RetryOrRefuse under D1: the sync
// refuses and publishes nothing, so that error does not become a replay either.
test.runIf(process.platform === 'linux').each([
  { error: 'a TypeError', message: 'injected TypeError in the shortcut proof', raise: (_db: SqliteDatabase): unknown => {
    throw new TypeError('injected TypeError in the shortcut proof');
  } },
  { error: 'a SQLite read error', message: 'no such table: main.injected_unreadable_input',
    raise: (db: SqliteDatabase): unknown => db.prepare('SELECT 1 FROM main.injected_unreadable_input').get() },
])('shortcut: $error, not a typed refusal, propagates', async ({ error, message, raise }) => {
  const { checkout } = await keyedSynthesis();
  const original = proof.requireProvenPriorReceipts;
  let injected = 0;
  const spy = vi.spyOn(proof, 'requireProvenPriorReceipts').mockImplementation((db, prior, options) => {
    if (prior === 'main') { injected++; raise(db); }
    return original(db, prior, options);
  });
  let unchanged: string;
  try { unchanged = outcome(await observeSync(checkout)); } finally { spy.mockRestore(); }
  console.log(JSON.stringify({ check: 'shortcut-sink', error, injected, unchanged }));
  expect(injected, 'UNKNOWN: the shortcut did not call the proof').toBeGreaterThan(0);
  expect(unchanged).toBe(`error: ${message}`);
}, 300_000);

// The documented behaviour the narrowed catch keeps: an older or damaged
// overlay takes the replay path, which rebuilds from the base.
test.runIf(process.platform === 'linux').each([
  { overlay: 'older format: a coverage row written before edge order was recorded',
    change: 'ALTER TABLE main.resolution_dependency_schedule_coverage DROP COLUMN edge_order',
    reason: 'unproved-predecessor-edge-order' },
  { overlay: 'damaged: the seal row is gone', change: 'DELETE FROM main.resolution_dependency_seal',
    reason: 'damaged-prior-dependency-receipt' },
] as const)('shortcut: an overlay that is $overlay still rebuilds', async ({ overlay, change, reason }) => {
  const { checkout, generation, directory } = await keyedSynthesis();
  const { db } = createDatabase(overlayPath(checkout));
  try { db.exec(change); } finally { db.close(); }
  const { value, raised } = await proofRaises(() => observeSync(checkout));
  const unchanged = outcome(value);
  console.log(JSON.stringify({ check: 'shortcut-fallback', overlay, unchanged, raised }));
  expect(unchanged, overlay).toBe(`fallback ${reason}`);
  expect(raised.filter(line => line.includes('(main)')).length, 'UNKNOWN: the shortcut raised nothing').toBeGreaterThan(0);
  await expectFresh(checkout, directory, generation, `${overlay} after an unchanged sync`);
}, 300_000);
