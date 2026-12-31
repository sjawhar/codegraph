import type { SqliteDatabase } from '../db/sqlite-adapter';
import { createOverlayReferenceTables, hasOverlayReferenceProof, overlayReferenceContacts,
  seekOverlayReferenceProducers } from './overlay-reference-dependencies';
import type { PriorInputDiscovery } from './replay-affected-references';
import { DEPENDENCY_FILES } from './replay-dependency-schedule';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import type { ReplayWork } from './replay-facts';
import { type PatchRows, requirePatch } from './replay-patch-storage';
import { requireIntact } from './replay-refusals';
import { DEPENDENCY_POSTINGS } from './resolution-dependencies';

interface GoSlot {
  path: string;
  ordinal: number;
  local: boolean;
}

export interface StagedGoReferenceReceipts {
  seal(): (rows: PatchRows) => void;
}

/** Keep the older Go lookup in sync with the same slots the dependency feed settles. */
export function stageGoReferenceReceipts(db: SqliteDatabase, selected: readonly number[], discovery: PriorInputDiscovery,
  work: ReplayWork, hasPrior: boolean): StagedGoReferenceReceipts | undefined {
  const readSlot = db.prepare(`SELECT b.file_path AS path, b.id - f.first_raw + 1 AS ordinal,
      coalesce(c.unresolved_refs_through - c.unresolved_refs_after,
        p.unresolved_refs_through - p.unresolved_refs_after) AS local_population
    FROM base.raw_unresolved_refs b CROSS JOIN base.${DEPENDENCY_FILES} f ON f.path = b.file_path
    LEFT JOIN main.${EXTRACTION_RECEIPT} c ON c.path = b.file_path
    LEFT JOIN prior_overlay.${EXTRACTION_RECEIPT} p ON p.path = b.file_path
    WHERE b.rowid = ? AND b.language = 'go'`);
  const slots = new Map<number, GoSlot>();
  for (const rawId of selected) {
    const slot = readSlot.get(rawId);
    if (!slot) continue;
    requirePatch(slot.ordinal > 0 && (slot.local_population === null || slot.ordinal <= slot.local_population),
      'unproved-go-receipt-slot');
    slots.set(rawId, { path: slot.path, ordinal: slot.ordinal, local: slot.local_population !== null });
  }

  const priorProof = hasPrior && hasOverlayReferenceProof(db, 'prior_overlay');
  if (priorProof) {
    // This lookup describes legacy work. The keyed feed decides which slots can change.
    const affected = seekOverlayReferenceProducers(db, overlayReferenceContacts(db, discovery.paths, true), 'prior_overlay');
    work.overlayAffectedReferences = { postingsVisited: affected.postingsVisited, producers: affected.producers.length,
      pathsCompared: discovery.comparisons, pathsVisited: discovery.paths.length, fallback: affected.fallback };
  }
  if (slots.size === 0) return undefined;
  if (hasPrior) {
    const { count } = db.prepare(`SELECT count(*) AS count FROM prior_overlay.sqlite_schema
      WHERE type = 'table' AND name IN ('overlay_reference_proof', 'overlay_reference_producers', 'overlay_reference_posting')`).get();
    requireIntact(count === 0 || priorProof, 'damaged-overlay-reference-proof');
  }
  return {
    seal() {
      // Project the selected outcomes and reads already observed by the exact feed.
      const calls = db.prepare(`SELECT p.raw_id, p.outcome FROM main.resolution_reference_producers p
        CROSS JOIN temp.dependency_raw_refs r ON r.id = p.raw_id
        WHERE r.language = 'go' AND r.reference_kind = 'calls' AND p.outcome IN ('resolved', 'failed')`);
      const attempts = db.prepare('SELECT kind, target FROM main.resolution_edge_attempts WHERE raw_id = ?');
      const results = new Map<number, string | null>();
      for (const { raw_id, outcome } of calls.iterate()) {
        if (!slots.has(raw_id)) continue;
        if (outcome === 'failed') results.set(raw_id, null);
        else {
          const edges = attempts.all(raw_id);
          if (edges.length === 1 && edges[0]!.kind === 'calls') results.set(raw_id, edges[0]!.target);
        }
      }
      const postings = new Map<number, { kind: string; key: string }[]>();
      for (const { producer, kind, key } of db.prepare(`SELECT DISTINCT producer,
        CASE WHEN kind = 'file-name' THEN 'graph-file' ELSE kind END AS kind,
        CASE WHEN kind = 'file-name' THEN json_extract(key, '$[0]') ELSE key END AS key
        FROM main.${DEPENDENCY_POSTINGS}
        WHERE kind IN ('node', 'name', 'lower-name', 'qualified', 'graph-file', 'file-name', 'source', 'ambient')`).iterate()) {
        if (!results.has(producer)) continue;
        const contacts = postings.get(producer);
        if (contacts) contacts.push({ kind, key });
        else postings.set(producer, [{ kind, key }]);
      }
      return rows => {
        if (!priorProof) createOverlayReferenceTables(rows.db);
        const stale = [...slots].flatMap(([rawId, slot]) => rows.all<{ id: number }>('overlay_reference_producers',
          `SELECT id FROM main.overlay_reference_producers
          WHERE base_raw_id = ? OR (path = ? AND extraction_ordinal = ?)`, rawId, slot.path, slot.ordinal));
        if (stale.length && !rows.db.prepare(`SELECT 1 FROM main.sqlite_schema
          WHERE type = 'index' AND name = 'overlay_reference_posting_by_producer'`).get()) {
          const { count } = rows.db.prepare('SELECT count(*) AS count FROM main.overlay_reference_posting').get();
          rows.db.exec(`CREATE INDEX main.overlay_reference_posting_by_producer ON overlay_reference_posting(producer_id)`);
          rows.count('overlay_reference_posting_by_producer', 'written', count);
        }
        for (const { id } of stale) {
          rows.run('overlay_reference_posting', `DELETE FROM main.overlay_reference_posting
            INDEXED BY overlay_reference_posting_by_producer WHERE producer_id = ?`, id);
          rows.run('overlay_reference_producers', 'DELETE FROM main.overlay_reference_producers WHERE id = ?', id);
        }
        const put = rows.db.prepare(`INSERT INTO main.overlay_reference_producers
          (path, base_raw_id, extraction_ordinal, target_node_id, carry_checks) VALUES (?, ?, ?, ?, NULL)`);
        for (const [rawId, target] of results) {
          const slot = slots.get(rawId)!;
          const { lastInsertRowid, changes } = put.run(slot.path, slot.local ? null : rawId, slot.local ? slot.ordinal : null, target);
          rows.count('overlay_reference_producers', 'written', changes);
          const contacts = postings.get(rawId) ?? [];
          if (!contacts.some(({ kind, key }) => kind === 'source' && key === slot.path)) {
            contacts.push({ kind: 'source', key: slot.path });
          }
          for (const { kind, key } of contacts) rows.insert('overlay_reference_posting', { kind, key, producer_id: lastInsertRowid });
        }
      };
    },
  };
}
