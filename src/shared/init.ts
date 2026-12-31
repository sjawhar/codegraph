import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { backupDatabase, canBackupDatabase, createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir, isCodeGraphDataDir, makeGitignoreLocalOnly } from '../directory';
import { replayInput } from '../resolution/input-reader';
import { attachBase, attachImmutableBase, initializeMasks, SHARED_HAS_DELTA_KEY, verifyOverlayReferences } from './attachment';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { GO_FUNC_FIELD_PROPOSALS_KEY } from './go-func-field-replay';
import { prepareOverlayInputReceipt, type OverlayInputReceipt } from './overlay-input-receipt';
import { reportVerificationWindow, startSharedPhase } from './phases';
import { replayOverlay, verifyReplayWitnesses } from './replay';
import { DEPENDENCY_COVERAGE, dependencySourceOrder } from './replay-dependency-schedule';
import type { PatchPublication } from './replay-patch';
import { UnprovedOverlayPatch } from './replay-patch-storage';
import { readProvenBaseSchedule, readProvenPriorCoverage, requireIntactPriorSeal, requireProvenPriorReceipts } from './replay-predecessor-proof';
import { IncompatibleOrDamaged } from './replay-refusals';
import { compareSnapshot, firstDifferentInput, snapshot, type CheckoutDelta } from './snapshot';
import { beginVerification, clearRefusalMarker, endVerification, engineId, generationDirectory, openSharedIndex, META, newest,
  overlayLeasePath, overlayPath, overlaySidecars, readFailure, readManifest, readRefusalMarker, refusalMarkerPath,
  SharedIndexError, type BaseManifest } from './store';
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
  const baseDir = generationDirectory(checkout.repoDir, generation);
  const base = path.join(baseDir, 'codegraph.db');
  const lease = path.join(baseDir, 'lease');
  // A refused first init must not create a checkout index directory.
  const release = holdLock(lease, 'shared');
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
    const finish = holdLock(lease, 'shared');
    try {
      makeGitignoreLocalOnly(checkout.root);
      await publishOverlay(checkout, overlay, base, prepared);
    } finally { finish(); }
  } finally { unlock(); }
  return generation;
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
    // Keep the overlay only when the predecessor proof that keyed replay and
    // the Go patch also use accepts it: sealed receipts, every seal guard, K1.
    // Keeping writes nothing, so a proven overlay is kept in any journal mode;
    // WAL is what in-place keyed publication needs, not a property of the rows.
    readProvenBaseSchedule(db);
    if (!requireProvenPriorReceipts(db, 'main', { inPlace: false, sourcePaths: paths })) return false;
    return readProvenPriorCoverage(db, 'main').source_order === dependencySourceOrder(paths) &&
      db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(META.refusal) === undefined;
  } catch (error) {
    // An older or damaged overlay takes the replay path, which rebuilds from
    // the base and reports the reason: the proof's typed refusals only. Every
    // other error propagates, a read error too (repair plan 1.3 D1: it is
    // RetryOrRefuse, which publishes nothing).
    if (error instanceof IncompatibleOrDamaged || error instanceof UnprovedOverlayPatch) return false;
    throw error;
  }
}

async function publishOverlay(
  checkout: SharedCheckout, overlay: string, base: string, prepared: PreparedOverlay,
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
    endVerification(overlay);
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
        checkoutRoot: checkout.root, baseDbPath: base, added: delta.added, changed: delta.changed,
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
        attachBase(db, base);
        db.transaction(() => {
          apply(db);
          writePublication(db, manifest, differences, receipt, witnesses, patch, true);
          stop();
          reportVerificationWindow('late-revalidation', 'wal', 'start', 'commit');
          verifyPublicationInputs(checkout.root, delta, replayPaths);
          patch.validate(db);
          verifyReplayWitnesses(checkout.root, witnesses);
          reportVerificationWindow('late-revalidation', 'wal', 'end', 'commit');
          // Every input check has passed. A kill from here to COMMIT rolls the
          // private writes back, and fresh readers get the previous generation.
          endVerification(overlay);
          reportVerificationWindow('publication', 'wal', 'start', 'commit');
        }, { immediate: true })();
        reportVerificationWindow('publication', 'wal', 'end', 'commit');
      } finally { db.close(); }
      return;
    }

    let publishWal = false;
    const connection = replay ? null : DatabaseConnection.initialize(stagedDb, { pageSize: prior?.walPageSize });
    const db = connection?.getDb() ?? createDatabase(stagedDb).db;
    try {
      if (!replay) initializeMasks(db);
      attachImmutableBase(db, base);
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
        attachBase(candidate, base);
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
      await backupDatabase(stagedDb, overlay);
    } else {
      reportVerificationWindow('publication', 'private-swap', 'start', 'rename');
      publishPrivateOverlay(stagedDb, overlay, publishWal);
    }
    reportVerificationWindow('publication', 'private-swap', 'end', publishStep);
    return;
  } catch (error) {
    publication?.discardSnapshots();
    if (!publication || !(error instanceof UnprovedOverlayPatch) || sparsePublicationFallback !== undefined) throw error;
    failedPatch = error.message;
  } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  // The private-swap route verifies its inputs again: refuse fresh reads first.
  // A first init has no published overlay for a reader to see.
  if (prior) beginVerification(overlay, prepared.manifest.generation);
  return publishOverlay(checkout, overlay, base, prepared, prior, failedPatch);
}

