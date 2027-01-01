import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { replayInput } from '../resolution/input-reader';
import { isCodeGraphDataDir, makeGitignoreLocalOnly } from '../directory';
import { attachBase, attachImmutableBase, initializeMasks, readOverlayPublicationRevision, SHARED_HAS_DELTA_KEY,
  SHARED_OVERLAY_PUBLICATION_REVISION, SHARED_OVERLAY_WAL_VERIFICATION, verifyOverlayReferences } from './attachment';
import { GO_FUNC_FIELD_PROPOSALS_KEY } from './go-func-field-replay';
import { prepareOverlayInputReceipt, type OverlayInputReceipt } from './overlay-input-receipt';
import { reportVerificationWindow, startSharedPhase } from './phases';
import { replayOverlay, verifyReplayWitnesses, type OverlayReplay, type ReplayOverlayOptions } from './replay';
import { DEPENDENCY_COVERAGE } from './replay-dependency-schedule';
import type { PatchPublication } from './replay-patch';
import { UnprovedOverlayPatch } from './replay-patch-storage';
import { inputOperationKey, isInputWitness, type InputWitness } from './witnesses';
import { RETIREMENT_GIT_IGNORE_SCOPE_KEY } from './retirement-content';
import { observeProducerGitIgnore, type ProducerGitIgnore } from './retirement-git-policy';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fileIdentity, fsyncPath, holdLock, missing, openOwnedDirectory, ownedEntry, type HeldFileLock } from './files';
import { compareSnapshot, firstDifferentInput, snapshot, type CheckoutDelta } from './snapshot';
import { beginVerification, beginWalVerification, bindRefusalMarker, checkBaseForRelease, checkDonorMetadata, checkInterruptedMigration,
  checkLocalBase, checkOverlayEntry, checkOverlayHandle, checkOverlayOwner, checkWalVerificationMarker,
  classifyNewOverlayOwner, clearCommittedWalVerification, engineHash, generationDirectory, legacyOverlayOwnerForRebuild,
  initialGeneration, lockOverlay, missingBaseState, newest, newOverlayOwner, openLockedSharedIndex, openSharedIndex, META,
  overlayFileIdentity,
  overlayLocation, overlaySidecars, OverlayOwnershipError, overlayOwnerPath, readFailure, readManifest, readOverlayBinding,
  readOverlayMetadata, readOverlayOwner, readOverlayOwnerRecord, readRefusalMarker, refusalMarkerPath, refuseOverlayOwnership,
  refreshBaseMarks, requireLocalOverlayForRebuild, retainOverlayPublicationRevision, SharedIndexError, updateOverlayBinding,
  walVerificationReceipt,
  type BaseManifest, type LockedOverlay, type OpenSharedIndex, type OverlayOwner, type OverlayOwnerAdmission } from './store';
import { consumePrepareRegistration, holdPublicationRegistration, readOverlayRegistration, registerOverlay,
  releaseOverlayPublications, releasePublicationRegistration, requireSynchronous, restoreOverlayRegistration, unregisterOverlay,
  withOverlayRegistrationLock } from './registry';

export async function initShared(checkout: SharedCheckout, options: {
  base?: string; force?: boolean; rebuildLegacy?: boolean;
} = {}): Promise<string> {
  const location = overlayLocation(checkout);
  const local = location.directory;
  const repo = checkout.repository.repo;
  let selected = options.base;
  let locked = lockOverlay(location, 'wait-exclusive', { writer: true });
  let initialBaseLease: HeldFileLock | undefined;
  let prepared: PreparedOverlay | undefined;
  let releasePrevious: (() => void) | undefined;
  let admission: OverlayOwnerAdmission | undefined;
  try {
    if (!locked) {
      // Classify ownership under the checkout flock before refreshing marks
      // or creating a directory or lock. Retain that decision through publication.
      admission = classifyNewOverlayOwner(checkout, location);
      let { indexIdentity } = admission;
      if (indexIdentity === undefined) {
        selected ??= initialGeneration(checkout) ?? undefined;
        if (!selected) throw readFailure({ state: missingBaseState(checkout), repo, generation: newest(checkout.repoDir) }, checkout);
        initialBaseLease = lockBase(checkout, selected);
        prepared = prepareOverlay(checkout, selected, baseDatabase(checkout, selected));
        admission.verifyDirectory();
        const directory = path.join(`/proc/self/fd/${admission.fd}`, path.basename(location.entry));
        fs.mkdirSync(directory, { mode: 0o700 });
        indexIdentity = fileIdentity(fs.lstatSync(directory, { bigint: true }));
      }
      locked = lockOverlay(location, 'try-exclusive', { create: { fd: admission.fd, indexIdentity }, writer: true });
      if (!locked) throw new SharedIndexError('incompatible', `Could not lock the overlay directory at ${local}`);
    }
    const overlay = locked.filename;
    const replacing = existsOverlay(overlay);
    const previousOwnerRecord = readOverlayOwnerRecord(overlay);
    const binding = readOverlayBinding(checkout, locked, previousOwnerRecord);
    const owner = binding?.id;
    const localRebuild = options.force === true && location.insideCheckout;
    let legacyOwner: string | undefined;
    if (previousOwnerRecord?.startsWith('v3 ')) {
      if (!localRebuild || !options.rebuildLegacy) refuseOverlayOwnership(locked);
      legacyOwner = legacyOverlayOwnerForRebuild(checkout.root, locked, previousOwnerRecord);
      if (!legacyOwner) refuseOverlayOwnership(locked);
      if (!replacing && overlaySuffixes.slice(1).some(suffix => existsOverlay(overlay + suffix))) {
        refuseOverlayOwnership(locked);
      }
    } else if (!owner) {
      if (!location.insideCheckout) refuseOverlayOwnership(locked);
      if (replacing || previousOwnerRecord !== undefined) {
        if (!localRebuild || !options.rebuildLegacy) refuseOverlayOwnership(locked);
        requireLocalOverlayForRebuild(checkout.root, locked);
      }
    }
    let previousOwner: string | undefined;
    let previousGeneration: string | null = null;
    let previousRevision: number | null | undefined;
    if (replacing && owner) {
      try {
        const opened = openLockedSharedIndex(checkout, locked, 'verify', owner);
        const { status, connection } = opened;
        previousOwner = owner;
        previousGeneration = status.generation;
        if (connection) previousRevision = status.publicationRevision;
        if (connection && !options.force && (!options.base || options.base === status.generation)) {
          return await syncOpened(checkout, locked, owner, opened, options.base !== undefined);
        }
        if (connection) {
          try {
            // Carry the predecessor lease through publication and rollback.
            // Its ready record can be old enough for the collector to ignore.
            const lease = path.join(generationDirectory(checkout.repoDir, status.generation!), 'lease');
            releasePrevious = holdLock(lease, 'shared', { verifyEntry: true });
          } finally { connection.close(); }
        }
        if (!options.force && !options.base) throw readFailure(status, checkout);
        if (connection) selected ??= status.generation ?? undefined;
      } catch (error) {
        if (!binding || !localRebuild || !options.rebuildLegacy) throw error;
        legacyOwner = checkInterruptedMigration(checkout.root, locked, binding, error);
        if (binding.update) updateOverlayBinding(checkout, locked, binding.id, legacyOwner);
      }
    }
    selected ??= initialGeneration(checkout) ?? undefined;
    if (!selected) throw readFailure({ state: missingBaseState(checkout), repo, generation: newest(checkout.repoDir) }, checkout);
    if (!replacing && binding?.update) updateOverlayBinding(checkout, locked, binding.id);
    let nextOwner: OverlayOwner;
    if (owner === undefined) {
      admission ??= classifyNewOverlayOwner(checkout, location, locked);
      nextOwner = newOverlayOwner(checkout, locked, admission, legacyOwner);
    } else {
      nextOwner = { id: owner };
    }
    const forced = options.force || replacing || olderOverlayFiles(overlay).length > 0;
    const rebuild = forced ? holdLock(path.join(checkout.store, 'rebuild.lock'), 'wait-exclusive') : undefined;
    try {
      await buildOverlay(checkout, locked, {
        generation: selected, previousGeneration, explicit: options.base !== undefined,
        prepared,
        owner: nextOwner,
        previousOwner, previousOwnerRecord, previousRevision, legacyOwner,
      });
    } finally {
      rebuild?.();
    }
    return selected;
  } finally {
    try { initialBaseLease?.(); } finally {
      try { releasePrevious?.(); } finally {
        try { admission?.release(); } finally { locked?.release(); }
      }
    }
  }
}

