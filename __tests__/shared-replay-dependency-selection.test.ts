import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ambientDeclarationFileIndex } from '../src/resolution/ambient-modules';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import { createInputReader, type InputWitness } from '../src/resolution/input-reader';
import type { ResolutionContext } from '../src/resolution/types';
import { contentClassReader } from '../src/shared/content-class-stage';
import {
  classifyInheritedInputChanges, INPUT_OPERATION_POSTING_KIND, seekChangedReferenceDependencies,
  type LookupAddress, type UnprovedInputOperation,
} from '../src/shared/replay-dependency-selection';
import { EXTRACTION_RECEIPT } from '../src/shared/replay-extraction';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { inputOperationKey } from '../src/shared/witnesses';
import { testContextReads } from './resolution-context-input';

type Declaration = readonly [id: string, name: string, line: number, signature?: string];
type FileRows = Record<string, readonly Declaration[]>;

function select({
  before, after, reads, rawAfter, inputPaths = Object.keys(after), changedInputOperations, onUnprovedInputOperation,
  unownedInputOperation, texts = {},
}: {
  before: FileRows;
  after: Record<string, readonly Declaration[] | null>;
  reads: readonly LookupAddress[];
  rawAfter?: FileRows;
  inputPaths?: string[];
  changedInputOperations?: readonly string[];
  onUnprovedInputOperation?: (reason: UnprovedInputOperation, operation: string) => void;
  unownedInputOperation?: string;
  /** The checkout's text of each file that has one; every other file is absent from it. */
  texts?: Record<string, string>;
}) {
  const checkout = mkdtempSync(path.join(tmpdir(), 'codegraph-selection-checkout-'));
  for (const [file, text] of Object.entries(texts)) {
    mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    writeFileSync(path.join(checkout, file), text);
  }
  const { db } = createDatabase(':memory:');
  try {
    db.exec(readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));
    db.exec(`ATTACH ':memory:' AS base;
      ATTACH ':memory:' AS prior_overlay;
      CREATE TABLE base.nodes AS SELECT * FROM main.nodes WHERE 0;
      CREATE INDEX base.idx_nodes_name ON nodes(name);
      CREATE INDEX base.idx_nodes_lower_name ON nodes(lower(name));
      CREATE TABLE base.files (path TEXT PRIMARY KEY);
      CREATE TABLE base.raw_nodes_scope (max_order INTEGER);
      INSERT INTO base.raw_nodes_scope VALUES (0);
      CREATE TABLE base.raw_nodes_mask (id TEXT PRIMARY KEY);
      CREATE TABLE base.raw_nodes AS SELECT rowid AS raw_order, * FROM base.nodes WHERE 0;
      CREATE TABLE base.raw_unresolved_refs AS SELECT * FROM main.unresolved_refs WHERE 0;
      CREATE INDEX base.raw_unresolved_refs_file ON raw_unresolved_refs(file_path, id);
      CREATE TABLE prior_overlay.nodes AS SELECT * FROM main.nodes WHERE 0;
      CREATE TABLE prior_overlay.files (path TEXT PRIMARY KEY);
      CREATE TABLE prior_overlay.mask_node (node_id TEXT PRIMARY KEY);
      CREATE TABLE prior_overlay.mask_path (path TEXT PRIMARY KEY);
      CREATE TABLE main.raw_nodes AS SELECT rowid AS raw_order, * FROM main.nodes WHERE 0;
      CREATE TABLE main.raw_files (path TEXT PRIMARY KEY);
      CREATE TABLE main.mask_path (path TEXT PRIMARY KEY);
      CREATE TABLE main.raw_unresolved_refs AS SELECT * FROM main.unresolved_refs WHERE 0;
      CREATE TABLE main.${EXTRACTION_RECEIPT}
        (path TEXT PRIMARY KEY, nodes_after INTEGER, nodes_through INTEGER,
         unresolved_refs_after INTEGER, unresolved_refs_through INTEGER);
      CREATE TEMP VIEW nodes AS SELECT * FROM main.nodes UNION ALL
        SELECT n.* FROM base.nodes n WHERE NOT EXISTS (SELECT 1 FROM main.mask_path p WHERE p.path = n.file_path);
      CREATE TEMP VIEW files AS SELECT path FROM main.files UNION ALL
        SELECT f.path FROM base.files f WHERE NOT EXISTS (SELECT 1 FROM main.mask_path p WHERE p.path = f.path);`);
    for (const [schema, graph, raw] of [['base', before, undefined], ['main', after, rawAfter]] as const) {
      // The fixture's CREATE TABLE AS SELECT copies have no column defaults.
      // Write the same explicit flags that QueryBuilder stores on every node.
      const fields = `id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column,
        end_column, signature, is_exported, is_async, is_static, is_abstract, updated_at`;
      const values = `?, 'function', ?, ?, ?, 'typescript', ?, ?, 0, 1, ?, 1, 0, 0, 0, 0`;
      const addNode = db.prepare(`INSERT INTO ${schema}.nodes (${fields}) VALUES (${values})`);
      const addRaw = db.prepare(`INSERT INTO ${schema}.raw_nodes (raw_order, ${fields}) VALUES (?, ${values})`);
      let order = 0;
      for (const [file, nodes] of Object.entries(graph)) {
        if (schema === 'main') db.prepare('INSERT INTO main.mask_path VALUES (?)').run(file);
        if (!nodes) continue;
        if (schema === 'base') db.prepare('INSERT INTO base.files VALUES (?)').run(file);
        else db.prepare(`INSERT INTO main.files (path, content_hash, language, size, modified_at, indexed_at)
          VALUES (?, 'content', 'typescript', 1, 0, 0)`).run(file);
        for (const [id, name, line, signature = '()'] of nodes) addNode.run(id, name, name, file, line, line, signature);
        const start = order;
        for (const [id, name, line, signature = '()'] of raw?.[file] ?? nodes) {
          addRaw.run(++order, id, name, name, file, line, line, signature);
        }
        if (schema === 'main') {
          db.prepare(`INSERT INTO main.${EXTRACTION_RECEIPT} VALUES (?, ?, ?, 0, 0)`).run(file, start, order);
        }
      }
    }
    const capture = new ResolutionDependencyCapture(db);
    for (const [i, [kind, key]] of reads.entries()) {
      db.prepare(`INSERT INTO base.raw_unresolved_refs (id, from_node_id, file_path)
        VALUES (?, 'stable-reader', 'reader.ts')`).run(i + 1);
      capture.begin(i + 1, 'stable-reader');
      capture.read(kind, key, true);
      capture.end(true);
    }
    if (unownedInputOperation !== undefined) {
      db.prepare('INSERT INTO main.resolution_dependency_posting VALUES (?, ?, 0, 0)')
        .run(INPUT_OPERATION_POSTING_KIND, unownedInputOperation);
    }
    capture.seal();
    db.exec(`CREATE TABLE base.resolution_dependency_posting AS SELECT * FROM main.resolution_dependency_posting;
      CREATE TABLE base.resolution_dependency_seal AS SELECT * FROM main.resolution_dependency_seal;`);
    return seekChangedReferenceDependencies(db, Object.keys(after), false, {
      inputPaths, changedInputOperations, onUnprovedInputOperation, contentClassesOf: contentClassReader(checkout, () => true),
      bundles: { changes: [], inserted: [], withdrawn: new Set(), highWaterMark: reads.length },
    });
  } finally {
    db.close();
    rmSync(checkout, { recursive: true, force: true });
  }
}

