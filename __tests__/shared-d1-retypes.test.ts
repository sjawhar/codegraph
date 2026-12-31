// D1 retypes (R9 repair plan 1.3; PR b1, tax wave 6). The classification
// review (d1-classify.md section 1, B1Lead's decisions in tax6.md) found
// refusal sites that check the immutable base, a stored receipt or the base
// file, not the edit, so ruling 136 §5 gives each a typed class, and defect
// checks that no edit can fail, which become plain `Error` invariants.
//
// Each retype row puts the fault its site checks into a real shared checkout,
// syncs once with a census directory and a sync record, and asserts every
// census line (class, reason, §5 condition, the site's file:line found from
// its own source text), the record route (the first exit decides) and how the
// sync ended. A census line at the expected line proves the row reached its
// site. Where an earlier check of the same predicate refuses every data fault
// first, the row injects the read result at the site (named in its comment).
// Each defect row injects the impossible state and asserts that a plain
// `Error`, not a refusal, propagates with no exit.
//
// Sites with no row (see the report tax6-taxretype.md for the evidence):
// - replay-reference-order.ts `Sealed reference prefix exceeds its batch bound`:
//   with batch size 5000 a tail past 2 * 4999 needs a phase of more than one
//   batch, a base of over 5000 references.
// - replay-bundle-coordinates.ts `missing-base-framework-reference` (defect):
//   `base.framework(id)` returns a row or throws first.
// - replay-bundle-coordinates.ts `write-to-predecessor-reference-order`
//   (defect): no code writes to the read-only predecessor view.
// - replay-predecessor-proof.ts `unproved-predecessor-raw-files` (defect): the
//   proof that runs first requires a seal trigger on `raw_files`.
// - replay-reference-order.ts `Unsealed base framework reference order` and
//   `Missing base framework reference order posting`: only a base with React
//   router tables has framework references, and on it no sync reads the base
//   framework order. The keyed route exits first at replay-predecessor-proof.ts
//   `unproved-post-extract-reference-delta`, and the exact replay publishes no
//   bundle order receipt (probe b1-tax6-taxretype-probe-green2), so neither the
//   plan nor the overlay's open reaches these checks.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { GO_PATCH_PROOF } from '../src/shared/go-overlay-patch-proof';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as baseSchedule from '../src/shared/replay-base-schedule';
import * as bundleCoordinates from '../src/shared/replay-bundle-coordinates';
import * as dependencyPatch from '../src/shared/replay-dependency-patch';
import * as referenceOrder from '../src/shared/replay-reference-order';
import { IncompatibleOrDamaged, RetryOrRefuse } from '../src/shared/replay-refusals';
import { BASE_SOURCE_PATHS } from '../src/shared/replay-source-order';
import * as resolutionDependencies from '../src/shared/resolution-dependencies';
import { generationDirectory, overlayPath, SharedIndexError } from '../src/shared/store';

const repo = 'github.com/example/d1-retypes';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const withCall = `${provider}\ndef new_action():\n    return 2\n`;
const readerEdit = `${reader}\ndef read_again():\n    return changing_provider.existing_action()\n`;
const thisFile = '__tests__/shared-d1-retypes.test.ts';
const repositoryRoot = path.resolve(__dirname, '..');
const { DEPENDENCY_POSTINGS, HIERARCHY_VISIBILITY_KIND } = resolutionDependencies;
const [, , , ORDER_RECEIPT] = bundleCoordinates.BUNDLE_REFERENCE_ORDER_TABLES;
// Private names in the engine; each row that uses one first proves it exists.
const DEPENDENCY_SEAL = 'resolution_dependency_seal';
const DEPENDENCY_SCHEDULE = 'resolution_dependency_schedule';
const DEPENDENCY_BATCHES = 'resolution_dependency_batches';
const DEPENDENCY_FILES = 'resolution_dependency_files';
const PRODUCERS = 'resolution_reference_producers';
const FILE_COUNTS = 'raw_reference_file_counts';
const BUNDLE_INDEX = 'raw_unresolved_refs_file';
const directories: string[] = [];

