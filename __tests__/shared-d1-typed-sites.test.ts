// D1 typed sites (R9 repair plan 1.3, the R2 table; PR b1, tax wave 5). Each
// row puts the fault that one refusal site checks into a real shared checkout,
// syncs once with a census directory and a sync record, and asserts what the
// sync left: every census line (class, reason, ruling 136 §5 condition and the
// site's file:line, found from the site's own source text), the record route
// (`rebuild:<reason>`, `refused:<reason>`, or `edit-shape-fallback`: the first
// exit decides) and whether the sync published or failed. The rows cover the
// typed sites that no other test reaches; a census line at the expected line
// is the proof that the row reached its site.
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
import * as overlayInputReceipt from '../src/shared/overlay-input-receipt';
import { BUNDLE_REFERENCE_ORDER_TABLES } from '../src/shared/replay-bundle-coordinates';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-dependency-schedule';
import { IncompatibleOrDamaged, RetryOrRefuse } from '../src/shared/replay-refusals';
import { BASE_SOURCE_PATHS } from '../src/shared/replay-source-order';
import * as replaySynthesisProposals from '../src/shared/replay-synthesis-proposals';
import * as snapshot from '../src/shared/snapshot';
import { generationDirectory, overlayPath } from '../src/shared/store';

const repo = 'github.com/example/d1-typed-sites';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const withCall = `${provider}\ndef new_action():\n    return 2\n`;
const quiet = 'def quiet():\n    return 1\n';
const thisFile = '__tests__/shared-d1-typed-sites.test.ts';
const repositoryRoot = path.resolve(__dirname, '..');
// Private names in the engine; each row that uses one first proves it exists.
const DEPENDENCY_SEAL = 'resolution_dependency_seal';
const RECEIPT_ROOT = 'shared_overlay_input_root_v1';
const RECEIPT_TABLE = 'overlay_input_receipt';
const REPLAY_INPUT_WITNESSES = 'shared_replay_input_witnesses';
const [ORDER_FILES, , , ORDER_RECEIPT] = BUNDLE_REFERENCE_ORDER_TABLES;
const directories: string[] = [];

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/**
 * - `clean`: base, init and an unchanged sync, so the overlay has no delta and
 *   the next edit replays from the base (`stageBasePredecessor`).
 * - `established`: then two new files and a keyed sync, so the next edit has a
 *   prior overlay with a delta, its input receipt and its dependency receipts.
 * - `no-references`: a base whose only file has no references.
 * The setup's own exits go to a census of their own, so strict mode does not throw in it.
 */
type FixtureKind = 'clean' | 'established' | 'no-references';

interface Fixture {
  checkout: SharedCheckout;
  generation: string;
  root: string;
  directory: string;
  /** The published base database. */
  base: string;
  /** The checkout's overlay database. */
  overlay: string;
}

async function fixture(kind: FixtureKind, background: number): Promise<Fixture> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d1-typed-sites-'));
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
  const files: Record<string, string> = kind === 'no-references' ? { 'quiet.py': quiet }
    : { 'reader.py': reader, [providerPath]: provider, 'go.mod': 'module example.com/background\n\ngo 1.22\n' };
  for (let i = 0; i < background; i++) {
    files[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  }
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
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
  if (kind === 'established') {
    readDatabase(overlay, db => {
      expect(hasTable(db, DEPENDENCY_COVERAGE), 'the established overlay has dependency coverage').toBe(true);
      expect(db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(RECEIPT_ROOT),
        'the established overlay has an input receipt root').toBeDefined();
    });
  }
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  return { checkout, generation, root, directory, base, overlay };
}

