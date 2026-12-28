import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { attachImmutableBase } from '../src/shared/attachment';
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
    const edge = { source: 'caller', target: 'target', kind: 'calls' } as const;
    producers.recordEdges('prerequisite', 0, [3], [{ ...edge, metadata: { witness: 'first' } }], query);
    producers.recordEdges('dependent', 1, [1, 2, 4], [
      { ...edge, line: -1, metadata: { witness: 'second' } },
      { ...edge, line: 5, metadata: { witness: 'unchanged' } },
      { ...edge, target: 'missing', metadata: { witness: 'missing endpoint' } },
    ], query);
    const noise = Array.from({ length: unrelated }, (_, i) => ({ ...edge, line: i + 20 }));
    producers.recordEdges('dependent', 2, noise.map((_, i) => i + 10), noise, query);
    // A later pass can change the visible identity under the same edge ID.
    db.exec('UPDATE edges SET line = 4 WHERE line IS NULL');
    producers.seal();
    expect(db.prepare('SELECT count(*) AS total FROM resolution_edge_admission').get()?.total).toBe(unrelated + 4);
    base.close();

    const reader = replay.getDb();
    attachImmutableBase(reader, basePath);
    const prepare = vi.spyOn(reader, 'prepare');
    const candidates = prepareResolutionEdgeCandidateLookup(reader);
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(candidates).toBeDefined();
    const picked = (key: Edge) => candidates!(key).map(({ rawId, line, metadata, outcome }) =>
      ({ rawId, line, metadata: metadata === null ? null : JSON.parse(metadata).witness, outcome }));
    expect(picked(edge)).toEqual([
      { rawId: 3, line: null, metadata: 'first', outcome: 'inserted' },
      { rawId: 1, line: -1, metadata: 'second', outcome: 'duplicate' },
    ]);
    expect(picked({ ...edge, line: 4 })).toEqual([]);
    expect(picked({ ...edge, line: 5 })).toEqual([
      { rawId: 2, line: 5, metadata: 'unchanged', outcome: 'inserted' },
    ]);
    expect(picked({ ...edge, target: 'missing' })).toEqual([
      { rawId: 4, line: null, metadata: 'missing endpoint', outcome: 'missing-endpoint' },
    ]);
    const plan = statements.filter(sql => /FROM base\.edges/.test(sql))
      .flatMap(sql => reader.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all({ source: edge.source, target: edge.target, kind: edge.kind, line: -1, column: -1 }).map(row => row.detail));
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
