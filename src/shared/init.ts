import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { backupDatabase, canBackupDatabase, createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir, isCodeGraphDataDir, makeGitignoreLocalOnly } from '../directory';
import { replayInput } from '../resolution/input-reader';
import { attachBase, attachImmutableBase, initializeMasks, SHARED_HAS_DELTA_KEY, verifyOverlayReferences, type BaseAttachGuard } from './attachment';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { leaveKeyedRoute, noteEditShapeExit, type KeyedRouteExit } from './edit-shape-exit';
import { prepareOverlayInputReceipt, type OverlayInputReceipt } from './overlay-input-receipt';
import { IncompatibleOrDamaged, RetryOrRefuse } from './replay-refusals';
import { reportVerificationWindow, startSharedPhase } from './phases';
import { PriorOverlayRefused, replayOverlay, verifyReplayWitnesses } from './replay';
import { DEPENDENCY_COVERAGE, dependencySourceOrder } from './replay-dependency-schedule';
import type { PatchPublication } from './replay-patch-storage';
import { registerOverlay } from './registry';
import { UnprovedOverlayPatch } from './replay-patch-storage';
import { readProvenBaseSchedule, readProvenPriorCoverage, requireProvenPriorReceipts } from './replay-predecessor-proof';
import { compareSnapshot, firstDifferentInput, snapshot, type CheckoutDelta } from './snapshot';
import { noteSyncReach, noteSyncRoute, startSyncRecord } from './sync-record';
import { beginVerification, clearRefusalMarker, endVerification, engineHash, engineId, generationDirectory, hasWithdrawalMark,
  holdUnlessWithdrawn, missingOrWithdrawn, openSharedIndex, META, newest, overlayLeasePath, overlayPath, overlaySidecars, readFailure,
  readManifest, readRefusalMarker, refusalMarkerPath, SharedIndexError, whileNotWithdrawn, type BaseManifest } from './store';
import { inputOperationKey, isInputWitness, type InputWitness } from './witnesses';

const STAGING_OWNER = '.shared-overlay-staging';
const REPLAY_INPUT_WITNESSES = 'shared_replay_input_witnesses';

