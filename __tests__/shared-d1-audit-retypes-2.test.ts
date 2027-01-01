// D1 audit retypes, batch 2 (R9 repair plan 1.3; PR b1). The method is the
// first batch's (shared-d1-audit-retypes.test.ts): each row puts the fault its
// site checks into a real shared checkout, or damages the read of a stored row
// where the engine's own writers cannot store that state (named in its
// comment), syncs once with a census directory and a sync record, and asserts
// every census line (class, reason, §5 condition, the site's file:line found
// from its own source text), the record route (the first exit decides) and how
// the sync ended. A census line at the expected line proves the row reached its
// site; an injected fault also proves it fired.
//
// Sites with no row (probes b1a10-probe2 and b1a10-probe3, at this branch):
// - replay-reference-order.ts:156, :160 (base framework references): only a
//   React Router base has them, and each sync over one leaves the keyed route at
//   replay-dependency-patch.ts `unproved-synthesis-passes: reactRouterLinkEdges`
//   (the pass is active for the languages of the whole checkout) before the
//   base framework order is read.
// - scoped-parameter-flow.ts:56, :163, :172, :174, :181, :183 and
//   replay-bundle-parameter-flow.ts:142, :145, :163: settleReplayParameterFlow
//   runs only in a checkout with Ruby, and each such sync leaves first at
//   `unproved-synthesis-passes: sidekiqEdges` (no scoped provider settles it).
// - replay-bundle-coordinates.ts:464: retainedRank(file) always follows
//   retainedFileAt(file), which read the same files row (459 rejects one) and
//   cached the base file, so fileLocation finds the file.
// - replay-bundle-coordinates.ts:527: lowerBound's predicate is true at offset
//   raw - 1, so its result is below file.raw.
// - Not reached by the fixtures tried: replay-reference-order.ts:521 (a stored
//   node whose path has no files row fails the plan's
//   `wrong-predecessor-bundle-reference-counts` first);
//   replay-hierarchy-visibility.ts:157 (no class edit read a base producer
//   batch); replay-edge-arbitration.ts:121, :124 (no Go edit called
//   inheritedOwner for a base synthesis edge); replay-dependency-go-receipts.ts:52
//   (in-place Go edits of a base file published with no exit).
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
import { BUNDLE_REFERENCE_ORDER_TABLES } from '../src/shared/replay-bundle-coordinates';
import * as dependencyPatch from '../src/shared/replay-dependency-patch';
import { IncompatibleOrDamaged, RetryOrRefuse } from '../src/shared/replay-refusals';
import * as synthesisEdgeOrder from '../src/shared/replay-synthesis-edge-order';
import * as resolutionDependencies from '../src/shared/resolution-dependencies';
import * as fieldChannel from '../src/shared/scoped-field-channel-synthesis';
import * as reactRender from '../src/shared/scoped-react-render-synthesis';
import * as membership from '../src/shared/scoped-synthesis-membership';
import { generationDirectory, overlayPath } from '../src/shared/store';

const repo = 'github.com/example/d1-audit-retypes-2';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const withCall = `${provider}\ndef new_action():\n    return 2\n`;
const readerEdit = `${reader}\ndef read_again():\n    return changing_provider.existing_action()\n`;
const helper = 'import changing_provider\n\ndef helper():\n    return changing_provider.existing_action()\n';
const methods = 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n';
const goProvider = 'package affected\nfunc editedTarget() {}\n';
const classes = 'class Base:\n    def run(self):\n        return 1\n';
const widget = "import React from 'react';\n\nexport class Widget extends React.Component {\n  render() {\n    return <div>{this.label()}</div>;\n  }\n  label() {\n    return 'w';\n  }\n}\n";
/** As many prerequisites as the engine's batch (5000) holds, so a shift of one crosses the batch end. */
const imports = Array.from({ length: 5000 }, (_, i) => `import m${i}\n`).join('');
const importFiles: Files = Object.fromEntries(Array.from({ length: 100 }, (_, i) =>
  [`p${String(i).padStart(3, '0')}.py`, Array.from({ length: 50 }, (_, j) => `import m${i}_${j}\n`).join('')]));
