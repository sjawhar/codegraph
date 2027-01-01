/**
 * INFRA-6812 R9, PR c3 (D6), design sections 3.1 and 3.4: what `SynthesisReads`
 * records for a synthesis pass, and where it must refuse instead of recording
 * nothing.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { ReferenceResolver } from '../src/resolution';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { tierFileCollector } from '../src/resolution/tier-synthesizer';
import type { ImportMapping, ResolutionContext } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import type { QueryBuilder } from '../src/db/queries';
import { NODE_KINDS, type Node } from '../src/types';

function fnNode(file: string, name: string, startLine: number, endLine: number): Node {
  return {
    id: `${file}::${name}`, kind: 'function', name, qualifiedName: `${file}::${name}`, filePath: file,
    language: 'typescript', startLine, endLine, startColumn: 0, endColumn: 1,
  } as Node;
}

function readSet(reads: readonly DerivedRead[]): string[] {
  return reads.map(read => JSON.stringify([read.lookupKind, read.lookupKey, read.empty])).sort();
}

// Design 3.4, as the resolver's capture (resolution-dependencies.ts replayMemo):
// a hit on an entry that no fill of this capture saved has no reads to give. While
// a partition records reads it is an unkeyed read and fails loudly; with none,
// nothing is recorded and the hit is free.
describe('a synthesis memo hit with no saved reads', () => {
  test('throws while a partition records reads', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    expect(() => reads.inPartition('P', () => reads.replayMemo({}, 'aliases'))).toThrow(/"aliases"/);
  });

  test('throws inside a fill outside every partition, whose saved reads would miss it', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    expect(() => reads.captureMemo({}, 'layout', () => reads.replayMemo({}, 'aliases'))).toThrow(/"aliases"/);
  });

  test('control: records nothing and does not throw while no partition records reads', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    expect(() => reads.replayMemo({}, 'aliases')).not.toThrow();
    expect(reads.reads('')).toEqual([]);
  });

  test('control: a capture that is off never throws', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass', false);
    expect(() => reads.inPartition('P', () => reads.replayMemo({}, 'aliases'))).not.toThrow();
  });
});

// Design 3.4, second bullet (risk 7.2): tierFileCollector keeps one file-facts cache
// for every partition. A partition whose facts come from that cache must record the
// same reads as it records with a cold cache; the hypothesis was that the lazy
// `nodes` getter leaves `graph-file` in the first partition only.
describe('tierFileCollector: a partition served from the shared file cache', () => {
  const SOURCES: Record<string, string> = {
    'a.ts': "import { svc } from './b';\nexport function load() {\n  return svc.get('/users');\n}\n",
    'c.ts': "import { svc } from './b';\nexport function save() {\n  return svc.post('/users');\n}\n",
    'b.ts': "import axios from 'axios';\nexport const svc = axios.create({ baseURL: '/api' });\nexport function ping() {\n  return svc.get('/ping');\n}\n",
  };
  const NODES: Record<string, Node[]> = {
    'a.ts': [fnNode('a.ts', 'load', 2, 4)],
    'c.ts': [fnNode('c.ts', 'save', 2, 4)],
    'b.ts': [fnNode('b.ts', 'ping', 3, 5)],
  };
  const svc = (file: string): ImportMapping[] => [
    { localName: 'svc', exportedName: 'svc', source: './b', isDefault: false, isNamespace: false, resolvedPath: 'b.ts' },
  ].filter(() => file !== 'b.ts');
  const context = (): ResolutionContext => ({
    input: { readText: (file: string) => SOURCES[file] ?? null },
    readFile: (file: string) => SOURCES[file] ?? null,
    fileExists: (file: string) => file in SOURCES,
    isIndexedFile: (file: string) => file in SOURCES,
    getAllFiles: () => Object.keys(SOURCES),
    getNodesInFile: (file: string) => NODES[file] ?? [],
    getNodesByName: (name: string) => Object.values(NODES).flat().filter(node => node.name === name),
    getImportMappings: (file: string) => svc(file),
  }) as unknown as ResolutionContext;

  function httpSites(facts: ReturnType<ReturnType<typeof tierFileCollector>>['facts']): number {
    return facts.filter(fact => fact.kind === 'http').length;
  }

  test('records the reads a cold cache records, for an importer and for the cached file itself', () => {
    const warm = tierFileCollector(context());
    warm('a.ts', [], true);
    const warmC = warm('c.ts', [], true);
    const warmB = warm('b.ts', [], true);
    const coldC = tierFileCollector(context())('c.ts', [], true);
    const coldB = tierFileCollector(context())('b.ts', [], true);
    // Not vacuous: c.ts finds its site only through b.ts's client (svc is no client name), and b.ts its own.
    if (httpSites(coldC.facts) !== 1 || httpSites(coldB.facts) !== 1 || httpSites(warmC.facts) !== 1 || httpSites(warmB.facts) !== 1) {
      throw new Error(`UNKNOWN: the fixture found ${httpSites(coldC.facts)}/${httpSites(warmC.facts)} sites in c.ts and ` +
        `${httpSites(coldB.facts)}/${httpSites(warmB.facts)} in b.ts (cold/warm), not 1 each`);
    }
    expect(readSet(warmC.reads)).toEqual(readSet(coldC.reads));
    expect(readSet(warmB.reads)).toEqual(readSet(coldB.reads));
    expect(readSet(warmC.reads)).toContain(JSON.stringify(['source', 'b.ts', false]));
    expect(readSet(warmB.reads)).toContain(JSON.stringify(['graph-file', 'b.ts', false]));
  });
});

// Design 3.1, "Capture through one exhaustive observer": the view keys every
// ResolutionContext member as the resolver's observer does (dependency-reads.ts).
describe('the synthesis view', () => {
  const parent = fnNode('base.ts', 'Base', 1, 3);
  const raw = (): ResolutionContext => ({
    input: { readText: () => null },
    readFile: () => 'text',
    getAllFiles: () => ['a.ts'],
    getNodesInFile: () => [],
    getNodesByName: () => [],
    getNearestAliases: () => null,
    getSuperclassNodes: () => [parent],
    filesInContentClass: () => ['a.vue'],
    getFilesInDirectory: () => ['src/a.ts'],
    getNodesByKind: () => [],
    getNodesByQualifiedName: () => [],
  }) as unknown as ResolutionContext;

  function recorded(reads: SynthesisReads, partition: string): string[] {
    return readSet(reads.reads(partition));
  }

  test('records the resolver keys of members the hand-bound view passed through unobserved', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const view = reads.context(raw());
    reads.inPartition('P', () => {
      view.filesInContentClass!('vue-sfc');
      view.getFilesInDirectory!('src');
      view.getNodesByKind('route');
      view.getNodesByQualifiedName('a.ts::A');
    });
    expect(recorded(reads, 'P')).toEqual([
      JSON.stringify(['content-class', 'vue-sfc', false]),
      JSON.stringify(['node-kind', 'route', true]),
      JSON.stringify(['qualified', 'a.ts::A', true]),
      JSON.stringify(['source-order', '', false]),
    ]);
  });

  test('keeps the keys of members the hand-bound view recorded', () => {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const view = reads.context(raw());
    reads.inPartition('P', () => {
      view.getSuperclassNodes!('Leaf');
      view.readFile('a.ts');
      view.getNodesInFile('a.ts');
      view.getNearestAliases!('a.ts');
    });
    expect(recorded(reads, 'P')).toEqual([
      JSON.stringify(['alias-config', '', true]),
      JSON.stringify(['extends', 'Leaf', false]),
      JSON.stringify(['graph-file', 'a.ts', true]),
      JSON.stringify(['node', parent.id, false]),
      JSON.stringify(['source', 'a.ts', false]),
    ]);
  });

  test('a member a pass assigns on its view stays on the view', () => {
    const context = raw();
    const original = context.getNodesByName;
    const view = new SynthesisReads('capture-test', 'capturePass').context(context);
    view.getNodesByName = () => [parent];
    expect(context.getNodesByName).toBe(original);
    expect(view.getNodesByName('Base')).toEqual([parent]);
  });

  test('control: a capture that is off hands the context back unchanged', () => {
    const context = raw();
    expect(new SynthesisReads('capture-test', 'capturePass', false).context(context)).toBe(context);
  });

  // Exhaustiveness: the members come from the resolver's own context at run time.
  // A stand-in with those members answers an empty list, so each call reaches the
  // observer without a graph.
  function resolverContext(): ResolutionContext {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-capture-'));
    try {
      return new ReferenceResolver(root, {} as unknown as QueryBuilder).getResolutionContext();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  function standIn(context: ResolutionContext, planted?: string): Record<string, unknown> {
    const stand: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(context)) stand[name] = typeof value === 'function' ? () => [] : value;
    if (planted) stand[planted] = () => [];
    return stand;
  }

  /** Members the view hands over as the stand-in's own function, and members a call finds no observer case for. */
  function coverage(stand: Record<string, unknown>) {
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const view = reads.context(stand as unknown as ResolutionContext) as unknown as Record<string, unknown>;
    const members = Object.keys(stand).filter(name => typeof stand[name] === 'function');
    const unobserved = members.filter(name => view[name] === stand[name]);
    const unkeyed: string[] = [];
    reads.inPartition('P', () => {
      for (const name of members) {
        const member = view[name];
        if (typeof member !== 'function') {
          unkeyed.push(`${name} (not on the view)`);
          continue;
        }
        try {
          member('a.ts', ['function']);
        } catch (error) {
          // A member with a case may refuse the stand-in's answer; only a member with none fails here.
          if (/posts no dependency key/.test(String(error))) unkeyed.push(name);
        }
      }
    });
    return { members, unobserved, unkeyed };
  }

  test("every method of the resolver's context is observed through the view, and each has a key", () => {
    const stand = standIn(resolverContext());
    const { members, unobserved, unkeyed } = coverage(stand);
    // Not vacuous: the enumeration holds members the hand-bound view bound and members it passed through.
    for (const name of ['getNodesByName', 'readFile', 'filesInContentClass', 'getFilesInDirectory', 'getNodesByQualifiedName']) {
      if (!members.includes(name)) throw new Error(`UNKNOWN: the resolver's context has no ${name} among its ${members.length} methods`);
    }
    expect(unobserved).toEqual([]);
    expect(unkeyed).toEqual([]);
  });

  test('control: a context method no observer case names throws in capture mode', () => {
    expect(coverage(standIn(resolverContext(), 'plantedContextRead')).unkeyed).toEqual(['plantedContextRead']);
  });
});

