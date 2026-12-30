import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { seekChangedReferenceDependencies, type LookupAddress } from '../src/shared/replay-dependency-selection';
import { EXTRACTION_RECEIPT } from '../src/shared/replay-extraction';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

type Declaration = readonly [id: string, name: string, line: number, signature?: string];
type FileRows = Record<string, readonly Declaration[]>;

function select({
  before, after, reads, rawAfter, inputPaths = Object.keys(after),
}: {
  before: FileRows;
  after: Record<string, readonly Declaration[] | null>;
  reads: readonly LookupAddress[];
  rawAfter?: FileRows;
  inputPaths?: string[];
}) {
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
      const addNode = db.prepare(`INSERT INTO ${schema}.nodes
        (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column,
         signature, is_exported, updated_at) VALUES (?, 'function', ?, ?, ?, 'typescript', ?, ?, 0, 1, ?, 1, 0)`);
      const addRaw = db.prepare(`INSERT INTO ${schema}.raw_nodes
        (raw_order, id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column,
         end_column, signature, is_exported, updated_at)
        VALUES (?, ?, 'function', ?, ?, ?, 'typescript', ?, ?, 0, 1, ?, 1, 0)`);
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
    capture.seal();
    db.exec(`CREATE TABLE base.resolution_dependency_posting AS SELECT * FROM main.resolution_dependency_posting;
      CREATE TABLE base.resolution_dependency_seal AS SELECT * FROM main.resolution_dependency_seal;`);
    return seekChangedReferenceDependencies(db, Object.keys(after), false, {
      inputPaths, bundles: { changes: [], inserted: [], withdrawn: new Set(), highWaterMark: reads.length },
    });
  } finally {
    db.close();
  }
}

const inFile = (file: string, name: string) => JSON.stringify([file, name]);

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
  expect(result?.producers).toEqual([10, 11]);
  expect(result?.changedNodes).toEqual(new Set(['decl']));
  expect(result?.candidateRows).toBeGreaterThan(0);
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
