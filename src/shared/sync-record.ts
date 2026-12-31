// Ruling 191a: each shared `sync` invocation keeps one record of the route it
// took and of the whole-population work it did. The timed-run gate reads the
// record (scripts/shared-graph/timed-run-gate.mjs), never phase snapshots.
//
// The counters are plain increments at the entry points of the work they
// count. A count made while no sync record is open is dropped, so indexing,
// queries and tests that never sync pay one comparison.
//
// This module is a leaf: it imports only node builtins and the refusal
// module's types, so the resolver worker thread can load it without loading
// the replay driver.

import type { IntactReason, StableReason } from './replay-refusals';

export const SYNC_RECORD_VERSION = 1;

/** One exit from the keyed route, noted by the sink that caught it. */
export type SyncExit =
  | { kind: 'edit-shape'; reason: string }
  | { kind: 'IncompatibleOrDamaged'; reason: IntactReason }
  | { kind: 'RetryOrRefuse'; reason: StableReason };

export type SyncRoute =
  | 'keyed'
  | 'unchanged'
  | `rebuild:${IntactReason}`
  | `refused:${StableReason}`
  | 'edit-shape-fallback';

export type SyncWorkCounter =
  | 'replayRuns'
  | 'exactAttempts'
  | 'resolveOneCalls'
  | 'exactReplays'
  | 'wholeGraphSynthesisCalls'
  | 'wholeProjectPythonFingerprints';

export type WholeScan = 'getAllFilePaths' | 'getAllNodeNames' | 'iterateNodeNames' | 'getAllNodes' | 'getAllFiles';

export type SyncWorkCounters = Record<SyncWorkCounter, number> & {
  wholeScansDuringResolve: Record<WholeScan, number>;
};

/** The record's in-memory state while a sync runs. */
export interface SyncRecordState {
  route: SyncRoute | null;
  /** A reason code for an exit route; null for `keyed` and `unchanged`. */
  reason: string | null;
  counters: SyncWorkCounters;
  /** Reference producers the sync visited, from the replay work counters. */
  visited: number | null;
  /** The reference population those producers were drawn from. */
  population: number | null;
}

function emptyCounters(): SyncWorkCounters {
  return {
    replayRuns: 0,
    exactAttempts: 0,
    resolveOneCalls: 0,
    exactReplays: 0,
    wholeGraphSynthesisCalls: 0,
    wholeProjectPythonFingerprints: 0,
    wholeScansDuringResolve: { getAllFilePaths: 0, getAllNodeNames: 0, iterateNodeNames: 0, getAllNodes: 0, getAllFiles: 0 },
  };
}

let open: SyncRecordState | undefined;
let depth = 0;
/** The route an exit decided; an exit outranks a route note made before or after it. */
let exitRoute: { route: SyncRoute; reason: string } | undefined;
let notedRoute: SyncRoute | undefined;
let resolving = 0;

/**
 * Open the record for one sync. A sync started inside an open record (a
 * retry, a nested entry) shares the outer record. Returns true for the call
 * that opened it; only that call may close it.
 */
export function openSyncRecord(): boolean {
  depth++;
  if (open) return false;
  open = { route: null, reason: null, counters: emptyCounters(), visited: null, population: null };
  exitRoute = undefined;
  notedRoute = undefined;
  resolving = 0;
  return true;
}

/** Close the record opened by the matching `openSyncRecord`, returning its final state. */
export function closeSyncRecord(): SyncRecordState | undefined {
  if (depth > 0) depth--;
  if (depth > 0 || !open) return undefined;
  const state = syncRecordState();
  open = undefined;
  exitRoute = undefined;
  notedRoute = undefined;
  resolving = 0;
  return state;
}

/** The open record's current state, or undefined when no sync record is open. */
export function syncRecordState(): SyncRecordState | undefined {
  if (!open) return undefined;
  const route = exitRoute?.route ?? notedRoute ?? null;
  return {
    route,
    reason: exitRoute?.reason ?? null,
    counters: { ...open.counters, wholeScansDuringResolve: { ...open.counters.wholeScansDuringResolve } },
    visited: open.visited,
    population: open.population,
  };
}

function exitToRoute(exit: SyncExit): SyncRoute {
  switch (exit.kind) {
    case 'edit-shape': return 'edit-shape-fallback';
    case 'IncompatibleOrDamaged': return `rebuild:${exit.reason}`;
    case 'RetryOrRefuse': return `refused:${exit.reason}`;
  }
}

/** Note an exit from the keyed route. The first exit of a sync decides its route. */
export function noteSyncExit(exit: SyncExit): void {
  if (!open || exitRoute) return;
  exitRoute = { route: exitToRoute(exit), reason: exit.reason };
}

/** Note where the keyed patch or the unchanged shortcut publishes. The first note stands. */
export function noteSyncRoute(route: 'keyed' | 'unchanged'): void {
  if (!open || notedRoute) return;
  notedRoute = route;
}

/** Count work at its entry point. */
export function countSyncWork(counter: SyncWorkCounter, by = 1): void {
  if (open) open.counters[counter] += by;
}

/** Mark the span in which resolution runs; whole scans count only inside it. Returns the matching leave. */
export function enterSyncResolve(): () => void {
  resolving++;
  let left = false;
  return () => {
    if (left) return;
    left = true;
    if (resolving > 0) resolving--;
  };
}

/** Count one whole-population scan, if resolution is running for an open record. */
export function countWholeScan(scan: WholeScan): void {
  if (open && resolving > 0) open.counters.wholeScansDuringResolve[scan]++;
}

/** Note the reference producers visited and the population they came from. */
export function noteSyncReach(visited: number, population: number): void {
  if (!open) return;
  open.visited = (open.visited ?? 0) + visited;
  open.population = Math.max(open.population ?? 0, population);
}
