import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { ReferenceResolver } from '../resolution';
import { getCodeGraphDir, isCodeGraphDataDir, makeGitignoreLocalOnly } from '../directory';
import { attachBase, attachImmutableBase, initializeMasks, SHARED_HAS_DELTA_KEY, verifyOverlayReferences } from './attachment';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { GO_FUNC_FIELD_PROPOSALS_KEY } from './go-func-field-replay';
import { prepareOverlayInputReceipt } from './overlay-input-receipt';
import { startSharedPhase } from './phases';
import { replayOverlay, verifyReplayWitnesses } from './replay';
import type { PatchPublication } from './replay-patch';
import { UnprovedOverlayPatch } from './replay-patch-storage';
import { compareSnapshot, firstDifferentInput, snapshot, type CheckoutDelta } from './snapshot';
import { engineId, generationDirectory, openSharedIndex, META, newest, overlayPath, readFailure, readManifest,
  readRefusalMarker, refusalMarkerPath, SharedIndexError, type BaseManifest } from './store';
import type { InputWitness } from './witnesses';

const STAGING_OWNER = '.shared-overlay-staging';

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
  try { prepared = prepareOverlay(checkout, generation, base); } finally { release(); }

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

function verifyBaseWitnesses(root: string, base: string, manifest: BaseManifest, leased?: DatabaseConnection): void {
  if (!manifest.resolutionInputs.length) return;
  const connection = leased ?? DatabaseConnection.open(base, { readOnly: true });
  try {
    const resolver = new ReferenceResolver(root, new QueryBuilder(connection.getDb()));
    for (const witness of manifest.resolutionInputs) {
      if (resolver.replayInput(witness) !== witness.answer) {
        const detail = witness.detail && witness.kind === 'package' ? ` (${witness.detail})` : '';
        throw new SharedIndexError('needs-rebase', `Resolver input differs from the base: ${witness.input || '.'}${detail}`);
      }
    }
  } finally { if (!leased) connection.close(); }
}

function prepareOverlay(checkout: SharedCheckout, generation: string, base: string, leased?: DatabaseConnection): PreparedOverlay {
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
    verifyBaseWitnesses(checkout.root, base, manifest, leased);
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

async function publishOverlay(
  checkout: SharedCheckout, overlay: string, base: string, prepared: PreparedOverlay,
  prior?: { path: string; db: SqliteDatabase },
  sparsePublicationFallback?: string,
): Promise<void> {
  const { manifest, delta, differences, replay } = prepared;
  const stopDiscovery = startSharedPhase('overlay-input-discovery');
  const receipt = replay && prepareOverlayInputReceipt(manifest.extractionInputs, delta.snapshot.inputs, prior?.db);
  if (receipt) stopDiscovery(undefined, {
    baseInputs: manifest.extractionInputs.length,
    verifiedInputs: delta.snapshot.inputs.length,
    comparisons: receipt.discovery?.comparisons ?? 0,
    branchesCompared: receipt.discovery?.branchesCompared ?? 0,
    nodesVisited: receipt.discovery?.nodesVisited ?? 0,
    priorRowsRead: receipt.discovery?.priorRowsRead ?? 0,
  });
  const local = path.dirname(overlay);
  const staged = fs.mkdtempSync(path.join(local, '.overlay-'));
  let publication: PatchPublication | undefined;
  let failedPatch: string;
  try {
    fs.writeFileSync(path.join(staged, STAGING_OWNER), path.basename(overlay), { flag: 'wx', mode: 0o600 });
    let stagedDb = path.join(staged, 'overlay.db');
    let witnesses: InputWitness[] | undefined;
    let replayPaths: readonly string[] | undefined;
    if (receipt) {
      const added = new Set(delta.added);
      const result = await replayOverlay({
        checkoutRoot: checkout.root, baseDbPath: base, added: delta.added, changed: delta.changed,
        deleted: delta.deleted, workArea: staged, verificationInputs: delta.snapshot.inputs,
        reuseSourceScan: true,
        previousOverlayPath: prior?.path,
        discovery: receipt.discovery,
        onlyAddedInputs: delta.inputDifferences.every(([file]) => added.has(file)),
        ...(sparsePublicationFallback === undefined ? {} : { forceExactReplay: true, sparsePublicationFallback }),
      });
      stagedDb = result.stageDbPath;
      witnesses = result.witnesses;
      replayPaths = result.sourcePaths;
      publication = result.publication;
    }
    const stop = startSharedPhase('publication');
    const connection = replay ? null : DatabaseConnection.initialize(stagedDb);
    const db = connection?.getDb() ?? createDatabase(stagedDb).db;
    try {
      if (!replay) initializeMasks(db);
      attachImmutableBase(db, base);
      const identity = db.prepare('SELECT key, value FROM base.project_metadata WHERE key IN (?, ?, ?)')
        .all(META.repo, META.generation, META.engine);
      const meta = new Map(identity.map(({ key, value }) => [key, value]));
      if (meta.get(META.repo) !== manifest.repo || meta.get(META.generation) !== manifest.generation ||
          meta.get(META.engine) !== engineId) {
        throw new SharedIndexError('incompatible', 'Base database does not match its manifest');
      }
      db.transaction(() => {
        if (!replay) {
          db.prepare('INSERT INTO main.project_metadata SELECT * FROM base.project_metadata WHERE key <> ?')
            .run(GO_FUNC_FIELD_PROPOSALS_KEY);
        }
        const put = db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?,?,?)');
        const now = Date.now();
        let metadataWritten = 0;
        for (const { key, value } of identity) metadataWritten += put.run(key, value, now).changes;
        metadataWritten += put.run(META.differences, String(differences), now).changes;
        if (receipt) {
          if (!publication) verifyOverlayReferences(db);
          metadataWritten += put.run(SHARED_HAS_DELTA_KEY, '1', now).changes;
          const written = receipt.publish(db, publication !== undefined);
          if (publication) {
            const metadata = publication.work.tables.project_metadata ??= { read: 0, copied: 0, written: 0 };
            metadata.read += identity.length;
            metadata.written += metadataWritten + written.metadataWritten;
            publication.work.tables.overlay_input_receipt = {
              read: receipt.discovery?.priorRowsRead ?? 0, copied: 0, written: written.receiptWritten,
            };
          }
        }
      })();
      db.exec('DETACH DATABASE base');
      const walBytes = fs.statSync(`${stagedDb}-wal`, { throwIfNoEntry: false })?.size ?? 0;
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint?.busy !== 0) throw new Error('Could not checkpoint the private overlay');
      const journal = db.prepare('PRAGMA journal_mode = DELETE').get();
      if (journal?.journal_mode !== 'delete') throw new Error('Could not seal the private overlay');
      stop({ peakStagingBytes: fs.statSync(stagedDb).size, peakWalBytes: walBytes });
    } finally {
      if (connection) connection.close();
      else db.close();
    }

    const stopHash = startSharedPhase('hashing');
    const current = snapshot(checkout.root);
    const changed = firstDifferentInput(delta.snapshot.inputs, current.inputs);
    stopHash();
    if (changed !== undefined) throw new Error(`Checkout changed during overlay build: ${changed}`);
    if (replayPaths && (replayPaths.length !== current.sourcePaths.length ||
        replayPaths.some((file, index) => file !== current.sourcePaths[index]))) {
      throw new Error('Checkout changed during overlay build: source discovery order');
    }
    if (witnesses) {
      const { db: candidate } = createDatabase(stagedDb, { readOnly: true });
      try {
        attachBase(candidate, base);
        publication?.validate(candidate);
        verifyReplayWitnesses(checkout.root, candidate, witnesses, publication?.queries?.(candidate));
      } finally { candidate.close(); }
    } else {
      verifyBaseWitnesses(checkout.root, base, manifest);
    }
    fsyncPath(stagedDb);
    if (!hasOverlay(overlay)) {
      const orphan = overlayJournal(overlay);
      if (orphan) fs.unlinkSync(orphan);
    }
    fs.renameSync(stagedDb, overlay);
    fsyncPath(local);
    clearRefusalMarker(overlay);
    return;
  } catch (error) {
    publication?.discardSnapshots();
    if (!publication || !(error instanceof UnprovedOverlayPatch) || sparsePublicationFallback !== undefined) throw error;
    failedPatch = error.message;
  } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  return publishOverlay(checkout, overlay, base, prepared, prior, failedPatch);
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

