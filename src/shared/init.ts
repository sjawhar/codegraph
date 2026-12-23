import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseConnection } from '../db';
import { getCodeGraphDir, makeGitignoreLocalOnly } from '../directory';
import { initializeMasks } from './attachment';
import type { SharedCheckout } from './config';
import { fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { snapshot } from './snapshot';
import { generationDirectory, META, newest, openSharedIndex, overlayPath, readFailure, readManifest, SharedIndexError } from './store';

export function initShared(checkout: SharedCheckout): string {
  const repo = checkout.repository.repo;
  const overlay = overlayPath(checkout);
  try {
    ownedEntry(overlay);
    const existing = openSharedIndex(checkout);
    if (!existing.connection) throw readFailure(existing.status);
    existing.connection.close();
    return syncShared(checkout);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const generation = newest(checkout.repoDir);
  if (!generation) throw new SharedIndexError('base-missing', `Run "codegraph base build --repo ${repo}" on the host`);
  const baseDir = generationDirectory(checkout.repoDir, generation);
  const release = holdLock(path.join(baseDir, 'lease'), false);
  try {
    verifyInputs(checkout, generation);
    const local = getCodeGraphDir(checkout.root);
    ownedDirectory(local);
    makeGitignoreLocalOnly(checkout.root);
    const unlock = holdLock(path.join(local, 'shared-init.lock'), true);
    try {
      if (fs.existsSync(overlay)) throw new Error(`Another command initialized ${overlay}; retry`);
      const staged = fs.mkdtempSync(path.join(local, '.overlay-'));
      const stagedDb = path.join(staged, 'overlay.db');
      try {
        const conn = DatabaseConnection.initialize(stagedDb);
        try {
          const db = conn.getDb();
          initializeMasks(db);
          const base = path.join(baseDir, 'codegraph.db');
          ownedEntry(base);
          const url = pathToFileURL(base);
          url.search = '?mode=ro&immutable=1';
          db.prepare('ATTACH DATABASE ? AS base').run(url.href);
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
    } finally { unlock(); }
  } finally { release(); }
  return generation;
}

function verifyInputs(checkout: SharedCheckout, generation: string): void {
  const manifest = readManifest(checkout.repoDir, generation);
  if (manifest.repo !== checkout.repository.repo) throw new SharedIndexError('incompatible', 'Base belongs to another repository');
  if (snapshot(checkout.root).fingerprint !== manifest.extractionInputs) {
    throw new SharedIndexError('needs-rebase', 'Checkout inputs differ from its base; this shared index supports only unchanged checkouts');
  }
}

export function syncShared(checkout: SharedCheckout): string {
  const { status, connection } = openSharedIndex(checkout);
  if (!connection || status.generation === null) throw readFailure(status);
  try {
    verifyInputs(checkout, status.generation);
    return status.generation;
  } finally { connection.close(); }
}

export function uninitShared(checkout: SharedCheckout): void {
  const overlay = overlayPath(checkout);
  try {
    ownedEntry(path.dirname(overlay), true);
    ownedEntry(overlay);
    fs.unlinkSync(overlay);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
