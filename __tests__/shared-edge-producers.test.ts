import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { attachImmutableBase } from '../src/shared/attachment';
import { ResolutionProducers, prepareResolutionContenders } from '../src/shared/resolution-producers';
import type { Edge } from '../src/types';

it('records the first inserted occurrence, not later conflicting or final graph payloads', () => {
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
    expect(db.prepare(`SELECT a.raw_id, CASE WHEN x.attempt IS NOT NULL THEN x.metadata ELSE e.metadata END AS metadata
      FROM resolution_edge_admission a
      LEFT JOIN resolution_edge_exceptions x USING (phase, batch, attempt)
      LEFT JOIN main.edges e ON e.id = a.edge_id ORDER BY a.raw_id`).all()).toEqual(
      [...candidates, candidates[1]!].map((edge, index) => ({
        raw_id: 101 + index, metadata: JSON.stringify(edge.metadata),
      })));
    expect(db.prepare('SELECT raw_id FROM resolution_edge_admission WHERE outcome = ? ORDER BY raw_id').all('duplicate'))
      .toEqual([{ raw_id: 101 }, { raw_id: 103 }, { raw_id: 106 }]);
    const plans: string[] = [];
    const explained = new Proxy(db, {
      get(target, key) {
        if (key === 'prepare') return (sql: string) => ({
          all(...values: unknown[]) {
            plans.push(...target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map(row => row.detail));
            return target.prepare(sql).all(...values);
          },
        });
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const contender = prepareResolutionContenders(explained);
    expect(contender(candidates[1]!).map(({ raw_id, outcome, metadata }) => ({ raw_id, outcome, metadata }))).toEqual([
      { raw_id: 102, outcome: 'inserted', metadata: JSON.stringify(candidates[1]!.metadata) },
      { raw_id: 103, outcome: 'duplicate', metadata: JSON.stringify(candidates[2]!.metadata) },
      { raw_id: 106, outcome: 'duplicate', metadata: JSON.stringify(candidates[1]!.metadata) },
    ]);
    expect(contender(candidates[3]!).map(({ raw_id, outcome }) => ({ raw_id, outcome })))
      .toEqual([{ raw_id: 104, outcome: 'missing-endpoint' }]);
    expect(contender({ ...existing, line: 500 })).toEqual([]);
    expect(plans).toContainEqual(expect.stringMatching(/SEARCH x USING INDEX resolution_exception_identity/));
    expect(plans).toContainEqual(expect.stringMatching(/SEARCH b USING INDEX idx_edges_identity/));

    // Keep the donor intact: remove the dirty producer, not its old physical
    // winning row. Admitting the remaining candidates must preserve fresh rank.
    const donorPath = path.join(area, 'sealed.db');
    db.prepare('VACUUM main INTO ?').run(donorPath);
    const stage = DatabaseConnection.initialize(path.join(area, 'stage.db'));
    try {
      const staged = stage.getDb();
      attachImmutableBase(staged, donorPath);
      staged.exec('INSERT INTO main.nodes SELECT * FROM base.nodes');
      const read = prepareResolutionContenders(staged, 'base');
      const key = candidates[1]!;
      const stageQuery = new QueryBuilder(staged);
      stageQuery.insertEdges(read(key).filter(row => row.raw_id !== 102).map(row => ({
        source: key.source, target: key.target, kind: key.kind,
        line: row.line ?? undefined, column: row.col ?? undefined,
        metadata: row.metadata === null ? undefined : JSON.parse(row.metadata),
      })));
      expect(staged.prepare('SELECT metadata FROM main.edges').all())
        .toEqual([{ metadata: JSON.stringify(candidates[2]!.metadata) }]);
      expect(staged.prepare("SELECT metadata FROM base.edges WHERE line = 2").get()?.metadata)
        .toBe('{"witness":"synthesis"}');
    } finally { stage.close(); }
    expect(plans).not.toContainEqual(expect.stringMatching(/^SCAN (?:x|a|b)(?: |$)/));
  } finally {
    connection.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});
