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

export function loadLegacyFileExtension(db: ExtensionConnection): void {
  try {
    db.enableLoadExtension(true);
    db.loadExtension(linuxExtensionPath, 'sqlite3_codegraph_provenance_init');
  } finally {
    db.enableLoadExtension(false);
  }
}

export const DIRECTORY_TOKEN_NAME = '.codegraph-directory-id';

function isDirectoryToken(value: unknown): value is string {
  return typeof value === 'string' && value.length === 32 && !/[^0-9a-f]/.test(value);
}

function queryDirectoryToken(sql: string, fd: number, ...params: string[]): string | null {
  if (!Number.isInteger(fd) || fd < 0 || fd > 0x7fffffff) {
    throw new Error('Expected a held directory descriptor');
  }
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    loadLegacyFileExtension(db);
    const token: unknown = db.prepare(sql).get(BigInt(fd), ...params)?.token;
    if (token === null || isDirectoryToken(token)) return token;
    throw new Error('Invalid result from the native directory token operation');
  } finally {
    db.close();
  }
}

/** A missing token or a verified staging link from an interrupted publish is absent to readers. */
export function readDirectoryToken(fd: number): string | undefined {
  return queryDirectoryToken('SELECT codegraph_read_directory_token(?) AS token', fd) ?? undefined;
}

/** The caller must hold an exclusive flock on the directory descriptor. */
export function publishDirectoryToken(fd: number, token: string): string {
  if (!isDirectoryToken(token)) throw new Error('Invalid directory token candidate');
  const published = queryDirectoryToken('SELECT codegraph_publish_directory_token(?, ?) AS token', fd, token);
  if (published === null) throw new Error('Published directory token is missing');
  return published;
}
