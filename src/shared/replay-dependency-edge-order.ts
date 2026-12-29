import type { SqliteDatabase } from '../db/sqlite-adapter';
import { OVERLAY_EDGE_ORDINAL } from './attachment';
import { startSharedPhase } from './phases';
import { baseRawRows, columns } from './replay-facts';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { PATCH_EDGE_FIELDS, requirePatch } from './replay-patch-storage';

const NODE_POSITION_FIELDS = new Set(['raw_order', 'id', 'updated_at', 'start_line', 'end_line', 'start_column', 'end_column']);
const edgeFields = PATCH_EDGE_FIELDS.split(', ');

function declarationCorrespondence(previous: Record<string, unknown>[], fresh: Record<string, unknown>[],
  identityFields: readonly string[]): Map<unknown, unknown> {
  const unique = (nodes: Record<string, unknown>[]) => {
    const byIdentity = new Map<string, Record<string, unknown> | undefined>();
    for (const node of nodes) {
      const key = JSON.stringify(identityFields.map(field => node[field]));
      byIdentity.set(key, byIdentity.has(key) ? undefined : node);
    }
    return byIdentity;
  };
  const candidates = unique(fresh);
  const correspondence = new Map<unknown, unknown>();
  for (const [identity, node] of unique(previous)) {
    const replacement = candidates.get(identity);
    if (node && replacement) correspondence.set(node.id, replacement.id);
  }
  return correspondence;
}