const thisFile = '__tests__/shared-d1-audit-retypes-2.test.ts';
const repositoryRoot = path.resolve(__dirname, '..');
const { DEPENDENCY_POSTINGS, HIERARCHY_VISIBILITY_KIND } = resolutionDependencies;
const [ORDER_FILES, ORDER_NODES, ORDER_OCCURRENCES, ORDER_RECEIPT] = BUNDLE_REFERENCE_ORDER_TABLES;
// Private names in the engine; each row that uses one first proves it exists.
const DEPENDENCY_SCHEDULE = 'resolution_dependency_schedule';
const DEPENDENCY_FILES = 'resolution_dependency_files';
const directories: string[] = [];

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

type Files = Record<string, string>;
const python: Files = { 'reader.py': reader, [providerPath]: provider, 'go.mod': 'module example.com/background\n\ngo 1.22\n' };
const background = (count: number): Files => Object.fromEntries(Array.from({ length: count },
  (_, i) => [`background${i}.go`, `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`]));
const goTypes: Files = { 'owners.go': 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n', 'methods.go': methods };

/**
 * Each fixture builds a base, inits a checkout and runs one setup sync (its
 * `setup` files, or no change), so the next edit has the prior overlay named.
 * - `clean`, `go`, `classes`, `react`: the setup changes nothing: the next edit replays from the base.
 * - `tree`: three base helpers edited and two new ones: the prior bundle order has
 *   stored trees (inserted root a2.py, left a1.py, right h1.py over a3.py and h2.py;
 *   withdrawn root a2.py over a1.py and a3.py).
 * - `many-base`, `big-overlay`: 5000 imports in the base (in 100 files, or in
 *   one after a file with one import), then a new file (`many-base`) or that
 *   one file with one more reference (`big-overlay`, so the prior order holds it
 *   as an inserted run). An import added to the first file (edits `shift`,
 *   `shift-first`) moves prerequisite 4999 across the batch end, so the
 *   hierarchy plan reads the stored order's ranges (storedPrerequisiteRanges).
 *   A new file would not: untracked files come after the tracked ones.
 * - `go-donor`: a plain Go base whose schedule row is gone (its seal kept) and a
 *   first edit that the old builder publishes with a Go patch donor proof
 *   (shared-d1-retypes.test.ts `go-donor`).
 * The setup's own exits go to a census of their own, so strict mode does not throw in it.
 */
type FixtureKind = 'clean' | 'go' | 'tree' | 'classes' | 'react' | 'many-base' | 'big-overlay' | 'go-donor';

const FIXTURES: Record<FixtureKind, { base: Files; setup?: Files; donor?: true; table?: string }> = {
  clean: { base: python },
  go: { base: { ...python, ...goTypes } },
  tree: {
    base: { ...python, ...background(2), 'a1.py': helper, 'a2.py': helper, 'a3.py': helper },
    setup: { 'a1.py': `${helper}\n# 1\n`, 'a2.py': `import reader\n${helper}`, 'a3.py': `${helper}\n# 3\n`, 'h1.py': helper, 'h2.py': helper },
    table: ORDER_RECEIPT,
  },
  classes: { base: { ...python, [providerPath]: classes, 'reader.py': 'from changing_provider import Base\n\nclass Child(Base):\n    def go(self):\n        return self.run()\n', ...background(2) } },
  react: { base: { 'package.json': '{"name":"w","dependencies":{"react":"18.0.0"}}\n', 'src/Widget.jsx': widget,
    'src/App.jsx': "import React from 'react';\nimport { Widget } from './Widget';\n\nexport function App() {\n  return <Widget />;\n}\n" } },
  'many-base': { base: { ...python, ...importFiles }, setup: { 'zz.py': helper }, table: ORDER_RECEIPT },
  'big-overlay': { base: { ...python, 'a.py': 'import first\n', 'big.py': imports }, setup: { 'big.py': `${imports}\nm0.run()\n` },
    table: ORDER_RECEIPT },
  'go-donor': { base: { 'go.mod': 'module example.com/affected\n\ngo 1.22\n', 'reader.go': 'package affected\nfunc reader() { editedTarget() }\n',
    'background.go': 'package affected\nfunc background() {\n  absentBackground0()\n}\n' }, setup: { 'provider.go': goProvider }, donor: true, table: GO_PATCH_PROOF },
};

interface Fixture {
  checkout: SharedCheckout;
  generation: string;
  root: string;
  directory: string;
  base: string;
  overlay: string;
}

function writeFiles(root: string, files: Files): void {
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
}

async function fixture(kind: FixtureKind): Promise<Fixture> {
  const shape = FIXTURES[kind];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d1-audit-retypes-2-'));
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
  writeFiles(root, shape.base);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  // go-donor: only the affected execution writes the batch receipt a donor proof needs, and with a base
  // schedule it falls back; the keyed route, where a missing schedule is IncompatibleOrDamaged, is skipped once.
  if (shape.donor) writeBase(base, db => withoutTriggers(db, DEPENDENCY_SCHEDULE, () => change(db, `DELETE FROM ${DEPENDENCY_SCHEDULE}`, 1)));
  expect(await initShared(checkout)).toBe(generation);
  if (shape.setup) writeFiles(root, shape.setup);
  const skipped = shape.donor ? skipKeyedRoute() : undefined;
  expect(await syncShared(checkout)).toBe(generation);
  if (skipped) {
    expect(skipped.fired, 'the setup skipped the keyed route').toBe(1);
    vi.mocked(dependencyPatch.tryDependencyPatch).mockRestore();
  }
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  const setupExits = JSON.stringify(census(path.join(directory, 'setup-census')).map(line => [line.class, line.reason, line.site]));
  const overlay = overlayPath(checkout);
  if (shape.table) readDatabase(overlay, db => expect(hasTable(db, shape.table!), `the overlay has ${shape.table}; setup exits ${setupExits}`).toBe(true));
  return { checkout, generation, root, directory, base, overlay };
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

function hasTable(db: SqliteDatabase, name: string): boolean {
  return db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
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

/** Run one statement and require that it changed `changes` rows (at least one when unset). */
function change(db: SqliteDatabase, sql: string, changes?: number): void {
  const written = Number(db.prepare(sql).run().changes);
  if (changes === undefined) expect(written, sql).toBeGreaterThan(0);
  else expect(written, sql).toBe(changes);
}

/**
 * Write a table with its triggers dropped, then put them back from their own
 * SQL: the seal rows stay, so only a check of the rows themselves can see the write.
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

type StoredRow = Record<string, unknown>;
interface Damage {
  /** Text in the statement's SQL. */
  sql: string;
  /** Accept one read: its arguments, the stored row (undefined when none), the stack. */
  pick(args: unknown[], row: StoredRow | undefined, stack: string): boolean;
  /** The row the engine reads instead (undefined: no row). */
  damage(row: StoredRow | undefined, args: unknown[]): StoredRow | undefined;
}

/**
 * Damage stored rows as the engine reads them: the SQLite adapter's `prepare`
 * is spied, and each damage changes the first read it accepts. The bundle
 * order caches each row it reads (OrderRows), so a damaged read stands for a
 * damaged stored row. Fired once when every damage changed exactly one read.
 */
function damageReads(...damages: Damage[]): { readonly fired: number } {
  const counts = damages.map(() => 0);
  const probe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d1-audit-retypes-2-probe-')), 'probe.db');
  directories.push(path.dirname(probe));
  const { db } = createDatabase(probe);
  const adapter = Object.getPrototypeOf(db) as { prepare(this: SqliteDatabase, text: string): unknown };
  db.close();
  const prepare = adapter.prepare;
  vi.spyOn(adapter, 'prepare').mockImplementation(function (this: SqliteDatabase, text: string) {
    const statement = prepare.call(this, text) as object;
    const mine = damages.flatMap((damage, i) => text.includes(damage.sql) ? [i] : []);
    if (!mine.length) return statement;
    const read = (args: unknown[], row: StoredRow | undefined): StoredRow | undefined => {
      for (const i of mine) {
        if (counts[i] === 0 && damages[i]!.pick(args, row, new Error().stack ?? '')) {
          counts[i]++;
          return damages[i]!.damage(row, args);
        }
      }
      return row;
    };
    return new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown;
        if (typeof value !== 'function') return value;
        const method = value as (...args: unknown[]) => unknown;
        if (property === 'get') return (...args: unknown[]) => read(args, method.apply(target, args) as StoredRow | undefined);
        if (property === 'all') {
          return (...args: unknown[]) => (method.apply(target, args) as StoredRow[]).flatMap(row => read(args, row) ?? []);
        }
        if (property === 'iterate') {
          return function* (...args: unknown[]) {
            for (const row of method.apply(target, args) as Iterable<StoredRow>) {
              const out = read(args, row);
              if (out) yield out;
            }
          };
        }
        return method.bind(target);
      },
    });
  });
  return { get fired() { return counts.every(count => count === 1) ? 1 : -counts.reduce((a, b) => a * 10 + b, 0) - 1; } };
}

