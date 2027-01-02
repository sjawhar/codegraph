import { FLOW_MARK } from '../db/parameter-flow-queries';
import { rowToNode } from '../db/queries';
import { registerReplayFunction, type SqliteDatabase } from '../db/sqlite-adapter';
import type { CrossFileNodes } from '../resolution/types';
import { splitIdentifierSegments } from '../search/identifier-segments';
import type { Node } from '../types';
import { overlayBaseEdgeOrder, overlayNodeMasks } from './attachment';
import type { BundleSynthesisPhase } from './replay-bundle-synthesis';
import type { DependencyFeedPlan } from './replay-dependency-feed';
import { DEPENDENCY_FILES, readBaseDependencySchedule, readBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import type { AlignedReferenceSlot } from './replay-dependency-selection';
import { baseRawRows, columns } from './replay-facts';
import { EXTRACTION_RECEIPT, seedReplayExtraction } from './replay-extraction';
import { PATCH_EDGE_FIELDS, requirePatch } from './replay-patch-storage';
import { materializeReplayLogicalOrderCheckpoint, REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import { installFrameworkReferenceStage, LIVE_FRAMEWORK_REFERENCES, replaceReferenceBundles, type ReferenceBundlePatch } from './replay-reference-bundles';
import { materializeCheckpointSearch } from './replay-sparse';
import { synthesisEdgePhase, synthesisOwnerPhase, synthesisStep } from './replay-synthesis-edge-order';
import type { SharedCheckpoint } from './phases';
import type { PostExtractReferenceChanges } from './scoped-post-extract';
import { DEPENDENCY_POSTINGS } from './resolution-dependencies';
import { DEFERRED_PRODUCERS, type DeferredReferencePhase } from './resolution-producers';

export interface DependencyStage {
  readonly bundles?: ReferenceBundlePatch;
  readRawNodes(file: string): Node[];
  renamePostExtractNode(node: Node): void;
  reconcileFramework(result: CrossFileNodes, changes: PostExtractReferenceChanges, batchSize: number): void;
  liveBaseFrameworkReference?(id: number): boolean;
  rawEdgeOwner(id: number): { phase: 'raw'; file: string; attempt: number } | undefined;
  withdrawReferences(ids: Iterable<number>): void;
  select(previous: NonNullable<DependencyFeedPlan['previous']>, slots: readonly AlignedReferenceSlot[]): void;
  beforeBatch(batch: number): void;
  afterBatch(batch: number): void;
  withdrawDerivedReferences(ids: Iterable<number>): void;
  setBundleVisibility(visible: (id: number, batch: number) => boolean): void;
  linked(): void;
  afterSynthesis(phase: BundleSynthesisPhase): void;
  afterDeferred(phase: DeferredReferencePhase): void;
  showParameterFlowOutputs(): void;
  captureSynthesis(): () => void;
}

export const DEPENDENCY_STAGE_EDGES = 'dependency_stage_edges';
export const DEPENDENCY_POST_EXTRACT_NODES = 'dependency_post_extract_nodes';

/** The staged connection stores changed extraction and newly linked rows only. */
export function installDependencyStage(
  db: SqliteDatabase, files: readonly string[], indexedReplacements?: ReadonlySet<string>,
): DependencyStage {
  db.pragma('foreign_keys = OFF');
  seedReplayExtraction(db);
  const basalRawEdges = baseRawRows(db, 'edges');
  requirePatch(indexedReplacements || (!db.prepare('SELECT 1 FROM main.raw_object_members LIMIT 1').get() &&
    !db.prepare("SELECT 1 FROM main.raw_edges WHERE kind <> 'contains' LIMIT 1").get()), 'changed-raw-edge-or-member-slots');
  db.exec(`CREATE TEMP TABLE dependency_touched_file (path TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE dependency_touched_node (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE dependency_selected_ref (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE dependency_aligned_ref (base_id INTEGER PRIMARY KEY, extracted_id INTEGER NOT NULL UNIQUE);
    CREATE TEMP TABLE dependency_old_attempt_edge (raw_id INTEGER, attempt INTEGER, id INTEGER,
      PRIMARY KEY (raw_id, attempt)) WITHOUT ROWID;
    CREATE TEMP TABLE dependency_linked_edge_ordinal (
      edge_id INTEGER PRIMARY KEY, old_id INTEGER NOT NULL, visible_id INTEGER NOT NULL);
    CREATE TEMP TABLE dependency_withdrawn_edge (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE ${DEPENDENCY_POST_EXTRACT_NODES} (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE dependency_withdrawn_ref (id INTEGER PRIMARY KEY);
    CREATE TABLE main.mask_path (path TEXT PRIMARY KEY) WITHOUT ROWID;`);
  const put = db.prepare('INSERT INTO temp.dependency_touched_file VALUES (?)');
  const hasReceipt = db.prepare(`SELECT 1 FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`);
  for (const file of files) {
    requirePatch(!indexedReplacements || indexedReplacements.has(file) === Boolean(hasReceipt.get(file)),
      'wrong-touched-extraction-receipt');
    if (!indexedReplacements) requirePatch(hasReceipt.get(file), 'missing-touched-extraction-receipt');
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
    INSERT INTO main.name_segment_vocab SELECT * FROM extracted.name_segment_vocab;`);
  const bundles = indexedReplacements && replaceReferenceBundles(db, files);
  const framework = bundles && installFrameworkReferenceStage(db, bundles);
  if (bundles) {
    db.exec(`INSERT INTO main.object_members
      SELECT id + coalesce((SELECT max(id) FROM prior_overlay.object_members), 0), owner, lines, names
      FROM extracted.object_members ORDER BY id`);
  }
  for (const schema of bundles ? [] : ['base', 'prior_overlay']) {
    requirePatch(!db.prepare(`SELECT 1 FROM temp.dependency_touched_node n
      CROSS JOIN ${schema}.object_members o ON o.owner = n.id LIMIT 1`).get(), 'touched-predecessor-object-members');
  }
  const baseOrder = overlayBaseEdgeOrder(db, 'prior_overlay');
  const visibleId = (id: string) =>
    bundles ? id : `coalesce(o.visible_id, CASE WHEN ${id} < 0 THEN ${baseOrder.visibleId(`-${id}`)} ELSE ${id} END)`;
  // New rows need both a free physical ID and an order after inherited edges.
  const floor = db.prepare(`SELECT max(coalesce((SELECT max(id) FROM base.edges), 0),
    coalesce((SELECT max(id) FROM prior_overlay.edges), 0),
    coalesce((SELECT max(id) FROM main.edges), 0), ${baseOrder.maxOrdinal}) AS id`).get().id as number;
  db.prepare('UPDATE main.edges SET id = id + ?').run(floor);
  db.prepare("UPDATE main.sqlite_sequence SET seq = max(seq, (SELECT coalesce(max(id), ?) FROM main.edges)) WHERE name = 'edges'").run(floor);
  db.prepare(`INSERT INTO main.sqlite_sequence (name, seq)
    SELECT 'edges', ? WHERE NOT EXISTS (SELECT 1 FROM main.sqlite_sequence WHERE name = 'edges')`).run(floor);
  db.exec(`ALTER TABLE main.edges RENAME TO ${DEPENDENCY_STAGE_EDGES}`);
  let linked = false;
  registerReplayFunction(db, 'dependency_linked', () => Number(linked));
  const schedule = readBaseDependencySchedule(db);
  const retainsDeferred = schedule?.version === 2;
  let completedBatches = 0;
  let bundleVisibility: ((id: number, batch: number) => boolean) | undefined;
  if (bundles) registerReplayFunction(db, 'dependency_hierarchy_visible', (id: number) =>
    Number(bundleVisibility?.(id, completedBatches) ?? false));
  if (schedule?.visibility) registerReplayFunction(db, 'dependency_completed_batches', () => completedBatches);
  const synthesis = readBaseSynthesisEdgeSpan(db);
  let synthesizing = false;
  let synthesisVisible = 0;
  registerReplayFunction(db, 'dependency_synthesizing', () => Number(synthesizing));
  const outsideSynthesis = synthesis && synthesis.through > synthesis.after
    ? `(e.id >= -${synthesis.after} OR e.id < -${synthesis.through})` : '';
  registerReplayFunction(db, 'dependency_synthesis_step', () => synthesisVisible);
  if (outsideSynthesis) registerReplayFunction(db, 'dependency_base_synthesis_step',
    (metadata: string | null) => synthesisStep[synthesisEdgePhase(metadata)]);
  const hideSynthesis = outsideSynthesis ? `AND CASE
    WHEN dependency_synthesis_step() = ${synthesisStep.registry} OR ${outsideSynthesis} THEN 1
    WHEN dependency_synthesis_step() > 0 THEN dependency_base_synthesis_step(e.metadata) <= dependency_synthesis_step()
    ELSE 0 END` : '';
  const hasRuby = bundles && db.prepare(`SELECT 1 FROM main.files WHERE language = 'ruby'
    UNION ALL SELECT 1 FROM prior_overlay.files WHERE language = 'ruby'
    UNION ALL SELECT 1 FROM base.files WHERE language = 'ruby' LIMIT 1`).get();
  let showFlow = false;
  if (hasRuby) registerReplayFunction(db, 'dependency_show_flow', () => Number(showFlow));
  const hideFlowEdge = hasRuby ? `AND (dependency_show_flow() OR e.kind <> 'calls' OR NOT coalesce(
    CASE WHEN json_valid(e.metadata) THEN json_type(e.metadata, '$.parameterFlow') = 'text' END, 0))` : '';
  const hideFlowFailure = hasRuby ? `AND (dependency_show_flow() OR r.candidates IS NOT '${FLOW_MARK}')` : '';
  const hierarchy = `e.kind IN ('extends', 'implements')`;
  const newPrerequisites = bundles ? `OR (${hierarchy} AND dependency_hierarchy_visible(e.id))`
    : schedule?.visibility ? `OR ${hierarchy}` : '';
  // A prior attempt can keep a physical base row. Visibility follows the
  // effective prerequisite attempts, including the base attempt if it survived.
  const priorPrerequisites = bundles ? newPrerequisites : schedule?.visibility ? `OR (${hierarchy} AND (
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
  if (retainsDeferred || bundles) registerReplayFunction(db, 'dependency_deferred_step', () => deferredStep);
  const pending = (phase: string) => `CASE ${phase} WHEN 'conformance' THEN 1 WHEN 'this-member' THEN 2 END
    > dependency_deferred_step()`;
  const deferEdge = retainsDeferred ? `AND (e.id > 0 OR dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM base.resolution_edge_admission a INDEXED BY resolution_admission_edge
    WHERE a.edge_id = -e.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted' AND ${pending('a.phase')}))` : '';
  const priorHasWinners = bundles && db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(REPLAY_EDGE_ORDER_WINNERS);
  if (priorHasWinners) registerReplayFunction(db, 'dependency_prior_synthesis_step',
    (owner: string) => synthesisStep[synthesisOwnerPhase(owner) ?? 'registry']);
  const hidePriorSynthesis = priorHasWinners ? `AND (e.id < 0 OR dependency_synthesis_step() = ${synthesisStep.registry} OR NOT EXISTS (
    SELECT 1 FROM prior_overlay.${REPLAY_EDGE_ORDER_WINNERS} w WHERE w.edge_id = e.id AND w.phase = 'synthesis'
      AND dependency_prior_synthesis_step(w.owner) > dependency_synthesis_step()))` : '';
  const priorHasDeferred = bundles && db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(DEFERRED_PRODUCERS);
  const deferPriorEdge = priorHasWinners ? `AND (e.id < 0 OR dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM prior_overlay.${REPLAY_EDGE_ORDER_WINNERS} w WHERE w.edge_id = e.id AND ${pending('w.phase')}))` : '';
  const deferPriorFailure = priorHasDeferred ? `AND (dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM prior_overlay.${DEFERRED_PRODUCERS} d WHERE d.raw_id = r.id AND ${pending('d.phase')}))` : '';
  const deferFailure = retainsDeferred ? `AND (dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM base.${DEFERRED_PRODUCERS} d WHERE d.raw_id = r.id AND ${pending('d.phase')}))` : '';
  const pendingRefFields = `r.reference_name, r.reference_kind, r.line, r.col, r.candidates,
    r.file_path, r.language, 'pending', r.name_tail`;
  const unselectedPending = `AND NOT EXISTS (SELECT 1 FROM dependency_selected_ref s WHERE s.id = d.raw_id)
    AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = r.file_path)`;
  const pendingRefs = retainsDeferred ? `UNION ALL SELECT -r.rowid, r.from_node_id, ${pendingRefFields}
    FROM base.raw_unresolved_refs r CROSS JOIN base.${DEFERRED_PRODUCERS} d ON d.raw_id = r.rowid
    WHERE dependency_deferred_step() < 2 AND ${pending('d.phase')}
      ${unselectedPending}
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path)
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.resolution_reference_producers p WHERE p.raw_id = d.raw_id)` : '';
  // A deferred producer records a node posting for its source. Drive the
  // overlay arm from that owner key, then verify the raw owner because the
  // same producer can also have node postings for its contacts.
  const pendingPriorRefs = priorHasDeferred ? `UNION ALL SELECT d.raw_id, owner.key, ${pendingRefFields}
    FROM prior_overlay.${DEPENDENCY_POSTINGS} owner
    CROSS JOIN prior_overlay.${DEFERRED_PRODUCERS} d ON d.raw_id = owner.producer
    CROSS JOIN temp.dependency_raw_refs r ON r.id = d.raw_id AND r.from_node_id = owner.key
    WHERE owner.kind = 'node' AND dependency_deferred_step() < 2 AND ${pending('d.phase')} ${unselectedPending}` : '';
  const priorNodeMasks = overlayNodeMasks(db, 'prior_overlay');
  const nodeFields = columns(db, 'nodes').join(', ');
  const rawNodes = baseRawRows(db, 'nodes');
  db.exec(`CREATE TEMP VIEW files AS
      SELECT * FROM main.files UNION ALL SELECT f.* FROM prior_overlay.files f
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = f.path)
      UNION ALL SELECT f.* FROM base.files f
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = f.path)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = f.path);
    CREATE TEMP VIEW nodes AS
      SELECT rowid, * FROM main.nodes UNION ALL SELECT -n.rowid, n.* FROM prior_overlay.nodes n
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = n.file_path)
          AND NOT EXISTS (SELECT 1 FROM ${DEPENDENCY_POST_EXTRACT_NODES} d WHERE d.id = n.id)
      UNION ALL SELECT -n.rowid, n.* FROM base.nodes n
        WHERE NOT EXISTS (SELECT 1 FROM ${priorNodeMasks} m WHERE m.node_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = n.file_path)
          AND NOT EXISTS (SELECT 1 FROM ${DEPENDENCY_POST_EXTRACT_NODES} d WHERE d.id = n.id);
    CREATE TEMP VIEW dependency_raw_nodes AS
      SELECT ${nodeFields} FROM main.raw_nodes
      UNION ALL SELECT ${nodeFields} FROM prior_overlay.raw_nodes r
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = r.file_path)
      UNION ALL SELECT ${nodeFields} FROM (${rawNodes}) r
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = r.file_path)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = r.file_path);
    CREATE TEMP VIEW object_members AS
      SELECT * FROM main.object_members UNION ALL SELECT o.* FROM prior_overlay.object_members o
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = o.owner)
      UNION ALL SELECT -o.id, o.owner, o.lines, o.names FROM base.object_members o
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node n WHERE n.node_id = o.owner)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = o.owner);
    CREATE TEMP VIEW dependency_old_edges AS
      SELECT * FROM prior_overlay.edges UNION ALL
      SELECT -e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance FROM base.edges e
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_edge m WHERE m.base_id = e.id)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.source)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.target);
    CREATE TEMP VIEW dependency_raw_edges AS
      SELECT ${bundles ? `r.id + ${floor}` : 'coalesce(o.visible_id, r.id)'} AS id, ${edgeFields('r')} FROM main.raw_edges r
        LEFT JOIN temp.dependency_linked_edge_ordinal o ON o.edge_id = r.id + ${floor}
      UNION ALL SELECT ${bundles ? 'e.id' : outsideSynthesis ? 'coalesce(o.visible_id, e.id, -r.id)' : '-r.id'}, ${edgeFields('r')}
        FROM prior_overlay.raw_edges r
        ${bundles || outsideSynthesis ? `${bundles ? 'JOIN' : 'LEFT JOIN'} prior_overlay.edges e ON e.source = r.source AND e.target = r.target AND e.kind = r.kind
          AND ifnull(e.line, -1) = ifnull(r.line, -1) AND ifnull(e.col, -1) = ifnull(r.col, -1)
        LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = e.id` : ''}
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = r.source)
      UNION ALL SELECT ${outsideSynthesis && !bundles ? baseOrder.visibleId('r.id') : '-r.id'}, ${edgeFields('r')} FROM (${basalRawEdges}) r
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node n WHERE n.node_id = r.source)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_node n WHERE n.id = r.source);
    CREATE TEMP VIEW edges AS
      SELECT * FROM dependency_raw_edges WHERE NOT dependency_linked()
      UNION ALL SELECT ${bundles ? 'e.id' : 'coalesce(o.visible_id, e.id)'}, ${edgeFields('e')}
      FROM main.${DEPENDENCY_STAGE_EDGES} e LEFT JOIN temp.dependency_linked_edge_ordinal o ON o.edge_id = e.id
      WHERE dependency_linked() ${newPrerequisites}
      UNION ALL SELECT ${visibleId('e.id')}, ${edgeFields('e')}
      FROM dependency_old_edges e LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = e.id
      WHERE (dependency_linked() ${priorPrerequisites})
        AND NOT EXISTS (SELECT 1 FROM dependency_withdrawn_edge w WHERE w.id = e.id)
        ${deferEdge} ${deferPriorEdge} ${hideSynthesis} ${hidePriorSynthesis} ${hideFlowEdge};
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
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = r.file_path)
          AND NOT EXISTS (SELECT 1 FROM dependency_withdrawn_ref w WHERE w.id = r.id)
          ${deferPriorFailure} ${hideFlowFailure}
      UNION ALL SELECT -r.id, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.candidates,
        r.file_path, r.language, r.status, r.name_tail FROM base.unresolved_refs r
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_ref m WHERE m.base_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = r.from_node_id)
          AND NOT EXISTS (SELECT 1 FROM dependency_selected_ref s WHERE s.id = r.id)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = r.file_path)
          AND NOT EXISTS (SELECT 1 FROM dependency_withdrawn_ref w WHERE w.id = -r.id)
          ${deferFailure} ${hideFlowFailure}
      ${pendingRefs} ${pendingPriorRefs};
    CREATE TEMP VIEW replay_visible_refs AS
      SELECT abs(id) AS id, from_node_id, reference_name, reference_kind, line, col,
        candidates, file_path, language, status, name_tail FROM temp.unresolved_refs;`);
  if (bundles) {
    const rawFields = columns(db, 'raw_unresolved_refs').filter(field => field !== 'id').join(', ');
    db.exec(`CREATE TEMP VIEW dependency_extraction_refs AS
      SELECT id, ${rawFields} FROM main.raw_unresolved_refs
      UNION ALL SELECT id, ${rawFields} FROM prior_overlay.raw_unresolved_refs r
        WHERE NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = r.file_path)
      UNION ALL SELECT rowid AS id, ${rawFields} FROM base.raw_unresolved_refs r
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = r.file_path)
          AND NOT EXISTS (SELECT 1 FROM dependency_touched_file p WHERE p.path = r.file_path);
      CREATE TEMP VIEW dependency_raw_refs AS
        SELECT * FROM dependency_extraction_refs
        UNION ALL SELECT id, ${rawFields} FROM ${LIVE_FRAMEWORK_REFERENCES};`);
  } else {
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
  }
  // Raw extraction owns these edges. An incident link outside the file is
  // removed separately only if the dependency feed selects its producer.
  const withdraw = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_edge VALUES (?)');
  const rawEdges = db.prepare(`SELECT e.id, e.target, ${outsideSynthesis ? visibleId('e.id') : 'e.id'} AS visible_id
    FROM dependency_old_edges e
    ${outsideSynthesis ? 'LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = e.id' : ''}
    WHERE e.source = ? AND e.kind = 'contains' ${outsideSynthesis ? `AND ${outsideSynthesis}` : ''}`);
  const touched = db.prepare('SELECT 1 FROM temp.dependency_touched_node WHERE id = ?');
  const oldRawSlots = new Map<string, { id: number; visible_id: number }[]>();
  const oldFile = outsideSynthesis && !bundles ? db.prepare(`SELECT file_path FROM prior_overlay.nodes WHERE id = ?
    UNION ALL SELECT file_path FROM base.nodes WHERE id = ? LIMIT 1`) : undefined;
  for (const { id } of db.prepare('SELECT id FROM temp.dependency_touched_node').iterate()) {
    for (const edge of rawEdges.iterate(id)) {
      if (!touched.get(edge.target)) continue;
      withdraw.run(edge.id);
      if (!oldFile) continue;
      const file = oldFile.get(id, id)?.file_path;
      requirePatch(typeof file === 'string', 'unproved-raw-edge-order');
      const slots = oldRawSlots.get(file) ?? [];
      slots.push(edge);
      oldRawSlots.set(file, slots);
    }
  }
  if (outsideSynthesis && !bundles) {
    // Re-extraction preserves discovery order. A file may replace its raw
    // payloads while keeping the same positions in the extraction sequence.
    for (const slots of oldRawSlots.values()) slots.sort((a, b) => Math.abs(b.visible_id) - Math.abs(a.visible_id));
    const project = db.prepare('INSERT INTO temp.dependency_linked_edge_ordinal VALUES (?, ?, ?)');
    let lastOrdinal = 0;
    for (const edge of db.prepare(`SELECT e.id, n.file_path FROM main.${DEPENDENCY_STAGE_EDGES} e
      LEFT JOIN main.nodes n ON n.id = e.source ORDER BY e.id`).iterate()) {
      const old = oldRawSlots.get(edge.file_path)?.pop();
      requirePatch(old && Math.abs(old.visible_id) > lastOrdinal, 'unproved-raw-edge-order');
      project.run(edge.id, old.id, old.visible_id);
      lastOrdinal = Math.abs(old.visible_id);
    }
    requirePatch([...oldRawSlots.values()].every(slots => slots.length === 0), 'unproved-raw-edge-order');
  }
  const rawOwner = bundles && db.prepare(`SELECT n.file_path AS file, r.id AS attempt FROM main.raw_edges r
    JOIN main.nodes n ON n.id = r.source WHERE r.id = ?`);
  const archivedRawOwner = bundles && db.prepare(`SELECT r.id AS attempt, coalesce(
    (SELECT file_path FROM base.raw_nodes WHERE id = r.source),
    (SELECT file_path FROM base.nodes WHERE id = r.source)) AS file FROM base.raw_edges r WHERE r.id = ?`);
  const rawNodesInFile = db.prepare('SELECT * FROM temp.dependency_raw_nodes WHERE file_path = ?');
  const currentNode = db.prepare('SELECT * FROM temp.nodes WHERE id = ?');
  const saveNode = db.prepare(`INSERT OR IGNORE INTO main.nodes (${nodeFields})
    SELECT ${nodeFields} FROM temp.nodes WHERE id = ?`);
  const recordRename = db.prepare(`INSERT OR IGNORE INTO temp.${DEPENDENCY_POST_EXTRACT_NODES} VALUES (?)`);
  const renameNode = db.prepare('UPDATE main.nodes SET name = ?, qualified_name = ? WHERE id = ?');
  const comparableNode = ({ name: _name, qualifiedName: _qualified, updatedAt: _updated, ...rest }: Node) => rest;
  return {
    bundles,
    liveBaseFrameworkReference: framework ? framework.baseLive : undefined,
    readRawNodes(file) { return rawNodesInFile.all(file).map(row => rowToNode(row as Parameters<typeof rowToNode>[0])); },
    renamePostExtractNode(node) {
      const prior = currentNode.get(node.id);
      requirePatch(prior && JSON.stringify(comparableNode(rowToNode(prior as Parameters<typeof rowToNode>[0]))) ===
        JSON.stringify(comparableNode(node)), 'unsupported-post-extract-node-replacement');
      if (prior.name === node.name && prior.qualified_name === node.qualifiedName) return;
      saveNode.run(node.id);
      recordRename.run(node.id);
      requirePatch(renameNode.run(node.name, node.qualifiedName ?? node.name, node.id).changes === 1,
        'missing-post-extract-node');
    },
    reconcileFramework(result, changes, batchSize) {
      requirePatch(framework && result.nodes.every(result.owns), 'unproved-post-extract-reference-delta');
      framework.reconcile(changes, batchSize);
      if (changes.removedNodeIds.length) {
        const touchedNode = db.prepare('INSERT OR IGNORE INTO temp.dependency_touched_node VALUES (?)');
        const remove = db.prepare('DELETE FROM main.nodes WHERE id = ?');
        for (const id of changes.removedNodeIds) {
          recordRename.run(id);
          touchedNode.run(id);
          remove.run(id);
        }
      }
      if (result.nodes.length) {
        const upsert = db.prepare(`INSERT OR REPLACE INTO main.nodes
          (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const vocab = db.prepare('INSERT OR IGNORE INTO main.name_segment_vocab VALUES (?, ?)');
        for (const node of result.nodes) {
          // React table reconciliation includes retained owners alongside changed ones.
          const prior = currentNode.get(node.id);
          const qualified = node.qualifiedName ?? node.name;
          if (prior && prior.name === node.name && prior.qualified_name === qualified &&
              prior.end_line === node.endLine && prior.start_column === node.startColumn &&
              prior.end_column === node.endColumn && prior.language === node.language) continue;
          upsert.run(node.id, node.kind, node.name, qualified, node.filePath, node.language,
            node.startLine ?? 0, node.endLine ?? 0, node.startColumn ?? 0, node.endColumn ?? 0, node.updatedAt ?? Date.now());
          recordRename.run(node.id);
          for (const segment of splitIdentifierSegments(node.name)) vocab.run(segment, node.name);
        }
      }
    },
    rawEdgeOwner(id) {
      const row = id > floor && rawOwner ? rawOwner.get(id - floor) :
        !linked && id < 0 && archivedRawOwner ? archivedRawOwner.get(-id) : undefined;
      return row?.file ? { phase: 'raw', file: row.file, attempt: row.attempt } : undefined;
    },
    withdrawReferences(ids) {
      const putRef = db.prepare('INSERT OR IGNORE INTO temp.dependency_selected_ref VALUES (?)');
      for (const id of ids) putRef.run(id);
    },
    withdrawDerivedReferences(ids) {
      const putRef = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_ref VALUES (?)');
      const removeLocal = db.prepare('DELETE FROM main.unresolved_refs WHERE id = ?');
      for (const id of ids) {
        if (id > 0) removeLocal.run(id);
        putRef.run(id);
      }
    },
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
      if (!bundles) db.exec(`INSERT INTO temp.dependency_linked_edge_ordinal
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
        LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = p.id`);
      linked = true;
    },
    beforeBatch(batch) {
      completedBatches = batch;
    },
    setBundleVisibility(visible) {
      bundleVisibility = visible;
    },
    afterBatch(batch) {
      completedBatches = batch + 1;
    },
    afterSynthesis(phase) {
      requirePatch(linked && synthesisStep[phase] === synthesisVisible + 1, 'out-of-order-synthesis-visibility');
      synthesisVisible = synthesisStep[phase];
    },
    afterDeferred(phase) {
      deferredStep = phase === 'conformance' ? 1 : 2;
    },
    showParameterFlowOutputs() { showFlow = true; },
    captureSynthesis() {
      const stagedBefore = db.prepare(`SELECT coalesce(max(id), 0) AS id FROM main.${DEPENDENCY_STAGE_EDGES}`).get().id;
      synthesizing = true;
      return () => {
        const inherited = db.prepare(`SELECT ${edgeFields('e')} FROM base.edges e WHERE e.id > ? AND e.id <= ?
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_edge m WHERE m.base_id = e.id)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.source)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.target)
          AND NOT EXISTS (SELECT 1 FROM temp.dependency_withdrawn_edge w WHERE w.id = -e.id)
          ORDER BY e.id`)
          .iterate(synthesis?.after ?? 0, synthesis?.through ?? 0);
        try {
          for (const edge of db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM main.${DEPENDENCY_STAGE_EDGES}
            WHERE id > ? ORDER BY id`).iterate(stagedBefore)) {
            requirePatch(JSON.stringify(edge) === JSON.stringify(inherited.next().value), 'changed-derived-edge-output');
          }
          requirePatch(inherited.next().done, 'changed-derived-edge-output');
        } finally { inherited.return?.(); }
        // Keep the inherited IDs, including their effective overlay ordinals.
        db.prepare(`DELETE FROM main.${DEPENDENCY_STAGE_EDGES} WHERE id > ?`).run(stagedBefore);
        synthesizing = false;
        synthesisVisible = synthesisStep.registry;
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
    for (const table of ['files', 'nodes', 'edges', 'unresolved_refs']) {
      const fields = columns(db, table === 'edges' ? DEPENDENCY_STAGE_EDGES : table).join(', ');
      const pending = table === 'unresolved_refs' && (phase === 'raw' || phase === 'post-extract');
      const source = pending ? phase === 'raw' && db.prepare(`SELECT 1 FROM temp.sqlite_schema
        WHERE name = 'dependency_extraction_refs'`).get() ? 'temp.dependency_extraction_refs' : 'temp.dependency_raw_refs' :
        table === 'nodes' && phase === 'raw' ? 'temp.dependency_raw_nodes' : `temp.${table}`;
      db.exec(`CREATE TABLE checkpoint.${table} AS SELECT ${fields} FROM ${source}`);
    }
    materializeReplayLogicalOrderCheckpoint(db);
    // The raw checkpoint must undo changes later passes made to member lists.
    const memberRows = phase === 'raw' ? `
      SELECT m.owner, m.lines, m.names
      FROM (${baseRawRows(db, 'object_members')}) m JOIN checkpoint.nodes n ON n.id = m.owner
      WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = n.file_path)
        AND NOT EXISTS (SELECT 1 FROM temp.dependency_touched_file p WHERE p.path = n.file_path)
      UNION ALL
      SELECT m.owner, m.lines, m.names
      FROM prior_overlay.raw_object_members m JOIN prior_overlay.raw_nodes n ON n.id = m.owner
      WHERE NOT EXISTS (SELECT 1 FROM temp.dependency_touched_file p WHERE p.path = n.file_path)
      UNION ALL SELECT owner, lines, names FROM main.raw_object_members`
      : 'SELECT owner, lines, names FROM temp.object_members';
    materializeCheckpointSearch(db, memberRows, true);
  } finally { db.exec('DETACH DATABASE checkpoint'); }
}