function hasOverlay(overlay: string): boolean {
  try {
    ownedEntry(path.dirname(overlay), true);
    ownedEntry(overlay);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

export async function initShared(checkout: SharedCheckout): Promise<string> {
  const overlay = overlayPath(checkout);
  if (hasOverlay(overlay)) return syncShared(checkout);
  const generation = newest(checkout.repoDir);
  if (!generation) {
    throw new SharedIndexError('base-missing', `Run "codegraph base build --repo ${checkout.repository.repo}" on the host`);
  }
  if (hasWithdrawalMark(checkout.repoDir, generation)) throw new SharedIndexError('base-withdrawn', `Base ${generation} was withdrawn`);
  const baseDir = generationDirectory(checkout.repoDir, generation);
  const base = path.join(baseDir, 'codegraph.db');
  const lease = path.join(baseDir, 'lease');
  // A refused first init must not create a checkout index directory.
  const release = holdGenerationLease(checkout, generation, lease);
  let prepared: PreparedOverlay;
  try {
    reportVerificationWindow('initial-verification', null, 'start');
    prepared = prepareOverlay(checkout, generation, base);
  } finally { release(); }

  const local = getCodeGraphDir(checkout.root);
  ownedDirectory(local);
  const unlock = holdCheckoutLock(overlay);
  try {
    if (hasOverlay(overlay)) {
      // Another init published the overlay first, so this one syncs it: a
      // shared sync, with the sync scope and record `syncShared` opens.
      const finishRecord = startSyncRecord();
      try { return await syncLocked(checkout, overlay); } finally { finishRecord(); }
    }
    const finish = holdGenerationLease(checkout, generation, lease);
    try {
      if (hasWithdrawalMark(checkout.repoDir, generation)) throw new SharedIndexError('base-withdrawn', `Base ${generation} was withdrawn`);
      makeGitignoreLocalOnly(checkout.root);
      await publishOverlay(checkout, overlay, base, prepared, publicationGuard(checkout, generation));
    } finally { finish(); }
  } finally { unlock(); }
  return generation;
}

/** The selected generation's shared lease; a generation gc removed after a withdrawal refuses as withdrawn. */
function holdGenerationLease(checkout: SharedCheckout, generation: string, lease: string): () => void {
  try {
    return holdLock(lease, 'shared');
  } catch (error) {
    throw missingOrWithdrawn(checkout, generation, error);
  }
}

/**
 * An overlay attaches its base, and becomes usable and registered, only while the base generation
 * has no withdrawal mark. Each step runs under the withdrawal writers' lock after a final check of
 * the marks. The caller holds the checkout lock and the generation lease, and the steps never wait
 * for a lease: a reader can hold a lease while it waits for that lock.
 */
interface PublicationGuard {
  /** Runs one SQLite attachment of the base. */
  attach: BaseAttachGuard;
  /** Runs one synchronous step that publishes the overlay or makes it readable, then registers it. */
  publish(step: () => void): void;
  /** The same for a step that replaces a live overlay asynchronously: the lock is held throughout. */
  publishAsync(step: () => Promise<void>): Promise<void>;
}

function publicationGuard(checkout: SharedCheckout, generation: string): PublicationGuard {
  const register = () => registerOverlay(checkout, generation, engineHash);
  return {
    attach: attach => whileNotWithdrawn(checkout, generation, attach),
    publish: step => whileNotWithdrawn(checkout, generation, () => {
      step();
      register();
    }),
    publishAsync: async step => {
      const release = holdUnlessWithdrawn(checkout, generation);
      try {
        await step();
        register();
      } finally { release(); }
    },
  };
}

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
  // The caller holds the generation lease. The manifest is read under the withdrawal writers' lock.
  const manifest = whileNotWithdrawn(checkout, generation, () => readManifest(checkout.repoDir, generation));
  if (manifest.repo !== checkout.repository.repo) throw new SharedIndexError('incompatible', 'Base belongs to another repository');
  if (manifest.repositoryId !== checkout.repository.repositoryId) {
    throw new SharedIndexError('incompatible', 'Base has a different GitHub repository ID');
  }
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
          relative.split(path.sep).some((part) => part === '.git' || isCodeGraphDataDir(part))) {
        throw new SharedIndexError('needs-rebase', `Checkout input differs from the base: ${file}`);
      }
    }
  }
  return { manifest, delta, differences, replay };
}

