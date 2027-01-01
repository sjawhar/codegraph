/**
 * L9 census reds (INFRA-6812, R9Lead-8 task step 3, scratch branch
 * infra-6812/r9-l9-census-red). Each arm is one ordinary edit of a large
 * TypeScript/Go/Python monorepo, reduced to a small workspace fixture. Every
 * arm asks what ruling 136 section 5 asks of an ordinary edit on a healthy
 * base: the sync stays on the keyed route, publishes the graph a fresh index
 * of the same tree holds, and (the scope arms) re-resolves no reference whose
 * inputs the edit did not change. The edit-shape census is on, so a keyed exit
 * is recorded with its site and the sync finishes on the fallback, as in
 * production; the failure message names the reason and the site.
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

const repo = 'github.com/example/l9-census';
const directories: string[] = [];
const IMPORTERS = 8;

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const manifest = (fields: Record<string, unknown>) => `${JSON.stringify(fields, null, 2)}\n`;
const rootManifest = (version: string) => manifest({
  name: 'fx', version, private: true, workspaces: ['packages/*'], devDependencies: { typescript: '5.6.0' },
});
const appManifest = (dependencies: Record<string, string>) => manifest({
  name: '@fx/app', version: '1.0.0', dependencies: { react: '18.3.0', zod: '3.23.0', '@fx/lib': 'workspace:*', ...dependencies },
});
const libManifest = (version: string) => manifest({ name: '@fx/lib', version, main: 'src/index.ts' });

/** A workspace monorepo: TS importers of an npm package and a workspace package, TSX, Go with a func field, Python, Markdown. */
function workspace(routes: boolean): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': rootManifest('1.0.0'),
    'packages/app/package.json': appManifest(routes ? { 'react-router-dom': '6.26.0' } : {}),
    'packages/lib/package.json': libManifest('1.0.0'),
    'packages/lib/src/index.ts': 'export function helper(value: string): number {\n  return value.length;\n}\n',
    'packages/app/src/View.tsx': "import { helper } from '@fx/lib';\nexport function View() {\n  return <section>{helper('view')}</section>;\n}\n",
    'scripts/tool.ts': 'export function tool(): number {\n  return 1;\n}\n',
    'go.mod': 'module example.com/fx\n\ngo 1.22\n',
    'svc/server.go': 'package svc\n\ntype Server struct {\n\tHandle func() int\n}\n\nfunc (s *Server) Run() int { return s.Handle() }\n',
    'svc/impl.go': 'package svc\n\nfunc impl() int { return 1 }\n\nfunc New() *Server { return &Server{Handle: impl} }\n',
    'util/util.go': 'package util\n\nfunc Util() int { return 2 }\n',
    'app/__init__.py': '',
    'app/helpers.py': 'def assist():\n    return 1\n',
    'app/main.py': 'from app import helpers\n\n\ndef main():\n    return helpers.assist()\n',
    'docs/guide.md': '# Guide\n\nThe first text.\n',
    'tsconfig.json': manifest({ compilerOptions: { strict: true, target: 'es2022' } }),
    'pyproject.toml': '[project]\nname = "fx"\nversion = "1.0.0"\n',
    'api/api.go': 'package api\n\nimport "example.com/fx/util"\n\nfunc Api() int { return util.Util() }\n',
    'packages/app/src/klass.ts': 'export const Klass = class {\n  run(): number {\n    return 1;\n  }\n};\n',
    'packages/lib/src/__mocks__/index.ts': 'export function helper(): number {\n  return 0;\n}\n',
  };
  for (let i = 0; i < IMPORTERS; i++) {
    files[`packages/app/src/f${i}.ts`] = `import { z } from 'zod';\nimport { helper } from '@fx/lib';\n` +
      `export function f${i}(): number {\n  return helper(z.string().parse('v${i}')) + outside${i}();\n}\n`;
  }
  if (routes) {
    files['packages/app/src/routes.tsx'] = "import { Route, Routes } from 'react-router-dom';\n" +
      'export function AppRoutes() {\n  return <Routes>\n    <Route path="/alpha" element={<div />} />\n' +
      '    <Route path="/zulu" element={<div />} />\n  </Routes>;\n}\n';
    files['packages/app/src/Menu.tsx'] = "import { Link } from 'react-router-dom';\n" +
      'export function Menu() {\n  return <nav><Link to="/zulu" /></nav>;\n}\n';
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l9-census-'));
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
  /** The ordinary edit, as a person makes it. */
  apply(root: string): void;
  /** Routes in the project (React Router): a JS-family edit meets the React Router retention gate. */
  routes?: boolean;
  /** References whose answers the edit cannot change: the keyed route must not resolve them again. */
  untouched: RegExp;
}

