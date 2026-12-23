import { join } from 'node:path';

interface ExtensionConnection {
  enableLoadExtension(allow: boolean): void;
  loadExtension(path: string): void;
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
