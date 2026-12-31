import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { BaseManifest } from './store';

export class BaseInvariantError extends Error {
  constructor(readonly invariant: string, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export const BASE_FILE_ROWS = 'SELECT path, size, content_hash AS contentHash, language FROM main.files ORDER BY path';

export function verifyBaseInvariants(db: SqliteDatabase, { files, emptyScope }: BaseManifest): void {
  let quickCheck;
  try { quickCheck = db.pragma('main.quick_check', { simple: true }); }
  catch (cause) { throw new BaseInvariantError('quick_check', 'SQLite could not check the new base', { cause }); }
  if (quickCheck !== 'ok') throw new BaseInvariantError('quick_check', String(quickCheck));

  try {
    if (db.prepare(`SELECT 1 FROM main.edges e
      WHERE NOT EXISTS (SELECT 1 FROM main.nodes n WHERE n.id = e.source)
         OR NOT EXISTS (SELECT 1 FROM main.nodes n WHERE n.id = e.target)
      LIMIT 1`).get()) {
      throw new BaseInvariantError('edge_endpoints', 'A base edge names a missing node');
    }
  } catch (cause) {
    if (cause instanceof BaseInvariantError) throw cause;
    throw new BaseInvariantError('edge_endpoints', 'SQLite could not check base edge endpoints', { cause });
  }

  try {
    // FTS5 reads without MATCH use its external content table. The rank argument
    // asks SQLite to compare the actual postings with the content they index.
    db.exec("INSERT INTO main.nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
  } catch (cause) {
    throw new BaseInvariantError('nodes_fts', 'Base full-text postings differ from its nodes', { cause });
  }

  let index = 0;
  try {
    for (const row of db.prepare(BASE_FILE_ROWS).iterate()) {
      const file = files[index++];
      if (!file || row.path !== file.path || row.size !== file.size ||
          row.contentHash !== file.contentHash || row.language !== file.language) {
        throw new BaseInvariantError('manifest_files', 'Base files differ from the manifest');
      }
    }
  } catch (cause) {
    if (cause instanceof BaseInvariantError) throw cause;
    throw new BaseInvariantError('manifest_files', 'SQLite could not check base files against the manifest', { cause });
  }
  if (index !== files.length || (index === 0 && emptyScope !== true)) {
    throw new BaseInvariantError('manifest_files', 'Base files differ from the manifest');
  }
}
