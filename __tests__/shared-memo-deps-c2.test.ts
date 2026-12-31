import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import CodeGraph from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase } from './shared-memo-fixture';

// Ruling 190 in PR c2's files (INFRA-6812 R9 repair plan 1.4 and 2.4): a memoized resolver read
// posts its dependency for every reader that uses it. Each case runs the posting check first, so a
// red names the reader that posts nothing for the memo it hit, then parity with a fresh index of
// the target through the keyed patch.

// src/resolution/index.ts razorUsingsCache (getRazorUsings). The key is the reader's own file, and
// the fill reads that file and every `_Imports.razor` above it, so only another producer in the same
// file can hit it (memoHit 'same-file-producer'). `CatalogBrand` comes first in source order and
// fills the usings; `Kind` hits them. The change edits only Pages/_Imports.razor, so `Kind` moves
// from App.Entities to App.Data. The C# fixture turns on the mediatrEdges gate, whose reads are not
// scoped (route `unproved-synthesis-passes: mediatrEdges`), so the pass is off.
const razorShared: MemoCase = {
  before: {
    'Models/CatalogBrand.cs': 'namespace App.Models { public class CatalogBrand { } }\n',
    'Entities/Kind.cs': 'namespace App.Entities { public class Kind { } }\n',
    'Data/Kind.cs': 'namespace App.Data { public class Kind { } }\n',
    'Pages/_Imports.razor': '@using App.Entities\n',
    'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
      '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n}\n',
  },
  change: { 'Pages/_Imports.razor': '@using App.Data\n' },
};

// src/resolution/index.ts witnessGoUnreadMethod (the witness closure in resolveWitnessed). Big's own
// Run is declared in a Go file over the source limit, which the index stores with no nodes; the
// resolver reads that file's bytes to tell whether Big declares Run (GO_UNREAD_WITNESSES, one fact per
// file for every reader), and the answer decides whether `new(Big).Run()` reaches Other's promoted
// Run. Both callers, in two files, read those bytes, so each must post ('source', 'p/e_huge.go').
// Comment lines of 80 bytes: 55,000 of them are 4,400,000 bytes, over the 4 MiB limit.
const overLimit = (head: string) => `${head}\n${`// ${'x'.repeat(76)}\n`.repeat(55_000)}`;
const goUnreadCallers: MemoCase = {
  before: {
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'p/b_first.go': 'package p\n\nfunc first() {\n\tnew(Big).Run()\n}\n',
    'p/c_second.go': 'package p\n\nfunc second() {\n\tnew(Big).Run()\n}\n',
    'p/d_big.go': 'package p\n\ntype Big struct {\n\tOther\n}\n',
    'p/d_other.go': 'package p\n\ntype Other struct{}\n\nfunc (Other) Run() {}\n',
    'p/e_huge.go': overLimit('package p\n\nfunc (Big) Run() {}'),
  },
  // An unrelated edit: the sync runs, and the posting check reads the base it started from.
  change: { 'p/d_other.go': 'package p\n\ntype Other struct{}\n\nfunc (Other) Run() { _ = 1 }\n' },
};

// src/resolution/frameworks/expo-modules.ts bindingMemo (nativeBinding), c1's file. The case is c1's
// expoBindingShared (shared-memo-deps-c1-d.test.ts) with one line appended to src/GeoModule.ts. A
// manual mock puts every TS reference on the one mock-free view, so both calls in src/app.ts share
// the view-keyed memo; its key is the reader's file and the bound name (memoHit
// 'same-file-producer'). first() fills the binding of `Geo` by reading src/GeoModule.ts; second()
// hits it. With c1's same-line edit the keyed route refused `unselected-incident-edge` (the import
// producers read nothing the edit touched); the appended line moves the file node's end line, so the
// import producers are selected and the case reaches the keyed patch. ReferenceResolver posts its
// own ('scope','project') for this framework reader (index.ts:2376-2378, C2D4Core's site), so the
// check skips only that clause. closureCollEdges, rnEventEdgesList and rnXPlatEdges are off: none
// has a planner and each gets a candidate from the Swift or JS nodes here.
const expoBindingAppended: MemoCase = {
  before: {
    '__mocks__/analytics.ts': 'export function track() {}\n',
    'package.json': '{"dependencies":{"expo-modules-core":"^1.0.0","expo":"*"}}\n',
    'ios/GeoModule.swift': 'import ExpoModulesCore\npublic final class GeoModule: Module {\n  public func definition() -> ModuleDefinition {\n' +
      '    Name("Geo")\n    Function("ping") { () -> String in "pong" }\n    Function("locate") { () -> String in "here" }\n  }\n}\n',
    'src/GeoModule.ts': "import { requireNativeModule } from 'expo';\n\nexport default requireNativeModule('Elsewhere');\n",
    'src/app.ts': "import Geo from './GeoModule';\n\nexport function first() {\n  return Geo.ping();\n}\n\n" +
      'export function second() {\n  return Geo.locate();\n}\n',
  },
  change: { 'src/GeoModule.ts': "import { requireNativeModule } from 'expo';\n\nexport default requireNativeModule('Geo');\n// rebound\n" },
};

