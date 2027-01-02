/**
 * L9 constAliasEdges (INFRA-6812, R9Lead-8, branch infra-6812/r9-l9-constalias): five Legion edits
 * of the c-r9 census (PRs 9575, 10054, 11755, 10258 and 9601) leave the keyed route with
 * `global-synthesis-reads: constAliasEdges`. Each one adds or deletes a file, so selection touches
 * ('source-order', ''), and each re-evaluates const-alias partitions in scoped mode. An alias whose
 * initializer names a bare import (a workspace package, an npm package, a `node:` builtin, or
 * `vitest` in a test file) then reached a whole-domain inventory, and the scoped view threw
 * ConstAliasGlobalRead (const-alias-synthesizer.ts): `workspace-manifest-inventory` while the
 * resolver's workspace map is cold, `ambient-declaration-inventory` once it is warm, and
 * `project-package-inventory` for a package installed in node_modules that no manifest declares.
 *
 * Each arm makes one edit of that shape and syncs with the edit-shape census on. The keyed route
 * must keep the edit, re-evaluate the alias partitions it selects, and publish what a fresh index
 * of the tree holds. The inventory arms edit a workspace manifest, a package.json or a declaration
 * file, and the manifest and declaration-file arms change an alias's answer: selection must pick
 * the alias partition, which no changed file names. Their planted arms drop that partition from
 * the posting lookup, and a fresh index must then reject the published graph.
 *
 * The Go-only arm copies PR 10054's file shape. Here no alias partition reads a key that edit
 * touches, so it stays keyed at P3 as well; it guards that the fix keeps it so.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { CONST_ALIAS_BOUNDARY, CONST_ALIAS_PASS } from '../src/resolution/const-alias-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as derived from '../src/shared/replay-derived-dependencies';
import * as scoped from '../src/shared/scoped-const-alias-synthesis';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/l9-const-alias';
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

const manifest = (fields: Record<string, unknown>) => `${JSON.stringify(fields, null, 2)}\n`;
const libManifest = (name: string) => manifest({ name, version: '1.0.0', main: 'src/index.ts' });

/**
 * A workspace monorepo shaped like Legion: TS aliases of a workspace package, an npm package, a
 * `node:` builtin and `vitest`, an alias of a package installed in node_modules that no manifest
 * declares, a relative alias chain, and Go.
 */
const FILES: Record<string, string> = {
  'package.json': manifest({ name: 'fx', version: '1.0.0', private: true, workspaces: ['packages/*'] }),
  'packages/lib/package.json': libManifest('@fx/lib'),
  'packages/lib/src/index.ts': 'export function helper(value: string): number {\n  return value.length;\n}\n',
  'packages/app/package.json': manifest({
    name: '@fx/app', version: '1.0.0', dependencies: { '@fx/lib': 'workspace:*', zod: '3.23.0' },
    devDependencies: { vitest: '2.0.0' },
  }),
  'packages/app/src/aliases.ts': "import { helper } from '@fx/lib';\nimport { z } from 'zod';\nimport { join } from 'node:path';\n" +
    'export const viaWorkspace = helper;\nexport const viaNpm = z.string;\nexport const viaBuiltin = join;\n',
  'packages/app/src/entry.ts': "import { viaWorkspace } from './aliases';\nexport const entry = viaWorkspace;\n" +
    'export function run(): number {\n  return entry(\'x\');\n}\n',
  'packages/app/src/spare.ts': 'export function spare(): number {\n  return 2;\n}\n',
  // An alias of a module that only a declaration file can declare: no edge until one does.
  'packages/app/src/ambient-use.ts': "import { shimmed } from 'shim-pkg';\nexport const viaAmbient = shimmed;\n",
  'packages/app/src/body.test.ts': "import { vi } from 'vitest';\nimport { helper } from '@fx/lib';\n" +
    'export const mocked = vi.fn;\nexport const checked = helper;\nexport function body(): number {\n  return 1;\n}\n',
  'node_modules/foo/package.json': manifest({ name: 'foo', version: '1.0.0', main: 'index.js' }),
  'node_modules/foo/index.js': 'exports.x = function x() { return 2; };\n',
  'scripts/use-foo.ts': "import { x } from 'foo';\nexport const viaInstalled = x;\nexport function useFoo(): number {\n  return x();\n}\n",
  'tools/package.json': manifest({ name: 'tools', version: '1.0.0' }),
  'tools/index.ts': 'export function x(): number {\n  return 1;\n}\n',
  'go.mod': 'module example.com/fx\n\ngo 1.22\n',
  'svc/server.go': 'package svc\n\nfunc Serve() int { return 1 }\n',
  'svc/extra_test.go': 'package svc\n\nimport "testing"\n\nfunc TestServe(t *testing.T) { Serve() }\n',
};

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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l9-const-alias-'));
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
  git(root, ['add', '-f', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory };
}

