import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { getCodeGraphDir } from '../directory';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { extractionParseOptions } from '../extraction/parse-budget';
import { CodeGraphPackageVersion } from '../mcp/version';
import { AMBIGUOUS_NAME_CEILING } from '../resolution/semantic-settings';
import { resolveSharedStore, validRepositoryId, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, holdRepositoryFetchLock, ownedEntry, missing } from './files';
import { SHARED_DIFFERENCES_KEY } from './replay-storage-names';
import { BaseInvariantError } from './base-invariants';
import { isInputWitness, type InputWitness } from './witnesses';
import type { InputFile } from './snapshot';
import { registerOverlay } from './registry';

export const engine = {
  cli: CodeGraphPackageVersion,
  extraction: EXTRACTION_VERSION,
  schema: CURRENT_SCHEMA_VERSION,
  search: 1,
  resolutionInputs: 6,
  overlay: 3,
  baseFormat: 2,
  // These knobs can change indexed records even when source bytes match.
  ambiguousNameCeiling: AMBIGUOUS_NAME_CEILING,
  ...extractionParseOptions(),
};
export const engineId = JSON.stringify(engine);
export const engineHash = createHash('sha256').update(engineId).digest('hex');
export const overlayName = `overlay-${engineHash}.db`;

export interface BaseManifest {
  repo: string;
  repositoryId?: number;
  generation: string;
  parent: string | null;
  commit: string;
  tree: string;
  engine: typeof engine;
  extractionInputs: InputFile[];
  extractionContextDigest?: string;
  resolutionInputs: InputWitness[];
  files: Array<{ path: string; size: number; contentHash: string; blob: string | null; language: string }>;
  /** The base holds no file: the scope scan found no path, or the parser skipped each one. Older manifests have no marker. */
  emptyScope?: true;
  /** Retained files reparsed after a change to their effective extraction. */
  reparsedRetainedFiles?: number;
}

export type SharedState = 'ready' | 'not-initialized' | 'base-missing' | 'base-withdrawn' | 'needs-rebase' | 'incompatible';

export interface SharedIndex {
  mode: 'shared';
  repo: string;
  store: string;
  generation: string | null;
  differences: number | null;
  state: SharedState;
  refusal?: string;
}

export const META = {
  repo: 'shared_repo',
  generation: 'shared_generation',
  engine: 'shared_engine',
  differences: SHARED_DIFFERENCES_KEY,
  refusal: 'shared_refusal',
};

export class SharedIndexError extends Error {
  constructor(readonly state: SharedState, readonly detail: string) {
    super(`${state}: ${detail}`);
  }
}

