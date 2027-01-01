import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { isInModuleBlock } from '../src/resolution/ambient-modules';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { isGoLocallyBound } from '../src/resolution/name-matcher';
import { nodesAroundLine } from '../src/resolution/nodes-around';
import { freezeResolutionFileLines, type ResolutionResult, type UnresolvedRef } from '../src/resolution/types';
import type { Node, UnresolvedReference } from '../src/types';
import { attachImmutableBase } from '../src/shared/attachment';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { seekChangedReferenceDependencies } from '../src/shared/replay-dependency-selection';
import { replayExtractionSelection } from '../src/shared/replay-extraction';
import { createReplayWork } from '../src/shared/replay-facts';
import { ReplayGroupAdmission } from '../src/shared/replay-reference-groups';
import { seedReplay } from '../src/shared/replay-sparse';
import { fingerprintReferenceProbe, ReferenceWitnesses } from '../src/shared/reference-witnesses';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

const ref: UnresolvedRef = { fromNodeId: 'caller', referenceName: 'target', referenceKind: 'calls',
  filePath: 'caller.ts', language: 'typescript', line: 1, column: 0 };
let root: string;
let base: SqliteDatabase;
let stage: SqliteDatabase;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-witness-compatibility-'));
  base = createDatabase(path.join(root, 'base.db')).db;
  stage = createDatabase(path.join(root, 'stage.db')).db;
});

afterEach(() => {
  base.close();
  stage.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function captureKnownName(): void {
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  recorder.capture(ref, undefined, context, () => undefined, () => {
    recorder.observe('knownName', ['target'], false);
    return { result: null };
  });
  recorder.flush();
}

it('does not admit a witness captured under a different effective name ceiling', () => {
  captureKnownName();
  base.close();
  attachImmutableBase(stage, path.join(root, 'base.db'));
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(ref, undefined, () => false)).toEqual({ result: null, nameTail: undefined });
  expect(new ReferenceWitnesses(stage, 'reuse', 1).reuse(ref, undefined, () => false)).toBeUndefined();
});

it('runs exact work instead of throwing when a stored observation cannot be decoded', () => {
  captureKnownName();
  base.exec("UPDATE reference_witness SET probes = 'not a JSON witness'");
  base.close();
  attachImmutableBase(stage, path.join(root, 'base.db'));
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(ref, undefined, () => false)).toBeUndefined();
});

it('digests a file-lines snapshot once and digests the next snapshot after source changes', () => {
  const source = path.join(root, ref.filePath);
  fs.writeFileSync(source, 'target();\n');
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const resolver = new ReferenceResolver(root, new QueryBuilder(base));
  resolver.referenceWitnesses = recorder;
  const useLines = (at: UnresolvedRef, expected: string) => recorder.capture(at, undefined, resolver.getResolutionContext(), () => undefined, (context) => {
    const lines = context.getFileLines?.(at.filePath);
    expect(lines?.[0]).toBe(expected);
    return { result: null };
  });
  useLines(ref, 'target();');
  useLines({ ...ref, column: 2 }, 'target();');
  expect(recorder.stats.lineInputsDigested).toBe(1);
  fs.writeFileSync(source, 'target(1);\n');
  resolver.clearCaches();
  useLines({ ...ref, column: 4 }, 'target(1);');
  expect(recorder.stats.lineInputsDigested).toBe(2);
});

function witnessNode(id: string) {
  const objectMembers = { names: 'member', lines: '2', updatedAt: 2 };
  return {
    id, kind: 'function', name: 'witnessTarget', qualifiedName: 'Scope::witnessTarget',
    filePath: ref.filePath, language: 'typescript', startLine: 1, endLine: 3,
    startColumn: 0, endColumn: 15, updatedAt: 1, docstring: undefined,
    objectMembers,
  } satisfies Node;
}