interface DependencyExecution { route: 'keyed' | 'fallback'; producerVisits: number; exactAttempts: number; reason?: string }

/** Drops a retained const-alias partition from the keyed lookup of one (kind, key). */
type Plant = (kind: string, key: string, partition: string) => boolean;

/** One sync with the edit-shape census on: the keyed route's exits and the const-alias partitions it evaluated. */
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
  const plans: Array<{ work: scoped.ScopedConstAliasWork; partitions: string[]; globalPasses: string[] }> = [];
  const plan = scoped.planScopedConstAliasSynthesis;
  const planned = vi.spyOn(scoped, 'planScopedConstAliasSynthesis').mockImplementation(async input => {
    const result = await plan(input);
    plans.push({ work: result.work, partitions: result.derivedPartitions.map(p => p.partition).sort(), globalPasses: result.globalPasses });
    return result;
  });
  const priorDerivedReads = derived.priorDerivedReads;
  const planted = plant && vi.spyOn(derived, 'priorDerivedReads').mockImplementation((...args) => {
    const reads = priorDerivedReads(...args);
    return {
      ...reads,
      *byLookup(boundary, pass, kind, key) {
        for (const row of reads.byLookup(boundary, pass, kind, key)) {
          if (boundary === CONST_ALIAS_BOUNDARY && pass === CONST_ALIAS_PASS && plant(kind, key, row.partition)) continue;
          yield row;
        }
      },
    };
  });
  try {
    await syncShared(checkout);
    const exits = fs.readdirSync(census).flatMap(file => fs.readFileSync(path.join(census, file), 'utf8')
      .split('\n').filter(Boolean).map(line => JSON.parse(line) as { reason?: string; site?: string }))
      .map(exit => ({ reason: exit.reason, site: exit.site }));
    const work = runs.at(-1)?.replayWork as { dependencyExecution?: DependencyExecution } | undefined;
    return { execution: work?.dependencyExecution ?? null, exits, plans };
  } finally {
    planted?.mockRestore();
    planned.mockRestore();
    observed.mockRestore();
    vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  }
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries<readonly string[]>({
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

/** The const-alias edges of a graph, by name: what each arm's edit must change or keep. */
function aliasEdges(db: SqliteDatabase): string[] {
  return db.prepare(`SELECT s.file_path || ':' || s.name || ' -> ' || t.file_path || ':' || t.name AS edge FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE json_extract(e.metadata, '$.synthesizedBy') = 'const-alias' ORDER BY edge`).all().map(({ edge }) => String(edge));
}

/** The first difference between the published graph and a fresh index of the same tree, or null; and the fresh alias edges. */
async function parity(checkout: SharedCheckout, generation: string): Promise<{ problem: string | null; fresh: string[]; published: string[] }> {
  const fresh = await CodeGraph.init(checkout.root, { silent: true });
  try {
    const indexed = await fresh.indexAll();
    if (!indexed.success || indexed.filesErrored) return { problem: `fresh index failed: ${JSON.stringify(indexed)}`, fresh: [], published: [] };
  } finally { fresh.close(); }
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) return { problem: `published graph did not open: ${JSON.stringify(status)}`, fresh: [], published: [] };
  const oracle = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
  try {
    const published = connection.getDb();
    const edges = { fresh: aliasEdges(oracle), published: aliasEdges(published) };
    if (status.generation !== generation) return { problem: `published generation ${status.generation} is not ${generation}`, ...edges };
    const actual = graphRows(published);
    const expected = graphRows(oracle);
    for (const table of Object.keys(expected)) {
      if (!isDeepStrictEqual(actual[table], expected[table])) return { problem: `table ${table} differs from a fresh index`, ...edges };
    }
    const checks = [['edges', 'r.source, r.target, r.kind, r.line, r.col'], ['unresolved_refs', 'r.file_path, r.line, r.col, r.reference_name']] as const;
    for (const [table, columns] of checks) {
      if (!isDeepStrictEqual(orderedRows(published, table, columns), orderedRows(oracle, table, columns))) {
        return { problem: `${table} order differs from a fresh index`, ...edges };
      }
    }
    return { problem: null, ...edges };
  } finally { oracle.close(); connection.close(); }
}

const BASE_ALIASES = [
  'packages/app/src/aliases.ts:viaWorkspace -> packages/lib/src/index.ts:helper',
  'packages/app/src/body.test.ts:checked -> packages/lib/src/index.ts:helper',
  'packages/app/src/entry.ts:entry -> packages/app/src/aliases.ts:viaWorkspace',
];

interface Arm {
  /** The Legion edit whose shape the arm copies. */
  shape: string;
  apply(root: string): void;
  /** Const-alias partitions the keyed sync must evaluate again. */
  evaluates: readonly string[];
  /** The const-alias edges a fresh index of the edited tree holds. */
  aliases: readonly string[];
}

const ARMS: Record<string, Arm> = {
  'a TypeScript test edit that deletes a file': {
    shape: 'PR 9575: 5 modified .test.ts files, 4 TS files deleted',
    apply(root) {
      edit(root, 'packages/app/src/body.test.ts', 'return 1;', 'return 3;');
      fs.rmSync(path.join(root, 'packages/app/src/spare.ts'));
    },
    evaluates: ['packages/app/src/body.test.ts'],
    aliases: BASE_ALIASES,
  },
  'a Go-only edit that deletes a Go file': {
    shape: 'PR 10054: Go files modified, a Go test file deleted, no JS or TS file',
    apply(root) {
      edit(root, 'svc/server.go', 'return 1', 'return 2');
      fs.rmSync(path.join(root, 'svc/extra_test.go'));
    },
    // No alias partition reads a key this edit touches: full mode records no `source-order` or
    // package-inventory read for them, since no alias here reaches isInstalledPackage.
    evaluates: [],
    aliases: BASE_ALIASES,
  },
  'a workspace package.json renames the package an alias imports': {
    shape: 'workspace-manifest inventory: the workspace map no longer holds @fx/lib',
    apply: root => write(root, 'packages/lib/package.json', libManifest('@fx/lib2')),
    evaluates: ['packages/app/src/aliases.ts', 'packages/app/src/body.test.ts'],
    // viaWorkspace no longer reaches helper, so entry (an alias of a value that reaches nothing) links nothing either.
    aliases: [],
  },
  'the root workspace manifest drops the package an alias imports': {
    shape: 'workspace-manifest inventory: the root manifest no longer lists packages/lib',
    apply: root => write(root, 'package.json', manifest({ name: 'fx', version: '1.0.0', private: true, workspaces: ['packages/app'] })),
    evaluates: ['packages/app/src/aliases.ts', 'packages/app/src/body.test.ts'],
    aliases: [],
  },
  'an added declaration file declares the module an alias imports': {
    shape: 'ambient declaration-file inventory: a new .d.ts declares shim-pkg',
    apply: root => write(root, 'types/shim.d.ts', "declare module 'shim-pkg' {\n  export function shimmed(): number;\n}\n"),
    evaluates: ['packages/app/src/ambient-use.ts'],
    aliases: [BASE_ALIASES[0]!, 'packages/app/src/ambient-use.ts:viaAmbient -> types/shim.d.ts:shimmed', ...BASE_ALIASES.slice(1)],
  },
  'a package.json of the project takes the installed name an alias imports': {
    shape: 'project-package inventory: isInstalledPackage("foo") flips to the project\'s own name',
    apply: root => write(root, 'tools/package.json', manifest({ name: 'foo', version: '1.0.0' })),
    evaluates: ['scripts/use-foo.ts'],
    aliases: BASE_ALIASES,
  },
};

test.runIf(process.platform === 'linux').each(Object.keys(ARMS))('L9 const-alias: %s stays keyed with fresh-index parity', async name => {
  const arm = ARMS[name]!;
  const { checkout, generation, directory } = await fixture(FILES);
  arm.apply(checkout.root);
  const measured = await observeSync(checkout, directory);
  const graph = await parity(checkout, generation);
  const evaluated = [...new Set(measured.plans.flatMap(plan => plan.partitions))].sort();
  const step = {
    arm: name, shape: arm.shape, route: measured.execution?.route ?? null, exits: measured.exits,
    work: measured.plans.map(plan => plan.work), globalPasses: measured.plans.flatMap(plan => plan.globalPasses), evaluated, ...graph,
  };
  console.log(`L9_CONST_ALIAS ${JSON.stringify(step)}`);
  expect(step.exits, JSON.stringify(step)).toEqual([]);
  expect(step.route, JSON.stringify(step)).toBe('keyed');
  expect(step.globalPasses, JSON.stringify(step)).toEqual([]);
  expect(step.problem, JSON.stringify(step)).toBeNull();
  expect(step.fresh, JSON.stringify(step)).toEqual(arm.aliases);
  for (const file of arm.evaluates) expect(step.evaluated, JSON.stringify(step)).toContain(file);
}, 240_000);

// The planted arms: with the alias partitions dropped from every keyed lookup, the keyed sync does
// not evaluate them, and a fresh index of the tree rejects the published graph. So the inventory
// arms above pass because selection picks the alias partition, not because the edit is inert.
const PLANTED: Record<string, Record<string, true>> = {
  'a workspace package.json renames the package an alias imports': {
    'packages/app/src/aliases.ts': true, 'packages/app/src/body.test.ts': true, 'packages/app/src/entry.ts': true,
  },
  'an added declaration file declares the module an alias imports': { 'packages/app/src/ambient-use.ts': true },
};

test.runIf(process.platform === 'linux').each(Object.keys(PLANTED))('L9 const-alias, planted over-narrowing: %s, with the alias partition dropped from selection', async name => {
  const arm = ARMS[name]!;
  const dropped = PLANTED[name]!;
  const { checkout, generation, directory } = await fixture(FILES);
  arm.apply(checkout.root);
  const measured = await observeSync(checkout, directory, (_kind, _key, partition) => Object.hasOwn(dropped, partition));
  const graph = await parity(checkout, generation);
  const evaluated = [...new Set(measured.plans.flatMap(plan => plan.partitions))].sort();
  console.log(`L9_CONST_ALIAS_PLANTED ${JSON.stringify({ arm: name, route: measured.execution?.route ?? null, exits: measured.exits, evaluated, ...graph })}`);
  expect(measured.exits).toEqual([]);
  expect(measured.execution?.route).toBe('keyed');
  expect(evaluated.filter(file => Object.hasOwn(dropped, file))).toEqual([]);
  expect(graph.fresh).toEqual(arm.aliases);
  expect(graph.published).not.toEqual(arm.aliases);
  expect(graph.problem).toMatch(/differs from a fresh index/);
}, 240_000);
