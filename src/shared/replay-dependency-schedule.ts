import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { readReactReferenceOrder, type ReactOrderedReference } from '../resolution/frameworks/react-table-order';
import { DEPENDENCY_BATCHES, DEPENDENCY_COVERAGE, DEPENDENCY_FILES, DEPENDENCY_SCHEDULE,
  readBaseSynthesisEdgeSpan, synthesisSpanKey } from './replay-base-schedule';
import { OVERLAY_BASE_EDGE_ORDER, OVERLAY_EDGE_ORDINAL } from './replay-storage-names';
import { REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import { columns, PREREQUISITE_REFERENCES } from './replay-facts';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { FRAMEWORK_REFERENCE_ORDER_POSTING, isFrameworkReferenceCoordinate } from './replay-reference-order';
import { DEPENDENCY_POSTINGS, seekDerivedReadsByPartition } from './resolution-dependencies';
import { DEFERRED_PRODUCERS } from './resolution-producers';
import { readSynthesisEdgeSpan, SYNTHESIS_EDGE_SPAN } from './synthesis-edge-span';

export { DEPENDENCY_BATCHES, DEPENDENCY_COVERAGE, DEPENDENCY_FILES, DEPENDENCY_SCHEDULE,
  readBaseDependencySchedule, readBaseSynthesisEdgeSpan } from './replay-base-schedule';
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

/** Seal the span once, after raw and reference ownership are both known. */
export function sealBaseSynthesisEdgeSpan(db: SqliteDatabase): void {
  const span = readSynthesisEdgeSpan(db, 'main', 0);
  if (!span || !db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(DEPENDENCY_SCHEDULE)) return;
  if (db.prepare(`SELECT 1 FROM main.raw_edge_other_final f JOIN main.edges e ON e.id = f.id
    WHERE (f.id <= ? OR f.id > ?)
      AND NOT coalesce(e.kind = 'calls' AND json_type(e.metadata, '$.parameterFlow') = 'text', 0)
      AND NOT EXISTS (
        SELECT 1 FROM main.resolution_edge_admission a INDEXED BY resolution_admission_edge
        WHERE a.edge_id = f.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted') LIMIT 1`)
    .get(span.after, span.through)) return;
  db.transaction(() => {
    db.prepare(`UPDATE main.${DEPENDENCY_SCHEDULE} SET synthesis_span = ?`).run(synthesisSpanKey(span));
    db.prepare(`UPDATE main.${SYNTHESIS_EDGE_SPAN} SET closed = 1 WHERE version = 1`).run();
  })();
}

function inheritsRawNodes(db: SqliteDatabase): boolean {
  if (db.prepare(`SELECT 1 FROM base.raw_nodes UNION ALL SELECT 1 FROM base.raw_nodes_mask
    UNION ALL SELECT 1 FROM base.nodes WHERE rowid > (SELECT max_order FROM base.raw_nodes_scope) LIMIT 1`).get()) {
    return false;
  }
  const fields = columns(db, 'nodes').filter(field => field !== 'updated_at').join(', ');
  return !db.prepare(`SELECT 1 FROM (
    SELECT ${fields} FROM main.nodes EXCEPT SELECT ${fields} FROM main.raw_nodes
  ) UNION ALL SELECT 1 FROM (
    SELECT ${fields} FROM main.raw_nodes EXCEPT SELECT ${fields} FROM main.nodes
  ) LIMIT 1`).get();
}

/**
 * Certify the source order and edge closure before the first keyed update. An exact replay seed
 * that wrote synthesis receipts (replay-initial-synthesis.ts) names the temp table of base
 * synthesized edges its receipts account for; its synthesized overlay edges carry a winner row.
 */
export function sealInitialOverlayDependencySchedule(db: SqliteDatabase, paths: readonly string[], seededSynthesis?: string): void {
  db.exec(`CREATE TABLE main.${DEPENDENCY_COVERAGE} (
      version INTEGER PRIMARY KEY, source_order TEXT NOT NULL, edge_closure INTEGER NOT NULL, edge_order INTEGER NOT NULL,
      source_paths TEXT NOT NULL,
      synthesis_after INTEGER, synthesis_through INTEGER, raw_node_closure INTEGER NOT NULL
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
  const synthesis = readBaseSynthesisEdgeSpan(db);
  const unexplained = (id: string) => seededSynthesis ? `AND NOT EXISTS (SELECT 1 FROM temp.${seededSynthesis} x WHERE x.id = ${id})` : '';
  const extraBaseEdges = synthesis ? db.prepare(`SELECT 1 FROM main.mask_edge m
    WHERE m.base_id > @after AND m.base_id <= @through ${unexplained('m.base_id')}
    UNION ALL SELECT 1 FROM main.mask_node m
      CROSS JOIN base.edges e ON e.source = m.node_id
      WHERE e.id > @after AND e.id <= @through ${unexplained('e.id')}
    UNION ALL SELECT 1 FROM main.mask_node m
      CROSS JOIN base.edges e ON e.target = m.node_id
      WHERE e.id > @after AND e.id <= @through ${unexplained('e.id')}
    UNION ALL SELECT 1 FROM main.edges e CROSS JOIN base.edges b INDEXED BY idx_edges_identity
      ON b.source = e.source AND b.target = e.target AND b.kind = e.kind
        AND ifnull(b.line, -1) = ifnull(e.line, -1) AND ifnull(b.col, -1) = ifnull(e.col, -1)
      WHERE b.id > @after AND b.id <= @through ${unexplained('b.id')} LIMIT 1`).get(synthesis)
    : db.prepare(`SELECT 1 FROM base.raw_edge_other_final f
      WHERE NOT EXISTS (SELECT 1 FROM base.resolution_edge_admission a INDEXED BY resolution_admission_edge
        WHERE a.edge_id = f.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted') LIMIT 1`).get();
  const same = (alias: string) => `e.source = ${alias}.source AND e.target = ${alias}.target
    AND e.kind = ${alias}.kind AND ifnull(e.line, -1) = ifnull(${alias}.line, -1)
    AND ifnull(e.col, -1) = ifnull(${alias}.col, -1)
    AND e.metadata IS ${alias}.metadata AND e.provenance IS ${alias}.provenance`;
  const extraOverlayEdges = db.prepare(`SELECT 1 FROM main.edges e
    WHERE NOT EXISTS (SELECT 1 FROM main.raw_edges r WHERE ${same('r')})
      AND NOT EXISTS (SELECT 1 FROM main.resolution_edge_attempts a WHERE ${same('a')})
      AND NOT EXISTS (SELECT 1 FROM base.edges b WHERE ${same('b')})
      ${seededSynthesis ? `AND NOT EXISTS (SELECT 1 FROM main.${REPLAY_EDGE_ORDER_WINNERS} w
        WHERE w.edge_id = e.id AND w.phase = 'synthesis')` : ''} LIMIT 1`).get();
  const deferred = db.prepare(`SELECT 1 FROM base.${DEPENDENCY_SCHEDULE} WHERE version = 2`).get();
  const hiddenDeferred = deferred && db.prepare(`SELECT 1 FROM main.mask_ref m
      CROSS JOIN base.${DEFERRED_PRODUCERS} d ON d.raw_id = m.base_id
    UNION ALL SELECT 1 FROM main.mask_node m
      CROSS JOIN base.${DEPENDENCY_POSTINGS} p ON p.kind = 'node' AND p.key = m.node_id
      CROSS JOIN base.${DEFERRED_PRODUCERS} d ON d.raw_id = p.producer
    UNION ALL SELECT 1 FROM main.mask_edge m
      CROSS JOIN base.resolution_edge_admission a INDEXED BY resolution_admission_edge ON a.edge_id = m.base_id
      WHERE a.uses_final_edge = 1 AND a.phase IN ('conformance', 'this-member') LIMIT 1`).get();
  // R9 PROBE (scratch, never pushed): which zero-closure arm fired.
  const probeRows = (sql: string, params?: Record<string, unknown>) => {
    try { return params ? db.prepare(sql).all(params) : db.prepare(sql).all(); } catch (error) { return String(error); }
  };
  const sameBase = `b.source = e.source AND b.target = e.target AND b.kind = e.kind
    AND ifnull(b.line, -1) = ifnull(e.line, -1) AND ifnull(b.col, -1) = ifnull(e.col, -1)`;
  console.log(`R9_PROBE_ARMS ${JSON.stringify({
    closure: Number(!extraBaseEdges && !extraOverlayEdges && !hiddenDeferred),
    span: synthesis ?? null, seeded: seededSynthesis ?? null,
    baseSpanRows: probeRows(`SELECT * FROM base.synthesis_edge_span`),
    baseScheduleSpan: probeRows(`SELECT version, synthesis_span FROM base.${DEPENDENCY_SCHEDULE}`),
    maskEdge: synthesis ? probeRows(`SELECT b.id, b.source, b.target, b.kind, b.metadata, b.provenance FROM main.mask_edge m
      JOIN base.edges b ON b.id = m.base_id WHERE m.base_id > @after AND m.base_id <= @through ${unexplained('m.base_id')} LIMIT 4`, { ...synthesis }) : null,
    maskNodeSource: synthesis ? probeRows(`SELECT e.id, e.source, e.target, e.kind, e.metadata FROM main.mask_node m
      CROSS JOIN base.edges e ON e.source = m.node_id WHERE e.id > @after AND e.id <= @through ${unexplained('e.id')} LIMIT 4`, { ...synthesis }) : null,
    maskNodeTarget: synthesis ? probeRows(`SELECT e.id, e.source, e.target, e.kind, e.metadata FROM main.mask_node m
      CROSS JOIN base.edges e ON e.target = m.node_id WHERE e.id > @after AND e.id <= @through ${unexplained('e.id')} LIMIT 4`, { ...synthesis }) : null,
    repeated: synthesis ? probeRows(`SELECT b.id, b.source, b.target, b.kind, b.metadata FROM main.edges e CROSS JOIN base.edges b
      ON ${sameBase} WHERE b.id > @after AND b.id <= @through ${unexplained('b.id')} LIMIT 4`, { ...synthesis }) : null,
    noSpan: synthesis ? null : probeRows(`SELECT e.id, e.source, e.target, e.kind, e.metadata, e.provenance FROM base.raw_edge_other_final f
      JOIN base.edges e ON e.id = f.id WHERE NOT EXISTS (SELECT 1 FROM base.resolution_edge_admission a
        WHERE a.edge_id = f.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted') LIMIT 4`),
    extraOverlay: probeRows(`SELECT e.id, e.source, e.target, e.kind, e.line, e.col, e.metadata, e.provenance FROM main.edges e
      WHERE NOT EXISTS (SELECT 1 FROM main.raw_edges r WHERE ${same('r')})
        AND NOT EXISTS (SELECT 1 FROM main.resolution_edge_attempts a WHERE ${same('a')})
        AND NOT EXISTS (SELECT 1 FROM base.edges b WHERE ${same('b')})
        ${seededSynthesis ? `AND NOT EXISTS (SELECT 1 FROM main.${REPLAY_EDGE_ORDER_WINNERS} w
          WHERE w.edge_id = e.id AND w.phase = 'synthesis')` : ''} LIMIT 4`),
    hiddenDeferred: !!hiddenDeferred,
  })}`);
  const shifted = db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(OVERLAY_BASE_EDGE_ORDER);
  db.prepare(`INSERT INTO main.${DEPENDENCY_COVERAGE}
    (version, source_order, edge_closure, edge_order, source_paths, synthesis_after, synthesis_through, raw_node_closure)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?)`)
    .run(dependencySourceOrder(paths), Number(!extraBaseEdges && !extraOverlayEdges && !hiddenDeferred), shifted ? 2 : 1,
      JSON.stringify(paths), synthesis?.after ?? null, synthesis?.through ?? null, Number(inheritsRawNodes(db)));
}

/** A change to these edges can change what a later batch reads. */
export function affectsResolutionVisibility(kind: string): boolean {
  return kind === 'extends' || kind === 'implements';
}

export interface OrdinaryBoundaryProof {
  producers: number;
  deferred: number;
  verifiedEdgePayloads: boolean;
  frameworkCoordinates?: ReadonlyArray<readonly [id: number, coordinate: string]>;
}

/** Match each archived append occurrence to its exact full-evaluator position. */
function verifyBaseFrameworkReferences(db: SqliteDatabase, rawCount: number): OrdinaryBoundaryProof['frameworkCoordinates'] {
  const rows = db.prepare('SELECT * FROM main.resolution_post_extract_refs ORDER BY id').iterate();
  const owners = new Map<string, { occurrences: readonly ReactOrderedReference[]; seen: number }>();
  const byPartition = (boundary: string, pass: string, partition: string) =>
    seekDerivedReadsByPartition(db, 'main', boundary, pass, partition);
  const coordinates: Array<readonly [number, string]> = [];
  for (const row of rows) {
    const id = rawCount + coordinates.length + 1;
    if (row.id !== id || row.status !== 'pending' || row.reference_kind !== 'references') return;
    let owner = owners.get(row.from_node_id);
    if (!owner) {
      const occurrences = readReactReferenceOrder({ byPartition }, row.from_node_id);
      owners.set(row.from_node_id, owner = { occurrences, seen: 0 });
    }
    const ordered = owner.occurrences[owner.seen++];
    if (!ordered || !isFrameworkReferenceCoordinate(ordered.coordinate) ||
        (coordinates.at(-1)?.[1] ?? '') >= ordered.coordinate) return;
    const ref = ordered.reference;
    if (ref.fromNodeId !== row.from_node_id || ref.referenceName !== row.reference_name ||
        ref.referenceKind !== row.reference_kind || ref.line !== row.line || (ref.column ?? 0) !== row.col ||
        ref.filePath !== row.file_path || ref.language !== row.language || row.candidates !== null) return;
    coordinates.push([id, ordered.coordinate]);
  }
  return [...owners.values()].every(owner => owner.seen === owner.occurrences.length) ? coordinates : undefined;
}

/** Verify ordinary outcomes against the graph before parameter flow rewrites it. */
export function verifyBaseOrdinaryBoundary(db: SqliteDatabase): OrdinaryBoundaryProof | undefined {
  const hasRaw = db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE name = 'raw_unresolved_refs'`).get();
  const hasRawEdges = db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE name = 'before_edges'`).get();
  if (!hasRaw || !hasRawEdges) return;
  if (db.prepare(`SELECT 1 FROM main.resolution_post_extract_removed
    UNION ALL SELECT 1 FROM temp.before_edges WHERE kind IN ('extends', 'implements') LIMIT 1`).get()) return;
  const rawCount = db.prepare(`SELECT count(*) AS n FROM main.raw_unresolved_refs`).get().n;
  const frameworkCoordinates = verifyBaseFrameworkReferences(db, rawCount);
  if (!frameworkCoordinates) return;
  const inputs = frameworkCoordinates.length
    ? `(SELECT rowid AS physical_id, * FROM main.raw_unresolved_refs
        UNION ALL SELECT id AS physical_id, * FROM main.resolution_post_extract_refs)`
    : '(SELECT rowid AS physical_id, * FROM main.raw_unresolved_refs)';

  const producers = db.prepare(`SELECT count(*) AS n FROM main.resolution_reference_producers`).get().n;
  const checked = db.prepare(`SELECT count(*) AS n, coalesce(sum(coalesce(d.outcome, p.outcome) = 'failed'), 0) AS failed,
      coalesce(sum(p.outcome = 'deferred'), 0) AS deferred
    FROM ${inputs} r CROSS JOIN main.resolution_reference_producers p ON p.raw_id = r.id
    LEFT JOIN main.${DEFERRED_PRODUCERS} d ON d.raw_id = r.id
    LEFT JOIN main.unresolved_refs f ON f.id = r.id
    WHERE r.id = r.physical_id AND r.status = 'pending'
      AND p.phase = CASE WHEN r.reference_kind IN (${PREREQUISITE_REFERENCES}) THEN 'prerequisite' ELSE 'dependent' END
      AND (p.outcome = 'deferred' AND p.phase = 'dependent' AND d.phase IN ('conformance', 'this-member')
        OR p.outcome IN ('resolved', 'failed') AND d.raw_id IS NULL)
      AND (coalesce(d.outcome, p.outcome) = 'resolved' AND f.id IS NULL
        OR coalesce(d.outcome, p.outcome) = 'failed' AND f.status = 'failed'
        AND f.from_node_id IS r.from_node_id AND f.reference_name IS r.reference_name
        AND f.reference_kind IS r.reference_kind AND f.line IS r.line AND f.col IS r.col
        AND f.candidates IS r.candidates AND f.file_path IS r.file_path AND f.language IS r.language)
      AND EXISTS (SELECT 1 FROM main.${DEPENDENCY_POSTINGS} d
        WHERE d.kind = 'node' AND d.key = r.from_node_id AND d.producer = r.id)`).get();
  // Raw CTAS rowids start at 1. Equality for every row above proves dense input IDs.
  if (checked.n !== producers || checked.n !== rawCount + frameworkCoordinates.length ||
      checked.failed !== db.prepare('SELECT count(*) AS n FROM main.unresolved_refs').get().n ||
      checked.deferred !== db.prepare(`SELECT count(*) AS n FROM main.${DEFERRED_PRODUCERS}`).get().n) return;

  const attemptCapture = db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE name = 'resolution_edge_producers'`).get();
  if (attemptCapture && db.prepare(`SELECT 1 FROM temp.resolution_edge_producers a
    LEFT JOIN main.edges e ON e.id = a.edge_id
    WHERE a.outcome IN ('inserted', 'duplicate') AND (
      e.id IS NULL OR a.source IS NOT e.source OR a.target IS NOT e.target OR a.kind IS NOT e.kind
      OR ifnull(a.line, -1) <> ifnull(e.line, -1) OR ifnull(a.col, -1) <> ifnull(e.col, -1)
      OR a.outcome = 'inserted' AND (a.metadata IS NOT e.metadata OR a.provenance IS NOT e.provenance)
    ) LIMIT 1`).get()) return;
  return { producers, deferred: checked.deferred, verifiedEdgePayloads: !!attemptCapture, frameworkCoordinates };
}