function existsOverlay(overlay: string): boolean {
  try { ownedEntry(overlay); return true; } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function lockBase(checkout: SharedCheckout, generation: string): HeldFileLock {
  const baseDir = generationDirectory(checkout.repoDir, generation);
  let release: HeldFileLock | undefined;
  try {
    checkLocalBase(checkout, generation);
    refreshBaseMarks(checkout, generation);
    release = holdLock(path.join(baseDir, 'lease'), 'shared', { verifyEntry: true });
    checkLocalBase(checkout, generation);
    return release;
  } catch (error) {
    release?.();
    if (missing(error)) throw readFailure({
      state: missingBaseState(checkout), repo: checkout.repository.repo, generation,
    }, checkout);
    throw error;
  }
}

async function buildOverlay(checkout: SharedCheckout, locked: LockedOverlay, options: {
  generation: string;
  previousGeneration: string | null;
  prepared?: PreparedOverlay;
  explicit: boolean;
  owner: OverlayOwner;
  previousOwner?: string;
  previousOwnerRecord?: string;
  previousRefusalMarker?: string;
  /**
   * The marker text a sync found before it stored its pending record. A failed
   * pending-marker write on the WAL route puts it back (ruling 220).
   */
  markerBeforeSync?: string;
  /** The predecessor's publication revision as its verified open read it; undefined when unknown. */
  previousRevision?: number | null;
  legacyOwner?: string;
}, prior?: DatabaseConnection): Promise<void> {
  const { generation, previousGeneration, explicit, owner, previousOwner, previousOwnerRecord, previousRefusalMarker,
    markerBeforeSync, previousRevision, legacyOwner } = options;
  const overlay = locked.filename;
  const release = lockBase(checkout, generation);
  try {
    const base = baseDatabase(checkout, generation);
    const prepared = options.prepared ?? prepareOverlay(checkout, generation, base);
    const local = path.dirname(overlay);
    makeGitignoreLocalOnly(checkout.root, local);
    const ownerRecord = owner.record;
    if (ownerRecord !== undefined && previousOwnerRecord === undefined && !existsOverlay(overlay)) {
      locked.excludeReaders();
      withOverlayRegistrationLock(checkout, locked.verifyDirectory, () => {
        if (readOverlayOwnerRecord(overlay) !== undefined || existsOverlay(overlay) ||
            readOverlayBinding(checkout, locked, ownerRecord)?.id !== owner.id) refuseOverlayOwnership(locked);
        owner.verify?.();
        // A retry can reclaim a killed first writer's stage under the same owner and directory token.
        atomicWrite(overlayOwnerPath(overlay), ownerRecord);
      });
    }
    const staged = fs.mkdtempSync(path.join(local, '.overlay-'));
    let committed = false;
    try {
      const binding = readOverlayBinding(checkout, locked, owner.record);
      if (binding?.id !== owner.id) refuseOverlayOwnership(locked);
      const predecessor = { current: previousOwner === owner.id, revisionFloor: binding.publicationRevisionFloor ?? 0 };
      atomicWrite(path.join(staged, stageOwner), JSON.stringify({ owner: owner.id, directoryToken: binding.index.token }));
      const live = prior && previousGeneration === generation && previousOwner === owner.id && owner.record === undefined &&
        prior.getDb().pragma('main.journal_mode', { simple: true }) === 'wal'
        ? { overlayIdentity: overlayFileIdentity(overlay), directoryToken: binding.index.token,
          baseIdentity: overlayFileIdentity(base), baseLease: release, revisionFloor: predecessor.revisionFloor,
          markerBeforeSync }
        : undefined;
      const preparedDb = await stageOverlay(checkout, locked, staged, base, prepared, owner, predecessor, prior, live);
      prior?.close();
      // Returns the reason when final verification does not prove a sparse candidate.
      // Nothing is published then, and the caller stages the inputs again.
      const publishStage = (candidate: PreparedStage): string | undefined => {
        // Readers take the registration lock while they hold shared-init.lock, so
        // a writer keeps them out before it takes the registration lock.
        locked.excludeReaders();
        return withOverlayRegistrationLock(checkout, locked.verifyDirectory, () => {
          if (readOverlayBinding(checkout, locked, owner.record)?.id !== owner.id) refuseOverlayOwnership(locked);
          owner.verify?.();
          try {
            verifyStagedInputs(checkout.root, prepared, base, candidate);
          } catch (error) {
            if (!candidate.replayExactly || !(error instanceof UnprovedOverlayPatch)) throw error;
            return error.message;
          }
          if (prior) {
            if (previousRefusalMarker === undefined) clearRefusalMarker(overlay);
            else {
              // The pending record replaced this refusal. Hand it back bound to the predecessor's
              // revision: a writer stopped before the rename leaves the predecessor refused, and
              // one stopped after it leaves the replacement readable.
              const bound = previousRevision === undefined ? undefined : bindRefusalMarker(previousRefusalMarker, previousRevision);
              atomicWrite(refusalMarkerPath(overlay), bound ?? previousRefusalMarker);
            }
          }
          // The private swap publishes by rename only (ruling 144): the window covers the
          // predecessor's rollback copy, the rename and the registration. A throw leaves it open.
          reportVerificationWindow('publication', 'private-swap', 'start', 'rename');
          publishOverlay(checkout, locked, generation, staged, candidate.filename, owner, candidate.revision, previousOwner,
            previousOwnerRecord, previousRefusalMarker, previousRevision, legacyOwner);
          reportVerificationWindow('publication', 'private-swap', 'end', 'rename');
          return undefined;
        });
      };
      const failedPatch = preparedDb && publishStage(preparedDb);
      if (preparedDb?.replayExactly && failedPatch !== undefined) {
        discardStage(staged, preparedDb);
        // Final verification failed before anything was published.
        locked.shareWithReaders();
        // A re-entry after an unproved patch verifies again before it publishes.
        reportVerificationWindow('initial-verification', null, 'start');
        const exact = await preparedDb.replayExactly(failedPatch);
        reportVerificationWindow('initial-verification', null, 'end');
        publishStage(exact);
      }
      committed = true;
    } finally {
      try {
        // Keep the previous files if the filesystem prevented rollback.
        if (committed || !fs.readdirSync(staged).some(name => name.startsWith('previous.db'))) {
          fs.rmSync(staged, { recursive: true, force: true });
        }
      } catch (error) {
        console.warn(`Could not remove overlay staging directory ${staged}: ${String(error)}`);
      }
    }
    locked.excludeReaders();
    cleanReadyOverlay(checkout, locked, owner.id);
    cleanPublicationReservations(checkout, locked, owner.id, generation, explicit, previousGeneration);
  } finally {
    release();
  }
}

function cleanPublicationReservations(checkout: SharedCheckout, locked: LockedOverlay, owner: string,
  generation: string, explicit: boolean, previousGeneration: string | null = null,
): void {
  try {
    withOverlayRegistrationLock(checkout, locked.verifyDirectory, () => {
      releasePublicationRegistration(checkout, owner, generation);
      if (previousGeneration && previousGeneration !== generation) {
        releasePublicationRegistration(checkout, owner, previousGeneration);
      }
      if (explicit) consumePrepareRegistration(checkout, generation);
    });
  } catch (error) {
    // The new publication is already visible. Retain reservations for a later cleanup.
    console.warn(`Could not finish cleaning overlay publication reservations: ${String(error)}`);
  }
}

const journalSuffixes = ['-wal', '-shm', '-journal'];
const overlaySuffixes = ['', ...journalSuffixes, '.refusal'];
const stageOwner = 'stage-owner';
const stageFilenames = new Set([
  stageOwner, 'overlay.db', ...journalSuffixes.map(suffix => `overlay.db${suffix}`),
  'previous.db', 'previous.db.refusal', ...journalSuffixes.map(suffix => `previous.db${suffix}`),
]);
const replayStageNames = new Set(['stage.db', 'extracted.db', 'first-overlay.db']
  .flatMap(filename => ['', ...journalSuffixes].map(suffix => filename + suffix)));
const replayStageDirectory = /^\.(?:replay|dependency|patch)-[a-zA-Z0-9]{6}$/;

function restoreOverlayPart(overlay: string, part: string, step: () => void): boolean {
  try {
    step();
    return true;
  } catch (error) {
    console.warn(`Could not restore ${part} for ${overlay}: ${String(error)}`);
    return false;
  }
}

function publishOverlay(
  checkout: SharedCheckout, locked: LockedOverlay, generation: string, staged: string, stagedDb: string,
  owner: OverlayOwner, revision: number, previousOwner: string | undefined, previousOwnerRecord: string | undefined,
  previousRefusalMarker: string | undefined,
  previousRevision: number | null | undefined,
  legacyOwner: string | undefined,
): void {
  const overlay = locked.filename;
  const local = path.dirname(overlay);
  const marker = refusalMarkerPath(overlay);
  const previousDb = path.join(staged, 'previous.db');
  const previousMarker = refusalMarkerPath(previousDb);
  const hadOverlay = existsOverlay(overlay);
  const hadMarker = existsOverlay(marker);
  const previousRegistration = readOverlayRegistration(checkout, owner.id);
  // A migration keeps byte-for-byte backups. Seal the live database with SQLite
  // so an interruption before replacement leaves its committed changes readable.
  const legacyJournals = legacyOwner ? journalSuffixes.filter(suffix => existsOverlay(overlay + suffix)) : [];
  if (!legacyOwner) sealPreviousOverlay(locked, hadOverlay, previousOwner);
  if (hadOverlay) fs.copyFileSync(overlay, previousDb, fs.constants.COPYFILE_FICLONE);
  if (previousRefusalMarker !== undefined) atomicWrite(previousMarker, previousRefusalMarker);
  else if (hadMarker) fs.copyFileSync(marker, previousMarker);
  if (hadMarker && !legacyOwner && previousRevision !== undefined) {
    // The marker stays until after the rename. Bind it to the predecessor first, so a writer
    // stopped in between leaves the replacement readable. Rollback restores the copy above.
    const bound = bindRefusalMarker(fs.readFileSync(marker, 'utf8'), previousRevision);
    if (bound !== undefined) atomicWrite(marker, bound);
  }
  for (const suffix of legacyJournals) {
    fs.copyFileSync(overlay + suffix, previousDb + suffix, fs.constants.COPYFILE_FICLONE);
  }
  if (legacyOwner) {
    if (hadOverlay) fsyncPath(previousDb);
    if (hadMarker) fsyncPath(previousMarker);
    for (const suffix of legacyJournals) fsyncPath(previousDb + suffix);
    fsyncPath(staged);
  }
  checkBaseForRelease(checkout, generation);
  const restore = (part: string, step: () => void) => restoreOverlayPart(overlay, part, step);
  const restoreDatabase = () => restore('overlay database', () => {
    if (hadOverlay) fs.renameSync(previousDb, overlay);
    else fs.unlinkSync(overlay);
  });
  const restoreJournals = () => legacyJournals.map(suffix =>
    restore(`SQLite ${suffix.slice(1)}`, () => fs.renameSync(previousDb + suffix, overlay + suffix)),
  ).every(Boolean);
  let restorePublication: (() => void) | undefined;
  const restoreOwner = () => {
    if (owner.record === undefined || readOverlayOwnerRecord(overlay) === previousOwnerRecord) return;
    const filename = overlayOwnerPath(overlay);
    if (previousOwnerRecord !== undefined) atomicWrite(filename, previousOwnerRecord);
    else {
      fs.unlinkSync(filename);
      fsyncPath(local);
    }
  };
  try {
    checkBaseForRelease(checkout, generation);
    if (legacyOwner && legacyJournals.length) {
      requireLocalOverlayForRebuild(checkout.root, locked);
      readOverlayMetadata(locked, legacyOwner);
      sealPreviousOverlay(locked, hadOverlay, legacyOwner);
    }
    // Reserve the revision before the database is visible. Refusal can then
    // remove it even if storage is exhausted.
    retainOverlayPublicationRevision(checkout, locked, owner.id, revision, owner.record);
    restorePublication = holdPublicationRegistration(checkout, owner.id, generation, engineHash, locked.location.directory);
    checkBaseForRelease(checkout, generation);
    locked.verifyDirectory();
    fs.renameSync(stagedDb, overlay);
  } catch (error) {
    // The live predecessor still has all committed SQLite data after sealing.
    restore('overlay ownership record', restoreOwner);
    if (restorePublication) restore('publication reservation', restorePublication);
    throw error;
  }
  try {
    if (hadMarker) fs.unlinkSync(marker);
    fsyncPath(local);
    checkBaseForRelease(checkout, generation);
    locked.verifyDirectory();
    registerOverlay(checkout, owner.id, generation, engineHash, locked.location.directory);
    checkBaseForRelease(checkout, generation);
  } catch (error) {
    const restoredRegistration = restore('checkout registration', () => restoreOverlayRegistration(checkout, owner.id, previousRegistration));
    const restoredOverlay = restoreDatabase();
    const restoredJournals = restoredOverlay && restoreJournals();
    let restoredOwner = !legacyOwner && restore('overlay ownership record', restoreOwner);
    const restoredMarker = (!hadMarker && previousRefusalMarker === undefined) ||
      restore('refusal marker', () => fs.renameSync(previousMarker, marker));
    if (!restoredMarker && restoredOverlay && restoredOwner && previousOwner) {
      const refused = restore('overlay refusal', () => {
        if (readOverlayOwner(checkout, locked) !== previousOwner) refuseOverlayOwnership(locked);
        writeRefusal(locked, previousOwner, 'The previous overlay refusal marker could not be restored');
      });
      if (!refused) restore('overlay removal', () => {
        if (readOverlayOwner(checkout, locked) !== previousOwner) refuseOverlayOwnership(locked);
        const identity = overlayFileIdentity(overlay);
        readOverlayMetadata(locked, previousOwner, identity);
        checkOverlayEntry(locked, identity);
        fs.unlinkSync(overlay);
      });
    }
    const syncedDirectory = restore('overlay directory state', () => fsyncPath(local));
    if (legacyOwner && restoredOverlay && restoredJournals && restoredMarker && syncedDirectory) {
      restoredOwner = restore('overlay ownership record', restoreOwner);
    }
    if (restorePublication && restoredOverlay && restoredJournals && restoredOwner && restoredRegistration && syncedDirectory) {
      restore('publication reservation', restorePublication);
    }
    throw error;
  }
}

function sealPreviousOverlay(locked: LockedOverlay, hadOverlay: boolean, owner: string | undefined): void {
  const overlay = locked.filename;
  const journals = journalSuffixes.map(suffix => overlay + suffix).filter(existsOverlay);
  if (!journals.length) return;
  if (hadOverlay) {
    if (!owner) refuseOverlayOwnership(locked);
    const identity = overlayFileIdentity(overlay);
    const { db } = createDatabase(overlay, { verifyLegacyFile: true, mustExist: true });
    try {
      checkOverlayOwner(db, locked, owner, identity);
      db.pragma('busy_timeout = 5000');
      if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
        throw new Error(`Could not close SQLite journals for ${overlay}`);
      }
    } finally { db.close(); }
  }
  for (const journal of journals) {
    if (!existsOverlay(journal)) continue;
    if (hadOverlay) throw new Error(`Could not close SQLite journal ${journal}`);
    fs.unlinkSync(journal);
  }
}