function countWitnessAnswerSerializations(run: () => void): { graph: number; primitive: number } {
  const stringify = vi.spyOn(JSON, 'stringify');
  try {
    run();
    return {
      graph: stringify.mock.results.filter(({ value }) =>
        typeof value === 'string' && value.includes('"name":"witnessTarget"')).length,
      primitive: stringify.mock.calls.filter(([value, replacer]) =>
        value === false && typeof replacer === 'function').length,
    };
  } finally {
    stringify.mockRestore();
  }
}

it('serializes interleaved equal witness answers once across probe keys in capture and reuse', () => {
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  const first = witnessNode('alpha');
  const last = witnessNode('beta');
  const nodes = [first, witnessNode('middle'), last];
  const alternative = [first, witnessNode('differentMiddle'), last];
  context.getNodeById = () => first;
  context.getNodesInFile = () => nodes;
  context.getNodesByQualifiedName = (name) => (name === 'Other::witnessTarget' ? alternative : nodes).map(node => {
    const objectMembers = { ...node.objectMembers, updatedAt: 99 };
    const copy: Node = { ...node, updatedAt: 99, objectMembers };
    delete copy.docstring;
    return copy;
  });

  const captureCount = countWitnessAnswerSerializations(() => {
    for (const at of [ref, { ...ref, column: 2 }]) {
      recorder.capture(at, undefined, context, () => undefined, (view, unfiltered) => {
        view.getNodeById?.(first.id);
        unfiltered.getNodeById?.(first.id);
        view.getNodesByQualifiedName(first.qualifiedName);
        view.getNodesByQualifiedName('Other::witnessTarget');
        view.getNodesByQualifiedName('Alias::witnessTarget');
        nodesAroundLine(view, at.filePath, at.line);
        recorder.observe('knownName', ['absent'], false);
        recorder.observe('knownName', ['alsoAbsent'], false);
        return { result: null };
      }, undefined, context);
    }
  });
  recorder.flush();
  expect(base.prepare('SELECT count(*) AS n FROM reference_witness').get()?.n).toBe(2);
  base.close();
  attachImmutableBase(stage, path.join(root, 'base.db'));

  const reuser = new ReferenceWitnesses(stage, 'reuse', 2);
  const reads: Array<[string, unknown]> = [];
  const reuseCount = countWitnessAnswerSerializations(() => {
    expect(reuser.reuse(ref, undefined, (method, [arg]) => {
      reads.push([method, arg]);
      switch (method) {
        case 'getNodeById':
        case 'base:getNodeById': return context.getNodeById?.(String(arg));
        case 'getNodesByQualifiedName': return context.getNodesByQualifiedName(String(arg));
        case 'getNodesInFile': return context.getNodesInFile(String(arg));
        case 'knownName': return false;
        default: throw new Error(`Unexpected witness method: ${method}`);
      }
    })).toEqual({ result: null, nameTail: undefined });
  });
  expect(reads).toEqual([
    ['getNodeById', 'alpha'],
    ['base:getNodeById', 'alpha'],
    ['getNodesByQualifiedName', 'Scope::witnessTarget'],
    ['getNodesByQualifiedName', 'Other::witnessTarget'],
    ['getNodesByQualifiedName', 'Alias::witnessTarget'],
    ['getNodesInFile', ref.filePath],
    ['knownName', 'absent'],
    ['knownName', 'alsoAbsent'],
  ]);
  expect(captureCount).toEqual({ graph: 3, primitive: 1 });
  expect(reuseCount).toEqual({ graph: 3, primitive: 1 });
});