interface PriorOverlay {
  db: SqliteDatabase;
  hasDelta: boolean;
  walPageSize?: number;
  /** The reason the overlay's receipts refused its open: it is no donor, and the sync rebuilds it from the base. */
  rebuild?: string;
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

/**
 * The exit that stops this sync from replaying keyed from its predecessor (D1):
 * a damaged receipt rebuilds from the base, an unreadable one refuses, a changed
 * inherited resolver input is an edit shape (D5 resolver-inputs closes it).
 */
function keyedReplayFallback(
  root: string, receipt: OverlayInputReceipt, inherited: readonly InputWitness[] | undefined,
): KeyedRouteExit | undefined {
  if (receipt.refusal || !inherited) {
    // Every publication with a delta writes its witnesses (writePublication).
    const refusal = receipt.refusal ?? new IncompatibleOrDamaged('missing-replay-input-witnesses');
    const exit = leaveKeyedRoute(refusal);
    if (exit.kind === 'RetryOrRefuse') throw refusal;
    return exit;
  }
  if (inherited.every(witness => replayInput(root, witness))) return undefined;
  noteEditShapeExit('changed-inherited-resolver-input');
  return { kind: 'edit-shape', reason: 'changed-inherited-resolver-input' };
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
  witnesses: readonly InputWitness[] | undefined, publication?: PatchPublication, hasPriorReceipt = false,
): void {
  const identity = db.prepare('SELECT key, value FROM base.project_metadata WHERE key IN (?, ?, ?)')
    .all(META.repo, META.generation, META.engine);
  const meta = new Map(identity.map(({ key, value }) => [key, value]));
  if (meta.get(META.repo) !== manifest.repo || meta.get(META.generation) !== manifest.generation ||
      meta.get(META.engine) !== engineId) {
    throw new SharedIndexError('incompatible', 'Base database does not match its manifest');
  }
  if (!receipt) {
    db.exec('INSERT INTO main.project_metadata SELECT * FROM base.project_metadata');
  }
  const put = db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?,?,?)');
  const now = Date.now();
  let metadataWritten = 0;
  for (const { key, value } of identity) metadataWritten += put.run(key, value, now).changes;
  metadataWritten += put.run(META.differences, String(differences), now).changes;
  metadataWritten += db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(META.refusal).changes;
  if (receipt) {
    if (!witnesses) throw new Error('Missing resolver input witnesses for the overlay');
    if (!publication) verifyOverlayReferences(db);
    metadataWritten += put.run(SHARED_HAS_DELTA_KEY, '1', now).changes;
    const baseWitnesses = new Set(manifest.resolutionInputs.map(witnessKey));
    const localWitnesses = JSON.stringify(witnesses.filter(witness => !baseWitnesses.has(witnessKey(witness))));
    metadataWritten += db.prepare(`INSERT INTO main.project_metadata VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      WHERE value <> excluded.value`).run(REPLAY_INPUT_WITNESSES, localWitnesses, now).changes;
    const written = receipt.publish(db, publication !== undefined && hasPriorReceipt);
    if (publication) {
      const metadata = publication.work.tables.project_metadata ??= { read: 0, copied: 0, written: 0 };
      metadata.read += identity.length;
      metadata.written += metadataWritten + written.metadataWritten;
      publication.work.tables.overlay_input_receipt = {
        read: receipt.discovery?.priorRowsRead ?? 0, copied: 0, written: written.receiptWritten,
      };
    }
  }
}

function verifyPublicationInputs(
  root: string, delta: CheckoutDelta, replayPaths?: readonly string[],
): void {
  const stop = startSharedPhase('hashing');
  const current = snapshot(root);
  const changed = firstDifferentInput(delta.snapshot.inputs, current.inputs);
  stop();
  if (changed !== undefined) throw new SharedIndexError('needs-rebase', `Checkout changed during overlay build: ${changed}`);
  if (replayPaths && (replayPaths.length !== current.sourcePaths.length ||
      replayPaths.some((file, index) => file !== current.sourcePaths[index]))) {
    throw new SharedIndexError('needs-rebase', 'Checkout changed during overlay build: source discovery order');
  }
}

function isCurrentOverlay(db: SqliteDatabase, paths: readonly string[]): boolean {
  try {
    // Keep the overlay only when the predecessor proof that keyed replay also
    // uses accepts it: sealed receipts, every seal guard, K1.
    // Keeping writes nothing, so a proven overlay is kept in any journal mode;
    // WAL is what in-place keyed publication needs, not a property of the rows.
    readProvenBaseSchedule(db);
    requireProvenPriorReceipts(db, 'main', { inPlace: false, sourcePaths: paths });
    return readProvenPriorCoverage(db, 'main').source_order === dependencySourceOrder(paths) &&
      db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(META.refusal) === undefined;
  } catch {
    // Older or damaged overlays take the replay path, which rebuilds from the
    // base and reports the reason.
    return false;
  }
}

