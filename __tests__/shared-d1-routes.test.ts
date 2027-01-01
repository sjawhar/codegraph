// D1 sink routes (R9 repair plan 1.3 "D1, every sink", ruling 136 §5; PR b1,
// tax wave 7, B1Lead decisions D-a, D-b and D-c). Each test puts one fault
// into a real shared checkout, syncs once with a census directory and a sync
// record, and asserts what the sync left: its outcome, every census line
// (class, reason, ruling 136 §5 condition and the site's file:line, found from
// the site's own source text), the record route (the first exit decides) and
// whether the overlay holds the edit (published) or holds the refusal.
// - D-a: an IncompatibleOrDamaged exit rebuilds from the base. When that
//   rebuild cannot read the base, the sync refuses with needs-rebase through
//   init.ts's refusal path: nothing is published, the refusal is stored in the
//   overlay, and no raw SQLite error reaches the caller. The rebuild's refusal
//   is a census line of its own, named by its own site and sink, unless it is
//   the keyed exit's refusal raised again at the same site: one exit writes one
//   line (shared-d1-retypes.test.ts, the schedule and source path rows).
// - D-b: a refusal raised while opening the published overlay is an exit at
//   sync start, and the sync rebuilds the overlay from the base. A read command
//   names the refusal and asks for `codegraph sync`.
// - D-c: the per-pair proposal receipt reads type what they catch: a defect
//   propagates (M5), a busy read refuses, a schema error is damage. The base
//   build's proposal seal lets a defect fail the build.
// Rows that inject a call first prove the injection fired.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as bundleCoordinates from '../src/shared/replay-bundle-coordinates';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-dependency-schedule';
import { IncompatibleOrDamaged } from '../src/shared/replay-refusals';
import { BASE_SOURCE_PATHS } from '../src/shared/replay-source-order';
import * as resolutionDependencies from '../src/shared/resolution-dependencies';
import { generationDirectory, newest, openSharedIndex, overlayPath, SharedIndexError } from '../src/shared/store';
import * as synthesisProposals from '../src/shared/synthesis-proposals';

const repo = 'github.com/example/d1-routes';
const thisFile = '__tests__/shared-d1-routes.test.ts';
const repositoryRoot = path.resolve(__dirname, '..');
const cli = path.join(repositoryRoot, 'dist/bin/codegraph.js');
const linuxTest = test.runIf(process.platform === 'linux');
// Private names in the engine; each row that uses one first proves it exists.
const REFUSAL_KEY = 'shared_refusal';
const [ORDER_FILES, , , ORDER_RECEIPT] = bundleCoordinates.BUNDLE_REFERENCE_ORDER_TABLES;
const directories: string[] = [];

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const methods = 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n';

/** `python`: a provider and its reader. `go`: the same plus Go types whose methods the structural passes synthesize. */
type Files = 'python' | 'go';
const FILES: Record<Files, Record<string, string>> = {
  python: { 'reader.py': reader, [providerPath]: provider, 'go.mod': 'module example.com/background\n\ngo 1.22\n' },
  go: {
    'reader.py': reader, [providerPath]: provider, 'go.mod': 'module example.com/background\n\ngo 1.22\n',
    'owners.go': 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n',
    'methods.go': methods,
  },
};
/** The one edit each sync under test makes, and a symbol only the edit adds. */
const EDITS: Record<Files, { file: string; source: string; symbol: string }> = {
  python: { file: providerPath, source: `${provider}\ndef new_action():\n    return 2\n`, symbol: 'new_action' },
  go: { file: 'methods.go', source: `${methods}func (*Beta) Third() {}\n`, symbol: 'Third' },
};

interface Prepared {
  checkout: SharedCheckout;
  root: string;
  directory: string;
}

interface Fixture extends Prepared {
  files: Files;
  generation: string;
  /** The published base database. */
  base: string;
  /** The checkout's overlay database. */
  overlay: string;
}

