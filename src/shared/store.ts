import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { DIRECTORY_TOKEN_NAME, readDirectoryToken } from '../db/fts-scorer';
import { getCodeGraphDir } from '../directory';
import type { SharedCheckout } from './config';
import { atomicWrite, exclusivelyLocked, fileIdentity, fsyncPath, holdLock, openOwnedDirectory, ownedEntry, missing, tryLock,
  type HeldFileLock } from './files';
import { readOverlayPublicationRevision, SHARED_DIFFERENCES_KEY, SHARED_GENERATION_KEY,
  SHARED_OVERLAY_PUBLICATION_REVISION, SHARED_OVERLAY_WAL_VERIFICATION } from './attachment';
import { isInputWitness, type InputWitness } from './witnesses';
import type { InputFile } from './snapshot';
import { runConsumerCommand } from './consumer-command';
import { engine, engineHash, engineId } from './engine-id';
import { checkDirectoryAlias, checkoutHash, checkoutIdentity, createCheckoutWitness, createDirectoryIdentity,
  directoryIdentity, ensureCheckoutIdentity, hasInterruptedOverlayPublication, readOverlayRegistration, registerOverlay,
  relocateOverlayRegistration, withOverlayRegistrationLock,
  type DirectoryBinding, type DirectoryObservation } from './registry';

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
  publicationRevision: number | null;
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
  publicationRevision: SHARED_OVERLAY_PUBLICATION_REVISION,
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
  const value: BaseManifest | null = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (value === null || value.generation !== generation ||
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

export function readManifest(repoDir: string, generation: string): BaseManifest {
  const value = readManifestFile(repoDir, generation);
  if (JSON.stringify(value.engine) !== engineId) {
    throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
  }
  return value;
}

/** The local builder can replace its pointer after sealing the new base format. */
export function readPublishedBuildManifest(repoDir: string, generation: string, repo: string): BaseManifest | null {
  const value = readManifestFile(repoDir, generation);
  if (value.repo !== repo) throw new Error('Published base belongs to another repository');
  const publishedEngine = JSON.stringify(value.engine);
  if (publishedEngine === engineId) return value;
  const { baseFormat: _baseFormat, ...previousEngine } = engine;
  if (publishedEngine === JSON.stringify(previousEngine)) return null;
  throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
}

const overlayOwnerName = '.shared-overlay-owner';
const unknownOverlayOwner = 'checkout ownership is unknown because the index ownership record does not match this checkout. ' +
  'If the index path is a link, replace the link with a fresh directory inside this checkout. Then run "codegraph init --force"';

function isDirectoryTokenEntry(name: string): boolean {
  return name === DIRECTORY_TOKEN_NAME || (name.startsWith(`${DIRECTORY_TOKEN_NAME}.`) && name.endsWith('.tmp'));
}

function isSharedOverlayEntry(name: string): boolean {
  return name === overlayOwnerName ||
    /^overlay-[a-f0-9]{64}\.db(?:-wal|-shm|-journal|\.refusal)?$/.test(name) ||
    /^\.overlay-[a-zA-Z0-9]{6}$/.test(name);
}

function hasSharedIndexEntries(directory: string): boolean {
  return fs.readdirSync(directory).some(name => isSharedOverlayEntry(name) || isDirectoryTokenEntry(name));
}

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
  root: string;
  entry: string;
  directory: string;
  insideCheckout: boolean;
}

export function overlayLocation(checkout: Pick<SharedCheckout, 'root'>): OverlayLocation {
  const local = getCodeGraphDir(checkout.root);
  const entry = fs.lstatSync(local, { throwIfNoEntry: false });
  if (!entry) return { root: checkout.root, entry: local, directory: local, insideCheckout: true };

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
  return { root: checkout.root, entry: local, directory, insideCheckout };
}

export function overlayPath(checkout: Pick<SharedCheckout, 'root'>): string {
  return path.join(overlayLocation(checkout).directory, overlayName);
}

type OverlayLockMode = 'shared' | 'wait-exclusive' | 'try-shared' | 'try-exclusive';

export interface LockedOverlay {
  filename: string;
  location: OverlayLocation;
  mode: OverlayLockMode;
  checkoutIdentity: () => DirectoryObservation;
  directoryIdentity: () => DirectoryObservation;
  verifyUnboundToken: () => void;
  lockCheckoutIdentity: () => HeldFileLock;
  createDirectoryIdentity: () => DirectoryObservation;
  verifyDirectory: () => void;
  /** Whether this holds shared-init.lock exclusively now. A writer holds it shared while it builds. */
  readersExcluded: () => boolean;
  /**
   * A writer's: holds shared-init.lock shared, so that readers read the published
   * overlay while it builds (ruling 219). With `vouch`, it first takes the
   * live-marker lock, which tells readers that the pending marker on disk is this
   * writer's own and that it has published nothing since readers could read.
   * Without an argument it shares again as it last did, and does nothing if it
   * never shared.
   */
  shareWithReaders: (vouch?: boolean) => void;
  /** A writer's: holds shared-init.lock exclusively again, waiting for open readers, then stops vouching. */
  excludeReaders: () => void;
  /** A reader's: whether a live writer vouches for the pending marker now. */
  writerVouches: () => boolean;
  release: () => void;
}

/**
 * Writers (`init`, `sync` and `uninit`) serialize on this lock for their whole
 * run. A writer takes it before shared-init.lock and never waits for it while it
 * holds shared-init.lock, because the writer that holds it may need
 * shared-init.lock exclusively to publish.
 */
const WRITER_LOCK = 'shared-writer.lock';
/** Held exclusively by a writer while readers may read past its own pending marker. */
const LIVE_MARKER_LOCK = 'shared-live-marker.lock';

interface HeldCheckout {
  fd: number;
  indexIdentity?: string;
}

interface HeldSiblingCheckout extends HeldCheckout {
  verifyDirectory: () => void;
}

