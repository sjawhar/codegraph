import type { SqliteDatabase } from '../db/sqlite-adapter';
import { splitIdentifierSegments } from '../search/identifier-segments';
import { OVERLAY_EDGE_ORDINAL } from './attachment';
import { ANSWER_FACT_FIELDS, answerFactsEqual, type LookupAddress } from './dependency-selection';
import { GO_BATCH } from './go-overlay-patch-proof';
import { BUNDLE_REFERENCE_ORDER_TABLES, publishBundleOrder, type BundleReferenceOrderPatch } from './replay-bundle-coordinates';
import { DEPENDENCY_COVERAGE, dependencySourceOrder } from './replay-dependency-schedule';
import { DEPENDENCY_POST_EXTRACT_NODES, DEPENDENCY_STAGE_EDGES } from './replay-dependency-stage';
import { publishDerivedPartitions, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { ReplayEdgeOwner } from './replay-edge-arbitration';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { REPLAY_FLOW_ORDER_KEY } from './replay-flow-output-order';
import { initializeReplayDerivedReferenceOrder, initializeReplayEdgeOrder,
  REPLAY_DERIVED_REFERENCE_ORDER, REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_RECEIPT,
  REPLAY_EDGE_ORDER_WINNERS, sealReplayEdgeOrder } from './replay-logical-order';
import { PATCH_EDGE_FIELDS, PatchRows, requirePatch, type PatchExtractionReceipt, type SparsePublicationWork } from './replay-patch-storage';
import { FRAMEWORK_REFERENCE_EDGE_CLOSURE, FRAMEWORK_REFERENCES, initializeFrameworkReferences,
  writeReferenceHighWaterMark, type ReferenceBundlePatch } from './replay-reference-bundles';
import { OVERLAY_POST_EXTRACT_NODES } from './replay-storage-names';
import { publishSynthesisProposalReplacements } from './replay-synthesis-proposals';
import { DEFERRED_PRODUCERS } from './resolution-producers';
import { DEPENDENCY_POSTINGS, dependencyReceipt, HIERARCHY_VISIBILITY_KIND, INPUT_OPERATION_POSTING_KIND } from './resolution-dependencies';
import type { SynthesisProposalReplacement } from './synthesis-proposals';

type Row = Record<string, string | number | null>;
type Producer = { raw_id: number; phase: string; batch: number; outcome: string };

/** Capture the changed rows and keys while the staging view is still open. */
export function dependencyPublication(
  stage: SqliteDatabase, paths: readonly string[], work: SparsePublicationWork,
  replacements: {
    bundles: ReferenceBundlePatch;
    orderPatch: BundleReferenceOrderPatch;
    derivedPartitions: readonly DerivedPartitionUpdate[];
    synthesisProposals?: readonly SynthesisProposalReplacement[];
    synthesisInputUpdates?: ReadonlyMap<string, boolean>;
    settledEdges: ReadonlySet<number>;
    retiredContributionKeys?: ReadonlySet<string>;
    sourcePaths?: readonly string[];
    referenceHighWaterMark?: number;
    derivedFlowEdges?: ReadonlySet<number>;
    logicalEdges?: { owners: ReadonlyMap<number, ReplayEdgeOwner>; complete: boolean };
    /** The selection's touched keys (section 6), read by the carry rule. */
    touchedKeys?: readonly LookupAddress[];
  },
): (db: SqliteDatabase) => void {
  const local = (table: string): Row[] => stage.prepare(`SELECT * FROM main.${table}`).all();
  const files = local('files');
  const nodes = local('nodes');
  const rawFiles = local('raw_files');
  const rawNodes = local('raw_nodes');
  const rawEdges = local('raw_edges');
  const rawMembers = local('raw_object_members');
  const members = local('object_members');
  const rawRefs = local('raw_unresolved_refs');
  const framework = replacements.bundles.framework;
  const frameworkRefs = framework ? local(FRAMEWORK_REFERENCES) : [];
  const failures = local('unresolved_refs');
  const metadata = local('project_metadata');
  const producers = local('resolution_reference_producers') as Producer[];
  const attempts = stage.prepare('SELECT * FROM main.resolution_edge_attempts ORDER BY phase, batch, attempt').all() as Row[];
  const deferred = local(DEFERRED_PRODUCERS);
  const postings = local(DEPENDENCY_POSTINGS);
  const receipts = local(EXTRACTION_RECEIPT) as PatchExtractionReceipt[];
  const withdrawn = stage.prepare('SELECT id FROM temp.dependency_withdrawn_edge').all().map(row => row.id as number);
  const withdrawnRefs = stage.prepare('SELECT id FROM temp.dependency_withdrawn_ref').all();
  const derivedOrder = stage.prepare(`SELECT 1 FROM main.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(REPLAY_DERIVED_REFERENCE_ORDER) ? local(REPLAY_DERIVED_REFERENCE_ORDER) : [];
  const oldNodes = stage.prepare('SELECT id FROM temp.dependency_touched_node').all().map(row => row.id as string);
  const renamedNodes = new Set<string>(stage.prepare(`SELECT id FROM temp.${DEPENDENCY_POST_EXTRACT_NODES}`).all().map(row => row.id));
  const freshEdges = local(DEPENDENCY_STAGE_EDGES);
  const settled = replacements.settledEdges;
  requirePatch(freshEdges.length === settled.size && freshEdges.every(edge => settled.has(Number(edge.id))),
    'unsettled-staged-edge-output');
  const owners = replacements.logicalEdges?.owners;
  if (owners) {
    requirePatch(freshEdges.every(edge => owners.has(Number(edge.id)) || replacements.derivedFlowEdges?.has(Number(edge.id))),
      'unproved-staged-edge-order');
  }
  // Masking a node also hides base edges: each one is withdrawn by a selected
  // producer or a touched extraction row, or carried (D3).
  const carried = carryIncidentEdges(stage, oldNodes, new Set(withdrawn), replacements.touchedKeys ?? []);
  const withdrawnSynth: string[] = [];
  const addedSynth: string[] = [];
  if (replacements.synthesisProposals) {
    const live = stage.prepare('SELECT 1 FROM temp.files WHERE path = ?');
    const prior = stage.prepare(`SELECT 1 FROM prior_overlay.synthesis_inputs WHERE file_path = @file
      UNION ALL SELECT 1 FROM base.synthesis_inputs WHERE file_path = @file
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_synthesis WHERE file_path = @file) LIMIT 1`);
    const updates = new Map(replacements.synthesisInputUpdates);
    for (const file of paths) if (!live.get(file)) updates.set(file, false);
    for (const [file, present] of updates) {
      const existed = !!prior.get({ file });
      if (present && !existed) {
        requirePatch(live.get(file), 'unindexed-synthesis-input');
        addedSynth.push(file);
      }
      if (!present && existed) withdrawnSynth.push(file);
    }
  } else {
    const synthesis = stage.prepare(`SELECT file_path FROM main.synthesis_inputs
      WHERE EXISTS (SELECT 1 FROM temp.files WHERE path = file_path)`).all();
    const predecessorSynthesis = stage.prepare(`SELECT file_path FROM prior_overlay.synthesis_inputs
      UNION ALL SELECT file_path FROM base.synthesis_inputs b
      WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_synthesis m WHERE m.file_path = b.file_path)`).all();
    const previous = new Set(predecessorSynthesis.map(row => row.file_path as string));
    const next = new Set(synthesis.map(row => row.file_path as string));
    for (const file of previous) if (!next.has(file)) withdrawnSynth.push(file);
    for (const file of next) if (!previous.has(file)) addedSynth.push(file);
  }
  return db => {
    requirePatch(dependencyReceipt(db, 'main') === 'sealed', 'changed-publication-predecessor');
    db.exec('DELETE FROM main.resolution_dependency_seal');
    db.exec(`CREATE TABLE IF NOT EXISTS main.${DEFERRED_PRODUCERS} (
      raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, outcome TEXT NOT NULL
    )`);
    initializeReplayDerivedReferenceOrder(db);
    if (replacements.logicalEdges) initializeReplayEdgeOrder(db);
    const hasNodeOverrides = renamedNodes.size > 0 || db.prepare(`SELECT 1 FROM main.sqlite_schema
      WHERE type = 'table' AND name = ?`).get(OVERLAY_POST_EXTRACT_NODES);
    if (hasNodeOverrides) db.exec(`CREATE TABLE IF NOT EXISTS main.${OVERLAY_POST_EXTRACT_NODES}
      (node_id TEXT PRIMARY KEY) WITHOUT ROWID`);
    const rows = new PatchRows(db, work);
    for (const id of withdrawn) {
      if (replacements.logicalEdges) rows.run(REPLAY_EDGE_ORDER_WINNERS,
        `DELETE FROM main.${REPLAY_EDGE_ORDER_WINNERS} WHERE edge_id = ?`, id);
      if (id < 0) rows.run('mask_edge', 'INSERT OR IGNORE INTO main.mask_edge VALUES (?)', -id);
      else {
        rows.run(OVERLAY_EDGE_ORDINAL, `DELETE FROM main.${OVERLAY_EDGE_ORDINAL} WHERE edge_id = ?`, id);
        requirePatch(rows.run('edges', 'DELETE FROM main.edges WHERE id = ?', id) === 1, 'missing-previous-edge');
      }
    }
    const nodeOffset = db.prepare('SELECT coalesce(max(raw_order), 0) AS id FROM main.raw_nodes').get().id as number;
    const edgeOffset = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_edges').get().id as number;
    const memberOffset = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_object_members').get().id as number;
    // Raw reference IDs are the bundle IDs the stage allocated; they are not shifted.
    const offset = [nodeOffset, edgeOffset, 0, memberOffset];
    const facts = ['nodes', 'edges', 'unresolved_refs', 'object_members'] as const;
    for (const path of paths) {
      const old = db.prepare(`SELECT * FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`).get(path) as PatchExtractionReceipt | undefined;
      if (old) {
        for (const fact of facts) rows.run(`raw_${fact}`, `DELETE FROM main.raw_${fact} WHERE rowid > ? AND rowid <= ?`,
          old[`${fact}_after`], old[`${fact}_through`]);
      }
      rows.run('object_members', 'DELETE FROM main.object_members WHERE owner IN (SELECT id FROM main.nodes WHERE file_path = ?)', path);
      rows.run('files', 'DELETE FROM main.files WHERE path = ?', path);
      rows.run('nodes', 'DELETE FROM main.nodes WHERE file_path = ?', path);
      rows.run('raw_files', 'DELETE FROM main.raw_files WHERE path = ?', path);
      rows.run(EXTRACTION_RECEIPT, `DELETE FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`, path);
      if (hasNodeOverrides) rows.run(OVERLAY_POST_EXTRACT_NODES,
        `DELETE FROM main.${OVERLAY_POST_EXTRACT_NODES} WHERE node_id IN (SELECT id FROM base.nodes WHERE file_path = ?)`, path);
      rows.run('mask_path', 'INSERT OR IGNORE INTO main.mask_path VALUES (?)', path);
      rows.run('mask_node', 'INSERT OR IGNORE INTO main.mask_node SELECT id FROM base.nodes WHERE file_path = ?', path);
    }
    for (const file of files) {
      const fields = Object.keys(file);
      rows.run('files', `INSERT INTO main.files (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})
        ON CONFLICT(path) DO UPDATE SET ${fields.filter(field => field !== 'path').map(field => `${field}=excluded.${field}`).join(', ')}`,
        ...Object.values(file));
    }
    for (const id of renamedNodes) {
      rows.run('nodes', 'DELETE FROM main.nodes WHERE id = ?', id);
      rows.run(OVERLAY_POST_EXTRACT_NODES, `INSERT OR IGNORE INTO main.${OVERLAY_POST_EXTRACT_NODES}
        SELECT id FROM base.nodes b WHERE b.id = ?
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = b.id)`, id);
    }
    for (const node of nodes) {
      rows.insert('nodes', node);
      if (typeof node.name !== 'string' || node.kind === 'file' || node.kind === 'import') continue;
      for (const segment of splitIdentifierSegments(node.name)) {
        rows.run('name_segment_vocab', 'INSERT OR IGNORE INTO main.name_segment_vocab VALUES (?, ?)', segment, node.name);
      }
    }
    // A fresh extraction writes the vocabulary of every name it extracts, also
    // of a name a post-extract hook then renames, and keeps it after the rename.
    for (const row of rawNodes) {
      if (typeof row.name !== 'string' || row.kind === 'file' || row.kind === 'import') continue;
      for (const segment of splitIdentifierSegments(row.name)) {
        rows.run('name_segment_vocab', 'INSERT OR IGNORE INTO main.name_segment_vocab VALUES (?, ?)', segment, row.name);
      }
    }
    for (const row of rawFiles) rows.insert('raw_files', row);
    for (const row of rawNodes) rows.insert('raw_nodes', { ...row, raw_order: Number(row.raw_order) + nodeOffset });
    for (const row of rawEdges) rows.insert('raw_edges', { ...row, id: Number(row.id) + edgeOffset });
    for (const row of rawRefs) rows.insert('raw_unresolved_refs', { ...row, id: Number(row.id) });
    if (framework) {
      initializeFrameworkReferences(db);
      for (const { id } of framework.withdrawn) {
        if (id <= replacements.orderPatch.after.baseRaw) continue;
        // The reconcile read this row from the predecessor this candidate copies (invariant, review M3).
        if (rows.run(FRAMEWORK_REFERENCES, `DELETE FROM main.${FRAMEWORK_REFERENCES} WHERE id = ?`, id) !== 1) {
          throw new Error(`Published framework reference ${id} is missing from the candidate`);
        }

      }
      for (const row of frameworkRefs) rows.insert(FRAMEWORK_REFERENCES, row);
      // Readers unaware of the optional suffix table require edge_closure = 1.
      rows.run(DEPENDENCY_COVERAGE, `UPDATE main.${DEPENDENCY_COVERAGE} SET edge_closure = ?
        WHERE version = 1 AND edge_closure <> ?`, FRAMEWORK_REFERENCE_EDGE_CLOSURE, FRAMEWORK_REFERENCE_EDGE_CLOSURE);
    }
    for (const row of rawMembers) rows.insert('raw_object_members', { ...row, id: Number(row.id) + memberOffset });
    const memberGraphOffset = members.length
      ? db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.object_members').get().id as number : 0;
    for (const row of members) rows.insert('object_members', { ...row, id: Number(row.id) + memberGraphOffset });
    for (const receipt of receipts) {
      const shifted = { ...receipt };
      for (const [i, fact] of facts.entries()) {
        const shift = offset[i]!;
        shifted[`${fact}_after`] += shift;
        shifted[`${fact}_through`] += shift;
      }
      rows.insert(EXTRACTION_RECEIPT, shifted);
    }
    for (const edge of freshEdges) rows.insert('edges', edge);
    for (const [edge_id, winner] of replacements.logicalEdges?.owners ?? []) {
      const phase = winner.phase;
      const raw_id = 'rawId' in winner ? winner.rawId : null;
      const owner = phase === 'raw' ? winner.file : phase === 'synthesis' ? winner.position : null;
      const attempt = phase === 'synthesis' ? 0 : winner.attempt;
      rows.insert(REPLAY_EDGE_ORDER_WINNERS, { edge_id, phase, raw_id, owner, attempt });
    }
    // A carried base edge keeps its payload and its logical position: the
    // winner row names the same producer, phase and local attempt.
    const insertedEdge = db.prepare('SELECT last_insert_rowid() AS id');
    for (const { edge, owner } of carried) {
      rows.insert('edges', edge);
      const edge_id = Number(insertedEdge.get().id);
      rows.insert(REPLAY_EDGE_ORDER_WINNERS, { edge_id, phase: owner.phase, raw_id: owner.raw_id, owner: null, attempt: owner.attempt });
    }
    const removedProducers = new Set(producers.map(producer => producer.raw_id));
    for (const id of replacements.bundles.withdrawn) removedProducers.add(id);
    for (const id of removedProducers) {
      rows.run('resolution_reference_producers', 'DELETE FROM main.resolution_reference_producers WHERE raw_id = ?', id);
      rows.run('resolution_edge_attempts', 'DELETE FROM main.resolution_edge_attempts WHERE raw_id = ?', id);
      rows.run(DEFERRED_PRODUCERS, `DELETE FROM main.${DEFERRED_PRODUCERS} WHERE raw_id = ?`, id);
      rows.run(DEPENDENCY_POSTINGS, `DELETE FROM main.${DEPENDENCY_POSTINGS} WHERE producer = ?`, id);
      rows.run('unresolved_refs', 'DELETE FROM main.unresolved_refs WHERE id = ?', id);
      rows.run('mask_ref', 'INSERT OR IGNORE INTO main.mask_ref SELECT id FROM base.unresolved_refs WHERE id = ?', id);
    }
    for (const { id } of withdrawnRefs) {
      if (id > 0) rows.run('unresolved_refs', 'DELETE FROM main.unresolved_refs WHERE id = ?', id);
      else rows.run('mask_ref', 'INSERT OR IGNORE INTO main.mask_ref SELECT id FROM base.unresolved_refs WHERE id = ?', -id);
      rows.run(REPLAY_DERIVED_REFERENCE_ORDER, `DELETE FROM main.${REPLAY_DERIVED_REFERENCE_ORDER} WHERE ref_id = ?`, id);
    }
    for (const receipt of derivedOrder) rows.insert(REPLAY_DERIVED_REFERENCE_ORDER, receipt);
    for (const key of replacements.retiredContributionKeys ?? []) {
      requirePatch(rows.run(DEPENDENCY_POSTINGS, `DELETE FROM main.${DEPENDENCY_POSTINGS}
        WHERE kind = ? AND key = ? AND producer = 0`, HIERARCHY_VISIBILITY_KIND, key) === 1,
      'changed-hierarchy-contribution-predecessor');
    }
    for (const producer of producers) rows.insert('resolution_reference_producers', producer);
    for (const row of deferred) rows.insert(DEFERRED_PRODUCERS, row);
    for (const row of failures) rows.insert('unresolved_refs', row);
    for (const row of postings) {
      if (row.kind === INPUT_OPERATION_POSTING_KIND && row.producer === 0) {
        // Repeated unowned reads record presence, with no occurrence to replace.
        rows.run(DEPENDENCY_POSTINGS, `INSERT INTO main.${DEPENDENCY_POSTINGS} (kind, key, producer, empty)
          VALUES (?, ?, 0, 0) ON CONFLICT (kind, key, producer) DO NOTHING`, row.kind, row.key);
      } else {
        rows.insert(DEPENDENCY_POSTINGS, row);
      }
    }
    for (const attempt of attempts) {
      const next = db.prepare(`SELECT coalesce(max(attempt), -1) + 1 AS id FROM main.resolution_edge_attempts
        WHERE phase = ? AND batch = ?`).get(attempt.phase, attempt.batch).id;
      rows.insert('resolution_edge_attempts', { ...attempt, attempt: next });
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
    writeReferenceHighWaterMark(db, replacements.referenceHighWaterMark ?? replacements.bundles.highWaterMark);
    publishBundleOrder(db, replacements.orderPatch);
    if (replacements.sourcePaths) {
      const digest = dependencySourceOrder(replacements.sourcePaths);
      rows.run(DEPENDENCY_COVERAGE, `UPDATE main.${DEPENDENCY_COVERAGE} SET source_order = ?, source_paths = ?
        WHERE version = 1 AND source_order <> ?`, digest, JSON.stringify(replacements.sourcePaths), digest);
    }
    const graphReceipts = [DEFERRED_PRODUCERS, REPLAY_DERIVED_REFERENCE_ORDER];
    if (hasNodeOverrides) graphReceipts.push(OVERLAY_POST_EXTRACT_NODES);
    if (framework) graphReceipts.push(FRAMEWORK_REFERENCES);
    if (replacements.logicalEdges) {
      graphReceipts.push(REPLAY_EDGE_ORDER_WINNERS, REPLAY_EDGE_ORDER_ANCHORS);
      if (replacements.logicalEdges.complete) {
        sealReplayEdgeOrder(db);
        graphReceipts.push(REPLAY_EDGE_ORDER_RECEIPT);
      }
    }
    for (const table of [...BUNDLE_REFERENCE_ORDER_TABLES, ...graphReceipts]) {
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS main.dependency_${table}_${operation.toLowerCase()}
          AFTER ${operation} ON ${table} BEGIN DELETE FROM resolution_dependency_seal; END`);
      }
    }
    publishDerivedPartitions(db, replacements.derivedPartitions);
    if (replacements.synthesisProposals) publishSynthesisProposalReplacements(db, replacements.synthesisProposals);
    if (replacements.derivedFlowEdges) {
      rows.run('project_metadata', 'INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)',
        REPLAY_FLOW_ORDER_KEY, '1', Date.now());
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        const matched = (side: 'OLD' | 'NEW') => `${side}.key = '${REPLAY_FLOW_ORDER_KEY}'`;
        const when = operation === 'UPDATE' ? `${matched('OLD')} OR ${matched('NEW')}` :
          matched(operation === 'DELETE' ? 'OLD' : 'NEW');
        db.exec(`CREATE TRIGGER IF NOT EXISTS main.dependency_flow_order_${operation.toLowerCase()}
          AFTER ${operation} ON project_metadata WHEN ${when} BEGIN DELETE FROM resolution_dependency_seal; END`);
      }
    }
    if (db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(GO_BATCH)) {
      rows.run(GO_BATCH, `DELETE FROM main.${GO_BATCH}`);
    }
    rows.run('resolution_dependency_seal', 'INSERT OR REPLACE INTO main.resolution_dependency_seal VALUES (1)');
  };
}

