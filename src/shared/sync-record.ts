// Ruling 191a: each shared `sync` invocation keeps one record of the route it
// took and of the whole-population work it did. The timed-run gate reads the
// record (scripts/shared-graph/timed-run-gate.mjs), never phase snapshots.
//
// The counters are plain increments at the entry points of the work they
// count. Every shared sync opens the counts and its sync scope
// (`startSyncRecord`, called by `syncShared`), whether or not a record file is
// written. A count made outside a sync is dropped, so indexing, queries and
// tests that never sync pay one comparison.
//
// This module is a leaf: it imports only node builtins and the refusal
// module's types, so the resolver worker thread can load it without loading
// the replay driver.

import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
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

/**
 * The store reads ruling 191a counts while resolution runs: each QueryBuilder
 * method that reads a whole table, or a whole kind, language or status
 * population, with no key (F3's census, PR b1). Each counts at its entry
 * point, under its own name. The first five are the plan 4.2 scans. Not
 * here: keyed reads, reads of at most one row, and the resolve work list
 * (`getUnresolvedReferencesBatch`, `getUnresolvedReferencesBatchAfter`,
 * `getUnresolvedReferencesCount`). The timed-run gate
 * (scripts/shared-graph/timed-run-gate.mjs) judges the same list.
 */
export const WHOLE_SCANS = [
  'getAllFilePaths', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes', 'getAllFiles', 'getNodesByKind',
  'iterateNodesByKind', 'iterateNodesByKindIn', 'iterateNodesByLanguageWithDecorator',
  'getFilePathsOfLanguage', 'getDistinctFileLanguages', 'getNodeNamesOfKinds', 'getCppIncludeNodes',
  'getCppIncludeEdges', 'getTopLevelSignaturesMentioning', 'getNodeAndEdgeCount', 'getResolvedNavigations',
  'getRouteEdgesMovedBy', 'getFailedModuleKeys', 'getFailedPythonAttrRefKeys',
  'getResolutionEdgesBySourceLanguage', 'getEdgesWithTypeFrom', 'readLoweredNodePaths', 'readQualifiedNameRuns',
  'readNameSubstringIndex', 'searchAllByFilters', 'getUnresolvedReferences', 'getFailedScopedImports',
  'getFailedFolderImports', 'getStats', 'getTopDependedOn', 'getTopCallingFiles',
  'getCrossFileDependencyPairs', 'getFileImportPairs', 'aggregateModuleGraph', 'computeDominantFile',
  'getRoutingManifest', 'getUnreferencedNodes', 'getLanguagesWithExports', 'getTopRouteFile',
  'getLastIndexedAt', 'getIndexRevision', 'getParsedFileCounts', 'countGeneratedFiles',
  'getFilesWithoutNodesOrWithErrors',
] as const;

export type WholeScan = (typeof WHOLE_SCANS)[number];

function zeroWholeScans(): Record<WholeScan, number> {
  return Object.fromEntries(WHOLE_SCANS.map(scan => [scan, 0])) as Record<WholeScan, number>;
}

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
  /**
   * The input paths the keyed patch or the unchanged shortcut found changed
   * since the prior publication, as noted with the route; null when an exit
   * decides the route or no route was noted. Not written to the record file.
   */
  changedPaths: number | null;
}

function emptyCounters(): SyncWorkCounters {
  return {
    replayRuns: 0,
    exactAttempts: 0,
    resolveOneCalls: 0,
    exactReplays: 0,
    wholeGraphSynthesisCalls: 0,
    wholeProjectPythonFingerprints: 0,
    wholeScansDuringResolve: zeroWholeScans(),
  };
}

let open: SyncRecordState | undefined;
let depth = 0;
/** Open shared sync scopes in this thread; a resolver worker's counts never open one. */
let sharedSyncs = 0;
/** The route an exit decided; an exit outranks a route note made before or after it. */
let exitRoute: { route: SyncRoute; reason: string } | undefined;
let notedRoute: { route: 'keyed' | 'unchanged'; changedPaths: number } | undefined;
let resolving = 0;

/**
 * True while a shared sync runs in this thread: between `syncShared`'s entry
 * and its return or throw, with or without CODEGRAPH_SYNC_RECORD. A resolver
 * worker thread is never inside a shared sync, even while it counts work for
 * one.
 */
export function inSharedSync(): boolean {
  return sharedSyncs > 0;
}

/**
 * Open the counts for one sync. A sync started inside open counts (a retry, a
 * nested entry) shares the outer counts. Returns true for the call that
 * opened them; only that call may close them.
 */
function openSyncRecord(): boolean {
  depth++;
  if (open) return false;
  open = { route: null, reason: null, counters: emptyCounters(), visited: null, population: null, changedPaths: null };
  exitRoute = undefined;
  notedRoute = undefined;
  resolving = 0;
  return true;
}