it('shares named graph answers and long source text across probe keys', () => {
  const source = '// shared source\n'.repeat(80);
  const node = witnessNode('alpha');
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  context.getNodesByName = (name) => name.startsWith('absent') ? [] : [{ ...node }];
  context.readFile = () => source;
  const reads = [
    ['getNodesByName', 'absent1'], ['getNodesByName', 'absent2'],
    ['getNodesByName', 'name1'], ['getNodesByName', 'name2'],
    ['readFile', 'first.ts'], ['readFile', 'second.ts'],
  ] as const;
  const answer = (method: string, arg: string) => method === 'readFile' ? context.readFile(arg) : context.getNodesByName(arg);
  const quotedSource = JSON.stringify(source);
  const countSerializations = (run: () => void) => {
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      run();
      const answers = stringify.mock.results.flatMap(({ value }, i) =>
        typeof stringify.mock.calls[i]?.[1] === 'function' && typeof value === 'string' ? [value] : []);
      return {
        misses: answers.filter(text => text === '[]').length,
        nodes: answers.filter(text => text.includes('"name":"witnessTarget"')).length,
        source: answers.filter(text => text === quotedSource).length,
      };
    } finally {
      stringify.mockRestore();
    }
  };

  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const captured = countSerializations(() => {
    recorder.capture(ref, undefined, context, () => undefined, (view) => {
      for (const [method, arg] of reads) view[method](arg);
      return { result: null };
    });
  });
  recorder.flush();
  const stored = base.prepare('SELECT probes FROM reference_witness').all();
  expect(stored).toHaveLength(1);
  expect(JSON.parse(stored[0]!.probes)).toEqual(
    reads.map(([method, arg]) => [JSON.stringify([method, [arg]]), fingerprintReferenceProbe(answer(method, arg))]),
  );

  base.close();
  attachImmutableBase(stage, path.join(root, 'base.db'));
  const reuser = new ReferenceWitnesses(stage, 'reuse', 2);
  const visited: string[][] = [];
  const reused = countSerializations(() => {
    expect(reuser.reuse(ref, undefined, (method, [arg]) => {
      visited.push([method, String(arg)]);
      return answer(method, String(arg));
    })?.result).toBeNull();
  });
  expect(visited).toEqual(reads);
  expect([captured, reused]).toEqual([
    { misses: 1, nodes: 1, source: 1 },
    { misses: 1, nodes: 1, source: 1 },
  ]);
});

it('records the exact graph witness digest after nested mutation or reordering', () => {
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  const alpha = witnessNode('alpha');
  const nodes = [alpha, { ...alpha, id: 'beta', objectMembers: { ...alpha.objectMembers } }];
  context.getNodesByQualifiedName = () => nodes;
  const expected: Array<[string, string][]> = [];
  const capture = () => {
    recorder.capture({ ...ref, column: expected.length }, undefined, context, () => undefined, (view) => {
      view.getNodesByQualifiedName(alpha.qualifiedName);
      return { result: null };
    });
    expected.push([['["getNodesByQualifiedName",["Scope::witnessTarget"]]', fingerprintReferenceProbe(nodes)]]);
  };

  capture();
  alpha.objectMembers.updatedAt++;
  capture();
  alpha.objectMembers.names = 'newMember';
  capture();
  alpha.objectMembers = { lines: '2', names: 'newMember', updatedAt: 3 };
  capture();
  nodes.reverse();
  capture();
  recorder.flush();

  expect(expected[1]).toEqual(expected[0]);
  expect(new Set(expected.map(row => row[0]![1])).size).toBe(4);
  const stored = base.prepare("SELECT probes FROM reference_witness ORDER BY json_extract(key, '$[6]')").all();
  expect(stored.map(row => JSON.parse(String(row.probes)))).toEqual(expected);

  base.close();
  attachImmutableBase(stage, path.join(root, 'base.db'));
  const reuser = new ReferenceWitnesses(stage, 'reuse', 2);
  expect(reuser.reuse({ ...ref, column: 4 }, undefined, () => nodes)?.result).toBeNull();
  nodes.reverse();
  reuser.beginBatch();
  expect(reuser.reuse({ ...ref, column: 4 }, undefined, () => nodes)).toBeUndefined();
  expect(reuser.reuse({ ...ref, column: 3 }, undefined, () => nodes)?.result).toBeNull();
});

