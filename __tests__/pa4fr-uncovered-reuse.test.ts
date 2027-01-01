import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import * as sqliteAdapter from '../src/db/sqlite-adapter';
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
 * Drop one guard, then write into its table with that guard's operation. The
 * write keeps the row's values but leaves the seal row in place, as a write
 * past a missing guard does. Returns the rows written and whether the seal stayed.
 */
function dropGuardAndWrite(overlay: string, trigger: Trigger): { written: number; sealed: boolean } {
  const operation = /\bAFTER\s+(INSERT|UPDATE|DELETE)\s+ON\b/i.exec(trigger.sql)?.[1]?.toUpperCase();
  expect(operation, trigger.sql).toBeDefined();
  const { db } = createDatabase(overlay);
  try {
    // A foreign-key cascade (nodes to edges) would also write another sealed
    // table and remove the seal row, which the receipt check already sees.
    // The cell writes only the table whose guard it dropped.
    db.pragma('foreign_keys = OFF');
    db.exec(`DROP TRIGGER main.${quote(trigger.name)}`);
    const table = `main.${quote(trigger.table)}`;
    const row = db.prepare(`SELECT * FROM ${table} LIMIT 1`).get() as Record<string, unknown> | undefined;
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

/** Whether the guard's table holds a row that a write past the dropped guard can rewrite. */
function hasRow(overlay: string, trigger: Trigger): boolean {
  const { db } = createDatabase(overlay);
  try { return db.prepare(`SELECT 1 FROM main.${quote(trigger.table)} LIMIT 1`).get() !== undefined; } finally { db.close(); }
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


// pa4 probe (scratch, never pushed): an overlay without dependency coverage whose
// seal row a write removed (every guard in place) is not checked by
// requireIntactPriorSeal, and the replay after it reuses its extraction rows.
const providerEdited = synthesisFiles[providerPath] + '\ndef extra_action():\n    return 4\n';
async function uncoveredWithTwoEdits() {
  const fixture = await sharedFixture(synthesisFiles, root => {
    write(root, readerPath, reader('intermediate_action'));
    write(root, providerPath, providerEdited);
  });
  const { covered, guards } = publishedGuards(fixture.checkout, 'uncovered probe');
  expect(covered, 'the probe overlay has no dependency coverage').toBe(false);
  expect(guards.length, 'the probe overlay holds a seal with guards').toBeGreaterThan(0);
  return fixture;
}
function tamper(overlay: string): { changed: number; sealed: boolean; guards: number } {
  const { db } = createDatabase(overlay);
  try {
    const changed = Number(db.prepare("UPDATE main.raw_nodes SET name = 'tampered_action' WHERE name = 'extra_action'").run().changes);
    const sealed = db.prepare('SELECT 1 FROM main.resolution_dependency_seal WHERE version = 1').get() !== undefined;
    const guards = db.prepare("SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = 'raw_nodes'").get().n as number;
    return { changed, sealed, guards };
  } finally { db.close(); }
}
for (const damaged of [false, true]) {
  test.runIf(process.platform === 'linux')(`pa4 probe: uncovered overlay, ${damaged ? 'a raw_nodes row rewritten past its guard' : 'control, no write'}, then an edit`, async () => {
    const { checkout, generation, directory } = await uncoveredWithTwoEdits();
    const written = damaged ? tamper(overlayPath(checkout)) : null;
    write(checkout.root, readerPath, reader('alternate_action'));
    const observed = await typedRefusals(() => observeSync(checkout));
    const result = { route: outcome(observed.value), typed: observed.reasons, written,
      parity: await parity(checkout, directory, generation, damaged ? 'after a rewritten raw row' : 'control') };
    console.log(JSON.stringify({ check: 'pa4-uncovered-reuse', damaged, ...result }));
    if (damaged) expect(written, 'the write changed one row, and the guard removed the seal row').toMatchObject({ changed: 1, sealed: false });
    expect(result.parity, JSON.stringify(result)).toBe('equal');
  }, 600_000);
}
