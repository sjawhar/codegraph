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
    );
    CREATE TEMP TABLE resolution_post_extract_touched (id INTEGER PRIMARY KEY);
    CREATE TEMP TRIGGER resolution_post_extract_insert AFTER INSERT ON main.unresolved_refs BEGIN
      INSERT OR IGNORE INTO resolution_post_extract_touched VALUES (NEW.id);
    END;
    CREATE TEMP TRIGGER resolution_post_extract_delete AFTER DELETE ON main.unresolved_refs BEGIN
      INSERT OR IGNORE INTO resolution_post_extract_touched VALUES (OLD.id);
    END;
    CREATE TEMP TRIGGER resolution_post_extract_update AFTER UPDATE ON main.unresolved_refs BEGIN
      INSERT OR IGNORE INTO resolution_post_extract_touched VALUES (OLD.id), (NEW.id);
    END;`);
    this.edge = db.prepare(`INSERT INTO temp.resolution_edge_producers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.ref = db.prepare(`INSERT INTO main.resolution_reference_producers VALUES (?, ?, ?, ?)`);
  }

  capturePostExtractReferences(): void {
    // Hooks can append or remove pending inputs before their ordered resolution.
    // Save just the touched IDs and their new rows before the batch loop deletes
    // successful inputs or parks failures.
    this.db.transaction(() => {
      this.db.exec(`
        DROP TRIGGER temp.resolution_post_extract_insert;
        DROP TRIGGER temp.resolution_post_extract_delete;
        DROP TRIGGER temp.resolution_post_extract_update;
        CREATE TABLE resolution_post_extract_refs AS
          SELECT r.* FROM temp.resolution_post_extract_touched t
          CROSS JOIN main.unresolved_refs r ON r.id = t.id ORDER BY t.id;
        CREATE UNIQUE INDEX resolution_post_extract_ref_id ON resolution_post_extract_refs(id);
        CREATE TABLE resolution_post_extract_removed (id INTEGER PRIMARY KEY);
        INSERT INTO resolution_post_extract_removed
          SELECT t.id FROM temp.resolution_post_extract_touched t
          WHERE NOT EXISTS (SELECT 1 FROM main.unresolved_refs r WHERE r.id = t.id);
        DROP TABLE temp.resolution_post_extract_touched;
      `);
    })();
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
      CREATE TABLE resolution_edge_exceptions AS SELECT p.phase, p.batch, p.attempt,
          p.source, p.target, p.kind, p.metadata, p.line, p.col, p.provenance
        FROM temp.resolution_edge_producers p LEFT JOIN main.edges b ON b.id = p.edge_id
        WHERE b.id IS NULL OR b.source IS NOT p.source OR b.target IS NOT p.target
          OR b.kind IS NOT p.kind OR b.metadata IS NOT p.metadata OR b.line IS NOT p.line OR b.col IS NOT p.col
          OR b.provenance IS NOT p.provenance;
      CREATE UNIQUE INDEX resolution_exception_rank ON resolution_edge_exceptions(phase, batch, attempt);
      DROP TABLE temp.resolution_edge_producers;
    `);
  }
}