it('uses the original witness serializer for accessors, boxed values and mutations inside frozen lists', () => {
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  const expected: Array<[string, string][]> = [];
  const capture = (method: string, answer: unknown, text: string) => {
    const args = ['alpha'];
    recorder.capture({ ...ref, column: expected.length }, undefined, context, () => undefined, () => {
      recorder.observe(method, args, answer);
      return { result: null };
    });
    expected.push([[JSON.stringify([method, args]), createHash('sha256').update(text).digest('hex')]]);
  };

  let reads = 0;
  let timestampReads = 0;
  const getter = { get id() { return `alpha${++reads}`; } };
  const boxed = Object.assign(Object.setPrototypeOf(Object(true), Object.prototype), { id: 'alpha' });
  capture('getNodeById', { id: 'alpha' }, '{"id":"alpha"}');
  capture('getNodeById', boxed, 'true');
  capture('getNodeById', getter, '{"id":"alpha1"}');
  capture('getNodeById', getter, '{"id":"alpha2"}');
  const updatedAt = { toJSON() { return ++timestampReads; } };
  capture('getNodeById', { id: 'alpha', updatedAt }, '{"id":"alpha"}');
  const mapping = { source: { path: 'old' } };
  const mappings = Object.freeze([Object.freeze(mapping)]);
  capture('getImportMappings', mappings, '[{"source":{"path":"old"}}]');
  mapping.source.path = 'new';
  capture('getImportMappings', mappings, '[{"source":{"path":"new"}}]');
  recorder.flush();

  expect(reads).toBe(2);
  expect(timestampReads).toBe(1);
  const stored = base.prepare("SELECT probes FROM reference_witness ORDER BY json_extract(key, '$[6]')").all();
  expect(stored.map(row => JSON.parse(String(row.probes)))).toEqual(expected);
});

const rawJSON = (JSON as JSON & { rawJSON?: (text: string) => object }).rawJSON;

it.runIf(typeof rawJSON === 'function').each(['plain first', 'raw first'])(
  'rejects an unstable witness when a graph answer switches raw JSON representation (%s)',
  (order) => {
    const recorder = new ReferenceWitnesses(base, 'capture', 2);
    const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
    const plain = { ...witnessNode('alpha'), extra: { rawJSON: '123' } };
    const raw = { ...witnessNode('alpha'), extra: rawJSON!('123') };
    const [first, next] = order === 'plain first' ? [plain, raw] : [raw, plain];
    expect(JSON.stringify(plain.extra)).toBe('{"rawJSON":"123"}');
    expect(JSON.stringify(raw.extra)).toBe('123');

    let answer = first;
    context.getNodeById = () => answer;
    recorder.capture(ref, undefined, context, () => undefined, (view) => {
      expect(view.getNodeById?.(first.id)).toBe(first);
      return { result: null };
    });
    recorder.capture({ ...ref, column: 2 }, undefined, context, () => undefined, (view) => {
      expect(view.getNodeById?.(first.id)).toBe(first);
      answer = next;
      expect(view.getNodeById?.(first.id)).toBe(next);
      return { result: null };
    });
    recorder.flush();

    const stored = base.prepare("SELECT json_extract(key, '$[6]') AS col FROM reference_witness ORDER BY col").all();
    expect(stored.map(({ col }) => col)).toEqual([ref.column]);
  },
);