async function publishOverlay(
  checkout: SharedCheckout, overlay: string, base: string, prepared: PreparedOverlay, guard: PublicationGuard,
  prior?: PriorOverlay,
  sparsePublicationFallback?: string,
  rebuildReason?: string,
  rebuildRefusal?: unknown,
): Promise<void> {
  const { manifest, delta, replay } = prepared;
  // A re-entry after an unproved patch verifies again before it publishes.
  if (sparsePublicationFallback !== undefined) reportVerificationWindow('initial-verification', null, 'start');
  const stopDiscovery = startSharedPhase('overlay-input-discovery');
  const donor = prior?.hasDelta && sparsePublicationFallback === undefined && prior.rebuild === undefined ? prior.db : undefined;
  const receipt = replay && prepareOverlayInputReceipt(manifest.extractionInputs, delta.snapshot.inputs, donor);
  if (receipt) stopDiscovery(undefined, {
    baseInputs: manifest.extractionInputs.length,
    verifiedInputs: delta.snapshot.inputs.length,
    comparisons: receipt.discovery?.comparisons ?? 0,
    branchesCompared: receipt.discovery?.branchesCompared ?? 0,
    nodesVisited: receipt.discovery?.nodesVisited ?? 0,
    priorRowsRead: receipt.discovery?.priorRowsRead ?? 0,
  });
  const priorWitnesses = receipt && (donor ? readReplayInputWitnesses(donor) : []);
  const inherited = priorWitnesses && [...manifest.resolutionInputs, ...priorWitnesses];
  const exit = sparsePublicationFallback === undefined && prior?.rebuild === undefined && receipt
    ? keyedReplayFallback(checkout.root, receipt, inherited || undefined) : undefined;
  // A predecessor whose receipts refused (on the open, B1Lead decision D-b, or here) is damaged or
  // older: the sync drops it and rebuilds from the base on the keyed route, as for a prior overlay
  // the keyed route refuses, and the rebuild reports the refusal (repair plan D2, ruling 136 §5).
  const refusedReceipt = prior?.rebuild ?? (exit?.kind === 'IncompatibleOrDamaged' ? exit.reason : undefined);
  if (refusedReceipt !== undefined && rebuildReason === undefined) {
    return publishOverlay(checkout, overlay, base, prepared, guard,
      prior && { ...prior, hasDelta: false, rebuild: undefined }, undefined, refusedReceipt);
  }
  // Exact replay from the base only after an edit-shape exit, or when the rebuild from the base meets a refusal.
  const fallback = sparsePublicationFallback ?? refusedReceipt ?? exit?.reason;
  // The base-relative delta stays nonempty after publishing an edit. Skip
  // replay only when the prior receipt proves the checkout is already current.
  if (receipt && donor && receipt.discovery?.paths.length === 0 && fallback === undefined &&
      inherited && isCurrentOverlay(donor, delta.snapshot.sourcePaths)) {
    verifyPublicationInputs(checkout.root, delta, delta.snapshot.sourcePaths);
    verifyReplayWitnesses(checkout.root, inherited);
    reportVerificationWindow('initial-verification', null, 'end');
    guard.publish(() => endVerification(overlay));
    noteSyncRoute('unchanged');
    return;
  }
  const local = path.dirname(overlay);
  const staged = fs.mkdtempSync(path.join(local, '.overlay-'));
  let publication: PatchPublication | undefined;
  let failedPatch: string | undefined;
  let refusedPrior: string | undefined;
  let priorRefusal: unknown;
  try {
    fs.writeFileSync(path.join(staged, STAGING_OWNER), path.basename(overlay), { flag: 'wx', mode: 0o600 });
    let stagedDb = path.join(staged, 'overlay.db');
    let witnesses: InputWitness[] | undefined;
    let replayPaths: readonly string[] | undefined;
    let differences = prepared.differences;
    if (receipt) {
      const added = new Set(delta.added);
      const result = await replayOverlay({
        checkoutRoot: checkout.root, baseDbPath: base, baseAttachGuard: guard.attach, added: delta.added, changed: delta.changed,
        deleted: delta.deleted, workArea: staged, verificationInputs: delta.snapshot.inputs,
        reuseSourceScan: true,
        previousOverlayPath: prior?.hasDelta ? overlay : undefined,
        // With no published delta (a clean overlay, or none yet on a first init) the keyed route
        // starts from the base that already exists.
        basePredecessor: prior?.hasDelta ? undefined : manifest.resolutionInputs,
        publicationPageSize: prior?.walPageSize,
        discovery: receipt.discovery,
        onlyAddedInputs: delta.inputDifferences.every(([file]) => added.has(file)),
        ...(fallback === undefined ? {} : { forceExactReplay: true, sparsePublicationFallback: fallback }),
        ...(rebuildReason === undefined ? {} : { rebuildReason, rebuildRefusal }),
      });
      stagedDb = result.stageDbPath;
      // Patch paths can be relative to the predecessor. Keep the prepared
      // base-relative count unless full replay supplies its expanded count.
      if (!result.publication) differences = result.effectiveDifferences ?? differences;
      witnesses = fallback === undefined && inherited
        ? mergeReplayWitnesses(inherited, result.witnesses) : result.witnesses;
      replayPaths = result.sourcePaths;
      publication = result.publication;
      noteSyncReach(result.replayWork.rawReferencesVisited, result.replayWork.rawReferencePopulation);
    }
    reportVerificationWindow('initial-verification', null, 'end');
    const stop = startSharedPhase('publication');
    const patch = publication;
    if (patch?.apply) {
      const apply = patch.apply.bind(patch);
      if (prior?.walPageSize === undefined || !receipt || !receipt.discovery || !witnesses) {
        throw new UnprovedOverlayPatch('missing-wal-transport');
      }
      // Release our own pinned read snapshot before writing. The connection
      // still holds its base and overlay leases until syncLocked closes it.
      prior.db.close();
      overlaySidecars(overlay);
      const { db } = createDatabase(overlay);
      try {
        db.pragma('busy_timeout = 5000');
        db.pragma('synchronous = FULL');
        // Overlay edges may refer to nodes in the attached base.
        db.pragma('foreign_keys = OFF');
        attachBase(db, base, guard.attach);
        db.transaction(() => {
          apply(db);
          writePublication(db, manifest, differences, receipt, witnesses, patch, true);
          stop();
          reportVerificationWindow('late-revalidation', 'wal', 'start', 'commit');
          verifyPublicationInputs(checkout.root, delta, replayPaths);
          patch.validate(db);
          verifyReplayWitnesses(checkout.root, witnesses);
          reportVerificationWindow('late-revalidation', 'wal', 'end', 'commit');
        }, {
          immediate: true,
          // Every input check has passed. A kill from here to COMMIT rolls the private writes back,
          // and fresh readers get the previous generation. A withdrawal mark rolls them back too.
          commit: commit => guard.publish(() => {
            endVerification(overlay);
            reportVerificationWindow('publication', 'wal', 'start', 'commit');
            commit();
          }),
        })();
        reportVerificationWindow('publication', 'wal', 'end', 'commit');
        noteSyncRoute('keyed');
      } finally { db.close(); }
      return;
    }

    let publishWal = false;
    const connection = replay ? null : DatabaseConnection.initialize(stagedDb, { pageSize: prior?.walPageSize });
    const db = connection?.getDb() ?? createDatabase(stagedDb).db;
    try {
      if (!replay) initializeMasks(db);
      attachImmutableBase(db, base, guard.attach);
      db.transaction(() => writePublication(db, manifest, differences, receipt, witnesses, publication, prior?.hasDelta))();
      db.exec('DETACH DATABASE base');
      const walBytes = fs.statSync(`${stagedDb}-wal`, { throwIfNoEntry: false })?.size ?? 0;
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint?.busy !== 0) throw new Error('Could not checkpoint the private overlay');
      const journal = db.prepare('PRAGMA journal_mode = DELETE').get();
      if (journal?.journal_mode !== 'delete') throw new Error('Could not seal the private overlay');
      if (prior?.walPageSize !== undefined) {
        if (db.pragma('main.page_size', { simple: true }) !== prior.walPageSize) {
          throw new Error('The private overlay page size differs from the live WAL database');
        }
      } else if (canBackupDatabase()) {
        publishWal = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?")
          .get(DEPENDENCY_COVERAGE) !== undefined;
      }
      stop({ peakStagingBytes: fs.statSync(stagedDb).size, peakWalBytes: walBytes });
    } finally {
      if (connection) connection.close();
      else db.close();
    }

    const publishStep = prior?.walPageSize !== undefined ? 'backup' : 'rename';
    reportVerificationWindow('late-revalidation', 'private-swap', 'start', publishStep);
    verifyPublicationInputs(checkout.root, delta, replayPaths);
    if (witnesses) {
      const { db: candidate } = createDatabase(stagedDb, { readOnly: true });
      try {
        attachBase(candidate, base, guard.attach);
        publication?.validate(candidate);
        verifyReplayWitnesses(checkout.root, witnesses);
      } finally { candidate.close(); }
    } else {
      verifyInputs(checkout.root, manifest);
    }
    reportVerificationWindow('late-revalidation', 'private-swap', 'end', publishStep);
    // Every input check has passed: fresh readers may read the previous
    // generation until the verified staged database is published. On a first
    // init this removes a record left beside an overlay that no longer exists.
    endVerification(overlay);
    if (publishWal) {
      const { db } = createDatabase(stagedDb);
      try {
        if (db.prepare('PRAGMA main.journal_mode = WAL').get()?.journal_mode !== 'wal') {
          throw new Error('Could not enable WAL on the private overlay');
        }
      } finally { db.close(); }
    }
    fsyncPath(stagedDb);
    if (prior?.walPageSize !== undefined) {
      reportVerificationWindow('publication', 'private-swap', 'start', 'backup');
      prior.db.close();
      ownedEntry(overlay);
      overlaySidecars(overlay);
      // SQLite commits the replacement when the backup completes, so the lock spans all of it.
      await guard.publishAsync(() => backupDatabase(stagedDb, overlay));
    } else {
      reportVerificationWindow('publication', 'private-swap', 'start', 'rename');
      guard.publish(() => publishPrivateOverlay(stagedDb, overlay, publishWal));
    }
    reportVerificationWindow('publication', 'private-swap', 'end', publishStep);
    if (publication) noteSyncRoute('keyed');
    return;
  } catch (error) {
    publication?.discardSnapshots();
    if (error instanceof PriorOverlayRefused && prior?.hasDelta) {
      refusedPrior = error.reason;
      priorRefusal = error.refusal;
    } else {
      // A publication refusal re-enters: damage over a prior overlay (IncompatibleOrDamaged,
      // ruling 136 §5) rebuilds from the base on the keyed route; an unproved patch, or damage
      // with no prior delta or in that rebuild, takes exact replay. The transaction has rolled
      // the rows back. A RetryOrRefuse refuses in syncShared; any other error is a defect (M5).
      const rebuilds = error instanceof UnprovedOverlayPatch || error instanceof IncompatibleOrDamaged;
      if (!publication || !rebuilds || sparsePublicationFallback !== undefined) throw error;
      const refused = leaveKeyedRoute(error);
      if (refused.kind === 'IncompatibleOrDamaged' && prior?.hasDelta && rebuildReason === undefined) {
        // Damage found while publishing over the prior overlay: the predecessor is damaged, so the
        // sync drops it and rebuilds from the base on the keyed route (repair plan D2). Its inputs
        // are verified again, so fresh reads refuse first.
        beginVerification(overlay, prepared.manifest.generation);
        refusedPrior = refused.reason;
      } else failedPatch = refused.reason;
    }
  } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  // Nothing was published: rebuild from the base as a checkout with no published delta does,
  // on the keyed route, so the new overlay is a keyed predecessor (ruling 136 section 5).
  if (refusedPrior !== undefined) {
    return publishOverlay(
      checkout, overlay, base, prepared, guard, { ...prior!, hasDelta: false }, undefined, refusedPrior, priorRefusal,
    );
  }
  // The private-swap route verifies its inputs again: refuse fresh reads first.
  // A first init has no published overlay for a reader to see.
  if (prior) beginVerification(overlay, prepared.manifest.generation);
  return publishOverlay(checkout, overlay, base, prepared, guard, prior, failedPatch);
}