const inFile = (file: string, name: string) => JSON.stringify([file, name]);

test('selects declaration membership changes without treating the ambient scan as source order', () => {
  const files: Record<string, string> = {
    'types.d.mts': 'declare module "scoped-module" { export function method(): void; }',
    'augmentation.d.cts': 'export {}; declare module "scoped-module" { export function more(): void; }',
    'ordinary.ts': 'declare module "outside-the-declaration-list" { export function ignored(): void; }',
  };
  const { db } = createDatabase(':memory:');
  let membership: LookupAddress[];
  try {
    const capture = new ResolutionDependencyCapture(db);
    const context = observeResolutionContext({
      ...testContextReads({ readFile: file => files[file] ?? null }),
      getAllFiles: () => Object.keys(files),
    } as ResolutionContext, capture);
    capture.begin(1, 'first-reader');
    const first = ambientDeclarationFileIndex(context);
    capture.end(true);
    capture.begin(2, 'cached-reader');
    expect(ambientDeclarationFileIndex(context)).toBe(first);
    capture.end(true);
    capture.begin(3, 'source-order-reader');
    expect(context.getAllFiles()).toEqual(Object.keys(files));
    capture.end(true);
    capture.seal();

    expect(first.bySpecifier.get('scoped-module')?.map(({ file, script }) => ({ file, script }))).toEqual([
      { file: 'augmentation.d.cts', script: false },
      { file: 'types.d.mts', script: true },
    ]);
    expect(first.bySpecifier.has('outside-the-declaration-list')).toBe(false);
    const posting = db.prepare(`SELECT kind, key FROM main.resolution_dependency_posting
      WHERE producer = ? AND kind IN ('ambient', 'source-order', 'source') ORDER BY kind, key`);
    const contacts = (id: number): LookupAddress[] => posting.all(id).map(({ kind, key }) => [kind, key]);
    expect(contacts(1)).toEqual([
      ['ambient', 'declaration-files'], ['source', 'augmentation.d.cts'], ['source', 'types.d.mts'],
    ]);
    expect(contacts(2)).toEqual(contacts(1));
    expect(contacts(3)).toEqual([['source-order', '']]);
    membership = [...contacts(1).filter(([kind]) => kind === 'ambient' || kind === 'source-order'), ...contacts(3)];
  } finally { db.close(); }

  for (const { file, existed, exists, ambient, expected } of [
    { file: 'added.d.ts', existed: false, exists: true, ambient: true, expected: [1, 2] },
    { file: 'types.d.mts', existed: true, exists: true, ambient: true, expected: [1] },
    { file: 'augmentation.d.cts', existed: true, exists: false, ambient: true, expected: [1, 2] },
    { file: 'ordinary.ts', existed: false, exists: true, ambient: false, expected: [2] },
  ]) {
    const selection = select({
      before: existed ? { [file]: [] } : {}, after: { [file]: exists ? [] : null }, reads: membership,
    });
    expect(selection?.changedLookups.some(([kind, key]) => kind === 'ambient' && key === 'declaration-files'), file)
      .toBe(ambient);
    expect(selection?.producers, file).toEqual(expected);
  }
});