it('records bare import manifest reads through an independently observed context', () => {
  fs.mkdirSync(path.join(root, 'app'));
  fs.writeFileSync(path.join(root, 'app/package.json'), '{"dependencies":{"example-helpers":"^1.0.0"}}');
  const baseContext = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  const dependencies = new ResolutionDependencyCapture(base);
  const observed = observeResolutionContext(baseContext, dependencies);

  dependencies.begin(1, ref.fromNodeId);
  expect(observed.isOutOfRepoImport?.('example-helpers', 'app/reader.ts', 'typescript', observed)).toBe(true);
  dependencies.end(true);
  dependencies.begin(2, ref.fromNodeId);
  expect(observed.isOutOfRepoImport?.('example-helpers', 'app/reader.ts', 'typescript')).toBe(true);
  dependencies.end(true);
  dependencies.flush();

  // Each reader posts what app/package.json says of the name (declared-package [manifest, name,
  // class], L9 INFRA-6812 item 3), the memo hit included (ruling 190), and not the manifest text.
  expect(base.prepare(`SELECT producer FROM resolution_dependency_posting
    WHERE kind = 'declared-package' AND key = ? ORDER BY producer`).all(JSON.stringify(['app/package.json', 'example-helpers', 'dep'])))
    .toEqual([{ producer: 1 }, { producer: 2 }]);
  expect(base.prepare(`SELECT producer FROM resolution_dependency_posting
    WHERE kind = 'source' AND key = 'app/package.json'`).all()).toEqual([]);
});

it('scans ambient declarations once while preserving each occurrence’s dependencies', () => {
  const declaration = 'types.d.ts';
  fs.writeFileSync(path.join(root, declaration), `declare module 'example' {\n  export const item: number;\n}\n`);
  const recorder = new ReferenceWitnesses(base, 'capture');
  const dependencies = new ResolutionDependencyCapture(base);
  const resolver = new ReferenceResolver(root, new QueryBuilder(base));
  const context = resolver.getResolutionContext();
  let scans = 0;
  context.getDeclarationFiles = () => {
    scans++;
    return [declaration];
  };
  const observed = observeResolutionContext(context, dependencies);
  for (const producer of [1, 2]) {
    dependencies.begin(producer, ref.fromNodeId);
    recorder.capture({ ...ref, column: producer }, undefined, observed, () => undefined, (view) => {
      expect(isInModuleBlock(declaration, 2, 4, 'example', view)).toBe(true);
      return { result: null };
    });
    dependencies.end(true);
  }
  recorder.flush();
  dependencies.flush();

  expect(base.prepare(`SELECT producer, kind, key, empty FROM resolution_dependency_posting
    WHERE kind IN ('ambient', 'source-order', 'source') ORDER BY producer, kind`).all()).toEqual([
    { producer: 1, kind: 'ambient', key: 'declaration-files', empty: 0 },
    { producer: 1, kind: 'source', key: declaration, empty: 0 },
    { producer: 2, kind: 'ambient', key: 'declaration-files', empty: 0 },
    { producer: 2, kind: 'source', key: declaration, empty: 0 },
  ]);
  expect(base.prepare('SELECT count(*) AS n FROM reference_witness').get()?.n).toBe(0);
  expect(scans).toBe(1);

  fs.writeFileSync(path.join(root, declaration), 'declare global {}\n');
  resolver.clearCaches();
  const afterEdit = observeResolutionContext(context, dependencies);
  recorder.capture({ ...ref, column: 3 }, undefined, afterEdit, () => undefined, (view) => {
    expect(isInModuleBlock(declaration, 2, 4, 'example', view)).toBe(false);
    return { result: null };
  });
  expect(scans).toBe(2);
});