export function lockOverlay(
  location: OverlayLocation, mode: OverlayLockMode,
  { create, siblingOf, writer = false }: { create?: HeldCheckout; siblingOf?: HeldSiblingCheckout; writer?: boolean } = {},
): LockedOverlay | undefined {
  const { root, entry, directory, insideCheckout } = location;
  let fd: number;
  try {
    fd = openOwnedDirectory(directory);
  } catch (error) {
    if (missing(error) && insideCheckout) return undefined;
    throw error;
  }
  let unlock: (() => void) | undefined;
  let exclusive = mode === 'wait-exclusive' || mode === 'try-exclusive';
  let writerUnlock: (() => void) | undefined;
  let vouchUnlock: (() => void) | undefined;
  let rootFd = -1;
  const release = () => {
    if (fd < 0) return;
    try { vouchUnlock?.(); } finally {
      try { unlock?.(); } finally {
        try { writerUnlock?.(); } finally {
          try { if (rootFd >= 0) fs.closeSync(rootFd); } finally { fs.closeSync(fd); fd = -1; }
        }
      }
    }
  };
  try {
    if (process.platform !== 'linux') {
      unsafeOverlayDirectory(directory, 'shared overlay ownership requires the bundled Linux release');
    }
    // A bind mount can give the already locked directory another pathname.
    if (siblingOf && fileIdentity(fs.fstatSync(fd, { bigint: true })) === siblingOf.indexIdentity) {
      release();
      return undefined;
    }
    if (create && fileIdentity(fs.fstatSync(fd, { bigint: true })) !== create.indexIdentity) {
      refuseOverlayOwnership({ location });
    }
    rootFd = openOwnedDirectory(root);
    const anchor = `/proc/self/fd/${fd}`;
    const filename = path.join(anchor, overlayName);
    const lock = path.join(anchor, 'shared-init.lock');
    const verifyDirectory = () => {
      const held = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      const logical = fs.statSync(entry, { bigint: true, throwIfNoEntry: false });
      if (held.dev !== current?.dev || held.ino !== current.ino || !current.isDirectory() ||
          held.dev !== logical?.dev || held.ino !== logical.ino) {
        unsafeOverlayDirectory(directory, 'the resolved data directory changed while opening the overlay');
      }
      const heldRoot = fs.fstatSync(rootFd, { bigint: true });
      if (heldRoot.dev === held.dev && heldRoot.ino === held.ino) {
        unsafeOverlayDirectory(directory, 'the index directory aliases the checkout root');
      }
      const currentRoot = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
      if (heldRoot.dev !== currentRoot?.dev || heldRoot.ino !== currentRoot.ino || !currentRoot.isDirectory()) {
        unsafeOverlayDirectory(root, 'the checkout root changed while opening the overlay');
      }
      const checkout = siblingOf ?? create;
      if (checkout) {
        const originalRoot = fs.fstatSync(checkout.fd, { bigint: true });
        if (heldRoot.dev !== originalRoot.dev || heldRoot.ino !== originalRoot.ino) {
          unsafeOverlayDirectory(root, 'the checkout root changed while opening the overlay');
        }
        siblingOf?.verifyDirectory();
      }
    };
    if (siblingOf || create) verifyDirectory();
    try {
      unlock = holdLock(lock, mode, { existing: true, verifyEntry: true });
    } catch (error) {
      if (!missing(error)) throw error;
      if (!insideCheckout || hasSharedIndexEntries(anchor)) {
        // Another initializer may have installed the lock after the first lookup.
        try {
          unlock = holdLock(lock, mode, { existing: true, verifyEntry: true });
        } catch (retryError) {
          if (!missing(retryError)) throw retryError;
          unsafeOverlayDirectory(directory, unknownOverlayOwner);
        }
      } else if (create) {
        verifyDirectory();
        try {
          unlock = holdLock(lock, mode, { verifyEntry: true });
        } catch (lockError) {
          unsafeOverlayDirectory(directory, lockError instanceof Error ? lockError.message : String(lockError));
        }
      } else {
        release();
        return undefined;
      }
    }
    if (writer) {
      if (!exclusive) throw new Error('A shared index writer needs the exclusive overlay lock');
      const writerLock = path.join(anchor, WRITER_LOCK);
      writerUnlock = tryLock(writerLock, 'try-exclusive', { verifyEntry: true });
      if (!writerUnlock) {
        if (mode === 'try-exclusive') throw new Error(`Could not lock ${writerLock}: another command holds the lock`);
        // Another writer holds it, and may hold shared-init.lock shared while it
        // builds: release shared-init.lock before waiting, then take it again.
        const waiting = unlock!;
        unlock = undefined;
        waiting();
        writerUnlock = holdLock(writerLock, 'wait-exclusive', { verifyEntry: true });
        unlock = holdLock(lock, mode, { existing: true, verifyEntry: true });
      }
    }
    verifyDirectory();
    const liveMarkerLock = path.join(anchor, LIVE_MARKER_LOCK);
    let vouching: boolean | undefined;
    const requireWriter = () => {
      if (!writer) throw new Error('Only a shared index writer lets readers in while it builds');
    };
    return {
      filename, location, mode, verifyDirectory, release,
      readersExcluded: () => exclusive && unlock !== undefined,
      shareWithReaders: (vouch = vouching) => {
        requireWriter();
        if (vouch === undefined || !exclusive) return;
        verifyDirectory();
        vouching = vouch;
        if (vouch) {
          // Only writers take this lock, and they serialize on the writer lock.
          vouchUnlock = tryLock(liveMarkerLock, 'try-exclusive', { verifyEntry: true });
          if (!vouchUnlock) throw new Error(`Could not lock ${liveMarkerLock}: another command holds the lock`);
        }
        const held = unlock;
        unlock = undefined;
        exclusive = false;
        held?.();
        unlock = holdLock(lock, 'shared', { existing: true, verifyEntry: true });
      },
      excludeReaders: () => {
        requireWriter();
        if (exclusive && unlock) return;
        const held = unlock;
        unlock = undefined;
        held?.();
        unlock = holdLock(lock, 'wait-exclusive', { existing: true, verifyEntry: true });
        exclusive = true;
        // No reader is open now, so none can have read past the marker on this writer's word.
        const vouched = vouchUnlock;
        vouchUnlock = undefined;
        vouched?.();
        verifyDirectory();
      },
      writerVouches: () => {
        try { return exclusivelyLocked(liveMarkerLock); } catch (error) {
          if (missing(error)) return false;
          throw error;
        }
      },
      checkoutIdentity: () => directoryIdentity(rootFd, root),
      directoryIdentity: () => directoryIdentity(fd, directory),
      verifyUnboundToken: () => { readDirectoryToken(fd); },
      lockCheckoutIdentity: () => {
        const lock = holdLock(`/proc/self/fd/${rootFd}/.`, 'try-exclusive', { directory: true });
        try {
          verifyDirectory();
          if (fileIdentity(fs.fstatSync(rootFd, { bigint: true })) !== fileIdentity(fs.fstatSync(lock.fd, { bigint: true }))) {
            refuseOverlayOwnership({ location });
          }
          return lock;
        } catch (error) {
          lock();
          throw error;
        }
      },
      createDirectoryIdentity: () => createDirectoryIdentity(fd, directory),
    };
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
  return readOverlayBinding(checkout, overlay, record)?.id;
}

interface OverlayBinding {
  id: string;
  checkout: DirectoryBinding;
  index: DirectoryBinding;
  predecessor?: string;
  publicationRevisionFloor?: number;
}

type ObservedOverlayBinding = OverlayBinding & {
  checkout: DirectoryObservation;
  index: DirectoryObservation;
  update?: { record: string; moved: Array<{ from: string; to: string }> };
};

function boundPath(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value) && path.resolve(value) === value;
}

function isDirectoryBinding(value: unknown): value is DirectoryBinding {
  const binding = value as Partial<DirectoryBinding> | null | undefined;
  return boundPath(binding?.path) && typeof binding?.token === 'string' && /^[a-f0-9]{32}$/.test(binding.token);
}