function cleanAbandonedStages(checkout: SharedCheckout, locked: LockedOverlay, owner: string): void {
  const local = path.dirname(locked.filename);
  try {
    const binding = readOverlayBinding(checkout, locked);
    if (binding?.id !== owner) refuseOverlayOwnership(locked);
    for (const name of fs.readdirSync(local)) {
      if (!/^\.overlay-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const staged = path.join(local, name);
      const directories: { entry: string; fd: number }[] = [];
      try {
        const open = (entry: string) => {
          const fd = openOwnedDirectory(entry);
          directories.push({ entry, fd });
          return `/proc/self/fd/${fd}`;
        };
        const stage = open(staged);
        const marker = path.join(stage, stageOwner);
        if (!fs.lstatSync(marker, { throwIfNoEntry: false })) continue;
        ownedEntry(marker);
        const markerFd = fs.openSync(marker, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        let record: { owner?: unknown; directoryToken?: unknown } | null;
        try {
          const stat = fs.fstatSync(markerFd);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 || (process.getuid && stat.uid !== process.getuid())) continue;
          record = JSON.parse(fs.readFileSync(markerFd, 'utf8'));
        } finally { fs.closeSync(markerFd); }
        if (record?.owner !== owner || record.directoryToken !== binding.index.token) continue;
        const files: string[] = [];
        for (const entry of fs.readdirSync(stage)) {
          const filename = path.join(stage, entry);
          if (stageFilenames.has(entry)) files.push(filename);
          else if (replayStageDirectory.test(entry)) {
            const nested = open(filename);
            for (const child of fs.readdirSync(nested)) {
              if (!replayStageNames.has(child)) throw new Error(`Unexpected replay staging entry ${child}`);
              files.push(path.join(nested, child));
            }
          } else throw new Error(`Unexpected overlay staging entry ${entry}`);
        }
        for (const file of files) ownedEntry(file);
        const current = readOverlayBinding(checkout, locked);
        if (current?.id !== owner || current.index.token !== binding.index.token) refuseOverlayOwnership(locked);
        for (const { entry, fd } of directories) {
          if (fileIdentity(fs.fstatSync(fd, { bigint: true })) !==
              fileIdentity(fs.lstatSync(entry, { bigint: true }))) throw new Error(`Staging directory changed: ${entry}`);
        }
        // Keep the marker until the known files and replay directories are gone.
        for (const file of files) if (file !== marker) fs.unlinkSync(file);
        for (const { entry } of directories.slice(1)) fs.rmdirSync(entry);
        fs.unlinkSync(marker);
        fs.rmdirSync(staged);
      } catch (error) {
        console.warn(`Could not remove overlay staging directory ${staged}: ${String(error)}`);
      } finally {
        for (const { fd } of directories) fs.closeSync(fd);
      }
    }
  } catch (error) {
    console.warn(`Could not finish cleaning overlay staging directories in ${local}: ${String(error)}`);
  }
}

function olderOverlayFiles(overlay: string): string[] {
  const local = path.dirname(overlay);
  const current = path.basename(overlay);
  const older: string[] = [];
  for (const name of fs.readdirSync(local)) {
    const match = /^(overlay-[a-f0-9]{64}\.db)(?:-wal|-shm|-journal|\.refusal)?$/.exec(name);
    if (match && match[1] !== current) older.push(path.join(local, name));
  }
  return older;
}

function predecessorPublicationRevision(locked: LockedOverlay, owner: string, includeCurrent: boolean): number {
  // An interrupted replacement can leave more than one engine's overlay in
  // this directory. The authenticated predecessors carry the counter even
  // when their base generations are unavailable.
  const filenames = olderOverlayFiles(locked.filename).filter(filename => filename.endsWith('.db'));
  if (includeCurrent) filenames.push(locked.filename);
  let latest = 0;
  for (const filename of filenames) {
    const candidate = { ...locked, filename };
    const expected = overlayFileIdentity(filename);
    // Authenticate the main database before allowing SQLite to see its journals.
    // A foreign slot may use a different schema.
    const { db: immutable } = createDatabase(filename, { readOnly: true, immutable: true, verifyLegacyFile: true });
    let sameOwner: boolean;
    try {
      checkOverlayHandle(immutable, candidate, expected);
      const metadata = immutable.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'project_metadata'").get();
      const columns = metadata
        ? immutable.prepare("SELECT name FROM pragma_table_info('project_metadata', 'main') WHERE name IN ('key', 'value')").all()
        : [];
      sameOwner = columns.length === 2 &&
        immutable.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(META.overlayOwner)?.value === owner;
    } finally { immutable.close(); }
    if (!sameOwner) {
      if (filename === locked.filename) refuseOverlayOwnership(locked);
      continue;
    }
    latest = Math.max(latest, authenticatedPublicationRevision(candidate, owner, expected) ?? 0);
  }
  return latest;
}

function authenticatedPublicationRevision(overlay: LockedOverlay, owner: string, expected: string): number | null {
  overlaySidecars(overlay.filename);
  const { db } = createDatabase(overlay.filename, { readOnly: true, verifyLegacyFile: true });
  try {
    db.exec('BEGIN');
    checkOverlayOwner(db, overlay, owner, expected);
    return readOverlayPublicationRevision(db);
  } finally { db.close(); }
}

function advancePublicationRevision(previous: number): number {
  const next = previous + 1;
  if (!Number.isSafeInteger(next)) throw new SharedIndexError('incompatible', 'Shared overlay publication revision exhausted');
  return next;
}

function cleanReadyOverlay(
  checkout: SharedCheckout, locked: LockedOverlay, owner: string, registrationOnlyRevision?: number,
): void {
  const overlay = locked.filename;
  const local = path.dirname(overlay);
  try {
    const older = new Set(olderOverlayFiles(overlay).map(filename => filename.replace(/(?:-wal|-shm|-journal|\.refusal)$/, '')));
    if (older.size === 0) return;
    const binding = readOverlayBinding(checkout, locked);
    if (binding?.id !== owner) refuseOverlayOwnership(locked);
    // Sync a replacement rename that may have survived an interrupted publication.
    fsyncPath(local);
    for (const filename of older) {
      try {
        if (!existsOverlay(filename)) continue;
        const older = { ...locked, filename };
        const identity = overlayFileIdentity(filename);
        let previousOwner = owner;
        try {
          readOverlayMetadata(older, owner, identity);
        } catch (error) {
          // A v3 migration records its authenticated owner in the replacement binding.
          if (!(error instanceof OverlayOwnershipError) || !binding.predecessor) throw error;
          readOverlayMetadata(older, binding.predecessor, identity);
          previousOwner = binding.predecessor;
        }
        // A registration-only sync can run on an earlier engine after an
        // interrupted replacement. Retain any higher publication counter.
        if (registrationOnlyRevision !== undefined && previousOwner === owner &&
            (authenticatedPublicationRevision(older, owner, identity) ?? 0) > registrationOnlyRevision) continue;
        checkOverlayEntry(older, identity);
        let removedSidecar = false;
        for (const suffix of overlaySuffixes.slice(1)) {
          const entry = filename + suffix;
          if (!existsOverlay(entry)) continue;
          fs.unlinkSync(entry);
          removedSidecar = true;
        }
        // Keep the owner proof until the sidecar removals are durable.
        if (removedSidecar) fsyncPath(local);
        locked.verifyDirectory();
        checkOverlayEntry(older, identity);
        fs.unlinkSync(filename);
      } catch (error) {
        console.warn(`Could not remove old CodeGraph overlay file ${filename}: ${String(error)}`);
      }
    }
    fsyncPath(local);
  } catch (error) {
    console.warn(`Could not finish cleaning old overlays in ${local}: ${String(error)}`);
  } finally {
    cleanAbandonedStages(checkout, locked, owner);
  }
}

function baseDatabase(checkout: SharedCheckout, generation: string): string {
  return path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
}

const REPLAY_INPUT_WITNESSES = 'shared_replay_input_witnesses';

interface PreparedOverlay {
  manifest: BaseManifest;
  delta: CheckoutDelta;
  differences: number;
  replay: boolean;
}

function verifyInputs(root: string, manifest: BaseManifest): void {
  verifyReplayWitnesses(root, manifest.resolutionInputs);
}

function prepareOverlay(checkout: SharedCheckout, generation: string, base: string): PreparedOverlay {
  // Initial verification reads the checkout's inputs from here. The build that stages
  // the overlay, or a sync that needs none, ends it.
  reportVerificationWindow('initial-verification', null, 'start');
  const manifest = readManifest(checkout.repoDir, generation);
  if (manifest.repo !== checkout.repository.repo) throw new SharedIndexError('incompatible', 'Base belongs to another repository');
  ownedEntry(base);
  const stop = startSharedPhase('hashing');
  const delta = compareSnapshot(checkout.root, {
    commit: manifest.commit, inputs: manifest.extractionInputs, blobs: {}, files: manifest.files,
  });
  stop();
  const differences = delta.added.length + delta.changed.length + delta.deleted.length;
  const replay = differences > 0 || delta.nonIndexed.length > 0;
  if (!replay) {
    verifyInputs(checkout.root, manifest);
  } else {
    // A changed file link can import bytes from Git internals or a host path
    // that an independent checkout cannot validate as part of its source tree.
    for (const file of [...delta.added, ...delta.changed, ...delta.nonIndexed]) {
      let destination: string;
      try { destination = fs.realpathSync(path.join(checkout.root, file)); }
      catch (error) { if (missing(error)) continue; throw error; }
      const relative = path.relative(checkout.root, destination);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) ||
          relative.split(path.sep).slice(0, -1).some((part) => part === '.git' || isCodeGraphDataDir(part)) ||
          path.basename(relative) === '.git') {
        throw new SharedIndexError('needs-rebase', `Checkout input differs from the base: ${file}`);
      }
    }
  }
  return { manifest, delta, differences, replay };
}