it.each(['exact', 'class-expression', 'manual-mocks'] as const)(
  'replays ambient declaration dependencies on a cache hit in the %s resolver',
  async mode => {
    const checkout = path.join(root, 'checkout');
    fs.mkdirSync(checkout);
    const write = (file: string, source: string) => fs.writeFileSync(path.join(checkout, file), source);
    const sources = ['caller.ts', 'types.d.ts', 'unrelated.ts'];
    write('types.d.ts', `declare module 'example' { export function ping(): number; }\n`);
    write('caller.ts', [
      "import { ping } from 'example';",
      ...(mode === 'class-expression' ? ['export const Wrapper = class Hidden { };'] : []),
      'export function first() { return ping(); }',
      'export function second() { return ping(); }',
    ].join('\n'));
    write('unrelated.ts', 'export const independent = 0;\n');
    if (mode === 'manual-mocks') {
      fs.mkdirSync(path.join(checkout, '__mocks__'));
      const mock = '__mocks__/example.ts';
      write(mock, 'export function ping() { return -1; }\n');
      sources.push(mock);
    }
    const graph = await CodeGraph.init(checkout);
    try { expect((await graph.indexAll({ captureRawFacts: true })).success).toBe(true); }
    finally { graph.close(); }

    const basePath = getDatabasePath(checkout);
    const { db } = createDatabase(basePath);
    try {
      const refs = db.prepare(`SELECT id AS rowId, from_node_id AS fromNodeId, reference_name AS referenceName,
        reference_kind AS referenceKind, line, col AS column, file_path AS filePath, language
        FROM raw_unresolved_refs WHERE reference_kind = 'calls' AND reference_name = 'ping' ORDER BY id`
      ).all() as unknown as UnresolvedReference[];
      expect(refs).toHaveLength(2);
      const resolver = new ReferenceResolver(checkout, new QueryBuilder(db));
      const capture = new ResolutionDependencyCapture(db);
      const producer = (at: UnresolvedRef) => at.rowId;
      resolver.referenceDependencies = { capture, producer, exact: () => mode === 'exact',
        outcomes: new ReplayDependencyOutcomes(db, producer, () => false) };
      if (mode !== 'exact') resolver.referenceWitnesses = new ReferenceWitnesses(db, 'capture');
      const result: ResolutionResult = await resolver['resolveBatchYielding'](refs, () => undefined);
      const declarations = db.prepare(`SELECT id FROM nodes
        WHERE file_path = 'types.d.ts' AND kind = 'function' AND name = 'ping'`).all();
      expect(declarations).toHaveLength(1);
      const [{ id }] = declarations;
      expect(result.resolved.map(at => at.targetNodeId)).toEqual([id, id]);
      capture.seal();
      expect(db.prepare('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' });
    } finally { db.close(); }

    const unrelated = 'unrelated.ts';
    write(unrelated, 'export const independent = 0;\n// An unrelated edit.\n');
    const extractionPath = path.join(root, 'extraction.db');
    const extracted = DatabaseConnection.initialize(extractionPath);
    try {
      const sql = extracted.getDb();
      attachImmutableBase(sql, basePath);
      const receipt = replayExtractionSelection(sql, new Set([unrelated]), new Map([[unrelated, 'edited']]), () => 'typescript');
      sql.prepare('INSERT INTO main.files SELECT * FROM base.files WHERE path = ?').run(unrelated);
      sql.prepare("UPDATE main.files SET content_hash = 'edited' WHERE path = ?").run(unrelated);
      sql.prepare('INSERT INTO main.nodes SELECT * FROM base.nodes WHERE file_path = ?').run(unrelated);
      receipt.onFileStored!(unrelated, 'typescript');
    } finally { extracted.close(); }

    const selectionDb = DatabaseConnection.initialize(path.join(root, 'selection.db'));
    try {
      const sql = selectionDb.getDb();
      attachImmutableBase(sql, basePath);
      sql.prepare('ATTACH DATABASE ? AS extracted').run(extractionPath);
      const work = createReplayWork(true);
      seedReplay(sql, sources, new Set([unrelated]), new Set(), work, new ReplayGroupAdmission(work));
      // The keyed route attaches its first predecessor, staged from the base, as prior_overlay.
      sql.exec("ATTACH DATABASE ':memory:' AS prior_overlay; CREATE TABLE prior_overlay.mask_path (path TEXT PRIMARY KEY)");
      const selection = seekChangedReferenceDependencies(sql, [unrelated], false,
        { bundles: { changes: [], inserted: [], withdrawn: new Set(), highWaterMark: 0 }, frameworks: [] });
      expect(selection).toMatchObject({ existingFiles: true, changedOccurrences: 0, producers: [] });
      expect(sql.prepare(`SELECT producer, kind, key, CASE WHEN kind = 'source' THEN empty END AS empty
        FROM base.resolution_dependency_posting
        WHERE (kind = 'source' AND key = 'types.d.ts') OR (kind = 'ambient' AND key = 'declaration-files')
          OR kind = 'source-order' ORDER BY producer, kind`).all())
        .toEqual(sql.prepare(`SELECT id AS producer, 'source' AS kind, 'types.d.ts' AS key, 0 AS empty
          FROM base.raw_unresolved_refs WHERE reference_kind = 'calls' AND reference_name = 'ping'
          UNION ALL SELECT id, 'ambient', 'declaration-files', NULL
          FROM base.raw_unresolved_refs WHERE reference_kind = 'calls' AND reference_name = 'ping' ORDER BY producer, kind`).all());
    } finally { selectionDb.close(); }
  },
);