const inStored = (stack: string) => /\bstoredPrerequisiteRanges\b/.test(stack);

/**
 * Change the prior overlay's bundle order rows with their triggers dropped (the
 * seal rows stay). Every open of the prior order (the logical order at attach,
 * the plan, the hierarchy's predecessor) reads the same damaged rows.
 */
function orderRows(write: (db: SqliteDatabase) => void) {
  return ({ overlay }: Fixture) => writeOverlay(overlay, write);
}

function storedNode(db: SqliteDatabase, kind: string, file: string): StoredRow {
  const row = db.prepare(`SELECT * FROM ${ORDER_NODES} WHERE kind = ? AND path = ?`).get(kind, file) as StoredRow | undefined;
  expect(row, `the prior order has ${kind} node ${file}`).toBeDefined();
  return row!;
}

function updateNode(db: SqliteDatabase, kind: string, file: string, fields: StoredRow): void {
  const names = Object.keys(fields);
  withoutTriggers(db, ORDER_NODES, () => expect(Number(db.prepare(`UPDATE ${ORDER_NODES} SET ${names.map(name => `"${name}" = ?`)
    .join(', ')} WHERE kind = ? AND path = ?`).run(...names.map(name => fields[name]), kind, file).changes), `${kind} ${file} updated`).toBe(1));
}