function publishPrivateOverlay(stagedDb: string, overlay: string, wal: boolean): void {
  if (overlaySidecars(stagedDb).length) throw new Error('Private overlay still has SQLite sidecars');
  if (hasOverlay(overlay)) {
    if (overlaySidecars(overlay).length) throw new Error('Cannot replace a sealed overlay with live SQLite sidecars');
    if (wal) {
      const lease = overlayLeasePath(overlay);
      // Only a writer under the checkout lock creates the lease, so it cannot be busy; do not wait for it.
      try { ownedEntry(lease); }
      catch (error) { if (!missing(error)) throw error; holdLock(lease, 'try-exclusive')(); }
    }
    fs.renameSync(stagedDb, overlay);
    fsyncPath(path.dirname(overlay));
    return;
  }

  // A stopped refusal writer may have unlinked the old database while a
  // reader still held it. Reuse the pathname after those readers close.
  const release = holdLock(overlayLeasePath(overlay), 'try-exclusive');
  try {
    for (const sidecar of overlaySidecars(overlay)) fs.unlinkSync(sidecar);
    fs.renameSync(stagedDb, overlay);
    fsyncPath(path.dirname(overlay));
  } finally { release(); }
}

export async function syncShared(checkout: SharedCheckout): Promise<string> {
  // Ruling 191a: one record per invocation, written on success and on failure.
  const finishRecord = startSyncRecord();
  try {
    const overlay = overlayPath(checkout);
    try {
      ownedEntry(path.dirname(overlay), true);
      ownedEntry(overlay);
    } catch (error) {
      if (!missing(error)) throw error;
      const { status, connection } = openSharedIndex(checkout, 'verify');
      if (!connection) throw readFailure(status);
      connection.close();
    }
    const unlock = holdCheckoutLock(overlay);
    try { return await syncLocked(checkout, overlay); } finally { unlock(); }
  } finally { finishRecord(); }
}