function readReplayInputWitnesses(db: SqliteDatabase): InputWitness[] | undefined {
  const row = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(REPLAY_INPUT_WITNESSES);
  if (!row) return undefined;
  try {
    const value: unknown = JSON.parse(row.value);
    if (Array.isArray(value) && value.every(isInputWitness)) return value;
  } catch {
    // An unreadable receipt cannot prove that inherited resolution still holds.
  }
  return undefined;
}

function witnessKey({ op, digest }: InputWitness): string {
  return `${inputOperationKey(op)}\0${digest}`;
}

function mergeReplayWitnesses(inherited: readonly InputWitness[], observed: readonly InputWitness[]): InputWitness[] {
  // Keep both observations if the same operation changes during replay. Late
  // verification must still check the answer used by the inherited graph.
  return [...new Map([...inherited, ...observed].map(witness => [witnessKey(witness), witness])).values()];
}

function writePublication(
  db: SqliteDatabase, manifest: BaseManifest, differences: number, receipt: OverlayInputReceipt | false,
  witnesses: readonly InputWitness[] | undefined, owner: string, revision: number,
  publication?: PatchPublication, fromPrior = false, walVerification?: string,
  retirementGitIgnore?: string,
): void {
  const identity = checkDonorMetadata(db, manifest.repo, manifest.generation);
  if (!receipt) {
    db.prepare('INSERT INTO main.project_metadata SELECT * FROM base.project_metadata WHERE key <> ?')
      .run(GO_FUNC_FIELD_PROPOSALS_KEY);
  }
  const put = db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?,?,?)');
  const now = Date.now();
  let metadataWritten = 0;
  for (const key of [META.repo, META.generation, META.engine]) {
    metadataWritten += put.run(key, identity.get(key)!, now).changes;
  }
  metadataWritten += put.run(META.differences, String(differences), now).changes;
  metadataWritten += put.run(META.overlayOwner, owner, now).changes;
  metadataWritten += db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(META.refusal).changes;
  metadataWritten += put.run(SHARED_OVERLAY_PUBLICATION_REVISION, String(revision), now).changes;
  if (differences === 0 && retirementGitIgnore !== undefined) {
    metadataWritten += put.run(RETIREMENT_GIT_IGNORE_SCOPE_KEY, `${revision}:${retirementGitIgnore}`, now).changes;
  } else if (fromPrior) {
    metadataWritten += db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(RETIREMENT_GIT_IGNORE_SCOPE_KEY).changes;
  }
  if (walVerification === undefined) {
    metadataWritten += db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(SHARED_OVERLAY_WAL_VERIFICATION).changes;
  } else {
    metadataWritten += put.run(SHARED_OVERLAY_WAL_VERIFICATION, walVerification, now).changes;
  }
  if (receipt) {
    if (!witnesses) throw new Error('Missing resolver input witnesses for the overlay');
    if (!publication) verifyOverlayReferences(db);
    metadataWritten += put.run(SHARED_HAS_DELTA_KEY, '1', now).changes;
    const baseWitnesses = new Set(manifest.resolutionInputs.map(witnessKey));
    const localWitnesses = JSON.stringify(witnesses.filter(witness => !baseWitnesses.has(witnessKey(witness))));
    metadataWritten += db.prepare(`INSERT INTO main.project_metadata VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      WHERE value <> excluded.value`).run(REPLAY_INPUT_WITNESSES, localWitnesses, now).changes;
    const written = receipt.publish(db, fromPrior);
    if (publication) {
      const metadata = publication.work.tables.project_metadata ??= { read: 0, copied: 0, written: 0 };
      metadata.read += identity.size;
      metadata.written += metadataWritten + written.metadataWritten;
      publication.work.tables.overlay_input_receipt = {
        read: receipt.discovery?.priorRowsRead ?? 0, copied: 0, written: written.receiptWritten,
      };
    }
  }
}