/** A committed shared checkout with no base yet. The setup's own exits go to a census of their own. */
function prepare(files: Files, background: number): Prepared {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d1-routes-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'setup-census'));
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  const sources: Record<string, string> = { ...FILES[files] };
  for (let i = 0; i < background; i++) {
    sources[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  }
  for (const [file, source] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  return { checkout, root, directory };
}

/**
 * - `clean`: base, init and an unchanged sync, so the overlay has no delta and
 *   the next edit replays keyed from the base.
 * - `established`: then new files and a keyed sync, so the published overlay
 *   has a delta and its order, input and dependency receipts.
 */
async function fixture(kind: 'clean' | 'established', files: Files, background: number): Promise<Fixture> {
  const prepared = prepare(files, background);
  const { checkout, root } = prepared;
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  if (kind === 'established') {
    for (let i = 0; i < background; i++) {
      fs.writeFileSync(path.join(root, `established${i}.go`), `package background\nfunc unrelatedTarget${i}() {}\n`);
    }
  }
  expect(await syncShared(checkout)).toBe(generation);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  const overlay = overlayPath(checkout);
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  if (kind === 'established') {
    readDatabase(overlay, db => expect(db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`)
      .get(ORDER_RECEIPT), 'the established overlay has a bundle order receipt').toBeDefined());
  }
  return { ...prepared, files, generation, base, overlay };
}

function readDatabase<T>(file: string, read: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(file, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

function writeOverlay(file: string, write: (db: SqliteDatabase) => void): void {
  const { db } = createDatabase(file);
  try { write(db); } finally { db.close(); }
}

/** The base is published read-only; open it for one write. */
function writeBase(file: string, write: (db: SqliteDatabase) => void): void {
  const mode = fs.statSync(file).mode;
  fs.chmodSync(file, mode | 0o200);
  try {
    const { db } = createDatabase(file);
    try {
      write(db);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(file, mode); }
}

/** Run one statement and require that it changed `changes` rows. */
function change(db: SqliteDatabase, sql: string, changes: number): void {
  expect(Number(db.prepare(sql).run().changes), sql).toBe(changes);
}

/** Write a guarded table with its triggers dropped, then put them back from their own SQL. */
function withoutGuards(db: SqliteDatabase, table: string, write: () => void): void {
  const guards = db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`)
    .all(table) as { name: string; sql: string }[];
  expect(guards.length, `${table} has guards`).toBeGreaterThan(0);
  db.transaction(() => {
    for (const { name } of guards) db.exec(`DROP TRIGGER main."${name.replaceAll('"', '""')}"`);
    write();
    for (const { sql } of guards) db.exec(sql);
  })();
  const after = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`).get(table);
  expect(after.n, `${table} guards restored`).toBe(guards.length);
}

/** A real node:sqlite SQLITE_BUSY error: a reader with no busy timeout against an exclusive writer. */
function realBusyError(directory: string): Error {
  const file = path.join(directory, 'busy.db');
  const writer = new DatabaseSync(file);
  writer.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (x); INSERT INTO t VALUES (1); BEGIN EXCLUSIVE');
  const reader = new DatabaseSync(file);
  try {
    reader.exec('PRAGMA busy_timeout = 0');
    reader.prepare('SELECT x FROM t').all();
  } catch (error) {
    return error as Error;
  } finally {
    reader.close();
    writer.exec('ROLLBACK');
    writer.close();
  }
  throw new Error('the reader was not refused with SQLITE_BUSY');
}

/** A real node:sqlite schema error: "no such table". */
function realSchemaError(directory: string): Error {
  const db = new DatabaseSync(path.join(directory, 'schema.db'));
  try {
    db.prepare('SELECT x FROM absent_sealed_table').all();
  } catch (error) {
    return error as Error;
  } finally { db.close(); }
  throw new Error('reading an absent table did not fail');
}

interface Reach { fired: number; calls: number }

/**
 * Make `name` of `owner` throw `error` on the first call whose stack matches
 * `caller`; every other call runs the original.
 */
function injectAt<T extends object>(owner: T, name: string, caller: RegExp, error: unknown): Reach {
  const state = { fired: 0, calls: 0 };
  const target = owner as Record<string, (...args: unknown[]) => unknown>;
  const original = target[name]!;
  vi.spyOn(target, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (caller.test(new Error().stack ?? '')) {
      state.calls++;
      if (state.fired === 0) {
        state.fired++;
        throw error;
      }
    }
    return original.apply(this, args);
  });
  return state;
}

/** [file, text on the site's line, text of a line before it when the site's text is not unique]. */
type SiteAnchor = readonly [file: string, text: string, after?: string];

function siteOf([file, text, after]: SiteAnchor): string {
  const lines = fs.readFileSync(path.join(repositoryRoot, file), 'utf8').split('\n');
  const find = (needle: string, from: number) => lines.flatMap((line, i) => i >= from && line.includes(needle) ? [i] : []);
  let from = 0;
  if (after !== undefined) {
    const starts = find(after, 0);
    expect(starts, `${file}: anchor "${after}" is unique`).toHaveLength(1);
    from = starts[0]!;
  }
  const matches = find(text, from);
  if (after === undefined) expect(matches, `${file}: anchor "${text}" is unique`).toHaveLength(1);
  else expect(matches.length, `${file}: anchor "${text}" after "${after}"`).toBeGreaterThan(0);
  return `${file}:${matches[0]! + 1}`;
}

interface CensusLine {
  version: number; class: string; reason: string; condition: string | null; site: string | null;
  sink: string | null; testFile: string | null; testName: string | null; pid: number; inSharedSync: boolean;
}

function census(directory: string): CensusLine[] {
  const file = path.join(directory, `exits-${process.pid}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as CensusLine);
}

interface Exit {
  class: 'IncompatibleOrDamaged' | 'RetryOrRefuse' | 'edit-shape';
  reason: string;
  /** Ruling 136 §5 clause; null for an edit shape. */
  condition: 'receipt-format' | 'verified-corruption' | 'unreadable-input' | null;
  /** The site's anchor, or a pattern for a refusal the test itself raised. */
  site: SiteAnchor | RegExp;
  /** The sink that caught it, when the row is about the sink. */
  sink?: SiteAnchor;
}

interface Synced {
  outcome: { value: string } | { error: unknown };
  lines: CensusLine[];
  record: { route: string | null; reason: string | null };
}

/** Make the fixture's edit and sync once with a census directory and a sync record. */
async function syncEdit(context: Fixture): Promise<Synced> {
  const exits = path.join(context.directory, 'census');
  const record = path.join(context.directory, 'record.json');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  const edit = EDITS[context.files];
  fs.writeFileSync(path.join(context.root, edit.file), edit.source);
  const outcome = await syncShared(context.checkout).then(value => ({ value }), (error: unknown) => ({ error }));
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
  return { outcome, lines: census(exits), record: JSON.parse(fs.readFileSync(record, 'utf8')) };
}

function expectExits(lines: readonly CensusLine[], exits: readonly Exit[]): void {
  expect(lines.map(({ class: kind, reason, condition, site, sink }, i) =>
    ({ class: kind, reason, condition, site, ...(exits[i]?.sink ? { sink } : {}) })))
    .toEqual(exits.map(exit => ({ class: exit.class, reason: exit.reason, condition: exit.condition,
      site: exit.site instanceof RegExp ? expect.stringMatching(exit.site) : siteOf(exit.site),
      ...(exit.sink ? { sink: siteOf(exit.sink) } : {}) })));
  for (const line of lines) {
    expect(line).toMatchObject({ version: 1, testFile: thisFile, testName: expect.getState().currentTestName,
      pid: process.pid, inSharedSync: true });
  }
}

/** Whether the overlay holds the symbol only the edit adds: the sync published the edit. */
function holdsEdit(context: Fixture): boolean {
  return readDatabase(context.overlay, db =>
    db.prepare('SELECT 1 FROM main.nodes WHERE name = ?').get(EDITS[context.files].symbol) !== undefined);
}

function storedRefusal(context: Fixture): string | undefined {
  return readDatabase(context.overlay, db =>
    db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(REFUSAL_KEY)?.value as string | undefined);
}

/** The sync refused with needs-rebase: a SharedIndexError, never a raw SQLite error; the refusal is stored and nothing published. */
function expectRefused(synced: Synced, context: Fixture, message: RegExp): void {
  if (!('error' in synced.outcome)) throw new Error(`the sync published ${synced.outcome.value}; expected ${message}`);
  const { error } = synced.outcome;
  if (!(error instanceof Error)) throw new Error(`the sync failed with a non-Error: ${String(error)}`);
  expect(error.message).toMatch(message);
  if (!(error instanceof SharedIndexError)) throw new Error(`expected a SharedIndexError, not a raw error: ${error.stack}`);
  expect(error.state).toBe('needs-rebase');
  expect(storedRefusal(context), 'the refusal is stored in the overlay').toBe(error.detail);
  expect(holdsEdit(context), 'nothing was published').toBe(false);
}

function expectDefect(synced: Synced, context: Fixture, defect: Error): void {
  if (!('error' in synced.outcome)) throw new Error(`the sync published ${synced.outcome.value}; expected the injected defect`);
  expect(synced.outcome.error).toBe(defect);
  expect(storedRefusal(context), 'a defect stores no refusal').toBeUndefined();
  expect(holdsEdit(context), 'nothing was published').toBe(false);
}

function expectPublished(synced: Synced, context: Fixture): void {
  if ('error' in synced.outcome) throw synced.outcome.error;
  expect(synced.outcome.value).toBe(context.generation);
  expect(holdsEdit(context), 'the edit was published').toBe(true);
  expect(storedRefusal(context), 'no refusal is stored').toBeUndefined();
}

// ---------------------------------------------------------------------------
// D-a: a rebuild from a base it cannot read refuses with needs-rebase.

const PATCH = 'src/shared/replay-dependency-patch.ts';
/** Where the rebuild types what it could not read about the base. */
const REBUILD_SITE: SiteAnchor = ['src/shared/replay.ts', 'const typed = asUnreadableInput(error)'];
/** The keyed route's sink: replayOverlay catches the exit and rebuilds from the base. */
const KEYED_SINK: SiteAnchor = ['src/shared/replay.ts', 'const exit = leaveKeyedRoute(error)'];
/** The rebuild's own sink (refuseUnreadableBase): the census tells its line from the keyed exit's. */
const REBUILD_SINK: SiteAnchor = ['src/shared/replay.ts', 'leaveKeyedRoute(typed)'];
/** The keyed exit before each injected rebuild fault: the base has no source path receipt (receipt format). */
const KEYED_EXIT: Exit = { class: 'IncompatibleOrDamaged', reason: 'missing-base-source-paths', condition: 'receipt-format',
  site: [PATCH, "requireIntact(baseSourcePaths, 'missing-base-source-paths')"], sink: KEYED_SINK };

interface RebuildRow {
  /** The test title; at most 40 characters (vitest cuts longer interpolated titles). */
  label: string;
  /** A fault in the base itself. */
  fault?(context: Fixture): void;
  /**
   * An error the rebuild's first read of the base's reference order throws
   * (seedBundleOrder in the forced exact build). The base then lacks its
   * source path receipt, so the keyed route exits first (KEYED_EXIT).
   */
  inject?(directory: string): Error;
  /** The needs-rebase refusal, or the injected defect that propagates unchanged. */
  outcome: RegExp | 'defect';
  exits: Exit[];
  route: string;
}

const REBUILD_ROWS: RebuildRow[] = [
  {
    // The keyed stage reads the base first; a table missing from the base is an older
    // base layout (incompatible-base-schema, U1). The rebuild then reads the same table.
    label: 'rebuild: a base table is missing',
    fault: ({ base }) => writeBase(base, db => db.exec('DROP TABLE resolution_dependency_files')),
    outcome: /^needs-rebase: The base cannot be rebuilt from \(incompatible-base-schema\): no such table: base\.resolution_dependency_files$/,
    exits: [
      { class: 'IncompatibleOrDamaged', reason: 'incompatible-base-schema', condition: 'receipt-format',
        site: [PATCH, 'throw asUnreadableInput(error)', 'function stageBasePredecessor'], sink: KEYED_SINK },
      { class: 'IncompatibleOrDamaged', reason: 'incompatible-base-schema', condition: 'receipt-format', site: REBUILD_SITE,
        sink: REBUILD_SINK },
    ],
    route: 'rebuild:incompatible-base-schema',
  },
  {
    label: 'rebuild: a base read is busy',
    inject: realBusyError,
    outcome: /^needs-rebase: Sync refused \(unreadable-required-input\): database is locked$/,
    exits: [KEYED_EXIT, { class: 'RetryOrRefuse', reason: 'unreadable-required-input', condition: 'unreadable-input', site: REBUILD_SITE,
      sink: REBUILD_SINK }],
    route: 'rebuild:missing-base-source-paths',
  },
  {
    // Any typed site the rebuild reaches on the base raises this; the injection stands for them.
    label: 'rebuild: the base is refused',
    inject: () => new IncompatibleOrDamaged('damaged-sealed-schema'),
    outcome: /^needs-rebase: The base cannot be rebuilt from \(damaged-sealed-schema\)$/,
    exits: [KEYED_EXIT, { class: 'IncompatibleOrDamaged', reason: 'damaged-sealed-schema', condition: 'verified-corruption',
      site: /__tests__\/shared-d1-routes\.test\.ts:\d+$/, sink: REBUILD_SINK }],
    route: 'rebuild:missing-base-source-paths',
  },
  {
    // M5 guard: a defect in the rebuild is not base damage.
    label: 'rebuild: a defect propagates',
    inject: () => new TypeError('injected rebuild defect'),
    outcome: 'defect',
    exits: [KEYED_EXIT],
    route: 'rebuild:missing-base-source-paths',
  },
];

test('the rebuild table has one row per outcome', () => {
  expect(REBUILD_ROWS).toHaveLength(4);
  expect(new Set(REBUILD_ROWS.map(row => row.label)).size).toBe(REBUILD_ROWS.length);
  for (const row of REBUILD_ROWS) expect(row.label.length, row.label).toBeLessThanOrEqual(40);
});

linuxTest.each(REBUILD_ROWS.map(row => [row.label, row] as const))('%s', async (_label, row) => {
  const context = await fixture('clean', 'python', 0);
  row.fault?.(context);
  const injected = row.inject?.(context.directory);
  if (injected) {
    writeBase(context.base, db => change(db, `DELETE FROM project_metadata WHERE key = '${BASE_SOURCE_PATHS}'`, 1));
  }
  const reach = injected && injectAt(bundleCoordinates, 'seedBundleOrder', /buildReplayOverlay/, injected);
  const synced = await syncEdit(context);
  if (reach) expect(reach.fired, 'the injected fault fired').toBe(1);
  if (row.outcome !== 'defect') expectRefused(synced, context, row.outcome);
  else if (injected) expectDefect(synced, context, injected);
  else throw new Error(`${row.label}: a defect row injects its defect`);
  expectExits(synced.lines, row.exits);
  expect(synced.record).toMatchObject({ route: row.route, reason: row.exits[0]!.reason });
}, 120_000);

// ---------------------------------------------------------------------------
// D-b: a refusal raised while opening the published overlay.

const ORDER = 'src/shared/replay-bundle-coordinates.ts';
/** The sync's sink for a refusal raised while it opens the published overlay. */
const OPEN_SINK: SiteAnchor = ['src/shared/init.ts', 'const exit = leaveKeyedRoute(error)'];

interface OpenRow {
  label: string;
  fault(context: Fixture): void;
  exit: Exit;
  route: string;
}

const OPEN_ROWS: OpenRow[] = [
  {
    label: 'open: an order table is missing',
    fault: ({ overlay }) => writeOverlay(overlay, db => db.exec(`DROP TABLE ${ORDER_FILES}`)),
    exit: { class: 'IncompatibleOrDamaged', reason: 'incomplete-bundle-reference-order', condition: 'verified-corruption',
      site: [ORDER, 'requireIntact(BUNDLE_REFERENCE_ORDER_TABLES.every('], sink: OPEN_SINK },
    route: 'rebuild:incomplete-bundle-reference-order',
  },
  {
    // The open checks the receipt's base extent against the attached base.
    label: 'open: the base extent changed',
    fault: ({ overlay }) => writeOverlay(overlay, db =>
      withoutGuards(db, ORDER_RECEIPT, () => change(db, `UPDATE ${ORDER_RECEIPT} SET baseRaw = baseRaw + 1`, 1))),
    exit: { class: 'IncompatibleOrDamaged', reason: 'incompatible-bundle-reference-order', condition: 'receipt-format',
      site: [ORDER, 'requireIntact(receipt?.version === 1'], sink: OPEN_SINK },
    route: 'rebuild:incompatible-bundle-reference-order',
  },
  {
    // replay-logical-order.ts decodes the coverage row's source paths on the open. A path
    // listed twice is a damaged receipt (TaxRetype: IncompatibleOrDamaged, verified corruption),
    // so the open's sink rebuilds the overlay from the base.
    label: 'open: coverage source paths invalid',
    fault: ({ overlay }) => writeOverlay(overlay, db => withoutGuards(db, DEPENDENCY_COVERAGE, () =>
      change(db, `UPDATE ${DEPENDENCY_COVERAGE} SET source_paths = '["reader.py","reader.py"]' WHERE version = 1`, 1))),
    exit: { class: 'IncompatibleOrDamaged', reason: 'invalid-source-order-receipt', condition: 'verified-corruption',
      site: ['src/shared/replay-source-order.ts', "Array.isArray(paths) && paths.every(file => typeof file === 'string') &&"],
      sink: OPEN_SINK },
    route: 'rebuild:invalid-source-order-receipt',
  },
];

test('the open table has one row per open-path site', () => {
  expect(OPEN_ROWS).toHaveLength(3);
  expect(new Set(OPEN_ROWS.map(row => row.label)).size).toBe(OPEN_ROWS.length);
  for (const row of OPEN_ROWS) expect(row.label.length, row.label).toBeLessThanOrEqual(40);
});

linuxTest.each(OPEN_ROWS.map(row => [row.label, row] as const))('%s', async (_label, row) => {
  const context = await fixture('established', 'python', 2);
  row.fault(context);
  const synced = await syncEdit(context);
  expectPublished(synced, context);
  expectExits(synced.lines, [row.exit]);
  expect(synced.record).toMatchObject({ route: row.route, reason: row.exit.reason });
  // The rebuilt overlay opens for a read again.
  const after = openSharedIndex(context.checkout);
  try {
    expect(after.status.state).toBe('ready');
    expect(after.connection).not.toBeNull();
  } finally { after.connection?.close(); }
}, 120_000);

linuxTest('a read command names a refused overlay receipt and asks for a sync', async () => {
  const context = await fixture('established', 'python', 2);
  writeOverlay(context.overlay, db => db.exec(`DROP TABLE ${ORDER_FILES}`));
  const run = spawnSync(process.execPath, [cli, 'query', 'existing_action'], {
    cwd: context.root, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, NO_COLOR: '1', CODEGRAPH_TELEMETRY: '0' },
  });
  const output = `${run.stdout}${run.stderr}`;
  expect(run.status, output).toBe(1);
  expect(output).toContain('incomplete-bundle-reference-order');
  expect(output).toContain('run "codegraph sync"');
  expect(output, 'no answer from the damaged overlay').not.toContain('changing_provider.py:');
}, 120_000);

// ---------------------------------------------------------------------------
// D-c: the per-pair proposal receipt reads and the base build's proposal seal.

/** Make the first per-pair seek through the base receipt (inside the prior reader's `seek`) throw `error`. */
function failPairSeek(error: unknown): Reach {
  const state = { fired: 0, calls: 0 };
  const original = synthesisProposals.openSynthesisProposalReceipt;
  vi.spyOn(synthesisProposals, 'openSynthesisProposalReceipt').mockImplementation((db, registry, schema) => {
    const receipt = original(db, registry, schema);
    if (!receipt) return receipt;
    const failing = (seek: typeof receipt.seek): typeof receipt.seek => (source, target) => {
      state.calls++;
      if (state.fired === 0) {
        state.fired++;
        throw error;
      }
      return seek(source, target);
    };
    return { ...receipt, seek: failing(receipt.seek), seekGoStructural: failing(receipt.seekGoStructural) };
  });
  return state;
}

/** Make the base receipt's first per-pair statement read (inside prepareSeek's closure) throw `error`. */
function failPairStatement(error: unknown): Reach {
  const state = { fired: 0, calls: 0 };
  const original = synthesisProposals.openSynthesisProposalReceipt;
  const bind = (target: object, property: string | symbol, receiver: unknown): unknown => {
    const value = Reflect.get(target, property, receiver) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  };
  vi.spyOn(synthesisProposals, 'openSynthesisProposalReceipt').mockImplementation((db, registry, schema) => {
    const failing = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'prepare') return bind(target, property, receiver);
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!/INDEXED BY sqlite_autoindex_synthesis_(proposals|go_structural)_1/.test(sql)) return statement;
          return new Proxy(statement, {
            get(inner, name, innerReceiver) {
              if (name !== 'iterate') return bind(inner, name, innerReceiver);
              return (...args: unknown[]) => {
                state.calls++;
                if (state.fired === 0) {
                  state.fired++;
                  throw error;
                }
                return Reflect.apply(inner.iterate, inner, args);
              };
            },
          });
        };
      },
    });
    return original(failing, registry, schema);
  });
  return state;
}

