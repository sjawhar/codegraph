import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir, isCodeGraphDataDir, makeGitignoreLocalOnly } from '../directory';
import { replayInput } from '../resolution/input-reader';
import { attachBase, attachImmutableBase, initializeMasks, SHARED_HAS_DELTA_KEY, verifyOverlayReferences, type BaseAttachGuard } from './attachment';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { GO_FUNC_FIELD_PROPOSALS_KEY } from './go-func-field-replay';
import { prepareOverlayInputReceipt, type OverlayInputReceipt } from './overlay-input-receipt';
import { reportVerificationWindow, startSharedPhase } from './phases';
import { replayOverlay, verifyReplayWitnesses } from './replay';
import { DEPENDENCY_COVERAGE, dependencySourceOrder } from './replay-dependency-schedule';
import type { PatchPublication } from './replay-patch';
import { registerOverlay } from './registry';
import { UnprovedOverlayPatch } from './replay-patch-storage';
import { readProvenBaseSchedule, readProvenPriorCoverage, requireProvenPriorReceipts } from './replay-predecessor-proof';
import { compareSnapshot, firstDifferentInput, snapshot, type CheckoutDelta } from './snapshot';
import { beginVerification, clearRefusalMarker, endVerification, engineHash, engineId, generationDirectory, hasWithdrawalMark,
  missingOrWithdrawn, openSharedIndex, META, newest, overlayLeasePath, overlayOpeningPath, overlayPath, overlaySidecars, readFailure,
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
    if (hasOverlay(overlay)) return await syncLocked(checkout, overlay);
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
}

function publicationGuard(checkout: SharedCheckout, generation: string): PublicationGuard {
  const register = () => registerOverlay(checkout, generation, engineHash);
  return {
    attach: attach => whileNotWithdrawn(checkout, generation, attach),
    publish: step => whileNotWithdrawn(checkout, generation, () => {
      step();
      register();
    }),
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
    db.prepare('INSERT INTO main.project_metadata SELECT * FROM base.project_metadata WHERE key <> ?')
      .run(GO_FUNC_FIELD_PROPOSALS_KEY);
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
    // Keep the overlay only when keyed replay would accept it as its predecessor.
    readProvenBaseSchedule(db);
    if (!requireProvenPriorReceipts(db, 'main', true)) return false;
    return readProvenPriorCoverage(db, 'main').source_order === dependencySourceOrder(paths) &&
      db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(META.refusal) === undefined;
  } catch {
    // Older or damaged overlays take the replay path, which reports the reason.
    return false;
  }
}

async function publishOverlay(
  checkout: SharedCheckout, overlay: string, base: string, prepared: PreparedOverlay, guard: PublicationGuard,
  prior?: PriorOverlay,
  sparsePublicationFallback?: string,
): Promise<void> {
  const { manifest, delta, replay } = prepared;
  // A re-entry after an unproved patch verifies again before it publishes.
  if (sparsePublicationFallback !== undefined) reportVerificationWindow('initial-verification', null, 'start');
  const stopDiscovery = startSharedPhase('overlay-input-discovery');
  const donor = prior?.hasDelta && sparsePublicationFallback === undefined ? prior.db : undefined;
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
  const fallback = sparsePublicationFallback ?? (inherited === undefined ? 'missing-replay-input-witnesses'
    : inherited && !inherited.every(witness => replayInput(checkout.root, witness))
      ? 'changed-inherited-resolver-input' : undefined);
  // The base-relative delta stays nonempty after publishing an edit. Skip
  // replay only when the prior receipt proves the checkout is already current.
  if (receipt && donor && receipt.discovery?.paths.length === 0 && fallback === undefined &&
      inherited && isCurrentOverlay(donor, delta.snapshot.sourcePaths)) {
    verifyPublicationInputs(checkout.root, delta, delta.snapshot.sourcePaths);
    verifyReplayWitnesses(checkout.root, inherited);
    reportVerificationWindow('initial-verification', null, 'end');
    guard.publish(() => endVerification(overlay));
    return;
  }
  const local = path.dirname(overlay);
  const staged = fs.mkdtempSync(path.join(local, '.overlay-'));
  let publication: PatchPublication | undefined;
  let failedPatch: string;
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
        basePredecessor: prior?.hasDelta === false ? manifest.resolutionInputs : undefined,
        publicationPageSize: prior?.walPageSize,
        discovery: receipt.discovery,
        onlyAddedInputs: delta.inputDifferences.every(([file]) => added.has(file)),
        ...(fallback === undefined ? {} : { forceExactReplay: true, sparsePublicationFallback: fallback }),
      });
      stagedDb = result.stageDbPath;
      // Patch paths can be relative to the predecessor. Keep the prepared
      // base-relative count unless full replay supplies its expanded count.
      if (!result.publication) differences = result.effectiveDifferences ?? differences;
      witnesses = fallback === undefined && inherited
        ? mergeReplayWitnesses(inherited, result.witnesses) : result.witnesses;
      replayPaths = result.sourcePaths;
      publication = result.publication;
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
      } finally { db.close(); }
      return;
    }

    // A live WAL overlay stays WAL; a sealed one becomes WAL once it has a dependency schedule.
    let publishWal = prior?.walPageSize !== undefined;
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
      publishWal ||= db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?")
        .get(DEPENDENCY_COVERAGE) !== undefined;
      stop({ peakStagingBytes: fs.statSync(stagedDb).size, peakWalBytes: walBytes });
    } finally {
      if (connection) connection.close();
      else db.close();
    }

    reportVerificationWindow('late-revalidation', 'private-swap', 'start', 'rename');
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
    reportVerificationWindow('late-revalidation', 'private-swap', 'end', 'rename');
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
    reportVerificationWindow('publication', 'private-swap', 'start', 'rename');
    if (prior?.walPageSize !== undefined) replaceLiveOverlay(stagedDb, overlay, staged, publishWal, guard);
    else guard.publish(() => publishPrivateOverlay(stagedDb, overlay, publishWal));
    reportVerificationWindow('publication', 'private-swap', 'end', 'rename');
    return;
  } catch (error) {
    publication?.discardSnapshots();
    if (!publication || !(error instanceof UnprovedOverlayPatch) || sparsePublicationFallback !== undefined) throw error;
    failedPatch = error.message;
  } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  // The private-swap route verifies its inputs again: refuse fresh reads first.
  // A first init has no published overlay for a reader to see.
  if (prior) beginVerification(overlay, prepared.manifest.generation);
  return publishOverlay(checkout, overlay, base, prepared, guard, prior, failedPatch);
}