const goFiles = {
  'go.mod': 'module example.com/affected\n\ngo 1.22\n',
  'reader.go': 'package affected\nfunc reader() { editedTarget() }\n',
  'background.go': 'package affected\nfunc background() {\n  absentBackground0()\n}\n',
};
const goProvider = 'package affected\nfunc editedTarget() {}\n';

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/**
 * - `clean`: base, init and an unchanged sync: the next edit replays from the base.
 * - `established`: then two new files and a keyed sync: the next edit has a
 *   prior overlay with its receipts and a bundle order.
 * - `go-donor`: a plain Go base whose first edit (one added file) the old
 *   builder publishes with a Go patch donor proof, so the next sync can try
 *   the Go patch. Only the affected execution writes the batch receipt that
 *   proof needs, and with a base schedule it falls back
 *   (`missing-base-batch-proof`, probe b1-tax6-taxretype-probe-green3). So the
 *   setup deletes the base's schedule row, its seal kept (as
 *   shared-affected-execution.test.ts deletes it), and skips the keyed route
 *   once: there a missing base schedule is IncompatibleOrDamaged, and the
 *   exact rebuild it forces seals no donor.
 * The setup's own exits go to a census of their own, so strict mode does not throw in it.
 */
type FixtureKind = 'clean' | 'established' | 'go-donor';

interface Fixture {
  checkout: SharedCheckout;
  generation: string;
  root: string;
  directory: string;
  base: string;
  overlay: string;
}

async function fixture(kind: FixtureKind, background: number): Promise<Fixture> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d1-retypes-'));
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
  const python = { 'reader.py': reader, [providerPath]: provider, 'go.mod': 'module example.com/background\n\ngo 1.22\n' };
  const files: Record<string, string> = kind === 'go-donor' ? { ...goFiles } : python;
  for (let i = 0; i < background; i++) {
    files[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  }
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  if (kind === 'go-donor') {
    writeBase(base, db => withoutTriggers(db, DEPENDENCY_SCHEDULE, () => change(db, `DELETE FROM ${DEPENDENCY_SCHEDULE}`, 1)));
  }
  expect(await initShared(checkout)).toBe(generation);
  if (kind === 'established') {
    for (let i = 0; i < background; i++) {
      fs.writeFileSync(path.join(root, `established${i}.go`), `package background\nfunc unrelatedTarget${i}() {}\n`);
    }
  }
  let skipped: { fired: number } | undefined;
  if (kind === 'go-donor') {
    fs.writeFileSync(path.join(root, 'provider.go'), goProvider);
    skipped = skipKeyedRoute();
  }
  expect(await syncShared(checkout)).toBe(generation);
  if (skipped) {
    expect(skipped.fired, 'the setup skipped the keyed route').toBe(1);
    vi.mocked(dependencyPatch.tryDependencyPatch).mockRestore();
  }
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  const setupExits = JSON.stringify(census(path.join(directory, 'setup-census')).map(line => [line.class, line.reason, line.site]));
  const overlay = overlayPath(checkout);
  if (kind === 'established') {
    readDatabase(overlay, db => expect(hasTable(db, ORDER_RECEIPT), `the overlay has a bundle order receipt; setup exits ${setupExits}`).toBe(true));
  }
  if (kind === 'go-donor') {
    readDatabase(overlay, db => expect(hasTable(db, GO_PATCH_PROOF), `the overlay has a Go patch donor proof; setup exits ${setupExits}`).toBe(true));
  }
  return { checkout, generation, root, directory, base, overlay };
}

