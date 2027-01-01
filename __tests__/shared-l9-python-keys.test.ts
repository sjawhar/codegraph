/**
 * L9 census items 2 and 7 (INFRA-6812, R9Lead-8): the Python module index is
 * filled without postings, and the root-set readers key `python-root-set` by
 * the roots fingerprint they read. Each control below is an edit that does
 * change a Python reader's answer through one of the narrow keys alone: the
 * keyed sync must re-resolve that reader and publish what a fresh index of
 * the same tree holds. Each one fails with its named over-narrowing planted
 * (the report of branch infra-6812/r9-l9-wide-py lists the mutants).
 *
 * Two forms of every control: with a manual mock in the project, a Python
 * reference is resolved in the mockless view; without one, through the
 * witnessed view. The two fill the index through different contexts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/l9-python-keys';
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

const PYPROJECT = '[project]\nname = "fx"\nversion = "1.0.0"\n';
const PKGS_ROOT = `${PYPROJECT}\n[tool.setuptools.packages.find]\nwhere = ["pkgs"]\n`;

/** Two importers of one module, and a script whose import resolves only once `pkgs` is a root. */
function project(mocks: boolean): Record<string, string> {
  return {
    'pyproject.toml': PYPROJECT,
    'app/__init__.py': '',
    'app/helpers.py': 'def assist():\n    return 1\n',
    'app/main.py': 'from app import helpers\n\n\ndef main():\n    return helpers.assist()\n',
    'app/second.py': 'from app import helpers\n\n\ndef second():\n    return helpers.assist()\n',
    'pkgs/widgets.py': 'def make():\n    return 1\n',
    'tools/runner.py': 'import widgets\n\n\ndef run():\n    return widgets.make()\n',
    'web/index.ts': 'export function index(): number {\n  return 1;\n}\n',
    ...(mocks ? { 'web/__mocks__/index.ts': 'export function index(): number {\n  return 0;\n}\n' } : {}),
  };
}

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

async function fixture(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l9-python-keys-'));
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

interface DependencyExecution { route: 'keyed' | 'fallback'; reason?: string }

interface SyncObservation {
  route: DependencyExecution['route'] | null;
  exits: Array<{ reason?: string; site?: string }>;
  /** Every reference the sync resolved, as `file:kind:name`. */
  attempts: string[];
}

/** One sync with the edit-shape census on: its route, its keyed exits, and every reference it resolved. */
async function observeSync(checkout: SharedCheckout, directory: string): Promise<SyncObservation> {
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
    return { route: work?.dependencyExecution?.route ?? null, exits, attempts };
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

/** The first table in which the published graph differs from a fresh index of the same tree, or null. */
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
    const actual = graphRows(connection.getDb());
    const expected = graphRows(oracle);
    for (const table of Object.keys(expected)) {
      if (!isDeepStrictEqual(actual[table], expected[table])) return `table ${table} differs from a fresh index`;
    }
    return null;
  } finally { oracle.close(); connection.close(); }
}

/** Whether the published graph holds an edge from a node of `file` into a node of `target`. */
function edgeBetween(checkout: SharedCheckout, file: string, target: string): boolean {
  const { connection } = openSharedIndex(checkout);
  if (!connection) throw new Error('The published overlay did not open');
  try {
    return connection.getDb().prepare(`SELECT 1 FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind <> 'contains' AND s.file_path = ? AND t.file_path = ? LIMIT 1`).get(file, target) !== undefined;
  } finally { connection.close(); }
}

interface Control {
  /** The edits, one sync each; the checks read the last sync. */
  syncs: Array<(root: string) => void>;
  /** References the last sync must re-resolve: the edit moves their answer. */
  rerun: readonly string[];
  /** References the last sync must not re-resolve. */
  untouched?: RegExp;
  /** The edge that moves: from `file` into `target`, present or not after the last sync. */
  moves: readonly [file: string, target: string, present: boolean];
}

const CONTROLS: Record<string, Control> = {
  // Item 2: python-module-file app/helpers/__init__.py (posted empty) is the one key both
  // importers share with the edit; the second importer did not fill the memo.
  'a regular package added beside a module moves both importers to it': {
    syncs: [root => write(root, 'app/helpers/__init__.py', 'def assist():\n    return 5\n')],
    rerun: ['app/main.py:imports:helpers', 'app/second.py:imports:helpers'],
    untouched: /^tools\/runner\.py:/,
    moves: ['app/main.py', 'app/helpers/__init__.py', true],
  },
  // Item 7: the root set moves through a build config alone; the reader posts no key of pyproject.toml.
  'a pyproject.toml that declares a package root resolves the script import': {
    syncs: [root => write(root, 'pyproject.toml', PKGS_ROOT)],
    rerun: ['tools/runner.py:imports:widgets'],
    moves: ['tools/runner.py', 'pkgs/widgets.py', true],
  },
  // Item 7: a setup.py makes its folder a service root (membership, not a config input).
  'a setup.py added makes its folder a root': {
    syncs: [root => write(root, 'pkgs/setup.py', 'def build():\n    return 0\n')],
    rerun: ['tools/runner.py:imports:widgets'],
    moves: ['tools/runner.py', 'pkgs/widgets.py', true],
  },
  // Item 7 over a prior overlay: the reader re-ran in the first sync and posted the new
  // fingerprint there; the second sync puts the base's roots back (with another version,
  // so the tree is not the base's and the sync replays).
  'a second sync that puts the roots back re-resolves the reader the first sync moved': {
    syncs: [root => write(root, 'pyproject.toml', PKGS_ROOT), root => write(root, 'pyproject.toml', PYPROJECT.replace('1.0.0', '1.0.1'))],
    rerun: ['tools/runner.py:imports:widgets'],
    moves: ['tools/runner.py', 'pkgs/widgets.py', false],
  },
};

for (const mocks of [true, false]) {
  const view = mocks ? 'mockless view' : 'witnessed view';
  test.runIf(process.platform === 'linux').each(Object.keys(CONTROLS))(`L9 python keys (${view}): %s`, async name => {
    const control = CONTROLS[name]!;
    const { checkout, generation, directory } = await fixture(project(mocks));
    let measured: SyncObservation | undefined;
    const routes: Array<string | null> = [];
    for (const edit of control.syncs) {
      edit(checkout.root);
      measured = await observeSync(checkout, directory);
      routes.push(measured.route);
    }
    const last = measured!;
    const parity = await parityProblem(checkout, generation);
    const step = {
      control: name, view, routes, exits: last.exits, parity,
      missing: control.rerun.filter(reference => !last.attempts.includes(reference)),
      untouched: control.untouched ? last.attempts.filter(attempt => control.untouched!.test(attempt)) : [],
      edge: edgeBetween(checkout, control.moves[0], control.moves[1]), attempts: last.attempts,
    };
    console.log(`L9_PYTHON_KEYS ${JSON.stringify(step)}`);
    expect(step.routes, JSON.stringify(step)).toEqual(control.syncs.map(() => 'keyed'));
    expect(step.exits, JSON.stringify(step)).toEqual([]);
    expect(step.parity, JSON.stringify(step)).toBeNull();
    expect(step.missing, JSON.stringify(step)).toEqual([]);
    expect(step.untouched, JSON.stringify(step)).toEqual([]);
    // The fixture's edit moves this edge: the control checks an answer that changes.
    expect(step.edge, JSON.stringify(step)).toBe(control.moves[2]);
  }, 180_000);
}
