import type { EdgeInsertionOutcome, QueryBuilder } from '../db/queries';
import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import { ResolutionDependencyCapture, type DependencySealTransaction } from './resolution-dependencies';
import { sealBaseDependencySchedule, verifyBaseOrdinaryBoundary, type OrdinaryBoundaryProof } from './replay-dependency-schedule';
import { sealBaseHierarchyVisibility } from './replay-hierarchy-visibility';

export type ReferencePhase = 'prerequisite' | 'dependent';
export type DeferredReferencePhase = 'conformance' | 'this-member';
type AdmissionPhase = ReferencePhase | DeferredReferencePhase;

export const DEFERRED_PRODUCERS = 'resolution_deferred_producers';

type EdgeIdentity = Pick<Edge, 'source' | 'target' | 'kind' | 'line' | 'column'>;

export interface ResolutionEdgeCandidate {
  phase: AdmissionPhase;
  batch: number;
  attempt: number;
  rawId: number | null;
  baseEdgeId: number | null;
  outcome: EdgeInsertionOutcome;
  source: string;
  target: string;
  kind: Edge['kind'];
  metadata: string | null;
  line: number | null;
  column: number | null;
  provenance: Edge['provenance'] | null;
}

/** Seek all original attempts at one edge identity, including attempts masked by later passes. */
export function prepareResolutionEdgeCandidateLookup(
  db: SqliteDatabase,
): ((edge: EdgeIdentity) => ResolutionEdgeCandidate[]) | undefined {
  try {
    const versions = db.prepare('SELECT version FROM base.resolution_producer_version LIMIT 2').all();
    if (versions.length !== 1 || versions[0]!.version !== 2) return undefined;
    const columns = (alias: string) => `${alias}.source, ${alias}.target, ${alias}.kind,
      ${alias}.metadata, ${alias}.line, ${alias}.col AS column, ${alias}.provenance`;
    const identity = (alias: string) => `${alias}.source = @source AND ${alias}.target = @target
      AND ${alias}.kind = @kind AND IFNULL(${alias}.line, -1) = @line AND IFNULL(${alias}.col, -1) = @column`;
    const admission = 'a.phase, a.batch, a.attempt, a.raw_id AS rawId, a.edge_id AS baseEdgeId, a.outcome';
    const rank = 'x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt';
    // Each arm's index contains only attempts with that original identity.
    // An exception can retain its old edge_id after the visible row moves.
    const seek = db.prepare(`SELECT * FROM (
      SELECT ${admission}, ${columns('b')}
      FROM base.edges b INDEXED BY idx_edges_identity
      CROSS JOIN base.resolution_edge_admission a INDEXED BY resolution_admission_edge ON a.edge_id = b.id
      WHERE ${identity('b')} AND a.uses_final_edge = 1
      UNION ALL
      SELECT ${admission}, ${columns('x')}
      FROM base.resolution_edge_exceptions x INDEXED BY resolution_exception_identity
      CROSS JOIN base.resolution_edge_admission a INDEXED BY resolution_admission_rank ON ${rank}
      WHERE ${identity('x')}
    ) ORDER BY CASE phase WHEN 'prerequisite' THEN 0 WHEN 'dependent' THEN 1
      WHEN 'conformance' THEN 2 WHEN 'this-member' THEN 3 END, batch, attempt`);
    return edge => seek.all({
      source: edge.source, target: edge.target, kind: edge.kind, line: edge.line ?? -1, column: edge.column ?? -1,
    }) as ResolutionEdgeCandidate[];
  } catch {
    // Legacy bases and incompatible receipts use exact settlement.
    return undefined;
  }
}

export class ResolutionProducers {
  private readonly edge: SqliteStatement;
  private readonly ref: SqliteStatement;
  private readonly deferred: SqliteStatement;
  private ordinaryBoundary?: OrdinaryBoundaryProof;
  readonly dependencies: ResolutionDependencyCapture;

  constructor(private readonly db: SqliteDatabase) {
    this.dependencies = new ResolutionDependencyCapture(db);
    db.exec(`CREATE TEMP TABLE resolution_edge_producers (
      phase TEXT NOT NULL, batch INTEGER NOT NULL, attempt INTEGER NOT NULL, raw_id INTEGER,
      outcome TEXT NOT NULL, edge_id INTEGER, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
      metadata TEXT, line INTEGER, col INTEGER, provenance TEXT,
      PRIMARY KEY (phase, batch, attempt)
    ) WITHOUT ROWID;
    CREATE TABLE resolution_reference_producers (
      raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, batch INTEGER NOT NULL, outcome TEXT NOT NULL
    );
    CREATE TABLE ${DEFERRED_PRODUCERS} (
      raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, ordinal INTEGER NOT NULL, outcome TEXT NOT NULL,
      UNIQUE (phase, ordinal)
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
    this.deferred = db.prepare(`INSERT INTO main.${DEFERRED_PRODUCERS} VALUES (?, ?, ?, ?)`);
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

  recordEdges(phase: AdmissionPhase, batch: number, ordinals: readonly (number | undefined)[], edges: Edge[],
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

  recordDeferred(phase: DeferredReferencePhase, queue: readonly (number | undefined)[],
    resolved: ReadonlySet<number>): void {
    this.db.transaction(() => {
      for (const [ordinal, id] of queue.entries()) {
        if (id !== undefined) this.deferred.run(id, phase, ordinal, resolved.has(id) ? 'resolved' : 'failed');
      }
    })();
  }

  captureOrdinaryBoundary(): void {
    this.dependencies.flush();
    this.ordinaryBoundary = verifyBaseOrdinaryBoundary(this.db);
  }

  seal(write?: DependencySealTransaction): void | Promise<void> {
    this.db.exec(`
      CREATE TABLE resolution_producer_version (version INTEGER PRIMARY KEY);
      INSERT INTO resolution_producer_version VALUES (2);
      CREATE TABLE resolution_edge_admission AS SELECT phase, batch, attempt, raw_id, outcome, edge_id, 1 AS uses_final_edge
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
      CREATE INDEX resolution_exception_identity ON resolution_edge_exceptions(source, target, kind, IFNULL(line, -1), IFNULL(col, -1));
      UPDATE resolution_edge_admission AS a SET uses_final_edge = 0
        FROM resolution_edge_exceptions AS x WHERE x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt;
      CREATE INDEX resolution_admission_edge ON resolution_edge_admission(edge_id) WHERE uses_final_edge = 1;
      DROP TABLE temp.resolution_edge_producers;
    `);
    this.dependencies.flush();
    sealBaseDependencySchedule(this.db, this.ordinaryBoundary);
    sealBaseHierarchyVisibility(this.db);
    return this.dependencies.seal([DEFERRED_PRODUCERS], write);
  }
}