// src/resolution/frameworks/post-extract-partitions.ts records a false `fileContains` as
// 'file-content-hint', and dirtyPaths looks changed paths up only as 'path'. Elysia's mount pass
// reads a mounted file from the mounting file's partition (elysia.ts walkIn): src/index.ts mounts
// `users` from src/users.ts, which is no Elysia instance yet, so `fileContains(src/users.ts,
// 'Elysia')` is false there. The change makes src/users.ts an instance with a route, so the prefix
// of src/index.ts's mount must reach it: GET /api/users/:id, as a fresh index names it.
const elysiaLateInstance: MemoCase = {
  before: {
    'package.json': '{"dependencies":{"elysia":"*"}}\n',
    'src/handlers.ts': 'export function getUser() { return 1 }\n',
    'src/index.ts': "import { Elysia } from 'elysia'\nimport { users } from './users'\nnew Elysia().group('/api', (app) => app.use(users))\n",
    'src/users.ts': "import { getUser } from './handlers'\nexport const users = { getUser }\n",
  },
  change: {
    'src/users.ts': "import { Elysia } from 'elysia'\nimport { getUser } from './handlers'\n" +
      "export const users = new Elysia({ prefix: '/users' })\n  .get('/:id', getUser)\n",
  },
};

describe.runIf(process.platform === 'linux')('PR c2 memo rows: every reader of a memoized read posts its reads', () => {
  test('index.ts razorUsingsCache: a later reader in the same file posts the _Imports.razor it took from the memo', async () => {
    const run = await runMemoCase(razorShared, { disabledPasses: ['mediatrEdges'] });
    expectSecondReaderPostings(run, razorShared, [], { memoHit: 'same-file-producer' });
    expectKeyedTargetParity(run);
  }, 120_000);

  test('index.ts witnessGoUnreadMethod: every Go caller posts the unread file whose bytes it read', async () => {
    const run = await runMemoCase(goUnreadCallers);
    const base = run.base;
    expect(base?.unreadable, 'the base postings were read').toBeUndefined();
    const relative = (key: string) => base!.sourceRoot && key.startsWith(`${base!.sourceRoot}/`) ? key.slice(base!.sourceRoot.length + 1) : key;
    const readers = base!.references.filter(r => r.nodePosting && r.referenceKind === 'calls' && /\bRun$/.test(r.referenceName) &&
      (r.file === 'p/b_first.go' || r.file === 'p/c_second.go'));
    expect(readers.map(r => r.file).sort(), 'one Run caller in each of the two files').toEqual(['p/b_first.go', 'p/c_second.go']);
    const lacking = readers.filter(r => !r.postings.some(({ kind, key }) => kind === 'source' && relative(key) === 'p/e_huge.go'))
      .map(r => `${r.file} ${r.caller} ${r.line}:${r.column} posts ${r.postings.map(({ kind, key }) => `${kind}|${relative(key)}`).join(', ')}`);
    expect(lacking, `Run callers that post no (source, p/e_huge.go):\n${lacking.join('\n')}`).toEqual([]);
    for (const route of run.routes) expect(route).toEqual({ route: 'keyed', reason: undefined });
    expect(run.routes.length, 'the change reaches a replay').toBeGreaterThan(0);
    expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
    expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
  }, 300_000);

  test('expo-modules.ts bindingMemo: a second call in the file posts the module file its binding read', async () => {
    const run = await runMemoCase(expoBindingAppended, { disabledPasses: ['closureCollEdges', 'rnEventEdgesList', 'rnXPlatEdges'] });
    const routes = JSON.stringify(run.routes);
    expect(run.routes.length, `the change reaches a replay ${routes}`).toBeGreaterThan(0);
    for (const route of run.routes) expect(route, `sync replay routes ${routes}`).toEqual({ route: 'keyed', reason: undefined });
    expectSecondReaderPostings(run, expoBindingAppended, [], { resolverScopeProject: 'c2', memoHit: 'same-file-producer' });
    expectKeyedTargetParity(run);
  }, 120_000);

  test('post-extract file-content-hint: a mounted file that becomes an Elysia instance takes the mount prefix', async () => {
    const run = await runMemoCase(elysiaLateInstance);
    expect(run.target.edges.filter(edge => edge.includes('GET /api/users/:id')), 'a fresh index names the mounted route').not.toEqual([]);
    expectKeyedTargetParity(run);
  }, 120_000);
});

