import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadNodeSqlite } from './node-sqlite';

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

const linuxExtensionPath = join(__dirname, 'codegraph-fts-scorer.so');

export function hasLegacyFileExtension(): boolean {
  return process.platform === 'linux' && existsSync(linuxExtensionPath);
}

let anchoredOverlayVfsLoaded = false;

export function loadAnchoredOverlayVfs(): void {
  if (anchoredOverlayVfsLoaded) return;
  const { DatabaseSync } = loadNodeSqlite();
  const bootstrap = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    bootstrap.loadExtension(linuxExtensionPath, 'sqlite3_codegraph_anchored_overlay_init');
    anchoredOverlayVfsLoaded = true;
  } finally {
    bootstrap.close();
  }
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