function insertNode(db: SqliteDatabase, kind: string, row: StoredRow): void {
  const names = Object.keys(row);
  withoutTriggers(db, ORDER_NODES, () => db.prepare(`INSERT INTO ${ORDER_NODES} (kind, ${names.map(name => `"${name}"`).join(', ')})
    VALUES (?, ${names.map(() => '?').join(', ')})`).run(kind, ...names.map(name => row[name])));
}

/** Give a planner a context whose `readFile(file)` reads nothing once (an unreadable required input). */
function unreadable<T extends object>(owner: T, name: string, file: string): { fired: number } {
  const state = { fired: 0 };
  const methods = owner as Record<string, (input: { context: object }, ...rest: unknown[]) => unknown>;
  const plan = methods[name]!;
  vi.spyOn(methods, name).mockImplementation((input, ...rest) => plan({ ...input, context: new Proxy(input.context, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (property === 'readFile') {
        return (read: string, ...more: unknown[]) => {
          if (read === file && state.fired === 0) {
            state.fired++;
            return null;
          }
          return (value as (...args: unknown[]) => unknown).call(target, read, ...more);
        };
      }
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) }, ...rest));
  return state;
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
  condition: 'receipt-format' | 'verified-corruption' | 'unreadable-input' | null;
  site: SiteAnchor;
}

const treeEdit: Files = { 'a2.py': `import reader\nimport os\n${helper}`, 'h3.py': helper };
const EDITS = {
  provider: (root: string) => writeFiles(root, { [providerPath]: withCall }),
  methods: (root: string) => fs.appendFileSync(path.join(root, 'methods.go'), 'func (*Beta) Edited() {}\n'),
  /** The prior order's inserted root a2.py changes and a new file h3.py is placed. */
  tree: (root: string) => writeFiles(root, treeEdit),
  'class-method': (root: string) => writeFiles(root, { [providerPath]: `${classes}\n    def more(self):\n        return 2\n` }),
  widget: (root: string) => writeFiles(root, { 'src/Widget.jsx': widget.replace("'w'", "'v'") }),
  /** One more import in the first file: each later prerequisite moves by one. */
  shift: (root: string) => fs.appendFileSync(path.join(root, 'p000.py'), 'import extra\n'),
  'shift-first': (root: string) => fs.appendFileSync(path.join(root, 'a.py'), 'import extra\n'),
  /** The stored leaf h2.py changes (its run is removed and placed again). */
  h2: (root: string) => writeFiles(root, { 'h2.py': `${helper}\n# 2\n` }),
  reader: (root: string) => writeFiles(root, { 'reader.py': readerEdit }),
  'class-reader': (root: string) => fs.appendFileSync(path.join(root, 'reader.py'), '\n    def again(self):\n        return self.run()\n'),
  'provider-notify': (root: string) => writeFiles(root, { [providerPath]: `${withCall}\ndef notify():\n    return 3\n` }),
  'go-rename': (root: string) => {
    fs.rmSync(path.join(root, 'provider.go'));
    writeFiles(root, { 'replacement.go': goProvider });
  },
} satisfies Record<string, (root: string) => void>;
type Edit = keyof typeof EDITS;

