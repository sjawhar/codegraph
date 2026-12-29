export type SearchSchema = 'base' | 'main';

// Equal scores must not inherit an insertion order that differs by database.
export const NODE_SEARCH_ORDER = 'file_path, start_line, start_column, kind, id';

export function matchingNodes(schema: SearchSchema, expression: string): string {
  return `FROM ${schema}.nodes_fts
          CROSS JOIN ${schema}.nodes ON nodes.rowid = nodes_fts.rowid
          WHERE nodes_fts MATCH ${expression}`;
}

export const NATIVE_NODE_BM25 = 'bm25(nodes_fts, 0, 20, 5, 1, 2)';
