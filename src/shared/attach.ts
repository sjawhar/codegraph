import { pathToFileURL } from 'node:url';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { BASE_ID_KEY, SharedIndexError } from './generation';
import type { FtsSearchMode } from './search';

const modes = new WeakMap<SqliteDatabase, FtsSearchMode>();

export function ftsSearchMode(db: SqliteDatabase): FtsSearchMode {
  return modes.get(db) ?? 'standalone';
}

export const MASK_SCHEMA = `
  CREATE TABLE mask_path(path TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE mask_node(node_id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE mask_edge(edge_id INTEGER PRIMARY KEY);
  CREATE TABLE mask_ref(ref_id INTEGER PRIMARY KEY);
`;

const masked = {
  files: 'b.path NOT IN (SELECT path FROM main.mask_path)',
  nodes: 'b.id NOT IN (SELECT node_id FROM main.mask_node)',
  edges: `b.id NOT IN (SELECT edge_id FROM main.mask_edge) AND
          b.source NOT IN (SELECT node_id FROM main.mask_node) AND
          b.target NOT IN (SELECT node_id FROM main.mask_node)`,
  unresolved_refs: `b.id NOT IN (SELECT ref_id FROM main.mask_ref) AND
                    b.from_node_id NOT IN (SELECT node_id FROM main.mask_node)`,
  object_members: 'b.owner NOT IN (SELECT node_id FROM main.mask_node)',
  synthesis_inputs: 'b.file_path NOT IN (SELECT path FROM main.mask_path)',
};

export function attachBase(db: SqliteDatabase, basePath: string, hasDifferences = false, expectedIdentity?: string): void {
  const uri = pathToFileURL(basePath);
  uri.search = 'mode=ro&immutable=1';
  db.prepare('ATTACH DATABASE ? AS base').run(uri.href);
  if (expectedIdentity !== undefined &&
      db.prepare('SELECT value FROM base.project_metadata WHERE key=?').get(BASE_ID_KEY)?.value !== expectedIdentity) {
    throw new SharedIndexError('incompatible', `Base identity does not match the overlay: ${basePath}`);
  }
  db.exec('PRAGMA base.mmap_size=268435456');
  const fts = (schema: 'main' | 'base') => db.prepare(
    `SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = 'nodes_fts'`,
  ).get() !== undefined;
  const baseFts = fts('base');
  if (baseFts !== fts('main')) throw new SharedIndexError('incompatible', 'Base and overlay disagree on FTS5 availability');
  if (baseFts) {
    if (!db.loadFtsScorer) throw new Error('Shared CodeGraph requires the bundled FTS5 scorer');
    db.loadFtsScorer();
  }
  // A clean checkout doesn't need a union planner or a mask probe on every row.
  for (const [table, filter] of Object.entries(masked)) {
    db.exec(`CREATE TEMP VIEW ${table} AS ${hasDifferences ?
      `SELECT * FROM main.${table} UNION ALL SELECT b.* FROM base.${table} b WHERE ${filter}` :
      `SELECT * FROM base.${table}`}`);
  }
  db.exec(`CREATE TEMP VIEW name_segment_vocab AS ${hasDifferences ?
    'SELECT * FROM main.name_segment_vocab UNION ' : ''}SELECT * FROM base.name_segment_vocab`);
  modes.set(db, hasDifferences ? 'split' : 'clean-base');
}
