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
    CREATE TEMP TABLE dependency_old_attempt_edge (raw_id INTEGER, phase TEXT, attempt INTEGER, id INTEGER,
      PRIMARY KEY (raw_id, phase, attempt)) WITHOUT ROWID;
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
  const rawGrowth = growsRawEdgePopulation(db, files);
  const priorOrder = overlaySpacedEdgeOrder(db, 'prior_overlay', rawGrowth);
  let spacing = priorOrder.spacing;
  const order = spacing === 1 ? {
    ...priorOrder,
    visibleId: (id: string) => `((${id}) * dependency_edge_order_spacing())`,
    localId: (id: string) => `(coalesce(o.visible_id, ${id}) * dependency_edge_order_spacing())`,
  } : priorOrder;
  if (spacing === 1) registerReplayFunction(db, 'dependency_edge_order_spacing', () => spacing);
  proofStart(undefined, { ordinalSpacing: spacing, touchedFiles: files.length, rawGrowth: Number(rawGrowth) });
  const visibleId = (id: string) => `CASE WHEN ${id} < 0
    THEN ${order.visibleId(baseOrder.visibleId(`-${id}`))} ELSE ${order.localId(id)} END`;
  // A free physical row ID and a visible ordinal after inherited edges are
  // independent. The visible ordinal reserves space between raw positions.
  const limits = db.prepare(`SELECT max(coalesce((SELECT max(id) FROM base.edges), 0),
    coalesce((SELECT max(id) FROM prior_overlay.edges), 0), coalesce((SELECT max(id) FROM main.edges), 0)) AS floor,
    max(coalesce((SELECT -min(visible_id) FROM prior_overlay.overlay_edge_ordinal), 0), ${baseOrder.maxOrdinal}) AS retained,
    ${order.maxLocalOrdinal} AS spaced`).get();
  const floor = Number(limits.floor);
  const orderFloor = () => Math.max(Math.max(floor, limits.retained) * spacing, limits.spaced);
  requirePatch(Number.isSafeInteger(orderFloor()), 'unproved-edge-ordinal-space');
  registerReplayFunction(db, 'dependency_edge_order_floor', orderFloor);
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
  let linked = false;
  registerReplayFunction(db, 'dependency_linked', () => Number(linked));
  const schedule = readBaseDependencySchedule(db);
  const retainsBaseDeferred = schedule?.version === 2;
  const retainsPriorDeferred = !!db.prepare('SELECT 1 FROM prior_overlay.sqlite_schema WHERE name = ?').get(DEFERRED_PRODUCERS);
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
  if (retainsBaseDeferred || retainsPriorDeferred) registerReplayFunction(db, 'dependency_deferred_step', () => deferredStep);
  const pending = (phase: string) => `CASE ${phase} WHEN 'conformance' THEN 1 WHEN 'this-member' THEN 2 END
    > dependency_deferred_step()`;
  const deferBaseEdge = retainsBaseDeferred ? `AND (e.id > 0 OR dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM base.resolution_edge_admission a INDEXED BY resolution_admission_edge
    WHERE a.edge_id = -e.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted' AND ${pending('a.phase')}))` : '';
  const deferPriorEdge = retainsPriorDeferred ? `AND (e.id < 0 OR dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM prior_overlay.resolution_edge_attempts a INDEXED BY resolution_attempts_identity
    WHERE a.source = e.source AND a.target = e.target AND a.kind = e.kind
      AND ifnull(a.line, -1) = ifnull(e.line, -1) AND ifnull(a.col, -1) = ifnull(e.col, -1)
      AND a.inserted = 1 AND ${pending('a.phase')}))` : '';
  const deferBaseFailure = retainsBaseDeferred ? `AND (dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM base.${DEFERRED_PRODUCERS} d WHERE d.raw_id = r.id AND ${pending('d.phase')}))` : '';
  const deferPriorFailure = retainsPriorDeferred ? `AND (dependency_deferred_step() = 2 OR NOT EXISTS (
    SELECT 1 FROM prior_overlay.${DEFERRED_PRODUCERS} d WHERE d.raw_id = r.id AND ${pending('d.phase')}))` : '';
  const pendingFields = 'r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.candidates, r.file_path, r.language';
  const selected = 'AND NOT EXISTS (SELECT 1 FROM dependency_selected_ref s WHERE s.id = d.raw_id)';
  const basePending = retainsBaseDeferred ? `UNION ALL SELECT -d.raw_id, ${pendingFields}, r.status, r.name_tail
    FROM base.${DEFERRED_PRODUCERS} d CROSS JOIN base.raw_unresolved_refs r ON r.rowid = d.raw_id
    WHERE dependency_deferred_step() < 2 AND ${pending('d.phase')} ${selected}
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.resolution_reference_producers p WHERE p.raw_id = d.raw_id)` : '';
  const priorPending = retainsPriorDeferred ? `UNION ALL SELECT d.raw_id, ${pendingFields}, r.status, r.name_tail
    FROM prior_overlay.${DEFERRED_PRODUCERS} d CROSS JOIN temp.dependency_raw_refs r ON r.id = d.raw_id
    WHERE dependency_deferred_step() < 2 AND ${pending('d.phase')} ${selected}` : '';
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
      UNION ALL SELECT coalesce(o.visible_id, -(dependency_edge_order_floor() + e.id - ${floor})), ${edgeFields('e')}
      FROM main.${DEPENDENCY_STAGE_EDGES} e LEFT JOIN temp.dependency_linked_edge_ordinal o ON o.edge_id = e.id
      WHERE dependency_linked() ${newPrerequisites}
      UNION ALL SELECT ${visibleId('e.id')}, ${edgeFields('e')}
      FROM dependency_old_edges e LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = e.id
        ${order.localJoin('e.id')}
      WHERE (dependency_linked() ${priorPrerequisites})
        AND NOT EXISTS (SELECT 1 FROM dependency_withdrawn_edge w WHERE w.id = e.id)
        ${deferBaseEdge} ${deferPriorEdge} ${hideSynthesis};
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
          ${deferPriorFailure}
      UNION ALL SELECT -r.id, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.candidates,
        r.file_path, r.language, r.status, r.name_tail FROM base.unresolved_refs r
        WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_ref m WHERE m.base_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = r.from_node_id)
          AND NOT EXISTS (SELECT 1 FROM dependency_selected_ref s WHERE s.id = r.id)
          ${deferBaseFailure}
      ${basePending} ${priorPending};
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
  const withdraw = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_edge VALUES (?)');
  const attemptPhases = ['prerequisite', 'dependent', 'conformance', 'this-member'] as const;
  type AttemptPhase = typeof attemptPhases[number];
  type Position = { phase: AttemptPhase; batch: number; raw_id: number };
  type SeekAnchor = (phase: AttemptPhase, batch: number, raw: number) => number | undefined;
  type SynthesisBounds = { first: number; last: number };
  type Anchor = Position & { ordinal: number };
  let previousProjected = 0;
  let rawEnd: number | undefined;
  const canonical = (left: Position, right: Position) => left.batch - right.batch || left.raw_id - right.raw_id;
  // The predecessor's positions are valid bounds even where a selected
  // producer is withdrawn. Overlay receipts take precedence over base slots.
  const prepareAnchor = (before: boolean): SeekAnchor => {
    const compare = before ? '<' : '>';
    const sort = before ? 'DESC' : 'ASC';
    const range = `a.phase = ? AND (a.batch, a.raw_id) ${compare} (?, ?)
      ORDER BY a.batch ${sort}, a.raw_id ${sort}, a.attempt ${sort} LIMIT 1`;
    const base = db.prepare(`SELECT a.batch, a.raw_id, abs(${order.visibleId(baseOrder.visibleId('a.edge_id'))}) AS ordinal
      FROM base.resolution_edge_admission a INDEXED BY resolution_admission_dependency_input
      WHERE a.outcome = 'inserted'
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.resolution_reference_producers p WHERE p.raw_id = a.raw_id)
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_edge m WHERE m.base_id = a.edge_id)
        AND ${range}`);
    const overlay = db.prepare(`SELECT a.batch, a.raw_id, abs(${visibleId('e.id')}) AS ordinal
      FROM prior_overlay.resolution_edge_attempts a INDEXED BY dependency_overlay_attempt_schedule
      CROSS JOIN temp.dependency_old_edges e ON e.source = a.source AND e.target = a.target AND e.kind = a.kind
        AND ifnull(e.line, -1) = ifnull(a.line, -1) AND ifnull(e.col, -1) = ifnull(a.col, -1)
      LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = e.id ${order.localJoin('e.id')}
      WHERE ${retainsPriorDeferred ? 'a.inserted = 1 AND ' : ''}${range}`);
    return (phase: AttemptPhase, batch: number, raw: number): number | undefined => {
      const inherited = base.get(phase, batch, raw) as Anchor | undefined;
      const replaced = overlay.get(phase, batch, raw) as Anchor | undefined;
      if (!inherited || !replaced) return (replaced ?? inherited)?.ordinal;
      return canonical(replaced, inherited) * (before ? -1 : 1) < 0 ? replaced.ordinal : inherited.ordinal;
    };
  };
  let anchors: { before: SeekAnchor; after: SeekAnchor } | undefined;
  const synthesisBounds = (): SynthesisBounds | undefined => {
    if (!synthesis || synthesis.through <= synthesis.after) return undefined;
    const bounds = db.prepare(`SELECT abs(${order.visibleId(baseOrder.visibleId('bounds.first'))}) AS first,
      abs(${order.visibleId(baseOrder.visibleId('bounds.last'))}) AS last FROM (
        SELECT min(id) AS first, max(id) AS last FROM base.edges WHERE id > ? AND id <= ?
      ) bounds`).get(synthesis.after, synthesis.through);
    requirePatch(bounds?.first > 0 && bounds.last >= bounds.first, 'missing-synthesis-edge-order');
    return { first: bounds.first, last: bounds.last };
  };
  let derived: SynthesisBounds | undefined;
  function attemptBound(position: Position, before: boolean): number {
    anchors ??= { before: prepareAnchor(true), after: prepareAnchor(false) };
    const seek = before ? anchors.before : anchors.after;
    const same = seek(position.phase, position.batch, position.raw_id);
    if (same !== undefined) return same;
    const index = attemptPhases.indexOf(position.phase);
    for (let i = index; before ? i >= 0 : i < attemptPhases.length; i += before ? -1 : 1) {
      if (i !== index) {
        const adjacent = seek(attemptPhases[i]!, before ? Number.MAX_SAFE_INTEGER : -1, 0);
        if (adjacent !== undefined) return adjacent;
      }
      if (i === (before ? 2 : 1) && derived) return before ? derived.last : derived.first;
    }
    if (!before) return orderFloor() + spacing;
    return rawEnd ??= db.prepare('SELECT coalesce(max(abs(id)), 0) AS last FROM temp.dependency_raw_edges').get().last;
  }
  function projectAttempts(phase: AttemptPhase): void {
    const finish = startSharedPhase('reference-edge-publication-order');
    const read = db.prepare(`WITH current AS (
        SELECT a.*, row_number() OVER (PARTITION BY raw_id ORDER BY attempt) AS rank
        FROM main.resolution_edge_attempts a WHERE a.inserted = 1 AND a.phase = @phase
      ), predecessor AS (
        SELECT a.*, row_number() OVER (PARTITION BY raw_id ORDER BY attempt) AS rank
        FROM temp.dependency_old_attempt_edge a WHERE a.phase = @phase
      )
      SELECT c.batch, c.raw_id, e.id, p.id AS old_id, abs(${visibleId('p.id')}) AS ordinal
      FROM current c LEFT JOIN predecessor p USING (raw_id, rank)
      LEFT JOIN main.${DEPENDENCY_STAGE_EDGES} e ON e.source = c.source AND e.target = c.target
        AND e.kind = c.kind AND ifnull(e.line, -1) = ifnull(c.line, -1) AND ifnull(e.col, -1) = ifnull(c.col, -1)
      LEFT JOIN prior_overlay.overlay_edge_ordinal o ON o.edge_id = p.id ${order.localJoin('p.id')}
      ORDER BY c.batch, c.raw_id, c.attempt`);
    type OrderedAttempt = Position & { id: number; old_id: number | null; ordinal: number };
    let rows = read.all({ phase }) as OrderedAttempt[];
    if (spacing === 1 && rows.some(row => row.old_id === null)) {
      // A phase transition may need a new slot even when extraction did not grow.
      spacing = overlaySpacedEdgeOrder(db, 'prior_overlay', true).spacing;
      requirePatch(Number.isSafeInteger(orderFloor()), 'unproved-edge-ordinal-space');
      db.prepare('UPDATE temp.dependency_linked_edge_ordinal SET visible_id = visible_id * ?').run(spacing);
      previousProjected *= spacing;
      rows = read.all({ phase }) as OrderedAttempt[];
    }
    const project = db.prepare('INSERT INTO temp.dependency_linked_edge_ordinal VALUES (?, ?, ?)');
    let added = 0;
    let contacts = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.old_id !== null) {
        requirePatch(row.id && Number.isSafeInteger(row.ordinal) && row.ordinal > previousProjected, 'unproved-reference-edge-order');
        project.run(row.id, row.old_id, -row.ordinal);
        previousProjected = row.ordinal;
        continue;
      }
      let end = i + 1;
      while (end < rows.length && canonical(row, rows[end]!) === 0 && rows[end]!.old_id === null) end++;
      derived ??= synthesisBounds();
      const position = { phase, batch: row.batch, raw_id: row.raw_id };
      const left = Math.max(previousProjected, attemptBound(position, true));
      const right = attemptBound(position, false);
      contacts += 2;
      const step = Math.floor((right - left) / (end - i + 1));
      requirePatch(step > 0 && Number.isSafeInteger(right), 'unproved-reference-edge-order-gap');
      for (let j = i; j < end; j++) {
        const next = rows[j]!;
        requirePatch(next.id, 'missing-staged-reference-edge');
        previousProjected = left + step * (j - i + 1);
        project.run(next.id, 0, -previousProjected);
        added++;
      }
      i = end - 1;
    }
    finish(undefined, { admittedAttempts: rows.length, addedAttemptOrderSlots: added, attemptOrderBoundSeeks: contacts });
  }
  let firstNonRaw: number | undefined;
  replaceRawEdges(db, files, sourcePaths, basalRawEdges, visibleId('e.id'), order.localJoin('e.id'), floor, spacing, () => {
    derived ??= synthesisBounds();
    return firstNonRaw ??= attemptBound({ phase: 'prerequisite', batch: -1, raw_id: 0 }, false);
  });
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
  return {
    get spacedOrdinals() { return spacing > 1; },
    select(previous, slots) {
      const putSlot = db.prepare('INSERT INTO temp.dependency_aligned_ref VALUES (?, ?)');
      for (const slot of slots) putSlot.run(slot.rawId, slot.extractedId);
      const putRef = db.prepare('INSERT INTO temp.dependency_selected_ref VALUES (?)');
      const effective = db.prepare(`SELECT id FROM dependency_old_edges WHERE source = ? AND target = ? AND kind = ?
        AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`);
      const record = db.prepare('INSERT INTO temp.dependency_old_attempt_edge VALUES (?, ?, ?, ?)');
      for (const [id, producer] of previous) {
        putRef.run(id);
        for (const row of producer.attempts) {
          const oldEdge = effective.get(row.source, row.target, row.kind, row.line ?? -1, row.column ?? -1);
          requirePatch(oldEdge, 'missing-predecessor-attempt-edge');
          requirePatch(withdraw.run(oldEdge.id).changes === 1, 'competing-predecessor-attempt-edge');
          record.run(id, row.phase, row.attempt, oldEdge.id);
        }
      }
    },
    linked() {
      projectAttempts('prerequisite');
      projectAttempts('dependent');
      linked = true;
    },
    afterBatch(batch) {
      completedBatches = batch + 1;
    },
    afterDeferred(phase) {
      projectAttempts(phase);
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
