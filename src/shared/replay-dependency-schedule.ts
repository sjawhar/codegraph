import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { OVERLAY_EDGE_ORDINAL } from './attachment';
import { PREREQUISITE_REFERENCES } from './replay-facts';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { DEPENDENCY_POSTINGS } from './resolution-dependencies';

export const DEPENDENCY_SCHEDULE = 'resolution_dependency_schedule';
export const DEPENDENCY_BATCHES = 'resolution_dependency_batches';
export const DEPENDENCY_FILES = 'resolution_dependency_files';
export const DEPENDENCY_COVERAGE = 'resolution_dependency_schedule_coverage';
export const DEPENDENCY_BATCH_DELTA = 'resolution_dependency_batch_delta';

export const DEPENDENCY_OVERLAY_EXTRACTION = ['raw_files', 'raw_nodes', 'raw_unresolved_refs', EXTRACTION_RECEIPT] as const;
export const DEPENDENCY_OVERLAY_OUTCOMES = ['resolution_reference_producers', 'resolution_edge_attempts'] as const;
export const DEPENDENCY_OVERLAY_INPUTS = [...DEPENDENCY_OVERLAY_OUTCOMES, ...DEPENDENCY_OVERLAY_EXTRACTION] as const;
export const DEPENDENCY_OVERLAY_GRAPH = [
  DEPENDENCY_COVERAGE, DEPENDENCY_BATCH_DELTA, OVERLAY_EDGE_ORDINAL, 'raw_edges', 'raw_object_members', 'edges',
  'files', 'nodes', 'mask_node', 'mask_path', 'mask_edge', 'mask_ref', 'unresolved_refs',
] as const;

export function dependencySourceOrder(paths: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(paths)).digest('hex');
}

/** Certify the source order and edge closure before the first keyed update. */
export function sealInitialOverlayDependencySchedule(db: SqliteDatabase, paths: readonly string[]): void {
  db.exec(`CREATE TABLE main.${DEPENDENCY_COVERAGE} (
      version INTEGER PRIMARY KEY, source_order TEXT NOT NULL, edge_closure INTEGER NOT NULL
    );
    CREATE TABLE main.${DEPENDENCY_BATCH_DELTA} (
      batch INTEGER PRIMARY KEY, failed INTEGER NOT NULL
    );
    CREATE TABLE main.${OVERLAY_EDGE_ORDINAL} (
      edge_id INTEGER PRIMARY KEY, visible_id INTEGER NOT NULL UNIQUE CHECK (visible_id < 0)
    );
    INSERT INTO main.${DEPENDENCY_BATCH_DELTA}
      SELECT p.batch, sum((p.outcome = 'failed') - (b.outcome = 'failed'))
      FROM main.resolution_reference_producers p
      CROSS JOIN base.resolution_reference_producers b ON b.raw_id = p.raw_id
      GROUP BY p.batch HAVING sum((p.outcome = 'failed') - (b.outcome = 'failed')) <> 0;
    CREATE INDEX main.dependency_overlay_raw_edge_kind ON raw_edges(kind);
    CREATE INDEX main.dependency_overlay_raw_edge_source ON raw_edges(source);
    CREATE INDEX main.dependency_overlay_attempt_schedule ON resolution_edge_attempts(phase, batch, raw_id, attempt);
    CREATE INDEX main.dependency_overlay_attempt_visibility ON resolution_edge_attempts(kind)
      WHERE kind IN ('extends', 'implements');`);
  const extraBaseEdges = db.prepare(`SELECT 1 FROM base.raw_edge_other_final f
    WHERE NOT EXISTS (SELECT 1 FROM base.resolution_edge_admission a INDEXED BY resolution_admission_edge
      WHERE a.edge_id = f.id AND a.uses_final_edge = 1) LIMIT 1`).get();
  const same = (alias: string) => `e.source = ${alias}.source AND e.target = ${alias}.target
    AND e.kind = ${alias}.kind AND ifnull(e.line, -1) = ifnull(${alias}.line, -1)
    AND ifnull(e.col, -1) = ifnull(${alias}.col, -1)
    AND e.metadata IS ${alias}.metadata AND e.provenance IS ${alias}.provenance`;
  const extraOverlayEdges = db.prepare(`SELECT 1 FROM main.edges e
    WHERE NOT EXISTS (SELECT 1 FROM main.raw_edges r WHERE ${same('r')})
      AND NOT EXISTS (SELECT 1 FROM main.resolution_edge_attempts a WHERE ${same('a')})
      AND NOT EXISTS (SELECT 1 FROM base.edges b WHERE ${same('b')}) LIMIT 1`).get();
  db.prepare(`INSERT INTO main.${DEPENDENCY_COVERAGE} VALUES (1, ?, ?)`)
    .run(dependencySourceOrder(paths), Number(!extraBaseEdges && !extraOverlayEdges));
}

/** A change to these edges can change what a later batch reads. */
export function affectsResolutionVisibility(kind: string): boolean {
  return kind === 'extends' || kind === 'implements';
}

