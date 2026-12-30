import { DOMINANT_FILE_SQL, SHARED_FILE_EDGE_TOTALS } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { SHARED_NODE_FTS_TOKENS, tokenCounts } from './search';

/** Recompute from the final graph inside the base publication transaction. */
export function sealBaseReadStatistics(db: SqliteDatabase): void {
  db.exec(`DROP TABLE IF EXISTS main.${SHARED_FILE_EDGE_TOTALS};
    CREATE TABLE main.${SHARED_FILE_EDGE_TOTALS} (file_path TEXT PRIMARY KEY, edge_count INTEGER NOT NULL)
      WITHOUT ROWID;
    INSERT INTO main.${SHARED_FILE_EDGE_TOTALS} ${DOMINANT_FILE_SQL};
    DROP TABLE IF EXISTS main.${SHARED_NODE_FTS_TOKENS}`);
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'nodes_fts_docsize'").get()) return;

  db.exec(`CREATE TABLE main.${SHARED_NODE_FTS_TOKENS} (node_id TEXT PRIMARY KEY, tokens INTEGER NOT NULL)
    WITHOUT ROWID`);
  const insert = db.prepare(`INSERT INTO main.${SHARED_NODE_FTS_TOKENS} VALUES (?, ?)`);
  const sizes = db.prepare(`SELECT n.id, d.sz FROM main.nodes n
    LEFT JOIN main.nodes_fts_docsize d ON d.id = n.rowid ORDER BY n.id`);
  for (const { id, sz } of sizes.iterate() as IterableIterator<{ id: string; sz: Uint8Array | null }>) {
    if (sz === null) throw new Error('Missing FTS5 length for a base node');
    insert.run(id, tokenCounts(sz, false).tokens);
  }
}
