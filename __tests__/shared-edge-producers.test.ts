import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { attachImmutableBase } from '../src/shared/attachment';
import { dependencyReceipt } from '../src/shared/resolution-dependencies';
import { prepareResolutionEdgeCandidateLookup, ResolutionProducers } from '../src/shared/resolution-producers';
import type { Edge } from '../src/types';

it('seals enough payload to recover each edge attempt after its winner changes', () => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-edge-producers-'));
  const connection = DatabaseConnection.initialize(path.join(area, 'base.db'));
  try {
    const db = connection.getDb();
    db.exec(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('caller', 'function', 'caller', 'caller', 'caller.ts', 'typescript', 1, 4, 0, 1, 0),
      ('target', 'function', 'target', 'target', 'target.ts', 'typescript', 1, 4, 0, 1, 0)`);
    const query = new QueryBuilder(db);
    const existing: Edge = { source: 'caller', target: 'target', kind: 'calls', line: 1, metadata: { witness: 'raw' } };
    query.insertEdges([existing]);
    const producers = new ResolutionProducers(db);
    const candidates: Edge[] = [
      { ...existing, metadata: { witness: 'blocked by raw' } },
      { ...existing, line: 2, metadata: { witness: 'first' } },
      { ...existing, line: 2, metadata: { witness: 'second' } },
      { ...existing, line: 3, target: 'missing' },
      { ...existing, line: 4, metadata: { witness: 'other' } },
    ];
    const ordinals = [101, 102, 103, 104, 105];
    producers.recordEdges('dependent', 7, ordinals, candidates, query);
    producers.recordEdges('dependent', 8, [106], [candidates[1]!], query);
    const edgeIds = new Map(db.prepare('SELECT line, id FROM edges').all().map(row => [row.line, row.id]));
    expect([...edgeIds.keys()].sort()).toEqual([1, 2, 4]);
    db.exec(`UPDATE edges SET metadata = '{"witness":"synthesis"}' WHERE line = 2`);
    expect(db.prepare(`SELECT raw_id, edge_id, phase, batch, outcome, attempt, json_extract(metadata, '$.witness') AS witness
      FROM resolution_edge_producers ORDER BY raw_id`).all()).toEqual([
      { raw_id: 101, edge_id: edgeIds.get(1), phase: 'dependent', batch: 7, outcome: 'duplicate', attempt: 0, witness: 'blocked by raw' },
      { raw_id: 102, edge_id: edgeIds.get(2), phase: 'dependent', batch: 7, outcome: 'inserted', attempt: 1, witness: 'first' },
      { raw_id: 103, edge_id: edgeIds.get(2), phase: 'dependent', batch: 7, outcome: 'duplicate', attempt: 2, witness: 'second' },
      { raw_id: 104, edge_id: null, phase: 'dependent', batch: 7, outcome: 'missing-endpoint', attempt: 3, witness: 'raw' },
      { raw_id: 105, edge_id: edgeIds.get(4), phase: 'dependent', batch: 7, outcome: 'inserted', attempt: 4, witness: 'other' },
      { raw_id: 106, edge_id: edgeIds.get(2), phase: 'dependent', batch: 8, outcome: 'duplicate', attempt: 0, witness: 'first' },
    ]);

    producers.seal();
    // Reconstruct from the same immutable data available to a checkout. The
    // duplicate in batch 8 needs its own prior payload after synthesis changes
    // the shared winner. The attempt at line 3 has no winning row at all.
    expect(db.prepare(`SELECT a.raw_id, COALESCE(x.target, b.target) AS target,
      COALESCE(x.line, b.line) AS line,
      json_extract(CASE WHEN x.phase IS NULL THEN b.metadata ELSE x.metadata END, '$.witness') AS witness
      FROM resolution_edge_admission a
      LEFT JOIN resolution_edge_exceptions x ON x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
      LEFT JOIN edges b ON b.id = a.edge_id ORDER BY a.raw_id`).all()).toEqual([
      { raw_id: 101, target: 'target', line: 1, witness: 'blocked by raw' },
      { raw_id: 102, target: 'target', line: 2, witness: 'first' },
      { raw_id: 103, target: 'target', line: 2, witness: 'second' },
      { raw_id: 104, target: 'missing', line: 3, witness: 'raw' },
      { raw_id: 105, target: 'target', line: 4, witness: 'other' },
      { raw_id: 106, target: 'target', line: 2, witness: 'first' },
    ]);
  } finally {
    connection.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});

it('rolls back a failed worker seal and retains postings for a successful seal', async () => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-producer-seal-'));
  const connection = DatabaseConnection.initialize(path.join(area, 'base.db'));
  try {
    const db = connection.getDb();
    const producers = new ResolutionProducers(db);
    producers.dependencies.begin(1, 'caller');
    producers.dependencies.read('source', 'factory.ts', true);
    producers.dependencies.end(true);
    db.exec(`CREATE TRIGGER dependency_resolution_deferred_producers_delete
      AFTER DELETE ON resolution_deferred_producers BEGIN SELECT 1; END;`);
    const write = (statements: readonly string[]) => connection.writeTransactionOffThread(statements);
    await expect(producers.seal(write)).rejects.toMatchObject({
      code: 'ERR_SQLITE_ERROR',
      message: expect.stringContaining('trigger dependency_resolution_deferred_producers_delete already exists'),
    });
    expect(dependencyReceipt(db, 'main')).toBe('damaged');
    const names = db.prepare(`SELECT name FROM sqlite_schema
      WHERE name = 'resolution_dependency_by_producer' OR name GLOB 'dependency_resolution_dependency_posting_*'`);
    expect(names.all()).toEqual([]);
    const postings = db.prepare('SELECT * FROM resolution_dependency_posting ORDER BY kind, key, producer');
    expect(postings.all()).toEqual([
      { kind: 'hierarchy-visibility', key: '1', producer: 0, empty: 0 },
      { kind: 'node', key: 'caller', producer: 1, empty: 0 },
      { kind: 'source', key: 'factory.ts', producer: 1, empty: 1 },
    ]);

    db.exec('DROP TRIGGER dependency_resolution_deferred_producers_delete');
    await producers.dependencies.seal(['resolution_deferred_producers'], write);
    expect(names.all()).toHaveLength(4);
    expect(dependencyReceipt(db, 'main')).toBe('sealed');
    expect(postings.all()).toHaveLength(3);
    db.exec("DELETE FROM resolution_dependency_posting WHERE kind = 'source'");
    expect(dependencyReceipt(db, 'main')).toBe('damaged');
  } finally {
    connection.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});


it.each([0, 128])('seeks original edge competitors with %i unrelated attempts', (unrelated) => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-edge-seek-'));
  const basePath = path.join(area, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  const replay = DatabaseConnection.initialize(path.join(area, 'replay.db'));
  try {
    const db = base.getDb();
    db.exec(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('caller', 'function', 'caller', 'caller', 'caller.ts', 'typescript', 1, 4, 0, 1, 0),
      ('target', 'function', 'target', 'target', 'target.ts', 'typescript', 1, 4, 0, 1, 0)`);
    const query = new QueryBuilder(db);
    const producers = new ResolutionProducers(db);
    const edge = { source: 'caller', target: 'target', kind: 'calls', column: 9 } as const;
    // Give the phases separate batch ranks to test phase precedence directly.
    producers.recordEdges('prerequisite', 8, [3], [{ ...edge, metadata: { witness: 'first' }, provenance: 'scip' }], query);
    producers.recordEdges('dependent', 1, [1, 2, 4], [
      { ...edge, line: -1, metadata: { witness: 'second' }, provenance: 'heuristic' },
      { ...edge, line: 5, metadata: { witness: 'unchanged' }, provenance: 'tree-sitter' },
      { ...edge, target: 'missing', metadata: { witness: 'missing endpoint' }, provenance: 'heuristic' },
    ], query);
    const noise = Array.from({ length: unrelated }, (_, i) => ({ ...edge, line: i + 20 }));
    producers.recordEdges('dependent', 2, noise.map((_, i) => i + 10), noise, query);
    const duplicates = Array.from({ length: unrelated }, () => edge);
    producers.recordEdges('dependent', 3, duplicates.map((_, i) => i + unrelated + 10), duplicates, query);
    // A later pass can change the visible identity under the same edge ID.
    db.exec('UPDATE edges SET line = 4 WHERE line IS NULL');
    producers.seal();
    expect(db.prepare('SELECT count(*) AS total FROM resolution_edge_admission').get()?.total).toBe(2 * unrelated + 4);
    base.close();

    const reader = replay.getDb();
    attachImmutableBase(reader, basePath);
    const prepare = vi.spyOn(reader, 'prepare');
    const candidates = prepareResolutionEdgeCandidateLookup(reader);
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(candidates).toBeDefined();
    const picked = candidates!;
    const original = picked(edge);
    const edgeId = (line: number) => reader.prepare('SELECT id FROM base.edges WHERE line = ?').get(line)?.id;
    expect(original).toHaveLength(unrelated + 2);
    expect(original.slice(0, 2)).toEqual([
      { ...edge, phase: 'prerequisite', batch: 8, attempt: 0, rawId: 3, baseEdgeId: edgeId(4),
        line: null, metadata: '{"witness":"first"}', provenance: 'scip', outcome: 'inserted' },
      { ...edge, phase: 'dependent', batch: 1, attempt: 0, rawId: 1, baseEdgeId: edgeId(4),
        line: -1, metadata: '{"witness":"second"}', provenance: 'heuristic', outcome: 'duplicate' },
    ]);
    expect(picked({ ...edge, line: 4 })).toEqual([]);
    const indexSql = reader.prepare(`SELECT sql FROM base.sqlite_schema
      WHERE name = 'resolution_admission_edge'`).get()?.sql;
    const predicate = /\bWHERE\s+(.+)$/is.exec(indexSql)?.[1];
    expect(predicate).toBeDefined();
    const admissionsInBucket = reader.prepare(`SELECT count(*) AS total
      FROM base.resolution_edge_admission INDEXED BY resolution_admission_edge
      WHERE edge_id = (SELECT id FROM base.edges WHERE line = ?) AND (${predicate})`);
    expect(admissionsInBucket.get(4)?.total).toBe(0);
    expect(admissionsInBucket.get(5)?.total).toBe(1);
    expect(picked({ ...edge, line: 5 })).toEqual([
      { ...edge, phase: 'dependent', batch: 1, attempt: 1, rawId: 2, baseEdgeId: edgeId(5),
        line: 5, metadata: '{"witness":"unchanged"}', provenance: 'tree-sitter', outcome: 'inserted' },
    ]);
    expect(picked({ ...edge, target: 'missing' })).toEqual([
      { ...edge, target: 'missing', phase: 'dependent', batch: 1, attempt: 2, rawId: 4, baseEdgeId: null,
        line: null, metadata: '{"witness":"missing endpoint"}', provenance: 'heuristic', outcome: 'missing-endpoint' },
    ]);
    const plan = statements.filter(sql => /FROM base\.edges/.test(sql))
      .flatMap(sql => reader.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all({ ...edge, line: -1 }).map(row => row.detail));
    expect(plan).toContainEqual(expect.stringMatching(/SEARCH .* USING INDEX idx_edges_identity/));
    expect(plan).toContainEqual(expect.stringMatching(/SEARCH .* USING INDEX resolution_admission_edge/));
    expect(plan).toContainEqual(expect.stringMatching(/SEARCH .* USING INDEX resolution_exception_identity/));
    expect(plan).not.toContainEqual(expect.stringMatching(/SCAN (b|a|x)\b/));

    reader.exec('DETACH DATABASE base');
    const legacy = DatabaseConnection.open(basePath);
    try {
      legacy.getDb().exec('DROP INDEX resolution_exception_identity');
    } finally {
      legacy.close();
    }
    attachImmutableBase(reader, basePath);
    expect(prepareResolutionEdgeCandidateLookup(reader)).toBeUndefined();
  } finally {
    replay.close();
    base.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});