/** Certify the original raw slots and the outcomes recorded by the batch driver. */
export function sealBaseDependencySchedule(db: SqliteDatabase): void {
  const hasRaw = db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE name = 'raw_unresolved_refs'`).get();
  const hasRawEdges = db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE name = 'before_edges'`).get();
  if (!hasRaw || !hasRawEdges) return;
  if (db.prepare(`SELECT 1 FROM main.resolution_post_extract_refs
    UNION ALL SELECT 1 FROM main.resolution_post_extract_removed
    UNION ALL SELECT 1 FROM temp.before_edges WHERE kind IN ('extends', 'implements') LIMIT 1`).get()) return;

  const producers = db.prepare(`SELECT count(*) AS n FROM main.resolution_reference_producers`).get().n;
  const checked = db.prepare(`SELECT count(*) AS n, coalesce(sum(p.outcome = 'failed'), 0) AS failed
    FROM main.raw_unresolved_refs r CROSS JOIN main.resolution_reference_producers p ON p.raw_id = r.id
    LEFT JOIN main.unresolved_refs f ON f.id = r.id
    WHERE r.id = r.rowid AND r.status = 'pending'
      AND p.phase = CASE WHEN r.reference_kind IN (${PREREQUISITE_REFERENCES}) THEN 'prerequisite' ELSE 'dependent' END
      AND (p.outcome = 'resolved' AND f.id IS NULL OR p.outcome = 'failed' AND f.status = 'failed'
        AND f.from_node_id IS r.from_node_id AND f.reference_name IS r.reference_name
        AND f.reference_kind IS r.reference_kind AND f.line IS r.line AND f.col IS r.col
        AND f.candidates IS r.candidates AND f.file_path IS r.file_path AND f.language IS r.language)
      AND EXISTS (SELECT 1 FROM main.${DEPENDENCY_POSTINGS} d
        WHERE d.kind = 'node' AND d.key = r.from_node_id AND d.producer = r.id)`).get();
  // Raw CTAS rowids start at 1. Equality for every row above proves dense input IDs.
  if (checked.n !== producers || checked.n !== db.prepare('SELECT count(*) AS n FROM main.raw_unresolved_refs').get().n ||
      checked.failed !== db.prepare('SELECT count(*) AS n FROM main.unresolved_refs').get().n) return;

  // Intervals can only stand in for original writes when they contain exactly
  // the inserted attempts and preserve their order. Any loser, missing endpoint,
  // post-pass replacement or gap goes through ordinary exact admission.
  if (db.prepare(`SELECT 1 FROM (
    SELECT a.*, lag(a.raw_id) OVER in_batch AS previous_raw, lag(a.edge_id) OVER in_batch AS previous_edge,
      row_number() OVER in_batch AS position
    FROM main.resolution_edge_admission a
    WINDOW in_batch AS (PARTITION BY a.phase, a.batch ORDER BY a.attempt)
  ) a LEFT JOIN main.resolution_reference_producers p ON p.raw_id = a.raw_id
    LEFT JOIN main.edges e ON e.id = a.edge_id
    WHERE p.raw_id IS NULL OR p.phase <> a.phase OR p.batch <> a.batch OR p.outcome <> 'resolved'
      OR a.outcome <> 'inserted' OR a.uses_final_edge <> 1 OR e.id IS NULL
      OR e.kind IN ('extends', 'implements') OR a.attempt <> a.position - 1
      OR a.previous_raw > a.raw_id OR a.previous_edge + 1 <> a.edge_id LIMIT 1`).get()) return;

  // Verify that each source path occupies one contiguous run of raw IDs.
  if (db.prepare(`SELECT 1 FROM main.raw_unresolved_refs GROUP BY file_path
    HAVING max(id) - min(id) + 1 <> count(*) LIMIT 1`).get()) return;

  db.exec(`
    CREATE TABLE main.${DEPENDENCY_SCHEDULE} (version INTEGER PRIMARY KEY, population INTEGER NOT NULL);
    INSERT INTO main.${DEPENDENCY_SCHEDULE} VALUES (1, ${producers});
    CREATE TABLE main.${DEPENDENCY_BATCHES} (
      batch INTEGER PRIMARY KEY, phase TEXT NOT NULL, first_raw INTEGER NOT NULL, last_raw INTEGER NOT NULL,
      population INTEGER NOT NULL, failed INTEGER NOT NULL
    );
    INSERT INTO main.${DEPENDENCY_BATCHES}
      SELECT batch, phase, min(raw_id), max(raw_id), count(*), sum(outcome = 'failed')
      FROM main.resolution_reference_producers GROUP BY batch, phase;
    CREATE TABLE main.${DEPENDENCY_FILES} (first_raw INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
    INSERT INTO main.${DEPENDENCY_FILES} SELECT min(id), file_path FROM main.raw_unresolved_refs GROUP BY file_path;
    CREATE INDEX main.resolution_admission_dependency_input ON resolution_edge_admission(phase, batch, raw_id, attempt);
    INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS}
      SELECT 'node', e.target, a.raw_id, 0 FROM main.resolution_edge_admission a
      CROSS JOIN main.edges e ON e.id = a.edge_id;
  `);
  // Keep schedule integrity separate from posting integrity. Other replay
  // plans may still use their own proof or restart when these rows change.
  for (const table of [DEPENDENCY_BATCHES, DEPENDENCY_FILES, 'files', 'nodes', 'edges', 'raw_unresolved_refs',
    'unresolved_refs', 'resolution_producer_version', 'resolution_reference_producers', 'resolution_edge_admission',
    'resolution_edge_exceptions', 'resolution_post_extract_refs', 'resolution_post_extract_removed']) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER main.dependency_schedule_${table}_${operation.toLowerCase()}
        AFTER ${operation} ON ${table} BEGIN DELETE FROM ${DEPENDENCY_SCHEDULE}; END;`);
    }
  }
}
