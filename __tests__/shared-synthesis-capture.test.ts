/**
 * INFRA-6812 R9, PR c3 (D6), design sections 3.1 and 3.4: what `SynthesisReads`
 * records for a synthesis pass, and where it must refuse instead of recording
 * nothing.
 */
import { describe, expect, test } from 'vitest';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { tierFileCollector } from '../src/resolution/tier-synthesizer';
import type { ImportMapping, ResolutionContext } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import type { Node } from '../src/types';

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
});