/** Close the counts opened by the matching `openSyncRecord`, returning their final state. */
function closeSyncRecord(): SyncRecordState | undefined {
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
  const route = exitRoute?.route ?? notedRoute?.route ?? null;
  return {
    route,
    reason: exitRoute?.reason ?? null,
    counters: { ...open.counters, wholeScansDuringResolve: { ...open.counters.wholeScansDuringResolve } },
    visited: open.visited,
    population: open.population,
    changedPaths: exitRoute || !notedRoute ? null : notedRoute.changedPaths,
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

/**
 * Note where the keyed patch or the unchanged shortcut publishes, with the
 * count of input paths it found changed since the prior publication. The
 * first note stands, with its count.
 */
export function noteSyncRoute(route: 'keyed' | 'unchanged', changedPaths = 0): void {
  if (!open || notedRoute) return;
  notedRoute = { route, changedPaths };
}

/** A reason the gate accepts as a code (timed-run-gate.mjs CODE); anything else may hold a path or file content. */
const REASON_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * What `codegraph sync` prints after a shared sync, from the state its sync
 * record is written from (`startSyncRecord`'s finish): one text for each
 * route the record can hold. The text holds the generation and a reason code,
 * never a path or file content: a reason that is not a code is left out.
 */
export function sharedSyncMessage(
  generation: string,
  state: Pick<SyncRecordState, 'route' | 'reason' | 'changedPaths'> | undefined,
): string {
  const route = state?.route ?? null;
  const code = typeof state?.reason === 'string' && REASON_CODE.test(state.reason) ? state.reason : null;
  if (route === 'unchanged') return `Up to date on shared base ${generation}`;
  if (route === 'keyed') {
    const count = state?.changedPaths;
    const published = typeof count === 'number' ? `${count} changed path${count === 1 ? '' : 's'}` : "the checkout's changes";
    return `Published ${published} on shared base ${generation} (keyed route)`;
  }
  if (route === 'edit-shape-fallback') {
    return `Rebuilt the checkout's changes from shared base ${generation}: the keyed route could not prove the edit (edit-shape-fallback${code ? `: ${code}` : ''})`;
  }
  if (route?.startsWith('rebuild:')) {
    return `Rebuilt the checkout's changes from shared base ${generation}${code ? ` (${code})` : ''}`;
  }
  if (route?.startsWith('refused:')) {
    return `Synced on shared base ${generation}, but the sync record names a refusal${code ? ` (${code})` : ''}`;
  }
  return `Synced on shared base ${generation} (the sync record holds no route)`;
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

/**
 * A resolver worker thread only resolves, so it counts all of its work for
 * the thread's life and sends the counts with each result (`drainSyncWork`).
 * This opens the counts and the resolve window once; it does not open a
 * shared sync scope, so `inSharedSync()` stays false in the worker.
 */
export function openWorkerSyncWork(): void {
  openSyncRecord();
  enterSyncResolve();
}

/** Take the open record's counts and zero them, so a worker thread can send them to the main thread. */
export function drainSyncWork(): SyncWorkCounters | undefined {
  if (!open) return undefined;
  const counters = open.counters;
  open.counters = emptyCounters();
  return counters;
}

/**
 * The pid of the process that relaunched this one (the CLI relaunches itself
 * with the WASM runtime flags, `relaunchWithWasmRuntimeFlagsIfNeeded`, and
 * the relaunched child runs the sync), or null when this process was not
 * relaunched. The relaunch sets CODEGRAPH_LAUNCHER_PID to its own pid; a value
 * inherited by a process that its launcher did not start is not that
 * process's launcher, so the value must also be this process's parent.
 */
function launcherPid(): number | null {
  const value = Number(process.env.CODEGRAPH_LAUNCHER_PID);
  return Number.isSafeInteger(value) && value > 0 && value === process.ppid ? value : null;
}

/** Add counts that a worker thread sent to the open record. */
export function addSyncWork(work: SyncWorkCounters | undefined): void {
  if (!open || !work) return;
  const counters = open.counters;
  for (const key of Object.keys(counters) as Array<keyof SyncWorkCounters>) {
    if (key === 'wholeScansDuringResolve') {
      for (const scan of WHOLE_SCANS) {
        counters.wholeScansDuringResolve[scan] += work.wholeScansDuringResolve?.[scan] ?? 0;
      }
    } else {
      counters[key] += work[key] ?? 0;
    }
  }
}

/**
 * Open the sync scope and the counts of one shared sync invocation; the
 * scope is open, and `inSharedSync()` true, until the returned finish runs.
 * With CODEGRAPH_SYNC_RECORD set, the record file is also created now, exclusively, so a sync never
 * overwrites a file it did not create, and an empty file is left if the
 * process dies. The returned finish writes the record once, `complete` last,
 * and fsyncs it; call it on success and on failure. Nothing here may change
 * the sync's output or exit code: a file that cannot be created or written is
 * skipped. The finish returns the state the record is written from (with or
 * without a file), or undefined on a repeated call or for a nested sync that
 * did not open the counts.
 */
export function startSyncRecord(): () => SyncRecordState | undefined {
  const owner = openSyncRecord();
  sharedSyncs++;
  const target = owner ? process.env.CODEGRAPH_SYNC_RECORD : undefined;
  const invocation = process.env.CODEGRAPH_SYNC_RECORD_ID || null;
  let fd: number | undefined;
  if (target) {
    try { fd = openSync(target, 'wx', 0o644); } catch { fd = undefined; }
  }
  let finished = false;
  return () => {
    if (finished) return undefined;
    finished = true;
    sharedSyncs--;
    const state = closeSyncRecord();
    if (fd === undefined) return state;
    try {
      if (!state) return state;
      const record = {
        version: SYNC_RECORD_VERSION,
        invocation,
        pid: process.pid,
        launcherPid: launcherPid(),
        route: state.route,
        reason: state.reason,
        counters: state.counters,
        visited: state.visited,
        population: state.population,
        complete: true,
      };
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
      for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written);
      fsyncSync(fd);
    } catch {
      // The record is evidence about the sync, never part of its outcome.
    } finally {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    return state;
  };
}
