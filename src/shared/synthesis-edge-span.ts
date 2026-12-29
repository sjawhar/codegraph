import type { SqliteDatabase } from '../db/sqlite-adapter';

const SPAN = 'synthesis_edge_span';
export { SPAN as SYNTHESIS_EDGE_SPAN };

export interface SynthesisEdgeSpan {
  after: number;
  through: number;
}

/** Only canonical synthesis writes edges between these two high-water marks. */
export function captureSynthesisEdgeSpan(db: SqliteDatabase): () => void {
  const max = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.edges');
  const after = max.get().id as number;
  return () => {
    const through = max.get().id as number;
    db.transaction(() => {
      db.exec(`CREATE TABLE main.${SPAN} (
        version INTEGER PRIMARY KEY, after_id INTEGER NOT NULL, through_id INTEGER NOT NULL,
        closed INTEGER NOT NULL, CHECK (after_id >= 0 AND through_id >= after_id)
      ) STRICT;
      ${(['INSERT', 'UPDATE', 'DELETE'] as const).map(operation => {
        const affected = (operation === 'INSERT' ? ['NEW'] : operation === 'DELETE' ? ['OLD'] : ['OLD', 'NEW'])
          .map(row => `(${row}.id > after_id AND ${row}.id <= through_id)`).join(' OR ');
        return `CREATE TRIGGER main.${SPAN}_edges_${operation.toLowerCase()} AFTER ${operation} ON edges
          BEGIN DELETE FROM ${SPAN} WHERE ${affected}; END;`;
      }).join('\n')}`);
      db.prepare(`INSERT INTO main.${SPAN} VALUES (1, ?, ?, 0)`).run(after, through);
    })();
  };
}

export function readSynthesisEdgeSpan(db: SqliteDatabase, schema: 'main' | 'base', closed: 0 | 1): SynthesisEdgeSpan | undefined {
  try {
    if (!db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(SPAN)) return;
    const rows = db.prepare(`SELECT * FROM ${schema}.${SPAN} LIMIT 2`).all();
    const row = rows[0];
    if (rows.length !== 1 || row.version !== 1 || row.closed !== closed ||
        !Number.isSafeInteger(row.after_id) || row.after_id < 0 ||
        !Number.isSafeInteger(row.through_id) || row.through_id < row.after_id) return;
    return { after: row.after_id, through: row.through_id };
  } catch {
    // Older bases and unreadable optional receipts use ordinary replay.
    return undefined;
  }
}