function differentRows(previous: Record<string, unknown>[], fresh: Record<string, unknown>[],
  correspondence?: ReadonlyMap<unknown, unknown>): number {
  const count = new Map<string, number>();
  const fields = correspondence ? edgeFields.filter(field => field !== 'line' && field !== 'col') : edgeFields;
  const payload = (row: Record<string, unknown>, old: boolean) => JSON.stringify(fields
    .map(field => old && correspondence && (field === 'source' || field === 'target')
      ? correspondence.get(row[field]) ?? [row[field]] : row[field]));
  for (const row of previous) {
    const key = payload(row, true);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  for (const row of fresh) {
    const key = payload(row, false);
    count.set(key, (count.get(key) ?? 0) - 1);
  }
  let different = 0;
  for (const delta of count.values()) different += Math.abs(delta);
  return different;
}

/** Reserve ordinal space only when a touched file needs new raw positions. */
export function growsRawEdgePopulation(db: SqliteDatabase, files: readonly string[]): boolean {
  if (!files.length) return false;
  const read = db.prepare(`SELECT
    (SELECT count(*) FROM main.raw_edges WHERE id > m.edges_after AND id <= m.edges_through) >
    CASE WHEN p.path IS NULL THEN
      (SELECT coalesce(sum(population), 0) FROM base.raw_edge_groups WHERE file_path = m.path)
    ELSE
      (SELECT count(*) FROM prior_overlay.raw_edges WHERE id > p.edges_after AND id <= p.edges_through)
    END AS grows
    FROM main.${EXTRACTION_RECEIPT} m LEFT JOIN prior_overlay.${EXTRACTION_RECEIPT} p ON p.path = m.path
    WHERE m.path = ?`);
  return files.some(file => read.get(file)?.grows === 1);
}

/** Project touched extraction rows into the predecessor's visible edge sequence. */
export function replaceRawEdges(db: SqliteDatabase, files: readonly string[], sourcePaths: readonly string[],
  basalRawEdges: string, previousVisibleId: string, localJoin: string, floor: number, spacing: number,
  firstNonRawOrdinal: () => number) {
  if (files.length === 0) return;
  const finish = startSharedPhase('raw-edge-proof-and-order');
  const counts = {
    oldRawEdges: 0, freshRawEdges: 0, oldRawNodes: 0, freshRawNodes: 0, pairedDeclarations: 0,
    rawPayloadChanges: 0, rawSemanticChanges: 0, addedOrderSlots: 0, anchorFileSeeks: 0, tailOrderSeeks: 0,
  };
  const withdraw = db.prepare('INSERT INTO temp.dependency_withdrawn_edge VALUES (?)');
  const project = db.prepare('INSERT INTO temp.dependency_linked_edge_ordinal VALUES (?, ?, ?)');
  const effective = db.prepare(`SELECT e.id, ${previousVisibleId} AS visible_id
    FROM dependency_old_edges e LEFT JOIN prior_overlay.${OVERLAY_EDGE_ORDINAL} o ON o.edge_id = e.id
    ${localJoin}
    WHERE e.source = @source AND e.target = @target AND e.kind = @kind
      AND ifnull(e.line, -1) = ifnull(@line, -1) AND ifnull(e.col, -1) = ifnull(@col, -1)
      AND e.provenance IS @provenance AND e.metadata IS @metadata LIMIT 2`);
  const readMatch = (raw: Record<string, unknown>) => {
    const matches = effective.all(raw);
    const match = matches[0];
    requirePatch(matches.length === 1 && match && Number.isSafeInteger(match.visible_id), 'unproved-predecessor-raw-edge');
    return { id: Number(match.id), ordinal: Math.abs(match.visible_id) };
  };
  const baseGroups = db.prepare(`SELECT first_id, last_id, population FROM base.raw_edge_groups
    WHERE file_path = ? ORDER BY first_id`);
  const baseBoundary = (descending: boolean) => db.prepare(`SELECT first_id, last_id FROM base.raw_edge_groups
    WHERE file_path = ? ORDER BY first_id ${descending ? 'DESC' : 'ASC'} LIMIT 1`);
  const baseFirst = baseBoundary(false);
  const baseLast = baseBoundary(true);
  const baseEdges = db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM (${basalRawEdges})
    WHERE id BETWEEN ? AND ? ORDER BY raw_order`);
  const readBounds = (schema: 'main' | 'prior_overlay') => db.prepare(`SELECT edges_after, edges_through,
    nodes_after, nodes_through FROM ${schema}.${EXTRACTION_RECEIPT} WHERE path = ?`);
  const newBounds = readBounds('main');
  const priorBounds = readBounds('prior_overlay');
  const priorMasked = db.prepare('SELECT 1 FROM prior_overlay.mask_path WHERE path = ?');
  const bounds = (file: string) => {
    const prior = priorBounds.get(file);
    requirePatch(prior || !priorMasked.get(file), 'missing-raw-edge-receipt');
    return prior;
  };
  const previousEdges = db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM prior_overlay.raw_edges
    WHERE id > ? AND id <= ? ORDER BY id`);
  const priorBoundary = (descending: boolean) => db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM prior_overlay.raw_edges
    WHERE id > ? AND id <= ? ORDER BY id ${descending ? 'DESC' : 'ASC'} LIMIT 1`);
  const priorFirst = priorBoundary(false);
  const priorLast = priorBoundary(true);
  const nextEdges = db.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM main.raw_edges WHERE id > ? AND id <= ? ORDER BY id`);
  const identityFields = columns(db, 'raw_nodes').filter(field => !NODE_POSITION_FIELDS.has(field));
  const nodeFields = ['id', ...identityFields].join(', ');
  const previousBaseNodes = db.prepare(`SELECT ${nodeFields} FROM (${baseRawRows(db, 'nodes')}) WHERE file_path = ?`);
  const receiptNodes = (schema: 'main' | 'prior_overlay') => db.prepare(`SELECT ${nodeFields} FROM ${schema}.raw_nodes
    WHERE raw_order > ? AND raw_order <= ?`);
  const previousNodes = receiptNodes('prior_overlay');
  const nextNodes = receiptNodes('main');
  let sourcePositions: Map<string, number> | undefined;
  const neighboringOrdinal = (file: string, direction: -1 | 1): number | undefined => {
    const previous = direction < 0;
    sourcePositions ??= new Map(sourcePaths.map((path, position) => [path, position]));
    const position = sourcePositions.get(file);
    requirePatch(position !== undefined, 'missing-raw-edge-file-order');
    for (let index = position + direction; index >= 0 && index < sourcePaths.length; index += direction) {
      counts.anchorFileSeeks++;
      const path = sourcePaths[index]!;
      const prior = bounds(path);
      if (prior) {
        if (prior.edges_after === prior.edges_through) continue;
        const row = (previous ? priorLast : priorFirst).get(prior.edges_after, prior.edges_through);
        requirePatch(row, 'missing-raw-edge-receipt');
        return readMatch(row).ordinal;
      }
      const group = (previous ? baseLast : baseFirst).get(path);
      if (!group) continue;
      const id = previous ? group.last_id : group.first_id;
      const row = baseEdges.get(id, id);
      requirePatch(row, 'missing-raw-edge-receipt');
      return readMatch(row).ordinal;
    }
    return undefined;
  };
  let lastFreshOrdinal = 0;
  let lastOrdinal = 0;
  for (const file of files) {
    const prior = bounds(file);
    const current = newBounds.get(file);
    requirePatch(current, 'missing-raw-edge-receipt');
    const groups = prior ? [] : baseGroups.all(file);
    const oldRows = prior ? previousEdges.all(prior.edges_after, prior.edges_through) : groups.flatMap(group => {
      const raw = baseEdges.all(group.first_id, group.last_id);
      requirePatch(raw.length === group.population, 'missing-raw-edge-receipt');
      return raw;
    });
    const nextRows = nextEdges.all(current.edges_after, current.edges_through);
    counts.oldRawEdges += oldRows.length;
    counts.freshRawEdges += nextRows.length;
    const changed = differentRows(oldRows, nextRows);
    counts.rawPayloadChanges += changed;
    if (changed) {
      const oldNodes = prior ? previousNodes.all(prior.nodes_after, prior.nodes_through) : previousBaseNodes.all(file);
      const freshNodes = nextNodes.all(current.nodes_after, current.nodes_through);
      counts.oldRawNodes += oldNodes.length;
      counts.freshRawNodes += freshNodes.length;
      // Only uniquely matching extractor rows contribute to the semantic count.
      // Publication and collision checks still use the fresh physical IDs.
      const correspondence = declarationCorrespondence(oldNodes, freshNodes, identityFields);
      counts.pairedDeclarations += correspondence.size;
      counts.rawSemanticChanges += differentRows(oldRows, nextRows, correspondence);
    }
    const oldSlots = oldRows.map(raw => {
      const slot = readMatch(raw);
      requirePatch(slot.ordinal > lastOrdinal, 'unproved-raw-edge-order');
      withdraw.run(slot.id);
      lastOrdinal = slot.ordinal;
      return slot;
    });
    const added = nextRows.length - oldSlots.length;
    let anchor = 0;
    let step = 0;
    if (added > 0) {
      const previous = oldSlots.at(-1)?.ordinal ?? neighboringOrdinal(file, -1) ?? 0;
      anchor = Math.max(previous, lastFreshOrdinal);
      let next = neighboringOrdinal(file, 1);
      if (next === undefined) {
        // A reference added by an older overlay may already occupy this gap.
        counts.tailOrderSeeks++;
        next = Math.min((Math.floor(anchor / spacing) + 1) * spacing, firstNonRawOrdinal());
      }
      step = Math.floor((next - anchor) / (added + 1));
      requirePatch(groups.length <= 1 && step >= 1, 'unproved-raw-edge-order');
      counts.addedOrderSlots += added;
    }
    for (const [index, edge] of nextRows.entries()) {
      const old = oldSlots[index];
      const ordinal = old?.ordinal ?? anchor + step * (index - oldSlots.length + 1);
      requirePatch(Number.isSafeInteger(ordinal) && ordinal > lastFreshOrdinal && Number.isSafeInteger(edge.id + floor),
        'unproved-raw-edge-order');
      project.run(edge.id + floor, old?.id ?? 0, -ordinal);
      lastFreshOrdinal = ordinal;
    }
  }
  finish(undefined, counts);
}