/**
 * Creates a reader lock file of the overlay. Only a writer under the checkout lock creates these files, so a missing
 * one cannot be busy; do not wait for it.
 */
function installLockFile(filename: string): void {
  try { ownedEntry(filename); }
  catch (error) { if (!missing(error)) throw error; holdLock(filename, 'try-exclusive')(); }
}

function publishPrivateOverlay(stagedDb: string, overlay: string, wal: boolean): void {
  if (overlaySidecars(stagedDb).length) throw new Error('Private overlay still has SQLite sidecars');
  // Readers of a WAL overlay find its opening lock before the database is at the path.
  if (wal) installLockFile(overlayOpeningPath(overlay));
  if (hasOverlay(overlay)) {
    if (overlaySidecars(overlay).length) throw new Error('Cannot replace a sealed overlay with live SQLite sidecars');
    if (wal) installLockFile(overlayLeasePath(overlay));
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

/**
 * Replaces the live WAL overlay by renaming the sealed private one over it. SQLite finds a database's log and index
 * by the database's path, so the old file's `-wal` and `-shm` leave the path in the same step as the rename: a new
 * connection to the replacement would otherwise apply the old file's log to it. A reader that opened the old file
 * keeps its descriptors, so it keeps reading its own snapshot, and SQLite does not delete or checkpoint the files at
 * the path when it closes a database that has moved.
 */
function replaceLiveOverlay(stagedDb: string, overlay: string, staged: string, wal: boolean, guard: PublicationGuard): void {
  // Before the opening lock and the fetch lock: copy the commits in the old log into the old file, as far as the open
  // readers' snapshots allow. A crash after the old log has left the path then leaves the old file with those commits.
  ownedEntry(overlay);
  const { db } = createDatabase(overlay);
  try {
    db.pragma('busy_timeout = 5000');
    db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
  } finally { db.close(); }
  // No reader may be between opening the old file and opening its log while the log leaves the path. Readers hold
  // this lock only for their open, and never while they wait for the fetch lock, so this wait is short.
  const releaseOpening = holdLock(overlayOpeningPath(overlay), 'exclusive');
  try { guard.publish(() => swapLiveOverlay(stagedDb, overlay, staged, wal)); } finally { releaseOpening(); }
}

/** Under the fetch lock: moves the old file's log and index into the staging directory, then renames. */
function swapLiveOverlay(stagedDb: string, overlay: string, staged: string, wal: boolean): void {
  if (overlaySidecars(stagedDb).length) throw new Error('Private overlay still has SQLite sidecars');
  const sidecars = overlaySidecars(overlay);
  if (sidecars.includes(`${overlay}-journal`)) throw new Error('Cannot replace a WAL overlay that has a rollback journal');
  if (wal) installLockFile(overlayLeasePath(overlay));
  const moved: [aside: string, sidecar: string][] = [];
  try {
    for (const sidecar of sidecars) {
      const aside = path.join(staged, `retired${sidecar.slice(overlay.length)}`);
      fs.renameSync(sidecar, aside);
      moved.push([aside, sidecar]);
    }
    fs.renameSync(stagedDb, overlay);
  } catch (error) {
    // Put the old file's log and index back beside it. No reader has opened the path since they left it.
    try {
      for (const [aside, sidecar] of moved.reverse()) fs.renameSync(aside, sidecar);
    } catch (restore) {
      throw new AggregateError([error, restore], 'Could not restore the live overlay after a failed replacement');
    }
    throw error;
  }
  fsyncPath(path.dirname(overlay));
}

export async function syncShared(checkout: SharedCheckout): Promise<string> {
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
  const { status, connection } = openSharedIndex(checkout, 'verify');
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
      reportVerificationWindow('initial-verification', null, 'start');
      const prepared = prepareOverlay(checkout, generation, base);
      const db = connection.getDb();
      const hasDelta = db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?')
        .get(SHARED_HAS_DELTA_KEY) !== undefined;
      if (prepared.replay || hasDelta) {
        const walPageSize = db.pragma('main.journal_mode', { simple: true }) === 'wal'
          ? db.pragma('main.page_size', { simple: true }) as number : undefined;
        await publishOverlay(checkout, overlay, base, prepared, guard, { db, hasDelta, walPageSize });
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
    throw error;
  } finally { releaseBase?.(); }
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
