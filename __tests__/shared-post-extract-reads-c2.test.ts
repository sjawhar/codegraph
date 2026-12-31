import { posix } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { contentClass, contentClassMembersAmong, MANUAL_MOCKS_CLASS, SPRING_MARKED_JAVA } from '../src/resolution/content-classes';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { PostExtractPartitions, type PostExtractReads, type PostExtractScope } from '../src/resolution/frameworks/post-extract-partitions';
import type { InputReader } from '../src/resolution/input-reader';
import type { ResolutionContext, StagedPythonRoots } from '../src/resolution/types';
import { ResolutionDependencyCapture, type DerivedRead } from '../src/shared/resolution-dependencies';
import type { Node } from '../src/types';
import { testContextReads } from './resolution-context-input';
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

// C2IntegPE (c2 integration): the reads the content-class and Python-roots work added to the context
// (rulings 199, 202). filesInContentClass and getFilesInDirectory list indexed files; stagedPythonRoots
// hands over the Python root set a keyed sync proved unchanged. Each case evaluates every partition's
// reader afresh on the tree before and after the change, and the partitions dirtyPaths selects must
// include every one whose answer differs: a selected one runs again, and one left out keeps an answer a
// fresh evaluation still gives.

type Reader = (view: ResolutionContext) => unknown;

/** The partitions whose answer differs between a fresh evaluation before and after the change. */
function changedAnswers(before: ResolutionContext, after: ResolutionContext, readers: Record<string, Reader>): string[] {
  return Object.entries(readers)
    .filter(([, read]) => JSON.stringify(read(before)) !== JSON.stringify(read(after)))
    .map(([partition]) => partition).sort();
}

/** A tree whose content classes and directory listings are computed from its files, as the index answers them. */
function tree(files: Record<string, string>, extra: Partial<ResolutionContext> = {}): ResolutionContext {
  const paths = Object.keys(files);
  return graph([], files, {
    filesInContentClass: (id: string) => contentClassMembersAmong(contentClass(id), paths, file => files[file] ?? null),
    getFilesInDirectory: (dir: string) => paths.filter(file => posix.dirname(file) === (dir === '' ? '.' : dir)).sort(),
    ...extra,
  });
}

function without(files: Record<string, string>, file: string): Record<string, string> {
  const rest = { ...files };
  delete rest[file];
  return rest;
}

/** A source that entered or left the indexed list. */
const enteredOrLeft = (file: string): Partial<PostExtractScope> =>
  ({ ...changedFile(file), enteredOrLeftPaths: [file], sourceOrderChanged: true });

describe('post-extract reads: content classes, directory listings and the staged Python roots', () => {
  test('a content-class read selects its reader when a file joins or leaves the class, or a member is added or removed', () => {
    const java = {
      'src/Svc.java': '@Service\nclass Svc {}\n',
      'src/Plain.java': 'class Plain {}\n',
      'web/app.ts': 'export {};\n',
    };
    // Spring's detector reads members until one is marked; this reader reads every member's text.
    const readers: Record<string, Reader> = {
      spring: view => view.filesInContentClass?.(SPRING_MARKED_JAVA).map(file => [file, view.readFile(file)]),
      mocks: view => view.filesInContentClass?.(MANUAL_MOCKS_CLASS),
      web: view => view.readFile('web/app.ts'),
    };
    const reads = recorded(tree(java), readers);
    const cases: Array<[label: string, after: Record<string, string>, change: Partial<PostExtractScope>, expected: string[]]> = [
      ['src/Plain.java gains @Service and joins', { ...java, 'src/Plain.java': '@Service\nclass Plain {}\n' }, changedFile('src/Plain.java'), ['spring']],
      ['src/Svc.java loses its marker and leaves', { ...java, 'src/Svc.java': 'class Svc {}\n' }, changedFile('src/Svc.java'), ['spring']],
      ['a marked file is added', { ...java, 'src/New.java': '@Repository\nclass New {}\n' }, enteredOrLeft('src/New.java'), ['spring']],
      ['a member is removed', without(java, 'src/Svc.java'), enteredOrLeft('src/Svc.java'), ['spring']],
      ['a manual mock is added', { ...java, 'web/__mocks__/api.ts': 'export {};\n' }, enteredOrLeft('web/__mocks__/api.ts'), ['mocks']],
      ['a file outside every class is edited', { ...java, 'src/Plain.java': 'class Plain { int x; }\n' }, changedFile('src/Plain.java'), []],
    ];
    for (const [label, after, change, expected] of cases) {
      expect(changedAnswers(tree(java), tree(after), readers), `${label}: fresh answers`).toEqual(expected);
      expect(select(tree(after), reads, change), label).toEqual(expected);
    }
  });

  // getFilesInDirectory is keyed as the indexed list's order, as getAllFiles is and as the resolver
  // view posts it ('source-order',''): every listing is selected when a source enters or leaves the
  // list or moves in it, and none by an edit in place. C2Lead (c2 integration) kept the existing key;
  // a narrower per-directory key waits on R9Lead-4.
  test('a directory-listing read selects its reader when the source order changes, and not on an edit in place', () => {
    const files = { 'README.md': '', 'src/a.ts': '', 'src/b.ts': '', 'src/deep/c.ts': '' };
    const readers: Record<string, Reader> = {
      root: view => view.getFilesInDirectory?.(''),
      src: view => view.getFilesInDirectory?.('src'),
      deep: view => view.getFilesInDirectory?.('src/deep'),
      text: view => view.readFile('README.md'),
    };
    const listings = ['deep', 'root', 'src'];
    const reads = recorded(tree(files), readers);
    const cases: Array<[label: string, after: Record<string, string>, change: Partial<PostExtractScope>, fresh: string[], expected: string[]]> = [
      ['a file is added to src', { ...files, 'src/e.ts': '' }, enteredOrLeft('src/e.ts'), ['src'], listings],
      ['a file is removed from src/deep', without(files, 'src/deep/c.ts'), enteredOrLeft('src/deep/c.ts'), ['deep'], listings],
      ['a file is added at the root', { ...files, 'LICENSE': '' }, enteredOrLeft('LICENSE'), ['root'], listings],
      ['a file in src is edited', { ...files, 'src/a.ts': 'export {};\n' }, changedFile('src/a.ts'), [], []],
    ];
    for (const [label, after, change, fresh, expected] of cases) {
      // Every reader whose fresh answer differs is among those selected.
      expect(changedAnswers(tree(files), tree(after), readers), `${label}: fresh answers`).toEqual(fresh);
      expect(select(tree(after), reads, change), label).toEqual(expected);
    }
  });

  test('a staged Python roots read selects its reader when a change can move a root, and only then', () => {
    const roots: StagedPythonRoots = { projectRoots: [''], localRoots: [], hasFile: () => true, hasPythonFileUnder: () => true };
    const files = { 'app/main.py': 'import items\n', 'svc/items.py': 'router = None\n' };
    const reads = recorded(tree(files, { stagedPythonRoots: () => roots }), {
      roots: view => view.stagedPythonRoots?.(),
      main: view => view.readFile('app/main.py'),
    });
    const after = tree(files, { stagedPythonRoots: () => roots });
    // Ruling 202's root inputs: a build or tool config, setup.py, __init__.py, and a folder that
    // gains or loses its first Python file. An edit to a module in place moves no root.
    const cases: Array<[label: string, change: Partial<PostExtractScope>, expected: string[]]> = [
      ['pyproject.toml changes', { changedInputPaths: ['pyproject.toml'] }, ['roots']],
      ['a service\'s pytest.ini changes', { changedInputPaths: ['svc/pytest.ini'] }, ['roots']],
      ['svc/setup.py is added', enteredOrLeft('svc/setup.py'), ['roots']],
      ['an __init__.py is edited', changedFile('svc/__init__.py'), ['roots']],
      ['a folder gains its first Python file', enteredOrLeft('jobs/run.py'), ['roots']],
      ['svc loses its only Python file', enteredOrLeft('svc/items.py'), ['roots']],
      ['a module is edited in place', changedFile('svc/items.py'), []],
      ['the reader\'s own source is edited', changedFile('app/main.py'), ['main']],
      ['a TypeScript file is added', enteredOrLeft('web/app.ts'), []],
      ['a TypeScript config changes', { changedInputPaths: ['tsconfig.json'] }, []],
    ];
    for (const [label, change, expected] of cases) expect(select(after, reads, change), label).toEqual(expected);
  });
});

