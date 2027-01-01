/**
 * L9WMock (INFRA-6812, R9Lead-8, census items 5 and 8, branch infra-6812/r9-l9-wide-mock).
 *
 * Item 5: a manual mock edit re-resolved every reference of every language, because every
 * reference reads ('manual-mocks', '') and any mock path touched it. Item 8: a go.mod edit
 * re-resolved every cross-package Go call, because every Go package-directory lookup reads
 * ('go-module-layout', '') and any go.mod touched it. Each arm here makes one edit, syncs with
 * the edit-shape census on, and asks for the keyed route with no exit, the graph a fresh index
 * of the same tree publishes, and the reader set the arm names: the readers whose answers the
 * edit changes are resolved again (the soundness controls), and the readers it cannot reach
 * are not (the scope arms).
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

const repo = 'github.com/example/l9-wide-mock';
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

function edit(root: string, file: string, from: string, to: string): void {
  const before = fs.readFileSync(path.join(root, file), 'utf8');
  if (!before.includes(from)) throw new Error(`The arm's edit does not apply to ${file}`);
  fs.writeFileSync(path.join(root, file), before.replace(from, to));
}

async function fixture(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l9-wide-mock-'));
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

function resolvedAgain(attempts: readonly string[], reader: string): number {
  return attempts.filter(attempt => attempt === reader).length;
}

interface Arm {
  before: Record<string, string>;
  apply(root: string): void;
  /** References (file:kind:name) whose answer the edit changes: each must be resolved again. */
  reached?: readonly string[];
  /** References whose answer the edit cannot change: none may be resolved again. */
  untouched?: RegExp;
}

async function runArm(name: string, arm: Arm) {
  const { checkout, generation, directory } = await fixture(arm.before);
  arm.apply(checkout.root);
  const measured = await observeSync(checkout, directory);
  const parity = await parityProblem(checkout, generation);
  const untouched = arm.untouched ? measured.attempts.filter(attempt => arm.untouched!.test(attempt)) : [];
  const step = {
    arm: name, route: measured.execution?.route ?? null, reason: measured.execution?.reason ?? null, exits: measured.exits,
    attempts: measured.attempts.length, attemptsSample: measured.attempts.slice(0, 8),
    missed: (arm.reached ?? []).filter(reader => resolvedAgain(measured.attempts, reader) === 0),
    untouchedAttempts: untouched.length, untouchedSample: untouched.slice(0, 6), parity,
  };
  console.log(`L9_WMOCK ${JSON.stringify(step)}`);
  expect(step.route, JSON.stringify(step)).toBe('keyed');
  expect(step.exits, JSON.stringify(step)).toEqual([]);
  expect(step.parity, JSON.stringify(step)).toBeNull();
  expect(step.missed, JSON.stringify(step)).toEqual([]);
  expect(step.untouchedAttempts, JSON.stringify(step)).toBe(0);
}

// ---- Item 5: manual mocks ----

// Production JavaScript that calls a name only a manual mock declares: the mock-free view
// (mocklessContextFor) hides the mock, so the calls stay unresolved until real code declares it.
const mockless = {
  'lib/__mocks__/helper.js': 'function helper() { return 0; }\n',
  'lib/util.js': 'function other() { return 1; }\n',
  'app/a_first.js': 'export function first() { return helper(); }\n',
  'app/b_second.js': 'export function second() { return helper(); }\n',
  'app/__tests__/use.test.js': 'function check() { return helper(); }\n',
};