function hasTable(db: SqliteDatabase, name: string): boolean {
  return db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function readDatabase(file: string, read: (db: SqliteDatabase) => void): void {
  const { db } = createDatabase(file, { readOnly: true });
  try { read(db); } finally { db.close(); }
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

/** Run one statement and require that it changed `changes` rows (at least one when unset). */
function change(db: SqliteDatabase, sql: string, changes?: number): void {
  const written = Number(db.prepare(sql).run().changes);
  if (changes === undefined) expect(written, sql).toBeGreaterThan(0);
  else expect(written, sql).toBe(changes);
}

/**
 * Write a guarded table with its triggers dropped, then put them back from
 * their own SQL: the write leaves every guard and the seal row in place, so
 * only the check after the guard and seal checks can see it.
 */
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

/** Make the prior input receipt read (`prepareOverlayInputReceipt`) throw `error` once. */
function failReceiptRead(error: unknown): { fired: number } {
  const state = { fired: 0 };
  const original = overlayInputReceipt.prepareOverlayInputReceipt;
  vi.spyOn(overlayInputReceipt, 'prepareOverlayInputReceipt').mockImplementation((baseInputs, current, donor) => {
    const failing = donor && new Proxy(donor, {
      get(target, property, receiver) {
        if (property !== 'prepare') {
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (state.fired === 0 && /project_metadata|overlay_input_receipt/.test(sql)) {
            state.fired++;
            throw error;
          }
          return target.prepare(sql);
        };
      },
    });
    return original(baseInputs, current, failing);
  });
  return state;
}

/** A real filesystem error with `syscall` set: ENOENT reading a file that does not exist. */
function realMissingFile(directory: string): Error {
  try {
    fs.readFileSync(path.join(directory, 'absent-required-input'));
  } catch (error) {
    return error as Error;
  }
  throw new Error('reading an absent file did not fail');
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
  /** Ruling 136 §5 clause: receipt or engine format, verified corruption, unreadable required input; null for an edit shape. */
  condition: 'receipt-format' | 'verified-corruption' | 'unreadable-input' | null;
  site: SiteAnchor;
}

interface Row {
  /** The test title; at most 40 characters (vitest cuts longer interpolated titles). */
  label: string;
  fixture: FixtureKind;
  background: number;
  /** Put the fault in; returns a reach counter when the fault is an injected call. */
  fault(context: Fixture): { fired: number } | void;
  /** Every census line the faulted sync writes, in order. */
  exits: Exit[];
  /** The record route; null when the sync fails with no exit. */
  route: string | null;
  /** The sync publishes the base generation unless this says how it fails. */
  rejects?: {
    message: RegExp;
    /** The refusal class the thrown error is, or null for neither class. */
    refusal: 'IncompatibleOrDamaged' | null;
  };
}

const PATCH = 'src/shared/replay-dependency-patch.ts';
const RECEIPT = 'src/shared/overlay-input-receipt.ts';
const ORDER = 'src/shared/replay-bundle-coordinates.ts';
const PROOF = 'src/shared/replay-predecessor-proof.ts';
const RECEIPT_CATCH: SiteAnchor = [RECEIPT, "error instanceof SyntaxError ? new IncompatibleOrDamaged('damaged-overlay-input-receipt')"];

const receiptDamage = (label: string, write: (db: SqliteDatabase) => void, site: SiteAnchor): Row => ({
  label, fixture: 'established', background: 2,
  fault: ({ overlay }) => writeOverlay(overlay, write),
  exits: [{ class: 'IncompatibleOrDamaged', reason: 'damaged-overlay-input-receipt', condition: 'verified-corruption', site }],
  route: 'rebuild:damaged-overlay-input-receipt',
});

const ROWS: Row[] = [
  // replay-dependency-patch.ts, the R2 rows on the first keyed step from the base.
  {
    label: 'R2 base: unsupported producer version', fixture: 'clean', background: 0,
    fault: ({ base }) => writeBase(base, db => {
      expect(db.prepare('SELECT version FROM resolution_producer_version').all()).toEqual([{ version: 2 }]);
      db.exec(`DROP TABLE resolution_producer_version;
        CREATE TABLE resolution_producer_version (version INTEGER PRIMARY KEY);
        INSERT INTO resolution_producer_version VALUES (3)`);
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'missing-base-dependency-schedule', condition: 'receipt-format',
      site: [PATCH, "requireIntact(schedule, 'missing-base-dependency-schedule')"] }],
    route: 'rebuild:missing-base-dependency-schedule',
  },
  {
    label: 'R2 base: no source path receipt', fixture: 'clean', background: 0,
    fault: ({ base }) => writeBase(base, db => change(db, `DELETE FROM project_metadata WHERE key = '${BASE_SOURCE_PATHS}'`, 1)),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'missing-base-source-paths', condition: 'receipt-format',
      site: [PATCH, "requireIntact(baseSourcePaths, 'missing-base-source-paths')"] }],
    route: 'rebuild:missing-base-source-paths',
  },
  {
    label: 'R2 base: source order disagrees', fixture: 'clean', background: 2,
    fault: ({ base }) => writeBase(base, db => {
      const referenced = db.prepare('SELECT path FROM resolution_dependency_files ORDER BY first_raw').all();
      expect(referenced.length, 'the base has references in more than one file').toBeGreaterThan(1);
      const row = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(BASE_SOURCE_PATHS);
      const reversed = JSON.stringify([...JSON.parse(row.value as string) as string[]].reverse());
      expect(db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(reversed, BASE_SOURCE_PATHS).changes).toBe(1);
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'damaged-base-reference-population', condition: 'verified-corruption',
      site: [PATCH, "requireIntact(matchingBaseReferencePopulation(db, paths) !== undefined"] }],
    route: 'rebuild:damaged-base-reference-population',
  },
  {
    label: 'R2 base: no references (edit shape)', fixture: 'no-references', background: 0,
    fault: ({ base }) => readDatabase(base, db => {
      expect(hasTable(db, 'resolution_dependency_files'), 'the base has the dependency file table').toBe(true);
      expect(db.prepare('SELECT count(*) AS n FROM resolution_dependency_files').get().n).toBe(0);
    }),
    exits: [{ class: 'edit-shape', reason: 'empty-base-reference-population', condition: null,
      site: [PATCH, "noteEditShapeExit('empty-base-reference-population')"] }],
    route: 'edit-shape-fallback',
  },
  {
    label: 'R2 base: a sealed table is missing', fixture: 'clean', background: 0,
    fault: ({ base }) => writeBase(base, db => db.exec('DROP TABLE resolution_dependency_files')),
    // A table missing from the base is an older base layout (incompatible-base-schema, U1).
    exits: [
      { class: 'IncompatibleOrDamaged', reason: 'incompatible-base-schema', condition: 'receipt-format',
        site: [PATCH, 'throw asUnreadableInput(error)', 'function stageBasePredecessor'] },
      { class: 'IncompatibleOrDamaged', reason: 'incompatible-base-schema', condition: 'receipt-format',
        site: ['src/shared/replay.ts', 'const typed = asUnreadableInput(error)'] },
    ],
    // The exit is typed and recorded; the rebuild then reads the same damaged base, so the
    // sync refuses with needs-rebase (B1Lead decision D-a; shared-d1-routes.test.ts).
    route: 'rebuild:incompatible-base-schema',
    rejects: { message: /^needs-rebase: The base cannot be rebuilt from \(incompatible-base-schema\): no such table: base\.resolution_dependency_files$/,
      refusal: null },
  },
  {
    // `:104` at d35bbcf9: a missing authorized scan is an invariant failure (M5), no route.
    label: 'R2 invariant: no authorized scan', fixture: 'established', background: 2,
    fault: () => {
      const state = { fired: 0 };
      const original = snapshot.authorizedSourceScan;
      vi.spyOn(snapshot, 'authorizedSourceScan').mockImplementation((root, inputs) => {
        if (state.fired === 0 && /tryDependencyPatch/.test(new Error().stack ?? '')) {
          state.fired++;
          return undefined;
        }
        return original(root, inputs);
      });
      return state;
    },
    exits: [],
    route: null,
    rejects: { message: /^Keyed replay has no source scan authorized for its verification inputs$/, refusal: null },
  },
  // overlay-input-receipt.ts: the prior overlay's input receipt.
  receiptDamage('receipt: payload row missing', db => withoutGuards(db, RECEIPT_TABLE,
    () => change(db, `DELETE FROM ${RECEIPT_TABLE}`)), [RECEIPT, "requireIntact(typeof value === 'string'", 'function readPayload']),
  receiptDamage('receipt: payload not a triple', db => withoutGuards(db, RECEIPT_TABLE,
    () => change(db, `UPDATE ${RECEIPT_TABLE} SET payload = '[1]'`)), [RECEIPT, 'requireIntact(Array.isArray(row) && row.length === 3']),
  receiptDamage('receipt: payload digest mismatch', db => withoutGuards(db, RECEIPT_TABLE,
    () => change(db, `UPDATE ${RECEIPT_TABLE} SET payload = '["",null,[]]'`)), [RECEIPT, "requireIntact(typeof prefix === 'string'"]),
  receiptDamage('receipt: root missing', db => change(db, `DELETE FROM project_metadata WHERE key = '${RECEIPT_ROOT}'`, 1),
    [RECEIPT, "requireIntact(typeof value === 'string'", 'function readPrior']),
  receiptDamage('receipt: root not a branch', db => change(db,
    `UPDATE project_metadata SET value = '["x","y"]' WHERE key = '${RECEIPT_ROOT}'`, 1), [RECEIPT, "requireIntact(isBranch(root) && root[0] === ''"]),
  receiptDamage('receipt: root not JSON (SyntaxError)', db => change(db,
    `UPDATE project_metadata SET value = '{' WHERE key = '${RECEIPT_ROOT}'`, 1), RECEIPT_CATCH),
  {
    label: 'receipt: table missing', fixture: 'established', background: 2,
    fault: ({ overlay }) => writeOverlay(overlay, db => {
      expect(hasTable(db, RECEIPT_TABLE)).toBe(true);
      db.exec(`DROP TABLE ${RECEIPT_TABLE}`);
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'damaged-sealed-schema', condition: 'verified-corruption', site: RECEIPT_CATCH }],
    route: 'rebuild:damaged-sealed-schema',
  },
  {
    label: 'receipt: a file read fails (refused)', fixture: 'established', background: 2,
    fault: ({ directory }) => failReceiptRead(realMissingFile(directory)),
    exits: [{ class: 'RetryOrRefuse', reason: 'unreadable-required-input', condition: 'unreadable-input', site: RECEIPT_CATCH }],
    route: 'refused:unreadable-required-input',
    rejects: { message: /needs-rebase: Sync refused \(unreadable-required-input\): ENOENT/, refusal: null },
  },
  // init.ts: the prior overlay's resolver input witnesses.
  {
    label: 'init: replay input witnesses missing', fixture: 'established', background: 2,
    fault: ({ overlay }) => writeOverlay(overlay, db =>
      change(db, `DELETE FROM project_metadata WHERE key = '${REPLAY_INPUT_WITNESSES}'`, 1)),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'missing-replay-input-witnesses', condition: 'receipt-format',
      site: ['src/shared/init.ts', "new IncompatibleOrDamaged('missing-replay-input-witnesses')"] }],
    route: 'rebuild:missing-replay-input-witnesses',
  },
  // replay-bundle-coordinates.ts: the prior overlay's bundle order receipt.
  {
    // Every open of the published overlay (attachBase, openPublishedReplayLogicalOrder) checks this
    // receipt first; the sync's open sink routes it and rebuilds (B1Lead decision D-b).
    label: 'bundle order: a table is missing', fixture: 'established', background: 2,
    fault: ({ overlay }) => writeOverlay(overlay, db => {
      expect(hasTable(db, ORDER_RECEIPT), 'the established overlay has a bundle order receipt').toBe(true);
      db.exec(`DROP TABLE ${ORDER_FILES}`);
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'incomplete-bundle-reference-order', condition: 'verified-corruption',
      site: [ORDER, 'requireIntact(BUNDLE_REFERENCE_ORDER_TABLES.every('] }],
    route: 'rebuild:incomplete-bundle-reference-order',
  },
  {
    // The open reads the receipt with its own batch size; the keyed route compares it with the engine's.
    label: 'bundle order: another batch size', fixture: 'established', background: 2,
    fault: ({ overlay }) => writeOverlay(overlay, db => {
      withoutGuards(db, ORDER_RECEIPT, () => change(db, `UPDATE ${ORDER_RECEIPT} SET batchSize = batchSize + 1`, 1));
      expect(db.prepare(`SELECT 1 FROM ${DEPENDENCY_SEAL} WHERE version = 1`).get(), 'the seal row stays').toBeDefined();
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'incompatible-bundle-reference-order', condition: 'receipt-format',
      site: [ORDER, 'requireIntact(receipt?.version === 1'] }],
    route: 'rebuild:incompatible-bundle-reference-order',
  },
  // replay-predecessor-proof.ts (part a's module): sites no part a test reaches.
  {
    label: 'proof: base receipt unsealed', fixture: 'established', background: 2,
    fault: ({ base }) => writeBase(base, db => change(db, `DELETE FROM ${DEPENDENCY_SEAL}`, 1)),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'damaged-dependency-receipt', condition: 'verified-corruption',
      site: [PROOF, "requireIntact(dependencyReceipt(db, 'base') === 'sealed'"] }],
    route: 'rebuild:damaged-dependency-receipt',
  },
  {
    label: 'proof: coverage row missing', fixture: 'established', background: 2,
    fault: ({ overlay }) => writeOverlay(overlay, db => {
      withoutGuards(db, DEPENDENCY_COVERAGE, () => change(db, `DELETE FROM ${DEPENDENCY_COVERAGE} WHERE version = 1`, 1));
      expect(db.prepare(`SELECT 1 FROM ${DEPENDENCY_SEAL} WHERE version = 1`).get(), 'the seal row stays').toBeDefined();
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'damaged-prior-dependency-receipt', condition: 'verified-corruption',
      site: [PROOF, "requireIntact(row, 'damaged-prior-dependency-receipt')"] }],
    route: 'rebuild:damaged-prior-dependency-receipt',
  },
  {
    label: 'proof: unrecorded source paths', fixture: 'established', background: 2,
    fault: ({ overlay }) => writeOverlay(overlay, db => {
      // A row written before source paths were recorded (no column) proves an order only if it is the checkout's.
      db.exec(`ALTER TABLE ${DEPENDENCY_COVERAGE} DROP COLUMN source_paths`);
      withoutGuards(db, DEPENDENCY_COVERAGE, () => change(db,
        `UPDATE ${DEPENDENCY_COVERAGE} SET source_order = 'another order' WHERE version = 1`, 1));
      expect(db.prepare(`SELECT 1 FROM ${DEPENDENCY_SEAL} WHERE version = 1`).get(), 'the seal row stays').toBeDefined();
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'unrecorded-predecessor-source-paths', condition: 'receipt-format',
      site: [PROOF, "requireIntact(row.source_order === dependencySourceOrder(current)"] }],
    route: 'rebuild:unrecorded-predecessor-source-paths',
  },
  // replay.ts: the old builder's base receipt check. Only an edit-shape exit
  // before the prior proof lets the old builder run, so that exit decides the route.
  {
    label: 'old builder: base receipt unsealed', fixture: 'established', background: 2,
    fault: ({ base, overlay }) => {
      writeBase(base, db => change(db, `DELETE FROM ${DEPENDENCY_SEAL}`, 1));
      writeOverlay(overlay, db => db.exec(`DROP TABLE ${DEPENDENCY_COVERAGE}`));
    },
    exits: [
      { class: 'edit-shape', reason: 'unproved-prior-overlay', condition: null, site: [PATCH, "noteEditShapeExit('unproved-prior-overlay')"] },
      { class: 'IncompatibleOrDamaged', reason: 'damaged-dependency-receipt', condition: 'verified-corruption',
        site: ['src/shared/replay.ts', "throw new IncompatibleOrDamaged('damaged-dependency-receipt')"] },
    ],
    route: 'edit-shape-fallback',
  },
];