function verifyPublicationInputs(
  root: string, delta: CheckoutDelta, replayPaths?: readonly string[], ignoreScope?: ProducerGitIgnore,
): void {
  const verifyIgnoreScope = () => {
    if (!ignoreScope) return;
    const current = observeProducerGitIgnore(root);
    if (current?.digest !== ignoreScope.digest || current.observation !== ignoreScope.observation) {
      throw new SharedIndexError('needs-rebase', 'Git ignore policy changed during overlay build');
    }
  };
  verifyIgnoreScope();
  const stop = startSharedPhase('hashing');
  const current = snapshot(root);
  const changed = firstDifferentInput(delta.snapshot.inputs, current.inputs);
  stop();
  verifyIgnoreScope();
  if (changed !== undefined) throw new SharedIndexError('needs-rebase', `Checkout changed during overlay build: ${changed}`);
  const sourcePaths = replayPaths ?? (ignoreScope && delta.snapshot.sourcePaths);
  if (sourcePaths && (sourcePaths.length !== current.sourcePaths.length ||
      sourcePaths.some((file, index) => file !== current.sourcePaths[index]))) {
    throw new SharedIndexError('needs-rebase', 'Checkout changed during overlay build: source discovery order');
  }
}

interface StagedOverlay {
  filename: string;
  paths?: readonly string[];
  witnesses?: readonly InputWitness[];
  publication?: PatchPublication;
  retirementGitIgnore?: ProducerGitIgnore;
}

type PreparedStage = StagedOverlay & {
  revision: number;
  /** Stages the same inputs again by exact replay. Only a sparse candidate has it. */
  replayExactly?: (reason: string) => Promise<PreparedStage>;
};

