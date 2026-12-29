import type { SqliteDatabase } from '../db/sqlite-adapter';
import { splitIdentifierSegments } from '../search/identifier-segments';
import { OVERLAY_EDGE_ORDINAL, OVERLAY_SPACED_EDGE_ORDINAL } from './attachment';
import { GO_BATCH } from './go-overlay-patch-proof';
import type { DependencyFeedPlan } from './replay-dependency-feed';
import { DEPENDENCY_BATCH_DELTA, DEPENDENCY_COVERAGE, readBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import { DEPENDENCY_STAGE_EDGES, type DependencyStage } from './replay-dependency-stage';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { PatchRows, requirePatch, type PatchExtractionReceipt, type SparsePublicationWork } from './replay-patch-storage';
import { DEPENDENCY_POSTINGS, dependencyReceipt, invalidateDependencySealOnWrite } from './resolution-dependencies';

type Row = Record<string, string | number | null>;
type Producer = { raw_id: number; phase: string; batch: number; outcome: string };
const key = (row: Row) => JSON.stringify([row.source, row.target, row.kind, row.line, row.col]);

/** Capture the changed rows and keys while the staging view is still open. */
export function dependencyPublication(
  stage: SqliteDatabase, paths: readonly string[], previousProducers: NonNullable<DependencyFeedPlan['previous']>,
  work: SparsePublicationWork, order: Pick<DependencyStage, 'spacedOrdinals' | 'unprojectedOrdinal'>,
): (db: SqliteDatabase) => void {
  const local = (table: string): Row[] => stage.prepare(`SELECT * FROM main.${table}`).all();
  const files = local('files');
  const nodes = local('nodes');
  const members = stage.prepare('SELECT owner, lines, names FROM main.object_members ORDER BY id').all();
  const rawFiles = local('raw_files');
  const rawNodes = local('raw_nodes');
  const rawEdges = local('raw_edges');
  const rawRefs = local('raw_unresolved_refs');
  const rawMembers = local('raw_object_members');
  const failures = local('unresolved_refs');
  const metadata = local('project_metadata');
  const producers = local('resolution_reference_producers') as Producer[];
  const attempts = local('resolution_edge_attempts');
  const postings = local(DEPENDENCY_POSTINGS);
  const receipts = local(EXTRACTION_RECEIPT) as PatchExtractionReceipt[];
  const withdrawn = stage.prepare('SELECT id FROM temp.dependency_withdrawn_edge').all().map(row => row.id as number);
  const oldNodes = stage.prepare('SELECT id FROM temp.dependency_touched_node').all().map(row => row.id as string);
  const freshEdges = local(DEPENDENCY_STAGE_EDGES);
  const owned = new Set([...rawEdges, ...attempts].map(key));
  requirePatch(freshEdges.length === owned.size && freshEdges.every(e => owned.has(key(e))), 'changed-derived-edge-output');
  const oldIds = new Set(withdrawn);
  // Masking a node also hides base edges. Make sure every such visible link
  // already belongs to a touched extraction row or to a selected producer.
  for (const field of ['source', 'target']) {
    const incident = stage.prepare(`SELECT id FROM temp.dependency_old_edges WHERE ${field} = ?`);
    for (const id of oldNodes) {
      for (const edge of incident.iterate(id)) requirePatch(oldIds.has(edge.id), 'unselected-incident-edge');
    }
  }
  const oldAttempt = stage.prepare('SELECT id FROM temp.dependency_old_attempt_edge WHERE raw_id = ? ORDER BY attempt');
  const assigned = new Map(freshEdges.map(edge => [key(edge), edge]));
  const projectedOrdinals = new Map<number, number>();
  const linkedOrdinal = stage.prepare(`SELECT old_id, visible_id FROM temp.dependency_linked_edge_ordinal WHERE edge_id = ?`);
  const laterBase = stage.prepare(`SELECT 1 FROM base.resolution_edge_admission INDEXED BY resolution_admission_dependency_input
    WHERE outcome = 'inserted' AND phase = ? AND batch = ? AND raw_id > ? LIMIT 1`);
  const laterPrior = stage.prepare(`SELECT 1 FROM prior_overlay.resolution_edge_attempts INDEXED BY dependency_overlay_attempt_schedule
    WHERE phase = ? AND batch = ? AND raw_id > ? LIMIT 1`);
  const laterBaseBatch = stage.prepare(`SELECT 1 FROM base.resolution_edge_admission INDEXED BY resolution_admission_dependency_input
    WHERE outcome = 'inserted' AND phase IN ('dependent', 'prerequisite') AND batch > ? LIMIT 1`);
  const laterPriorBatch = stage.prepare(`SELECT 1 FROM prior_overlay.resolution_edge_attempts INDEXED BY dependency_overlay_attempt_schedule
    WHERE phase IN ('dependent', 'prerequisite') AND batch > ? LIMIT 1`);
  const synthesisSpan = readBaseSynthesisEdgeSpan(stage);
  const laterDerived = (synthesisSpan && synthesisSpan.through > synthesisSpan.after) || stage.prepare(
    `SELECT 1 FROM base.resolution_edge_admission INDEXED BY resolution_admission_dependency_input
    WHERE phase IN ('conformance', 'this-member') AND outcome = 'inserted' LIMIT 1`).get();
  const failureDelta = new Map<number, number>();
  for (const producer of producers) {
    const old = oldAttempt.all(producer.raw_id);
    const fresh = attempts.filter(attempt => attempt.raw_id === producer.raw_id).sort((a, b) => Number(a.attempt) - Number(b.attempt));
    if (old.length < fresh.length) {
      requirePatch(!laterBase.get(producer.phase, producer.batch, producer.raw_id) &&
        !laterPrior.get(producer.phase, producer.batch, producer.raw_id) &&
        !laterBaseBatch.get(producer.batch) && !laterPriorBatch.get(producer.batch) && !laterDerived, 'unproved-appended-edge-order');
    }
    for (const [index, attempt] of fresh.entries()) {
      const edge = assigned.get(key(attempt));
      requirePatch(edge, 'missing-new-edge-attempt');
      const rank = linkedOrdinal.get(edge.id);
      requirePatch(rank?.old_id === old[index]?.id, 'missing-staged-edge-ordinal');
    }
    const previous = previousProducers.get(producer.raw_id);
    requirePatch(previous, 'missing-predecessor-outcome');
    const delta = Number(producer.outcome === 'failed') - Number(previous.outcome === 'failed');
    if (delta) failureDelta.set(producer.batch, (failureDelta.get(producer.batch) ?? 0) + delta);
  }
  for (const edge of freshEdges) {
    const rank = linkedOrdinal.get(edge.id);
    const ordinal = Math.abs(rank?.visible_id ?? order.unprojectedOrdinal(Number(edge.id)));
    requirePatch(Number.isSafeInteger(ordinal) && ordinal > 0, 'unproved-edge-ordinal-space');
    if (rank && rank.old_id > 0) edge.id = rank.old_id;
    if (order.spacedOrdinals || (rank && rank.visible_id < 0) || ordinal !== edge.id) {
      projectedOrdinals.set(Number(edge.id), -ordinal);
    }
  }
  const synthesis = stage.prepare(`SELECT file_path FROM main.synthesis_inputs
    WHERE EXISTS (SELECT 1 FROM temp.files WHERE path = file_path)`).all().map(row => row.file_path as string);
  const predecessorSynthesis = stage.prepare(`SELECT file_path FROM prior_overlay.synthesis_inputs
    UNION ALL SELECT file_path FROM base.synthesis_inputs b
    WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_synthesis m WHERE m.file_path = b.file_path)`).all();
  const previousSynth = new Set(predecessorSynthesis.map(row => row.file_path as string));
  const nextSynth = new Set(synthesis);
  const withdrawnSynth = [...previousSynth].filter(file => !nextSynth.has(file));
  const addedSynth = [...nextSynth].filter(file => !previousSynth.has(file));
  return db => {
    requirePatch(dependencyReceipt(db, 'main') === 'sealed', 'changed-publication-predecessor');
    const rows = new PatchRows(db, work);
    if (order.spacedOrdinals) {
      db.exec(`CREATE TABLE IF NOT EXISTS main.${OVERLAY_SPACED_EDGE_ORDINAL} (
        edge_id INTEGER PRIMARY KEY, visible_id INTEGER NOT NULL UNIQUE CHECK (visible_id < 0)
      );`);
      invalidateDependencySealOnWrite(db, OVERLAY_SPACED_EDGE_ORDINAL);
      rows.run(DEPENDENCY_COVERAGE, `UPDATE main.${DEPENDENCY_COVERAGE} SET edge_order = 3 WHERE version = 1 AND edge_order <> 3`);
    }
    for (const id of withdrawn) {
      if (id < 0) rows.run('mask_edge', 'INSERT OR IGNORE INTO main.mask_edge VALUES (?)', -id);
      else {
        rows.run(OVERLAY_EDGE_ORDINAL, `DELETE FROM main.${OVERLAY_EDGE_ORDINAL} WHERE edge_id = ?`, id);
        if (order.spacedOrdinals) {
          rows.run(OVERLAY_SPACED_EDGE_ORDINAL, `DELETE FROM main.${OVERLAY_SPACED_EDGE_ORDINAL} WHERE edge_id = ?`, id);
        }
        requirePatch(rows.run('edges', 'DELETE FROM main.edges WHERE id = ?', id) === 1, 'missing-previous-edge');
      }
    }
    const nodeOffset = db.prepare('SELECT coalesce(max(raw_order), 0) AS id FROM main.raw_nodes').get().id as number;
    const edgeOffset = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_edges').get().id as number;
    const refOffset = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_unresolved_refs').get().id as number;
    const memberOffset = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_object_members').get().id as number;
    const offset = [nodeOffset, edgeOffset, refOffset, memberOffset];
    const referenceOffsets = new Map<string, number>();
    const receiptByPath = new Map(receipts.map(receipt => [receipt.path, receipt]));
    const referenceOffset = (path: string) => referenceOffsets.get(path) ?? refOffset;
    const facts = ['nodes', 'edges', 'unresolved_refs', 'object_members'] as const;
    for (const path of paths) {
      const old = db.prepare(`SELECT * FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`).get(path) as PatchExtractionReceipt | undefined;
      if (old) {
        const next = receiptByPath.get(path);
        requirePatch(next && next.unresolved_refs_through - next.unresolved_refs_after ===
          old.unresolved_refs_through - old.unresolved_refs_after, 'changed-stored-reference-slots');
        referenceOffsets.set(path, old.unresolved_refs_after - next.unresolved_refs_after);
        for (const fact of facts) rows.run(`raw_${fact}`, `DELETE FROM main.raw_${fact} WHERE rowid > ? AND rowid <= ?`,
          old[`${fact}_after`], old[`${fact}_through`]);
      }
      rows.run('object_members', `DELETE FROM main.object_members WHERE owner IN
        (SELECT id FROM main.nodes WHERE file_path = ?)`, path);
      rows.run('nodes', 'DELETE FROM main.nodes WHERE file_path = ?', path);
      rows.run('raw_files', 'DELETE FROM main.raw_files WHERE path = ?', path);
      rows.run(EXTRACTION_RECEIPT, `DELETE FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`, path);
      rows.run('mask_path', 'INSERT OR IGNORE INTO main.mask_path VALUES (?)', path);
      rows.run('mask_node', 'INSERT OR IGNORE INTO main.mask_node SELECT id FROM base.nodes WHERE file_path = ?', path);
    }
    for (const file of files) {
      const fields = Object.keys(file);
      rows.run('files', `INSERT INTO main.files (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})
        ON CONFLICT(path) DO UPDATE SET ${fields.filter(field => field !== 'path').map(field => `${field}=excluded.${field}`).join(', ')}`,
        ...Object.values(file));
    }
    for (const node of nodes) {
      rows.insert('nodes', node);
      if (typeof node.name !== 'string' || node.kind === 'file' || node.kind === 'import') continue;
      for (const segment of splitIdentifierSegments(node.name)) {
        rows.run('name_segment_vocab', 'INSERT OR IGNORE INTO main.name_segment_vocab VALUES (?, ?)', segment, node.name);
      }
    }
    for (const row of members) rows.insert('object_members', row);
    for (const row of rawFiles) rows.insert('raw_files', row);
    for (const row of rawNodes) rows.insert('raw_nodes', { ...row, raw_order: Number(row.raw_order) + nodeOffset });
    for (const row of rawEdges) rows.insert('raw_edges', { ...row, id: Number(row.id) + edgeOffset });
    for (const row of rawRefs) rows.insert('raw_unresolved_refs', { ...row, id: Number(row.id) + referenceOffset(String(row.file_path)) });
    for (const row of rawMembers) rows.insert('raw_object_members', { ...row, id: Number(row.id) + memberOffset });
    for (const receipt of receipts) {
      const shifted = { ...receipt };
      for (const [i, fact] of facts.entries()) {
        const shift = fact === 'unresolved_refs' ? referenceOffset(receipt.path) : offset[i]!;
        shifted[`${fact}_after`] += shift;
        shifted[`${fact}_through`] += shift;
      }
      rows.insert(EXTRACTION_RECEIPT, shifted);
    }
    for (const edge of freshEdges) rows.insert('edges', edge);
    for (const [edge_id, visible_id] of projectedOrdinals) {
      rows.insert(order.spacedOrdinals ? OVERLAY_SPACED_EDGE_ORDINAL : OVERLAY_EDGE_ORDINAL, { edge_id, visible_id });
    }
    for (const producer of producers) {
      const id = producer.raw_id;
      rows.run('resolution_reference_producers', 'DELETE FROM main.resolution_reference_producers WHERE raw_id = ?', id);
      rows.run('resolution_edge_attempts', 'DELETE FROM main.resolution_edge_attempts WHERE raw_id = ?', id);
      rows.run(DEPENDENCY_POSTINGS, `DELETE FROM main.${DEPENDENCY_POSTINGS} WHERE producer = ?`, id);
      rows.run('unresolved_refs', 'DELETE FROM main.unresolved_refs WHERE id = ?', id);
      rows.run('mask_ref', 'INSERT OR IGNORE INTO main.mask_ref SELECT id FROM base.unresolved_refs WHERE id = ?', id);
      rows.insert('resolution_reference_producers', producer);
    }
    for (const row of failures) rows.insert('unresolved_refs', row);
    for (const row of postings) rows.insert(DEPENDENCY_POSTINGS, row);
    for (const attempt of attempts) {
      const next = db.prepare(`SELECT coalesce(max(attempt), -1) + 1 AS id FROM main.resolution_edge_attempts
        WHERE phase = ? AND batch = ?`).get(attempt.phase, attempt.batch).id;
      rows.insert('resolution_edge_attempts', { ...attempt, attempt: next });
    }
    for (const [batch, delta] of failureDelta) {
      rows.run(DEPENDENCY_BATCH_DELTA, `INSERT INTO main.${DEPENDENCY_BATCH_DELTA} VALUES (?, ?)
        ON CONFLICT(batch) DO UPDATE SET failed = failed + excluded.failed`, batch, delta);
      rows.run(DEPENDENCY_BATCH_DELTA, `DELETE FROM main.${DEPENDENCY_BATCH_DELTA} WHERE batch = ? AND failed = 0`, batch);
    }
    for (const file of withdrawnSynth) {
      rows.run('synthesis_inputs', 'DELETE FROM main.synthesis_inputs WHERE file_path = ?', file);
      rows.run('mask_synthesis', 'INSERT OR IGNORE INTO main.mask_synthesis VALUES (?)', file);
    }
    for (const file of addedSynth) {
      rows.run('mask_synthesis', 'DELETE FROM main.mask_synthesis WHERE file_path = ?', file);
      rows.run('synthesis_inputs', `INSERT INTO main.synthesis_inputs SELECT ? WHERE NOT EXISTS (
        SELECT 1 FROM base.synthesis_inputs WHERE file_path = ?)`, file, file);
    }
    for (const row of metadata) rows.run('project_metadata', 'INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)',
      row.key, row.value, row.updated_at);
    if (db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(GO_BATCH)) {
      rows.run(GO_BATCH, `DELETE FROM main.${GO_BATCH}`);
    }
    rows.run('resolution_dependency_seal', 'INSERT OR REPLACE INTO main.resolution_dependency_seal VALUES (1)');
  };
}