type CarriedEdge = { edge: Row; owner: { phase: string; raw_id: number; attempt: number } };

/**
 * D3 (ruling 191 item 2): carry the edges a replaced bundle's masks hide.
 * Masking a touched node hides every predecessor edge into or out of it. An
 * edge that no selected producer withdrew comes from a producer whose answer
 * did not change, and it is carried (re-published with the same payload and
 * the same logical position) when each touched endpoint exists after the change
 * with the same ID, the same answer facts (section 6, `answerFactsEqual`) and
 * its own key `('node', id)` untouched. Name, file and hierarchy keys are shared
 * by other nodes: a producer that read one whose answer changed is selected
 * through it, and its edge is then withdrawn, not carried. Any other incident
 * edge is the selection's miss, an invariant failure, never an edit-shape route.
 */
function carryIncidentEdges(
  stage: SqliteDatabase, oldNodes: readonly string[], withdrawn: ReadonlySet<number>, touchedKeys: readonly LookupAddress[],
): CarriedEdge[] {
  const touched = new Set(oldNodes);
  const touchedNodeKeys = new Set(touchedKeys.filter(([kind]) => kind === 'node').map(([, key]) => key));
  const facts = ANSWER_FACT_FIELDS.join(', ');
  const before = stage.prepare(`SELECT ${facts} FROM prior_overlay.nodes WHERE id = @id
    UNION ALL SELECT ${facts} FROM base.nodes b WHERE b.id = @id
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = b.id) LIMIT 1`);
  const after = stage.prepare(`SELECT ${facts} FROM main.nodes WHERE id = ?`);
  const kept = new Map<string, boolean>();
  const unchanged = (id: string): boolean => {
    if (!touched.has(id)) return true;
    let answer = kept.get(id);
    if (answer === undefined) {
      const previous = before.get({ id });
      const next = after.get(id);
      answer = !!previous && !!next && answerFactsEqual(previous, next) && !touchedNodeKeys.has(id);
      kept.set(id, answer);
    }
    return answer;
  };
  const carries = (edge: Row): boolean => !withdrawn.has(Number(edge.id)) &&
    unchanged(String(edge.source)) && unchanged(String(edge.target));
  const baseWinner = stage.prepare(`SELECT phase, raw_id, batch, attempt
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_edge
    WHERE edge_id = ? AND uses_final_edge = 1 AND outcome = 'inserted' LIMIT 2`);
  const localAttempt = stage.prepare(`SELECT count(*) AS n
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_reference
    WHERE raw_id = ? AND phase = ? AND batch = ? AND attempt < ?`);
  const carried: CarriedEdge[] = [];
  const seen = new Set<number>();
  for (const field of ['source', 'target']) {
    const incident = stage.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM temp.dependency_old_edges WHERE ${field} = ?`);
    for (const node of oldNodes) {
      for (const edge of incident.iterate(node) as Iterable<Row>) {
        const id = Number(edge.id);
        if (seen.has(id)) continue;
        seen.add(id);
        if (carries(edge)) {
          // A prior overlay row stays in place; a base row is re-published.
          if (id > 0) continue;
          const winners = baseWinner.all(-id);
          // Post-extract framework edges have no reference winner (D5, PR b3).
          requirePatch(winners.length === 1, 'unselected-post-extract-incident-edge');
          const winner = winners[0]!;
          const { id: _baseId, ...payload } = edge;
          carried.push({ edge: payload, owner: { phase: String(winner.phase), raw_id: Number(winner.raw_id),
            attempt: Number(localAttempt.get(winner.raw_id, winner.phase, winner.batch, winner.attempt).n) } });
          continue;
        }
        if (!withdrawn.has(id)) {
          throw new Error(`Incident edge ${id} (${String(edge.source)} -> ${String(edge.target)}, ${String(edge.kind)}) ` +
            'reaches a node whose answer changed, but no selected producer withdrew it');
        }
      }
    }
  }
  return carried;
}
