import type { SqliteDatabase } from './sqlite-adapter';

export type ReplayEdgePosition = readonly [phase: number, position: number | string, tie: number, local: number];
type DerivedReferencePosition = readonly [anchor: number | string, position: number];

export interface ReplayLogicalOrder {
  readonly referenceOrdinal?: (visibleId: number) => number;
  readonly derivedReferences?: {
    readonly position: (visibleId: number) => DerivedReferencePosition | undefined;
    readonly rawTotal: number;
  };
  readonly edgePosition?: (visibleId: number) => ReplayEdgePosition | undefined;
}

// A standalone connection has no published replay order.
export const installedReplayOrder = new WeakMap<SqliteDatabase, ReplayLogicalOrder>();

export function replayEdgePosition(db: SqliteDatabase): ReplayLogicalOrder['edgePosition'] {
  return installedReplayOrder.get(db)?.edgePosition;
}

export function replayReferenceOrderTie(db: SqliteDatabase): string {
  return installedReplayOrder.get(db)?.referenceOrdinal
    ? ', replay_reference_is_derived(id), replay_reference_ordinal(id), replay_reference_at_cut(id)' : '';
}

export function compareReplayEdgePositions(left: ReplayEdgePosition, right: ReplayEdgePosition): number {
  const phase = left[0] - right[0];
  if (phase) return phase;
  const a = left[1], b = right[1];
  if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1;
  if (a !== b) return a < b ? -1 : 1;
  return left[2] - right[2] || left[3] - right[3];
}
