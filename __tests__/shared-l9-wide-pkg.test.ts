/**
 * L9 census items 3 and 6 (INFRA-6812, R9Lead-8, branch infra-6812/r9-l9-wide-pkg): the
 * controls for the keys a package.json or tsconfig.json edit reaches. A reference reader no
 * longer posts `workspace-set`, `alias-config` or `declared-package` at the key '': it posts
 * the derived workspace map (`workspace-fingerprint`) and the alias map of each config folder
 * (`alias-map`) as resolver inputs, and what each scope manifest says of its package name
 * (declaredPackageKey), and a reader of the project's own package names posts whether they held
 * its name (inventoryKey, `project-package-inventory`). The census arms
 * (shared-l9-census-red.test.ts) show that a version bump, an unrelated dependency or a tsconfig
 * option re-resolves no reader; the `L9 package arm` here (red before the fix: at 2a56d225 a
 * version bump re-resolves every installed-package importer) shows the same for a reader of an
 * installed package. Each control here is an
 * edit that does change an importer's answer: the keyed sync must re-resolve the importer and
 * publish what a fresh index of the tree holds. Its planted arm drops the one key that carries
 * the change from the posting lookup, and a fresh index must then reject the published graph.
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
import * as selection from '../src/shared/dependency-selection';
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
/** An over-narrowing planted in the selection: the posting lookup yields no reader at a matching address. */
type Plant = (kind: string, key: string) => boolean;

