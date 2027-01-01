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
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';

// One predecessor proof (repair plan 1.2 items 5 and 6; reviewer section 3;
// tester T4). Each route that keeps a prior overlay's rows must refuse a
// damaged overlay with an IncompatibleOrDamaged reason that names the failed
// check, and then rebuild from the base:
// - the unchanged-sync shortcut (no edit),
// - keyed replay (an edit), on a WAL overlay and on a non-WAL overlay.
// (The Go patch, tryPatchOverlay, was a third route; repair plan D2 deleted it.)
// The damage rows are generated from the triggers that seal created in the
// fixture's own database, not from a list in this file.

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

async function sharedFixture(files: Record<string, string>) {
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

/** The triggers that ResolutionDependencyCapture.seal created while `run` ran, read from sqlite_schema. */
async function recordSealTriggers<T>(run: () => Promise<T>): Promise<{ value: T; triggers: Trigger[] }> {
  const created: Trigger[] = [];
  const seal = ResolutionDependencyCapture.prototype.seal;
  const spy = vi.spyOn(ResolutionDependencyCapture.prototype, 'seal').mockImplementation(function (
    this: ResolutionDependencyCapture, ...args: Parameters<ResolutionDependencyCapture['seal']>
  ) {
    const db = (this as unknown as { db: SqliteDatabase }).db;
    const before = triggersOf(db);
    const sealed = seal.apply(this, args);
    if (!((sealed as unknown) instanceof Promise)) {
      for (const [name, trigger] of triggersOf(db)) if (!before.has(name)) created.push(trigger);
    }
    return sealed;
  });
  try { return { value: await run(), triggers: created }; } finally { spy.mockRestore(); }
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

/** The seal's triggers, checked against the published overlay; the population every damage row comes from. */
function sealedPopulation(checkout: SharedCheckout, created: readonly Trigger[]): Trigger[] {
  const { db } = createDatabase(overlayPath(checkout));
  try {
    expect(db.prepare('SELECT 1 FROM main.sqlite_schema WHERE type = ? AND name = ?').get('table', DEPENDENCY_COVERAGE),
      'the overlay has dependency coverage').toBeDefined();
    const published = triggersOf(db);
    const rows = created.filter(trigger => /\bDELETE FROM resolution_dependency_seal\b/.test(trigger.sql));
    expect(rows.length, 'seal created triggers that remove the seal row').toBeGreaterThan(0);
    expect(rows.map(trigger => trigger.name)).toContain('dependency_mask_node_delete');
    // Every trigger that seal created is still on its table in the published overlay.
    expect(rows.map(trigger => [trigger.name, published.get(trigger.name)?.table]))
      .toEqual(rows.map(trigger => [trigger.name, trigger.table]));
    return rows;
  } finally { db.close(); }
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

/**
 * A covered Go-only overlay in rollback-journal mode (M8), as a runtime without SQLite backup published it before
 * B2Review LOW-2: every keyed publication is in WAL mode now.
 */
async function nonWalFixture() {
  const fixture = await sharedFixture(goFiles);
  write(fixture.checkout.root, 'provider.go', goProvider);
  const { value: first, triggers } = await recordSealTriggers(() => observeSync(fixture.checkout));
  expect(outcome(first), 'the first edit is keyed from the base').toBe('keyed');
  const { db } = createDatabase(overlayPath(fixture.checkout));
  try { expect(db.prepare('PRAGMA journal_mode = DELETE').get()).toMatchObject({ journal_mode: 'delete' }); } finally { db.close(); }
  return { ...fixture, triggers: sealedPopulation(fixture.checkout, triggers) };
}

const renameProvider = (root: string) => {
  fs.unlinkSync(path.join(root, 'provider.go'));
  write(root, 'replacement.go', goProvider);
  return () => {
    fs.unlinkSync(path.join(root, 'replacement.go'));
    write(root, 'provider.go', goProvider);
  };
};

test.runIf(process.platform === 'linux')('predecessor proof: shortcut and keyed replay', async () => {
  const { checkout, generation, directory } = await sharedFixture(synthesisFiles);
  write(checkout.root, readerPath, reader('intermediate_action'));
  const { value: first, triggers: created } = await recordSealTriggers(() => observeSync(checkout));
  expect(outcome(first), 'the first edit is keyed from the base').toBe('keyed');
  const triggers = sealedPopulation(checkout, created);
  const overlay = overlayPath(checkout);
  const restore = keepPristine(checkout, directory);
  const cells: Record<string, string> = {};
  const expected: Record<string, string> = {};
  const damage: Record<string, { written: number; sealed: boolean }> = {};
  const parities: Record<string, string> = {};
  const attempt = async (route: 'shortcut' | 'keyed', name: string, apply: () => void, want: string) => {
    restore();
    apply();
    if (route === 'keyed') write(checkout.root, readerPath, reader('alternate_action'));
    try {
      cells[`${route}: ${name}`] = outcome(await observeSync(checkout));
      if (name === 'dependency_mask_node_delete dropped') {
        parities[`${route}: ${name}`] = await parity(checkout, directory, generation, `${route} after ${name}`);
      }
    } finally { write(checkout.root, readerPath, reader('intermediate_action')); }
    expected[`${route}: ${name}`] = want;
  };

  for (const route of ['shortcut', 'keyed'] as const) {
    await attempt(route, 'intact', () => undefined, route === 'shortcut' ? 'kept' : 'keyed');
    for (const trigger of triggers) {
      await attempt(route, `${trigger.name} dropped`, () => {
        damage[trigger.name] = dropGuardAndWrite(overlay, trigger);
      }, `fallback ${GUARD}`);
    }
    await attempt(route, 'K1 source paths', () => breakSourceOrder(overlay), `fallback ${SOURCE_ORDER}`);
  }
  console.log(JSON.stringify({ check: 'predecessor-proof-cells', overlay: 'wal', triggers: triggers.length, damage, cells,
    parities }));
  expect(Object.values(damage).every(({ sealed }) => sealed), JSON.stringify(damage)).toBe(true);
  expect(cells).toEqual(expected);
  expect(parities).toEqual({ 'shortcut: dependency_mask_node_delete dropped': 'equal',
    'keyed: dependency_mask_node_delete dropped': 'equal' });
}, 900_000);

// A covered non-WAL overlay: the proof refuses each damage row with its reason before the
// keyed route's WAL check, and an intact one is refused only because keyed replay patches in
// place through WAL (prior-overlay-not-wal). Each refusal rebuilds from the base.
test.runIf(process.platform === 'linux')('predecessor proof: keyed replay on a non-WAL overlay', async () => {
  const { checkout, directory, triggers } = await nonWalFixture();
  const overlay = overlayPath(checkout);
  const restore = keepPristine(checkout, directory);
  const cells: Record<string, string> = {};
  const expected: Record<string, string> = {};
  const damage: Record<string, { written: number; sealed: boolean }> = {};
  const attempt = async (name: string, apply: () => void, want: string) => {
    restore();
    apply();
    const revert = renameProvider(checkout.root);
    try { cells[name] = outcome(await observeSync(checkout)); } finally { revert(); }
    expected[name] = want;
  };

  await attempt('intact', () => undefined, 'fallback prior-overlay-not-wal');
  for (const trigger of triggers) {
    await attempt(`${trigger.name} dropped`, () => { damage[trigger.name] = dropGuardAndWrite(overlay, trigger); },
      `fallback ${GUARD}`);
  }
  await attempt('K1 source paths', () => breakSourceOrder(overlay), `fallback ${SOURCE_ORDER}`);
  console.log(JSON.stringify({ check: 'predecessor-proof-cells', overlay: 'non-wal', triggers: triggers.length, damage, cells }));
  expect(Object.values(damage).every(({ sealed }) => sealed), JSON.stringify(damage)).toBe(true);
  expect(cells).toEqual(expected);
}, 900_000);

test.runIf(process.platform === 'linux')('M8: unchanged sync keeps a covered non-WAL overlay', async () => {
  const { checkout, generation, directory } = await nonWalFixture();
  const restore = keepPristine(checkout, directory);
  const unchanged = outcome(await observeSync(checkout));
  const kept = await parity(checkout, directory, generation, 'non-WAL overlay after an unchanged sync');
  // Two edits on the same overlay: keyed replay patches in place only through
  // WAL (prior-overlay-not-wal), and the Go patch is deleted (D2). The prior is
  // covered, so each edit rebuilds it from the base (finding F10: the old
  // builder failed on it with a UNIQUE constraint on resolution_dependency_posting).
  restore();
  write(checkout.root, 'provider.go', `${goProvider}func otherTarget() {}\n`);
  const edited = outcome(await observeSync(checkout));
  const editedParity = await parity(checkout, directory, generation, 'non-WAL overlay after an edit');
  write(checkout.root, 'provider.go', goProvider);
  restore();
  const revert = renameProvider(checkout.root);
  const renamed = outcome(await observeSync(checkout));
  revert();
  console.log(JSON.stringify({ check: 'predecessor-proof-m8', unchanged, kept, edited, editedParity, renamed }));
  expect(unchanged, 'an unchanged sync of a covered non-WAL overlay').toBe('kept');
  expect(kept).toBe('equal');
  expect(edited, 'an edit of a covered non-WAL overlay').toBe('fallback prior-overlay-not-wal');
  expect(editedParity, 'the overlay after that edit').toBe('equal');
  expect(renamed, 'a rename on a covered non-WAL overlay').toBe('fallback prior-overlay-not-wal');
}, 300_000);

const SPAN_SUBSTITUTE = `ALTER TABLE synthesis_edge_span RENAME TO former_synthesis_edge_span;
  CREATE TABLE synthesis_edge_span AS SELECT 1 AS version, 0 AS after_id, 0 AS through_id, 1 AS closed;`;

// Tester T4: the no-edit rows of probe v2 (/work/r9l2-tester.0Sl62L/noedit-probe-v2.patch),
// green since 39a206ad, kept green through the proof refactor.
test.runIf(process.platform === 'linux').each([
  { scenario: 'intact', reason: null, mutation: null, spans: 1 },
  { scenario: 'truncated', reason: 'damaged-predecessor-synthesis-span',
    mutation: 'UPDATE synthesis_edge_span SET after_id = after_id + 1 WHERE closed = 1', spans: 1 },
  { scenario: 'unreadable', reason: 'damaged-predecessor-synthesis-span',
    mutation: 'INSERT INTO synthesis_edge_span VALUES (2, 0, 9007199254740992, 0)', spans: 2 },
  { scenario: 'substituted', reason: 'damaged-predecessor-synthesis-span', mutation: SPAN_SUBSTITUTE, spans: 1 },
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
  const record = path.join(directory, 't4-record.json');
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  const measured = await observeSync(checkout);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
  expect(outcome(measured), scenario).toBe(reason === null ? 'kept' : `fallback ${reason}`);
  // A mutated base span is damage: the sync rebuilds from the base (ruling 136 §5).
  if (reason !== null) {
    expect(JSON.parse(fs.readFileSync(record, 'utf8')), scenario).toMatchObject({ route: `rebuild:${reason}`, reason });
  }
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
  // The base's proposal receipt has a version this engine does not read: a
  // receipt-format incompatibility (ruling 136 §5), so the refusal is typed
  // IncompatibleOrDamaged and the sync rebuilds. Only that class gives the
  // record route rebuild:<reason>; an edit-shape exit gives edit-shape-fallback
  // (and throws under strict mode).
  const record = path.join(directory, 'next-edit-record.json');
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  const edited = await observeSync(checkout);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
  expect(outcome(edited), 'next edit').toBe('fallback unproved-synthesis-proposal-receipt');
  expect(JSON.parse(fs.readFileSync(record, 'utf8')), 'next edit record').toMatchObject({
    route: 'rebuild:unproved-synthesis-proposal-receipt', reason: 'unproved-synthesis-proposal-receipt' });
  await expectFresh(checkout, directory, generation, 'rebuilt overlay');
}, 120_000);
