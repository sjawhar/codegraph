import { referenceNameTail } from '../db/reference-tail';
import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import type { RawReference } from './replay-reference-bundles';
import { requirePatch } from './replay-patch-storage';
import {
  REFERENCE_FIELDS, referenceFromRow, type ReplayReferenceFeed, type ReplayReferenceWrites,
} from './replay-references';
import type { ReferencePhase } from './resolution-producers';

/** A producer's place in the fresh batch order; its row is read when its batch starts. */
export interface RankedReference {
  id: number;
  phase: ReferencePhase;
  batch: number;
  rawOrdinal: number;
}

export interface BundleFeedHooks {
  /** The raw reference row of a member producer, read when its batch starts and when its failure is persisted. */
  load(id: number): RawReference;
  beforeBatch?(phase: ReferencePhase, batch: number): void;
  settle(phase: ReferencePhase, batch: number, edges: readonly Edge[]): void;
  persistDeferred?: ReplayReferenceFeed['persistDeferred'];
  settleParameterFlow?: ReplayReferenceFeed['settleParameterFlow'];
  afterBatch(phase: ReferencePhase, batch: number, rows: readonly RankedReference[]): void;
  linked(): void;
  afterDeferred: NonNullable<ReplayReferenceFeed['afterDeferred']>;
  settleSynthesis?: ReplayReferenceFeed['settleSynthesis'];
}

export interface BundleReferenceFeed extends ReplayReferenceFeed {
  add(ref: RankedReference): void;
}

/** Present the affected inputs in the fresh batch order while retaining their storage keys. */
export function bundleReferenceFeed(
  db: SqliteDatabase, ranked: Iterable<RankedReference>, writes: ReplayReferenceWrites, hooks: BundleFeedHooks,
): BundleReferenceFeed {
  type Batch = { index: number; rows: RankedReference[] };
  const batches: Record<ReferencePhase, Batch[]> = { prerequisite: [], dependent: [] };
  // Member ids only: a row is read when its batch starts, so the feed holds the rows of one batch.
  const members = new Set<number>();
  const positions: Record<ReferencePhase, number> = { prerequisite: 0, dependent: 0 };
  const completed: Record<ReferencePhase, number> = { prerequisite: -1, dependent: -1 };
  let startedDependents = false;
  const add = (ref: RankedReference) => {
    if (members.has(ref.id)) return;
    requirePatch(ref.id > 0 && ref.batch > completed[ref.phase] && !(startedDependents && ref.phase === 'prerequisite'),
      'late-bundle-reference-producer');
    members.add(ref.id);
    const list = batches[ref.phase];
    let first = positions[ref.phase];
    let last = list.length;
    while (first < last) {
      const mid = first + Math.floor((last - first) / 2);
      if (list[mid]!.index < ref.batch) first = mid + 1;
      else last = mid;
    }
    const batch = list[first];
    if (batch?.index === ref.batch) batch.rows.push(ref);
    else list.splice(first, 0, { index: ref.batch, rows: [ref] });
  };
  for (const ref of ranked) add(ref);
  let active: { phase: ReferencePhase; window: Batch } | undefined;
  let linked = false;
  const named = db.prepare('SELECT 1 FROM temp.nodes WHERE name = ? LIMIT 1');
  let folded: SqliteStatement | undefined;
  let foldedPrefix: SqliteStatement | undefined;
  const insertFailure = db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const fields = REFERENCE_FIELDS.split(', ');
  const readWindow: NonNullable<ReplayReferenceFeed['readWindow']> = (after, _limit, prerequisites) => {
    const phase = prerequisites ? 'prerequisite' : 'dependent';
    if (!prerequisites) startedDependents = true;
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
    active = { phase, window: batch };
    positions[phase]++;
    completed[phase] = batch.index;
    hooks.beforeBatch?.(phase, batch.index);
    batch.rows.sort((a, b) => a.rawOrdinal - b.rawOrdinal);
    return { rows: batch.rows.map(ref => referenceFromRow(hooks.load(ref.id))), groups: [],
      population: batch.rows.length, cursor: position + 1, batch: batch.index };
  };
  return {
    get total() { return members.size; },
    add,
    writes,
    readWindow,
    read: (after, limit, prerequisites) => readWindow(after, limit, prerequisites).rows,
    hasNodeName: name => named.get(name) !== undefined,
    hasFoldedNodeName(name) {
      // The staged view pushes lower(name) into each arm's index and applies the masks.
      const exact = folded ??= db.prepare('SELECT name FROM temp.nodes WHERE lower(name) = ? LIMIT 1');
      if (exact.get(name)?.name.toLowerCase() === name) return true;
      if (/[^\x00-\x7f]/.test(name)) return undefined;
      // The Kelvin sign is the one non-ASCII character that lowercases to ASCII.
      // Visit a possible spelling only while the view holds a matching prefix.
      const parts = name.split('k');
      if (parts.length === 1) return false;
      const pending = [{ prefix: parts[0]!, index: 1 }];
      while (pending.length) {
        const { prefix, index } = pending.pop()!;
        for (const letter of ['k', '\u212a']) {
          const key = prefix + letter + parts[index]!;
          if (index === parts.length - 1) {
            if (key !== name && exact.get(key) !== undefined) return true;
          } else {
            const seek = foldedPrefix ??= db.prepare(
              'SELECT 1 FROM temp.nodes WHERE lower(name) >= ? AND lower(name) < ? LIMIT 1',
            );
            // These prefixes use ASCII and U+212A. Incrementing the last
            // character gives the exclusive bound in SQLite's binary order.
            const end = key.slice(0, -1) + String.fromCharCode(key.charCodeAt(key.length - 1) + 1);
            if (seek.get(key, end) !== undefined) pending.push({ prefix: key, index: index + 1 });
          }
        }
      }
      return false;
    },
    phaseBarrier: {
      beforeLink(phase, edges) {
        requirePatch(active?.phase === phase, 'invalid-bundle-reference-barrier');
        hooks.settle(phase, active.window.index, edges);
        return false;
      },
      afterLink(phase) {
        requirePatch(active?.phase === phase, 'invalid-bundle-reference-barrier');
        hooks.afterBatch(phase, active.window.index, active.window.rows);
        active = undefined;
      },
    },
    afterDeferred: hooks.afterDeferred,
    persistDeferred: hooks.persistDeferred,
    settleParameterFlow: hooks.settleParameterFlow,
    settleSynthesis: hooks.settleSynthesis,
    persist(unresolved, deferredIds) {
      const inserted = db.transaction(() => {
        let count = 0;
        for (const ref of unresolved) {
          const id = ref.rowId;
          const row = id !== undefined && members.has(id) ? hooks.load(id) : undefined;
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