const PAIR_READS = [
  { read: 'pair seek', inject: failPairSeek, site: ['src/shared/replay-synthesis-proposals.ts', 'throw asUnreadableInput(error)'] },
  { read: 'pair statement', inject: failPairStatement, site: ['src/shared/synthesis-proposals.ts', 'throw asUnreadableInput(error)'] },
] as const satisfies readonly { read: string; inject: (error: unknown) => Reach; site: SiteAnchor }[];

const PAIR_ERRORS = [
  { error: 'a defect propagates', make: () => new TypeError('injected per-pair defect') },
  { error: 'a busy read refuses', make: realBusyError },
  { error: 'a schema error is damage', make: realSchemaError },
] as const;

const PAIR_ROWS = PAIR_READS.flatMap(read => PAIR_ERRORS.map(error => ({ label: `${read.read}: ${error.error}`, read, error })));

test('the per-pair table crosses each read with each error class', () => {
  expect(PAIR_ROWS).toHaveLength(6);
  expect(new Set(PAIR_ROWS.map(row => row.label)).size).toBe(PAIR_ROWS.length);
  for (const row of PAIR_ROWS) expect(row.label.length, row.label).toBeLessThanOrEqual(40);
});

linuxTest.each(PAIR_ROWS.map(row => [row.label, row] as const))('%s', async (_label, { read, error }) => {
  const context = await fixture('clean', 'go', 0);
  const injected = error.make(context.directory);
  const reach = read.inject(injected);
  const synced = await syncEdit(context);
  expect(reach.fired, 'the injected fault fired').toBe(1);
  if (error.error === 'a defect propagates') {
    expectDefect(synced, context, injected);
    expectExits(synced.lines, []);
    expect(synced.record).toMatchObject({ route: null, reason: null });
  } else if (error.error === 'a busy read refuses') {
    expectRefused(synced, context, /^needs-rebase: Sync refused \(unreadable-required-input\): database is locked$/);
    expectExits(synced.lines, [{ class: 'RetryOrRefuse', reason: 'unreadable-required-input', condition: 'unreadable-input', site: read.site }]);
    expect(synced.record).toMatchObject({ route: 'refused:unreadable-required-input', reason: 'unreadable-required-input' });
  } else {
    expectPublished(synced, context);
    expectExits(synced.lines, [{ class: 'IncompatibleOrDamaged', reason: 'damaged-sealed-schema', condition: 'verified-corruption', site: read.site }]);
    expect(synced.record).toMatchObject({ route: 'rebuild:damaged-sealed-schema', reason: 'damaged-sealed-schema' });
  }
}, 120_000);

linuxTest('a defect in the base build proposal seal fails the build', async () => {
  const { checkout, directory } = prepare('go', 0);
  const exits = path.join(directory, 'census');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  const defect = new TypeError('injected proposal seal defect');
  const reach = injectAt(resolutionDependencies, 'writeDerivedReads', /sealSynthesisProposals/, defect);
  const outcome = await buildBase(repo).then(manifest => ({ generation: manifest.generation }), (error: unknown) => ({ error }));
  expect(reach.fired, 'the injected fault fired').toBe(1);
  expect(outcome).toEqual({ error: defect });
  expect(newest(checkout.repoDir), 'no base was published').toBeNull();
  expect(census(exits), 'a base build is no sync exit').toEqual([]);
}, 120_000);
