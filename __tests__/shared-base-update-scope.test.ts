import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { getAllFrameworkResolvers, registerFrameworkResolver } from '../src/resolution/frameworks';
import type { FrameworkResolver } from '../src/resolution/types';
import { isResolutionInput, RESOLUTION_INPUTS, type BaseResolutionScope } from '../src/shared/base-resolution-scope';
import { BaseResolutionReplay } from '../src/shared/base-resolution-replay';
import { buildBase, updateBase } from '../src/shared/build';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import * as selection from '../src/shared/dependency-selection';
import type { BaseManifest } from '../src/shared/store';

// Plan t3s, in process: `base update` resolves only its changed scope, and each
// update's edge rows equal a fresh full build of the same commit.
const repo = 'github.com/example/scoped-update';
const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests; these read graph rows only.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Write each file, or delete it where the content is null. */
function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, content] of Object.entries(files)) {
    const filename = path.join(root, file);
    if (content === null) {
      fs.unlinkSync(filename);
    } else {
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, content);
    }
  }
}

function commit(root: string, message: string): string {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message);
  return git(root, 'rev-parse', 'HEAD');
}

function readValue<T>(database: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(database, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

// Timestamps and surrogate SQL IDs can differ between two correct builds.
function graphRows(db: DatabaseSync) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['updated_at'], edges: ['id'], unresolved_refs: ['id'],
  }).map(([table, ignored]) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => String(name))
      .filter(name => !ignored.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

interface Generation { manifest: BaseManifest & { resolutionScope?: BaseResolutionScope }; database: string }

interface ScopedRepository {
  root: string;
  store: string;
  build(): Promise<Generation>;
  update(parent: Generation): Promise<Generation & { resolved: string[] }>;
  change(files: Record<string, string | null>): string;
}

function scopedRepository(files: Record<string, string>): ScopedRepository {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scoped-update-')));
  directories.push(directory);
  const root = path.join(directory, 'source');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config', 'codegraph');
  fs.mkdirSync(root);
  fs.mkdirSync(config, { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', path.dirname(config));
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', '');
  for (const trace of ['CODEGRAPH_TRACE_PARSE', 'CODEGRAPH_TRACE_RESOLVE', 'CODEGRAPH_TRACE_SHARED_PHASES',
    'CODEGRAPH_SHARED_PHASE_SNAPSHOTS']) vi.stubEnv(trace, '');
  fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, 'init', '-q', '--initial-branch=main');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'remote', 'add', 'origin', `https://${repo}.git`);
  writeFiles(root, files);
  commit(root, 'Parent');
  const generation = (manifest: BaseManifest) => ({
    manifest, database: path.join(store, repo, 'bases', manifest.generation, 'codegraph.db'),
  });
  let traces = 0;
  return {
    root, store,
    build: async () => generation(await buildBase(repo)),
    async update(parent) {
      const trace = path.join(directory, `resolved-${traces++}.log`);
      vi.stubEnv('CODEGRAPH_TRACE_RESOLVE', trace);
      try {
        const updated = generation(await updateBase(repo, parent.manifest.generation));
        return { ...updated, resolved: resolvedPaths(trace) };
      } finally { vi.stubEnv('CODEGRAPH_TRACE_RESOLVE', ''); }
    },
    change: changed => {
      writeFiles(root, changed);
      return commit(root, 'Change');
    },
  };
}

/** The distinct paths of a complete resolve trace: its final line ends with a newline and counts them. */
function resolvedPaths(trace: string): string[] {
  const text = fs.readFileSync(trace, 'utf8');
  expect(text.endsWith('\n'), JSON.stringify(text)).toBe(true);
  const lines = text.slice(0, -1).split('\n');
  const completion = lines.pop();
  const paths = [...new Set(lines)].sort();
  expect(lines).toHaveLength(paths.length);
  expect(completion).toBe(`#complete ${paths.length}`);
  return paths;
}

/** The update's graph equals a fresh full build of the same commit, on edges and not only nodes. */
async function expectFreshGraph(repository: ScopedRepository, updated: Generation): Promise<Generation> {
  const fresh = await repository.build();
  const rows = readValue(fresh.database, graphRows);
  expect(rows.edges.length).toBeGreaterThan(0);
  expect(readValue(updated.database, graphRows)).toEqual(rows);
  return fresh;
}

const reactPackage = JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^7.0.0' } });
const screen = 'export function Screen() { return null; }\n';
const routeTable = "import { Screen } from './screen';\nexport const routes = [{ path: '/new', Component: Screen }];\n";
const router = "import { createBrowserRouter } from 'react-router-dom';\nimport { routes } from './routes';\nexport const router = createBrowserRouter(routes);\n";
const unrelated = 'function isolated() {}\nexport function reader() { isolated(); }\n';
const unrelatedFiles = () => ({ 'unrelated.ts': unrelated });
const reactRoutes = {
  'package.json': reactPackage, 'screen.tsx': screen, 'routes.tsx': routeTable, 'router.tsx': router, 'unrelated.ts': unrelated,
};

function postings(db: DatabaseSync, kind: string) {
  return db.prepare(`SELECT p.key, coalesce(r.file_path, x.file_path) AS file, coalesce(r.line, x.line) AS line
    FROM resolution_dependency_posting p LEFT JOIN raw_unresolved_refs r ON r.id = p.producer
    LEFT JOIN resolution_post_extract_refs x ON x.id = p.producer
    WHERE p.kind = ? ORDER BY p.key, file, line`).all(kind);
}

const aliasMap = (directory: string) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': [`${directory}/*`] } } });
const aliasTree = {
  'tsconfig.json': aliasMap('lib1'),
  'lib1/u.ts': 'export function foo() { return 1; }\n',
  'lib2/u.ts': 'export function foo() { return 2; }\n',
  'c.ts': "import { foo } from '@lib/u';\nexport function bar() { return foo(); }\n",
  'unrelated.ts': unrelated,
};

/** The readers posted at each input operation of `file`: '0' for an unowned read, else the reader's path. */
function inputReaders(database: string, file: string) {
  return readValue(database, db => db.prepare(`SELECT p.key, group_concat(DISTINCT CASE p.producer WHEN 0 THEN '0'
      ELSE coalesce(r.file_path, x.file_path) END) AS readers
    FROM resolution_dependency_posting p LEFT JOIN raw_unresolved_refs r ON r.id = p.producer
    LEFT JOIN resolution_post_extract_refs x ON x.id = p.producer
    WHERE p.kind = 'input-operation' AND instr(p.key, ?) > 0 GROUP BY p.key ORDER BY p.key`).all(JSON.stringify(file)));
}

// A route table that names Screen without importing it: the framework's appended
// reference (resolution_post_extract_refs) is the file's only reader of Screen.
const appendedOnlyRoutes = { ...reactRoutes, 'routes.tsx': "export const routes = [{ path: '/new', Component: Screen }];\n" };

describe.runIf(process.platform === 'linux')('scoped base update (review findings)', () => {
  test('replays a retained appended route reference without a second framework order posting (High 3)', async () => {
    const repository = scopedRepository(appendedOnlyRoutes);
    const parent = await repository.build();
    // The shape is live: routes.tsx has no raw reference, only the appended one.
    expect(readValue(parent.database, db => [
      db.prepare("SELECT count(*) AS n FROM raw_unresolved_refs WHERE file_path = 'routes.tsx'").get()?.n,
      db.prepare("SELECT reference_name AS name FROM resolution_post_extract_refs WHERE file_path = 'routes.tsx'").all(),
    ])).toEqual([0, [{ name: 'Screen' }]]);
    // The appended reader also posts R9's catch-all `scope` key, which every edit touches until ruling 191's
    // D4 removes it. Hide that key's readers so the edit below leaves routes.tsx out of scope and replays it.
    const select = selection.selectChangedReaders;
    const spy = vi.spyOn(selection, 'selectChangedReaders').mockImplementation((views, postings, change) =>
      select(views, { ...postings, readers: address => address[0] === 'scope' ? [] : postings.readers(address) }, change));
    repository.change({ 'unrelated.ts': `\n${unrelated}` });
    const updated = await repository.update(parent);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(updated.resolved).toEqual(['unrelated.ts']);
    const fresh = await expectFreshGraph(repository, updated);
    const order = readValue(fresh.database, db => postings(db, 'framework-reference-order'));
    expect(order).toEqual([expect.objectContaining({ file: 'routes.tsx' })]);
    expect(readValue(updated.database, db => postings(db, 'framework-reference-order'))).toEqual(order);
  }, 180_000);

  test('re-resolves an appended reference whose only reader posting is post-extract (High 1)', async () => {
    const repository = scopedRepository(appendedOnlyRoutes);
    const parent = await repository.build();
    // Screen moves down a line: its node ID changes, and the route's appended reference must follow it.
    repository.change({ 'screen.tsx': `\n${screen}` });
    const updated = await repository.update(parent);
    const fresh = await expectFreshGraph(repository, updated);
    const routeTarget = (database: string) => readValue(database, db => db.prepare(`SELECT e.target FROM edges e
      JOIN nodes s ON s.id = e.source WHERE s.kind = 'route' AND s.name = '/new' AND e.kind = 'references'`).all());
    expect(routeTarget(fresh.database)).not.toEqual(routeTarget(parent.database));
    expect(routeTarget(updated.database)).toEqual(routeTarget(fresh.database));
    expect(updated.resolved).toContain('routes.tsx');
    expect(updated.manifest.resolutionScope?.expectedFiles).toContain('routes.tsx');
  }, 180_000);

  test('keeps an unowned read of a retained input beside its owned readers (High 2)', async () => {
    const repository = scopedRepository(aliasTree);
    const parent = await repository.build();
    const owned = inputReaders(parent.database, 'tsconfig.json').filter(({ readers }) => readers === 'c.ts');
    expect(owned.length).toBeGreaterThan(0);
    // An unowned read of the same input beside its owned reader, as the package-name sweep makes of
    // package.json (src/resolution/index.ts projectPackageNames): the parent posts producer 0 there too.
    fs.chmodSync(parent.database, 0o600);
    const db = new DatabaseSync(parent.database);
    try {
      for (const { key } of owned) {
        db.prepare("INSERT INTO resolution_dependency_posting VALUES ('input-operation', ?, 0, 0)").run(String(key));
      }
      db.exec('INSERT OR IGNORE INTO resolution_dependency_seal VALUES (1)');
    } finally { db.close(); }
    fs.chmodSync(parent.database, 0o400);
    const expected = owned.map(({ key }) => ({ key, readers: '0,c.ts' }));
    expect(inputReaders(parent.database, 'tsconfig.json').filter(({ readers }) => readers !== '0')).toEqual(expected);

    // An unrelated edit retains c.ts and the tsconfig.json witness, so it keeps both kinds of reader.
    repository.change({ 'unrelated.ts': `\n${unrelated}` });
    const retained = await repository.update(parent);
    expect(retained.resolved).toEqual(['unrelated.ts']);
    expect(inputReaders(retained.database, 'tsconfig.json').filter(({ readers }) => readers !== '0')).toEqual(expected);

    // The next change to that operation (the file's kind: removing it) cannot be narrowed to the owned reader.
    repository.change({ 'tsconfig.json': null });
    const next = await repository.update(retained);
    await expectFreshGraph(repository, next);
    expect(next.manifest.resolutionScope).toMatchObject({
      wholeProjectReason: 'resolution-input-forces-project', forcingInputs: ['tsconfig.json'],
      expectedFiles: ['c.ts', 'unrelated.ts'], resolvedFiles: ['c.ts', 'unrelated.ts'],
    });
  }, 180_000);

  test('records every changed resolution input when one of them forces the project (Medium 4)', async () => {
    const repository = scopedRepository(aliasTree);
    const parent = await repository.build();
    // A new composer.json changes framework detection, which no reader owns, beside a narrowable tsconfig.json change.
    repository.change({ 'composer.json': '{"require":{}}\n', 'tsconfig.json': aliasMap('lib2') });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    const everyReader = ['c.ts', 'unrelated.ts'];
    expect(updated.resolved).toEqual(everyReader);
    expect(updated.manifest.resolutionScope).toMatchObject({
      wholeProjectReason: 'resolution-input-forces-project', forcingInputs: ['composer.json'],
      resolutionInputs: [{ path: 'composer.json', files: everyReader }, { path: 'tsconfig.json', files: ['c.ts'] }],
    });
  }, 180_000);

  test('credits an input only with the readers its own change selects (Medium 4)', async () => {
    const repository = scopedRepository({
      ...reactRoutes, 'pyproject.toml': '[project]\nname = "tool"\n', 'tool.py': 'def run():\n    return helper()\n\ndef helper():\n    return 1\n',
    });
    const parent = await repository.build();
    // Hide R9's catch-all `scope` key, which every edit touches until ruling 191's D4 removes it; it
    // would credit the route files to any input.
    const select = selection.selectChangedReaders;
    vi.spyOn(selection, 'selectChangedReaders').mockImplementation((views, postings, change) =>
      select(views, { ...postings, readers: address => address[0] === 'scope' ? [] : postings.readers(address) }, change));
    const inputRow = (updated: Generation) => updated.manifest.resolutionScope?.resolutionInputs.find(input => input.path === 'pyproject.toml');
    repository.change({ 'pyproject.toml': '[project]\nname = "tool2"\n' });
    const alone = inputRow(await repository.update(parent));
    expect(alone).toEqual({ path: 'pyproject.toml', files: [] });
    // The same input change beside a route edit (routes.tsx's framework output moves to /old) that
    // changes post-extract nodes: those readers are the route edit's, not pyproject.toml's.
    repository.change({ 'routes.tsx': routeTable.replace("'/new'", "'/old'") });
    const combined = await repository.update(parent);
    expect(combined.manifest.resolutionScope?.filesChanged).toEqual(['pyproject.toml', 'routes.tsx']);
    expect(inputRow(combined)).toEqual(alone);
    vi.mocked(selection.selectChangedReaders).mockRestore();
    await expectFreshGraph(repository, combined);
  }, 240_000);

  test('selects once for any number of changed resolution inputs (Medium 5)', async () => {
    const packages = ['a', 'b', 'c'];
    const manifest = (name: string, version: string) => JSON.stringify({ name, version, main: 'index.ts' });
    const repository = scopedRepository({
      ...unrelatedFiles(),
      ...Object.fromEntries(packages.flatMap(name => [
        [`${name}/package.json`, manifest(name, '1.0.0')], [`${name}/index.ts`, `export function ${name}() { return 1; }\n`],
      ])),
    });
    const parent = await repository.build();
    repository.change(Object.fromEntries(packages.map(name => [`${name}/package.json`, manifest(name, '1.0.1')])));
    // Count the shared selection's sources and their whole-graph post-extract node delta passes.
    const source = selection.parentBaseSelectionSource;
    let sources = 0;
    let deltaPasses = 0;
    vi.spyOn(selection, 'parentBaseSelectionSource').mockImplementation((db, input) => {
      sources++;
      const real = source(db, input);
      const delta = real.change.postExtractChanges;
      return { ...real, change: { ...real.change, postExtractChanges: { [Symbol.iterator]: () => { deltaPasses++; return delta[Symbol.iterator](); } } } };
    });
    const updated = await repository.update(parent);
    vi.mocked(selection.parentBaseSelectionSource).mockRestore();
    expect(updated.manifest.resolutionScope?.resolutionInputs.map(input => input.path)).toEqual(packages.map(name => `${name}/package.json`));
    expect({ sources, deltaPasses }).toEqual({ sources: 1, deltaPasses: 1 });
    await expectFreshGraph(repository, updated);
  }, 180_000);

  test('reads each changed path from the target node copy by index (Medium 5)', async () => {
    const repository = scopedRepository(aliasTree);
    const parent = await repository.build();
    repository.change({ 'c.ts': `\n${aliasTree['c.ts']}` });
    // The bundle read of R9's working-database adapter (dependency-selection.ts, `temp.before_nodes`).
    const plans: string[] = [];
    const source = selection.parentBaseSelectionSource;
    vi.spyOn(selection, 'parentBaseSelectionSource').mockImplementation((db, input) => {
      plans.push(...db.prepare('EXPLAIN QUERY PLAN SELECT id FROM temp.before_nodes WHERE file_path = ? ORDER BY raw_order')
        .all('c.ts').map(row => String(row.detail)));
      return source(db, input);
    });
    const updated = await repository.update(parent);
    vi.mocked(selection.parentBaseSelectionSource).mockRestore();
    expect(updated.resolved).toEqual(['c.ts']);
    expect(plans).toEqual([expect.stringMatching(/^SEARCH (?:temp\.)?before_nodes USING (?:COVERING )?INDEX \S+ \(file_path=\?\)$/)]);
  }, 180_000);

  test('an unread nested go.mod selects no reader and forces nothing (Medium 6)', async () => {
    const repository = scopedRepository({ ...aliasTree, 'docs/sample/go.mod': 'module example.com/sample\n\ngo 1.21\n' });
    const parent = await repository.build();
    repository.change({ 'docs/sample/go.mod': 'module example.com/sample2\n\ngo 1.21\n' });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    expect(updated.resolved).toEqual([]);
    expect(updated.manifest.resolutionScope).toMatchObject({
      expectedFiles: [], resolvedFiles: [], resolutionInputs: [{ path: 'docs/sample/go.mod', files: [] }],
    });
    expect(updated.manifest.resolutionScope?.wholeProjectReason).toBeUndefined();
    expect(updated.manifest.resolutionScope?.forcingInputs).toBeUndefined();
  }, 180_000);

  test('a go.mod the resolver read narrows to its readers (Medium 6)', async () => {
    const repository = scopedRepository({
      ...aliasTree,
      'go.mod': 'module example.com/a\n\ngo 1.21\n',
      'main.go': 'package main\n\nimport "example.com/a/pkg"\n\nfunc main() { pkg.Run() }\n',
      'pkg/p.go': 'package pkg\n\nfunc Run() { helper() }\n\nfunc helper() {}\n',
    });
    const parent = await repository.build();
    repository.change({ 'go.mod': 'module example.com/b\n\ngo 1.21\n' });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    expect(updated.resolved).toEqual(['main.go']);
    expect(updated.manifest.resolutionScope).toMatchObject({ resolutionInputs: [{ path: 'go.mod', files: ['main.go'] }] });
    expect(updated.manifest.resolutionScope?.wholeProjectReason).toBeUndefined();
  }, 180_000);

  test('reports a tsconfig extends target as the changed resolution input (Medium 7)', async () => {
    const repository = scopedRepository({
      ...aliasTree, 'tsconfig.json': JSON.stringify({ extends: './config/aliases.json' }), 'config/aliases.json': aliasMap('../lib1'),
    });
    const parent = await repository.build();
    expect(readValue(parent.database, db => db.prepare(`SELECT t.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND s.name = 'bar'`).all())).toEqual([{ path: 'lib1/u.ts' }]);
    repository.change({ 'config/aliases.json': aliasMap('../lib2') });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    expect(readValue(updated.database, db => db.prepare(`SELECT t.file_path AS path FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND s.name = 'bar'`).all())).toEqual([{ path: 'lib2/u.ts' }]);
    expect(updated.resolved).toEqual(['c.ts']);
    expect(updated.manifest.resolutionScope?.resolutionInputs).toEqual([{ path: 'config/aliases.json', files: ['c.ts'] }]);
  }, 180_000);

  test('names the resolver configuration the engine reads in its input inventory (Medium 7)', () => {
    for (const file of ['angular.json', 'apps/web/angular.json', 'nx.json', 'conf/application.conf', 'tsconfig.base.json', 'package.json']) {
      expect(isResolutionInput(file), file).toBe(true);
    }
    // package.json is read both ways: owned by each importer, and unowned by the package-name sweep.
    const packageInput = RESOLUTION_INPUTS.find(input => input.path.test('package.json'));
    expect([...new Set(packageInput?.reads.map(read => read.owned))].sort()).toEqual([false, true]);
  });

  test('re-resolves a reader of a tracked file a framework detects itself by (round 2 High)', async () => {
    // A registered framework reads tracked, non-source routing.rule to detect itself. The read is covered by
    // the snapshot's file digest, so it leaves no input witness; caller.ts's only posting that the change can
    // reach is R9's `scope|project`. The changed path must still reach the shared selection.
    const framework: FrameworkResolver = {
      name: 'routing-rule-fixture',
      languages: ['typescript'],
      detect: context => context.readFile('routing.rule')?.trim() === 'on',
      claimsReference: name => name === 'route',
      resolve(ref, context) {
        const target = ref.referenceName === 'route' ? context.getNodesByName('chosen')[0] : undefined;
        return target ? { original: ref, targetNodeId: target.id, confidence: 1, resolvedBy: 'framework' } : null;
      },
    };
    registerFrameworkResolver(framework);
    try {
      const repository = scopedRepository({
        ...unrelatedFiles(), 'routing.rule': 'on\n',
        'chosen.ts': 'export function chosen() { return 1; }\n',
        'caller.ts': 'export function caller() { return route(); }\n',
      });
      const parent = await repository.build();
      const callerEdges = (database: string) => readValue(database, db => db.prepare(`SELECT t.name FROM edges e
        JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND e.kind = 'calls'`).all());
      expect(callerEdges(parent.database)).toEqual([{ name: 'chosen' }]);
      expect(readValue(parent.database, db => db.prepare(`SELECT p.kind, p.key FROM resolution_dependency_posting p
        JOIN raw_unresolved_refs r ON r.id = p.producer WHERE r.file_path = 'caller.ts' AND p.key LIKE '%routing.rule%'`).all())).toEqual([]);
      repository.change({ 'routing.rule': 'off\n' });
      const updated = await repository.update(parent);
      await expectFreshGraph(repository, updated);
      expect(callerEdges(updated.database)).toEqual([]);
      expect(updated.resolved).toContain('caller.ts');
    } finally {
      const resolvers = getAllFrameworkResolvers();
      resolvers.splice(resolvers.indexOf(framework), 1);
    }
  }, 180_000);

  test('re-resolves the readers of a language whose framework set the update changes (framework-set)', async () => {
    // A registered TypeScript framework detects itself from tracked, non-source routing.rule, a read the
    // snapshot's file digest covers (no witness, so nothing forces the project). In the parent it is off, so
    // no framework resolves caller.ts's `route`: the reference posts ('framework-set', 'typescript') and not
    // R9's catch-all `scope|project`. Turning it on changes the target's set, and only that contact reaches
    // caller.ts. pyproject.toml changes too: its own row must not take the framework set's readers.
    const framework: FrameworkResolver = {
      name: 'framework-set-fixture',
      languages: ['typescript'],
      detect: context => context.readFile('routing.rule')?.trim() === 'on',
      claimsReference: name => name === 'route',
      resolve(ref, context) {
        const target = ref.referenceName === 'route' ? context.getNodesByName('chosen')[0] : undefined;
        return target ? { original: ref, targetNodeId: target.id, confidence: 1, resolvedBy: 'framework' } : null;
      },
    };
    registerFrameworkResolver(framework);
    try {
      const repository = scopedRepository({
        ...unrelatedFiles(), 'routing.rule': 'off\n',
        'chosen.ts': 'export function chosen() { return 1; }\n',
        'caller.ts': 'export function caller() { return route(); }\n',
        'pyproject.toml': '[project]\nname = "tool"\n', 'tool.py': 'def run():\n    return helper()\n\ndef helper():\n    return 1\n',
      });
      const parent = await repository.build();
      const callerEdges = (database: string) => readValue(database, db => db.prepare(`SELECT t.name FROM edges e
        JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND e.kind = 'calls'`).all());
      const recordedFrameworks = (database: string) => readValue(database, db => JSON.parse(String(db.prepare(
        "SELECT value FROM project_metadata WHERE key = 'resolver_frameworks_at_index'").get()?.value)) as string[]);
      const callerKeys = (kind: string) => readValue(parent.database, db => postings(db, kind))
        .filter(row => row.file === 'caller.ts').map(row => row.key);
      expect(callerEdges(parent.database)).toEqual([]);
      expect(recordedFrameworks(parent.database)).not.toContain(framework.name);
      expect(callerKeys('framework-set')).toContain('typescript');
      expect(callerKeys('scope')).toEqual([]);
      repository.change({ 'routing.rule': 'on\n', 'pyproject.toml': '[project]\nname = "tool2"\n' });
      const updated = await repository.update(parent);
      expect(recordedFrameworks(updated.database)).toContain(framework.name);
      await expectFreshGraph(repository, updated);
      expect(callerEdges(updated.database)).toEqual([{ name: 'chosen' }]);
      expect(updated.resolved).toContain('caller.ts');
      expect(updated.manifest.resolutionScope?.expectedFiles).toContain('caller.ts');
      const pyproject = updated.manifest.resolutionScope?.resolutionInputs.find(input => input.path === 'pyproject.toml');
      expect(pyproject).toBeDefined();
      expect(pyproject?.files).not.toContain('caller.ts');
    } finally {
      const resolvers = getAllFrameworkResolvers();
      resolvers.splice(resolvers.indexOf(framework), 1);
    }
  }, 180_000);

  test('records an owned directory listing a new file changes as its own resolution input (round 2 Medium)', async () => {
    // A registered framework lists routes/ while it resolves caller.ts's `route`, an operation that
    // caller.ts's reference owns. A new routes/enabled/settings.rule changes that listing.
    const framework: FrameworkResolver = {
      name: 'routes-listing-fixture',
      languages: ['typescript'],
      detect: () => true,
      claimsReference: name => name === 'route',
      resolve(ref, context) {
        if (ref.referenceName !== 'route') return null;
        const enabled = context.input.list('routes', { entries: 'directory' }).includes('enabled');
        const target = context.getNodesByName(enabled ? 'enabled' : 'chosen')[0];
        return target ? { original: ref, targetNodeId: target.id, confidence: 1, resolvedBy: 'framework' } : null;
      },
    };
    registerFrameworkResolver(framework);
    try {
      const repository = scopedRepository({
        ...unrelatedFiles(),
        'chosen.ts': 'export function chosen() { return 1; }\n',
        'enabled.ts': 'export function enabled() { return 2; }\n',
        'caller.ts': 'export function caller() { return route(); }\n',
      });
      const parent = await repository.build();
      const callee = (database: string) => readValue(database, db => db.prepare(`SELECT t.name FROM edges e
        JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND e.kind = 'calls'`).all());
      expect(callee(parent.database)).toEqual([{ name: 'chosen' }]);
      expect(inputReaders(parent.database, 'routes')).toEqual([expect.objectContaining({ readers: 'caller.ts' })]);
      repository.change({ 'routes/enabled/settings.rule': 'on\n' });
      const updated = await repository.update(parent);
      await expectFreshGraph(repository, updated);
      expect(callee(updated.database)).toEqual([{ name: 'enabled' }]);
      // The changed path also touches R9's catch-all `scope|project`, which selects unrelated.ts too (until
      // ruling 191's D4); the listing's own row holds only the reader that owns the operation.
      expect(updated.resolved).toContain('caller.ts');
      expect(updated.manifest.resolutionScope).toMatchObject({
        filesChanged: ['routes/enabled/settings.rule'], resolutionInputs: [{ path: 'routes', files: ['caller.ts'] }],
      });
    } finally {
      const resolvers = getAllFrameworkResolvers();
      resolvers.splice(resolvers.indexOf(framework), 1);
    }
  }, 180_000);

  // src/shared/dependency-selection.ts touched `alias-config` for every changed `.json` path, and c.ts posts that
  // key for its alias import, so an edit to data.json that no resolver reads re-resolved c.ts (review of 35023b9a).
  // The update gives the selector every changed path (round 2 High); R9's 29db3dadd touches the key only for a
  // JSON file the parent resolution read, so this passes through R9's selection alone.
  test('an unread JSON data file selects no reader (Medium 11)', async () => {
    const repository = scopedRepository({ ...aliasTree, 'data.json': '{"x":1}\n' });
    const parent = await repository.build();
    repository.change({ 'data.json': '{"x":2}\n' });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    expect(updated.resolved).toEqual([]);
    expect(updated.manifest.resolutionScope).toMatchObject({ filesChanged: ['data.json'], resolutionInputs: [], expectedFiles: [] });
  }, 180_000);

  test('records the Git differences, not the index membership a scope rule moves (Medium 9)', async () => {
    const repository = scopedRepository({
      ...unrelatedFiles(), '.gitignore': '/revealed.ts\n', 'retired.ts': 'export function retired() { return 4; }\n',
    });
    // revealed.ts is in Git but ignored, so the parent does not index it.
    fs.writeFileSync(path.join(repository.root, 'revealed.ts'), 'export function revealed() { return 3; }\n');
    git(repository.root, 'add', '-f', '--', 'revealed.ts');
    commit(repository.root, 'Keep the excluded source in Git');
    const parent = await repository.build();
    expect(parent.manifest.files.map(file => file.path)).toEqual(['retired.ts', 'unrelated.ts']);
    repository.change({ '.gitignore': '/retired.ts\n' });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    expect(updated.manifest.files.map(file => file.path)).toEqual(['revealed.ts', 'unrelated.ts']);
    expect(updated.manifest.resolutionScope?.filesChanged).toEqual(['.gitignore']);
  }, 180_000);

  test('records a same-size edit to an oversized source as a Git difference (Medium 9)', async () => {
    // Larger than MAX_SOURCE_FILE_SIZE_BYTES (4 MiB): the index keeps only its size.
    const oversized = (fill: string) => `// ${fill.repeat(4 * 1024 * 1024 + 16)}\n`;
    const repository = scopedRepository({ ...unrelatedFiles(), 'big.ts': oversized('a') });
    const parent = await repository.build();
    repository.change({ 'big.ts': oversized('b') });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    expect(updated.manifest.resolutionScope?.filesChanged).toEqual(['big.ts']);
  }, 180_000);

  test('records each changed resolution input when the update empties the source scope (Medium 4)', async () => {
    const repository = scopedRepository(aliasTree);
    const parent = await repository.build();
    const sources = ['c.ts', 'lib1/u.ts', 'lib2/u.ts', 'unrelated.ts'];
    repository.change({ ...Object.fromEntries(sources.map(file => [file, null])), 'tsconfig.json': aliasMap('lib2') });
    const updated = await repository.update(parent);
    expect(updated.manifest.files).toEqual([]);
    expect(updated.resolved).toEqual([]);
    expect(updated.manifest.resolutionScope).toEqual({
      filesChanged: [...sources, 'tsconfig.json'].sort(), resolutionInputs: [{ path: 'tsconfig.json', files: [] }],
      expectedFiles: [], resolvedFiles: [], inScopeFileCount: 0, referenceFileCount: 0,
    });
  }, 180_000);

  test('names the lawful reason when every file that holds a reference is in scope (Medium 10)', async () => {
    // lib1/u.ts and lib2/u.ts hold declarations only: resolving c.ts and unrelated.ts is every visit possible.
    const repository = scopedRepository(aliasTree);
    const parent = await repository.build();
    repository.change({ 'c.ts': `\n${aliasTree['c.ts']}`, 'unrelated.ts': `\n${unrelated}` });
    const updated = await repository.update(parent);
    await expectFreshGraph(repository, updated);
    expect(updated.resolved).toEqual(['c.ts', 'unrelated.ts']);
    expect(updated.manifest.resolutionScope).toMatchObject({
      inScopeFileCount: 4, referenceFileCount: 2, wholeProjectReason: 'expected-scope-covers-project',
    });
  }, 180_000);
});

test('the whole-resolution guard counts the files that hold a reference (Medium 10)', () => {
  // Two of four indexed files hold references; resolving both is every visit possible.
  const scope = (wholeProjectReason?: BaseResolutionScope['wholeProjectReason']): BaseResolutionScope => ({
    filesChanged: ['a.ts', 'b.ts'], resolutionInputs: [], expectedFiles: ['a.ts', 'b.ts'], resolvedFiles: [],
    inScopeFileCount: 4, referenceFileCount: 2, ...wholeProjectReason ? { wholeProjectReason } : {},
  });
  const seal = (resolution: BaseResolutionScope) => {
    // No retained reference to replay: the replay reads nothing from the database.
    const replay = new BaseResolutionReplay({} as SqliteDatabase, resolution, new Map(), new Map());
    replay.visit('a.ts');
    replay.visit('b.ts');
    replay.seal();
  };
  expect(() => seal(scope())).toThrow('Base update resolved every in-scope file without a lawful reason');
  expect(() => seal(scope('expected-scope-covers-project'))).not.toThrow();
  expect(() => seal({ ...scope(), expectedFiles: ['a.ts'], referenceFileCount: 3 })).toThrow('visits differ');
});
