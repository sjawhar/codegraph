import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir } from '../directory';
import type { SharedCheckout } from './config';
import { holdLock, openOwnedDirectory, ownedEntry, missing } from './files';
import { SHARED_DIFFERENCES_KEY, SHARED_GENERATION_KEY } from './attachment';
import { isInputWitness, type InputWitness } from './witnesses';
import type { InputFile } from './snapshot';
import { runConsumerCommand } from './consumer-command';
import { engine, engineHash, engineId } from './engine-id';
import { checkoutHash, checkoutIdentity, checkoutWitness, directoryIdentity, DirectoryIdentityUnavailableError,
  ensureCheckoutIdentity, registerOverlay } from './registry';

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
  overlayOwner: 'shared_overlay_owner',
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
const unknownOverlayOwner = 'checkout ownership is unknown because the index ownership record does not match this checkout. ' +
  'If the index path is a link, replace the link with a fresh directory inside this checkout. Then run "codegraph init --force"';

function unsafeOverlayDirectory(directory: string, reason: string): never {
  throw new SharedIndexError('incompatible', `Unsafe shared index path: ${directory} (${reason})`);
}

export function overlayOwnerPath(filename: string): string {
  return path.join(path.dirname(filename), overlayOwnerName);
}

export function readOverlayOwnerRecord(filename: string): string | undefined {
  const marker = overlayOwnerPath(filename);
  try {
    ownedEntry(marker);
    return fs.readFileSync(marker, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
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

export interface OverlayLocation {
  directory: string;
  insideCheckout: boolean;
}

export function overlayLocation(checkout: Pick<SharedCheckout, 'root'>): OverlayLocation {
  const local = getCodeGraphDir(checkout.root);
  const entry = fs.lstatSync(local, { throwIfNoEntry: false });
  if (!entry) return { directory: local, insideCheckout: true };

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
  return { directory, insideCheckout };
}

export interface LockedOverlay {
  filename: string;
  location: OverlayLocation;
  directoryIdentity: () => string;
  release: () => void;
}

export function lockOverlay(
  location: OverlayLocation, mode: 'shared' | 'wait-exclusive', createFor?: string,
): LockedOverlay | undefined {
  const { directory, insideCheckout } = location;
  let fd: number;
  try {
    fd = openOwnedDirectory(directory);
  } catch (error) {
    if (missing(error) && insideCheckout) return undefined;
    throw error;
  }
  let unlock: (() => void) | undefined;
  const release = () => {
    if (fd < 0) return;
    try { unlock?.(); } finally { fs.closeSync(fd); fd = -1; }
  };
  try {
    if (process.platform !== 'linux') {
      unsafeOverlayDirectory(directory, 'shared overlay ownership requires the bundled Linux release');
    }
    const anchor = `/proc/self/fd/${fd}`;
    const filename = path.join(anchor, overlayName);
    const lock = path.join(anchor, 'shared-init.lock');
    const verifyDirectory = () => {
      const held = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (held.dev !== current?.dev || held.ino !== current.ino || !current.isDirectory()) {
        unsafeOverlayDirectory(directory, 'the resolved data directory changed while acquiring the lock');
      }
    };
    try {
      unlock = holdLock(lock, mode, { existing: true, verifyEntry: true });
    } catch (error) {
      if (!missing(error)) throw error;
      if (createFor && insideCheckout) {
        verifyDirectory();
        checkoutWitness(createFor);
        directoryIdentity(fd, directory);
        unlock = holdLock(lock, mode, { verifyEntry: true });
      } else {
        if (!insideCheckout || fs.lstatSync(filename, { throwIfNoEntry: false })) {
          unsafeOverlayDirectory(directory, unknownOverlayOwner);
        }
        release();
        return undefined;
      }
    }
    verifyDirectory();
    return { filename, location, directoryIdentity: () => directoryIdentity(fd, directory), release };
  } catch (error) {
    release();
    throw error;
  }
}

export function readOverlayOwner(
  checkout: SharedCheckout,
  overlay: LockedOverlay,
  { record = readOverlayOwnerRecord(overlay.filename) }: { record?: string } = {},
): string | undefined {
  return readOverlayBinding(checkout.root, overlay, record, 'verify')?.id;
}

function readOverlayBinding(
  root: string,
  overlay: LockedOverlay,
  record: string | undefined,
  purpose: 'read' | 'verify',
): { id: string; degraded: boolean } | undefined {
  const saved = record && /^v3 ([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{64}) [a-f0-9-]{36}\n$/.exec(record);
  if (!saved) return undefined;
  const identity = checkoutIdentity(root);
  if (!identity || saved[1] !== checkoutHash(identity)) return undefined;
  const unavailable: DirectoryIdentityUnavailableError[] = [];
  function matches(expected: string, witness: () => string): boolean {
    try { return checkoutHash(witness()) === expected; } catch (error) {
      if (purpose !== 'read' || !(error instanceof DirectoryIdentityUnavailableError)) throw error;
      unavailable.push(error);
      return true;
    }
  }
  if (!matches(saved[2]!, () => checkoutWitness(root)) ||
      !matches(saved[3]!, overlay.directoryIdentity)) return undefined;
  for (const error of unavailable) {
    console.warn(`CodeGraph shared overlay ownership is degraded. ${error.message}`);
  }
  return { id: checkoutHash(record), degraded: unavailable.length > 0 };
}

/** The source list can be older than the overlay. Classify the overlay before refreshing it or probing legacy SQLite. */
export function withUnlistedOverlay<T>(root: string, proceed: () => T): T {
  const filename = path.join(getCodeGraphDir(root), overlayName);
  try {
    fs.lstatSync(filename);
  } catch (error) {
    if (missing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return proceed();
    throw error;
  }
  const overlay = lockOverlay(overlayLocation({ root }), 'shared');
  if (!overlay) throw new SharedIndexError('incompatible', `Could not verify the shared overlay at ${filename}`);
  try {
    const binding = readOverlayBinding(root, overlay, readOverlayOwnerRecord(overlay.filename), 'read');
    if (!binding) refuseOverlayOwnership(overlay);
    readOverlayMetadata(overlay, binding.id, undefined, binding.degraded);
    if (binding.degraded) {
      throw new SharedIndexError('incompatible', 'An unlisted checkout with degraded overlay ownership cannot refresh the source list');
    }
    return proceed();
  } finally {
    overlay.release();
  }
}

export function newOverlayOwner(checkout: SharedCheckout, overlay: LockedOverlay): { id: string; record: string } {
  if (!overlay.location.insideCheckout) refuseOverlayOwnership(overlay);
  const checkoutHandle = checkoutHash(checkoutWitness(checkout.root));
  const overlayHandle = checkoutHash(overlay.directoryIdentity());
  const identity = ensureCheckoutIdentity(checkout.root);
  const record = `v3 ${checkoutHash(identity)} ${checkoutHandle} ${overlayHandle} ${randomUUID()}\n`;
  return { id: checkoutHash(record), record };
}

export class OverlayOwnershipError extends SharedIndexError {}

export function refuseOverlayOwnership(overlay: LockedOverlay): never {
  throw new OverlayOwnershipError('incompatible', `Unsafe shared index path: ${overlay.location.directory} (${unknownOverlayOwner})`);
}

export function overlayFileIdentity(filename: string): string {
  const info = fs.lstatSync(filename, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || (process.getuid && info.uid !== BigInt(process.getuid()))) {
    throw new SharedIndexError('incompatible', `Unsafe shared index file: ${filename}`);
  }
  return `${info.dev}:${info.ino}`;
}

export function checkOverlayEntry(overlay: LockedOverlay, expected: string): void {
  if (overlayFileIdentity(overlay.filename) !== expected) refuseOverlayOwnership(overlay);
}

export function readOverlayMetadata(
  overlay: LockedOverlay, owner: string | undefined, expected?: string, requireSealedOverlay = false,
): Map<string, string> {
  if (!owner) refuseOverlayOwnership(overlay);
  const identity = expected ?? overlayFileIdentity(overlay.filename);
  // The durable owner row must be read without opening or recovering a journal.
  const { db } = createDatabase(overlay.filename, { readOnly: true, immutable: true, verifyLegacyFile: true, requireSealedOverlay });
  try { return checkOverlayOwner(db, overlay, owner, identity); } finally { db.close(); }
}

export function checkOverlayOwner(
  db: SqliteDatabase, overlay: LockedOverlay, owner: string, expected: string,
): Map<string, string> {
  const opened = db.prepare('PRAGMA database_list').all().find((entry: { name: string }) => entry.name === 'main')?.file;
  // SQLite can resolve the descriptor-relative path before its VFS opens the file.
  // Compare the VFS pathname to the anchored entry on both sides of the VFS's own inode check.
  if (typeof opened !== 'string' || overlayFileIdentity(opened) !== expected ||
      db.hasMovedFromPath?.() !== false || overlayFileIdentity(opened) !== expected) {
    refuseOverlayOwnership(overlay);
  }
  checkOverlayEntry(overlay, expected);
  const saved = metadata(db, 'main');
  if (saved.get(META.overlayOwner) !== owner) refuseOverlayOwnership(overlay);
  return saved;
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

interface BaseSupplier {
  bucket: string;
  receiptKey: string | undefined;
}

function readSourceBucket(checkout: SharedCheckout, generation: string): string | undefined {
  checkWithdrawalMarker(path.join(checkout.repoDir, 'withdrawn', generation), generation);
  if (!checkout.consumerRoot) return undefined;
  const filename = path.join(generationDirectory(checkout.repoDir, generation), 'source-bucket');
  try {
    ownedEntry(filename);
    return fs.readFileSync(filename, 'utf8').trimEnd();
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function readBaseSupplier(checkout: SharedCheckout, generation: string): BaseSupplier | null {
  const bucket = readSourceBucket(checkout, generation);
  return bucket === undefined ? null : { bucket, receiptKey: supplyingReceiptKey(checkout, generation) };
}

function checkBaseSupplier(checkout: SharedCheckout, generation: string, supplier: BaseSupplier | null): void {
  if (readSourceBucket(checkout, generation) !== supplier?.bucket) {
    throw new SharedIndexError('incompatible', `The supplying bucket for base ${generation} changed while it was open`);
  }
}

export function refreshBaseMarks(
  checkout: SharedCheckout, generation: string, readOnly = false, supplier = readBaseSupplier(checkout, generation),
): void {
  if (!supplier || !checkout.consumerRoot) return;
  const { bucket, receiptKey } = supplier;
  const filename = path.join(checkout.store, 'marks-read');
  if (hasFreshObservation(readMarksObservation(filename, receiptKey, bucket))) return;
  if (readOnly) {
    throw new SharedIndexError('incompatible', `No fresh withdrawal observation for base ${generation} from ${bucket}`);
  }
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

export function checkBaseForRelease(
  checkout: SharedCheckout, generation: string, readOnly = false, supplier?: BaseSupplier | null,
): void {
  if (readOnly) checkLocalBase(checkout, generation);
  if (supplier !== undefined) checkBaseSupplier(checkout, generation, supplier);
  refreshBaseMarks(checkout, generation, readOnly, supplier);
  if (supplier !== undefined) checkBaseSupplier(checkout, generation, supplier);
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
  return new Map(db.prepare(`SELECT key, value FROM ${schema}.project_metadata WHERE key IN (?, ?, ?, ?, ?)`)
    .all(META.repo, META.generation, META.engine, META.refusal, META.overlayOwner).map(row => [row.key, row.value]));
}

function matchesBase(values: Map<string, string>, repo: string, generation: string): boolean {
  return values.get(META.repo) === repo && values.get(META.engine) === engineId && values.get(META.generation) === generation;
}

export function checkStoredBaseMetadata(db: SqliteDatabase, repo: string, generation: string): void {
  if (!matchesBase(metadata(db, 'main'), repo, generation)) {
    throw new SharedIndexError('incompatible', `Invalid base metadata for ${generation}`);
  }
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

export interface OpenSharedIndex {
  status: SharedIndex;
  connection: DatabaseConnection | null;
}

const sharedReadPolicies = new WeakMap<SharedIndex, { supplier: BaseSupplier | null; degraded: boolean }>();

export function isDegradedSharedRead(status: SharedIndex): boolean {
  return sharedReadPolicies.get(status)?.degraded === true;
}

export function checkSharedReadForRelease(checkout: SharedCheckout, status: SharedIndex): void {
  const policy = sharedReadPolicies.get(status);
  if (!policy || !status.generation) throw new Error('Shared reply has no leased base');
  checkBaseForRelease(checkout, status.generation, policy.degraded, policy.supplier);
}

export function openSharedIndex(checkout: SharedCheckout): OpenSharedIndex {
  const location = overlayLocation(checkout);
  const overlay = lockOverlay(location, 'shared');
  if (!overlay) return withoutOverlay(checkout, sharedStatus(checkout));
  try {
    const opened = openLockedSharedIndex(checkout, overlay, 'read');
    if (opened.connection) return opened;
    overlay.release();
    return opened;
  } catch (error) {
    overlay.release();
    throw error;
  }
}

function sharedStatus({ store, repository: { repo } }: SharedCheckout): SharedIndex {
  return { mode: 'shared', repo, store, engine: engineHash, generation: null, differences: null, state: 'base-missing' };
}

export function openLockedSharedIndex(
  checkout: SharedCheckout, overlay: LockedOverlay, purpose: 'read' | 'verify', owner?: string,
): OpenSharedIndex {
  const status = sharedStatus(checkout);
  const { repo } = status;
  const { repoDir } = checkout;
  const filename = overlay.filename;
  let connection: DatabaseConnection | undefined;
  let expected: string;
  try {
    try {
      expected = overlayFileIdentity(filename);
    } catch (error) {
      if (missing(error)) return withoutOverlay(checkout, status);
      throw error;
    }
    const binding = owner === undefined
      ? readOverlayBinding(checkout.root, overlay, readOverlayOwnerRecord(filename), purpose)
      : { id: owner, degraded: false };
    if (!binding) refuseOverlayOwnership(overlay);
    const { id: verifiedOwner, degraded } = binding;
    const saved = readOverlayMetadata(overlay, verifiedOwner, expected, degraded);
    const generation = saved.get(META.generation);
    if (!generationName(generation) || !matchesBase(saved, repo, generation)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    status.generation = generation;
    const baseDir = generationDirectory(repoDir, generation);
    const supplier = readBaseSupplier(checkout, generation);
    checkBaseForRelease(checkout, generation, degraded, supplier);
    const marker = readRefusalMarker(filename);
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
    connection = DatabaseConnection.openShared(filename, path.join(baseDir, 'codegraph.db'), purpose,
      purpose === 'read' ? overlay.release : undefined, () => {
        checkLocalBase(checkout, generation);
        checkBaseSupplier(checkout, generation, supplier);
      }, db => {
        const reopened = checkOverlayOwner(db, overlay, verifiedOwner, expected);
        if (!matchesBase(reopened, repo, generation) || reopened.get(META.refusal) !== saved.get(META.refusal)) {
          unsafeOverlayDirectory(overlay.location.directory, 'the overlay changed while acquiring the base lease');
        }
      }, degraded);
    if (!matchesBase(metadata(connection.getDb(), 'base'), repo, generation)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    const differences = connection.sharedDifferenceCount;
    if (differences === null) throw new SharedIndexError('incompatible', 'Invalid overlay difference count');
    sharedReadPolicies.set(status, { supplier, degraded });
    if (!degraded && purpose === 'read') registerOverlay(checkout, verifiedOwner, generation, engineHash);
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
    connection?.close();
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
