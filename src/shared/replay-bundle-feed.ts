import { referenceNameTail } from '../db/reference-tail';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import type { RawReference } from './replay-reference-bundles';
import { requirePatch } from './replay-patch-storage';
import {
  REFERENCE_FIELDS, referenceFromRow, type ReplayReferenceFeed, type ReplayReferenceWrites,
} from './replay-references';
import type { ReferencePhase } from './resolution-producers';

export interface RankedReference {
  row: RawReference;
  phase: ReferencePhase;
  batch: number;
  rawOrdinal: number;
}

export interface BundleFeedHooks {
  settle(phase: ReferencePhase, batch: number, edges: readonly Edge[]): void;
  afterBatch(batch: number): void;
  linked(): void;
  afterDeferred: NonNullable<ReplayReferenceFeed['afterDeferred']>;
  settleSynthesis?: ReplayReferenceFeed['settleSynthesis'];
}

/** Present the affected inputs in the fresh batch order while retaining their storage keys. */
export function bundleReferenceFeed(
  db: SqliteDatabase, ranked: readonly RankedReference[], writes: ReplayReferenceWrites, hooks: BundleFeedHooks,
): ReplayReferenceFeed {
  type Batch = { index: number; rows: RankedReference[] };
  const batches: Record<ReferencePhase, Batch[]> = { prerequisite: [], dependent: [] };
  const payloads = new Map<number, RawReference>();
  for (const ref of [...ranked].sort((left, right) => left.batch - right.batch || left.rawOrdinal - right.rawOrdinal)) {
    requirePatch(ref.row.id > 0 && !payloads.has(ref.row.id), 'invalid-bundle-reference-producer');
    payloads.set(ref.row.id, ref.row);
    const list = batches[ref.phase];
    const previous = list.at(-1);
    if (previous?.index === ref.batch) previous.rows.push(ref);
    else list.push({ index: ref.batch, rows: [ref] });
  }
  const positions: Record<ReferencePhase, number> = { prerequisite: 0, dependent: 0 };
  let active: { phase: ReferencePhase; batch: number } | undefined;
  let linked = false;
  const named = db.prepare('SELECT 1 FROM temp.nodes WHERE name = ? LIMIT 1');
  const insertFailure = db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const fields = REFERENCE_FIELDS.split(', ');
  const readWindow: NonNullable<ReplayReferenceFeed['readWindow']> = (after, _limit, prerequisites) => {
    const phase = prerequisites ? 'prerequisite' : 'dependent';
    const position = positions[phase];
    requirePatch(!active && after === position, 'invalid-bundle-reference-cursor');
    const batch = batches[phase][position];
    if (!batch) {
      if (!prerequisites && !linked) {
        linked = true;
        hooks.linked();
      }
      return { rows: [], groups: [], population: 0, cursor: after };
    }
    active = { phase, batch: batch.index };
    positions[phase]++;
    return { rows: batch.rows.map(ref => referenceFromRow(ref.row)), groups: [],
      population: batch.rows.length, cursor: position + 1, batch: batch.index };
  };
  return {
    total: ranked.length,
    writes,
    readWindow,
    read: (after, limit, prerequisites) => readWindow(after, limit, prerequisites).rows,
    hasNodeName: name => named.get(name) !== undefined,
    phaseBarrier: {
      beforeLink(phase, edges) {
        requirePatch(active?.phase === phase, 'invalid-bundle-reference-barrier');
        hooks.settle(phase, active.batch, edges);
        return false;
      },
      afterLink(phase) {
        requirePatch(active?.phase === phase, 'invalid-bundle-reference-barrier');
        hooks.afterBatch(active.batch);
        active = undefined;
      },
    },
    afterDeferred: hooks.afterDeferred,
    settleSynthesis: hooks.settleSynthesis,
    persist(unresolved, deferredIds) {
      const inserted = db.transaction(() => {
        let count = 0;
        for (const ref of unresolved) {
          const id = ref.rowId;
          const row = id === undefined ? undefined : payloads.get(id);
          requirePatch(row && id !== undefined, 'missing-bundle-reference-payload');
          const tail = ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind);
          count += insertFailure.run(id, ...fields.map(field => row[field]), deferredIds.has(id) ? 'pending' : 'failed', tail).changes;
        }
        return count;
      })();
      writes.inserted += inserted;
      return inserted;
    },
  };
}