const MOCK_ARMS: Record<string, Arm> = {
  // Ruling 190: the mock-free view memoizes getNodesByName per name (byName), so the second
  // production reader reads the answer the first one filled. Both must still post the name
  // they read: real code that starts to declare it changes both answers.
  'ruling 190: real code declares a name only a mock declared; both production readers through the mock-free memo are reached': {
    before: mockless,
    apply: root => edit(root, 'lib/util.js', 'function other() { return 1; }\n',
      'function other() { return 1; }\nfunction helper() { return 2; }\n'),
    reached: ['app/a_first.js:calls:helper', 'app/b_second.js:calls:helper'],
  },
  // The same through byLowerName. PHP function names ignore case, so a PHP call reads the
  // case-folded lookup; the mock-free view memoizes it for a name a mock declares. A nearer
  // declaration in other case changes both answers, and only the folded lookup reaches them.
  'ruling 190: a nearer PHP declaration in other case; both production readers through the mock-free lower-name memo are reached': {
    before: {
      'lib/__mocks__/helper.js': 'function helper() { return 0; }\n',
      'lib/a.php': '<?php\nfunction Helper() { return 1; }\n',
      'app/b.php': '<?php\nfunction caller() { return helper(); }\n',
      'app/d.php': '<?php\nfunction second() { return helper(); }\n',
    },
    apply: root => write(root, 'app/c.php', '<?php\nfunction HELPER() { return 2; }\n'),
    reached: ['app/b.php:calls:helper', 'app/d.php:calls:helper'],
  },
  // An in-place mock edit changes what test code (the whole graph) resolves to. Production
  // code reads the graph without mocks, so its answers stay, and it is not resolved again.
  'an in-place mock edit reaches the test reader and no production reader': {
    before: mockless,
    apply: root => edit(root, 'lib/__mocks__/helper.js', 'function helper() { return 0; }\n',
      'function helper() { return 0; }\nfunction extra() { return 9; }\n'),
    untouched: /^app\/[ab]_\w+\.js:/,
  },
  'a body edit of a manual mock re-resolves no production reader': {
    before: mockless,
    apply: root => edit(root, 'lib/__mocks__/helper.js', 'return 0;', 'return 3;'),
    untouched: /^app\/[ab]_\w+\.js:/,
  },
  // The mock moves to a path outside __mocks__: it becomes real code, and both production
  // calls now resolve to it. One mock file remains, so the mock set stays non-empty.
  'a mock that moves out of __mocks__ reaches the production readers': {
    before: { ...mockless, 'lib/__mocks__/noise.js': 'function noise() { return 0; }\n' },
    apply: root => {
      fs.rmSync(path.join(root, 'lib/__mocks__/helper.js'));
      write(root, 'lib/helper.js', 'function helper() { return 0; }\n');
    },
    reached: ['app/a_first.js:calls:helper', 'app/b_second.js:calls:helper'],
  },
  'a second manual mock added re-resolves no production reader': {
    before: mockless,
    apply: root => write(root, 'lib/__mocks__/other.js', 'function other() { return 7; }\n'),
    untouched: /^app\/[ab]_\w+\.js:/,
  },
  // The only mock file goes: the project has no manual mocks left (the mock set becomes empty).
  'the last manual mock deleted publishes a fresh index': {
    before: mockless,
    apply: root => fs.rmSync(path.join(root, 'lib/__mocks__/helper.js')),
  },
  // The first mock file comes: production code now reads the mock-free view. The mock
  // declares the name both production calls read, so a fresh index must match.
  'the first manual mock added publishes a fresh index': {
    before: Object.fromEntries(Object.entries(mockless).filter(([file]) => !file.includes('__mocks__'))),
    apply: root => write(root, 'lib/__mocks__/helper.js', 'function helper() { return 0; }\n'),
    reached: ['app/a_first.js:calls:helper', 'app/b_second.js:calls:helper'],
  },
};

for (const [name, arm] of Object.entries(MOCK_ARMS)) {
  test.runIf(process.platform === 'linux')(`L9 mock: ${name}`, () => runArm(name, arm), 180_000);
}

// ---- Item 8: go.mod ----

const goRoot = (module: string) => `module ${module}\n\ngo 1.22\n`;
const goBase = {
  'go.mod': goRoot('example.com/fx'),
  'util/util.go': 'package util\n\nfunc Util() int { return 2 }\n',
  'api/api.go': 'package api\n\nimport "example.com/fx/util"\n\nfunc Api() int { return util.Util() }\n',
  'svc/svc.go': 'package svc\n\nimport "fmt"\n\nfunc Svc() { fmt.Println("svc") }\n',
};
const apiCall = 'api/api.go:calls:util.Util';
const toolingCall = 'api/api.go:calls:tooling.T';
const toolingApi = 'package api\n\nimport "example.com/tooling"\n\nfunc Api() int { return tooling.T() }\n';