it.each([false, true])('certifies a noncontiguous admission run only when the gap has no edge (%s)', (fillGap) => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-admission-gap-'));
  const connection = DatabaseConnection.initialize(path.join(area, 'base.db'));
  try {
    const db = connection.getDb();
    db.exec(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('caller', 'function', 'caller', 'caller', 'caller.ts', 'typescript', 1, 5, 0, 1, 0),
      ('target', 'function', 'target', 'target', 'caller.ts', 'typescript', 1, 5, 0, 1, 0);
      INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) VALUES
      ('caller', 'first', 'calls', 1, 0, 'caller.ts', 'typescript'),
      ('caller', 'alias', 'calls', 2, 0, 'caller.ts', 'typescript'),
      ('caller', 'missing', 'calls', 3, 0, 'caller.ts', 'typescript'),
      ('caller', 'last', 'calls', 4, 0, 'caller.ts', 'typescript');
      CREATE TABLE raw_unresolved_refs AS SELECT * FROM unresolved_refs ORDER BY id;
      CREATE TEMP TABLE before_edges AS SELECT * FROM edges;`);
    const queries = new QueryBuilder(db);
    const producers = new ResolutionProducers(db);
    producers.capturePostExtractReferences();
    const refs = db.prepare('SELECT id FROM raw_unresolved_refs ORDER BY id').all().map(row => row.id as number);
    for (const id of refs) {
      producers.dependencies.begin(id, 'caller');
      producers.dependencies.end(true);
    }
    const first: Edge = { source: 'caller', target: 'target', kind: 'calls', line: 1 };
    producers.recordEdges('dependent', 0, [refs[0]!], [first], queries);
    if (fillGap) queries.insertEdges([{ ...first, line: 5 }]);
    producers.recordEdges('dependent', 0, refs.slice(1), [
      { ...first, metadata: { candidate: 'alias' } }, { ...first, line: 3, target: 'absent' }, { ...first, line: 4 },
    ], queries, 1);
    producers.recordReferences('dependent', 0, refs, [], new Set());
    db.exec('DELETE FROM unresolved_refs');
    producers.seal();
    const attempts = db.prepare('SELECT outcome, edge_id FROM resolution_edge_admission ORDER BY attempt').all();
    expect(attempts).toEqual([
      { outcome: 'inserted', edge_id: 1 },
      { outcome: 'duplicate', edge_id: 1 },
      { outcome: 'missing-endpoint', edge_id: null },
      { outcome: 'inserted', edge_id: fillGap ? 4 : 3 },
    ]);
    const schedule = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'resolution_dependency_schedule'").get();
    if (fillGap) {
      expect(schedule).toBeUndefined();
    } else {
      expect(schedule).toBeDefined();
      expect(db.prepare(`SELECT producer, empty FROM resolution_dependency_posting
        WHERE kind = 'node' AND key = 'absent'`).all()).toEqual([{ producer: refs[2], empty: 1 }]);
    }
  } finally {
    connection.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});