test('the typed-site table has one row per reachable site', () => {
  expect(ROWS).toHaveLength(21);
  expect(new Set(ROWS.map(row => row.label)).size).toBe(ROWS.length);
  for (const row of ROWS) expect(row.label.length, row.label).toBeLessThanOrEqual(40);
});

test.runIf(process.platform === 'linux').each(ROWS.map(row => [row.label, row] as const))('%s', async (_label, row) => {
  const context = await fixture(row.fixture, row.background);
  const { checkout, generation, root, directory } = context;
  const exits = path.join(directory, 'census');
  const record = path.join(directory, 'record.json');
  const reach = row.fault(context);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  if (row.fixture === 'no-references') fs.writeFileSync(path.join(root, 'quiet.py'), `${quiet}\ndef louder():\n    return 2\n`);
  else fs.writeFileSync(path.join(root, providerPath), withCall);
  const result = await syncShared(checkout).then(value => ({ value }), (error: unknown) => ({ error }));
  if (reach) expect(reach.fired, 'the injected fault fired').toBe(1);

  if (row.rejects) {
    const { message, refusal } = row.rejects;
    if (!('error' in result)) throw new Error(`the sync published ${result.value}; expected ${message}`);
    const { error } = result;
    if (!(error instanceof Error)) throw new Error(`the sync failed with a non-Error: ${String(error)}`);
    expect(error.message).toMatch(message);
    expect(error instanceof IncompatibleOrDamaged, 'IncompatibleOrDamaged').toBe(refusal === 'IncompatibleOrDamaged');
    expect(error instanceof RetryOrRefuse, 'RetryOrRefuse').toBe(false);
  } else {
    if ('error' in result) throw result.error;
    expect(result.value).toBe(generation);
  }

  const lines = census(exits);
  expect(lines.map(({ class: kind, reason, condition, site }) => ({ class: kind, reason, condition, site })))
    .toEqual(row.exits.map(exit => ({ class: exit.class, reason: exit.reason, condition: exit.condition, site: siteOf(exit.site) })));
  for (const line of lines) {
    expect(line).toMatchObject({ version: 1, testFile: thisFile, testName: expect.getState().currentTestName,
      pid: process.pid, inSharedSync: true });
  }
  expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({
    route: row.route, reason: row.route === null ? null : row.exits[0]!.reason });
}, 120_000);

