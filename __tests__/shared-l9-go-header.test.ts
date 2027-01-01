/**
 * L9 census item 4 (INFRA-6812, R9Lead-8, branch infra-6812/r9-l9-wide-go).
 * A Go reference that resolves to a declaration in another file reads that
 * file's header: preferGoBuildTwin reads its build constraint, and the
 * package visibility checks read its `package` clause. Each read posted
 * `('source', file)`, so a body edit of a file re-resolved every reference
 * into it (fan-in), where TypeScript re-resolves no importer. The header
 * readers now post `('go-header', [file, clause, ...build lines])`, and the
 * keyed sync touches a changed file's header keys only when its new text
 * gives another header. The scope arm counts the callers a body edit
 * re-resolves; each control is an edit that changes a caller's answer (or
 * header) without changing the caller's file, and must re-resolve the caller
 * and publish what a fresh index of the same tree holds.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const repo = 'github.com/example/l9-go-header';
const directories: string[] = [];
const CALLERS = 6;

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A Go module: a package that CALLERS other packages call, build-constraint twins with two callers, and one package split over three files. */
function goModule(): Record<string, string> {
  const files: Record<string, string> = {
    'go.mod': 'module example.com/fx\n\ngo 1.22\n',
    'util/util.go': 'package util\n\nfunc Util() int { return 2 }\n\nfunc Other() int { return 5 }\n',
    'store/sep_a.go': '//go:build linux\n\npackage store\n\nfunc sep() string { return "/" }\n',
    'store/sep_b.go': '//go:build !linux\n\npackage store\n\nfunc sep() string { return "|" }\n',
    'store/path.go': 'package store\n\nfunc Join(a, b string) string { return a + sep() + b }\n',
    'store/split.go': 'package store\n\nfunc Split(a string) string { return sep() + a }\n',
    'svc/server.go': 'package svc\n\ntype Server struct {\n\tName string\n}\n',
    'svc/impl.go': 'package svc\n\nfunc New() *Server { return &Server{Name: "a"} }\n',
    'svc/other.go': 'package svc\n\nfunc Other() Server { return Server{} }\n',
  };
  for (let i = 0; i < CALLERS; i++) {
    files[`c${i}/c.go`] = `package c${i}\n\nimport "example.com/fx/util"\n\nfunc C${i}() int { return util.Util() }\n`;
  }
  return files;
}

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

function edit(root: string, file: string, from: string, to: string): void {
  const before = fs.readFileSync(path.join(root, file), 'utf8');
  if (!before.includes(from)) throw new Error(`The arm's edit does not apply to ${file}`);
  fs.writeFileSync(path.join(root, file), before.replace(from, to));
}

async function fixture(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l9-go-header-'));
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
  return { checkout, generation, directory };
}

interface DependencyExecution { route: 'keyed' | 'fallback'; producerVisits: number; exactAttempts: number; reason?: string }