test('suppresses readers of unchanged staged answers after extraction facts change', () => {
  const file = 'pkg/third.ts';
  const nodes = { [file]: [['decl', 'Kelvin', 1]] } satisfies FileRows;
  const result = select({
    before: nodes, after: nodes,
    rawAfter: { [file]: [['decl', 'Kelvin', 1, '(argument)']] },
    reads: [
      ['name', 'Kelvin'], ['qualified', 'Kelvin'], ['folded-name', 'kelvin'], ['lower-name', 'kelvin'],
      ['file-name', inFile(file, 'Kelvin')], ['export-name', inFile(file, 'Kelvin')], ['node', 'decl'],
      ['graph-file', file], ['path-exists', file], ['source', file], ['scope', 'project'],
    ],
  });
  // Producer 11's only read is ('scope', 'project'): no change touches that
  // key, so it is no reader of this edit (plan 1.4 D4).
  expect(result?.producers).toEqual([10]);
  expect(result?.changedNodes).toEqual(new Set(['decl']));
  expect(result?.candidateRows).toBeGreaterThan(0);
});

test('selects the complete inherited operation and retains its sibling operations', () => {
  const root = fileURLToPath(new URL('../src/db/', import.meta.url));
  const before = fileURLToPath(new URL('../src/shared/', import.meta.url));
  const inherited: InputWitness[] = [];
  const previous = createInputReader(before, witness => inherited.push(witness));
  const current = createInputReader(root, witness => inherited.push(witness));
  expect(previous.kind('schema.sql')).toBe('absent');
  expect(current.kind('schema.sql')).toBe('file');
  expect(current.kind('schema.sql', { profile: 'detection' })).toBe('file');
  expect(current.readText('schema.sql', { maxBytes: 1 })).toBeNull();
  const keys = inherited.map(witness => inputOperationKey(witness.op));
  const result = classifyInheritedInputChanges(root, inherited);
  expect(result.changedOperations).toEqual([keys[0]]);
  expect(result.changedDetectionOperations).toEqual([]);
  expect(result.unchanged).toEqual(inherited.slice(2));
  const selection = select({
    before: {}, after: {}, changedInputOperations: result.changedOperations,
    reads: [
      [INPUT_OPERATION_POSTING_KIND, keys[2]!], [INPUT_OPERATION_POSTING_KIND, keys[0]!],
      [INPUT_OPERATION_POSTING_KIND, keys[3]!], ['scope', 'project'],
    ],
  });
  expect(selection?.producers).toEqual([2]);
  expect(selection?.changedLookups).toEqual([[INPUT_OPERATION_POSTING_KIND, keys[0]]]);
  expect(selection?.basePostings).toBe(1);
});

