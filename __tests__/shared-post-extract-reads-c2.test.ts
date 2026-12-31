import { describe, expect, test } from 'vitest';
import { PostExtractPartitions, type PostExtractReads, type PostExtractScope } from '../src/resolution/frameworks/post-extract-partitions';
import type { InputReader } from '../src/resolution/input-reader';
import type { ResolutionContext } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import type { Node } from '../src/types';
import { expectKeyedTargetParity, runMemoCase, type MemoCase } from './shared-memo-fixture';

// PR c2 (INFRA-6812 R9 repair plan, D4 the read boundary) in post-extract-partitions.ts: every
// context read a post-extract partition makes is recorded under a key that dirtyPaths looks up when
// the read's answer can change, and a read with no key throws. Each test records a predecessor's
// partitions through the observed view (as a base build does), then asks dirtyPaths which of them a
// change selects. A partition that is not selected keeps its old output on the keyed patch.

const PASS = 'probe';

function node(file: string, kind: Node['kind'], name: string, qualifiedName = `${file}::${name}`): Node {
  return {
    id: `${kind}:${file}:${name}`, kind, name, qualifiedName, filePath: file, language: 'typescript',
    startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0,
  } as Node;
}

/** A context over fixed nodes and file text. */
function graph(nodes: Node[], files: Record<string, string> = {}, extra: Partial<ResolutionContext> = {}): ResolutionContext {
  return {
    getNodesInFile: (file: string) => nodes.filter(n => n.filePath === file),
    getNodesByName: (name: string) => nodes.filter(n => n.name === name),
    isAbsentName: (name: string) => !nodes.some(n => n.name === name),
    getNodesByLowerName: (lower: string) => nodes.filter(n => n.name.toLowerCase() === lower),
    getNodesByQualifiedName: (qualified: string) => nodes.filter(n => n.qualifiedName === qualified),
    getNodeById: (id: string) => nodes.find(n => n.id === id) ?? null,
    getNodesByKind: (kind: Node['kind']) => nodes.filter(n => n.kind === kind),
    *iterateNodesByKind(kind: Node['kind']) { yield* nodes.filter(n => n.kind === kind); },
    getAllFiles: () => Object.keys(files).sort(),
    readFile: (file: string) => files[file] ?? null,
    fileExists: (file: string) => file in files,
    fileContains: (file: string, needle: string) => (files[file] ?? '').includes(needle),
    getProjectRoot: () => '/repo',
    ...extra,
  } as unknown as ResolutionContext;
}

function store(reads: readonly DerivedRead[]): PostExtractReads {
  return {
    byLookup: (boundary, pass, kind, key) => reads.filter(read =>
      read.boundary === boundary && read.pass === pass && read.lookupKind === kind && read.lookupKey === key),
    byPartition: (boundary, pass, partition) => reads.filter(read =>
      read.boundary === boundary && read.pass === pass && read.partition === partition),
  };
}

/** The reads a base build records for each partition, each evaluated through the observed view. */
function recorded(before: ResolutionContext, partitions: Record<string, (view: ResolutionContext) => unknown>): DerivedRead[] {
  const base = new PostExtractPartitions(PASS, before, undefined, { visits: 0, postingReads: 0 });
  for (const [partition, read] of Object.entries(partitions)) base.evaluate(partition, read);
  return base.updates().flatMap(update => update.reads);
}

/** The partitions a change selects. */
function select(after: ResolutionContext, reads: readonly DerivedRead[], change: Partial<PostExtractScope>): string[] {
  const scope = { previous: store(reads), changedPaths: [], previousFrameworks: [], sourceOrderChanged: false, ...change };
  return [...new PostExtractPartitions(PASS, after, scope as PostExtractScope, { visits: 0, postingReads: 0 }).dirtyPaths(() => false)].sort();
}

const changedFile = (file: string, ids: string[] = []): Partial<PostExtractScope> =>
  ({ changedPaths: [file], changedNodePaths: new Set([file]), changedNodeIds: new Set(ids) });

