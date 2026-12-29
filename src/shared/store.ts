import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir } from '../directory';
import type { SharedCheckout } from './config';
import { atomicWrite, holdLock, ownedEntry, missing } from './files';
import { SHARED_DIFFERENCES_KEY, SHARED_GENERATION_KEY } from './attachment';
import { isInputWitness, type InputWitness } from './witnesses';
import type { InputFile } from './snapshot';
import { runConsumerCommand } from './consumer-command';
import { engine, engineHash, engineId } from './engine-id';
import { checkoutHash, registerOverlay } from './registry';

export { engine, engineHash, engineId };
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
  resolutionInputs: InputWitness[];
  files: Array<{ path: string; size: number; contentHash: string; blob: string | null; language: string }>;
}

export type SharedState = 'ready' | 'not-initialized' | 'base-missing' | 'base-withdrawn' | 'disk-low' | 'needs-rebase' | 'incompatible';

export interface SharedIndex {
  mode: 'shared';
  repo: string;
  store: string;
  engine: string;
  generation: string | null;
  differences: number | null;
  state: SharedState;
  refusal?: string;
}

export const META = {
  repo: 'shared_repo',
  generation: SHARED_GENERATION_KEY,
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

export function readManifest(repoDir: string, generation: string): BaseManifest {
  const dir = generationDirectory(repoDir, generation);
  ownedEntry(dir, true);
  const filename = path.join(dir, 'manifest.json');
  ownedEntry(filename);
  const value: BaseManifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (value.generation !== generation || JSON.stringify(value.engine) !== engineId ||
    (value.repositoryId !== undefined &&
      (!Number.isSafeInteger(value.repositoryId) || value.repositoryId <= 0)) ||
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

const overlayOwnerName = '.shared-overlay-owner';

function unsafeOverlayDirectory(directory: string, reason: string): never {
  throw new SharedIndexError('incompatible', `Unsafe shared index path: ${directory} (${reason})`);
}

function checkoutOwner(root: string): string {
  // A move and another mount of the same checkout preserve its directory identity.
  const { dev, ino } = fs.statSync(root, { bigint: true });
  return `v1 ${dev}:${ino}\n`;
}

function overlayOwner(directory: string, expected: string): 'unmarked' | 'unknown' | 'owned' | 'foreign' {
  const filename = path.join(directory, overlayOwnerName);
  try {
    ownedEntry(filename);
  } catch (error) {
    if (missing(error)) return 'unmarked';
    throw error;
  }
  const owner = fs.readFileSync(filename, 'utf8');
  if (owner === expected) return 'owned';
  return /^v1 \d+:\d+\n$/.test(owner) ? 'foreign' : 'unknown';
}

function isInCheckout(directory: string, root: string): boolean {
  for (let ancestor = directory; ancestor !== root; ancestor = path.dirname(ancestor)) {
    if (path.basename(ancestor) === '.git') {
      unsafeOverlayDirectory(directory, 'symlink target is inside Git metadata');
    }
    if (fs.lstatSync(path.join(ancestor, '.git'), { throwIfNoEntry: false })) return false;
    if (path.dirname(ancestor) === ancestor) return false;
  }
  return true;
}

export function overlayPath(checkout: SharedCheckout, reinitialize = false): string {
  const local = getCodeGraphDir(checkout.root);
  const entry = fs.lstatSync(local, { throwIfNoEntry: false });
  if (!entry) return path.join(local, overlayName);

  let directory = local;
  let insideCheckout = true;
  if (entry.isSymbolicLink()) {
    try {
      directory = fs.realpathSync.native(local);
    } catch (error) {
      if (missing(error)) unsafeOverlayDirectory(local, 'symlink target is missing');
      throw error;
    }
    if (directory === checkout.root) unsafeOverlayDirectory(local, 'symlink target is the checkout root');
    insideCheckout = isInCheckout(directory, checkout.root);
  }
  ownedEntry(directory, true);
  const owner = overlayOwner(directory, checkoutOwner(checkout.root));
  if (owner === 'foreign') unsafeOverlayDirectory(local, 'overlay directory belongs to another checkout');
  if (owner !== 'owned' && (!insideCheckout || (owner === 'unknown' && !reinitialize))) {
    unsafeOverlayDirectory(local, 'checkout ownership is unknown; reinitialize inside the checkout before relocating the index');
  }
  return path.join(directory, overlayName);
}

// The caller holds the exclusive checkout lock in this directory.
export function recordOverlayOwner(checkout: SharedCheckout, overlay: string): void {
  const directory = path.dirname(overlay);
  const expected = checkoutOwner(checkout.root);
  const owner = overlayOwner(directory, expected);
  if (owner === 'owned') return;
  if (owner === 'foreign') unsafeOverlayDirectory(directory, 'overlay directory belongs to another checkout');
  if (!isInCheckout(directory, checkout.root)) unsafeOverlayDirectory(directory, 'checkout ownership is unknown');
  atomicWrite(path.join(directory, overlayOwnerName), expected);
}

export function checkoutLockPath(overlay: string): string {
  return path.join(path.dirname(overlay), 'shared-init.lock');
}

export function missingBaseState(checkout: SharedCheckout): 'base-missing' | 'disk-low' {
  const marker = path.join(checkout.repoDir, 'disk-low', checkoutHash(checkout.root));
  return fs.existsSync(marker) ? 'disk-low' : 'base-missing';
}

function checkWithdrawalMarker(filename: string, generation: string): void {
  if (fs.lstatSync(filename, { throwIfNoEntry: false })) {
    throw new SharedIndexError('base-withdrawn', `Base ${generation} has been withdrawn`);
  }
}

const supplyingRepositories = new WeakMap<SharedCheckout, { generation: string; receiptKey?: string }>();

function supplyingReceiptKey(checkout: SharedCheckout, generation: string): string | undefined {
  const cached = supplyingRepositories.get(checkout);
  if (cached?.generation === generation) return cached.receiptKey;
  const { repo, repositoryId } = readManifest(checkout.repoDir, generation);
  if (repo !== checkout.repository.repo) throw new SharedIndexError('incompatible', 'Base belongs to another repository');
  const receiptKey = repositoryId === undefined ? undefined : `v1/${repo}/repositories/${repositoryId}`;
  supplyingRepositories.set(checkout, { generation, receiptKey });
  return receiptKey;
}

function readMarksObservation(filename: string, receiptKey: string | undefined, bucket: string): unknown {
  try {
    ownedEntry(filename);
    const marks: Record<string, unknown> | null = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const observations = receiptKey === undefined
      ? (process.env.CODEGRAPH_BASES_BUCKETS ? undefined : marks)
      : marks?.[receiptKey];
    if (observations && typeof observations === 'object' && Object.hasOwn(observations, bucket)) {
      return (observations as Record<string, unknown>)[bucket];
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
  return undefined;
}

function hasFreshObservation(observedAt: unknown): boolean {
  const now = Date.now();
  return typeof observedAt === 'number' && Number.isSafeInteger(observedAt) &&
    observedAt > 0 && observedAt <= now && now - observedAt < 60 * 60 * 1_000;
}

export function refreshBaseMarks(checkout: SharedCheckout, generation: string): void {
  const baseDir = generationDirectory(checkout.repoDir, generation);
  checkWithdrawalMarker(path.join(checkout.repoDir, 'withdrawn', generation), generation);
  if (!checkout.consumerRoot) return;
  let bucket: string;
  try {
    const filename = path.join(baseDir, 'source-bucket');
    ownedEntry(filename);
    bucket = fs.readFileSync(filename, 'utf8').trimEnd();
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  const filename = path.join(checkout.store, 'marks-read');
  const receiptKey = supplyingReceiptKey(checkout, generation);
  if (hasFreshObservation(readMarksObservation(filename, receiptKey, bucket))) return;
  if (runConsumerCommand('marks', '--store', checkout.consumerRoot) &&
      !hasFreshObservation(readMarksObservation(filename, receiptKey, bucket))) {
    console.error(`No fresh withdrawal observation for base ${generation} from ${bucket}. Using held marks.`);
  }
}

export function checkLocalBase(checkout: SharedCheckout, generation: string): void {
  const baseDir = generationDirectory(checkout.repoDir, generation);
  checkWithdrawalMarker(path.join(checkout.repoDir, 'withdrawn', generation), generation);
  ownedEntry(baseDir, true);
  checkWithdrawalMarker(path.join(baseDir, 'withdrawn'), generation);
  for (const file of ['codegraph.db', 'manifest.json', 'lease']) ownedEntry(path.join(baseDir, file));
}

export function checkBaseForRelease(checkout: SharedCheckout, generation: string): void {
  refreshBaseMarks(checkout, generation);
  checkLocalBase(checkout, generation);
}

export function refusalMarkerPath(overlay: string): string {
  return `${overlay}.refusal`;
}

interface RefusalMarker {
  generation: string;
  head: string;
  reason: string;
}

export function readRefusalMarker(overlay: string): RefusalMarker | null {
  const filename = refusalMarkerPath(overlay);
  try {
    ownedEntry(filename);
    const marker = JSON.parse(fs.readFileSync(filename, 'utf8')) as Partial<RefusalMarker> | null;
    if (!marker || !generationName(marker.generation) ||
        typeof marker.head !== 'string' || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(marker.head) ||
        typeof marker.reason !== 'string' || !marker.reason) {
      throw new SharedIndexError('incompatible', 'Invalid shared refusal marker');
    }
    return { generation: marker.generation, head: marker.head, reason: marker.reason };
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function metadata(db: SqliteDatabase, schema: 'main' | 'base'): Map<string, string> {
  return new Map(db.prepare(`SELECT key, value FROM ${schema}.project_metadata WHERE key IN (?, ?, ?, ?)`)
    .all(META.repo, META.generation, META.engine, META.refusal).map((row) => [row.key, row.value]));
}

function matchesBase(values: Map<string, string>, repo: string, generation: string): boolean {
  return values.get(META.repo) === repo && values.get(META.engine) === engineId && values.get(META.generation) === generation;
}

export function checkDonorMetadata(db: SqliteDatabase, repo: string, generation: string): void {
  if (!matchesBase(metadata(db, 'base'), repo, generation)) {
    throw new SharedIndexError('incompatible', `Invalid base metadata for ${generation}`);
  }
}

function withoutOverlay(checkout: SharedCheckout, status: SharedIndex): { status: SharedIndex; connection: null } {
  const generation = newest(checkout.repoDir);
  if (generation) {
    try {
      refreshBaseMarks(checkout, generation);
      checkLocalBase(checkout, generation);
      status.generation = generation;
      status.state = 'not-initialized';
      return { status, connection: null };
    } catch (error) {
      if (error instanceof SharedIndexError && error.state === 'base-withdrawn') {
        status.generation = generation;
        status.state = error.state;
        return { status, connection: null };
      }
      if (!missing(error)) throw error;
    }
  }
  status.state = missingBaseState(checkout);
  return { status, connection: null };
}

export function openSharedIndex(
  checkout: SharedCheckout,
  purpose: 'read' | 'verify' = 'read',
  overlay = overlayPath(checkout),
): { status: SharedIndex; connection: DatabaseConnection | null } {
  const { repoDir, store, repository: { repo } } = checkout;
  const status: SharedIndex = { mode: 'shared', repo, store, engine: engineHash, generation: null, differences: null, state: 'base-missing' };
  let unlock: (() => void) | undefined;
  let connection: DatabaseConnection | undefined;
  try {
    try {
      ownedEntry(path.dirname(overlay), true);
      if (purpose === 'read') unlock = holdLock(checkoutLockPath(overlay), 'shared');
      ownedEntry(overlay);
    } catch (error) {
      if (missing(error)) return withoutOverlay(checkout, status);
      throw error;
    }
    const db = DatabaseConnection.open(overlay, { readOnly: true });
    let saved: Map<string, string>;
    try { saved = metadata(db.getDb(), 'main'); } finally { db.close(); }
    const generation = saved.get(META.generation);
    if (!generationName(generation) || !matchesBase(saved, repo, generation)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    status.generation = generation;
    const baseDir = generationDirectory(repoDir, generation);
    refreshBaseMarks(checkout, generation);
    checkLocalBase(checkout, generation);
    const marker = readRefusalMarker(overlay);
    if (marker && marker.generation !== generation) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    const refusal = marker?.reason ?? saved.get(META.refusal);
    if (purpose === 'read' && refusal !== undefined) {
      status.state = 'needs-rebase';
      status.refusal = refusal;
      return { status, connection: null };
    }
    connection = DatabaseConnection.openShared(overlay, path.join(baseDir, 'codegraph.db'), purpose, unlock,
      () => checkLocalBase(checkout, generation));
    unlock = undefined;
    if (!matchesBase(metadata(connection.getDb(), 'base'), repo, generation)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    const differences = connection.sharedDifferenceCount;
    if (differences === null) throw new SharedIndexError('incompatible', 'Invalid overlay difference count');
    if (purpose === 'read') registerOverlay(checkout, generation, engineHash);
    status.differences = differences;
    if (refusal !== undefined) status.refusal = refusal;
    status.state = 'ready';
    const ready = connection;
    connection = undefined;
    return { status, connection: ready };
  } catch (error) {
    if (missing(error) && status.generation) {
      status.state = missingBaseState(checkout);
      return { status, connection: null };
    }
    if (error instanceof SharedIndexError && error.state === 'base-withdrawn') {
      status.state = error.state;
      return { status, connection: null };
    }
    throw error;
  } finally {
    try { connection?.close(); } finally { unlock?.(); }
  }
}

export function readFailure(status: Pick<SharedIndex, 'state' | 'repo' | 'generation' | 'refusal'>, checkout?: SharedCheckout): SharedIndexError {
  if (status.state === 'base-missing' || status.state === 'base-withdrawn') {
    const command = checkout && !checkout.repository.sourceClone
      ? 'Run "codegraph-bases prepare" for this checkout'
      : `Run "codegraph base build --repo ${status.repo}" on the host`;
    const base = status.generation ? `Base ${status.generation} ${status.state === 'base-withdrawn' ? 'has been withdrawn' : 'is missing'}. ` : '';
    return new SharedIndexError(status.state, base + command);
  }
  if (status.state === 'disk-low') return new SharedIndexError(status.state, 'There is not enough free space to download a base');
  if (status.state === 'not-initialized') return new SharedIndexError(status.state, 'Run "codegraph init" in this checkout');
  if (status.refusal !== undefined) return new SharedIndexError(status.state, status.refusal);
  return new SharedIndexError(status.state, `The shared checkout cannot use base ${status.generation}`);
}