const GO_ARMS: Record<string, Arm> = {
  // The import path stops naming a module package: the call moves off util.Util.
  'a go.mod module path change re-resolves the call it moves off the module': {
    before: goBase,
    apply: root => write(root, 'go.mod', goRoot('example.com/fy')),
    reached: [apiCall],
  },
  // The import path starts to name a module package: the call moves onto util.Util.
  'a go.mod module path change re-resolves the call it moves onto the module': {
    before: { ...goBase, 'go.mod': goRoot('example.com/fy') },
    apply: root => write(root, 'go.mod', goRoot('example.com/fx')),
    reached: [apiCall],
  },
  'a go.mod require edit re-resolves no Go call': {
    before: goBase,
    apply: root => edit(root, 'go.mod', 'go 1.22\n', 'go 1.22\n\nrequire example.com/dep v1.0.0\n'),
    untouched: /^(?:api|svc|util)\//,
  },
  // A nested module that no file imports: its own files read it as their module.
  'a require edit in a nested module re-resolves no call into the root module': {
    before: {
      ...goBase,
      'tools/go.mod': goRoot('example.com/fx/tools'),
      'tools/main.go': 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("tools") }\n',
    },
    apply: root => edit(root, 'tools/go.mod', 'go 1.22\n', 'go 1.22\n\nrequire example.com/dep v1.0.0\n'),
    untouched: /^(?:api|svc|util)\//,
  },
  // A go.mod added in tools/ makes it the module example.com/tooling: the import names it.
  'a nested go.mod added re-resolves the call into the new module': {
    before: { ...goBase, 'api/api.go': toolingApi, 'tools/t.go': 'package tooling\n\nfunc T() int { return 5 }\n' },
    apply: root => write(root, 'tools/go.mod', goRoot('example.com/tooling')),
    reached: [toolingCall],
  },
  'a nested go.mod deleted re-resolves the call out of the old module': {
    before: {
      ...goBase, 'api/api.go': toolingApi, 'tools/t.go': 'package tooling\n\nfunc T() int { return 5 }\n',
      'tools/go.mod': goRoot('example.com/tooling'),
    },
    apply: root => fs.rmSync(path.join(root, 'tools/go.mod')),
    reached: [toolingCall],
  },
  // tools/go.mod holds no Go file below it, so the resolver's module set leaves it out until one is added.
  'a Go file added under a nested module with no Go file re-resolves the call into that module': {
    before: {
      ...goBase, 'tools/go.mod': goRoot('example.com/tooling'),
      'api/api.go': 'package api\n\nimport "example.com/tooling/x"\n\nfunc Api() int { return x.X() }\n',
    },
    apply: root => write(root, 'tools/x/x.go', 'package x\n\nfunc X() int { return 6 }\n'),
    reached: ['api/api.go:calls:x.X'],
  },
  // lib/sub was the only Go package of the module example.com/lib: a go.mod of its own takes
  // it, the resolver's module set drops example.com/lib, and its import path names no module.
  'a go.mod added below a nested module takes its only package; the call into it leaves that module': {
    before: {
      ...goBase, 'lib/go.mod': goRoot('example.com/lib'), 'lib/sub/s.go': 'package sub\n\nfunc S() int { return 7 }\n',
      'api/api.go': 'package api\n\nimport "example.com/lib/sub"\n\nfunc Api() int { return sub.S() }\n',
    },
    apply: root => write(root, 'lib/sub/go.mod', goRoot('example.com/libsub')),
    reached: ['api/api.go:calls:sub.S'],
  },
  // The module example.com/lib loses its last Go file and leaves the resolver's module set:
  // the import path of another of its directories names no module package.
  'the last Go file of a nested module deleted re-resolves the call into that module': {
    before: {
      ...goBase, 'lib/go.mod': goRoot('example.com/lib'), 'lib/sub/s.go': 'package sub\n\nfunc S() int { return 7 }\n',
      'api/api.go': 'package api\n\nimport "example.com/lib/none"\n\nfunc Api() int { return none.N() }\n',
    },
    apply: root => fs.rmSync(path.join(root, 'lib/sub/s.go')),
    reached: ['api/api.go:calls:none.N'],
  },
  // Two modules declare example.com/dup, x/ and x/y/; the first listed wins an import neither
  // file's own module decides. x/a/ puts x/ first, so the call moves from x/y/p to x/p.
  'a Go package directory added reorders two modules of one path; the call moves to the first': {
    before: {
      ...goBase,
      'x/go.mod': goRoot('example.com/dup'), 'x/z/z.go': 'package z\n\nimport "fmt"\n\nfunc Z() { fmt.Println("z") }\n',
      'x/y/go.mod': goRoot('example.com/dup'), 'x/y/p/p.go': 'package p\n\nfunc P() int { return 8 }\n',
      'api/api.go': 'package api\n\nimport "example.com/dup/p"\n\nfunc Api() int { return p.P() }\n',
    },
    apply: root => write(root, 'x/a/a.go', 'package a\n\nfunc A() int { return 9 }\n'),
    reached: ['api/api.go:calls:p.P'],
  },
  // The same, with the call into another package of that module: no name the call reads
  // changes, only the module set that decides its package directory.
  'a Go file added under a nested module with no Go file re-resolves a call into another of its packages': {
    before: {
      ...goBase, 'tools/go.mod': goRoot('example.com/tooling'),
      'api/api.go': 'package api\n\nimport "example.com/tooling/y"\n\nfunc Api() int { return y.Y() }\n',
    },
    apply: root => write(root, 'tools/x/x.go', 'package x\n\nfunc X() int { return 6 }\n'),
    reached: ['api/api.go:calls:y.Y'],
  },
  // Ruling 190: getGoPackageDir memoizes its answer per import path and importing module, so
  // the second call through one import reads the memo; both must be reached.
  'ruling 190: two calls through one memoized import both move off the module': {
    before: {
      ...goBase,
      'util/util.go': 'package util\n\nfunc Util() int { return 2 }\n\nfunc Two() int { return 3 }\n',
      'api/api.go': 'package api\n\nimport "example.com/fx/util"\n\nfunc Api() int { return util.Util() + util.Two() }\n',
    },
    apply: root => write(root, 'go.mod', goRoot('example.com/fy')),
    reached: [apiCall, 'api/api.go:calls:util.Two'],
  },
  'a Go file added in the root module re-resolves no call into the root module': {
    before: goBase,
    apply: root => write(root, 'extra/extra.go', 'package extra\n\nfunc Extra() int { return 4 }\n'),
    untouched: /^(?:api|svc|util)\//,
  },
};

for (const [name, arm] of Object.entries(GO_ARMS)) {
  test.runIf(process.platform === 'linux')(`L9 go.mod: ${name}`, () => runArm(name, arm), 180_000);
}
