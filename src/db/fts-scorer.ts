import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

let retirementVfsLoaded = false;

export function loadRetirementVfs(DatabaseSync: new (path: string, options: { allowExtension: boolean }) => any): void {
  if (retirementVfsLoaded || !hasLegacyFileExtension()) return;
  const bootstrap = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    bootstrap.loadExtension(linuxExtensionPath, 'sqlite3_codegraph_retirement_init');
    retirementVfsLoaded = true;
  } finally {
    bootstrap.close();
  }
}

export function legacyDatabaseUri(filename: string, identity: string | undefined, readOnly = false): string {
  const uri = pathToFileURL(filename);
  uri.searchParams.set('vfs', 'codegraph-legacy');
  uri.searchParams.set('mode', readOnly ? 'ro' : identity ? 'rw' : 'rwc');
  if (identity !== undefined) uri.searchParams.set('codegraph_inode', identity);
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
