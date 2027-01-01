import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { getCodeGraphDir } from '../directory';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { resolveParseTimeoutMs } from '../extraction/parse-budget';
import { CodeGraphPackageVersion } from '../mcp/version';
import { AMBIGUOUS_NAME_CEILING } from '../resolution/semantic-settings';
import type { SharedCheckout } from './config';
import { isRefusal } from './edit-shape-exit';
import { atomicWrite, fsyncPath, holdLock, ownedEntry, missing } from './files';
import { SHARED_DIFFERENCES_KEY } from './replay-storage-names';
import { isInputWitness, type InputWitness } from './witnesses';
import type { InputFile } from './snapshot';

export const engine = {
  cli: CodeGraphPackageVersion,
  extraction: EXTRACTION_VERSION,
  schema: CURRENT_SCHEMA_VERSION,
  search: 1,
  // 8 and 4 (L9Probe3 P1): the L9 wide lines change posting key meanings (python-root-set keyed by
  // the roots fingerprint; declared-package, project-package-inventory and go-module-layout keyed by
  // their answer) and add the kinds go-header and alias-map, which an older engine never posts or
  // touches, so a base or overlay of resolutionInputs 7 / overlay 3 must not be reused.
  resolutionInputs: 8,
  overlay: 4,
  baseFormat: 3,
  // These knobs can change indexed records even when source bytes match.
  ambiguousNameCeiling: AMBIGUOUS_NAME_CEILING,
  parseTimeoutMs: resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS),
  valueReferences: process.env.CODEGRAPH_VALUE_REFS !== '0',
};
export const engineId = JSON.stringify(engine);
const engineHash = createHash('sha256').update(engineId).digest('hex');
export const overlayName = `overlay-${engineHash}.db`;

export interface BaseManifest {
  repo: string;
  generation: string;
  parent: string | null;
  commit: string;
  tree: string;
  engine: typeof engine;
  extractionInputs: InputFile[];
  resolutionInputs: InputWitness[];
  files: Array<{ path: string; size: number; contentHash: string; blob: string | null; language: string }>;
}

export type SharedState = 'ready' | 'not-initialized' | 'base-missing' | 'needs-rebase' | 'incompatible';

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

function generationName(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

export function generationDirectory(repoDir: string, generation: string): string {
  if (!generationName(generation)) throw new SharedIndexError('incompatible', 'Invalid base generation identifier');
  return path.join(repoDir, 'bases', generation);
}

export function newest(repoDir: string): string | null {
  const filename = path.join(repoDir, 'newest');
  try { ownedEntry(filename); } catch (error) { if (missing(error)) return null; throw error; }
  const generation = fs.readFileSync(filename, 'utf8').trimEnd();
  if (!generationName(generation)) throw new SharedIndexError('incompatible', 'Invalid newest generation pointer');
  return generation;
}

function readManifestFile(repoDir: string, generation: string): BaseManifest {
  const dir = generationDirectory(repoDir, generation);
  ownedEntry(dir, true);
  const filename = path.join(dir, 'manifest.json');
  ownedEntry(filename);
  const value: BaseManifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (value.generation !== generation ||
    !Array.isArray(value.extractionInputs) ||
    !value.extractionInputs.every((entry, index, inputs) =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[0].length > 0 &&
      (index === 0 || inputs[index - 1]![0] < entry[0]) &&
      typeof entry[1] === 'string' && /^[\da-f]{64}$/.test(entry[1])) ||
    !Array.isArray(value.files) || !value.files.length ||
    !Array.isArray(value.resolutionInputs) || !value.resolutionInputs.every(isInputWitness)) {
    throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
  }
  return value;
}

export function readManifest(repoDir: string, generation: string): BaseManifest {
  const value = readManifestFile(repoDir, generation);
  if (JSON.stringify(value.engine) !== engineId) {
    throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
  }
  return value;
}

/**
 * The local builder can replace its pointer after sealing the new base format:
 * a published base of this engine at an older base format (none, or a smaller
 * number) is rebuilt, and any other engine is refused.
 */
export function readPublishedBuildManifest(repoDir: string, generation: string, repo: string): BaseManifest | null {
  const value = readManifestFile(repoDir, generation);
  if (value.repo !== repo) throw new Error('Published base belongs to another repository');
  if (JSON.stringify(value.engine) === engineId) return value;
  const { baseFormat: publishedFormat, ...publishedEngine } = (value.engine ?? {}) as Record<string, unknown>;
  const { baseFormat: _baseFormat, ...currentEngine } = engine;
  const olderFormat = publishedFormat === undefined ||
    (Number.isSafeInteger(publishedFormat) && (publishedFormat as number) > 0 && (publishedFormat as number) < engine.baseFormat);
  if (olderFormat && JSON.stringify(publishedEngine) === JSON.stringify(currentEngine)) return null;
  throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
}

export function overlayPath(checkout: SharedCheckout): string {
  return path.join(getCodeGraphDir(checkout.root), overlayName);
}

export function overlayLeasePath(overlay: string): string {
  return `${overlay}.lease`;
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

/**
 * Open the checkout's overlay on its base. `rebuild` opens it without the
 * published logical order, for a sync whose `verify` open refused the
 * overlay's receipts (init.ts).
 */
export function openSharedIndex(
  checkout: SharedCheckout,
  purpose: 'read' | 'verify' | 'rebuild' = 'read',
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
  checkout: SharedCheckout, purpose: 'read' | 'verify' | 'rebuild', overlay: string,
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
      status.state = 'needs-rebase';
      status.refusal = marker.reason;
      return { status, connection: null };
    }
    status.generation = newest(repoDir);
    if (!status.generation) return { status, connection: null };
    const db = DatabaseConnection.open(overlay, { readOnly: true });
    try { saved = metadata(db, 'main'); } finally { db.close(); }
  } catch (error) {
    if (!missing(error)) throw error;
    status.generation ??= newest(repoDir);
    if (status.generation) status.state = 'not-initialized';
    return { status, connection: null };
  }
  const generation = saved.get(META.generation);
  if (saved.get(META.repo) !== repo || saved.get(META.engine) !== engineId || !generationName(generation) ||
      (marker && marker.generation !== generation)) {
    status.state = 'incompatible';
    return { status, connection: null };
  }
  status.generation = generation;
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
    status.state = 'needs-rebase';
    return { status, connection: null };
  }
  // A legacy overlay can be migrated between the two opens. A writer
  // installs the lease before publishing a WAL database at this path.
  checkOverlay();
  let connection: DatabaseConnection;
  try {
    connection = DatabaseConnection.openShared(overlay, base, purpose, unlock);
  } catch (error) {
    // B1Lead decision D-b: the published overlay's receipts refused the open.
    // A sync routes the refusal and rebuilds (init.ts); a read gets no answer
    // from the overlay and is told which check refused and how to repair it.
    if (purpose !== 'read' || !isRefusal(error)) throw error;
    status.state = 'incompatible';
    status.refusal = `Published overlay refused (${error.message}); run "codegraph sync" to rebuild it`;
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