// A resolver lives as long as its CodeGraph, and a long-lived one (`serve --mcp`, a watcher) syncs
// on the same object again and again (see sync-memo-lifetime.test.ts). Each case indexes the first
// tree, edits it, syncs on that one object, and compares edges and unresolved references with a
// full index of the final tree in a folder of its own.
type Files = Record<string, string>;
let lifetimeRoots: string[] = [];
let lifetimeGraphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of lifetimeGraphs) graph.close();
  lifetimeGraphs = [];
  for (const root of lifetimeRoots) fs.rmSync(root, { recursive: true, force: true });
  lifetimeRoots = [];
});

function lifetimeRoot(files: Files): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-c2-memo-lifetime-'));
  lifetimeRoots.push(root);
  writeTree(root, files);
  return root;
}

function writeTree(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

async function indexed(root: string): Promise<CodeGraph> {
  const graph = await CodeGraph.init(root, { index: true });
  lifetimeGraphs.push(graph);
  return graph;
}

/** Every edge by its ends' natural keys, and every reference left unresolved. */
function graphState(root: string, graph: CodeGraph): string[] {
  const keys = new Map(graph.getFiles()
    .flatMap((file) => graph.getNodesInFile(file.path))
    .map((n) => [n.id, `${n.kind} ${n.filePath}:${n.qualifiedName}:${n.startLine}`] as const));
  const edges = graph.getOutgoingEdgesFrom([...keys.keys()])
    .map((e) => `${e.kind} ${keys.get(e.source)} -> ${keys.get(e.target) ?? e.target} @${e.line}:${e.column}`);
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    const refs = (db.getDb()
      .prepare('SELECT reference_name, reference_kind, file_path, line, col, status FROM unresolved_refs')
      .all() as Array<Record<string, unknown>>)
      .map((r) => `ref ${r.file_path}:${r.line}:${r.col} ${r.reference_kind} ${r.reference_name} ${r.status}`);
    return [...edges, ...refs].sort();
  } finally {
    db.close();
  }
}

describe('PR c2 memo rows: a sync on one object drops what the memo read before the edit', () => {
  // index.ts razorUsingsCache: List.razor's usings are read into the cache by the first index. The
  // edit moves Pages/_Imports.razor from App.Entities to App.Data and touches List.razor so the sync
  // resolves its references again on the same resolver.
  test('index.ts razorUsingsCache: a sync after an _Imports.razor edit resolves Kind as a fresh index does', async () => {
    const before = { ...razorShared.before };
    const after: Files = {
      'Pages/_Imports.razor': '@using App.Data\n',
      'Pages/List.razor': '@using App.Models\n<h1>List</h1>\n@code {\n' +
        '  private CatalogBrand _b = new CatalogBrand();\n  private Kind _k = new Kind();\n  // edited\n}\n',
    };
    const root = lifetimeRoot(before);
    const graph = await indexed(root);
    writeTree(root, after);
    await graph.sync();
    const fullRoot = lifetimeRoot({ ...before, ...after });
    const full = graphState(fullRoot, await indexed(fullRoot));
    expect(full.filter((line) => line.includes('Data/Kind.cs')), 'a fresh index resolves Kind to App.Data').not.toEqual([]);
    expect(graphState(root, graph)).toEqual(full);
  }, 120_000);
});
