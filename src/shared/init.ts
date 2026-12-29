import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { ReferenceResolver } from '../resolution';
import { getCodeGraphDir, makeGitignoreLocalOnly } from '../directory';
import { attachImmutableBase, initializeMasks } from './attachment';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { firstDifferentInput, snapshot } from './snapshot';
import { generationDirectory, openSharedIndex, META, newest, overlayPath, readFailure, readManifest,
  readRefusalMarker, refusalMarkerPath, SharedIndexError } from './store';

export function initShared(checkout: SharedCheckout): string {
  const repo = checkout.repository.repo;
  const overlay = overlayPath(checkout);
  try {
    ownedEntry(overlay);
    return syncShared(checkout);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const generation = newest(checkout.repoDir);
  if (!generation) throw new SharedIndexError('base-missing', `Run "codegraph base build --repo ${repo}" on the host`);
  const baseDir = generationDirectory(checkout.repoDir, generation);
  const lease = path.join(baseDir, 'lease');
  // Refuse a differing checkout before creating its local index directory.
  // Release the lease before waiting for the checkout lock; writers acquire
  // the checkout lock before the lease when they hold both.
  const release = holdLock(lease, 'shared');
  try { verifyInputs(checkout, generation); } finally { release(); }
  const local = getCodeGraphDir(checkout.root);
  ownedDirectory(local);
  const unlock = holdCheckoutLock(overlay);
  try {
    if (fs.existsSync(overlay)) return syncLocked(checkout, overlay);
    clearRefusalMarker(overlay);
    makeGitignoreLocalOnly(checkout.root);
    const finish = holdLock(lease, 'shared');
    try {
      const staged = fs.mkdtempSync(path.join(local, '.overlay-'));
      const stagedDb = path.join(staged, 'overlay.db');
      try {
        const conn = DatabaseConnection.initialize(stagedDb);
        try {
          const db = conn.getDb();
          initializeMasks(db);
          const base = path.join(baseDir, 'codegraph.db');
          ownedEntry(base);
          attachImmutableBase(db, base);
          db.transaction(() => {
            db.exec(`INSERT INTO main.project_metadata SELECT * FROM base.project_metadata`);
            db.prepare('INSERT INTO main.project_metadata VALUES (?,?,?)').run(META.differences, '0', Date.now());
          })();
          db.exec('DETACH DATABASE base');
          db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
          db.exec('PRAGMA journal_mode = DELETE');
        } finally { conn.close(); }
        fsyncPath(stagedDb);
        fs.renameSync(stagedDb, overlay);
        fsyncPath(local);
      } finally { fs.rmSync(staged, { recursive: true, force: true }); }
    } finally { finish(); }
  } finally { unlock(); }
  return generation;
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
  try { return syncLocked(checkout, overlay); } finally { unlock(); }
}

function holdCheckoutLock(overlay: string): () => void {
  return holdLock(path.join(path.dirname(overlay), 'shared-init.lock'), 'exclusive');
}

function syncLocked(checkout: SharedCheckout, overlay: string): string {
  const { status, connection } = openSharedIndex(checkout, 'verify');
  if (!connection) throw readFailure(status);
  const { generation } = status;
  if (generation === null) {
    connection.close();
    throw readFailure(status);
  }
  try {
    try {
      verifyInputs(checkout, generation, connection);
    } finally {
      connection.close();
    }
  } catch (error) {
    if (error instanceof SharedIndexError && error.state === 'needs-rebase' && status.refusal !== error.detail) {
      persistRefusal(checkout, overlay, generation, error.detail);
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
      fs.unlinkSync(overlay);
      clearRefusalMarker(overlay);
    } finally { unlock(); }
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