// Design 3.1: the captured QueryBuilder (resolution/synthesis-queries.ts). Loaded in
// each test, so this file still runs where the module is absent.
const queriesModule = () => import('../src/resolution/synthesis-queries');
type QueryStub = Record<string, (...args: unknown[]) => unknown>;

describe('the captured QueryBuilder', () => {
  function stubQueries(calls: string[]): QueryStub {
    const answer = (member: string, value: unknown) => (...args: unknown[]) => {
      calls.push(`${member}(${JSON.stringify(args)})`);
      return value;
    };
    return {
      iterateNodesByKind: answer('iterateNodesByKind', [][Symbol.iterator]()),
      iterateNodesByKindIn: answer('iterateNodesByKindIn', [][Symbol.iterator]()),
      iterateNodesByLanguageWithDecorator: answer('iterateNodesByLanguageWithDecorator', [][Symbol.iterator]()),
      getOutgoingEdges: answer('getOutgoingEdges', [{ source: 'n1', target: 'n2', kind: 'calls' }]),
      getIncomingEdges: answer('getIncomingEdges', []),
      getNodeById: answer('getNodeById', null),
      getNodesByQualifiedNameExact: answer('getNodesByQualifiedNameExact', []),
      getCppIncludeEdges: answer('getCppIncludeEdges', [{ source: 'a.c', target: 'a.h' }]),
      generatedPredicateFor: answer('generatedPredicateFor', () => false),
      insertEdges: answer('insertEdges', undefined),
      searchNodes: answer('searchNodes', []),
    };
  }

  test('a read inside a partition records the key a selection touches', async () => {
    const { captureQueries } = await queriesModule();
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const queries = captureQueries(stubQueries([]) as unknown as QueryBuilder, reads);
    reads.inPartition('P', () => {
      queries.iterateNodesByKind('class');
      queries.iterateNodesByKindIn('struct', ['go']);
      queries.getOutgoingEdges('n1', ['calls', 'extends']);
      queries.getIncomingEdges('n2', ['calls']);
      queries.getNodeById('n3');
      queries.getNodesByQualifiedNameExact('pkg.Type');
    });
    expect(readSet(reads.reads('P'))).toEqual([
      JSON.stringify(['incoming', JSON.stringify(['n2', 'calls']), true]),
      JSON.stringify(['language-kind', JSON.stringify(['go', 'struct']), false]),
      JSON.stringify(['node', 'n3', true]),
      JSON.stringify(['node-kind', 'class', false]),
      JSON.stringify(['outgoing', JSON.stringify(['n1', 'calls']), false]),
      JSON.stringify(['outgoing', JSON.stringify(['n1', 'extends']), true]),
      JSON.stringify(['qualified', 'pkg.Type', true]),
    ]);
  });

  test('a read with no key of its own records keys the selection touches (decision D)', async () => {
    const { captureQueries } = await queriesModule();
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const queries = captureQueries(stubQueries([]) as unknown as QueryBuilder, reads);
    reads.inPartition('decorators', () => queries.iterateNodesByLanguageWithDecorator('kotlin', 'actual'));
    reads.inPartition('includes', () => queries.getCppIncludeEdges());
    const decorators = readSet(reads.reads('decorators'));
    expect(decorators).toHaveLength(NODE_KINDS.length);
    for (const kind of NODE_KINDS) expect(decorators).toContain(JSON.stringify(['language-kind', JSON.stringify(['kotlin', kind]), false]));
    const includes = readSet(reads.reads('includes'));
    for (const file of ['a.c', 'a.h']) expect(includes).toContain(JSON.stringify(['source', file, false]));
    for (const language of ['c', 'cpp']) {
      expect(includes).toContain(JSON.stringify(['language-kind', JSON.stringify([language, 'file']), false]));
    }
  });

  test('a write and a read with no key throw while reads are recorded, and pass through while none are', async () => {
    const { captureQueries, UncapturedQueryError } = await queriesModule();
    const calls: string[] = [];
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const queries = captureQueries(stubQueries(calls) as unknown as QueryBuilder, reads);
    expect(() => reads.inPartition('P', () => queries.insertEdges([]))).toThrow(UncapturedQueryError);
    expect(() => reads.inPartition('P', () => queries.searchNodes('x'))).toThrow(/QueryBuilder\.searchNodes has no synthesis read key/);
    expect(calls).toEqual([]);
    queries.insertEdges([]);
    queries.searchNodes('x');
    expect(calls).toEqual(['insertEdges([[]])', 'searchNodes(["x"])']);
    expect(reads.reads('P')).toEqual([]);
  });

  test('a member taken outside a partition is recorded when called inside one', async () => {
    const { captureQueries } = await queriesModule();
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const queries = captureQueries(stubQueries([]) as unknown as QueryBuilder, reads);
    const byKind = queries.iterateNodesByKind;
    reads.inPartition('P', () => byKind('route'));
    expect(readSet(reads.reads('P'))).toEqual([JSON.stringify(['node-kind', 'route', false])]);
  });

  test('a one-shot iterator argument reaches the query and the keys whole', async () => {
    const { captureQueries } = await queriesModule();
    const calls: string[] = [];
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const queries = captureQueries(stubQueries(calls) as unknown as QueryBuilder, reads);
    function* files() { yield 'a.ts'; yield 'b.ts'; }
    reads.inPartition('P', () => queries.generatedPredicateFor(files()));
    expect(calls).toEqual(['generatedPredicateFor([["a.ts","b.ts"]])']);
    expect(readSet(reads.reads('P'))).toEqual([JSON.stringify(['source', 'a.ts', false]), JSON.stringify(['source', 'b.ts', false])]);
  });

  test('control: a planted member with no capture entry throws in capture mode and passes through with none', async () => {
    const { captureQueries, UncapturedQueryError } = await queriesModule();
    const calls: string[] = [];
    const planted = { ...stubQueries(calls), plantedRead: (...args: unknown[]) => calls.push(`plantedRead(${JSON.stringify(args)})`) };
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const queries = captureQueries(planted as unknown as QueryBuilder, reads) as unknown as { plantedRead(key: string): unknown };
    expect(() => reads.inPartition('P', () => queries.plantedRead('x'))).toThrow(UncapturedQueryError);
    expect(calls).toEqual([]);
    expect(reads.reads('P')).toEqual([]);
    queries.plantedRead('x');
    expect(calls).toEqual(['plantedRead(["x"])']);
  });

  /** QueryBuilder's public members as declared: its prototype holds its private methods too. */
  function declaredPublicMembers(): Set<string> {
    const file = path.join(__dirname, '..', 'src', 'db', 'queries.ts');
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const declaration = source.statements.find(
      (statement): statement is ts.ClassDeclaration => ts.isClassDeclaration(statement) && statement.name?.text === 'QueryBuilder');
    if (!declaration) throw new Error('UNKNOWN: src/db/queries.ts declares no class QueryBuilder');
    const hidden = ts.ModifierFlags.Private | ts.ModifierFlags.Protected | ts.ModifierFlags.Static;
    const names = new Set<string>();
    for (const member of declaration.members) {
      if (ts.isConstructorDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) continue;
      if (ts.getCombinedModifierFlags(member as ts.Declaration) & hidden) continue;
      names.add(member.name.text);
    }
    return names;
  }

  test('every QueryBuilder member has a capture entry, and each member with no read key throws in capture mode', async () => {
    const { QUERY_CAPTURE, captureQueries, UncapturedQueryError } = await queriesModule();
    const { QueryBuilder } = await import('../src/db/queries');
    const onPrototype = Object.getOwnPropertyNames(QueryBuilder.prototype).filter(name => name !== 'constructor');
    const declared = declaredPublicMembers();
    if (onPrototype.length === 0 || declared.size === 0 || !declared.has('getOutgoingEdges')) {
      throw new Error(`UNKNOWN: ${onPrototype.length} prototype members, ${declared.size} declared public members`);
    }
    expect([...declared].filter(name => !onPrototype.includes(name))).toEqual([]);
    const entries = QUERY_CAPTURE as Readonly<Record<string, unknown>>;
    expect([...declared].filter(name => !(name in entries))).toEqual([]);
    expect(Object.keys(entries).filter(name => !declared.has(name))).toEqual([]);
    // Private members included: none reaches the graph unrecorded while reads are recorded.
    const reads = new SynthesisReads('capture-test', 'capturePass');
    const queries = captureQueries(Object.create(QueryBuilder.prototype) as QueryBuilder, reads) as unknown as Record<string, () => unknown>;
    const unrefused = onPrototype.filter(name => typeof entries[name] !== 'function').filter(name => {
      try {
        reads.inPartition('P', () => queries[name]!());
        return true;
      } catch (error) {
        return !(error instanceof UncapturedQueryError);
      }
    });
    expect(unrefused).toEqual([]);
  });

  test('control: a capture that is off passes every call through', async () => {
    const { captureQueries } = await queriesModule();
    const calls: string[] = [];
    const reads = new SynthesisReads('capture-test', 'capturePass', false);
    const queries = captureQueries(stubQueries(calls) as unknown as QueryBuilder, reads);
    reads.inPartition('P', () => queries.insertEdges([]));
    expect(calls).toEqual(['insertEdges([[]])']);
  });
});