type OverlayCheckout = Pick<SharedCheckout, 'root'> & Partial<Pick<SharedCheckout, 'repoDir'>>;

function parseOverlayBinding(record: string | undefined): OverlayBinding | undefined {
  if (!record?.startsWith('v5 ')) return undefined;
  let saved: Partial<OverlayBinding> | null;
  try { saved = JSON.parse(record.slice(3)); } catch { return undefined; }
  if (!saved || typeof saved.id !== 'string' || !/^[a-f0-9]{64}$/.test(saved.id) ||
      !isDirectoryBinding(saved.checkout) || !isDirectoryBinding(saved.index) ||
      (saved.predecessor !== undefined && (typeof saved.predecessor !== 'string' || !/^[a-f0-9]{64}$/.test(saved.predecessor))) ||
      (saved.publicationRevisionFloor !== undefined &&
        (!Number.isSafeInteger(saved.publicationRevisionFloor) || saved.publicationRevisionFloor < 1))) {
    return undefined;
  }
  return saved as OverlayBinding;
}

export function readOverlayBinding(
  checkout: OverlayCheckout,
  overlay: LockedOverlay,
  record = readOverlayOwnerRecord(overlay.filename),
): ObservedOverlayBinding | undefined {
  if (!record?.startsWith('v5 ')) return undefined;
  const saved = parseOverlayBinding(record);
  if (!saved) refuseOverlayOwnership(overlay);
  overlay.verifyDirectory();
  const currentCheckout = overlay.checkoutIdentity();
  const currentIndex = overlay.directoryIdentity();
  if (saved.checkout.token !== currentCheckout.token || saved.index.token !== currentIndex.token) refuseOverlayOwnership(overlay);
  checkBindingAliases(checkout, overlay.location, saved, currentCheckout, currentIndex);
  overlay.verifyDirectory();
  const binding = { id: saved.id, checkout: currentCheckout, index: currentIndex, predecessor: saved.predecessor,
    publicationRevisionFloor: saved.publicationRevisionFloor };
  const pairs = [[saved.checkout, currentCheckout], [saved.index, currentIndex]] as const;
  const changed = pairs.some(([before, after]) =>
    before.path !== after.path || before.device !== after.device || before.inode !== after.inode);
  if (!changed) return binding;
  const moved = pairs.filter(([before, after]) => before.path !== after.path)
    .map(([before, after]) => ({ from: before.path, to: after.path }));
  return { ...binding, update: { record: `v5 ${JSON.stringify(binding)}\n`, moved } };
}

/** Reserve the revision durably before publishing or removing its database. */
export function retainOverlayPublicationRevision(
  checkout: SharedCheckout, overlay: LockedOverlay, owner: string, revision: number,
  newOwnerRecord?: string,
): void {
  const record = newOwnerRecord ?? readOverlayOwnerRecord(overlay.filename);
  const saved = parseOverlayBinding(record);
  if (saved?.id !== owner || readOverlayBinding(checkout, overlay, record)?.id !== owner) refuseOverlayOwnership(overlay);
  if (revision <= (saved.publicationRevisionFloor ?? 0)) return;
  atomicWrite(overlayOwnerPath(overlay.filename), `v5 ${JSON.stringify({ ...saved, publicationRevisionFloor: revision })}\n`);
}

function checkBindingAliases(
  checkout: OverlayCheckout, location: { root: string; entry: string }, saved: OverlayBinding,
  currentCheckout: DirectoryObservation, currentIndex: DirectoryObservation,
): void {
  checkDirectoryAlias(currentCheckout, saved.checkout.path, location);
  checkDirectoryAlias(currentIndex, saved.index.path, location);
  if (!checkout.repoDir) return;
  const registration = readOverlayRegistration({ repoDir: checkout.repoDir }, saved.id);
  if (registration === undefined) return;
  const registered = JSON.parse(registration) as { checkout?: unknown; directory?: unknown } | null;
  if (boundPath(registered?.checkout)) checkDirectoryAlias(currentCheckout, registered.checkout, location);
  if (boundPath(registered?.directory)) checkDirectoryAlias(currentIndex, registered.directory, location);
}

export function updateOverlayBinding(checkout: SharedCheckout, overlay: LockedOverlay, owner: string, databaseOwner = owner): void {
  if (!overlay.readersExcluded()) {
    throw new Error('Updating the overlay owner requires the exclusive overlay lock');
  }
  withOverlayRegistrationLock(checkout, overlay.verifyDirectory, () => {
    const binding = readOverlayBinding(checkout, overlay);
    if (binding?.id !== owner) refuseOverlayOwnership(overlay);
    if (!binding.update) return;
    if (fs.lstatSync(overlay.filename, { throwIfNoEntry: false })) readOverlayMetadata(overlay, databaseOwner);
    if (binding.update.moved.length) relocateOverlayRegistration(checkout, owner, overlay.location.directory);
    atomicWrite(overlayOwnerPath(overlay.filename), binding.update.record);
    for (const { from, to } of binding.update.moved) {
      console.warn(`Moved CodeGraph directory from ${JSON.stringify(from)} to ${JSON.stringify(to)}`);
    }
  });
}

export function checkInterruptedMigration(
  root: string, overlay: LockedOverlay, binding: ObservedOverlayBinding, error: unknown,
): string {
  if (!(error instanceof OverlayOwnershipError) || !binding.predecessor) throw error;
  requireLocalOverlayForRebuild(root, overlay);
  readOverlayMetadata(overlay, binding.predecessor);
  return binding.predecessor;
}

export function requireLocalOverlayForRebuild(root: string, overlay: LockedOverlay): void {
  const directory = getCodeGraphDir(root);
  if (!overlay.location.insideCheckout || overlay.location.directory !== directory ||
      !fs.lstatSync(directory).isDirectory()) refuseOverlayOwnership(overlay);
  const entry = directory.replace(/[ \t\n\\]/g, char => `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`);
  const mounted = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(line => {
    const mountpoint = line.split(' ', 5)[4];
    return mountpoint === entry || mountpoint?.startsWith(`${entry}/`);
  });
  if (mounted) refuseOverlayOwnership(overlay);
  overlay.verifyDirectory();
}

export function legacyOverlayOwnerForRebuild(root: string, overlay: LockedOverlay, record: string): string | undefined {
  const saved = /^v3 ([a-f0-9]{64}) [a-f0-9]{64} [a-f0-9]{64} [a-f0-9-]{36}\n$/.exec(record);
  if (!saved) return undefined;
  requireLocalOverlayForRebuild(root, overlay);
  const identity = checkoutIdentity(root, true);
  if (!identity || saved[1] !== checkoutHash(identity)) refuseOverlayOwnership(overlay);
  const owner = checkoutHash(record);
  if (fs.lstatSync(overlay.filename, { throwIfNoEntry: false })) {
    readOverlayMetadata(overlay, owner);
    return owner;
  }
  // A version or settings change may select a new engine slot.
  const directory = path.dirname(overlay.filename);
  for (const name of fs.readdirSync(directory)) {
    if (!/^overlay-[a-f0-9]{64}\.db$/.test(name)) continue;
    try {
      readOverlayMetadata({ ...overlay, filename: path.join(directory, name) }, owner);
      return owner;
    } catch {
      // Other engines' unreadable or unrelated files stay in place.
    }
  }
  refuseOverlayOwnership(overlay);
}