test('reports changed detection operations separately from ordinary readers', () => {
  const root = fileURLToPath(new URL('../src/db/', import.meta.url));
  const before = fileURLToPath(new URL('../src/shared/', import.meta.url));
  const inherited: InputWitness[] = [];
  expect(createInputReader(before, witness => inherited.push(witness))
    .kind('schema.sql', { profile: 'detection' })).toBe('absent');
  expect(classifyInheritedInputChanges(root, inherited)).toEqual({
    changedDetectionOperations: [inputOperationKey(inherited[0]!.op)], changedOperations: [], unchanged: [],
  });
});

test.each([
  { unowned: false, reason: 'missing-input-operation-reader' },
  { unowned: true, reason: 'unowned-input-operation-reader' },
])('refuses changed operations with $reason', ({ unowned, reason }) => {
  const operation = inputOperationKey({ op: 'kind', path: 'not-indexed.ts', profile: 'resolver' });
  const failures: [UnprovedInputOperation, string][] = [];
  expect(select({
    before: {}, after: {}, changedInputOperations: [operation, operation],
    reads: unowned ? [[INPUT_OPERATION_POSTING_KIND, operation]] : [],
    unownedInputOperation: unowned ? operation : undefined,
    onUnprovedInputOperation: (failure, key) => failures.push([failure, key]),
  })).toBeUndefined();
  expect(failures).toEqual([[reason, operation]]);
});

test('selects the reader of a third-file miss that gains a candidate', () => {
  const result = select({
    before: { 'one/second.ts': [], 'one/third.ts': [], 'two/third.ts': [['other', 'Open', 1]] },
    after: { 'one/third.ts': [['new', 'Open', 1]], 'one/new.py': [] },
    reads: [
      ['file-name', inFile('one/third.ts', 'Open')], ['file-name', inFile('two/third.ts', 'Open')],
      ['path-exists', 'one/new.py'], ['python-module-file', 'one/new.py'], ['path-exists', 'two/new.py'],
    ],
  });
  expect(result?.producers).toEqual([1, 3, 4]);
  expect(result?.changedLookups).toContainEqual(['file-name', inFile('one/third.ts', 'Open')]);
  expect(result?.candidateRows).toBeGreaterThan(0);
});

