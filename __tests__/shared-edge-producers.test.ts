import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ResolutionProducers } from '../src/shared/resolution-producers';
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