interface LiveOverlay {
  overlayIdentity: string;
  directoryToken: string;
  baseIdentity: string;
  baseLease: HeldFileLock;
  revisionFloor: number;
  /** The marker text before this sync's pending record; undefined when there was none. */
  markerBeforeSync: string | undefined;
}

function publishWalOverlay(
  checkout: SharedCheckout, locked: LockedOverlay, base: string, prepared: PreparedOverlay,
  owner: string, live: LiveOverlay, receipt: OverlayInputReceipt,
  replay: { paths?: readonly string[]; witnesses: readonly InputWitness[]; publication: PatchPublication },
  apply: NonNullable<PatchPublication['apply']>,
): void {
  const { generation } = prepared.manifest;
  const overlay = locked.filename;
  const ignoreScope = prepared.differences === 0 ? observeProducerGitIgnore(checkout.root) : undefined;
  const verifyDestination = () => {
    const binding = readOverlayBinding(checkout, locked);
    if (binding?.id !== owner || binding.index.token !== live.directoryToken) refuseOverlayOwnership(locked);
    checkOverlayEntry(locked, live.overlayIdentity);
  };
  const verifyBase = () => {
    checkBaseForRelease(checkout, generation);
    live.baseLease.revalidate();
    if (overlayFileIdentity(base) !== live.baseIdentity) {
      throw new SharedIndexError('incompatible', `Base ${generation} changed during overlay publication`);
    }
  };
  withOverlayRegistrationLock(checkout, verifyDestination, () => {
    verifyBase();
    overlaySidecars(overlay);
    const { db } = createDatabase(overlay, { mustExist: true, verifyLegacyFile: true });
    try {
      checkOverlayOwner(db, locked, owner, live.overlayIdentity);
      if (db.pragma('main.journal_mode', { simple: true }) !== 'wal') throw new UnprovedOverlayPatch('missing-wal-transport');
      db.pragma('busy_timeout = 5000');
      db.pragma('synchronous = FULL');
      // Overlay edges may reference nodes in the attached immutable base.
      db.pragma('foreign_keys = OFF');
      attachImmutableBase(db, base);
      const previous = readOverlayRegistration(checkout, owner);
      let marker: ReturnType<typeof beginWalVerification>;
      try {
        marker = beginWalVerification(overlay, generation);
      } catch (error) {
        throw failedPendingMarker(overlay, live.markerBeforeSync, error);
      }
      try {
        registerOverlay(checkout, owner, generation, engineHash, locked.location.directory);
        const registration = readOverlayRegistration(checkout, owner);
        db.transaction(() => {
          const latest = Math.max(live.revisionFloor, readOverlayPublicationRevision(db) ?? 0,
            predecessorPublicationRevision(locked, owner, false));
          const revision = advancePublicationRevision(latest);
          retainOverlayPublicationRevision(checkout, locked, owner, revision);
          requireSynchronous(apply(db));
          writePublication(db, prepared.manifest, prepared.differences, receipt, replay.witnesses, owner, revision,
            replay.publication, true, walVerificationReceipt(marker, owner, live.directoryToken), ignoreScope?.digest);
          reportVerificationWindow('late-revalidation', 'wal', 'start', 'commit');
          requireSynchronous(replay.publication.validate(db));
          reportVerificationWindow('late-revalidation', 'wal', 'end', 'commit');
          reportVerificationWindow('publication', 'wal', 'start', 'commit');
          verifyPublicationInputs(checkout.root, prepared.delta, replay.paths, ignoreScope);
          verifyReplayWitnesses(checkout.root, replay.witnesses);
          verifyBase();
          if (readOverlayRegistration(checkout, owner) !== registration) refuseOverlayOwnership(locked);
          checkOverlayOwner(db, locked, owner, live.overlayIdentity);
          checkWalVerificationMarker(overlay, marker);
          verifyDestination();
          checkOverlayHandle(db, locked, live.overlayIdentity);
        }, { immediate: true })();
      } catch (error) {
        restoreOverlayPart(overlay, 'checkout registration', () => restoreOverlayRegistration(checkout, owner, previous));
        throw error;
      }
      clearCommittedWalVerification(locked, marker, () => {
        verifyDestination();
        checkOverlayHandle(db, locked, live.overlayIdentity);
      });
      reportVerificationWindow('publication', 'wal', 'end', 'commit');
    } finally { db.close(); }
  });
}

async function stageOverlay(checkout: SharedCheckout, locked: LockedOverlay, staged: string, base: string,
  prepared: PreparedOverlay, owner: OverlayOwner, predecessor: { current: boolean; revisionFloor: number },
  prior?: DatabaseConnection,
  live?: LiveOverlay): Promise<PreparedStage | undefined> {
  const { manifest, delta } = prepared;
  const previous = prior?.getDb();
  const walPageSize: number | undefined = previous?.pragma('main.journal_mode', { simple: true }) === 'wal'
    ? previous.pragma('main.page_size', { simple: true }) : undefined;
  const donor = previous?.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(SHARED_HAS_DELTA_KEY)
    ? previous : undefined;
  const receipt = prepared.replay && prepareOverlayInputReceipt(manifest.extractionInputs, delta.snapshot.inputs, donor);
  const stagedOverlay: StagedOverlay = { filename: path.join(staged, 'overlay.db') };
  let differences = prepared.differences;
  let exactReplay: ((reason: string) => Promise<OverlayReplay>) | undefined;
  if (receipt) {
    const added = new Set(delta.added);
    const priorWitnesses = donor ? readReplayInputWitnesses(donor) : [];
    const inherited = priorWitnesses && [...manifest.resolutionInputs, ...priorWitnesses];
    let fallback = inherited === undefined ? 'missing-replay-input-witnesses'
      : inherited.every(witness => replayInput(checkout.root, witness)) ? undefined : 'changed-inherited-resolver-input';
    const replayOptions: ReplayOverlayOptions = {
      checkoutRoot: checkout.root, baseDbPath: base, added: delta.added, changed: delta.changed,
      deleted: delta.deleted, workArea: staged, verificationInputs: delta.snapshot.inputs, reuseSourceScan: true,
      previousOverlayPath: donor ? locked.filename : undefined,
      basePredecessor: previous && !donor ? manifest.resolutionInputs : undefined,
      publicationPageSize: walPageSize,
      discovery: receipt.discovery, onlyAddedInputs: delta.inputDifferences.every(([file]) => added.has(file)),
      ...(fallback === undefined ? {} : { forceExactReplay: true, sparsePublicationFallback: fallback }),
    };
    exactReplay = async reason => {
      const exact = await replayOverlay({ ...replayOptions, forceExactReplay: true, sparsePublicationFallback: reason });
      if (exact.publication?.apply) {
        exact.publication.discardSnapshots();
        throw new Error('Exact replay did not produce a complete overlay database');
      }
      return exact;
    };
    let result = await replayOverlay(replayOptions);
    const patch = result.publication;
    if (patch?.apply) {
      // A live plan contains provisional data. Only its synchronous callback
      // can publish it, and only against the authenticated WAL predecessor.
      let rejection = 'private-swap-requires-complete-stage';
      let published = false;
      try {
        if (live && donor && receipt.discovery && inherited && fallback === undefined) {
          reportVerificationWindow('initial-verification', null, 'end');
          locked.excludeReaders();
          publishWalOverlay(checkout, locked, base, prepared, owner.id, live, receipt, {
            paths: result.sourcePaths, witnesses: mergeReplayWitnesses(inherited, result.witnesses), publication: patch,
          }, patch.apply.bind(patch));
          published = true;
          return undefined;
        }
      } catch (error) {
        if (!(error instanceof UnprovedOverlayPatch)) throw error;
        rejection = error.message;
        // The rollback published nothing, so readers read the published overlay again.
        locked.shareWithReaders();
        // The exact replay verifies the inputs again before the private-swap route.
        reportVerificationWindow('initial-verification', null, 'start');
      } finally {
        if (!published) {
          try { patch.discardSnapshots(); }
          catch (error) { console.warn(`Could not discard private replay snapshots: ${String(error)}`); }
        }
      }
      fallback = rejection;
      result = await exactReplay(fallback);
    }
    stagedOverlay.filename = result.stageDbPath;
    stagedOverlay.paths = result.sourcePaths;
    stagedOverlay.witnesses = fallback === undefined && inherited
      ? mergeReplayWitnesses(inherited, result.witnesses) : result.witnesses;
    stagedOverlay.publication = result.publication;
    differences = result.effectiveDifferences ?? differences;
  }
  const revision = advancePublicationRevision(Math.max(predecessor.revisionFloor,
    predecessorPublicationRevision(locked, owner.id, predecessor.current)));
  const seal = (stage: StagedOverlay, changes: number): PreparedStage => {
    if (changes === 0) stage.retirementGitIgnore = observeProducerGitIgnore(checkout.root);
    const initialized = prepared.replay ? null : DatabaseConnection.initialize(stage.filename, { pageSize: walPageSize });
    const db = initialized?.getDb() ?? createDatabase(stage.filename, { mustExist: true }).db;
    try {
      if (!prepared.replay) initializeMasks(db);
      attachImmutableBase(db, base);
      // Only a sparse patch of the previous overlay stages a copy of the donor, which
      // already holds the donor's input receipt. Every other stage is a fresh database.
      const fromPrior = stage.publication !== undefined && donor !== undefined;
      db.transaction(() => writePublication(db, manifest, changes, receipt, stage.witnesses,
        owner.id, revision, stage.publication, fromPrior, undefined, stage.retirementGitIgnore?.digest))();
      db.exec('DETACH DATABASE base');
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint?.busy !== 0 || db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new Error('Could not seal the private overlay in rollback-journal mode');
      }
      if (walPageSize !== undefined && db.pragma('main.page_size', { simple: true }) !== walPageSize) {
        throw new Error('The private overlay page size differs from the previous WAL database');
      }
      if ((walPageSize !== undefined ||
           db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(DEPENDENCY_COVERAGE)) &&
          db.prepare('PRAGMA main.journal_mode = WAL').get()?.journal_mode !== 'wal') {
        throw new Error('Could not enable WAL on the sealed private overlay');
      }
    } finally {
      if (initialized) initialized.close();
      else db.close();
    }
    if (overlaySidecars(stage.filename).length) throw new Error('Private overlay still has SQLite sidecars');
    fsyncPath(stage.filename);
    return { ...stage, revision };
  };
  const sealed = seal(stagedOverlay, differences);
  reportVerificationWindow('initial-verification', null, 'end');
  if (!sealed.publication || !exactReplay) return sealed;
  const replay = exactReplay;
  // Final verification runs under the registration lock, after the previous overlay
  // is closed. An unproved candidate is staged again from the same inputs, as the
  // exact replay above does when the live route rejects a patch.
  return { ...sealed, replayExactly: async reason => {
    const result = await replay(reason);
    return seal({ filename: result.stageDbPath, paths: result.sourcePaths, witnesses: result.witnesses,
      publication: result.publication }, result.effectiveDifferences ?? prepared.differences);
  } };
}