it('reuses a Go scope scan but records the exact line input for every witness', () => {
  const goRef: UnresolvedRef = { ...ref, language: 'go', filePath: 'caller.go', line: 2, column: 30, referenceName: 'item' };
  const second = { ...goRef, column: 31 };
  const lines = ['package sample', 'func caller(item *Item) { _ = item }'];
  const changed = ['package sample', 'func caller(other *Item) { _ = item }'];
  freezeResolutionFileLines(changed);
  let scans = 0;
  Object.defineProperty(lines, 'join', {
    value(separator: string) {
      scans++;
      return Array.prototype.join.call(lines, separator);
    },
  });
  freezeResolutionFileLines(lines);
  const recorder = new ReferenceWitnesses(base, 'capture', 2);
  const context = new ReferenceResolver(root, new QueryBuilder(base)).getResolutionContext();
  context.getFileLines = () => lines;
  for (const at of [goRef, second]) {
    const result = recorder.capture(at, undefined, context, () => undefined, (observed) => {
      recorder.observe('knownName', [at.referenceName], true);
      return { result: null, nameTail: isGoLocallyBound(at, observed) ? 'local' : 'unbound' };
    });
    expect(result.nameTail).toBe('local');
  }
  recorder.flush();
  expect(scans, 'the second witnessed lookup must not scan the same source array').toBe(1);
  expect(base.prepare('SELECT COUNT(*) AS n FROM reference_witness WHERE probes LIKE ?').get('%getFileLines%')?.n).toBe(2);

  const mutantPath = path.join(root, 'mutant.db');
  base.prepare('VACUUM main INTO ?').run(mutantPath);
  const mutant = createDatabase(mutantPath).db;
  try {
    const removed = mutant.prepare(`UPDATE reference_witness SET probes = (
      SELECT json_group_array(json(value)) FROM json_each(probes) WHERE json_extract(value, '$[0]') NOT LIKE '%getFileLines%'
    ) WHERE json_extract(key, '$[6]') = ?`).run(second.column);
    expect(removed.changes).toBe(1);
  } finally { mutant.close(); }
  base.close();

  attachImmutableBase(stage, path.join(root, 'base.db'));
  const read = (snapshot: string[]) => (method: string) => method === 'getFileLines' ? snapshot : true;
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(second, undefined, read(lines))?.nameTail).toBe('local');
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(second, undefined, read(changed))).toBeUndefined();
  expect(isGoLocallyBound(second, { ...context, getFileLines: () => changed })).toBe(false);
  stage.exec('DETACH DATABASE base');
  attachImmutableBase(stage, mutantPath);
  expect(new ReferenceWitnesses(stage, 'reuse', 2).reuse(second, undefined, read(changed))?.nameTail).toBe('local');
});