function overlayJournal(overlay: string): string | undefined {
  const filename = `${overlay}-journal`;
  try {
    ownedEntry(filename);
    return filename;
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function removeOverlay(overlay: string): void {
  fs.unlinkSync(overlay);
  const journal = overlayJournal(overlay);
  if (journal) fs.unlinkSync(journal);
  fsyncPath(path.dirname(overlay));
}

async function syncLocked(checkout: SharedCheckout, overlay: string): Promise<string> {
  if (overlayJournal(overlay) && hasOverlay(overlay)) {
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
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  try {
    try {
      const prepared = prepareOverlay(checkout, generation, base, connection);
      const hasDelta = connection.getDb().prepare('SELECT 1 FROM main.project_metadata WHERE key = ?')
        .get(SHARED_HAS_DELTA_KEY) !== undefined;
      if (prepared.replay || hasDelta) {
        await publishOverlay(checkout, overlay, base, prepared, hasDelta ? { path: overlay, db: connection.getDb() } : undefined);
        return generation;
      }
    } finally { connection.close(); }
  } catch (error) {
    if (error instanceof SharedIndexError && error.state === 'needs-rebase') {
      if (status.refusal !== error.detail) persistRefusal(checkout, overlay, generation, error.detail);
    }
    throw error;
  }
  if (status.refusal !== undefined) {
    writeRefusal(overlay, null);
    clearRefusalMarker(overlay);
  }
  return generation;
}

function persistRefusal(checkout: SharedCheckout, overlay: string, generation: string, reason: string): void {
  let sqliteError: unknown;
  if (!readRefusalMarker(overlay)) {
    try {
      writeRefusal(overlay, reason);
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
      removeOverlay(overlay);
    } catch (unlinkError) {
      const detail = sqliteError ? `${String(sqliteError)}; ` : '';
      throw new SharedIndexError('needs-rebase',
        `${reason}; could not persist refusal: ${detail}${String(markerError)}; could not safely remove overlay: ${String(unlinkError)}`);
    }
    throw new SharedIndexError('needs-rebase', `${reason}; removed the overlay because the refusal could not be stored`);
  }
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