async function observeSync(checkout: SharedCheckout, directory: string, plant?: Plant) {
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
  const selectChangedReaders = selection.selectChangedReaders;
  const planted = plant && vi.spyOn(selection, 'selectChangedReaders').mockImplementation((views, postings, change) =>
    selectChangedReaders(views, new Proxy(postings, {
      get: (target, property) => property === 'readers'
        ? (address: selection.LookupAddress) => plant(...address) ? [] : target.readers(address)
        : Reflect.get(target, property, target) as unknown,
    }), change));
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
    planted?.mockRestore();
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


const libAlt = 'export function helper(value: string): number {\n  return value.length * 2;\n}\n';
const aliasConfig = (target: string) => manifest({ compilerOptions: { baseUrl: '.', paths: { '@alias/*': [`${target}/*`] } } });
const nearConfig = (target: string) => manifest({ compilerOptions: { baseUrl: '.', paths: { '@near/*': [`${target}/*`] } } });
const lx = (value: number) => `export function lx(): number {\n  return ${value};\n}\n`;

interface Control {
  /** Files the control adds to the census workspace. */
  files: Record<string, string>;
  /** The edit, which changes the answer of the `reached` references. */
  apply(root: string): void;
  reached: RegExp;
  /** The addresses whose postings carry the change: the planted arm drops them. */
  carriedBy: Plant;
}

const workspaceMap: Plant = (kind, key) => kind === 'input-operation' && key.includes('"workspace-fingerprint"');
const aliasMap: Plant = (kind, key) => kind === 'input-operation' && key.includes('"alias-map"');
const declaredPackage: Plant = kind => kind === 'declared-package';
const libImporter = /^packages\/app\/src\/f\d+\.ts:(?:imports:@fx\/lib|imports:helper|calls:helper)$/;

const CONTROLS: Record<string, Control> = {
  'a workspace package main moves to another file': {
    files: { 'packages/lib/src/alt.ts': libAlt },
    apply: root => write(root, 'packages/lib/package.json', manifest({ name: '@fx/lib', version: '1.0.0', main: 'src/alt.ts' })),
    reached: libImporter, carriedBy: workspaceMap,
  },
  'a workspace package is renamed': {
    files: {},
    apply: root => write(root, 'packages/lib/package.json', manifest({ name: '@fx/lib2', version: '1.0.0', main: 'src/index.ts' })),
    reached: libImporter, carriedBy: workspaceMap,
  },
  'a root tsconfig.json path alias moves': {
    files: {
      'tsconfig.json': aliasConfig('alias-one'), 'alias-one/x.ts': lx(1), 'alias-two/x.ts': lx(2),
      'scripts/use-alias.ts': "import { lx } from '@alias/x';\nexport function useLx(): number {\n  return lx();\n}\n",
    },
    apply: root => write(root, 'tsconfig.json', aliasConfig('alias-two')),
    reached: /^scripts\/use-alias\.ts:/, carriedBy: aliasMap,
  },
  'a workspace tsconfig.json path alias moves': {
    files: {
      'packages/app/tsconfig.json': nearConfig('near-one'), 'packages/app/near-one/x.ts': lx(1), 'packages/app/near-two/x.ts': lx(2),
      'packages/app/src/near.ts': "import { lx } from '@near/x';\nexport function useNear(): number {\n  return lx();\n}\n",
    },
    apply: root => write(root, 'packages/app/tsconfig.json', nearConfig('near-two')),
    reached: /^packages\/app\/src\/near\.ts:/, carriedBy: aliasMap,
  },
  'a workspace package.json declares a name a baseUrl import used': {
    files: {
      'tsconfig.json': manifest({ compilerOptions: { baseUrl: '.' } }),
      'utils/index.ts': 'export function u1(): number {\n  return 1;\n}\n',
      'packages/app/src/use-utils.ts': "import { u1 } from 'utils';\nexport function useUtils(): number {\n  return u1();\n}\n",
    },
    apply: root => write(root, 'packages/app/package.json', appManifest({ utils: '1.0.0' })),
    reached: /^packages\/app\/src\/use-utils\.ts:/, carriedBy: declaredPackage,
  },
};

test.runIf(process.platform === 'linux').each(Object.keys(CONTROLS))('L9 package control: %s re-resolves its readers with fresh-index parity', async name => {
  const control = CONTROLS[name]!;
  const { checkout, generation, directory } = await fixture({ ...workspace(false), ...control.files });
  control.apply(checkout.root);
  const measured = await observeSync(checkout, directory);
  const parity = await parityProblem(checkout, generation);
  const reached = measured.attempts.filter(attempt => control.reached.test(attempt));
  const step = { control: name, route: measured.execution?.route ?? null, exits: measured.exits, attempts: measured.attempts.length, reached, parity };
  console.log(`L9_PKG_CONTROL ${JSON.stringify(step)}`);
  expect(step.route, JSON.stringify(step)).toBe('keyed');
  expect(step.exits, JSON.stringify(step)).toEqual([]);
  expect(step.reached.length, JSON.stringify(step)).toBeGreaterThan(0);
  expect(step.parity, JSON.stringify(step)).toBeNull();
}, 180_000);

// The planted arms: with the key that carries the change dropped from the posting lookup, no
// reader is re-resolved for it and a fresh index of the tree rejects the published graph. So the
// controls above pass because those keys select the readers, not because the edit is inert.
const PLANTED = ['a workspace package main moves to another file', 'a root tsconfig.json path alias moves',
  'a workspace package.json declares a name a baseUrl import used'];
test.runIf(process.platform === 'linux').each(PLANTED)('L9 package control, planted over-narrowing: %s', async name => {
  const control = CONTROLS[name]!;
  const { checkout, generation, directory } = await fixture({ ...workspace(false), ...control.files });
  control.apply(checkout.root);
  const measured = await observeSync(checkout, directory, control.carriedBy);
  const parity = await parityProblem(checkout, generation);
  const reached = measured.attempts.filter(attempt => control.reached.test(attempt));
  console.log(`L9_PKG_PLANTED ${JSON.stringify({ control: name, route: measured.execution?.route ?? null, reached, parity })}`);
  expect(measured.execution?.route).toBe('keyed');
  expect(reached).toEqual([]);
  expect(parity).toMatch(/differs from a fresh index/);
}, 180_000);

// ---- project-package-inventory: readers of a package installed in node_modules that no manifest declares ----

/**
 * isInstalledPackage reads the names of the project's own packages (projectPackageNames): the
 * package.json at or above every indexed folder. Its readers exist only where node_modules holds the
 * package. tools/ is no workspace member, so a change there reaches no workspace map.
 */
const installed: Record<string, string> = {
  'node_modules/foo/package.json': manifest({ name: 'foo', version: '1.0.0', main: 'index.js' }),
  'node_modules/foo/index.js': 'exports.x = function x() { return 2; };\n',
  'scripts/use-foo.ts': "import { x } from 'foo';\nexport function useFoo(): number {\n  return x();\n}\n",
  'tools/package.json': manifest({ name: 'tools', version: '1.0.0' }),
  'tools/index.ts': 'export function x(): number {\n  return 1;\n}\n',
};
const installedReader = /^scripts\/use-foo\.ts:/;
/** The census's references that no package.json edit reaches (shared-l9-census-red.test.ts). */
const unrelated = /^(?:packages\/app\/src\/f\d+\.ts|app\/main\.py|api\/api\.go):/;
const inventory: Plant = kind => kind === 'project-package-inventory';

test.runIf(process.platform === 'linux')('L9 package arm: a version bump beside an installed package import re-resolves no reader of it', async () => {
  const { checkout, generation, directory } = await fixture({ ...workspace(false), ...installed });
  write(checkout.root, 'tools/package.json', manifest({ name: 'tools', version: '1.0.1' }));
  const measured = await observeSync(checkout, directory);
  const parity = await parityProblem(checkout, generation);
  const untouched = measured.attempts.filter(attempt => installedReader.test(attempt) || unrelated.test(attempt));
  const step = { route: measured.execution?.route ?? null, exits: measured.exits, attempts: measured.attempts.length, untouched, parity };
  console.log(`L9_PKG_ARM ${JSON.stringify(step)}`);
  expect(step.route, JSON.stringify(step)).toBe('keyed');
  expect(step.exits, JSON.stringify(step)).toEqual([]);
  expect(step.parity, JSON.stringify(step)).toBeNull();
  expect(step.untouched, JSON.stringify(step)).toEqual([]);
}, 180_000);

const renameToInstalled = (root: string) => write(root, 'tools/package.json', manifest({ name: 'foo', version: '1.0.0' }));

test.runIf(process.platform === 'linux')('L9 package control: a package of the project takes an installed name and re-resolves its readers', async () => {
  const { checkout, generation, directory } = await fixture({ ...workspace(false), ...installed });
  renameToInstalled(checkout.root);
  const measured = await observeSync(checkout, directory);
  const parity = await parityProblem(checkout, generation);
  const reached = measured.attempts.filter(attempt => installedReader.test(attempt));
  const step = { route: measured.execution?.route ?? null, exits: measured.exits, reached, parity };
  console.log(`L9_PKG_CONTROL ${JSON.stringify(step)}`);
  expect(step.route, JSON.stringify(step)).toBe('keyed');
  expect(step.exits, JSON.stringify(step)).toEqual([]);
  expect(step.reached.length, JSON.stringify(step)).toBeGreaterThan(0);
  expect(step.parity, JSON.stringify(step)).toBeNull();
}, 180_000);

test.runIf(process.platform === 'linux')('L9 package control, planted over-narrowing: a package of the project takes an installed name', async () => {
  const { checkout, generation, directory } = await fixture({ ...workspace(false), ...installed });
  renameToInstalled(checkout.root);
  const measured = await observeSync(checkout, directory, inventory);
  const parity = await parityProblem(checkout, generation);
  const reached = measured.attempts.filter(attempt => installedReader.test(attempt));
  console.log(`L9_PKG_PLANTED ${JSON.stringify({ control: 'installed name', route: measured.execution?.route ?? null, reached, parity })}`);
  expect(measured.execution?.route).toBe('keyed');
  expect(reached).toEqual([]);
  expect(parity).toMatch(/differs from a fresh index/);
}, 180_000);