/** The source list can be older than the overlay. Classify the overlay before refreshing it or probing legacy SQLite. */
export function withUnlistedOverlay<T>(checkout: OverlayCheckout, proceed: (migrate: boolean) => T, rebuildLegacy = false): T {
  const { root } = checkout;
  const directory = getCodeGraphDir(root);
  let hasEntries: boolean;
  try {
    const entries = fs.readdirSync(directory);
    // The retiree can publish a directory token for a still-legacy database.
    // A token paired with the shared lock can instead be an interrupted init.
    hasEntries = entries.some(isSharedOverlayEntry) ||
      (entries.includes('shared-init.lock') && entries.some(isDirectoryTokenEntry));
  } catch (error) {
    if (!missing(error) && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    hasEntries = false;
  }
  if (!hasEntries) return proceed(false);
  const overlay = lockOverlay(overlayLocation(checkout), 'shared');
  if (!overlay) throw new SharedIndexError('incompatible', `Could not verify the shared overlay at ${directory}`);
  try {
    const record = readOverlayOwnerRecord(overlay.filename);
    const binding = readOverlayBinding(checkout, overlay, record);
    if (binding) {
      if (!checkout.repoDir) refuseOverlayOwnership(overlay);
      try {
        if (fs.lstatSync(overlay.filename, { throwIfNoEntry: false })) readOverlayMetadata(overlay, binding.id);
      } catch (error) {
        if (!rebuildLegacy) throw error;
        checkInterruptedMigration(root, overlay, binding, error);
        const selection = proceed(true);
        if (selection) return selection;
        throw error;
      }
      return proceed(false);
    }
    if (rebuildLegacy) {
      const tokenOnly = record === undefined && !fs.readdirSync(path.dirname(overlay.filename)).some(isSharedOverlayEntry);
      if (tokenOnly) {
        requireLocalOverlayForRebuild(root, overlay);
        overlay.verifyUnboundToken();
      }
      if (tokenOnly || (record !== undefined && legacyOverlayOwnerForRebuild(root, overlay, record))) {
        const selection = proceed(true);
        if (selection) return selection;
      }
    }
    refuseOverlayOwnership(overlay);
  } finally {
    overlay.release();
  }
}

function lockSiblingOverlay(
  location: OverlayLocation, mode: 'try-shared' | 'try-exclusive', siblingOf: HeldSiblingCheckout,
): LockedOverlay | undefined {
  try {
    return lockOverlay(location, mode, { siblingOf });
  } catch (error) {
    throw new SharedIndexError('incompatible', `Could not lock sibling overlay at ${location.directory} (${String(error)})`);
  }
}

interface AuthenticatedSibling {
  identity: DirectoryObservation;
  verify: () => void;
  release: () => void;
}

function authenticatedCheckoutIdentity(
  checkout: SharedCheckout, target: OverlayLocation, siblingOf: HeldSiblingCheckout,
): AuthenticatedSibling | undefined {
  const { root } = checkout;
  const token = readDirectoryToken(siblingOf.fd);
  if (!token) return undefined;
  const anchor = `/proc/self/fd/${siblingOf.fd}`;
  let inaccessible: { entry: string; code: string } | undefined;
  for (const child of fs.readdirSync(anchor, { withFileTypes: true })) {
    if (child.name === '.git' || (!child.isDirectory() && !child.isSymbolicLink())) continue;
    const entry = path.join(root, child.name);
    const heldEntry = path.join(anchor, child.name);
    let directory: string;
    try {
      if (!fs.lstatSync(path.join(heldEntry, overlayOwnerName), { throwIfNoEntry: false })) continue;
      directory = fs.realpathSync.native(heldEntry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (missing(error) || code === 'ENOTDIR') continue;
      if (code === 'EACCES' || code === 'EPERM') {
        inaccessible ??= { entry, code };
        continue;
      }
      throw error;
    }
    if (directory === root || directory === target.directory) continue;
    siblingOf.verifyDirectory();
    const location = { root, entry, directory, insideCheckout: isInCheckout(directory, root) };
    let sibling = lockSiblingOverlay(location, 'try-shared', siblingOf);
    if (!sibling) continue;
    let retained = false;
    try {
      const record = readOverlayOwnerRecord(sibling.filename);
      if (parseOverlayBinding(record)?.checkout.token !== token) continue;
      const binding = readOverlayBinding(checkout, sibling, record);
      if (!binding) refuseOverlayOwnership(sibling);
      if (binding.update) {
        sibling.release();
        sibling = lockSiblingOverlay(location, 'try-exclusive', siblingOf);
        if (!sibling || fileIdentity(fs.statSync(path.dirname(sibling.filename), { bigint: true })) !==
            `${binding.index.device}:${binding.index.inode}`) refuseOverlayOwnership({ location });
        updateOverlayBinding(checkout, sibling, binding.id);
      }
      siblingOf.verifyDirectory();
      const authenticatedSibling = sibling;
      const verify = () => {
        if (readOverlayBinding(checkout, authenticatedSibling)?.id !== binding.id) refuseOverlayOwnership(authenticatedSibling);
      };
      retained = true;
      return { identity: binding.checkout, verify, release: sibling.release };
    } finally {
      if (!retained) sibling?.release();
    }
  }
  if (inaccessible) {
    const { entry, code } = inaccessible;
    unsafeOverlayDirectory(entry, `checkout ownership is unknown: cannot inspect the sibling owner record (${code})`);
  }
  return undefined;
}

export interface OverlayOwnerAdmission extends HeldSiblingCheckout {
  sibling?: AuthenticatedSibling;
  release: () => void;
}

function unboundOverlayIdentity(location: OverlayLocation): string | undefined {
  let fd: number;
  try {
    fd = openOwnedDirectory(location.directory);
  } catch (error) {
    if (missing(error) && location.entry === location.directory) return undefined;
    throw error;
  }
  try {
    const anchor = `/proc/self/fd/${fd}`;
    if (fs.lstatSync(path.join(anchor, 'shared-init.lock'), { throwIfNoEntry: false }) || hasSharedIndexEntries(anchor)) {
      refuseOverlayOwnership({ location });
    }
    return fileIdentity(fs.fstatSync(fd, { bigint: true }));
  } finally {
    fs.closeSync(fd);
  }
}

export function classifyNewOverlayOwner(
  checkout: SharedCheckout, location: OverlayLocation, overlay?: LockedOverlay,
): OverlayOwnerAdmission {
  if (!location.insideCheckout) refuseOverlayOwnership({ location });
  const lock = overlay?.lockCheckoutIdentity() ??
    holdLock(location.root, 'try-exclusive', { directory: true, verifyEntry: true });
  try {
    ownedEntry(location.root, true);
    const indexIdentity = overlay
      ? fileIdentity(fs.statSync(path.dirname(overlay.filename), { bigint: true }))
      : unboundOverlayIdentity(location);
    const verifyCheckout = () => {
      lock.revalidate();
      overlay?.verifyDirectory();
    };
    const verifyDirectory = () => {
      verifyCheckout();
      if (overlay) return;
      const current = overlayLocation(checkout);
      if (current.entry !== location.entry || current.directory !== location.directory ||
          current.insideCheckout !== location.insideCheckout || unboundOverlayIdentity(current) !== indexIdentity) {
        refuseOverlayOwnership({ location });
      }
    };
    verifyDirectory();
    const held = { fd: lock.fd, indexIdentity, verifyDirectory: verifyCheckout };
    const sibling = authenticatedCheckoutIdentity(checkout, location, held);
    try {
      verifyDirectory();
    } catch (error) {
      sibling?.release();
      throw error;
    }
    return {
      ...held, verifyDirectory, sibling,
      release: () => { try { sibling?.release(); } finally { lock(); } },
    };
  } catch (error) {
    lock();
    throw error;
  }
}

export interface OverlayOwner {
  id: string;
  record?: string;
  verify?: () => void;
}

export function newOverlayOwner(
  checkout: SharedCheckout, overlay: LockedOverlay, admission: OverlayOwnerAdmission, predecessor?: string,
): OverlayOwner {
  overlay.verifyDirectory();
  const { fd, sibling } = admission;
  ensureCheckoutIdentity(checkout.root);
  overlay.verifyDirectory();
  const binding: OverlayBinding = {
    id: checkoutHash(randomUUID()),
    checkout: sibling?.identity ?? createCheckoutWitness(checkout.root, fd, overlay.verifyDirectory),
    index: overlay.createDirectoryIdentity(),
    predecessor,
  };
  overlay.verifyDirectory();
  return { id: binding.id, record: `v5 ${JSON.stringify(binding)}\n`, verify: sibling?.verify };
}

export class OverlayOwnershipError extends SharedIndexError {}

export function refuseOverlayOwnership(overlay: Pick<LockedOverlay, 'location'>): never {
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
  overlay: LockedOverlay, owner: string | undefined, expected?: string,
): Map<string, string> {
  if (!owner) refuseOverlayOwnership(overlay);
  const identity = expected ?? overlayFileIdentity(overlay.filename);
  // The durable owner row must be read without opening or recovering a journal.
  const { db } = createDatabase(overlay.filename, { readOnly: true, immutable: true, verifyLegacyFile: true });
  try { return checkOverlayOwner(db, overlay, owner, identity); } finally { db.close(); }
}

export function checkOverlayHandle(db: SqliteDatabase, overlay: LockedOverlay, expected: string): void {
  const opened = db.prepare('PRAGMA database_list').all().find((entry: { name: string }) => entry.name === 'main')?.file;
  overlay.verifyDirectory();
  if (opened !== overlay.filename || db.hasMovedFromPath?.() !== false) refuseOverlayOwnership(overlay);
  checkOverlayEntry(overlay, expected);
}

export function checkOverlayOwner(
  db: SqliteDatabase, overlay: LockedOverlay, owner: string, expected: string,
): Map<string, string> {
  checkOverlayHandle(db, overlay, expected);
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

class BaseSupplierError extends SharedIndexError {
  constructor(detail: string) {
    super('incompatible', detail);
  }
}

function readSourceBucket(checkout: SharedCheckout, generation: string): string | undefined {
  checkWithdrawalMarker(path.join(checkout.repoDir, 'withdrawn', generation), generation);
  if (!checkout.consumerRoot) return undefined;
  const base = generationDirectory(checkout.repoDir, generation);
  checkWithdrawalMarker(path.join(base, 'withdrawn'), generation);
  const filename = path.join(base, 'source-bucket');
  try {
    ownedEntry(filename);
    return fs.readFileSync(filename, 'utf8').replace(/\n$/, '') || undefined;
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function readBaseSupplier(checkout: SharedCheckout, generation: string): BaseSupplier | null {
  const bucket = readSourceBucket(checkout, generation);
  if (!checkout.consumerRoot) return null;
  const receiptKey = supplyingReceiptKey(checkout, generation);
  if (bucket !== undefined) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(bucket) ||
        (checkout.buckets && !Object.values(checkout.buckets).includes(bucket))) {
      throw new BaseSupplierError(`Invalid supplying bucket for base ${generation} in source-bucket`);
    }
    const { repo, repositoryId } = checkout.repository;
    if (repositoryId !== undefined && receiptKey !== `v1/${repo}/repositories/${repositoryId}`) {
      throw new BaseSupplierError(`Base ${generation} does not match the configured repository ID`);
    }
    return { bucket, receiptKey };
  }
  // A locally built base need not have a supplier. A downloaded base must
  // name its supplier because an observation for a different bucket is no proof.
  if (receiptKey !== undefined || (checkout.buckets !== undefined && !checkout.buildingBase)) {
    throw new BaseSupplierError(`Cannot identify the supplying bucket for base ${generation}: missing source-bucket`);
  }
  return null;
}

function checkBaseSupplier(checkout: SharedCheckout, generation: string, supplier: BaseSupplier | null): void {
  if (readSourceBucket(checkout, generation) !== supplier?.bucket) {
    throw new SharedIndexError('incompatible', `The supplying bucket for base ${generation} changed while it was open`);
  }
}

export function refreshBaseMarks(
  checkout: SharedCheckout, generation: string, supplier = readBaseSupplier(checkout, generation),
): void {
  if (!supplier || !checkout.consumerRoot) return;
  const { bucket, receiptKey } = supplier;
  const filename = path.join(checkout.store, 'marks-read');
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

/**
 * The generation that `init` with no `--base` opens (architect ruling 205), and
 * that `status` reports before `init`. It is the generation that `newest` names
 * (`pointer`). When that generation is {@link damaged}, it is the newest usable
 * generation of the store in index order, or null when none is usable, so that
 * the caller reports `base-missing` (spec lines 345 and 943). This never writes
 * `newest`: only `codegraph-bases prepare` moves it, under `fetch.lock`.
 */
export function initialGeneration(checkout: SharedCheckout, pointer = newest(checkout.repoDir)): string | null {
  if (!pointer) return null;
  try {
    checkLocalBase(checkout, pointer);
    readManifest(checkout.repoDir, pointer);
    return pointer;
  } catch (error) {
    // A manifest of another engine or shape is reported when the base opens.
    if (error instanceof SharedIndexError && error.state === 'incompatible') return pointer;
    if (!damaged(error)) throw error;
  }
  const ranked = storedGenerations(checkout.repoDir)
    .filter(generation => usableBase(checkout, generation))
    .flatMap(generation => {
      const publishedAt = indexPublishedAt(checkout.repoDir, generation);
      return publishedAt === null ? [] : [{ generation, publishedAt }];
    })
    .sort(compareIndexOrder);
  return ranked[0]?.generation ?? null;
}

/**
 * Whether an error from reading a base shows that the store holds it only in
 * part: a file is missing, or the manifest is not JSON. Such a base is not
 * usable, and `init` with no `--base` moves past it (spec line 943).
 */
function damaged(error: unknown): boolean {
  return missing(error) || error instanceof SyntaxError;
}

function storedGenerations(repoDir: string): string[] {
  try {
    return fs.readdirSync(path.join(repoDir, 'bases')).filter(generationName);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/**
 * The test the store applies to a base it opens: complete, with no withdrawal
 * mark that the store holds ({@link checkLocalBase}), and a manifest of this
 * engine ({@link readManifest}) for this repository. A {@link damaged} base
 * fails that test as one with a manifest of the wrong shape does (spec line
 * 943). An unsafe path still throws.
 */
function usableBase(checkout: SharedCheckout, generation: string): boolean {
  try {
    checkLocalBase(checkout, generation);
    return readManifest(checkout.repoDir, generation).repo === checkout.repository.repo;
  } catch (error) {
    if (damaged(error) ||
        (error instanceof SharedIndexError && (error.state === 'base-withdrawn' || error.state === 'incompatible'))) {
      return false;
    }
    throw error;
  }
}

/** Go's zero `time.Time`, which `prepare` gives a base that has no index entry. */
const UNLISTED_PUBLISHED_AT = BigInt(Date.parse('0001-01-01T00:00:00Z')) * 1_000_000n;
const PUBLISHED_AT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

/**
 * The `publishedAt` of a base's index entry, in nanoseconds since the epoch.
 * `codegraph-bases prepare` keeps the entry in `selection.json` beside each base
 * it installs, and it moves `newest` only to a generation that is newer by this
 * time (spec line 587). It is null when the entry is not valid: the base then has
 * no place in index order, so it is not usable (spec line 943). An unsafe path
 * still throws.
 */
function indexPublishedAt(repoDir: string, generation: string): bigint | null {
  const filename = path.join(generationDirectory(repoDir, generation), 'selection.json');
  let text: string;
  try {
    ownedEntry(filename);
    text = fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if (missing(error)) return UNLISTED_PUBLISHED_AT;
    throw error;
  }
  let entry: { generation?: unknown; publishedAt?: unknown } | null = null;
  try { entry = JSON.parse(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const match = typeof entry?.publishedAt === 'string' ? PUBLISHED_AT.exec(entry.publishedAt) : null;
  const seconds = match ? Date.parse(`${match[1]}Z`) : NaN;
  if (entry?.generation !== generation || !match || !Number.isSafeInteger(seconds)) return null;
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

/** Newest first; on a tie, the smaller identifier first, as `prepare` orders them with no regional bucket. */
function compareIndexOrder(
  left: { generation: string; publishedAt: bigint }, right: { generation: string; publishedAt: bigint },
): number {
  if (left.publishedAt !== right.publishedAt) return left.publishedAt > right.publishedAt ? -1 : 1;
  return left.generation < right.generation ? -1 : left.generation > right.generation ? 1 : 0;
}

export function checkBaseForRelease(
  checkout: SharedCheckout, generation: string, supplier?: BaseSupplier | null, refreshMarks = true,
): void {
  if (supplier !== undefined) checkBaseSupplier(checkout, generation, supplier);
  if (refreshMarks) {
    refreshBaseMarks(checkout, generation, supplier);
  } else if (supplier && !hasFreshObservation(readMarksObservation(
    path.join(checkout.store, 'marks-read'), supplier.receiptKey, supplier.bucket,
  ))) {
    throw new SharedIndexError('incompatible', `No fresh withdrawal observation for base ${generation} from ${supplier.bucket}`);
  }
  if (supplier !== undefined) checkBaseSupplier(checkout, generation, supplier);
  checkLocalBase(checkout, generation);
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

type RefusalMarker = { generation: string; reason: string; revision?: number } & (
  { pending: false; head: string; attempt?: undefined } |
  { pending: true; head?: undefined; attempt?: undefined } |
  WalVerificationMarker
);

interface WalVerificationMarker {
  generation: string;
  reason: string;
  pending: true;
  attempt: string;
  identity: string;
  revision?: number;
}

type MarkerRecord = {
  generation?: unknown; head?: unknown; reason?: unknown; pending?: unknown; attempt?: unknown; revision?: unknown;
} | null;

type MarkerFields = { generation: string; reason: string; revision?: number } & (
  { pending: false; head: string; attempt?: undefined } |
  { pending: true; head?: undefined; attempt?: undefined } |
  { pending: true; head?: undefined; attempt: string }
);

/** The marker's own fields when the record is valid, otherwise null. */
function validRefusalMarker(marker: MarkerRecord): MarkerFields | null {
  const pending = marker?.pending === true && marker.head === undefined && marker.reason === VERIFICATION_PENDING;
  const concrete = marker?.pending === undefined &&
    typeof marker?.head === 'string' && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(marker.head) &&
    typeof marker.reason === 'string' && marker.reason !== '';
  const generation = marker?.generation;
  const attempt = marker?.attempt;
  const revision = marker?.revision;
  if (!marker || !generationName(generation) || !(pending || concrete) ||
      (attempt !== undefined && (!pending || !generationName(attempt) || attempt.length !== 36)) ||
      (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0))) {
    return null;
  }
  const reason = marker.reason as string;
  const bound = revision === undefined ? {} : { revision };
  if (typeof attempt === 'string') return { generation, reason, pending: true, attempt, ...bound };
  return pending
    ? { generation, reason, pending: true, ...bound }
    : { generation, head: marker.head as string, reason, pending: false, ...bound };
}

/**
 * A sidecar holds either a concrete refusal, `{generation, head, reason}`, or
 * the pending record, `{generation, pending: true, reason: VERIFICATION_PENDING}`.
 * The pending record has no `head`. A WAL publication can add an `attempt`
 * after the generic marker has refused reads during the initial input scan.
 * A publication that replaces a refused overlay first adds `revision`, the
 * publication revision of the database the marker refuses (0 for none); see
 * {@link bindRefusalMarker}.
 */
export function readRefusalMarker(overlay: string): RefusalMarker | null {
  const filename = refusalMarkerPath(overlay);
  try {
    const identity = overlayFileIdentity(filename);
    const marker = validRefusalMarker(JSON.parse(fs.readFileSync(filename, 'utf8')) as MarkerRecord);
    if (!marker) throw new SharedIndexError('incompatible', 'Invalid shared refusal marker');
    if (marker.attempt === undefined) return marker;
    if (overlayFileIdentity(filename) !== identity) throw new Error(`Verification marker changed while reading ${filename}`);
    return { ...marker, identity };
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/**
 * Binds a refusal marker's text to the publication revision of the database it
 * refuses. A reader applies a bound marker only to the database with that
 * revision, so a writer stopped after renaming a replacement over that
 * database leaves the replacement readable. Returns undefined when the text is
 * already bound or is not a valid marker; that text keeps its old meaning.
 */
export function bindRefusalMarker(text: string, revision: number | null): string | undefined {
  let record: MarkerRecord;
  try {
    record = JSON.parse(text) as MarkerRecord;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const marker = validRefusalMarker(record);
  if (!marker || marker.revision !== undefined) return undefined;
  return JSON.stringify({ ...record, revision: revision ?? 0 });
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

export function beginWalVerification(overlay: string, generation: string): WalVerificationMarker {
  const attempt = randomUUID();
  atomicWrite(refusalMarkerPath(overlay), JSON.stringify({ generation, pending: true, reason: VERIFICATION_PENDING, attempt }));
  const marker = readRefusalMarker(overlay);
  if (marker?.attempt === undefined || marker.attempt !== attempt || marker.generation !== generation) {
    throw new Error(`Verification marker changed at ${refusalMarkerPath(overlay)}`);
  }
  return marker;
}

export function walVerificationReceipt(marker: WalVerificationMarker, owner: string, directoryToken: string): string {
  return JSON.stringify([marker.attempt, owner, directoryToken, marker.generation]);
}

export function checkWalVerificationMarker(overlay: string, marker: WalVerificationMarker): void {
  const actual = readRefusalMarker(overlay);
  if (actual?.attempt === undefined || actual.attempt !== marker.attempt ||
      actual.generation !== marker.generation || actual.identity !== marker.identity) {
    throw new Error(`Verification marker changed at ${refusalMarkerPath(overlay)}`);
  }
}

/** COMMIT has settled this attempt. The next writer can retry a failed cleanup. */
export function clearCommittedWalVerification(
  overlay: LockedOverlay, marker: WalVerificationMarker, authenticate: () => void,
): void {
  const filename = refusalMarkerPath(overlay.filename);
  try {
    authenticate();
    checkWalVerificationMarker(overlay.filename, marker);
    fs.unlinkSync(filename);
    fsyncPath(path.dirname(filename));
  } catch (error) {
    const location = path.join(overlay.location.directory, path.basename(filename));
    console.warn(`Could not clear overlay verification marker ${location}: ${String(error)}`);
  }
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

function metadata(db: SqliteDatabase, schema: 'main' | 'base'): Map<string, string> {
  return new Map(db.prepare(`SELECT key, value FROM ${schema}.project_metadata WHERE key IN (?, ?, ?, ?, ?, ?)`)
    .all(META.repo, META.generation, META.engine, META.refusal, META.overlayOwner, META.publicationRevision)
    .map(row => [row.key, row.value]));
}

function matchesBase(values: Map<string, string>, repo: string, generation: string): boolean {
  return values.get(META.repo) === repo && values.get(META.engine) === engineId && values.get(META.generation) === generation;
}

export function checkStoredBaseMetadata(db: SqliteDatabase, repo: string, generation: string): void {
  if (!matchesBase(metadata(db, 'main'), repo, generation)) {
    throw new SharedIndexError('incompatible', `Invalid base metadata for ${generation}`);
  }
}

export function checkDonorMetadata(db: SqliteDatabase, repo: string, generation: string): Map<string, string> {
  const identity = metadata(db, 'base');
  if (!matchesBase(identity, repo, generation)) {
    throw new SharedIndexError('incompatible', `Invalid base metadata for ${generation}`);
  }
  return identity;
}

function applyBaseReadFailure(status: SharedIndex, error: unknown): boolean {
  if (error instanceof BaseSupplierError) status.refusal = error.detail;
  else if (!(error instanceof SharedIndexError && error.state === 'base-withdrawn')) return false;
  status.state = error.state;
  return true;
}

function withoutOverlay(checkout: SharedCheckout, status: SharedIndex): { status: SharedIndex; connection: null } {
  let generation = newest(checkout.repoDir);
  try {
    // Null when the store has no usable generation.
    generation = generation && initialGeneration(checkout, generation);
    if (generation) {
      checkLocalBase(checkout, generation);
      refreshBaseMarks(checkout, generation);
      checkLocalBase(checkout, generation);
      status.generation = generation;
      status.state = 'not-initialized';
      return { status, connection: null };
    }
  } catch (error) {
    if (applyBaseReadFailure(status, error)) {
      status.generation = generation;
      return { status, connection: null };
    }
    if (!missing(error)) throw error;
  }
  status.state = missingBaseState(checkout);
  return { status, connection: null };
}

export interface OpenSharedIndex {
  status: SharedIndex;
  connection: DatabaseConnection | null;
}

const sharedReadPolicies = new WeakMap<SharedIndex, {
  supplier: BaseSupplier | null; validate: () => void; refreshMarks: boolean;
}>();

export function checkSharedReadForRelease(checkout: SharedCheckout, status: SharedIndex): void {
  const policy = sharedReadPolicies.get(status);
  if (!policy || !status.generation) throw new Error('Shared reply has no leased base');
  policy.validate();
  checkBaseForRelease(checkout, status.generation, policy.supplier, policy.refreshMarks);
  policy.validate();
}

type SharedOpenPurpose = 'read' | 'verify' | 'observe';

export function openSharedIndex(checkout: SharedCheckout, purpose: SharedOpenPurpose = 'read'): OpenSharedIndex {
  const location = overlayLocation(checkout);
  let overlay = lockOverlay(location, 'shared');
  if (!overlay) {
    const status = sharedStatus(checkout);
    return purpose === 'observe' ? { status, connection: null } : withoutOverlay(checkout, status);
  }
  try {
    // Most reads retain a shared lock. Reacquire exclusively only to refresh the durable binding.
    if (readOverlayBinding(checkout, overlay)?.update) {
      if (purpose === 'observe') refuseOverlayOwnership(overlay);
      overlay.release();
      overlay = lockOverlay(location, 'wait-exclusive');
      if (!overlay) return withoutOverlay(checkout, sharedStatus(checkout));
    }
    const opened = openLockedSharedIndex(checkout, overlay, purpose, undefined, overlay.release);
    if (opened.connection) return opened;
    overlay.release();
    return opened;
  } catch (error) {
    overlay?.release();
    throw error;
  }
}

/** A listed checkout's report before a base of the engine is found: `base-missing`. */
export function sharedStatus({ store, repository: { repo } }: SharedCheckout): SharedIndex {
  return { mode: 'shared', repo, store, engine: engineHash, generation: null, differences: null,
    publicationRevision: null, state: 'base-missing' };
}

/** What `status --json` reports for a shared checkout whose index it could not read. */
export type SharedFaultReport = Omit<SharedIndex, 'state'> & { state: SharedState | 'unknown' };

/**
 * The report of a failed shared read. A fault that carries a state label reports
 * that label, and any other fault reports `unknown`. It keeps the base that an
 * opened read found, but no difference count or refusal.
 */
export function sharedFaultReport(checkout: SharedCheckout, error: unknown, opened?: SharedIndex): SharedFaultReport {
  return {
    ...(opened ?? sharedStatus(checkout)), differences: null, refusal: undefined,
    state: error instanceof SharedIndexError ? error.state : 'unknown',
  };
}

export function openLockedSharedIndex(
  checkout: SharedCheckout, overlay: LockedOverlay, purpose: SharedOpenPurpose, owner?: string,
  releaseOverlay?: () => void,
): OpenSharedIndex {
  const status = sharedStatus(checkout);
  const { repo } = status;
  const { repoDir } = checkout;
  const filename = overlay.filename;
  let connection: DatabaseConnection | undefined;
  let expected: string;
  try {
    const binding = readOverlayBinding(checkout, overlay);
    if (purpose === 'observe' && binding?.update) refuseOverlayOwnership(overlay);
    if (owner !== undefined && owner !== binding?.id) refuseOverlayOwnership(overlay);
    try {
      expected = overlayFileIdentity(filename);
    } catch (error) {
      if (missing(error)) {
        if (!binding && (!overlay.location.insideCheckout || hasSharedIndexEntries(path.dirname(filename)))) {
          refuseOverlayOwnership(overlay);
        }
        if (binding?.update) updateOverlayBinding(checkout, overlay, binding.id);
        overlay.verifyDirectory();
        return purpose === 'observe' ? { status, connection: null } : withoutOverlay(checkout, status);
      }
      throw error;
    }
    if (!binding) refuseOverlayOwnership(overlay);
    const verifiedOwner = binding.id;
    const saved = readOverlayMetadata(overlay, verifiedOwner, expected);
    if (binding.update) updateOverlayBinding(checkout, overlay, verifiedOwner);
    const generation = saved.get(META.generation);
    if (!generationName(generation) || !matchesBase(saved, repo, generation)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    status.generation = generation;
    const baseDir = generationDirectory(repoDir, generation);
    checkLocalBase(checkout, generation);
    const supplier = readBaseSupplier(checkout, generation);
    const validate = () => {
      overlay.verifyDirectory();
      checkOverlayEntry(overlay, expected);
    };
    const refreshMarks = purpose !== 'observe';
    try { checkBaseForRelease(checkout, generation, supplier, refreshMarks); } finally { validate(); }
    const onDisk = readRefusalMarker(filename);
    validate();
    // A live writer that vouches has written this pending marker itself and has
    // published nothing since readers could read. A reader then reads the
    // published graph, as it did before that writer started (ruling 219). A
    // killed writer vouches for nothing, so its marker refuses.
    const found = onDisk?.pending && onDisk.revision === undefined && onDisk.generation === generation &&
      purpose !== 'verify' && overlay.writerVouches() ? null : onDisk;
    const verifyingExclusively = purpose === 'verify' && overlay.readersExcluded();
    const refusesGeneration = (marker: NonNullable<typeof found>) => marker.generation !== generation &&
      !(verifyingExclusively && withOverlayRegistrationLock(checkout, validate, () => hasInterruptedOverlayPublication(
        checkout, verifiedOwner, generation, marker.generation, engineHash, overlay.location.directory)));
    // A marker bound to a publication revision applies only once that revision is read below.
    const unbound = found?.revision === undefined ? found : null;
    if (unbound && refusesGeneration(unbound)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    if (purpose !== 'verify' && unbound && unbound.attempt === undefined) {
      status.state = 'needs-rebase';
      status.refusal = unbound.reason;
      return { status, connection: null };
    }
    const authenticate = (db: SqliteDatabase) => {
      const reopened = checkOverlayOwner(db, overlay, verifiedOwner, expected);
      if (!matchesBase(reopened, repo, generation)) {
        unsafeOverlayDirectory(overlay.location.directory, 'the overlay changed while acquiring the base lease');
      }
      return reopened;
    };
    if (verifyingExclusively && overlaySidecars(filename).includes(`${filename}-journal`)) {
      // SQLite needs a writable handle to roll back an interrupted transaction.
      validate();
      const { db } = createDatabase(filename, { mustExist: true, verifyLegacyFile: true });
      try {
        db.pragma('busy_timeout = 5000');
        authenticate(db);
      } finally { db.close(); }
    }
    connection = DatabaseConnection.openShared(filename, path.join(baseDir, 'codegraph.db'),
      purpose === 'verify' ? 'verify' : 'read', releaseOverlay, () => {
        checkLocalBase(checkout, generation);
        checkBaseSupplier(checkout, generation, supplier);
      }, authenticate);
    if (!matchesBase(metadata(connection.getDb(), 'base'), repo, generation)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    const db = connection.getDb();
    const overlayRefusal = authenticate(db).get(META.refusal);
    const publicationRevision = readOverlayPublicationRevision(db);
    // A bound marker refuses only the database it was bound to. The rename of
    // a replacement leaves it behind until the writer removes it.
    const marker = unbound ?? (found && found.revision === (publicationRevision ?? 0) ? found : null);
    if (!unbound && marker && refusesGeneration(marker)) {
      status.state = 'incompatible';
      return { status, connection: null };
    }
    const committedMarker = marker?.attempt !== undefined && marker.generation === generation &&
      publicationRevision !== null &&
      db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(SHARED_OVERLAY_WAL_VERIFICATION)?.value ===
        walVerificationReceipt(marker, verifiedOwner, binding.index.token)
      ? marker : undefined;
    const refusal = (committedMarker ? undefined : marker?.reason) ?? overlayRefusal;
    if (purpose !== 'verify' && refusal !== undefined) {
      status.state = 'needs-rebase';
      status.refusal = refusal;
      return { status, connection: null };
    }
    if (verifyingExclusively && committedMarker) {
      withOverlayRegistrationLock(checkout, validate, () => clearCommittedWalVerification(overlay, committedMarker, () => {
        const current = readOverlayBinding(checkout, overlay);
        if (current?.id !== verifiedOwner || current.index.token !== binding.index.token) refuseOverlayOwnership(overlay);
        checkOverlayHandle(db, overlay, expected);
      }));
    }
    const differences = connection.sharedDifferenceCount;
    if (differences === null) throw new SharedIndexError('incompatible', 'Invalid overlay difference count');
    if (purpose === 'read') {
      withOverlayRegistrationLock(checkout, validate, () => {
        if (readOverlayBinding(checkout, overlay)?.id !== verifiedOwner) refuseOverlayOwnership(overlay);
        registerOverlay(checkout, verifiedOwner, generation, engineHash, overlay.location.directory);
      });
    }
    sharedReadPolicies.set(status, { supplier, validate, refreshMarks });
    status.differences = differences;
    status.publicationRevision = publicationRevision;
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
    if (applyBaseReadFailure(status, error)) return { status, connection: null };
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
