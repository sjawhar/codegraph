import type { SqliteStatement } from '../db/sqlite-adapter';

export type SearchShard = 'main' | 'base';
export type FtsSearchMode = 'standalone' | 'clean-base' | 'split';
type SearchDatabase = { prepare(sql: string): Pick<SqliteStatement, 'all' | 'get' | 'iterate'> };
type SqlParameter = string | number;

const WEIGHTS = [0, 20, 5, 1, 2];
const MASKED_ROWIDS = `SELECT nodes.rowid FROM main.mask_node
  CROSS JOIN base.nodes ON nodes.id = mask_node.node_id`;

export function baseNodeVisibleSql(id: string): string {
  return ` AND NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id = ${id})`;
}

export function nodeFtsFromSql(shard: SearchShard, match: string, maskBase = true): string {
  // The FTS cursor must drive the join; a content-table scan would probe MATCH per node.
  return `FROM ${shard}.nodes_fts
    CROSS JOIN ${shard}.nodes ON nodes.rowid = nodes_fts.rowid
    WHERE nodes_fts MATCH ${match}${shard === 'base' && maskBase ? baseNodeVisibleSql('nodes.id') : ''}`;
}

export function nodeFtsExistsSql(mode: FtsSearchMode, match: string): string {
  if (mode === 'clean-base') return `EXISTS (SELECT 1 FROM base.nodes_fts WHERE nodes_fts MATCH ${match})`;
  return `EXISTS (SELECT 1 FROM main.nodes_fts WHERE nodes_fts MATCH ${match})${mode === 'split' ? `
    OR EXISTS (SELECT 1 FROM base.nodes_fts WHERE nodes_fts MATCH ${match}
      AND nodes_fts.rowid NOT IN (${MASKED_ROWIDS}))` : ''}`;
}

interface FtsTotals {
  documentCount: number;
  tokenCount: number;
}

// The documented FTS5 averages record (_data id=1) holds the document count
// and token totals; _docsize holds each masked document's per-column sizes.
// Reading the former avoids counting or sizing every document in the base.
// https://sqlite.org/fts5.html#averages_record_format
function addFtsSizes(totals: FtsTotals, bytes: Uint8Array, averages: boolean): void {
  if (averages && bytes.length === 0) return;
  let width = 0;
  let value = 0;
  let fields = 0;
  for (const byte of bytes) {
    if (width === 8) {
      value = value * 256 + byte;
    } else {
      value = value * 128 + (byte & 0x7f);
      if (byte & 0x80) {
        width++;
        continue;
      }
    }
    if (averages && fields === 0) totals.documentCount += value;
    else totals.tokenCount += averages ? value : -value;
    fields++;
    width = value = 0;
  }
  if (width !== 0 || fields !== WEIGHTS.length + Number(averages)) {
    throw new Error('Invalid nodes_fts statistics record');
  }
  if (!averages) totals.documentCount--;
}

