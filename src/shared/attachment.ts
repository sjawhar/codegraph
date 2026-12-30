import { pathToFileURL } from 'node:url';
import type { SqliteDatabase } from '../db/sqlite-adapter';

export const SHARED_DIFFERENCES_KEY = 'shared_differences';
export const SHARED_GENERATION_KEY = 'shared_generation';
export const SHARED_OVERLAY_PUBLICATION_REVISION = 'shared_overlay_publication_revision';

export function parseOverlayPublicationRevision(value: unknown): number | null {
  if (value === undefined) return null;
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 1 || String(revision) !== value) {
    throw new Error('Invalid shared overlay publication revision');
  }
  return revision;
}

/** Read on the same SQLite snapshot as the overlay records. Null denotes a legacy overlay. */
export function readOverlayPublicationRevision(db: SqliteDatabase): number | null {
  return parseOverlayPublicationRevision(
    db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(SHARED_OVERLAY_PUBLICATION_REVISION)?.value,
  );
}

export function initializeMasks(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE mask_path (path TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE mask_node (node_id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE mask_edge (base_id INTEGER PRIMARY KEY);
    CREATE TABLE mask_ref (base_id INTEGER PRIMARY KEY);
  `);
}

export function attachImmutableBase(db: SqliteDatabase, basePath: string): void {
  const url = pathToFileURL(basePath);
  url.search = '?mode=ro&immutable=1';
  db.prepare('ATTACH DATABASE ? AS base').run(url.href);
}

export function attachBase(db: SqliteDatabase, basePath: string): number | null {
  attachImmutableBase(db, basePath);
  const value = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(SHARED_DIFFERENCES_KEY)?.value;
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  const differences = Number.isSafeInteger(count) ? count : null;
  if (differences === 0) {
    // Avoid compound views for the zero-delta case. A join on a compound
    // view can otherwise materialize a whole shard instead of seeking it.
    db.exec(`
      CREATE TEMP VIEW files AS SELECT * FROM base.files;
      CREATE TEMP VIEW nodes AS SELECT rowid, * FROM base.nodes;
      CREATE TEMP VIEW edges AS SELECT * FROM base.edges;
      CREATE TEMP VIEW unresolved_refs AS SELECT rowid AS rowid, * FROM base.unresolved_refs;
      CREATE TEMP VIEW object_members AS SELECT * FROM base.object_members;
      CREATE TEMP VIEW synthesis_inputs AS SELECT * FROM base.synthesis_inputs;
      CREATE TEMP VIEW name_segment_vocab AS SELECT * FROM base.name_segment_vocab;
    `);
    return differences;
  }
  db.exec(`
    CREATE TEMP VIEW files AS
      SELECT * FROM main.files UNION ALL
      SELECT f.* FROM base.files f WHERE NOT EXISTS (SELECT 1 FROM main.mask_path m WHERE m.path = f.path);
    CREATE TEMP VIEW nodes AS
      SELECT m.rowid AS rowid, m.* FROM main.nodes m UNION ALL
      SELECT -n.rowid AS rowid, n.* FROM base.nodes n WHERE NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = n.id);
    CREATE TEMP VIEW edges AS
      SELECT * FROM main.edges UNION ALL
      SELECT e.* FROM base.edges e
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_edge m WHERE m.base_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = e.source)
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = e.target);
    CREATE TEMP VIEW unresolved_refs AS
      SELECT * FROM main.unresolved_refs UNION ALL
      SELECT r.* FROM base.unresolved_refs r
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_ref m WHERE m.base_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = r.from_node_id);
    CREATE TEMP VIEW object_members AS
      SELECT * FROM main.object_members UNION ALL
      SELECT o.* FROM base.object_members o WHERE NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = o.owner);
    CREATE TEMP VIEW synthesis_inputs AS
      SELECT * FROM main.synthesis_inputs UNION ALL
      SELECT s.* FROM base.synthesis_inputs s WHERE NOT EXISTS (SELECT 1 FROM main.mask_path m WHERE m.path = s.file_path);
    CREATE TEMP VIEW name_segment_vocab AS
      SELECT * FROM main.name_segment_vocab UNION
      SELECT * FROM base.name_segment_vocab;
  `);
  return differences;
}