function hasTable(db: SqliteDatabase, name: string): boolean {
  return db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function readDatabase(file: string, read: (db: SqliteDatabase) => void): void {
  const { db } = createDatabase(file, { readOnly: true });
  try { read(db); } finally { db.close(); }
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
 * Write a table with its triggers dropped, then put them back from their own
 * SQL: the base keeps its schedule row and its dependency seal row, so only a
 * check of the rows themselves can see the write.
 */
function withoutTriggers(db: SqliteDatabase, table: string, write: () => void): void {
  const triggers = db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`)
    .all(table) as { name: string; sql: string }[];
  db.transaction(() => {
    for (const { name } of triggers) db.exec(`DROP TRIGGER main."${name.replaceAll('"', '""')}"`);
    write();
    for (const { sql } of triggers) db.exec(sql);
  })();
  const after = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`).get(table);
  expect(after.n, `${table} triggers restored`).toBe(triggers.length);
}

/** Damage the base's sealed reference schedule; its schedule row and seal row stay. */
function damageSchedule(table: string, sql: string, changes?: number) {
  return ({ base }: Fixture) => writeBase(base, db => {
    withoutTriggers(db, table, () => change(db, sql, changes));
    expect(db.prepare(`SELECT count(*) AS n FROM ${DEPENDENCY_SCHEDULE}`).get().n, 'the schedule row stays').toBe(1);
    expect(db.prepare(`SELECT 1 FROM ${DEPENDENCY_SEAL} WHERE version = 1`).get(), 'the seal row stays').toBeDefined();
  });
}

/** The function on the stack just below the spied call, by name and file. */
function calledFrom(name: string, file: string): RegExp {
  return new RegExp(`\\b${name} \\([^)]*${file.replaceAll('.', '\\.')}:\\d+`);
}

/** Make `owner[name]` return `value` once, on the first call that `when` accepts; every other call runs the original. */
function injectReturn<T extends object>(owner: T, name: string, value: unknown,
  when: (stack: string, args: unknown[]) => boolean): { fired: number } {
  const state = { fired: 0 };
  const methods = owner as Record<string, (...args: unknown[]) => unknown>;
  const original = methods[name]!;
  vi.spyOn(methods, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (state.fired === 0 && when(new Error().stack ?? '', args)) {
      state.fired++;
      return value;
    }
    return original.apply(this, args);
  });
  return state;
}

/** The keyed route returns without a patch once, as an edit-shape exit does, so the old builder runs. */
function skipKeyedRoute(): { fired: number } {
  const state = { fired: 0 };
  vi.spyOn(dependencyPatch, 'tryDependencyPatch').mockImplementation(async () => {
    state.fired++;
    return undefined;
  });
  return state;
}

/**
 * Make the SQLite adapter's `prepare(sql)` return a statement whose `get()`
 * reports `journal_mode` (`mode`) once, for the first call with this exact
 * text from a stack that `when` accepts: a private database whose journal
 * did not settle.
 */
function unsettledJournal(sql: string, when: (stack: string) => boolean): { fired: number } {
  const state = { fired: 0 };
  const probe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d1-retypes-probe-')), 'probe.db');
  directories.push(path.dirname(probe));
  const { db } = createDatabase(probe);
  const adapter = Object.getPrototypeOf(db) as { prepare(this: SqliteDatabase, text: string): unknown };
  db.close();
  const original = adapter.prepare;
  vi.spyOn(adapter, 'prepare').mockImplementation(function (this: SqliteDatabase, text: string) {
    if (state.fired === 0 && text === sql && when(new Error().stack ?? '')) {
      state.fired++;
      return { get: () => ({ journal_mode: 'wal' }), all: () => [{ journal_mode: 'wal' }], run: () => ({ changes: 0 }) };
    }
    return original.call(this, text);
  });
  return state;
}

/** Both injections fired once. */
function both(a: { fired: number }, b: { fired: number }): { readonly fired: number } {
  return { get fired() { return a.fired === 1 && b.fired === 1 ? 1 : a.fired + b.fired * 10; } };
}

/** [file, text on the site's line, text of a line before it when the site's text is not unique]. */
type SiteAnchor = readonly [file: string, text: string, after?: string];

/** The site's file:line, or a description of the anchor problem (compared, never thrown, so a diff shows every line). */
function siteOf([file, text, after]: SiteAnchor): string {
  const lines = fs.readFileSync(path.join(repositoryRoot, file), 'utf8').split('\n');
  const find = (needle: string, from: number) => lines.flatMap((line, i) => i >= from && line.includes(needle) ? [i] : []);
  let from = 0;
  if (after !== undefined) {
    const starts = find(after, 0);
    if (starts.length !== 1) return `${file}: anchor "${after}" matched ${starts.length} lines`;
    from = starts[0]!;
  }
  const matches = find(text, from);
  if (after === undefined && matches.length !== 1) return `${file}: anchor "${text}" matched ${matches.length} lines`;
  if (!matches.length) return `${file}: no "${text}" after "${after}"`;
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
  /** Ruling 136 §5 condition; null for an edit shape. */
  condition: 'engine-format' | 'receipt-format' | 'verified-corruption' | 'concurrent-change' | null;
  site: SiteAnchor;
}

type Edit = 'provider' | 'reader' | 'go-rename';

interface Row {
  /** The test title; at most 40 characters (vitest cuts longer interpolated titles). */
  label: string;
  /** The d1-sites row (file:line at e8a5ac11) this row reaches. */
  site: string;
  fixture: FixtureKind;
  background: number;
  edit: Edit;
  /** Put the fault in; returns a reach counter when the fault is an injected call. */
  fault(context: Fixture): { readonly fired: number } | void;
  /** Every census line the faulted sync writes, in order. */
  exits: Exit[];
  /** The record route; null when the sync fails with no exit. */
  route: string | null;
  /** The sync publishes the base generation unless this says how it fails. */
  rejects?: {
    message: RegExp;
    /**
     * The refusal class the thrown error is; `Error` for a plain Error (a defect), null for another error;
     * `needs-rebase` for B1Lead decision D-a's refusal: a SharedIndexError in state needs-rebase whose cause
     * is the IncompatibleOrDamaged refusal the rebuild from the base raised.
     */
    kind: 'IncompatibleOrDamaged' | 'Error' | 'needs-rebase' | null;
    /** The site that raised the refusal (D-a: the refusal's cause) and a function on its stack. */
    raisedAt?: { site: SiteAnchor; caller: string };
    /** Nothing was published over the overlay. */
    keepsOverlay?: boolean;
  };
}

const PATCH = 'src/shared/replay-dependency-patch.ts';
const GO_PATCH = 'src/shared/replay-patch.ts';
const ORDER = 'src/shared/replay-bundle-coordinates.ts';
const REFERENCE_ORDER = 'src/shared/replay-reference-order.ts';
const SOURCE_ORDER = 'src/shared/replay-source-order.ts';
const VISIBILITY = 'src/shared/replay-hierarchy-visibility.ts';
const FEED = 'src/shared/replay-dependency-feed.ts';
const PROOF = 'src/shared/replay-predecessor-proof.ts';
const SCHEDULE_REASON = 'damaged-base-reference-schedule';
const SOURCE_SITE: SiteAnchor = [SOURCE_ORDER, "Array.isArray(paths) && paths.every(file => typeof file === 'string') &&"];

/** The rebuild's seed does not read this part of the schedule, so the rebuild publishes. */
const rebuildPublishes = (row: Row): Row => ({ ...row, rejects: undefined });

/**
 * D-a's refusal when the rebuild from the base reads the damage the keyed route left on: needs-rebase, nothing
 * published, the cause raised at the same site. The rebuild reached the same check, so it is the same exit: the
 * census has one line for it (the keyed route's sink), not a second from the rebuild's.
 */
const rebuildRefuses = (reason: string, site: SiteAnchor, caller: string): NonNullable<Row['rejects']> => ({
  message: new RegExp(`^needs-rebase: The base cannot be rebuilt from \\(${reason}\\)$`), kind: 'needs-rebase',
  raisedAt: { site, caller }, keepsOverlay: true,
});

/** A base reference schedule row: the keyed route refuses it, and the rebuild from the base reads the same damage. */
const scheduleRow = (label: string, site: string, anchor: SiteAnchor, fault: Row['fault'], edit: Edit = 'provider',
  background = 2): Row => ({
  label, site, fixture: 'clean', background, edit, fault,
  exits: [{ class: 'IncompatibleOrDamaged', reason: SCHEDULE_REASON, condition: 'verified-corruption', site: anchor }],
  route: `rebuild:${SCHEDULE_REASON}`,
  rejects: rebuildRefuses(SCHEDULE_REASON, anchor, 'seedBundleOrder'),
});

const sourcePathsRow = (label: string, value: (paths: string[]) => string): Row => ({
  label, site: 'replay-source-order.ts:13', fixture: 'clean', background: 0, edit: 'provider',
  fault: ({ base }) => writeBase(base, db => {
    const row = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(BASE_SOURCE_PATHS);
    const paths = JSON.parse(row.value as string) as string[];
    expect(paths.length, 'the base records its source paths').toBeGreaterThan(0);
    expect(db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(value(paths), BASE_SOURCE_PATHS).changes).toBe(1);
  }),
  exits: [{ class: 'IncompatibleOrDamaged', reason: 'invalid-source-order-receipt', condition: 'verified-corruption', site: SOURCE_SITE }],
  route: 'rebuild:invalid-source-order-receipt',
  rejects: rebuildRefuses('invalid-source-order-receipt', SOURCE_SITE, 'readBaseSourcePaths'),
});

const feedRow = (label: string, site: string, reason: 'missing-base-dependency-schedule' | 'damaged-dependency-receipt' |
  'damaged-prior-dependency-receipt', condition: Exit['condition'], anchor: SiteAnchor, inject: () => { fired: number }): Row => ({
  label, site, fixture: 'established', background: 2, edit: 'provider',
  // The proof and the keyed route check the same predicate first; the old builder's feed is reached by skipping the keyed route.
  fault: () => both(skipKeyedRoute(), inject()),
  exits: [{ class: 'IncompatibleOrDamaged', reason, condition, site: anchor }],
  route: `rebuild:${reason}`,
});

const defectRow = (label: string, site: string, fixture: FixtureKind, edit: Edit, fault: Row['fault'], message: RegExp): Row => ({
  label, site, fixture, background: fixture === 'go-donor' ? 0 : 2, edit, fault, exits: [], route: null,
  rejects: { message, kind: 'Error' },
});

const inFeed = (name: string) => calledFrom(name, 'replay-dependency-feed.ts');
const inValidate = calledFrom('validate', 'replay-dependency-patch.ts');

const ROWS: Row[] = [
  // replay-bundle-coordinates.ts: the keyed plan's base order. Every data fault that empties the schedule
  // receipt is refused first (from the base by the R2 check, in place by the overlay's open), so inject it.
  {
    label: 'order: plan has no base schedule', site: 'replay-bundle-coordinates.ts:279', fixture: 'established', background: 2,
    edit: 'provider',
    fault: () => injectReturn(referenceOrder, 'openBaseReferenceOrder', undefined,
      stack => calledFrom('bundleCoordinates', 'replay-bundle-coordinates.ts').test(stack)),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'missing-base-dependency-schedule', condition: 'receipt-format',
      site: [ORDER, "(base, 'missing-", 'export function bundleCoordinates'] }],
    route: 'rebuild:missing-base-dependency-schedule',
  },
  // replay-dependency-patch.ts: every shared base build creates the raw reference bundle index.
  {
    label: 'patch: base lacks bundle index', site: 'replay-dependency-patch.ts:181', fixture: 'clean', background: 0,
    edit: 'provider',
    fault: ({ base }) => writeBase(base, db => {
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(BUNDLE_INDEX)).toBeDefined();
      db.exec(`DROP INDEX ${BUNDLE_INDEX}`);
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'missing-base-reference-bundle-index', condition: 'engine-format',
      site: [PATCH, "hasBaseReferenceBundleIndex(db), 'missing-base-reference-bundle-index'"] }],
    route: 'rebuild:missing-base-reference-bundle-index',
  },
  // replay-hierarchy-visibility.ts: the base resolution seals this marker posting before the dependency seal.
  {
    label: 'visibility: no marker posting', site: 'replay-hierarchy-visibility.ts:128', fixture: 'established', background: 2,
    edit: 'provider',
    fault: ({ base }) => writeBase(base, db => {
      withoutTriggers(db, DEPENDENCY_POSTINGS, () => change(db, `DELETE FROM ${DEPENDENCY_POSTINGS}
        WHERE kind = '${HIERARCHY_VISIBILITY_KIND}' AND key = '1' AND producer = 0`, 1));
      expect(db.prepare(`SELECT 1 FROM ${DEPENDENCY_SEAL} WHERE version = 1`).get(), 'the seal row stays').toBeDefined();
    }),
    exits: [{ class: 'IncompatibleOrDamaged', reason: 'missing-hierarchy-visibility-receipt', condition: 'receipt-format',
      site: [VISIBILITY, 'FROM base.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ? AND producer = 0', 'export function planHierarchyVisibility'] }],
    route: 'rebuild:missing-hierarchy-visibility-receipt',
  },
  // replay-source-order.ts: the base's source-path receipt is JSON of a duplicate-free list.
  sourcePathsRow('source paths: a path twice', paths => JSON.stringify([...paths, paths[0]])),
  sourcePathsRow('source paths: not JSON', () => '['),
  // replay-reference-order.ts: the base's sealed reference schedule.
  scheduleRow('schedule: extraction extent', 'replay-reference-order.ts:123',
    [REFERENCE_ORDER, 'size(raw) && raw <= population && (!last ||'],
    damageSchedule('raw_unresolved_refs', 'UPDATE raw_unresolved_refs SET id = id + 1000 WHERE rowid = (SELECT max(rowid) FROM raw_unresolved_refs)', 1)),
  scheduleRow('schedule: batch extent', 'replay-reference-order.ts:207',
    [REFERENCE_ORDER, 'size(endBatch) && endBatch <= rawTotal'],
    damageSchedule(DEPENDENCY_BATCHES, `UPDATE ${DEPENDENCY_BATCHES} SET batch = batch + 1000 WHERE batch = (SELECT max(batch) FROM ${DEPENDENCY_BATCHES})`, 1)),
  scheduleRow('schedule: invalid batch row', 'replay-reference-order.ts:214',
    [REFERENCE_ORDER, "row && (row.phase === 'prerequisite' || row.phase === 'dependent')"],
    damageSchedule(DEPENDENCY_BATCHES, `UPDATE ${DEPENDENCY_BATCHES} SET phase = 'damaged'`)),
  scheduleRow('schedule: batch geometry', 'replay-reference-order.ts:226',
    [REFERENCE_ORDER, 'prerequisiteTotal + dependentTotal === rawTotal'],
    ({ base }) => writeBase(base, db => change(db, `UPDATE ${DEPENDENCY_SCHEDULE} SET population = population + 1`, 1))),
  scheduleRow('schedule: prerequisites past extent', 'replay-reference-order.ts:228',
    [REFERENCE_ORDER, 'prerequisiteTotal <= extractionRaw'],
    damageSchedule('raw_unresolved_refs', 'DELETE FROM raw_unresolved_refs')),
  scheduleRow('schedule: file run counts', 'replay-reference-order.ts:237',
    [REFERENCE_ORDER, 'size(file.firstRawId) && file.firstRawId > 0'],
    damageSchedule(FILE_COUNTS, `UPDATE ${FILE_COUNTS} SET population = population + 1000`), 'reader'),
  // The provider edit resolves the reader's call, so the plan seeks that base reference by its raw ID.
  // Without the reader's file run the seek finds no run that holds it. (Damaging the edited file's own
  // run is refused first, as wrong-predecessor-bundle-reference-counts.)
  rebuildPublishes(scheduleRow('schedule: missing file run', 'replay-reference-order.ts:245',
    [REFERENCE_ORDER, 'file && rawId - file.firstRawId < file.raw'],
    damageSchedule(DEPENDENCY_FILES, `DELETE FROM ${DEPENDENCY_FILES} WHERE path = 'reader.py'`, 1))),
  rebuildPublishes(scheduleRow('schedule: tail producer missing', 'replay-reference-order.ts:276',
    [REFERENCE_ORDER, 'tail.raw === tailLength'],
    damageSchedule(PRODUCERS, `DELETE FROM ${PRODUCERS} WHERE raw_id = (SELECT min(raw_id) FROM ${PRODUCERS})`, 1))),
  // The provider edit seeks the reader's base reference; its producer row has no phase.
  rebuildPublishes(scheduleRow('schedule: occurrence producer', 'replay-reference-order.ts:294',
    [REFERENCE_ORDER, "(phase === 'prerequisite' || phase === 'dependent', "],
    damageSchedule(PRODUCERS, `UPDATE ${PRODUCERS} SET phase = 'damaged'
      WHERE raw_id IN (SELECT id FROM raw_unresolved_refs WHERE file_path = 'reader.py')`))),
  // replay-patch.ts: the Go patch proved the base file's identity; at publication it differs (a concurrent change).
  {
    label: 'go patch: base replaced in the sync', site: 'replay-patch.ts:298', fixture: 'go-donor', background: 0,
    edit: 'go-rename',
    fault: ({ base }) => {
      const state = { fired: 0 };
      const original = replay.replayOverlay;
      vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
        const result = await original(options);
        if (state.fired === 0 && result.publication && options.previousOverlayPath) {
          state.fired++;
          const later = new Date(Date.now() + 60_000);
          fs.utimesSync(base, later, later);
        }
        return result;
      });
      return state;
    },
    exits: [{ class: 'RetryOrRefuse', reason: 'base-changed-during-sync', condition: 'concurrent-change',
      site: [GO_PATCH, 'proof.baseFile === patchBaseFileIdentity(baseDbPath)', 'const validate = (candidate: SqliteDatabase) =>'] }],
    route: 'refused:base-changed-during-sync',
    rejects: { message: /needs-rebase: Sync refused \(base-changed-during-sync\)/, kind: null, keepsOverlay: true },
  },
  // replay-dependency-feed.ts: three proved(...) calls that repeat typed predicates (d1-classify.md section 1).
  feedRow('feed: base schedule missing', 'replay-dependency-feed.ts:97', 'missing-base-dependency-schedule', 'receipt-format',
    [FEED, "(receipt, 'missing-base-dependency-schedule')"],
    () => injectReturn(baseSchedule, 'readBaseDependencySchedule', undefined, stack => inFeed('readSchedule').test(stack))),
  feedRow('feed: base receipt unsealed', 'replay-dependency-feed.ts:203', 'damaged-dependency-receipt', 'verified-corruption',
    [FEED, "dependencyReceipt(db, 'base') === 'sealed', '"],
    () => injectReturn(resolutionDependencies, 'dependencyReceipt', 'damaged',
      (stack, args) => args[1] === 'base' && inFeed('plan').test(stack))),
  feedRow('feed: prior receipt unsealed', 'replay-dependency-feed.ts:209', 'damaged-prior-dependency-receipt', 'verified-corruption',
    [FEED, "dependencyReceipt(db, 'prior_overlay') === 'sealed', '"],
    () => injectReturn(resolutionDependencies, 'dependencyReceipt', 'damaged',
      (stack, args) => args[1] === 'prior_overlay' && inFeed('plan').test(stack))),
  // Defect checks: a check of this sync's own private state. A plain Error propagates; no exit is recorded.
  defectRow('defect: first predecessor journal', 'replay-dependency-patch.ts:103', 'clean', 'provider',
    () => unsettledJournal('PRAGMA main.journal_mode = DELETE', stack => /\bstageBasePredecessor\b/.test(stack)),
    /^Could not seal the first keyed predecessor in rollback-journal mode$/),
  defectRow('defect: keyed extraction journal', 'replay-dependency-patch.ts:222', 'established', 'provider',
    () => unsettledJournal('PRAGMA main.journal_mode = DELETE',
      stack => /\btryDependencyPatch\b/.test(stack) && !/\bstageBasePredecessor\b/.test(stack)),
    /^Could not seal the keyed extraction database in rollback-journal mode$/),
  defectRow('defect: patched overlay unsealed', 'replay-dependency-patch.ts:533', 'established', 'provider',
    () => injectReturn(resolutionDependencies, 'dependencyReceipt', 'damaged', stack => inValidate.test(stack)),
    /^The patched overlay lost its dependency seal$/),
  defectRow('defect: patched order receipt missing', 'replay-dependency-patch.ts:534', 'established', 'provider',
    () => injectReturn(bundleCoordinates, 'openBundleReferenceOrder', undefined, stack => inValidate.test(stack)),
    /^The patched overlay lost its bundle order receipt$/),
  defectRow('defect: seeded order without schedule', 'replay-bundle-coordinates.ts:290', 'clean', 'provider',
    // The seed's caller returned before when the schedule is unreadable; skip the keyed route so the exact replay seeds.
    () => both(skipKeyedRoute(), injectReturn(referenceOrder, 'openBaseReferenceOrder', undefined,
      stack => calledFrom('seedBundleOrder', 'replay-bundle-coordinates.ts').test(stack))),
    /^A seeded bundle order has no base dependency schedule$/),
  defectRow('defect: Go extraction journal', 'replay-patch.ts:153', 'go-donor', 'go-rename',
    () => unsettledJournal('PRAGMA main.journal_mode = DELETE', stack => /\btryPatchOverlay\b/.test(stack)),
    /^Could not seal the Go patch extraction database in rollback-journal mode$/),
  defectRow('defect: Go candidate journal', 'replay-patch.ts:303', 'go-donor', 'go-rename',
    () => unsettledJournal('PRAGMA main.journal_mode', stack => /\btryPatchOverlay\b/.test(stack)),
    /^The Go patch candidate is not in rollback-journal mode$/),
];

test('the retype table has one row per reachable site', () => {
  expect(ROWS).toHaveLength(25);
  expect(new Set(ROWS.map(row => row.label)).size).toBe(ROWS.length);
  for (const row of ROWS) expect(row.label.length, row.label).toBeLessThanOrEqual(40);
});

function applyEdit(root: string, edit: Edit): void {
  if (edit === 'provider') fs.writeFileSync(path.join(root, providerPath), withCall);
  else if (edit === 'reader') fs.writeFileSync(path.join(root, 'reader.py'), readerEdit);
  else {
    fs.unlinkSync(path.join(root, 'provider.go'));
    fs.writeFileSync(path.join(root, 'replacement.go'), goProvider);
  }
}

test.runIf(process.platform === 'linux').each(ROWS.map(row => [row.label, row] as const))('%s', async (_label, row) => {
  const context = await fixture(row.fixture, row.background);
  const { checkout, generation, root, directory, overlay } = context;
  const exits = path.join(directory, 'census');
  const record = path.join(directory, 'record.json');
  const before = fs.statSync(overlay).ino;
  const reach = row.fault(context);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  applyEdit(root, row.edit);
  const result = await syncShared(checkout).then(value => ({ value }), (error: unknown) => ({ error }));
  const lines = census(exits);
  const observed = {
    outcome: 'error' in result ? `${(result.error as Error)?.constructor?.name}: ${(result.error as Error)?.message}` : result.value,
    census: lines.map(({ class: kind, reason, condition, site, sink }) => ({ class: kind, reason, condition, site, sink })),
    record: fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) as { route: string | null; reason: string | null } : null,
  };
  if (reach) expect(reach.fired, `the injected fault fired; observed ${JSON.stringify(observed)}`).toBe(1);

  expect(lines.map(({ class: kind, reason, condition, site }) => ({ class: kind, reason, condition, site })),
    `census lines; observed ${JSON.stringify(observed)}`)
    .toEqual(row.exits.map(exit => ({ class: exit.class, reason: exit.reason, condition: exit.condition, site: siteOf(exit.site) })));
  for (const line of lines) {
    expect(line).toMatchObject({ version: 1, testFile: thisFile, testName: expect.getState().currentTestName,
      pid: process.pid, inSharedSync: true });
  }
  expect(observed.record, `record; observed ${JSON.stringify(observed)}`).toMatchObject({
    route: row.route, reason: row.route === null ? null : row.exits[0]!.reason });

  if (row.rejects) {
    const { message, kind, raisedAt, keepsOverlay } = row.rejects;
    if (!('error' in result)) throw new Error(`the sync published ${result.value}; expected ${message}; observed ${JSON.stringify(observed)}`);
    const { error } = result;
    if (!(error instanceof Error)) throw new Error(`the sync failed with a non-Error: ${String(error)}`);
    expect(error.message, error.stack).toMatch(message);
    expect(error instanceof IncompatibleOrDamaged, 'IncompatibleOrDamaged').toBe(kind === 'IncompatibleOrDamaged');
    expect(error instanceof RetryOrRefuse, 'RetryOrRefuse').toBe(false);
    if (kind === 'Error') expect(Object.getPrototypeOf(error), 'a plain Error').toBe(Error.prototype);
    let raised: Error = error;
    if (kind === 'needs-rebase') {
      if (!(error instanceof SharedIndexError)) throw new Error(`expected a SharedIndexError: ${error.stack}`);
      expect(error.state).toBe('needs-rebase');
      if (!(error.cause instanceof IncompatibleOrDamaged)) throw new Error(`expected an IncompatibleOrDamaged cause: ${error.stack}`);
      raised = error.cause;
    }
    if (raisedAt) {
      const stack = raised.stack ?? '';
      expect(stack, 'raised at the site').toMatch(new RegExp(`${siteOf(raisedAt.site).replaceAll('.', '\\.')}:\\d+`));
      expect(stack, 'on the caller').toContain(raisedAt.caller);
    }
    if (keepsOverlay) expect(fs.statSync(overlay).ino, 'nothing was published over the overlay').toBe(before);
  } else {
    if ('error' in result) throw result.error;
    expect(result.value).toBe(generation);
  }
}, 120_000);