/** Certify the original raw slots and the outcomes recorded by the batch driver. */
export function sealBaseDependencySchedule(db: SqliteDatabase, ordinary?: OrdinaryBoundaryProof): void {
  const checked = ordinary ?? verifyBaseOrdinaryBoundary(db);
  if (!checked) return;
  const { producers } = checked;
  const preFlow = Number(ordinary?.verifiedEdgePayloads === true);

  // The deferred queue is a subsequence of the dependent input order.
  if (db.prepare(`SELECT 1 FROM (
    SELECT ordinal, raw_id, lag(raw_id) OVER queue AS previous_raw,
      row_number() OVER queue AS position
    FROM main.${DEFERRED_PRODUCERS} WINDOW queue AS (PARTITION BY phase ORDER BY ordinal)
  ) WHERE ordinal <> position - 1 OR previous_raw >= raw_id LIMIT 1`).get()) return;
  if (db.prepare(`SELECT 1 FROM main.${DEFERRED_PRODUCERS} d
    WHERE d.outcome = 'resolved' AND NOT EXISTS (
      SELECT 1 FROM main.resolution_edge_admission a INDEXED BY resolution_admission_reference
      WHERE a.raw_id = d.raw_id AND a.phase = d.phase) LIMIT 1`).get()) return;

  // Losing attempts remain discoverable by their original identity. Only
  // insertions contribute edge rows to an inherited batch interval.
  if (db.prepare(`SELECT 1 FROM (
    SELECT a.*, lag(a.raw_id) OVER in_batch AS previous_raw,
      row_number() OVER in_batch AS position
    FROM main.resolution_edge_admission a
    WINDOW in_batch AS (PARTITION BY a.phase, a.batch ORDER BY a.attempt)
  ) a LEFT JOIN main.resolution_reference_producers p ON p.raw_id = a.raw_id
    LEFT JOIN main.${DEFERRED_PRODUCERS} d ON d.raw_id = a.raw_id
    LEFT JOIN main.edges e ON e.id = a.edge_id
    LEFT JOIN main.resolution_edge_exceptions x ON x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
    WHERE NOT coalesce(
      (p.phase = a.phase AND p.batch = a.batch AND p.outcome = 'resolved')
      OR (d.phase = a.phase AND a.batch = 0 AND d.outcome = 'resolved'), 0)
      OR CASE a.outcome
        WHEN 'inserted' THEN CASE WHEN a.uses_final_edge = 1
          THEN e.id IS NULL OR x.phase IS NOT NULL
          ELSE ${preFlow} = 0 OR x.phase IS NULL END
        WHEN 'duplicate' THEN CASE WHEN e.id IS NULL THEN ${preFlow} = 0 OR x.phase IS NULL
          ELSE a.uses_final_edge <> (x.phase IS NULL)
            OR x.phase IS NOT NULL AND (x.source IS NOT e.source OR x.target IS NOT e.target OR x.kind IS NOT e.kind
              OR ifnull(x.line, -1) <> ifnull(e.line, -1) OR ifnull(x.col, -1) <> ifnull(e.col, -1)) END
        WHEN 'missing-endpoint' THEN a.edge_id IS NOT NULL OR a.uses_final_edge <> 0 OR x.phase IS NULL
        ELSE 1 END
      OR (coalesce(x.kind, e.kind) IN ('extends', 'implements')
        AND (a.phase <> 'prerequisite' OR a.outcome NOT IN ('inserted', 'duplicate')))
      OR a.attempt <> a.position - 1
      OR a.previous_raw > a.raw_id LIMIT 1`).get()) return;

  // SQLite assigns IDs to ignored inserts too. A range is safe when the
  // admitted IDs rise and each skipped interval contains no live edge.
  if (db.prepare(`SELECT 1 FROM (
    SELECT edge_id, lag(edge_id) OVER (PARTITION BY phase, batch ORDER BY attempt) AS previous_edge
    FROM main.resolution_edge_admission WHERE outcome = 'inserted'
  ) r WHERE r.previous_edge >= r.edge_id OR r.previous_edge + 1 < r.edge_id AND EXISTS (
    SELECT 1 FROM main.edges e WHERE e.id > r.previous_edge AND e.id < r.edge_id
  ) LIMIT 1`).get()) return;

  // Verify that each source path occupies one contiguous run of raw IDs.
  if (db.prepare(`SELECT 1 FROM main.raw_unresolved_refs GROUP BY file_path
    HAVING max(id) - min(id) + 1 <> count(*) LIMIT 1`).get()) return;
  const visibility = db.prepare(`SELECT 1 FROM main.resolution_edge_admission a INDEXED BY resolution_admission_rank
    CROSS JOIN main.edges e ON e.id = a.edge_id
    WHERE a.phase = 'prerequisite' AND e.kind IN ('extends', 'implements') LIMIT 1`).get();

  db.exec(`
    CREATE TABLE main.${DEPENDENCY_SCHEDULE} (
      version INTEGER PRIMARY KEY, population INTEGER NOT NULL, prerequisite_visibility INTEGER NOT NULL, synthesis_span TEXT
    );
    INSERT INTO main.${DEPENDENCY_SCHEDULE} (version, population, prerequisite_visibility)
      VALUES (${checked.deferred ? 2 : 1}, ${producers}, ${Number(!!visibility)});
    CREATE TABLE main.${DEPENDENCY_BATCHES} (
      batch INTEGER PRIMARY KEY, phase TEXT NOT NULL, first_raw INTEGER NOT NULL, last_raw INTEGER NOT NULL,
      population INTEGER NOT NULL, failed INTEGER NOT NULL, deferred INTEGER NOT NULL
    );
    INSERT INTO main.${DEPENDENCY_BATCHES}
      SELECT batch, phase, min(raw_id), max(raw_id), count(*), sum(outcome = 'failed'), sum(outcome = 'deferred')
      FROM main.resolution_reference_producers GROUP BY batch, phase;
    CREATE TABLE main.${DEPENDENCY_FILES} (first_raw INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
    INSERT INTO main.${DEPENDENCY_FILES} SELECT min(id), file_path FROM main.raw_unresolved_refs GROUP BY file_path;
    CREATE INDEX main.resolution_admission_dependency_input ON resolution_edge_admission(phase, batch, raw_id, attempt)
      WHERE outcome = 'inserted';
    INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS}
      SELECT 'node', e.target, a.raw_id, 0 FROM main.resolution_edge_admission a
      CROSS JOIN main.edges e ON e.id = a.edge_id WHERE a.uses_final_edge = 1
      UNION ALL SELECT 'node', e.source, a.raw_id, 0 FROM main.resolution_edge_admission a
      CROSS JOIN main.edges e ON e.id = a.edge_id WHERE a.uses_final_edge = 1
      UNION ALL SELECT 'node', x.target, a.raw_id, n.id IS NULL FROM main.resolution_edge_exceptions x
      CROSS JOIN main.resolution_edge_admission a ON a.phase = x.phase AND a.batch = x.batch AND a.attempt = x.attempt
      LEFT JOIN main.nodes n ON n.id = x.target
      UNION ALL SELECT 'node', x.source, a.raw_id, n.id IS NULL FROM main.resolution_edge_exceptions x
      CROSS JOIN main.resolution_edge_admission a ON a.phase = x.phase AND a.batch = x.batch AND a.attempt = x.attempt
      LEFT JOIN main.nodes n ON n.id = x.source;
  `);
  if (checked.frameworkCoordinates?.length) {
    const post = db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, ?, 0)`);
    db.transaction(() => {
      for (const [id, coordinate] of checked.frameworkCoordinates!) post.run(FRAMEWORK_REFERENCE_ORDER_POSTING, coordinate, id);
    })();
  }
  // Keep schedule integrity separate from posting integrity. Other replay
  // plans may still use their own proof or restart when these rows change.
  for (const table of [DEPENDENCY_BATCHES, DEPENDENCY_FILES, 'files', 'nodes', 'edges', 'raw_unresolved_refs',
    'unresolved_refs', 'resolution_producer_version', 'resolution_reference_producers', 'resolution_edge_admission',
    'resolution_edge_exceptions', 'resolution_post_extract_refs', 'resolution_post_extract_removed', DEFERRED_PRODUCERS]) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER main.dependency_schedule_${table}_${operation.toLowerCase()}
        AFTER ${operation} ON ${table} BEGIN DELETE FROM ${DEPENDENCY_SCHEDULE}; END;`);
    }
  }
}