test('selects ordered readers when two declarations exchange positions', () => {
  const file = 'pkg/third.ts';
  const result = select({
    before: { [file]: [['first', 'Pick', 1], ['second', 'Pick', 2]] },
    after: { [file]: [['first', 'Pick', 2], ['second', 'Pick', 1]] },
    reads: [
      ['file-name', inFile(file, 'Pick')], ['graph-file', file], ['export-name', inFile(file, 'Pick')],
      ['folded-name', 'pick'], ['lower-name', 'pick'], ['qualified', 'Pick'], ['node', 'first'],
    ],
  });
  expect(result?.producers).toEqual([1, 2, 3, 5, 6, 7]);
});

test('selects a lower-name reader if only the native SQL order changes', () => {
  const result = select({
    before: { 'one.ts': [['first', 'Open', 1]], 'three.ts': [['second', 'Open', 1]] },
    after: { 'three.ts': [['second', 'Open', 1]] },
    reads: [['lower-name', 'open'], ['name', 'Open'], ['file-name', inFile('three.ts', 'Open')]],
  });
  expect(result?.producers).toEqual([1]);
  expect(result?.changedNodes).toEqual(new Set());
});

test('keeps case-insensitive SQL reads distinct from JavaScript folded membership', () => {
  const result = select({
    before: { 'pkg/third.ts': [['decl', 'Kelvin', 1]] },
    after: { 'pkg/third.ts': [['decl', 'Kelvin', 1]] },
    reads: [['lower-name', 'Kelvin'], ['lower-name', 'kelvin'], ['folded-name', 'kelvin']],
  });
  expect(result?.producers).toEqual([1, 2]);
});

test('keeps a raw path miss and suppresses membership readers of a populated Python namespace', () => {
  const result = select({
    before: { 'svc/pkg/first.py': [] },
    after: { 'svc/pkg/third.py': [] },
    inputPaths: ['svc/pkg/third.py', 'svc/tool-config'],
    reads: [
      ['path-exists', 'svc/tool-config'], ['python-module-file', 'svc/pkg/third.py'],
      ['python-module-dir', 'svc/pkg'], ['python-folder-suffix', 'pkg'],
      ['python-root-set', ''], ['python-root-head', 'third'],
    ],
  });
  expect(result?.producers).toEqual([1, 2, 6]);
});

test('preserves a byte-identical move as removal and addition while folded presence stays true', () => {
  const result = select({
    before: { 'old/third.ts': [['decl', 'Move', 1]] },
    after: { 'old/third.ts': null, 'new/third.ts': [['decl', 'Move', 1]] },
    reads: [
      ['path-exists', 'old/third.ts'], ['path-exists', 'new/third.ts'], ['node', 'decl'], ['folded-name', 'move'],
    ],
  });
  expect(result?.producers).toEqual([1, 2, 3]);
  expect(result?.changedNodes).toEqual(new Set(['decl']));
});

// C2Review L4 (rulings 199 and 203): the classes a changed file is in come from its text, a
// family's keys included. A header that comes to `#define USE_X` selects the reader that asked
// whether USE_X is defined, and neither the reader of another flag nor a class its path allows.
test('a changed C header that defines a flag selects the reader of that flag', () => {
  const file = 'src/flags.h';
  const result = select({
    before: { [file]: [] },
    after: { [file]: [] },
    texts: { [file]: '#define USE_X 1\n' },
    reads: [['content-class', 'c-define:USE_X'], ['content-class', 'c-define:USE_Y'], ['content-class', 'cpp-namespace-macros']],
  });
  expect(result?.changedLookups, 'the key of the flag the header defines').toContainEqual(['content-class', 'c-define:USE_X']);
  expect(result?.producers, 'the reader of USE_X').toEqual([1]);
});