describe('resolver view: the staged Python roots', () => {
  test('a stagedPythonRoots read posts the root set, the key a change that can move a root touches', () => {
    const { db } = createDatabase(':memory:');
    try {
      const roots: StagedPythonRoots = { projectRoots: [''], localRoots: [], hasFile: () => true, hasPythonFileUnder: () => true };
      const capture = new ResolutionDependencyCapture(db);
      const view = observeResolutionContext({ ...testContextReads(), stagedPythonRoots: () => roots } as unknown as ResolutionContext, capture);
      capture.begin(1, 'roots-reader');
      expect(view.stagedPythonRoots?.()).toBe(roots);
      capture.end(true);
      capture.seal();
      // seekChangedReferenceDependencies touches ('python-root-set','') for each change that can move
      // a root, and the keyed patch then builds the whole index (shared-keyed-scan-paths.test.ts).
      // begin posts the reader's own node; the rest is what the read posted.
      const postings = db.prepare(`SELECT kind, key FROM main.resolution_dependency_posting
        WHERE producer = 1 AND kind <> 'node' ORDER BY kind, key`).all().map(({ kind, key }) => [kind, key]);
      expect(postings).toEqual([['python-root-set', '']]);
    } finally {
      db.close();
    }
  });
});

// The keyed patch hands dirtyPaths what it computed: the content classes of each changed source
// indexed now, and the sources that entered or left the indexed list. app/__mocks__/items.py is a
// manual mock (a content class the path decides), and svc/setup.py a new Python service root.
const fastapiMockAndRoot: MemoCase = {
  before: fastapiServiceRoot.before,
  change: { ...fastapiServiceRoot.change, 'app/__mocks__/items.py': 'router = None\n' },
};

describe.runIf(process.platform === 'linux')('post-extract reads: the keyed patch\'s scope', () => {
  test('dirtyPaths gets the changed content classes and the sources that entered the list', async () => {
    const scopes: PostExtractScope[] = [];
    const dirtyPaths = PostExtractPartitions.prototype.dirtyPaths;
    const spy = vi.spyOn(PostExtractPartitions.prototype, 'dirtyPaths').mockImplementation(function (
      this: PostExtractPartitions, accepts: (file: string) => boolean,
    ) {
      if (this.scope) scopes.push(this.scope);
      return dirtyPaths.call(this, accepts);
    });
    try {
      const run = await runMemoCase(fastapiMockAndRoot);
      expectKeyedTargetParity(run);
    } finally {
      spy.mockRestore();
    }
    expect(scopes.length, 'keyed post-extract partitions asked').toBeGreaterThan(0);
    for (const scope of scopes) {
      expect([...scope.enteredOrLeftPaths ?? []].sort()).toEqual(['app/__mocks__/items.py', 'svc/setup.py']);
      expect(scope.changedContentClasses).toEqual([MANUAL_MOCKS_CLASS]);
    }
  }, 120_000);
});
