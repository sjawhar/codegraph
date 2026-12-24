import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { Edge } from '../types';

export type ReferencePhase = 'prerequisite' | 'dependent';

export class ResolutionProducers {
  private readonly edge: SqliteStatement;
  private readonly ref: SqliteStatement;

  constructor(private readonly db: SqliteDatabase) {
    db.exec(`CREATE TEMP TABLE resolution_edge_producers (
      phase TEXT NOT NULL, batch INTEGER NOT NULL, attempt INTEGER NOT NULL, raw_id INTEGER,
      outcome TEXT NOT NULL, edge_id INTEGER, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
      metadata TEXT, line INTEGER, col INTEGER, provenance TEXT,
      PRIMARY KEY (phase, batch, attempt)
    ) WITHOUT ROWID;
    CREATE TABLE resolution_reference_producers (
      raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, batch INTEGER NOT NULL, outcome TEXT NOT NULL
    );`);
    this.edge = db.prepare(`INSERT INTO temp.resolution_edge_producers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.ref = db.prepare(`INSERT INTO main.resolution_reference_producers VALUES (?, ?, ?, ?)`);
  }

  recordEdges(phase: ReferencePhase, batch: number, ordinals: readonly (number | undefined)[], edges: Edge[],
    queries: QueryBuilder, offset = 0): void {
    if (ordinals.length !== edges.length) throw new Error('A resolution producer lost its input occurrence');
    queries.insertEdges(edges, (attempt, outcome, edgeId) => {
      const edge = edges[attempt]!;
      this.edge.run(phase, batch, offset + attempt, ordinals[attempt] ?? null, outcome, edgeId,
        edge.source, edge.target, edge.kind, edge.metadata ? JSON.stringify(edge.metadata) : null,
        edge.line ?? null, edge.column ?? null, edge.provenance ?? null);
    });
  }

  recordReferences(phase: ReferencePhase, batch: number, resolved: readonly (number | undefined)[],
    unresolved: readonly (number | undefined)[], deferred: ReadonlySet<number>): void {
    this.db.transaction(() => {
      for (const id of resolved) if (id !== undefined) this.ref.run(id, phase, batch, 'resolved');
      for (const id of unresolved) if (id !== undefined) this.ref.run(id, phase, batch, deferred.has(id) ? 'deferred' : 'failed');
    })();
  }

  seal(): void {
    this.db.exec(`
      CREATE TABLE resolution_producer_version (version INTEGER PRIMARY KEY);
      INSERT INTO resolution_producer_version VALUES (2);
      CREATE TABLE resolution_edge_admission AS SELECT phase, batch, attempt, raw_id, outcome, edge_id
        FROM temp.resolution_edge_producers;
      CREATE UNIQUE INDEX resolution_admission_rank ON resolution_edge_admission(phase, batch, attempt);
      CREATE INDEX resolution_admission_reference ON resolution_edge_admission(raw_id, phase, batch, attempt);
      CREATE INDEX resolution_admission_edge_rank ON resolution_edge_admission(edge_id, phase, batch, attempt);
      CREATE TABLE resolution_edge_exceptions AS SELECT p.phase, p.batch, p.attempt,
          p.source, p.target, p.kind, p.metadata, p.line, p.col, p.provenance
        FROM temp.resolution_edge_producers p LEFT JOIN main.edges b ON b.id = p.edge_id
        WHERE b.id IS NULL OR b.source IS NOT p.source OR b.target IS NOT p.target
          OR b.kind IS NOT p.kind OR b.metadata IS NOT p.metadata OR b.line IS NOT p.line OR b.col IS NOT p.col
          OR b.provenance IS NOT p.provenance;
      CREATE UNIQUE INDEX resolution_exception_rank ON resolution_edge_exceptions(phase, batch, attempt);
      CREATE INDEX resolution_exception_identity ON resolution_edge_exceptions(source, target, kind, ifnull(line, -1), ifnull(col, -1));
      DROP TABLE temp.resolution_edge_producers;
    `);
  }
}

interface ResolutionContender {
  phase: ReferencePhase;
  batch: number;
  attempt: number;
  raw_id: number | null;
  outcome: 'inserted' | 'duplicate' | 'missing-endpoint';
  edge_id: number | null;
  metadata: string | null;
  line: number | null;
  col: number | null;
  provenance: string | null;
}

export function prepareResolutionContenders(db: SqliteDatabase, schema: 'main' | 'base' = 'main'):
  (key: Pick<Edge, 'source' | 'target' | 'kind' | 'line' | 'column'>) => ResolutionContender[] {
  // An altered or missing final row cannot describe its original attempted
  // key. Probe exceptions independently, then read the attempts still backed
  // by a physical winner. Both paths are scoped to this one collision key.
  const columns = 'a.phase, a.batch, a.attempt, a.raw_id, a.outcome, a.edge_id';
  const match = (alias: string) => `${alias}.source = ?1 AND ${alias}.target = ?2 AND ${alias}.kind = ?3
      AND ifnull(${alias}.line, -1) = ?4 AND ifnull(${alias}.col, -1) = ?5`;
  const statement = db.prepare(`SELECT * FROM (
    SELECT ${columns}, x.metadata, x.line, x.col, x.provenance
    FROM ${schema}.resolution_edge_exceptions x CROSS JOIN ${schema}.resolution_edge_admission a
      ON a.phase = x.phase AND a.batch = x.batch AND a.attempt = x.attempt
    WHERE ${match('x')}
    UNION ALL
    SELECT ${columns}, b.metadata, b.line, b.col, b.provenance
    FROM ${schema}.edges b CROSS JOIN ${schema}.resolution_edge_admission a ON a.edge_id = b.id
    WHERE ${match('b')} AND NOT EXISTS (
      SELECT 1 FROM ${schema}.resolution_edge_exceptions x
      WHERE x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
    )
  ) ORDER BY CASE phase WHEN 'prerequisite' THEN 0 ELSE 1 END, batch, attempt`);
  return (key) => statement.all(key.source, key.target, key.kind, key.line ?? -1, key.column ?? -1) as ResolutionContender[];
}