export function generationName(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

export function generationDirectory(repoDir: string, generation: string): string {
  if (!generationName(generation)) throw new SharedIndexError('incompatible', 'Invalid base generation identifier');
  return path.join(repoDir, 'bases', generation);
}

export function newest(repoDir: string): string | null {
  const filename = path.join(repoDir, 'newest');
  let generation: string;
  try {
    ownedEntry(filename);
    generation = fs.readFileSync(filename, 'utf8').trimEnd();
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  if (!generationName(generation)) throw new SharedIndexError('incompatible', 'Invalid newest generation pointer');
  return generation;
}

export function hasWithdrawalTombstone(repoDir: string, generation: string): boolean {
  if (!generationName(generation)) throw new SharedIndexError('incompatible', 'Invalid base generation identifier');
  try {
    ownedEntry(path.join(repoDir, 'withdrawn', generation));
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

// Either withdrawal mark: the repository tombstone, or the `withdrawn` file in the generation's own
// directory. gc collects a generation with the second alone (a restored or standalone store), so
// every command that opens or reports a generation treats either one as a withdrawal.
export function hasWithdrawalMark(repoDir: string, generation: string): boolean {
  if (hasWithdrawalTombstone(repoDir, generation)) return true;
  try {
    ownedEntry(path.join(generationDirectory(repoDir, generation), 'withdrawn'));
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  // gc converts the second mark into the first: it writes and syncs the tombstone, then removes the
  // generation directory, and never removes a tombstone. A collection that ran between the two
  // lookups above left the tombstone, so look for it again.
  return hasWithdrawalTombstone(repoDir, generation);
}

/** Where a command finds a repository's generations and its withdrawal writers' lock. */
export interface WithdrawalScope {
  store: string;
  repoDir: string;
  repository: { repo: string };
}

function withdrawn(generation: string, label: string): SharedIndexError {
  return new SharedIndexError('base-withdrawn', `${label} ${generation} was withdrawn`);
}

/**
 * Takes the repository fetch lock and returns its release if `generation` has no withdrawal mark,
 * and refuses with base-withdrawn otherwise. Withdrawal writers mark under that lock, so an
 * operation done before the release is ordered before any later mark, and a mark written before the
 * check stops it. Take the checkout lock and the generation lease first, and never wait for a lease
 * while holding this lock: gc holds it and only tries a lease without waiting.
 */
export function holdUnlessWithdrawn(scope: WithdrawalScope, generation: string, label = 'Base'): () => void {
  const release = holdRepositoryFetchLock(resolveSharedStore(scope.store).fetchLockRoot, scope.repository.repo);
  try {
    if (hasWithdrawalMark(scope.repoDir, generation)) throw withdrawn(generation, label);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** Runs one short synchronous `action` under {@link holdUnlessWithdrawn}. */
export function whileNotWithdrawn<T>(scope: WithdrawalScope, generation: string, action: () => T, label = 'Base'): T {
  const release = holdUnlessWithdrawn(scope, generation, label);
  try { return action(); } finally { release(); }
}

/**
 * The error for a generation that went missing after an earlier check: base-withdrawn if a mark
 * exists once the withdrawal writers are excluded, otherwise `error`. gc writes the tombstone before
 * it removes a withdrawn generation, under the same lock.
 */
export function missingOrWithdrawn(scope: WithdrawalScope, generation: string, error: unknown, label = 'Base'): unknown {
  if (!missing(error)) return error;
  try {
    holdUnlessWithdrawn(scope, generation, label)();
  } catch (refusal) {
    return refusal;
  }
  return error;
}

function readManifestFile(repoDir: string, generation: string): BaseManifest {
  if (hasWithdrawalMark(repoDir, generation)) throw withdrawn(generation, 'Base');
  const dir = generationDirectory(repoDir, generation);
  ownedEntry(dir, true);
  const filename = path.join(dir, 'manifest.json');
  ownedEntry(filename);
  const value: BaseManifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (!value || value.generation !== generation ||
    (value.repositoryId !== undefined && !validRepositoryId(value.repositoryId)) ||
    !Array.isArray(value.extractionInputs) ||
    !value.extractionInputs.every((entry, index, inputs) =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[0].length > 0 &&
      (index === 0 || inputs[index - 1]![0] < entry[0]) &&
      typeof entry[1] === 'string' && /^[\da-f]{64}$/.test(entry[1])) ||
    !Array.isArray(value.files) || (value.files.length === 0 ? value.emptyScope !== true : value.emptyScope !== undefined) ||
    !Array.isArray(value.resolutionInputs) || !value.resolutionInputs.every(isInputWitness)) {
    throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
  }
  return value;
}

export function readManifest(repoDir: string, generation: string, purpose: 'read' | 'update-parent' = 'read'): BaseManifest {
  const value = readManifestFile(repoDir, generation);
  if (JSON.stringify(value.engine) !== engineId) {
    if (purpose === 'update-parent' && typeof value.engine?.parseTimeoutMs === 'number' &&
      typeof value.engine.valueReferences === 'boolean' &&
      JSON.stringify({ ...value.engine, ...extractionParseOptions() }) === engineId) {
      throw new BaseInvariantError('extraction_context', 'Parser options differ from the parent base');
    }
    throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
  }
  return value;
}

export function overlayPath(checkout: SharedCheckout): string {
  return path.join(getCodeGraphDir(checkout.root), overlayName);
}

export function overlayLeasePath(overlay: string): string {
  return `${overlay}.lease`;
}

/**
 * The lock a reader holds shared from opening the overlay until SQLite has opened the log and index that go with it
 * and read its first snapshot, and a writer that replaces a live WAL overlay holds exclusively while the old file's
 * log and index leave the path. SQLite opens those files by the database's path, so a reader that opened the old
 * file and then the replacement's log would read one over the other. A writer creates the file before it publishes a
 * WAL overlay.
 */
export function overlayOpeningPath(overlay: string): string {
  return `${overlay}.opening`;
}

/** Holds the overlay's opening lock shared, if a writer has installed it; returns its release. */
function holdOverlayOpening(overlay: string): (() => void) | undefined {
  try { return holdLock(overlayOpeningPath(overlay), 'shared'); }
  catch (error) { if (missing(error)) return undefined; throw error; }
}

export function overlaySidecars(overlay: string): string[] {
  return ['-wal', '-shm', '-journal'].map(suffix => overlay + suffix).filter(filename => {
    try { ownedEntry(filename); return true; }
    catch (error) { if (missing(error)) return false; throw error; }
  });
}

export function refusalMarkerPath(overlay: string): string {
  return `${overlay}.refusal`;
}

/** The refusal a sync stores before it reads any input, until every input check has passed. */
export const VERIFICATION_PENDING = 'verification did not finish';

interface RefusalMarker {
  generation: string;
  reason: string;
  /** The checkout HEAD a concrete refusal was found at. The pending record has none. */
  head?: string;
  pending: boolean;
}

/**
 * A sidecar holds either a concrete refusal, `{generation, head, reason}`, or
 * the pending record, `{generation, pending: true, reason: VERIFICATION_PENDING}`.
 * The pending record has no `head`: it is written before the sync reads Git or
 * any other input. A reader that predates it rejects it as invalid, so it still
 * refuses to read.
 */
export function readRefusalMarker(overlay: string): RefusalMarker | null {
  const filename = refusalMarkerPath(overlay);
  try {
    ownedEntry(filename);
    const marker = JSON.parse(fs.readFileSync(filename, 'utf8')) as Partial<Record<keyof RefusalMarker, unknown>> | null;
    const pending = marker?.pending === true && marker.head === undefined && marker.reason === VERIFICATION_PENDING;
    const concrete = marker?.pending === undefined &&
      typeof marker?.head === 'string' && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(marker.head) &&
      typeof marker.reason === 'string' && marker.reason !== '';
    const generation = marker?.generation;
    if (!marker || !generationName(generation) || !(pending || concrete)) {
      throw new SharedIndexError('incompatible', 'Invalid shared refusal marker');
    }
    const reason = marker.reason as string;
    return pending
      ? { generation, reason, pending: true }
      : { generation, head: marker.head as string, reason, pending: false };
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/**
 * Stores the pending record before a sync reads any checkout input, so every
 * fresh reader refuses until `endVerification`. The record is a plain file
 * that a reader sees at once. A record in SQLite would be hidden inside the
 * writer's transaction and lost when a kill rolls it back. Throws when the
 * record cannot be stored durably, before any verification read.
 */
export function beginVerification(overlay: string, generation: string): void {
  atomicWrite(refusalMarkerPath(overlay), JSON.stringify({ generation, pending: true, reason: VERIFICATION_PENDING }));
}

/** Call only when every input check on the current route has passed, including late revalidation. */
export function endVerification(overlay: string): void {
  clearRefusalMarker(overlay);
}

export function clearRefusalMarker(overlay: string): void {
  const filename = refusalMarkerPath(overlay);
  try {
    ownedEntry(filename);
    fs.unlinkSync(filename);
    fsyncPath(path.dirname(filename));
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function metadata(connection: DatabaseConnection, schema: 'main' | 'base'): Map<string, string> {
  return new Map(connection.getDb().prepare(`SELECT key, value FROM ${schema}.project_metadata WHERE key IN (?, ?, ?, ?)`)
    .all(META.repo, META.generation, META.engine, META.refusal).map((row) => [row.key, row.value]));
}

export function openSharedIndex(
  checkout: SharedCheckout,
  purpose: 'read' | 'verify' = 'read',
): { status: SharedIndex; connection: DatabaseConnection | null } {
  const overlay = overlayPath(checkout);
  let release: (() => void) | undefined;
  const checkOverlay = () => {
    if (!release) {
      try { release = holdLock(overlayLeasePath(overlay), 'shared'); }
      catch (error) { if (!missing(error)) throw error; }
    }
    overlaySidecars(overlay);
  };
  const unlock = () => {
    const held = release;
    release = undefined;
    held?.();
  };
  let open = false;
  try {
    const result = inspectSharedIndex(checkout, purpose, overlay, checkOverlay, unlock);
    open = result.connection !== null;
    return result;
  } finally { if (!open) unlock(); }
}

function inspectSharedIndex(
  checkout: SharedCheckout, purpose: 'read' | 'verify', overlay: string,
  checkOverlay: () => void, unlock: () => void,
): { status: SharedIndex; connection: DatabaseConnection | null } {
  const { repoDir, store, repository: { repo } } = checkout;
  const status: SharedIndex = { mode: 'shared', repo, store, generation: null, differences: null, state: 'base-missing' };
  let saved: Map<string, string>;
  let marker: RefusalMarker | null;
  try {
    ownedEntry(path.dirname(overlay), true);
    ownedEntry(overlay);
    checkOverlay();
    marker = readRefusalMarker(overlay);
    if (purpose === 'read' && marker) {
      status.generation = marker.generation;
      if (hasWithdrawalMark(repoDir, marker.generation)) {
        status.state = 'base-withdrawn';
      } else {
        status.state = 'needs-rebase';
        status.refusal = marker.reason;
      }
      return { status, connection: null };
    }
    const opening = holdOverlayOpening(overlay);
    try {
      const db = DatabaseConnection.open(overlay, { readOnly: true });
      try { saved = metadata(db, 'main'); } finally { db.close(); }
    } finally { opening?.(); }
  } catch (error) {
    if (!missing(error)) throw error;
    status.generation ??= newest(repoDir);
    if (status.generation) {
      status.state = hasWithdrawalMark(repoDir, status.generation) ? 'base-withdrawn' : 'not-initialized';
    }
    return { status, connection: null };
  }
  const generation = saved.get(META.generation);
  if (saved.get(META.repo) !== repo || saved.get(META.engine) !== engineId || !generationName(generation) ||
      (marker && marker.generation !== generation)) {
    status.state = 'incompatible';
    return { status, connection: null };
  }
  status.generation = generation;
  if (hasWithdrawalMark(repoDir, generation)) {
    status.state = 'base-withdrawn';
    return { status, connection: null };
  }
  const knownRefusal = saved.get(META.refusal);
  if (purpose === 'read' && knownRefusal !== undefined) {
    status.state = 'needs-rebase';
    status.refusal = knownRefusal;
    return { status, connection: null };
  }
  const baseDir = generationDirectory(repoDir, generation);
  const base = path.join(baseDir, 'codegraph.db');
  try {
    ownedEntry(baseDir, true);
    ownedEntry(base);
    ownedEntry(path.join(baseDir, 'manifest.json'));
  } catch (error) {
    if (!missing(error)) throw error;
    status.state = hasWithdrawalMark(repoDir, generation) ? 'base-withdrawn' : 'needs-rebase';
    return { status, connection: null };
  }
  // A legacy overlay can be migrated between the two opens. A writer
  // installs the lease before publishing a WAL database at this path.
  checkOverlay();
  let connection: DatabaseConnection;
  try {
    // The lease excludes collection. The SQLite attachment runs under the withdrawal writers' lock
    // after a final check of the marks.
    connection = DatabaseConnection.openShared(overlay, base, purpose, unlock,
      attach => whileNotWithdrawn(checkout, generation, attach), () => holdOverlayOpening(overlay));
  } catch (error) {
    const withdrawn = error instanceof SharedIndexError && error.state === 'base-withdrawn';
    if (!withdrawn && !missing(error)) throw error;
    status.state = withdrawn || hasWithdrawalMark(repoDir, generation) ? 'base-withdrawn' : 'needs-rebase';
    return { status, connection: null };
  }
  try {
    const donor = metadata(connection, 'base');
    // Read overlay metadata again on the attached handle: a writer may have
    // published a different overlay while we were acquiring the base lease.
    const actual = metadata(connection, 'main');
    if (donor.get(META.repo) !== repo || donor.get(META.engine) !== engineId || donor.get(META.generation) !== generation ||
      actual.get(META.repo) !== repo || actual.get(META.engine) !== engineId || actual.get(META.generation) !== generation) {
      connection.close();
      status.state = 'incompatible';
      return { status, connection: null };
    }
    const refusal = (purpose === 'read' ? readRefusalMarker(overlay) : marker)?.reason ?? actual.get(META.refusal);
    if (purpose === 'read' && refusal !== undefined) {
      connection.close();
      status.state = 'needs-rebase';
      status.refusal = refusal;
      return { status, connection: null };
    }
    const differences = connection.sharedDifferenceCount;
    if (differences === null) {
      throw new SharedIndexError('incompatible', 'Invalid overlay difference count');
    }
    status.differences = differences;
    if (refusal !== undefined) status.refusal = refusal;
    if (purpose === 'read') {
      // A mark written since the attachment refuses a new Ready result and leaves the registration.
      try {
        whileNotWithdrawn(checkout, generation, () => registerOverlay(checkout, generation, engineHash));
      } catch (error) {
        if (!(error instanceof SharedIndexError && error.state === 'base-withdrawn')) throw error;
        connection.close();
        status.differences = null;
        delete status.refusal;
        status.state = 'base-withdrawn';
        return { status, connection: null };
      }
    }
    status.state = 'ready';
    return { status, connection };
  } catch (error) {
    connection.close();
    throw error;
  }
}

export function readFailure(status: SharedIndex): SharedIndexError {
  if (status.state === 'base-missing') return new SharedIndexError(status.state, `Run "codegraph base build --repo ${status.repo}" on the host`);
  if (status.state === 'not-initialized') return new SharedIndexError(status.state, 'Run "codegraph init" in this checkout');
  if (status.refusal !== undefined) return new SharedIndexError(status.state, status.refusal);
  return new SharedIndexError(status.state, `The shared checkout cannot use base ${status.generation}`);
}
