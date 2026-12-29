import type { SqliteDatabase } from '../db/sqlite-adapter';
import { createOverlayReferenceTables, hasOverlayReferenceProof, OverlayReferenceCapture, overlayReferenceContacts,
  seekOverlayReferenceProducers } from './overlay-reference-dependencies';
import { ReferenceWitnesses } from './reference-witnesses';
import type { PriorInputDiscovery } from './replay-affected-references';
import { DEPENDENCY_FILES } from './replay-dependency-schedule';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import type { ReplayWork } from './replay-facts';
import { type PatchRows, requirePatch } from './replay-patch-storage';

interface GoSlot {
  path: string;
  ordinal: number;
  local: boolean;
}

/** Keep the older Go lookup in sync with the same slots the dependency feed settles. */
export function stageGoReferenceReceipts(db: SqliteDatabase, selected: readonly number[], discovery: PriorInputDiscovery,
  work: ReplayWork, hasPrior: boolean): { witnesses: ReferenceWitnesses; seal(): (rows: PatchRows) => void } | undefined {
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
    const affected = seekOverlayReferenceProducers(db, overlayReferenceContacts(db, discovery.paths, true), 'prior_overlay');
    work.overlayAffectedReferences = { postingsVisited: affected.postingsVisited, producers: affected.producers.length,
      pathsCompared: discovery.comparisons, pathsVisited: discovery.paths.length, fallback: affected.fallback };
    if (affected.producers.length) {
      const start = db.prepare(`SELECT first_raw FROM base.${DEPENDENCY_FILES} WHERE path = ?`);
      for (const { identity } of affected.producers) {
        const rawId = identity.origin === 'base' ? identity.rawId :
          Number(start.get(identity.path)?.first_raw) + identity.ordinal - 1;
        requirePatch(slots.has(rawId), 'unproved-go-receipt-selection');
      }
    }
  }
  if (slots.size === 0) return undefined;
  if (hasPrior) {
    const { count } = db.prepare(`SELECT count(*) AS count FROM prior_overlay.sqlite_schema
      WHERE type = 'table' AND name IN ('overlay_reference_proof', 'overlay_reference_producers', 'overlay_reference_posting')`).get();
    requirePatch(count === 0 || priorProof, 'unproved-go-receipt-storage');
  }
  const capture = new OverlayReferenceCapture(db, ref => {
    if (ref.rowId === undefined) return undefined;
    const slot = slots.get(ref.rowId);
    return slot && { path: slot.path, rawId: ref.rowId, local: slot.local,
      ...(slot.local ? { localOrdinal: slot.ordinal } : {}) };
  });
  const witnesses = new ReferenceWitnesses(db, 'reuse', undefined, false, capture);
  return {
    witnesses,
    seal() {
      const postings = db.prepare('SELECT kind, key FROM main.overlay_reference_posting WHERE producer_id = ?');
      const captured = db.prepare('SELECT * FROM main.overlay_reference_producers ORDER BY id').all()
        .map(({ id, ...producer }) => ({ producer, postings: postings.all(id) }));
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
        for (const { producer, postings: contacts } of captured) {
          const { lastInsertRowid, changes } = rows.db.prepare(`INSERT INTO main.overlay_reference_producers
            (path, base_raw_id, extraction_ordinal, target_node_id, carry_checks) VALUES (?, ?, ?, ?, ?)`).run(
            producer.path, producer.base_raw_id, producer.extraction_ordinal, producer.target_node_id, producer.carry_checks);
          rows.count('overlay_reference_producers', 'written', changes);
          for (const { kind, key } of contacts) rows.insert('overlay_reference_posting', { kind, key, producer_id: lastInsertRowid });
        }
      };
    },
  };
}