/** One sync with the edit-shape census on: the keyed route's exits, their sites, and every reference it resolved. */
async function observeSync(checkout: SharedCheckout, directory: string) {
  const census = fs.mkdtempSync(path.join(directory, 'census-'));
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', census);
  const runs: replay.OverlayReplay[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  try {
    await syncShared(checkout);
    const attempts = resolve.mock.calls.map(([ref]) => `${ref.filePath}:${ref.referenceKind}:${ref.referenceName}`);
    const exits = fs.readdirSync(census).flatMap(file => fs.readFileSync(path.join(census, file), 'utf8')
      .split('\n').filter(Boolean).map(line => JSON.parse(line) as { reason?: string; site?: string }))
      .map(exit => ({ reason: exit.reason, site: exit.site }));
    const work = runs.at(-1)?.replayWork as { dependencyExecution?: DependencyExecution } | undefined;
    return { execution: work?.dependencyExecution ?? null, exits, attempts };
  } finally {
    resolve.mockRestore();
    observed.mockRestore();
    vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  }
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

function orderedRows(db: SqliteDatabase, table: 'edges' | 'unresolved_refs', columns: string) {
  const order = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
  const schema = db.prepare('SELECT 1 FROM temp.sqlite_schema WHERE name = ?').get(order) ? 'temp'
    : db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(order) ? 'main' : undefined;
  const join = schema ? `LEFT JOIN ${schema}.${order} o ON o.id = r.id` : '';
  const position = schema ? 'o.ordinal' : 'abs(r.id)';
  return db.prepare(`SELECT ${columns}, ${position} AS ordinal FROM ${table} r ${join} ORDER BY ordinal`).all()
    .map(({ ordinal: _ordinal, ...payload }) => payload);
}

/** The first difference between the published graph and a fresh index of the same tree, or null. */
async function parityProblem(checkout: SharedCheckout, generation: string): Promise<string | null> {
  const fresh = await CodeGraph.init(checkout.root, { silent: true });
  try {
    const indexed = await fresh.indexAll();
    if (!indexed.success || indexed.filesErrored) return `fresh index failed: ${JSON.stringify(indexed)}`;
  } finally { fresh.close(); }
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) return `published graph did not open: ${JSON.stringify(status)}`;
  const oracle = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
  try {
    if (status.generation !== generation) return `published generation ${status.generation} is not ${generation}`;
    const published = connection.getDb();
    const actual = graphRows(published);
    const expected = graphRows(oracle);
    for (const table of Object.keys(expected)) {
      if (!isDeepStrictEqual(actual[table], expected[table])) return `table ${table} differs from a fresh index`;
    }
    const checks = [['edges', "r.source, r.target, r.kind, r.line, r.col"], ['unresolved_refs', 'r.file_path, r.line, r.col, r.reference_name']] as const;
    for (const [table, columns] of checks) {
      if (!isDeepStrictEqual(orderedRows(published, table, columns), orderedRows(oracle, table, columns))) {
        return `${table} order differs from a fresh index`;
      }
    }
    return null;
  } finally { oracle.close(); connection.close(); }
}

interface Arm {
  /** The edit, as a person makes it. */
  apply(root: string): void;
  /** References whose answers the edit cannot change: the keyed route must not resolve them again. */
  untouched?: RegExp;
  /** References whose answer or header the edit changes: the keyed route must resolve each again. */
  reresolved?: readonly string[];
}

const callers = Array.from({ length: CALLERS }, (_, i) => `c${i}/c.go:calls:util.Util`);
const ARMS: Record<string, Arm> = {
  'a Go body edit of a file that six packages call re-resolves none of its callers': {
    apply: root => edit(root, 'util/util.go', 'return 2', 'return 3'), untouched: /^c\d+\/c\.go:/,
  },
  'control: a build-constraint edit that moves two callers to the twin re-resolves both': {
    apply: root => edit(root, 'store/sep_a.go', '//go:build linux', '//go:build windows'),
    reresolved: ['store/path.go:calls:sep', 'store/split.go:calls:sep'],
  },
  'control: a package clause edit that hides a declaration from its directory re-resolves its readers': {
    apply: root => edit(root, 'svc/server.go', 'package svc', 'package svcx'),
    reresolved: ['svc/impl.go:references:Server', 'svc/impl.go:instantiates:Server', 'svc/other.go:references:Server',
      'svc/other.go:instantiates:Server'],
  },
  'control: a package clause edit of a called file re-resolves its callers': {
    apply: root => edit(root, 'util/util.go', 'package util', 'package helpers'), reresolved: callers,
  },
  'control: a Go edit that renames the called function re-resolves its callers': {
    apply: root => edit(root, 'util/util.go', 'func Util()', 'func Util2()'), reresolved: callers,
  },
  'control: a Go edit that removes the called function re-resolves its callers': {
    apply: root => edit(root, 'util/util.go', 'func Util() int { return 2 }\n\n', ''), reresolved: callers,
  },
};

const EXPECTED_RED: ExpectedRedTable = {
  // Each Go header read posted ('source', file): every caller of the edited file re-resolves.
  'L9 Go header: a Go body edit of a file that six packages call re-resolves none of its callers':
    { pr: 'r9-l9-wide-go', reason: /"untouchedAttempts":[1-9]/ },
  // GO_PACKAGE_CLAUSES posted its read for the reader that filled it only (ruling 190).
  'L9 Go header: control: a package clause edit that hides a declaration from its directory re-resolves its readers':
    { pr: 'r9-l9-wide-go', reason: /"parity":"table edges differs from a fresh index"/ },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

test.runIf(process.platform === 'linux').each(Object.keys(ARMS))('L9 Go header: %s', async name => {
  const arm = ARMS[name]!;
  const { checkout, generation, directory } = await fixture(goModule());
  arm.apply(checkout.root);
  const measured = await observeSync(checkout, directory);
  const parity = await parityProblem(checkout, generation);
  const untouched = arm.untouched ? measured.attempts.filter(attempt => arm.untouched!.test(attempt)) : [];
  const missing = (arm.reresolved ?? []).filter(reader => !measured.attempts.includes(reader));
  const step = {
    arm: name, route: measured.execution?.route ?? null, reason: measured.execution?.reason ?? null,
    exits: measured.exits, attempts: measured.attempts.length, attemptsSample: measured.attempts.slice(0, 8),
    untouchedAttempts: untouched.length, untouchedSample: untouched.slice(0, 6), missing, parity,
  };
  console.log(`L9_GO_HEADER ${JSON.stringify(step)}`);
  expect(step.route, JSON.stringify(step)).toBe('keyed');
  expect(step.exits, JSON.stringify(step)).toEqual([]);
  expect(step.parity, JSON.stringify(step)).toBeNull();
  expect(step.untouchedAttempts, JSON.stringify(step)).toBe(0);
  expect(step.missing, JSON.stringify(step)).toEqual([]);
}, 180_000);