describe('post-extract reads: a change selects every partition whose read it can answer differently', () => {
  test('a name lookup selects its reader when a changed file now declares the name', () => {
    const reads = recorded(graph([]), {
      byName: view => view.getNodesByName('Base'),
      absent: view => view.isAbsentName?.('Base'),
      other: view => view.getNodesByName('Other'),
    });
    const after = graph([node('src/base.ts', 'class', 'Base')]);
    expect(select(after, reads, changedFile('src/base.ts'))).toEqual(['absent', 'byName']);
  });

  test('a name lookup selects its reader when the file that declared the name drops it', () => {
    const declared = node('src/base.ts', 'class', 'Base');
    const reads = recorded(graph([declared]), {
      byName: view => view.getNodesByName('Base'),
      other: view => view.getNodesByName('Other'),
    });
    expect(select(graph([]), reads, changedFile('src/base.ts', [declared.id]))).toEqual(['byName']);
  });

  test('folded-name, qualified-name, node and kind lookups select their readers from a changed file\'s nodes', () => {
    const added = node('src/user.ts', 'route', 'UserService', 'app::UserService');
    const reads = recorded(graph([]), {
      folded: view => view.getNodesByLowerName('userservice'),
      qualified: view => view.getNodesByQualifiedName('app::UserService'),
      byId: view => view.getNodeById?.(added.id),
      byKind: view => view.getNodesByKind('route'),
      iterated: view => [...(view.iterateNodesByKind?.('route') ?? [])],
      unrelated: view => view.getNodesByKind('enum'),
    });
    expect(select(graph([added]), reads, changedFile('src/user.ts')))
      .toEqual(['byId', 'byKind', 'folded', 'iterated', 'qualified']);
  });

  test('a kind lookup selects its reader when a changed node id names the kind', () => {
    const removed = node('src/user.ts', 'route', 'GET /users');
    const reads = recorded(graph([removed]), {
      byKind: view => view.getNodesByKind('route'),
      unrelated: view => view.getNodesByKind('enum'),
    });
    // generateNodeId's shape: the kind, a colon, a hash.
    expect(select(graph([]), reads, changedFile('src/user.ts', ['route:0123456789abcdef0123456789abcdef']))).toEqual(['byKind']);
  });

  test('a file-list read selects its reader when the source order changes, and only then', () => {
    const reads = recorded(graph([], { 'a.py': '' }), {
      listing: view => view.getAllFiles(),
      text: view => view.readFile('a.py'),
    });
    const after = graph([], { 'a.py': '', 'svc/setup.py': '' });
    expect(select(after, reads, { changedPaths: ['svc/setup.py'], sourceOrderChanged: true })).toEqual(['listing']);
    expect(select(after, reads, { changedPaths: ['svc/setup.py'], sourceOrderChanged: false })).toEqual([]);
  });

  test('an ambient read selects its reader when a declaration file changes', () => {
    const context = graph([], {}, { getAmbientDeclaration: () => undefined, getDeclarationFiles: () => [] });
    const reads = recorded(context, {
      ambient: view => view.getAmbientDeclaration?.('class:x'),
      declarations: view => view.getDeclarationFiles?.(),
    });
    expect(select(context, reads, { changedPaths: ['types/env.d.ts'] })).toEqual(['ambient', 'declarations']);
  });

  test('a direct input read selects its reader when that input changes', () => {
    const input = {
      readText: (file: string) => file === 'codegraph.json' ? '{}' : null,
      kind: () => 'file', list: () => [], derived: () => null,
    } as unknown as InputReader;
    const context = graph([], {}, { input });
    const reads = recorded(context, {
      text: view => view.input.readText('codegraph.json'),
      kind: view => view.input.kind('tsconfig.base.json'),
      list: view => view.input.list('packages', { entries: 'directory' }),
    });
    expect(select(context, reads, { changedInputPaths: ['codegraph.json', 'tsconfig.base.json', 'packages/ui/package.json'] }))
      .toEqual(['kind', 'list', 'text']);
  });

  test('a workspace read selects its reader when pnpm-workspace.yaml changes', () => {
    const context = graph([], {}, { getWorkspacePackages: () => null });
    const reads = recorded(context, { workspace: view => view.getWorkspacePackages?.() });
    expect(select(context, reads, { changedInputPaths: ['pnpm-workspace.yaml'] })).toEqual(['workspace']);
  });

  // C2Memo2's file-content-hint lookup (base commit 34e8df2c): no other key selects this partition.
  test('a file read without its needle selects its reader when that file changes', () => {
    const context = graph([], { 'src/users.ts': 'export const users = {}\n' });
    const reads = recorded(context, { 'src/index.ts': view => view.fileContains?.('src/users.ts', 'Elysia') });
    expect(select(context, reads, { changedPaths: ['src/users.ts'] })).toEqual(['src/index.ts']);
  });

  test('a memo hit in another partition records the reads its fill made', () => {
    const context = graph([], { 'src/shared.ts': 'x' });
    const memo = {};
    const fill = (view: ResolutionContext) => view.readFile('src/shared.ts');
    const reads = recorded(context, {
      first: view => view.captureDependencyMemo ? view.captureDependencyMemo(memo, 'shared', () => fill(view)) : fill(view),
      second: view => view.replayDependencyMemo?.(memo, 'shared'),
    });
    expect(select(context, reads, { changedPaths: ['src/shared.ts'] })).toEqual(['first', 'second']);
  });

  test('a memo hit with no recorded fill throws', () => {
    expect(() => recorded(graph([]), { hit: view => view.replayDependencyMemo!({}, 'never-filled') }))
      .toThrow(/post-extract.*memo/);
  });

  test('a context read with no lookup key throws instead of recording nothing', () => {
    const context = graph([], {}, { resolveImport: () => null });
    expect(() => recorded(context, { resolve: view => view.resolveImport!({} as never) })).toThrow(/unkeyed/);
  });
});

// A real pass: svc/setup.py makes svc a Python service root, so `from items import router` in
// app/main.py now resolves to svc/items.py, and FastAPI's mount pass names that router's route under
// the include prefix: GET /api/items, as a fresh index names it. The partition that resolved the
// import built the Python module index from the file list (getAllFiles, recorded as 'file-order'),
// and no other key it read names svc/setup.py.
const fastapiServiceRoot: MemoCase = {
  before: {
    'requirements.txt': 'fastapi\n',
    'app/main.py': 'from fastapi import FastAPI\nfrom items import router\n\napp = FastAPI()\napp.include_router(router, prefix="/api")\n',
    'svc/items.py': 'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.get("/items")\ndef list_items():\n    return []\n',
  },
  change: { 'svc/setup.py': 'from setuptools import setup\nsetup(name="svc")\n' },
};

describe.runIf(process.platform === 'linux')('post-extract reads: a real pass through the keyed patch', () => {
  test('fastapi: a new service root moves an included router under its mount prefix', async () => {
    const run = await runMemoCase(fastapiServiceRoot);
    expect(run.target.edges.filter(edge => edge.includes('GET /api/items')), 'a fresh index names the mounted route').not.toEqual([]);
    expectKeyedTargetParity(run);
  }, 120_000);
});
