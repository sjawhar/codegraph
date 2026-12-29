import { registerReplayFunction, type SqliteDatabase } from '../db/sqlite-adapter';
import { overlayBaseEdgeOrder, overlaySpacedEdgeOrder } from './attachment';
import { growsRawEdgePopulation, replaceRawEdges } from './replay-dependency-edge-order';
import type { DependencyFeedPlan } from './replay-dependency-feed';
import { DEPENDENCY_FILES, readBaseDependencySchedule, readBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import type { AlignedReferenceSlot } from './replay-dependency-selection';
import { baseRawRows, columns } from './replay-facts';
import { EXTRACTION_RECEIPT, seedReplayExtraction } from './replay-extraction';
import { PATCH_EDGE_FIELDS, requirePatch } from './replay-patch-storage';
import { startSharedPhase, type SharedCheckpoint } from './phases';
import { DEFERRED_PRODUCERS, type DeferredReferencePhase } from './resolution-producers';

export interface DependencyStage {
  select(previous: NonNullable<DependencyFeedPlan['previous']>, slots: readonly AlignedReferenceSlot[]): void;
  afterBatch(batch: number): void;
  linked(): void;
  afterDeferred(phase: DeferredReferencePhase): void;
  captureSynthesis(): () => void;
  readonly spacedOrdinals: boolean;
  unprojectedOrdinal(id: number): number;
}

export const DEPENDENCY_STAGE_EDGES = 'dependency_stage_edges';

/** The staged connection stores changed extraction and newly linked rows only. */
export function installDependencyStage(db: SqliteDatabase, files: readonly string[], sourcePaths = files): DependencyStage {
  db.pragma('foreign_keys = OFF');
  seedReplayExtraction(db);
  const basalRawEdges = baseRawRows(db, 'edges');
  db.exec(`CREATE TEMP TABLE dependency_touched_file (path TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE dependency_touched_node (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE dependency_selected_ref (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE dependency_aligned_ref (base_id INTEGER PRIMARY KEY, extracted_id INTEGER NOT NULL UNIQUE);
    CREATE TEMP TABLE dependency_old_attempt_edge (raw_id INTEGER, attempt INTEGER, id INTEGER,
      PRIMARY KEY (raw_id, attempt)) WITHOUT ROWID;
    CREATE TEMP TABLE dependency_linked_edge_ordinal (
      edge_id INTEGER PRIMARY KEY, old_id INTEGER NOT NULL, visible_id INTEGER NOT NULL);
    CREATE TEMP TABLE dependency_withdrawn_edge (id INTEGER PRIMARY KEY);
    CREATE TABLE main.mask_path (path TEXT PRIMARY KEY) WITHOUT ROWID;`);
  const put = db.prepare('INSERT INTO temp.dependency_touched_file VALUES (?)');
  const hasReceipt = db.prepare(`SELECT 1 FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`);
  for (const file of files) {
    requirePatch(hasReceipt.get(file), 'missing-touched-extraction-receipt');
    put.run(file);
  }
  db.exec(`INSERT INTO main.mask_path SELECT path FROM temp.dependency_touched_file;
    INSERT OR IGNORE INTO temp.dependency_touched_node
      SELECT n.id FROM temp.dependency_touched_file p CROSS JOIN base.nodes n INDEXED BY idx_nodes_file_path ON n.file_path = p.path;
    INSERT OR IGNORE INTO temp.dependency_touched_node
      SELECT n.id FROM temp.dependency_touched_file p CROSS JOIN prior_overlay.nodes n INDEXED BY idx_nodes_file_path ON n.file_path = p.path;
    INSERT INTO main.files SELECT * FROM extracted.files;
    INSERT INTO main.nodes SELECT * FROM extracted.nodes ORDER BY rowid;
    INSERT INTO main.edges SELECT * FROM extracted.edges ORDER BY id;
    INSERT INTO main.object_members SELECT * FROM extracted.object_members ORDER BY id;`);
  const baseOrder = overlayBaseEdgeOrder(db, 'prior_overlay');
  const proofStart = startSharedPhase('raw-edge-capacity');
  const order = overlaySpacedEdgeOrder(db, 'prior_overlay', growsRawEdgePopulation(db, files));
  proofStart(undefined, { ordinalSpacing: order.spacing, touchedFiles: files.length });
  const visibleId = (id: string) => `CASE WHEN ${id} < 0
    THEN ${order.visibleId(baseOrder.visibleId(`-${id}`))} ELSE ${order.localId(id)} END`;
  // A free physical row ID and a visible ordinal after inherited edges are
  // independent. The visible ordinal reserves space between raw positions.
  const limits = db.prepare(`SELECT max(coalesce((SELECT max(id) FROM base.edges), 0),
    coalesce((SELECT max(id) FROM prior_overlay.edges), 0), coalesce((SELECT max(id) FROM main.edges), 0)) AS floor,
    max(coalesce((SELECT -min(visible_id) FROM prior_overlay.overlay_edge_ordinal), 0), ${baseOrder.maxOrdinal}) AS retained,
    ${order.maxLocalOrdinal} AS spaced`).get();
  const floor = Number(limits.floor);
  const orderFloor = Math.max(Math.max(floor, limits.retained) * order.spacing, limits.spaced);
  requirePatch(Number.isSafeInteger(orderFloor), 'unproved-edge-ordinal-space');
  db.prepare('UPDATE main.edges SET id = id + ?').run(floor);
  db.prepare("UPDATE main.sqlite_sequence SET seq = max(seq, (SELECT coalesce(max(id), ?) FROM main.edges)) WHERE name = 'edges'").run(floor);
  db.prepare(`INSERT INTO main.sqlite_sequence (name, seq)
    SELECT 'edges', ? WHERE NOT EXISTS (SELECT 1 FROM main.sqlite_sequence WHERE name = 'edges')`).run(floor);
  db.exec(`ALTER TABLE main.edges RENAME TO ${DEPENDENCY_STAGE_EDGES}`);
  db.exec(`CREATE TEMP VIEW dependency_old_edges AS
    SELECT * FROM prior_overlay.edges UNION ALL
    SELECT -e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance FROM base.edges e
      WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_edge m WHERE m.base_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.source)
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.target);`);
  replaceRawEdges(db, files, sourcePaths, basalRawEdges, visibleId('e.id'), order.localJoin('e.id'), floor, order.spacing);
  let linked = false;
  registerReplayFunction(db, 'dependency_linked', () => Number(linked));
  const schedule = readBaseDependencySchedule(db);
  const retainsDeferred = schedule?.version === 2;
  let completedBatches = 0;
  if (schedule?.visibility) registerReplayFunction(db, 'dependency_completed_batches', () => completedBatches);
  const synthesis = readBaseSynthesisEdgeSpan(db);
  let synthesizing = false;
  let synthesized = false;
  registerReplayFunction(db, 'dependency_synthesizing', () => Number(synthesizing));
  const outsideSynthesis = synthesis && synthesis.through > synthesis.after
    ? `(e.id >= -${synthesis.after} OR e.id < -${synthesis.through})` : '';
  const hideSynthesis = outsideSynthesis ? `AND (${outsideSynthesis} OR dependency_synthesized())` : '';
  if (outsideSynthesis) registerReplayFunction(db, 'dependency_synthesized', () => Number(synthesized));
  const newPrerequisites = schedule?.visibility ? `OR e.kind IN ('extends', 'implements')` : '';
  // A prior attempt can keep a physical base row. Visibility follows the
  // effective prerequisite attempts, including the base attempt if it survived.
  const priorPrerequisites = schedule?.visibility ? `OR (e.kind IN ('extends', 'implements') AND (
    EXISTS (
      SELECT 1 FROM prior_overlay.resolution_edge_attempts a INDEXED BY resolution_attempts_identity
      WHERE a.source = e.source AND a.target = e.target AND a.kind = e.kind
        AND ifnull(a.line, -1) = ifnull(e.line, -1) AND ifnull(a.col, -1) = ifnull(e.col, -1)
        AND a.phase = 'prerequisite' AND a.batch < dependency_completed_batches()
    ) OR (e.id < 0 AND EXISTS (
      SELECT 1 FROM base.resolution_edge_admission a INDEXED BY resolution_admission_edge
      WHERE a.edge_id = -e.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted' AND a.phase = 'prerequisite'
        AND a.batch < dependency_completed_batches()
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.resolution_reference_producers p WHERE p.raw_id = a.raw_id)
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_ref m WHERE m.base_id = a.raw_id)
    ))
  ))` : '';
  let deferredStep = 0;
  if (retainsDeferred) registerReplayFunction(db, 'dependency_deferred_step', () => deferredStep);
  const pending = (phase: string) => `CASE ${phase} WHEN 'conformance' THEN 1 WHEN 'this-member' THEN 2 END
    > dependency_deferred_step()`;
  const deferEdge = retainsDeferred ? `AND (e.id > 0 OR dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM base.resolution_edge_admission a INDEXED BY resolution_admission_edge
    WHERE a.edge_id = -e.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted' AND ${pending('a.phase')}))` : '';
  const deferFailure = retainsDeferred ? `AND (dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM base.${DEFERRED_PRODUCERS} d WHERE d.raw_id = r.id AND ${pending('d.phase')}))` : '';
  const pendingRefs = retainsDeferred ? `UNION ALL SELECT -r.rowid, r.from_node_id,
    r.reference_name, r.reference_kind, r.line, r.col, r.candidates, r.file_path, r.language, r.status, r.name_tail
    FROM base.${DEFERRED_PRODUCERS} d CROSS JOIN base.raw_unresolved_refs r ON r.rowid = d.raw_id
    WHERE dependency_deferred_step() < 2 AND ${pending('d.phase')}` : '';
  db.exec(`CREATE TEMP VIEW files AS
      SELECT * FROM main.files UNION ALL SELECT f.* FROM prior_overlay.files f
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = f.path)
      UNION ALL SELECT f.* FROM base.files f
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = f.path)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = f.path);
    CREATE TEMP VIEW nodes AS
      SELECT rowid, * FROM main.nodes UNION ALL SELECT -n.rowid, n.* FROM prior_overlay.nodes n
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = n.file_path)
      UNION ALL SELECT -n.rowid, n.* FROM base.nodes n
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = n.file_path);
    CREATE TEMP VIEW object_members AS
      SELECT * FROM main.object_members
      UNION ALL SELECT o.* FROM prior_overlay.object_members o
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = o.owner)
      UNION ALL SELECT -o.id, o.owner, o.lines, o.names FROM base.object_members o
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node n WHERE n.node_id = o.owner)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = o.owner);
    CREATE TEMP VIEW dependency_raw_edges AS
      SELECT coalesce(o.visible_id, r.id) AS id, ${edgeFields('r')} FROM main.raw_edges r
        LEFT JOIN temp.dependency_linked_edge_ordinal o ON o.edge_id = r.id + ${floor}
      UNION ALL SELECT ${order.localId('coalesce(e.id, -r.id)')}, ${edgeFields('r')}
        FROM prior_overlay.raw_edges r
        LEFT JOIN prior_overlay.edges e ON e.source = r.source AND e.target = r.target AND e.kind = r.kind
          AND ifnull(e.line, -1) = ifnull(r.line, -1) AND ifnull(e.col, -1) = ifnull(r.col, -1)
        LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = e.id
        ${order.localJoin('e.id')}
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = r.source)
      UNION ALL SELECT ${order.visibleId(baseOrder.visibleId('r.id'))}, ${edgeFields('r')} FROM (${basalRawEdges}) r
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node n WHERE n.node_id = r.source)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = r.source);
    CREATE TEMP VIEW edges AS
      SELECT * FROM dependency_raw_edges WHERE NOT dependency_linked()
      UNION ALL SELECT coalesce(o.visible_id, -(${orderFloor} + e.id - ${floor})), ${edgeFields('e')}
      FROM main.${DEPENDENCY_STAGE_EDGES} e LEFT JOIN temp.dependency_linked_edge_ordinal o ON o.edge_id = e.id
      WHERE dependency_linked() ${newPrerequisites}
      UNION ALL SELECT ${visibleId('e.id')}, ${edgeFields('e')}
      FROM dependency_old_edges e LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = e.id
        ${order.localJoin('e.id')}
      WHERE (dependency_linked() ${priorPrerequisites})
        AND NOT EXISTS (SELECT 1 FROM dependency_withdrawn_edge w WHERE w.id = e.id)
        ${deferEdge} ${hideSynthesis};
    CREATE TEMP TRIGGER dependency_insert_edge INSTEAD OF INSERT ON edges BEGIN
      INSERT OR IGNORE INTO ${DEPENDENCY_STAGE_EDGES} (${PATCH_EDGE_FIELDS})
        SELECT NEW.source, NEW.target, NEW.kind, NEW.metadata, NEW.line, NEW.col, NEW.provenance
        WHERE NOT dependency_synthesizing() OR NOT EXISTS (
          SELECT 1 FROM temp.edges e WHERE e.source = NEW.source AND e.target = NEW.target AND e.kind = NEW.kind
            AND ifnull(e.line, -1) = ifnull(NEW.line, -1) AND ifnull(e.col, -1) = ifnull(NEW.col, -1));
    END;
    CREATE TEMP VIEW unresolved_refs AS
      SELECT * FROM main.unresolved_refs UNION ALL SELECT r.* FROM prior_overlay.unresolved_refs r
        WHERE NOT EXISTS (SELECT 1 FROM dependency_selected_ref s WHERE s.id = r.id)
      UNION ALL SELECT -r.id, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.candidates,
        r.file_path, r.language, r.status, r.name_tail FROM base.unresolved_refs r
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_ref m WHERE m.base_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = r.from_node_id)
          AND NOT EXISTS (SELECT 1 FROM dependency_selected_ref s WHERE s.id = r.id)
          ${deferFailure}
      ${pendingRefs};
    CREATE TEMP VIEW replay_visible_refs AS
      SELECT abs(id) AS id, from_node_id, reference_name, reference_kind, line, col,
        candidates, file_path, language, status, name_tail FROM temp.unresolved_refs;`);
  // The sealed source order fixes the original positions. An aligned bundle
  // may replace a slot's payload without assigning it a new producer ID.
  const rawFields = columns(db, 'raw_unresolved_refs').filter(field => field !== 'id').map(field =>
    `CASE WHEN c.id IS NOT NULL THEN c.${field} WHEN p.id IS NOT NULL THEN p.${field} ELSE b.${field} END AS ${field}`);
  db.exec(`CREATE TEMP VIEW dependency_raw_refs AS
    SELECT b.rowid AS id, ${rawFields.join(', ')} FROM base.raw_unresolved_refs b
    LEFT JOIN dependency_aligned_ref s ON s.base_id = b.rowid
    LEFT JOIN main.raw_unresolved_refs c ON c.id = s.extracted_id
    LEFT JOIN base.${DEPENDENCY_FILES} f ON f.path = b.file_path AND s.base_id IS NULL
    LEFT JOIN prior_overlay.${EXTRACTION_RECEIPT} r ON r.path = f.path
    LEFT JOIN prior_overlay.raw_unresolved_refs p ON p.id = r.unresolved_refs_after + b.rowid - f.first_raw + 1
      AND p.id <= r.unresolved_refs_through`);
  const verifyRaw = startSharedPhase('raw-graph-closure');
  requirePatch(!db.prepare(`SELECT 1 FROM main.raw_edges r WHERE
    NOT EXISTS (SELECT 1 FROM temp.nodes n WHERE n.id = r.source)
    OR NOT EXISTS (SELECT 1 FROM temp.nodes n WHERE n.id = r.target)
    OR EXISTS (SELECT 1 FROM temp.dependency_old_edges e
      WHERE e.source = r.source AND e.target = r.target AND e.kind = r.kind
        AND ifnull(e.line, -1) = ifnull(r.line, -1) AND ifnull(e.col, -1) = ifnull(r.col, -1)
        AND NOT EXISTS (SELECT 1 FROM temp.dependency_withdrawn_edge w WHERE w.id = e.id))
    LIMIT 1`).get(), 'unproved-raw-edge-closure');
  requirePatch(!db.prepare(`SELECT 1 FROM main.object_members o
    WHERE NOT EXISTS (SELECT 1 FROM main.nodes n WHERE n.id = o.owner) LIMIT 1`).get(), 'unproved-object-member-owner');
  verifyRaw();
  const withdraw = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_edge VALUES (?)');
  return {
    spacedOrdinals: order.spacing > 1,
    unprojectedOrdinal: id => orderFloor + id - floor,
    select(previous, slots) {
      const putSlot = db.prepare('INSERT INTO temp.dependency_aligned_ref VALUES (?, ?)');
      for (const slot of slots) putSlot.run(slot.rawId, slot.extractedId);
      const putRef = db.prepare('INSERT INTO temp.dependency_selected_ref VALUES (?)');
      const effective = db.prepare(`SELECT id FROM dependency_old_edges WHERE source = ? AND target = ? AND kind = ?
        AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`);
      const record = db.prepare('INSERT INTO temp.dependency_old_attempt_edge VALUES (?, ?, ?)');
      for (const [id, producer] of previous) {
        putRef.run(id);
        for (const row of producer.attempts) {
          const oldEdge = effective.get(row.source, row.target, row.kind, row.line ?? -1, row.column ?? -1);
          requirePatch(oldEdge, 'missing-predecessor-attempt-edge');
          requirePatch(withdraw.run(oldEdge.id).changes === 1, 'competing-predecessor-attempt-edge');
          record.run(id, row.attempt, oldEdge.id);
        }
      }
    },
    linked() {
      // The resolver and snapshots see the same inherited positions that the
      // publisher uses. Physical staging IDs remain separate from visible IDs.
      db.exec(`INSERT INTO temp.dependency_linked_edge_ordinal
        WITH current AS (
          SELECT a.*, row_number() OVER (PARTITION BY raw_id ORDER BY attempt) AS rank
          FROM main.resolution_edge_attempts a
        ), predecessor AS (
          SELECT a.*, row_number() OVER (PARTITION BY raw_id ORDER BY attempt) AS rank
          FROM temp.dependency_old_attempt_edge a
        )
        SELECT e.id, p.id, ${visibleId('p.id')}
        FROM current c JOIN predecessor p ON p.raw_id = c.raw_id AND p.rank = c.rank
        JOIN main.${DEPENDENCY_STAGE_EDGES} e ON e.source = c.source AND e.target = c.target
          AND e.kind = c.kind AND e.line IS c.line AND e.col IS c.col
        LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = p.id ${order.localJoin('p.id')}`);
      linked = true;
    },
    afterBatch(batch) {
      completedBatches = batch + 1;
    },
    afterDeferred(phase) {
      deferredStep = phase === 'conformance' ? 1 : 2;
    },
    captureSynthesis() {
      const stagedBefore = db.prepare(`SELECT coalesce(max(id), 0) AS id FROM main.${DEPENDENCY_STAGE_EDGES}`).get().id;
      synthesizing = true;
      return () => {
        const finish = startSharedPhase('synthesis-output-proof');
        const inherited = db.prepare(`SELECT ${edgeFields('e')} FROM base.edges e WHERE e.id > ? AND e.id <= ?
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_edge m WHERE m.base_id = e.id)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.source)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.target)
          AND NOT EXISTS (SELECT 1 FROM temp.dependency_withdrawn_edge w WHERE w.id = -e.id)
          ORDER BY e.id`)
          .iterate(synthesis?.after ?? 0, synthesis?.through ?? 0);
        try {
          let comparedEdges = 0;
          for (const edge of db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM main.${DEPENDENCY_STAGE_EDGES}
            WHERE id > ? ORDER BY id`).iterate(stagedBefore)) {
            requirePatch(JSON.stringify(edge) === JSON.stringify(inherited.next().value), 'changed-derived-edge-output');
            comparedEdges++;
          }
          requirePatch(inherited.next().done, 'changed-derived-edge-output');
          finish(undefined, { comparedSynthesisEdges: comparedEdges });
        } finally { inherited.return?.(); }
        // Keep the inherited IDs, including their effective overlay ordinals.
        db.prepare(`DELETE FROM main.${DEPENDENCY_STAGE_EDGES} WHERE id > ?`).run(stagedBefore);
        synthesizing = false;
        synthesized = true;
      };
    },
  };
}

function edgeFields(alias: string): string {
  return PATCH_EDGE_FIELDS.split(', ').map(field => `${alias}.${field}`).join(', ');
}

export function writeDependencySnapshot(db: SqliteDatabase, filename: string, phase: SharedCheckpoint): void {
  db.prepare('ATTACH DATABASE ? AS checkpoint').run(filename);
  try {
    for (const table of ['files', 'nodes', 'edges', 'unresolved_refs', 'object_members']) {
      const fields = columns(db, table === 'edges' ? DEPENDENCY_STAGE_EDGES : table).join(', ');
      const pending = table === 'unresolved_refs' && (phase === 'raw' || phase === 'post-extract');
      db.exec(`CREATE TABLE checkpoint.${table} AS SELECT ${fields} FROM ${pending ? 'temp.dependency_raw_refs' : `temp.${table}`}`);
    }
  } finally { db.exec('DETACH DATABASE checkpoint'); }
}