/** Discards a sparse candidate that final verification did not prove, before it is staged again. */
function discardStage(staged: string, stage: PreparedStage): void {
  try { stage.publication?.discardSnapshots(); }
  catch (error) { console.warn(`Could not discard private replay snapshots: ${String(error)}`); }
  // The buildOverlay cleanup removes any other stage with its staging directory.
  const directory = path.dirname(stage.filename);
  if (path.dirname(directory) === staged && replayStageDirectory.test(path.basename(directory))) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function verifyStagedInputs(root: string, prepared: PreparedOverlay, base: string, staged: StagedOverlay): void {
  reportVerificationWindow('late-revalidation', 'private-swap', 'start', 'rename');
  verifyPublicationInputs(root, prepared.delta, staged.paths, staged.retirementGitIgnore);
  if (staged.witnesses) {
    const { db } = createDatabase(staged.filename, { readOnly: true, immutable: true, mustExist: true });
    try {
      attachBase(db, base);
      requireSynchronous(staged.publication?.validate(db));
      verifyReplayWitnesses(root, staged.witnesses);
    } finally { db.close(); }
  } else {
    verifyInputs(root, prepared.manifest);
  }
  reportVerificationWindow('late-revalidation', 'private-swap', 'end', 'rename');
}

export async function syncShared(checkout: SharedCheckout): Promise<string> {
  const locked = lockOverlay(overlayLocation(checkout), 'wait-exclusive', { writer: true });
  if (!locked) {
    const { status, connection } = openSharedIndex(checkout);
    connection?.close();
    throw readFailure(status, checkout);
  }
  try {
    const owner = readOverlayOwner(checkout, locked);
    const opened = openLockedSharedIndex(checkout, locked, 'verify', owner);
    if (!owner) {
      opened.connection?.close();
      throw readFailure(opened.status, checkout);
    }
    return await syncOpened(checkout, locked, owner, opened);
  } finally { locked.release(); }
}

async function syncOpened(checkout: SharedCheckout, locked: LockedOverlay, owner: string,
  { status, connection }: OpenSharedIndex, explicit = false): Promise<string> {
  const overlay = locked.filename;
  if (!connection) throw readFailure(status, checkout);
  const { generation } = status;
  if (!generation) {
    connection.close();
    throw readFailure(status, checkout);
  }
  try {
    try {
      const refusal = status.refusal === undefined ? undefined : snapshotRefusal(overlay, connection);
      const previousMarker = refusal ? refusal.marker : readMarkerText(overlay);
      // This durable write also settles an earlier marker unlink whose directory sync failed.
      try {
        beginVerification(overlay, generation);
      } catch (error) {
        throw failedPendingMarker(overlay, previousMarker, error);
      }
      // Until it publishes, this sync changes nothing that a reader reads, so
      // readers read the published overlay while it builds (ruling 219). It
      // vouches for its own pending marker only if readers could read before it.
      locked.shareWithReaders(status.refusal === undefined);
      const prepared = prepareOverlay(checkout, generation, baseDatabase(checkout, generation));
      const db = connection.getDb();
      const hasDelta = db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?')
        .get(SHARED_HAS_DELTA_KEY) !== undefined;
      const ignoreScope = prepared.replay || hasDelta ? undefined : observeProducerGitIgnore(checkout.root);
      const boundScope = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?')
        .get(RETIREMENT_GIT_IGNORE_SCOPE_KEY)?.value;
      const expectedScope = ignoreScope && `${status.publicationRevision}:${ignoreScope.digest}`;
      if (prepared.replay || hasDelta || boundScope !== expectedScope) {
        const previousOwnerRecord = readOverlayOwnerRecord(overlay);
        await buildOverlay(checkout, locked, { generation, previousGeneration: generation, explicit, prepared,
          owner: { id: owner }, previousOwner: owner, previousOwnerRecord, previousRefusalMarker: refusal?.marker,
          markerBeforeSync: previousMarker, previousRevision: status.publicationRevision }, connection);
        return generation;
      }
      connection.close();
      reportVerificationWindow('initial-verification', null, 'end');
      checkBaseForRelease(checkout, generation);
      locked.excludeReaders();
      withOverlayRegistrationLock(checkout, locked.verifyDirectory, () => {
        if (readOverlayOwner(checkout, locked) !== owner) refuseOverlayOwnership(locked);
        const previous = readOverlayRegistration(checkout, owner);
        checkBaseForRelease(checkout, generation);
        try {
          if (refusal) {
            writeRefusal(locked, owner, null);
          }
          clearRefusalMarker(overlay);
          checkBaseForRelease(checkout, generation);
          locked.verifyDirectory();
          registerOverlay(checkout, owner, generation, engineHash, locked.location.directory);
          checkBaseForRelease(checkout, generation);
        } catch (error) {
          restoreOverlayPart(overlay, 'checkout registration', () => restoreOverlayRegistration(checkout, owner, previous));
          if (refusal && status.refusal !== undefined) {
            const restoredValue = restoreOverlayPart(overlay, 'refusal metadata', () =>
              writeRefusal(locked, owner, refusal.metadata?.value ?? null, refusal.metadata?.updated_at));
            const restoredMarker = restoreOverlayPart(overlay, 'refusal marker', () => {
              if (refusal.marker === undefined) clearRefusalMarker(overlay);
              else atomicWrite(refusalMarkerPath(overlay), refusal.marker);
            });
            if (!restoredValue || !restoredMarker) {
              const reason = status.refusal;
              restoreOverlayPart(overlay, 'overlay refusal', () => persistRefusal(checkout, locked, owner, generation, reason));
            }
          }
          throw error;
        }
      });
    } finally {
      if (connection.isOpen()) connection.close();
    }
  } catch (error) {
    // A refusal is stored with readers kept out, as a publication is.
    excludeReadersAfter(locked, error);
    if (error instanceof SharedIndexError && error.state === 'needs-rebase') {
      // The pending marker replaced the previous refusal, even when the reason repeats.
      persistRefusal(checkout, locked, owner, generation, error.detail);
    }
    throw error;
  }
  cleanReadyOverlay(checkout, locked, owner, status.publicationRevision ?? 0);
  cleanPublicationReservations(checkout, locked, owner, generation, explicit);
  return generation;
}

/**
 * Takes shared-init.lock exclusively again after a failure, before the failure
 * is stored. If this process's own open read keeps it from that, the failure
 * stands with the pending marker in place, so readers refuse as after a kill.
 */
function excludeReadersAfter(locked: LockedOverlay, failure: unknown): void {
  try {
    locked.excludeReaders();
  } catch (error) {
    console.warn(`Could not lock the overlay to record the failure: ${String(error)}`);
    throw failure;
  }
}

function persistRefusal(checkout: SharedCheckout, locked: LockedOverlay, owner: string, generation: string, reason: string): void {
  const overlay = locked.filename;
  let sqliteError: unknown;
  const marker = readRefusalMarker(overlay);
  if (!marker || marker.pending) {
    try {
      writeRefusal(locked, owner, reason);
      if (marker) restoreOverlayPart(overlay, 'pending verification marker', () => clearRefusalMarker(overlay));
      return;
    } catch (error) {
      if (error instanceof OverlayOwnershipError) throw error;
      sqliteError = error;
    }
  }
  try {
    const head = git(checkout.root, ['rev-parse', 'HEAD']).trim();
    atomicWrite(refusalMarkerPath(overlay), JSON.stringify({ generation, head, reason }));
  } catch (markerError) {
    try {
      const identity = overlayFileIdentity(overlay);
      readOverlayMetadata(locked, owner, identity);
      const revision = authenticatedPublicationRevision(locked, owner, identity);
      if (revision !== null) retainOverlayPublicationRevision(checkout, locked, owner, revision);
      checkOverlayEntry(locked, identity);
      fs.unlinkSync(overlay);
      fsyncPath(path.dirname(overlay));
    } catch (unlinkError) {
      const detail = sqliteError ? `${String(sqliteError)}; ` : '';
      throw new SharedIndexError('needs-rebase',
        `${reason}; could not persist refusal: ${detail}${String(markerError)}; could not safely remove overlay: ${String(unlinkError)}`);
    }
    throw new SharedIndexError('needs-rebase', `${reason}; removed the overlay because the refusal could not be stored`);
  }
}

/**
 * A pending marker that could not be stored fails the sync before COMMIT
 * (ruling 220): the generic record before any input is read, or the WAL route's
 * attempt record before its transaction. Nothing was published, so the sync
 * stores no refusal: readers keep the published graph and the next sync
 * retries. A marker left where readers see it (this sync's earlier record, or a
 * write that failed after its rename) is replaced by the marker found before
 * this sync, or removed, while this sync still holds the lock. The returned
 * error names the failure, and any failure to undo the write.
 */
function failedPendingMarker(overlay: string, previous: string | undefined, error: unknown): Error {
  let undo = '';
  try {
    if (readMarkerText(overlay) !== previous) {
      if (previous === undefined) clearRefusalMarker(overlay);
      else atomicWrite(refusalMarkerPath(overlay), previous);
    }
  } catch (undoError) {
    undo = `; could not remove the partial pending marker: ${String(undoError)}`;
  }
  return new Error(`Could not record pending overlay verification: ${String(error)}${undo}`);
}

function readMarkerText(overlay: string): string | undefined {
  const filename = refusalMarkerPath(overlay);
  return existsOverlay(filename) ? fs.readFileSync(filename, 'utf8') : undefined;
}

function snapshotRefusal(overlay: string, connection: DatabaseConnection): {
  marker?: string;
  metadata?: { value: string; updated_at: number };
} {
  const marker = readMarkerText(overlay);
  const metadata = connection.getDb()
    .prepare('SELECT value, updated_at FROM main.project_metadata WHERE key = ?')
    .get(META.refusal) as { value: string; updated_at: number } | undefined;
  return { marker, metadata };
}

function clearRefusalMarker(overlay: string): void {
  const filename = refusalMarkerPath(overlay);
  try {
    ownedEntry(filename);
    fs.unlinkSync(filename);
    fsyncPath(path.dirname(filename));
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function writeRefusal(locked: LockedOverlay, owner: string, detail: string | null, updatedAt = Date.now()): void {
  const overlay = locked.filename;
  const identity = overlayFileIdentity(overlay);
  const { db } = createDatabase(overlay, { verifyLegacyFile: true, mustExist: true });
  try {
    checkOverlayOwner(db, locked, owner, identity);
    db.pragma('busy_timeout = 5000');
    if (detail === null) {
      db.prepare('DELETE FROM project_metadata WHERE key = ?').run(META.refusal);
    } else {
      db.prepare(`INSERT INTO project_metadata (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(META.refusal, detail, updatedAt);
    }
  } finally { db.close(); }
}

export function uninitShared(checkout: SharedCheckout): void {
  // Uninit builds nothing, so it keeps readers out from its start to the unlink.
  const locked = lockOverlay(overlayLocation(checkout), 'wait-exclusive', { writer: true });
  if (!locked) return;
  const overlay = locked.filename;
  try {
    const binding = readOverlayBinding(checkout, locked);
    const owner = binding?.id;
    const identity = existsOverlay(overlay) ? overlayFileIdentity(overlay) : undefined;
    if (identity !== undefined) readOverlayMetadata(locked, owner, identity);
    if (!owner) {
      if (!locked.location.insideCheckout || readOverlayOwnerRecord(overlay) !== undefined) refuseOverlayOwnership(locked);
      return;
    }
    const removeFiles = () => {
      locked.verifyDirectory();
      if (identity !== undefined) {
        const revision = authenticatedPublicationRevision(locked, owner, identity);
        if (revision !== null) retainOverlayPublicationRevision(checkout, locked, owner, revision);
        checkOverlayEntry(locked, identity);
      }
      for (const suffix of overlaySuffixes) {
        const filename = overlay + suffix;
        if (existsOverlay(filename)) fs.unlinkSync(filename);
      }
      fsyncPath(path.dirname(overlay));
    };
    if (fs.lstatSync(checkout.repoDir, { throwIfNoEntry: false })) {
      if (binding?.update) updateOverlayBinding(checkout, locked, owner);
      withOverlayRegistrationLock(checkout, locked.verifyDirectory, () => {
        if (readOverlayOwner(checkout, locked) !== owner) refuseOverlayOwnership(locked);
        removeFiles();
        locked.verifyDirectory();
        unregisterOverlay(checkout, owner);
        releaseOverlayPublications(checkout, owner, engineHash);
      });
    } else removeFiles();
  } finally {
    locked.release();
  }
}
