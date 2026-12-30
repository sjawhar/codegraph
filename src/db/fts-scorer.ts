import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadNodeSqlite, type NodeSqliteModule } from './node-sqlite';

interface ExtensionConnection {
  enableLoadExtension(allow: boolean): void;
  loadExtension(path: string, entryPoint?: string): void;
}

/** The connection must be created with allowExtension, and not yet exposed to queries. */
export function loadFtsScorer(db: ExtensionConnection): void {
  const suffix = process.platform === 'darwin' ? 'dylib' : 'so';
  try {
    db.enableLoadExtension(true);
    db.loadExtension(join(__dirname, `codegraph-fts-scorer.${suffix}`));
  } finally {
    db.enableLoadExtension(false);
  }
}

const bundledExtension = join(__dirname, 'codegraph-fts-scorer.so');
// Source-based tests use the extension built alongside the CLI.
const linuxExtensionPath = existsSync(bundledExtension) ? bundledExtension :
  join(__dirname, '../../dist/db/codegraph-fts-scorer.so');

let guardedVfsLoaded = false;

export function loadGuardedVfs(DatabaseSync: NodeSqliteModule['DatabaseSync']): void {
  if (guardedVfsLoaded || !hasLegacyFileExtension()) return;
  const bootstrap = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    bootstrap.loadExtension(linuxExtensionPath, 'sqlite3_codegraph_guarded_vfs_init');
    guardedVfsLoaded = true;
  } finally {
    bootstrap.close();
  }
}

export function legacyDatabaseUri(filename: string, identity: string | undefined, readOnly = false, immutable = false): string {
  const uri = pathToFileURL(filename);
  uri.searchParams.set('vfs', 'codegraph-guarded');
  uri.searchParams.set('codegraph_retirement', '1');
  uri.searchParams.set('mode', readOnly ? 'ro' : identity ? 'rw' : 'rwc');
  if (identity !== undefined) uri.searchParams.set('codegraph_inode', identity);
  if (immutable) uri.searchParams.set('immutable', '1');
  return uri.href;
}

export function hasLegacyFileExtension(): boolean {
  return process.platform === 'linux' && existsSync(linuxExtensionPath);
}

export function loadLegacyFileExtension(db: ExtensionConnection, requireSealedOverlay = false): void {
  try {
    db.enableLoadExtension(true);
    db.loadExtension(linuxExtensionPath, requireSealedOverlay
      ? 'sqlite3_codegraph_sealed_overlay_init' : 'sqlite3_codegraph_provenance_init');
  } finally {
    db.enableLoadExtension(false);
  }
}

export class DirectoryHandleUnavailableError extends Error {}

export function directoryHandle(fd: number): string {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    loadLegacyFileExtension(db);
    const { handle } = db.prepare('SELECT codegraph_directory_handle(?) AS handle').get(fd);
    if (typeof handle === 'string') throw new DirectoryHandleUnavailableError(handle);
    return Buffer.from(handle).toString('hex');
  } finally {
    db.close();
  }
}