const importer = /^packages\/app\/src\/f\d+\.ts:/;
/** References in TypeScript importers, a Python module and a Go package that no arm's edit reaches. */
const unrelated = /^(?:packages\/app\/src\/f\d+\.ts|app\/main\.py|api\/api\.go):/;
const ARMS: Record<string, Arm> = {
  'a TypeScript body edit of a non-test script': { apply: root => edit(root, 'scripts/tool.ts', 'return 1;', 'return 2;'), untouched: unrelated },
  'a TypeScript body edit of a non-test script in a React Router project': {
    routes: true, apply: root => edit(root, 'scripts/tool.ts', 'return 1;', 'return 2;'), untouched: unrelated,
  },
  'a TSX body edit': { apply: root => edit(root, 'packages/app/src/View.tsx', "helper('view')", "helper('view2')"), untouched: unrelated },
  'a TypeScript importer body edit': {
    apply: root => edit(root, 'packages/app/src/f0.ts', "'v0'", "'w0'"), untouched: /^(?:packages\/app\/src\/f[1-9]\d*\.ts|app\/main\.py|api\/api\.go):/,
  },
  'a body edit of a TypeScript module that every importer imports': {
    apply: root => edit(root, 'packages/lib/src/index.ts', 'return value.length;', 'return value.length + 1;'), untouched: unrelated,
  },
  'a body edit of a file with a class expression': {
    apply: root => edit(root, 'packages/app/src/klass.ts', 'return 1;', 'return 2;'), untouched: unrelated,
  },
  'a body edit of a manual mock': {
    apply: root => edit(root, 'packages/lib/src/__mocks__/index.ts', 'return 0;', 'return 3;'), untouched: unrelated,
  },
  'a Go body edit': { apply: root => edit(root, 'util/util.go', 'return 2', 'return 3'), untouched: unrelated },
  'a Go edit that adds an import of a module package': {
    apply: root => edit(root, 'svc/impl.go', 'package svc\n\nfunc impl() int { return 1 }',
      'package svc\n\nimport "example.com/fx/util"\n\nfunc impl() int { return util.Util() }'), untouched: unrelated,
  },
  'a Go file added in a new package': {
    apply: root => write(root, 'extra/extra.go', 'package extra\n\nfunc Extra() int { return 4 }\n'), untouched: unrelated,
  },
  'a go.mod require edit': {
    apply: root => edit(root, 'go.mod', 'go 1.22\n', 'go 1.22\n\nrequire example.com/dep v1.0.0\n'), untouched: unrelated,
  },
  'a Python body edit': { apply: root => edit(root, 'app/helpers.py', 'return 1', 'return 2'), untouched: unrelated },
  'a Python file added in another package': {
    apply: root => write(root, 'other/extra.py', 'def extra():\n    return 3\n'), untouched: unrelated,
  },
  'a version bump in pyproject.toml': {
    apply: root => edit(root, 'pyproject.toml', 'version = "1.0.0"', 'version = "1.0.1"'), untouched: unrelated,
  },
  'a Markdown body edit': { apply: root => edit(root, 'docs/guide.md', 'The first text.', 'The second text.'), untouched: unrelated },
  'a version bump in a workspace package.json': {
    apply: root => write(root, 'packages/lib/package.json', libManifest('1.0.1')), untouched: unrelated,
  },
  'a version bump in the root package.json': {
    apply: root => write(root, 'package.json', rootManifest('1.0.1')), untouched: unrelated,
  },
  'a dependency added to a workspace package.json': {
    apply: root => write(root, 'packages/app/package.json', appManifest({ 'left-pad': '1.3.0' })), untouched: unrelated,
  },
  'a tsconfig.json option edit': {
    apply: root => write(root, 'tsconfig.json', manifest({ compilerOptions: { strict: false, target: 'es2022' } })), untouched: unrelated,
  },
  'a TypeScript file added': {
    apply: root => write(root, 'packages/app/src/added.ts', 'export function added(): number {\n  return 5;\n}\n'), untouched: unrelated,
  },
  'a TypeScript file deleted': { apply: root => fs.rmSync(path.join(root, 'scripts/tool.ts')), untouched: unrelated },
};

test.runIf(process.platform === 'linux').each(Object.keys(ARMS))('L9 census: %s stays keyed with fresh-index parity', async name => {
  const arm = ARMS[name]!;
  const { checkout, generation, directory } = await fixture(workspace(arm.routes ?? false));
  arm.apply(checkout.root);
  const measured = await observeSync(checkout, directory);
  const parity = await parityProblem(checkout, generation);
  const untouched = measured.attempts.filter(attempt => arm.untouched.test(attempt));
  const step = {
    arm: name, route: measured.execution?.route ?? null, reason: measured.execution?.reason ?? null,
    exits: measured.exits, producerVisits: measured.execution?.producerVisits ?? null,
    attempts: measured.attempts.length, attemptsSample: measured.attempts.slice(0, 6),
    untouchedAttempts: untouched.length, untouchedSample: untouched.slice(0, 6), parity,
  };
  console.log(`L9_CENSUS ${JSON.stringify(step)}`);
  expect(step.route, JSON.stringify(step)).toBe('keyed');
  expect(step.exits, JSON.stringify(step)).toEqual([]);
  expect(step.parity, JSON.stringify(step)).toBeNull();
  expect(step.untouchedAttempts, JSON.stringify(step)).toBe(0);
}, 180_000);

// In-run controls: each check above must be able to fail for the defect it looks for.
test.runIf(process.platform === 'linux')('L9 census control: the parity check sees a tree the sync did not publish', async () => {
  const { checkout, generation, directory } = await fixture(workspace(false));
  edit(checkout.root, 'app/helpers.py', 'return 1', 'return 2');
  const measured = await observeSync(checkout, directory);
  expect(measured.execution?.route).toBe('keyed');
  write(checkout.root, 'app/unseen.py', 'def unseen():\n    return 9\n');
  expect(await parityProblem(checkout, generation)).toMatch(/differs from a fresh index/);
}, 180_000);

test.runIf(process.platform === 'linux')('L9 census control: the attempt count sees the edited importer', async () => {
  const { checkout, directory } = await fixture(workspace(false));
  edit(checkout.root, 'packages/app/src/f0.ts', "'v0'", "'w0'");
  const measured = await observeSync(checkout, directory);
  expect(measured.execution?.route).toBe('keyed');
  expect(measured.attempts.filter(attempt => /^packages\/app\/src\/f0\.ts:/.test(attempt)).length).toBeGreaterThan(0);
}, 180_000);