function publishPrivateOverlay(stagedDb: string, overlay: string, wal: boolean): void {
  if (overlaySidecars(stagedDb).length) throw new Error('Private overlay still has SQLite sidecars');
  if (hasOverlay(overlay)) {
    if (overlaySidecars(overlay).length) throw new Error('Cannot replace a sealed overlay with live SQLite sidecars');
    if (wal) {
      const lease = overlayLeasePath(overlay);
      try { ownedEntry(lease); }
      catch (error) { if (!missing(error)) throw error; holdLock(lease, 'exclusive')(); }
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
  let opened: ReturnType<typeof openSharedIndex>;
  try { opened = openSharedIndex(checkout, 'verify'); } catch (error) {
    const damaged = damagedOverlay(overlay, error);
    if (!damaged) throw error;
    return rebuildDamagedOverlay(checkout, overlay, damaged);
  }
  const { status, connection } = opened;
  if (!connection) throw readFailure(status);
  const { generation } = status;
  if (generation === null) {
    connection.close();
    throw readFailure(status);
  }
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  let storedRefusal = false;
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
        await publishOverlay(checkout, overlay, base, prepared, { db, hasDelta, walPageSize });
        return generation;
      }
      storedRefusal = db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(META.refusal) !== undefined;
    } finally { connection.close(); }
  } catch (error) {
    // The pending record replaced any earlier sidecar, so store the concrete
    // reason even when it matches the one the checkout already had.
    if (error instanceof SharedIndexError && error.state === 'needs-rebase') {
      persistRefusal(checkout, overlay, generation, error.detail);
    }
    throw error;
  }
  reportVerificationWindow('initial-verification', null, 'end');
  if (storedRefusal) writeRefusal(overlay, null);
  endVerification(overlay);
  return generation;
}

/**
 * The overlay could not be opened. When the predecessor proof refuses its seal
 * (a guard dropped, or a write the seal recorded), the failure is verified
 * corruption (ruling 136 §5), and the sync rebuilds from the base. Returns the
 * refusal and the overlay's generation; returns undefined when the proof finds
 * no damage, so the open's own error stands.
 */
function damagedOverlay(overlay: string, failure: unknown): { damage: IncompatibleOrDamaged; generation: string } | undefined {
  let db: SqliteDatabase;
  try { db = createDatabase(overlay, { readOnly: true }).db; } catch { throw failure; }
  try {
    try {
      requireIntactPriorSeal(db, 'main');
      return undefined;
    } catch (error) {
      if (!(error instanceof IncompatibleOrDamaged)) throw failure;
      const generation = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(META.generation)?.value;
      return typeof generation === 'string' ? { damage: error, generation } : undefined;
    }
  } finally { db.close(); }
}

/** Rebuild an overlay that the proof refused before it could be opened: an exact replay from its base. */
async function rebuildDamagedOverlay(
  checkout: SharedCheckout, overlay: string, { damage, generation }: { damage: IncompatibleOrDamaged; generation: string },
): Promise<string> {
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const release = holdLock(path.join(path.dirname(base), 'lease'), 'shared');
  try {
    beginVerification(overlay, generation);
    const prepared = prepareOverlay(checkout, generation, base);
    // The damaged overlay is only the publication target: no row of it is read.
    const { db } = createDatabase(overlay);
    try {
      const walPageSize = db.pragma('main.journal_mode', { simple: true }) === 'wal'
        ? db.pragma('main.page_size', { simple: true }) as number : undefined;
      await publishOverlay(checkout, overlay, base, prepared, { db, hasDelta: false, walPageSize }, damage.reason);
    } finally { db.close(); }
  } finally { release(); }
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