/** Phrase expressions are in MATCH order, with the same quoting and prefix markers. */
export function readSharedFtsStatistics(db: SearchDatabase, phrases: readonly string[], cleanBase = false): FtsTotals & {
  phraseDocumentCounts: number[];
} {
  const totals: FtsTotals = { documentCount: 0, tokenCount: 0 };
  const averages = db.prepare(`
    SELECT block FROM base.nodes_fts_data WHERE id = 1
    ${cleanBase ? '' : 'UNION ALL SELECT block FROM main.nodes_fts_data WHERE id = 1'}
  `).all() as { block: Uint8Array }[];
  if (averages.length !== (cleanBase ? 1 : 2)) throw new Error('Missing nodes_fts averages record');
  for (const { block } of averages) addFtsSizes(totals, block, true);
  if (!cleanBase) {
    const masked = db.prepare(`
      SELECT sizes.sz FROM main.mask_node
      CROSS JOIN base.nodes ON nodes.id = mask_node.node_id
      LEFT JOIN base.nodes_fts_docsize sizes ON sizes.id = nodes.rowid
    `);
    for (const { sz } of masked.iterate() as IterableIterator<{ sz: Uint8Array | null }>) {
      if (sz === null) throw new Error('Missing nodes_fts size for masked node');
      addFtsSizes(totals, sz, false);
    }
  }

  // A shard can have no full-query matches and still contribute to a phrase's IDF.
  const countPhrase = db.prepare(cleanBase ?
    'SELECT count(*) AS count FROM base.nodes_fts WHERE nodes_fts MATCH ?' : `
      SELECT (SELECT count(*) FROM main.nodes_fts WHERE nodes_fts MATCH ?)
        + (SELECT count(*) FROM base.nodes_fts WHERE nodes_fts MATCH ?
           AND nodes_fts.rowid NOT IN (${MASKED_ROWIDS})) AS count
    `);
  return {
    ...totals,
    phraseDocumentCounts: phrases.map(phrase => {
      const { count } = countPhrase.get(...(cleanBase ? [phrase] : [phrase, phrase])) as { count: number };
      return count;
    }),
  };
}

export function standaloneFtsSql(where = ''): string {
  return `SELECT nodes.*, bm25(nodes_fts, ${WEIGHTS.join(', ')}) AS score
    ${nodeFtsFromSql('main', '?')}${where} ORDER BY score, id`;
}

interface PageOptions<T> {
  limit: number;
  offset: number;
  cleanBase?: boolean;
  where?: string;
  bindings?: readonly SqlParameter[];
  accept?: (row: T) => boolean;
}

/** An omitted query means the production OR of the supplied prefix phrases. */
export function readSharedFtsPage<T extends { id: string; score: number }>(
  db: SearchDatabase,
  query: string | undefined,
  phrases: readonly string[],
  { limit, offset, cleanBase = false, where = '', bindings = [], accept }: PageOptions<T>,
): T[] {
  if (limit === 0 || phrases.length === 0) return [];
  const { documentCount, tokenCount, phraseDocumentCounts } = readSharedFtsStatistics(db, phrases, cleanBase);
  if (documentCount === 0) return [];
  let counts = phraseDocumentCounts;
  if (query === undefined) {
    // FTS5 prunes tokenless OR operands while parsing. Any operand with no
    // visible hits can be removed without changing hits or contributing to the score.
    query = phrases.filter((_, i) => counts[i] !== 0).join(' OR ');
    if (!query) return [];
    counts = counts.filter(count => count !== 0);
  }
  const packedCounts = Buffer.allocUnsafe(counts.length * 8);
  for (let i = 0; i < counts.length; i++) packedCounts.writeBigUInt64LE(BigInt(counts[i]!), i * 8);
  const shardSql = (shard: SearchShard) => `
    SELECT nodes.*, codegraph_bm25(nodes_fts, ?, ?, ?, ${WEIGHTS.join(', ')}) AS score
    ${nodeFtsFromSql(shard, '?', !cleanBase)}${where}`;
  const args = [documentCount, tokenCount, packedCounts, query, ...bindings];
  // The ordered UNION ALL lets SQLite merge the two ordered streams and bound
  // each input by limit+offset. If JavaScript decides a filter, it owns the cut.
  const sql = cleanBase ? shardSql('base') : `${shardSql('main')} UNION ALL ${shardSql('base')}`;
  const bindingsForShards = cleanBase ? args : [...args, ...args];
  const stmt = db.prepare(`${sql} ORDER BY score, id${accept ? '' : ' LIMIT ? OFFSET ?'}`);
  if (!accept) return stmt.all(...bindingsForShards, limit, offset) as T[];
  const page: T[] = [];
  for (const row of stmt.iterate(...bindingsForShards) as IterableIterator<T>) {
    if (!accept(row)) continue;
    if (offset > 0) {
      offset--;
      continue;
    }
    page.push(row);
    if (page.length === limit) break;
  }
  return page;
}