interface Row {
  /** The test title; at most 40 characters (vitest cuts longer interpolated titles). */
  label: string;
  /** The changed site (file:line on this branch) this row reaches. */
  site: string;
  fixture: FixtureKind;
  edit: Edit;
  /** Put the fault in; returns a reach counter when the fault is an injected call or a damaged read. */
  fault(context: Fixture): { readonly fired: number } | void;
  /** Every census line the faulted sync writes, in order. */
  exits: Exit[];
  /** The record route; null when the sync fails with no exit. */
  route: string | null;
  /** The sync publishes the base generation unless this says how it fails. */
  rejects?: {
    message: RegExp;
    /** The refusal class the thrown error is; `Error` for a plain Error (a defect), null for another error. */
    kind: 'IncompatibleOrDamaged' | 'Error' | null;
    /** Nothing was published over the overlay. */
    keepsOverlay?: boolean;
  };
}

const ORDER = 'src/shared/replay-reference-order.ts';
const COORDINATES = 'src/shared/replay-bundle-coordinates.ts';
const HIERARCHY = 'src/shared/replay-hierarchy-visibility.ts';
const ARBITRATION = 'src/shared/replay-edge-arbitration.ts';
const GO_PATCH = 'src/shared/replay-patch.ts';
const DEPENDENCY_PATCH = 'src/shared/replay-dependency-patch.ts';
const MEMBERSHIP = 'src/shared/scoped-synthesis-membership.ts';
const FIELD = 'src/shared/scoped-field-channel-synthesis.ts';
const REACT = 'src/shared/scoped-react-render-synthesis.ts';
const PREDECESSOR_ORDER = 'damaged-predecessor-reference-order';
const HIERARCHY_RECEIPT = 'damaged-hierarchy-visibility-receipt';

const intact = (reason: string, site: SiteAnchor, condition: Exit['condition'] = 'verified-corruption'): Exit =>
  ({ class: 'IncompatibleOrDamaged', reason, condition, site });

/** An IncompatibleOrDamaged exit of the keyed route: the sync rebuilds from the base and publishes. */
const rebuildRow = (label: string, site: string, fixture: FixtureKind, edit: Edit, fault: Row['fault'], exit: Exit): Row => ({
  label, site, fixture, edit, fault, exits: [exit], route: `rebuild:${exit.reason}`,
});

/** The prior bundle order's stored trees (ReferenceOrderTree), read while the plan moves the edited runs. */
const treeRow = (label: string, site: string, edit: Edit, fault: Row['fault'], text: string, after?: string): Row =>
  rebuildRow(label, site, 'tree', edit, fault, intact(PREDECESSOR_ORDER, [ORDER, text, after]));

/** The prior order's stored ranges (storedPrerequisiteRanges), read when a prerequisite moves across a batch end. */
const rangeRow = (label: string, site: string, fixture: FixtureKind, damage: Damage, text: string): Row =>
  rebuildRow(label, site, fixture, fixture === 'many-base' ? 'shift' : 'shift-first', () => damageReads(damage),
    intact(PREDECESSOR_ORDER, [COORDINATES, text]));

/** A planner could not read the edited file (ruling 136 §5: refuse, publish nothing). */
const unreadableRow = (label: string, site: string, fixture: FixtureKind, edit: Edit, fault: Row['fault'], anchor: SiteAnchor): Row => ({
  label, site, fixture, edit, fault,
  exits: [{ class: 'RetryOrRefuse', reason: 'unreadable-required-input', condition: 'unreadable-input', site: anchor }],
  route: 'refused:unreadable-required-input',
  rejects: { message: /needs-rebase: Sync refused \(unreadable-required-input\)/, kind: null, keepsOverlay: true },
});

/**
 * Take the leaf h2.py out of h1.py's right link (h1.py and the root a2.py lose
 * its counts), so no walk from the root reaches it; h2.py names `parent`.
 */
