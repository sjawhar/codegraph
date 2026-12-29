import { existsSync } from 'node:fs';
import { join } from 'node:path';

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

export function loadLegacyFileExtension(db: ExtensionConnection): void {
  try {
    db.enableLoadExtension(true);
    db.loadExtension(linuxExtensionPath, 'sqlite3_codegraph_provenance_init');
  } finally {
    db.enableLoadExtension(false);
  }
}