function holdCheckoutLock(overlay: string): () => void {
  const local = path.dirname(overlay);
  const release = holdLock(path.join(local, 'shared-init.lock'), 'exclusive');
  try {
    // The same checkout lock covers creating and publishing every staging
    // directory. Reclaim only identified staging from a stopped writer.
    const owner = path.basename(overlay);
    for (const entry of fs.readdirSync(local, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\.overlay-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
      const directory = path.join(local, entry.name);
      const marker = path.join(directory, STAGING_OWNER);
      try {
        ownedEntry(directory, true);
        if (ownedEntry(marker).size === Buffer.byteLength(owner) && fs.readFileSync(marker, 'utf8') === owner) {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function removeOverlay(overlay: string): void {
  const release = holdLock(overlayLeasePath(overlay), 'try-exclusive');
  try {
    const sidecars = overlaySidecars(overlay);
    fs.unlinkSync(overlay);
    for (const sidecar of sidecars) {
      try { fs.unlinkSync(sidecar); } catch (error) { if (!missing(error)) throw error; }
    }
    fsyncPath(path.dirname(overlay));
  } finally { release(); }
}

/**
 * Open the published overlay for a sync (B1Lead decision D-b). A refusal its
 * receipts raise on the open (attachBase, openPublishedReplayLogicalOrder) is
 * an exit at sync start: the sync reopens the overlay without its published
 * order, and rebuilds it from the base as it does for a damaged prior overlay
 * on the keyed route, or refuses an unreadable one (syncLocked). Any other
 * error propagates (M5).
 */
function openForSync(checkout: SharedCheckout): ReturnType<typeof openSharedIndex> & {
  refused?: { exit: KeyedRouteExit; error: unknown };
} {
  try {
    return openSharedIndex(checkout, 'verify');
  } catch (error) {
    const exit = leaveKeyedRoute(error);
    return { ...openSharedIndex(checkout, 'rebuild'), refused: { exit, error } };
  }
}

async function syncLocked(checkout: SharedCheckout, overlay: string): Promise<string> {
  if (overlaySidecars(overlay).includes(`${overlay}-journal`) && hasOverlay(overlay)) {
    // A killed refusal transaction can leave SQLite needing a rollback.
    // Recover with the checkout writer lock before opening the pair read-only.
    const { db } = createDatabase(overlay);
    try {
      db.pragma('busy_timeout = 5000');
      db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(META.generation);
    } finally { db.close(); }
  }
  const { status, connection, refused } = openForSync(checkout);
  if (!connection) throw readFailure(status);
  const { generation } = status;
  if (generation === null) {
    connection.close();
    throw readFailure(status);
  }
  const baseDir = generationDirectory(checkout.repoDir, generation);
  const base = path.join(baseDir, 'codegraph.db');
  const guard = publicationGuard(checkout, generation);
  let storedRefusal = false;
  let releaseBase: (() => void) | undefined;
  try {
    try {
      // Fresh readers refuse from here until every input check has passed.
      // The generation is the attached pair's, already validated above.
      beginVerification(overlay, generation);
      // An overlay whose receipts could not be read refuses below, as any unreadable input does.
      if (refused?.exit.kind === 'RetryOrRefuse') throw refused.error;
      reportVerificationWindow('initial-verification', null, 'start');
      const prepared = prepareOverlay(checkout, generation, base);
      const db = connection.getDb();
      const hasDelta = db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?')
        .get(SHARED_HAS_DELTA_KEY) !== undefined;
      const rebuild = refused?.exit.reason;
      if (prepared.replay || hasDelta || rebuild !== undefined) {
        const walPageSize = db.pragma('main.journal_mode', { simple: true }) === 'wal'
          ? db.pragma('main.page_size', { simple: true }) as number : undefined;
        await publishOverlay(checkout, overlay, base, prepared, guard, { db, hasDelta, walPageSize, rebuild });
        return generation;
      }
      storedRefusal = db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(META.refusal) !== undefined;
      // Keep the base leased past closing the pair, until the overlay is readable and registered.
      releaseBase = holdLock(path.join(baseDir, 'lease'), 'shared');
    } finally { connection.close(); }
    reportVerificationWindow('initial-verification', null, 'end');
    guard.publish(() => {
      if (storedRefusal) writeRefusal(overlay, null);
      endVerification(overlay);
    });
  } catch (error) {
    // The pending record replaced any earlier sidecar, so store the concrete
    // reason even when it matches the one the checkout already had.
    if (error instanceof SharedIndexError && error.state === 'needs-rebase') {
      persistRefusal(checkout, overlay, generation, error.detail);
    }
    if (error instanceof RetryOrRefuse) {
      // Ruling 136 §5 (B1Lead decision 2): a sync that cannot read or hold its
      // inputs publishes nothing; it refuses as a changed checkout does, and the
      // existing overlay stays. The record says `refused:<reason>`.
      leaveKeyedRoute(error);
      const cause = error.cause instanceof Error ? `: ${error.cause.message}` : '';
      const detail = `Sync refused (${error.reason})${cause}`;
      persistRefusal(checkout, overlay, generation, detail);
      throw new SharedIndexError('needs-rebase', detail);
    }
    throw error;
  } finally { releaseBase?.(); }
  noteSyncRoute('unchanged');
  return generation;
}

function persistRefusal(checkout: SharedCheckout, overlay: string, generation: string, reason: string): void {
  let sqliteError: unknown;
  const marker = readRefusalMarker(overlay);
  // The pending record is not a refusal of its own: the chain starts at
  // SQLite, then removes the record that would shadow the stored reason.
  if (!marker || marker.pending) {
    try {
      writeRefusal(overlay, reason);
      clearRefusalMarker(overlay);
      return;
    } catch (error) {
      sqliteError = error;
    }
  }
  try {
    const head = git(checkout.root, ['rev-parse', 'HEAD']).trim();
    atomicWrite(refusalMarkerPath(overlay), JSON.stringify({ generation, head, reason }));
  } catch (markerError) {
    try {
      // Stop new readers. Leave SQLite sidecars for any held snapshot.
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

function writeRefusal(overlay: string, detail: string | null): void {
  ownedEntry(overlay);
  const { db } = createDatabase(overlay);
  try {
    db.pragma('busy_timeout = 5000');
    if (detail === null) {
      db.prepare('DELETE FROM project_metadata WHERE key = ?').run(META.refusal);
    } else {
      db.prepare(`INSERT INTO project_metadata (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(META.refusal, detail, Date.now());
    }
  } finally { db.close(); }
}

export function uninitShared(checkout: SharedCheckout): void {
  const overlay = overlayPath(checkout);
  try {
    ownedEntry(path.dirname(overlay), true);
    ownedEntry(overlay);
    const unlock = holdCheckoutLock(overlay);
    try {
      removeOverlay(overlay);
      clearRefusalMarker(overlay);
    } finally { unlock(); }
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