// ---------------------------------------------------------------------------
// The sinks that feed replay-bundle-synthesis.ts `unproved-synthesis-proposal-receipt`
// (openSynthesisProposalReceipt and openPriorSynthesisProposals return undefined
// when the base's proposal receipt has another format). A read that fails there
// is not a format: a busy read refuses the sync, and any other error is a defect
// that propagates unchanged (M5), never typed as an incompatible receipt.

/** Make the first read of the base's proposal receipt header throw `error`, inside the readers' own catch. */
function failProposalReceiptRead(error: unknown): { fired: number } {
  const state = { fired: 0 };
  const original = replaySynthesisProposals.openPriorSynthesisProposals;
  vi.spyOn(replaySynthesisProposals, 'openPriorSynthesisProposals').mockImplementation((db, registry) => {
    const failing = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'prepare') {
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (state.fired === 0 && /synthesis_proposal_receipt/.test(sql)) {
            state.fired++;
            throw error;
          }
          return target.prepare(sql);
        };
      },
    });
    return original(failing, registry);
  });
  return state;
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

test.runIf(process.platform === 'linux')('a TypeError reading the proposal receipt propagates', async () => {
  const { checkout, root, directory } = await fixture('established', 2);
  const exits = path.join(directory, 'census');
  const record = path.join(directory, 'record.json');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  const defect = new TypeError('injected proposal receipt defect');
  const injected = failProposalReceiptRead(defect);
  fs.writeFileSync(path.join(root, providerPath), withCall);
  await expect(syncShared(checkout)).rejects.toBe(defect);
  expect(injected.fired, 'the injected fault fired').toBe(1);
  expect(census(exits), 'a defect is no exit').toEqual([]);
  expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({ route: null, reason: null });
}, 120_000);

test.runIf(process.platform === 'linux')('a busy proposal receipt read refuses the sync', async () => {
  const { checkout, root, directory, overlay } = await fixture('established', 2);
  const exits = path.join(directory, 'census');
  const record = path.join(directory, 'record.json');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  const before = fs.statSync(overlay).ino;
  const injected = failProposalReceiptRead(realBusyError(directory));
  fs.writeFileSync(path.join(root, providerPath), withCall);
  await expect(syncShared(checkout)).rejects.toThrow(/needs-rebase: Sync refused \(unreadable-required-input\)/);
  expect(injected.fired, 'the injected fault fired').toBe(1);
  expect(fs.statSync(overlay).ino, 'nothing was published over the overlay').toBe(before);
  expect(census(exits).map(({ class: kind, reason, condition, site }) => ({ class: kind, reason, condition, site }))).toEqual([{
    class: 'RetryOrRefuse', reason: 'unreadable-required-input', condition: 'unreadable-input',
    site: siteOf(['src/shared/synthesis-proposals.ts', 'const typed = asUnreadableInput(error)', 'export function openSynthesisProposalReceipt']),
  }]);
  expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({
    route: 'refused:unreadable-required-input', reason: 'unreadable-required-input' });
}, 120_000);
