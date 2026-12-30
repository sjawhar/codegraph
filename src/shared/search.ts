import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';

export const SHARED_SEARCH_SCHEMAS = ['base', 'main'] as const;
export type SearchSchema = typeof SHARED_SEARCH_SCHEMAS[number];
// Equal scores must not inherit an insertion order that differs by database.
export const NODE_SEARCH_ORDER = 'file_path, start_line, start_column, kind, id';

export function visibleOwner(schema: SearchSchema, owner: string): string {
  return schema === 'base' ? ` AND NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id = ${owner})` : '';
}

export function matchingNodes(schema: SearchSchema, expression: string): string {
  const mask = schema === 'base'
    ? ' AND NOT EXISTS (SELECT 1 FROM temp.shared_node_masks WHERE node_id = nodes.id)' : '';
  return `FROM ${schema}.nodes_fts
          CROSS JOIN ${schema}.nodes ON nodes.rowid = nodes_fts.rowid
          WHERE nodes_fts MATCH ${expression}${mask}`;
}

const WEIGHTS = '0, 20, 5, 1, 2';
export const NATIVE_NODE_BM25 = `bm25(nodes_fts, ${WEIGHTS})`;

/**
 * The index's averages record (nodes_fts_data id=1) stores document count
 * followed by per-column token totals. The docsize record stores just the
 * latter, for one row. Read FTS5's own counters rather than approximating
 * the tokenizer or scanning the base to sum per-row lengths.
 * https://sqlite.org/fts5.html#the_fts_index_data_database_table
 */
function tokenCounts(blob: Uint8Array, withDocuments: boolean): { documents: number; tokens: number } {
  let documents = 0;
  let tokens = 0;
  let index = 0;
  for (let field = 0; index < blob.length; field++) {
    let value = 0;
    let bytes = 0;
    for (;;) {
      const byte = blob[index++];
      if (byte === undefined) throw new Error('Truncated FTS5 token counts');
      if (bytes === 8) {
        value = value * 256 + byte;
        break;
      }
      value = value * 128 + (byte & 127);
      if (byte < 128) break;
      bytes++;
    }
    if (field === 0 && withDocuments) documents = value;
    else tokens += value;
  }
  if (!Number.isSafeInteger(documents) || !Number.isSafeInteger(tokens)) {
    throw new Error('FTS5 corpus is too large to score exactly');
  }
  return { documents, tokens };
}

/** Statistics for the visible corpus, in the same phrase order as the MATCH. */
export class SharedNodeSearch {
  private totals?: SqliteStatement;
  private maskedSizes?: SqliteStatement;
  private unmaskedBaseHits?: SqliteStatement;
  private maskedBaseHits?: SqliteStatement;
  private overlayHits?: SqliteStatement;

  constructor(private readonly db: SqliteDatabase) {}

  rank(phrases: readonly string[]): { score: string; args: number[]; schemas: SearchSchema[] } {
    this.totals ??= this.db.prepare(`
      SELECT (SELECT block FROM base.nodes_fts_data WHERE id = 1) AS base,
             (SELECT block FROM main.nodes_fts_data WHERE id = 1) AS overlay
    `);
    this.maskedSizes ??= this.db.prepare(`
      SELECT d.sz FROM temp.shared_node_masks m
      CROSS JOIN base.nodes n ON n.id = m.node_id
      LEFT JOIN base.nodes_fts_docsize d ON d.id = n.rowid
    `);
    const totals = this.totals.get() as { base: Uint8Array; overlay: Uint8Array };
    const base = tokenCounts(totals.base, true);
    const overlay = tokenCounts(totals.overlay, true);
    let masked = false;
    for (const { sz } of this.maskedSizes.iterate() as IterableIterator<{ sz: Uint8Array | null }>) {
      if (sz === null) throw new Error('Missing FTS5 length for a masked base node');
      masked = true;
      base.documents--;
      base.tokens -= tokenCounts(sz, false).tokens;
    }
    const schemas: SearchSchema[] = [];
    if (base.documents > 0) schemas.push('base');
    if (overlay.documents > 0) schemas.push('main');
    const baseHits = base.documents <= 0 ? undefined : masked
      ? (this.maskedBaseHits ??= this.db.prepare(`SELECT count(*) AS n ${matchingNodes('base', '?')}`))
      : (this.unmaskedBaseHits ??= this.db.prepare('SELECT count(*) AS n FROM base.nodes_fts WHERE nodes_fts MATCH ?'));
    const overlayHits = overlay.documents <= 0 ? undefined
      : (this.overlayHits ??= this.db.prepare('SELECT count(*) AS n FROM main.nodes_fts WHERE nodes_fts MATCH ?'));

    // Full-expression hits cannot count any phrase in a shard where that
    // phrase is present but another required phrase is absent.
    const args = [base.documents + overlay.documents, base.tokens + overlay.tokens];
    const counted = new Map<string, number>();
    for (const phrase of phrases) {
      const cached = counted.get(phrase);
      const hits = cached ?? (Number(baseHits?.get(phrase).n ?? 0) + Number(overlayHits?.get(phrase).n ?? 0));
      if (cached === undefined) counted.set(phrase, hits);
      args.push(hits);
    }
    return { score: `codegraph_bm25(nodes_fts, ${args.map(() => '?').join(', ')}, ${WEIGHTS})`, args, schemas };
  }
}
