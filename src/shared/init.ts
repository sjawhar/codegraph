import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { ReferenceResolver } from '../resolution';
import { makeGitignoreLocalOnly } from '../directory';
import { attachImmutableBase, initializeMasks } from './attachment';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { firstDifferentInput, snapshot } from './snapshot';
import { checkBaseForRelease, checkDonorMetadata, checkLocalBase, checkOverlayEntry, checkOverlayOwner, engineHash,
  generationDirectory, lockOverlay, missingBaseState, newOverlayOwner, openLockedSharedIndex, openSharedIndex, META,
  newest, overlayFileIdentity, overlayLocation,
  OverlayOwnershipError, overlayOwnerPath, readFailure, readManifest, readOverlayMetadata, readOverlayOwner,
  readOverlayOwnerRecord, readRefusalMarker, refusalMarkerPath, refuseOverlayOwnership, refreshBaseMarks,
  SharedIndexError, type LockedOverlay, type OpenSharedIndex } from './store';
import { checkoutWitness, consumePrepareRegistration, holdPublicationRegistration, readOverlayRegistration, registerOverlay,
  releaseOverlayPublications, releasePublicationRegistration, restoreOverlayRegistration, unregisterOverlay } from './registry';

export function initShared(checkout: SharedCheckout, options: { base?: string; force?: boolean } = {}): string {
  const location = overlayLocation(checkout);
  const local = location.directory;
  const repo = checkout.repository.repo;
  let selected = options.base;
  // An unusable base must not leave a new index directory in the checkout.
  if (!fs.existsSync(local)) {
    if (!location.insideCheckout) throw new SharedIndexError('incompatible', `Overlay directory disappeared at ${local}`);
    checkoutWitness(checkout.root);
    selected ??= newest(checkout.repoDir) ?? undefined;
    if (!selected) throw readFailure({ state: missingBaseState(checkout), repo, generation: null }, checkout);
    const release = lockBase(checkout, selected);
    try { verifyInputs(checkout, selected); } finally { release(); }
    ownedDirectory(local);
  }
  const locked = lockOverlay(location, 'wait-exclusive', checkout.root);
  if (!locked) throw new SharedIndexError('incompatible', `Could not lock the overlay directory at ${local}`);
  const overlay = locked.filename;
  let releasePrevious: (() => void) | undefined;
  try {
    const replacing = existsOverlay(overlay);
    const previousOwnerRecord = readOverlayOwnerRecord(overlay);
    const owner = readOverlayOwner(checkout, locked, { record: previousOwnerRecord });
    const localRebuild = options.force === true && location.insideCheckout;
    if (!owner && (!location.insideCheckout || ((replacing || previousOwnerRecord !== undefined) && !localRebuild))) {
      refuseOverlayOwnership(locked);
    }
    let previousOwner: string | undefined;
    let previousGeneration: string | null = null;
    if (replacing && owner) {
      try {
        const opened = openLockedSharedIndex(checkout, locked, 'verify', owner);
        const { status, connection } = opened;
        previousOwner = owner;
        previousGeneration = status.generation;
        if (connection && !options.force && (!options.base || options.base === status.generation)) {
          return syncOpened(checkout, locked, owner, opened, options.base !== undefined);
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
        if (!(error instanceof OverlayOwnershipError && localRebuild)) throw error;
      }
    }
    selected ??= newest(checkout.repoDir) ?? undefined;
    if (!selected) throw readFailure({ state: missingBaseState(checkout), repo, generation: null }, checkout);
    const nextOwner = owner === undefined ? newOverlayOwner(checkout, locked) : { id: owner };
    const forced = options.force || replacing || olderOverlayFiles(overlay).length > 0;
    const rebuild = forced ? holdLock(path.join(checkout.store, 'rebuild.lock'), 'wait-exclusive') : undefined;
    try {
      buildOverlay(checkout, locked, {
        generation: selected, previousGeneration, explicit: options.base !== undefined,
        owner: nextOwner,
        previousOwner, previousOwnerRecord,
      });
    } finally {
      rebuild?.();
    }
    return selected;
  } finally {
    try { releasePrevious?.(); } finally { locked.release(); }
  }
}

function existsOverlay(overlay: string): boolean {
  try { ownedEntry(overlay); return true; } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function lockBase(checkout: SharedCheckout, generation: string): () => void {
  const baseDir = generationDirectory(checkout.repoDir, generation);
  let release: (() => void) | undefined;
  try {
    refreshBaseMarks(checkout, generation);
    checkLocalBase(checkout, generation);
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

function buildOverlay(checkout: SharedCheckout, locked: LockedOverlay, options: {
  generation: string;
  previousGeneration: string | null;
  explicit: boolean;
  owner: { id: string; record?: string };
  previousOwner?: string;
  previousOwnerRecord?: string;
}): void {
  const { generation, previousGeneration, explicit, owner, previousOwner, previousOwnerRecord } = options;
  const overlay = locked.filename;
  const release = lockBase(checkout, generation);
  try {
    verifyInputs(checkout, generation);
    const local = path.dirname(overlay);
    makeGitignoreLocalOnly(checkout.root, local);
    const staged = fs.mkdtempSync(path.join(local, '.overlay-'));
    let committed = false;
    try {
      const stagedDb = path.join(staged, 'overlay.db');
      const conn = DatabaseConnection.initialize(stagedDb);
      try {
        const db = conn.getDb();
        initializeMasks(db);
        const baseDir = generationDirectory(checkout.repoDir, generation);
        attachImmutableBase(db, path.join(baseDir, 'codegraph.db'));
        checkDonorMetadata(db, checkout.repository.repo, generation);
        db.transaction(() => {
          db.exec('INSERT INTO main.project_metadata SELECT * FROM base.project_metadata');
          db.prepare('INSERT INTO main.project_metadata VALUES (?,?,?)').run(META.differences, '0', Date.now());
          db.prepare('INSERT INTO main.project_metadata VALUES (?,?,?)').run(META.overlayOwner, owner.id, Date.now());
        })();
        db.exec('DETACH DATABASE base');
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint.busy !== 0 || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
          throw new Error('Could not seal the overlay in rollback-journal mode');
        }
      } finally { conn.close(); }
      fsyncPath(stagedDb);
      publishOverlay(checkout, locked, generation, staged, stagedDb, owner, previousOwner, previousOwnerRecord);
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
    cleanReadyOverlay(locked, owner.id);
    releasePublicationRegistration(checkout, owner.id, generation);
    if (previousGeneration && previousGeneration !== generation) {
      releasePublicationRegistration(checkout, owner.id, previousGeneration);
    }
    if (explicit) consumePrepareRegistration(checkout, generation);
  } finally {
    release();
  }
}

const journalSuffixes = ['-wal', '-shm', '-journal'];
const overlaySuffixes = ['', ...journalSuffixes, '.refusal'];
const stageFilenames = new Set([
  'overlay.db', ...journalSuffixes.map(suffix => `overlay.db${suffix}`),
  'previous.db', 'previous.db.refusal',
]);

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
  owner: { id: string; record?: string }, previousOwner: string | undefined, previousOwnerRecord: string | undefined,
): void {
  const overlay = locked.filename;
  const local = path.dirname(overlay);
  const marker = refusalMarkerPath(overlay);
  const previousDb = path.join(staged, 'previous.db');
  const previousMarker = refusalMarkerPath(previousDb);
  const hadOverlay = existsOverlay(overlay);
  const hadMarker = existsOverlay(marker);
  const previousRegistration = readOverlayRegistration(checkout, owner.id);
  // Checkpoint the previous database so restoring one file also restores any journaled changes.
  sealPreviousOverlay(locked, hadOverlay, previousOwner);
  if (hadOverlay) fs.copyFileSync(overlay, previousDb, fs.constants.COPYFILE_FICLONE);
  if (hadMarker) fs.copyFileSync(marker, previousMarker);
  checkBaseForRelease(checkout, generation);
  // A process that stops after the swap can leave the old checkout registration in place.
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
    // An interrupted first publication is readable only if its staged database
    // already has the identity recorded here. A migration gets a new identity.
    if (owner.record !== undefined) atomicWrite(overlayOwnerPath(overlay), owner.record);
    restorePublication = holdPublicationRegistration(checkout, owner.id, generation, engineHash);
    checkBaseForRelease(checkout, generation);
    fs.renameSync(stagedDb, overlay);
  } catch (error) {
    restoreOverlayPart(overlay, 'overlay ownership record', restoreOwner);
    if (restorePublication) restoreOverlayPart(overlay, 'publication reservation', restorePublication);
    throw error;
  }
  try {
    if (hadMarker) fs.unlinkSync(marker);
    fsyncPath(local);
    checkBaseForRelease(checkout, generation);
    registerOverlay(checkout, owner.id, generation, engineHash);
    checkBaseForRelease(checkout, generation);
  } catch (error) {
    const restore = (part: string, step: () => void) => restoreOverlayPart(overlay, part, step);
    const restoredRegistration = restore('checkout registration', () => restoreOverlayRegistration(checkout, owner.id, previousRegistration));
    const restoredOverlay = restore('overlay database', () => {
      if (hadOverlay) fs.renameSync(previousDb, overlay);
      else fs.unlinkSync(overlay);
    });
    const restoredOwner = restore('overlay ownership record', restoreOwner);
    if (hadMarker && !restore('refusal marker', () => fs.renameSync(previousMarker, marker)) &&
        restoredOverlay && restoredOwner && previousOwner) {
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
    if (restorePublication && restoredOverlay && restoredOwner && restoredRegistration && syncedDirectory) {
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

function cleanAbandonedStages(local: string): void {
  try {
    for (const name of fs.readdirSync(local)) {
      if (!/^\.overlay-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const staged = path.join(local, name);
      try {
        ownedEntry(staged, true);
        const entries = fs.readdirSync(staged);
        if (entries.some(entry => !stageFilenames.has(entry))) continue;
        const files = entries.map(entry => path.join(staged, entry));
        for (const file of files) ownedEntry(file);
        for (const file of files) fs.unlinkSync(file);
        fs.rmdirSync(staged);
      } catch (error) {
        console.warn(`Could not remove overlay staging directory ${staged}: ${String(error)}`);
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

function cleanReadyOverlay(locked: LockedOverlay, owner: string): void {
  const overlay = locked.filename;
  const local = path.dirname(overlay);
  try {
    const older = new Set(olderOverlayFiles(overlay).map(filename => filename.replace(/(?:-wal|-shm|-journal|\.refusal)$/, '')));
    // Other engines use the same directory lock and ownership record.
    for (const filename of older) {
      try {
        if (!existsOverlay(filename)) continue;
        const older = { ...locked, filename };
        const identity = overlayFileIdentity(filename);
        readOverlayMetadata(older, owner, identity);
        checkOverlayEntry(older, identity);
        for (const suffix of overlaySuffixes) {
          const entry = filename + suffix;
          if (existsOverlay(entry)) fs.unlinkSync(entry);
        }
      } catch (error) {
        console.warn(`Could not remove old CodeGraph overlay file ${filename}: ${String(error)}`);
      }
    }
    if (older.size > 0) fsyncPath(local);
  } catch (error) {
    console.warn(`Could not finish cleaning old overlays in ${local}: ${String(error)}`);
  }
  cleanAbandonedStages(local);
}

function verifyInputs(checkout: SharedCheckout, generation: string, leased?: DatabaseConnection): void {
  const manifest = readManifest(checkout.repoDir, generation);
  if (manifest.repo !== checkout.repository.repo) throw new SharedIndexError('incompatible', 'Base belongs to another repository');
  const changed = firstDifferentInput(manifest.extractionInputs, snapshot(checkout.root).inputs);
  if (changed !== undefined) {
    throw new SharedIndexError('needs-rebase', `Checkout input differs from the base: ${changed}`);
  }
  if (manifest.resolutionInputs.length) {
    const database = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
    if (!leased) ownedEntry(database);
    const connection = leased ?? DatabaseConnection.open(database, { readOnly: true });
    try {
      const resolver = new ReferenceResolver(checkout.root, new QueryBuilder(connection.getDb()));
      for (const witness of manifest.resolutionInputs) {
        if (resolver.replayInput(witness) !== witness.answer) {
          const detail = witness.detail && witness.kind === 'package' ? ` (${witness.detail})` : '';
          throw new SharedIndexError('needs-rebase', `Resolver input differs from the base: ${witness.input || '.'}${detail}`);
        }
      }
    } finally { if (!leased) connection.close(); }
  }
}

export function syncShared(checkout: SharedCheckout): string {
  const locked = lockOverlay(overlayLocation(checkout), 'wait-exclusive');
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
    return syncOpened(checkout, locked, owner, opened);
  } finally { locked.release(); }
}

function syncOpened(checkout: SharedCheckout, locked: LockedOverlay, owner: string,
  { status, connection }: OpenSharedIndex, explicit = false): string {
  const overlay = locked.filename;
  if (!connection) throw readFailure(status, checkout);
  const { generation } = status;
  if (!generation) {
    connection.close();
    throw readFailure(status, checkout);
  }
  try {
    try {
      verifyInputs(checkout, generation, connection);
      checkBaseForRelease(checkout, generation);
      const previous = readOverlayRegistration(checkout, owner);
      const refusal = status.refusal === undefined ? undefined : snapshotRefusal(overlay, connection);
      checkBaseForRelease(checkout, generation);
      try {
        if (refusal) {
          writeRefusal(locked, owner, null);
          clearRefusalMarker(overlay);
        }
        checkBaseForRelease(checkout, generation);
        registerOverlay(checkout, owner, generation, engineHash);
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
    } finally {
      connection.close();
    }
  } catch (error) {
    if (error instanceof SharedIndexError && error.state === 'needs-rebase' && status.refusal !== error.detail) {
      persistRefusal(checkout, locked, owner, generation, error.detail);
    }
    throw error;
  }
  cleanReadyOverlay(locked, owner);
  releasePublicationRegistration(checkout, owner, generation);
  if (explicit) consumePrepareRegistration(checkout, generation);
  return generation;
}

function persistRefusal(checkout: SharedCheckout, locked: LockedOverlay, owner: string, generation: string, reason: string): void {
  const overlay = locked.filename;
  let sqliteError: unknown;
  if (!readRefusalMarker(overlay)) {
    try {
      writeRefusal(locked, owner, reason);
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

function snapshotRefusal(overlay: string, connection: DatabaseConnection): {
  marker?: string;
  metadata?: { value: string; updated_at: number };
} {
  const filename = refusalMarkerPath(overlay);
  const marker = existsOverlay(filename) ? fs.readFileSync(filename, 'utf8') : undefined;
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
  const locked = lockOverlay(overlayLocation(checkout), 'wait-exclusive');
  if (!locked) return;
  const overlay = locked.filename;
  try {
    const owner = readOverlayOwner(checkout, locked);
    const identity = existsOverlay(overlay) ? overlayFileIdentity(overlay) : undefined;
    if (identity !== undefined) readOverlayMetadata(locked, owner, identity);
    if (!owner) {
      if (!locked.location.insideCheckout || readOverlayOwnerRecord(overlay) !== undefined) refuseOverlayOwnership(locked);
      return;
    }
    if (identity !== undefined) checkOverlayEntry(locked, identity);
    for (const suffix of overlaySuffixes) {
      const filename = overlay + suffix;
      if (existsOverlay(filename)) fs.unlinkSync(filename);
    }
    fsyncPath(path.dirname(overlay));
    unregisterOverlay(checkout, owner);
    releaseOverlayPublications(checkout, owner, engineHash);
  } finally {
    locked.release();
  }
}