function unlinkLeaf(parent: string | null) {
  return orderRows(db => {
    const leaf = storedNode(db, 'inserted', 'h2.py');
    expect(leaf.parent, 'h2.py hangs under h1.py').toBe('h1.py');
    expect(storedNode(db, 'inserted', 'h1.py').right, 'h1.py links h2.py').toBe('h2.py');
    for (const file of ['h1.py', 'a2.py']) {
      const row = storedNode(db, 'inserted', file);
      updateNode(db, 'inserted', file, { subtreeRaw: Number(row.subtreeRaw) - Number(leaf.subtreeRaw),
        subtreePrerequisite: Number(row.subtreePrerequisite) - Number(leaf.subtreePrerequisite), ...file === 'h1.py' ? { right: null } : {} });
    }
    updateNode(db, 'inserted', 'h2.py', { parent });
  });
}

/** The base's hierarchy contribution postings (role c, producer 0), rewritten with the seal kept. */
function contributions(write: (db: SqliteDatabase, keys: { key: string; empty: number }[]) => void) {
  return ({ base }: Fixture) => writeBase(base, db => withoutTriggers(db, DEPENDENCY_POSTINGS, () => {
    const keys = db.prepare(`SELECT key, empty FROM ${DEPENDENCY_POSTINGS} WHERE kind = ? AND producer = 0 AND instr(key, ?) > 0`)
      .all(HIERARCHY_VISIBILITY_KIND, '\x1fc[') as { key: string; empty: number }[];
    expect(keys.length, 'the base has hierarchy contribution postings').toBeGreaterThan(0);
    write(db, keys);
  }));
}

/** The first engine module on a stack (the spy's own frames are in the test and in vitest). */
function firstSharedFile(stack: string): string | undefined {
  return /src[\\/]shared[\\/]([\w-]+\.[jt]s):\d+/.exec(stack)?.[1];
}
const inInheritedOwner = (stack: string) => /\binheritedOwner\b/.test(stack);

const ROWS: Row[] = [
  // replay-reference-order.ts ReferenceOrderTree: the prior overlay's bundle order trees. publishBundleOrder
  // writes every node a plan changed with its receipt, so only a damaged stored row has these shapes.
  treeRow('tree: root height 0', 'replay-reference-order.ts:456', 'tree',
    orderRows(db => updateNode(db, 'inserted', 'a2.py', { height: 0 })),
    'requireIntact(node && node.path === path && size(node.cut)'),
  treeRow('tree: child names another parent', 'replay-reference-order.ts:467', 'tree',
    orderRows(db => updateNode(db, 'inserted', 'a1.py', { parent: 'h1.py' })),
    'requireIntact(!child || child.parent === node.path'),
  treeRow('tree: root subtree count', 'replay-reference-order.ts:477', 'tree',
    orderRows(db => updateNode(db, 'inserted', 'a2.py', { subtreeRaw: Number(storedNode(db, 'inserted', 'a2.py').subtreeRaw) + 1 })),
    'requireIntact(node.height === Math.max(leftHeight, rightHeight) + 1'),
  treeRow('tree: withdrawn root has a parent', 'replay-reference-order.ts:486', 'tree',
    orderRows(db => updateNode(db, 'withdrawn', 'a2.py', { parent: 'a1.py' })),
    'requireIntact(!root || root.parent === null'),
  treeRow('tree: parent links no such child', 'replay-reference-order.ts:579', 'provider', unlinkLeaf('h1.py'),
    '} else requireIntact(parent.left === node.path'),
  treeRow('tree: top node is not the root', 'replay-reference-order.ts:582', 'provider', unlinkLeaf(null),
    'requireIntact(node.path === this.root'),
  treeRow('tree: new path already stored', 'replay-reference-order.ts:635', 'tree',
    orderRows(db => insertNode(db, 'inserted', { path: 'h3.py', cut: 12, raw: 2, prerequisite: 1, left: null, right: null,
      parent: null, height: 1, subtreeRaw: 2, subtreePrerequisite: 1 })),
    'requireIntact(!this.load(run.path)'),
  treeRow('tree: withdrawn cut already held', 'replay-reference-order.ts:643', 'reader', ({ base, overlay }) => {
    const cut = readDatabase(base, db => (db.prepare(`SELECT first_raw FROM ${DEPENDENCY_FILES} WHERE path = 'reader.py'`)
      .get() as { first_raw?: number } | undefined)?.first_raw);
    expect(typeof cut, 'reader.py has a base run').toBe('number');
    writeOverlay(overlay, db => updateNode(db, 'withdrawn', 'a3.py', { cut }));
  }, 'requireIntact(relative !== 0', 'insert(run: ReferenceOrderRun'),
  treeRow('tree: parent misses the removed child', 'replay-reference-order.ts:668', 'h2', unlinkLeaf('h1.py'),
    'requireIntact(next.left === child || next.right === child'),
  treeRow('tree: removed run ends off the root', 'replay-reference-order.ts:675', 'h2', unlinkLeaf(null),
    'requireIntact(child === this.root'),
  // replay-bundle-coordinates.ts storedPrerequisiteRanges: the prior order's files, allocations and occurrences.
  // Each damage changes the first read of that row by this function (the plan shares the row cache).
  rangeRow('ranges: retained base file replaced', 'replay-bundle-coordinates.ts:459', 'many-base', {
    sql: `${ORDER_FILES} WHERE path = ?`, pick: (_args, row, stack) => row === undefined && inStored(stack),
    damage: (_row, args) => ({ path: args[0], raw: 1, prerequisite: 0, replaced: 1 }),
  }, 'requireIntact(file && !previous.files.get(file.path)'),
  rangeRow('ranges: allocation of another size', 'replay-bundle-coordinates.ts:499', 'big-overlay', {
    sql: 'unresolved_refs_after + 1 AS first', pick: (_args, row) => row !== undefined, damage: row => ({ ...row, last: row!.first }),
  }, 'requireIntact(allocation && Number.isSafeInteger(allocation.first)'),
  rangeRow('ranges: overlay run marked as base', 'replay-bundle-coordinates.ts:505', 'big-overlay', {
    sql: `${ORDER_FILES} WHERE path = ?`, pick: (args, row, stack) => args[0] === 'big.py' && row !== undefined && inStored(stack),
    damage: row => ({ ...row, replaced: 0 }),
  }, 'requireIntact(original && original.raw === run.raw'),
  rangeRow('ranges: occurrence at another offset', 'replay-bundle-coordinates.ts:522', 'big-overlay', {
    sql: `${ORDER_OCCURRENCES} WHERE id = ?`, pick: (_args, row, stack) => row !== undefined && inStored(stack),
    damage: row => ({ ...row, rawOffset: Number(row!.rawOffset) + 1 }),
  }, 'requireIntact(occurrence?.path === file.path'),
  // replay-hierarchy-visibility.ts: the base's hierarchy contribution postings and its producer batches
  // (the base resolution writes both; the dependency seal stays).
  rebuildRow('hierarchy: contender producer unreadable', 'replay-hierarchy-visibility.ts:122', 'classes', 'class-method',
    contributions((db, keys) => {
      const update = db.prepare(`UPDATE ${DEPENDENCY_POSTINGS} SET key = ? WHERE kind = ? AND key = ? AND producer = 0`);
      for (const { key } of keys) expect(Number(update.run(key.replace(/\x1fc\[\d+,/, '\x1fc[x,'), HIERARCHY_VISIBILITY_KIND, key).changes)).toBe(1);
    }), intact(HIERARCHY_RECEIPT, [HIERARCHY, 'requireIntact(end > start && Number.isSafeInteger(producer)'])),
  // A contribution posting (role c) with a producer: only the base's producer-0 contributions are valid.
  rebuildRow('hierarchy: contribution with a producer', 'replay-hierarchy-visibility.ts:329', 'classes', 'class-reader',
    contributions((db, keys) => {
      const put = db.prepare(`INSERT INTO ${DEPENDENCY_POSTINGS} (kind, key, producer, empty) VALUES (?, ?, 1, ?)`);
      for (const { key, empty } of keys) put.run(HIERARCHY_VISIBILITY_KIND, key, empty);
    }), intact(HIERARCHY_RECEIPT, [HIERARCHY, `else throw new IncompatibleOrDamaged('${HIERARCHY_RECEIPT}')`])),
  // replay-edge-arbitration.ts: the base's synthesis proposal receipt, opened by openSynthesisEdgeOrder.
  rebuildRow('arbitration: new winner, no order', 'replay-edge-arbitration.ts:273', 'go', 'methods',
    () => injectReturn(synthesisEdgeOrder, 'openSynthesisEdgeOrder', undefined,
      stack => firstSharedFile(stack) === 'replay-edge-arbitration.ts' && !inInheritedOwner(stack)),
    intact('unproved-synthesis-proposal-receipt', [ARBITRATION, "requireIntact(synthesisOrder, 'unproved-synthesis-proposal-receipt')",
      "'missing-synthesis-edge-proposal'"], 'receipt-format')),
  // replay-patch.ts: the donor's Go patch proof triggers are gone, so its proof row survives the patch's own writes.
  {
    label: 'go patch: donor guard rows kept', site: 'replay-patch.ts:168', fixture: 'go-donor', edit: 'go-rename',
    fault: ({ overlay }) => writeOverlay(overlay, db => {
      const triggers = db.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'trigger' AND name LIKE ?`)
        .all(`${GO_PATCH_PROOF}_%`) as { name: string }[];
      expect(triggers.length, 'the donor has Go patch proof triggers').toBeGreaterThan(0);
      for (const { name } of triggers) db.exec(`DROP TRIGGER main."${name}"`);
    }),
    // The rebuild then offers the keyed route a prior overlay without dependency coverage (the setup's old builder wrote it).
    exits: [intact('damaged-go-donor-guard', [GO_PATCH, 'requireIntact(!rows.one(GO_BATCH,']),
      { class: 'edit-shape', reason: 'unproved-prior-overlay', condition: null, site: [DEPENDENCY_PATCH, "noteEditShapeExit('unproved-prior-overlay');"] }],
    route: 'rebuild:damaged-go-donor-guard',
  },
  // unreadable-required-input: a planner reads the edited file and gets nothing back.
  unreadableRow('membership: edited source unreadable', 'scoped-synthesis-membership.ts:84', 'clean', 'provider',
    () => unreadable(membership, 'planScopedSynthesisMembership', providerPath),
    [MEMBERSHIP, "requireStable(source !== null, 'unreadable-required-input')"]),
  // The field-channel planner reads a file that has a dispatcher-named function (notify).
  unreadableRow('field channel: edited source unreadable', 'scoped-field-channel-synthesis.ts:89', 'clean', 'provider-notify',
    () => unreadable(fieldChannel, 'planScopedFieldChannelSynthesis', providerPath),
    [FIELD, "requireStable(!current?.reads.some(row => row.lookupKind === 'source' && row.empty)"]),
  unreadableRow('react render: edited source unreadable', 'scoped-react-render-synthesis.ts:154', 'react', 'widget',
    () => unreadable(reactRender, 'planScopedReactRenderSynthesis', 'src/Widget.jsx'),
    [REACT, "requireStable(!queries.getFileByPath(read.lookupKey), 'unreadable-required-input')"]),
];

test('the second audit retype table has one row per reachable site', () => {
  expect(ROWS).toHaveLength(21);
  expect(new Set(ROWS.map(row => row.label)).size).toBe(ROWS.length);
  expect(new Set(ROWS.map(row => row.site)).size, 'one row per site').toBe(ROWS.length);
  for (const row of ROWS) expect(row.label.length, row.label).toBeLessThanOrEqual(40);
});

test.runIf(process.platform === 'linux').each(ROWS.map(row => [row.label, row] as const))('%s', async (_label, row) => {
  const context = await fixture(row.fixture);
  const { checkout, generation, root, directory, overlay } = context;
  const exits = path.join(directory, 'census');
  const record = path.join(directory, 'record.json');
  const before = fs.statSync(overlay).ino;
  const reach = row.fault(context);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  EDITS[row.edit](root);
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
    const { message, kind, keepsOverlay } = row.rejects;
    if (!('error' in result)) throw new Error(`the sync published ${result.value}; expected ${message}; observed ${JSON.stringify(observed)}`);
    const { error } = result;
    if (!(error instanceof Error)) throw new Error(`the sync failed with a non-Error: ${String(error)}`);
    expect(error.message, error.stack).toMatch(message);
    expect(error instanceof IncompatibleOrDamaged, 'IncompatibleOrDamaged').toBe(kind === 'IncompatibleOrDamaged');
    expect(error instanceof RetryOrRefuse, 'RetryOrRefuse').toBe(false);
    if (kind === 'Error') expect(Object.getPrototypeOf(error), 'a plain Error').toBe(Error.prototype);
    if (keepsOverlay) expect(fs.statSync(overlay).ino, 'nothing was published over the overlay').toBe(before);
  } else {
    if ('error' in result) throw result.error;
    expect(result.value).toBe(generation);
  }
}, 240_000);
