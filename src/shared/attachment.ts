import { pathToFileURL } from 'node:url';
import type { SqliteDatabase } from '../db/sqlite-adapter';

export const SHARED_DIFFERENCES_KEY = 'shared_differences';
export const SHARED_HAS_DELTA_KEY = 'shared_has_delta';
export const OVERLAY_EDGE_ORDINAL = 'overlay_edge_ordinal';
export const OVERLAY_BASE_EDGE_ORDER = 'overlay_base_edge_order';
export const OVERLAY_SPACED_EDGE_ORDINAL = 'overlay_spaced_edge_ordinal';
const EDGE_ORDINAL_SPACING = 65_536;

export function overlayBaseEdgeOrder(db: SqliteDatabase, schema: 'main' | 'prior_overlay') {
  const present = db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`)
    .get(OVERLAY_BASE_EDGE_ORDER);
  const ranges = `${schema}.${OVERLAY_BASE_EDGE_ORDER}`;
  return {
    visibleId(id: string): string {
      // Seek the nearest range start once, then check its end for gaps.
      return present ? `-(${id}) - coalesce((
        SELECT CASE WHEN (${id}) <= last_id THEN offset END FROM ${ranges}
        WHERE first_id <= (${id}) ORDER BY first_id DESC LIMIT 1), 0)` : `-(${id})`;
    },
    maxOrdinal: present ? `coalesce((SELECT last_id + offset FROM ${ranges} ORDER BY last_id + offset DESC LIMIT 1), 0)` : '0',
  };
}

/** Give extraction splices space between inherited ordinals without rewriting them. */
export function overlaySpacedEdgeOrder(db: SqliteDatabase, schema: 'main' | 'prior_overlay', reserve = false) {
  const table = `${schema}.${OVERLAY_SPACED_EDGE_ORDINAL}`;
  const present = db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`)
    .get(OVERLAY_SPACED_EDGE_ORDINAL) !== undefined;
  const spacing = present || reserve ? EDGE_ORDINAL_SPACING : 1;
  const visibleId = (id: string) => spacing === 1 ? id : `((${id}) * ${spacing})`;
  return {
    spacing,
    maxLocalOrdinal: present ? `(SELECT coalesce(-min(visible_id), 0) FROM ${table})` : '0',
    visibleId,
    localJoin(id: string): string {
      return present ? `LEFT JOIN ${table} q ON q.edge_id = ${id}` : '';
    },
    localId(id: string): string {
      const previous = visibleId(`coalesce(o.visible_id, ${id})`);
      return present ? `coalesce(q.visible_id, ${previous})` : previous;
    },
  };
}

export function initializeMasks(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE mask_path (path TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE mask_node (node_id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE mask_edge (base_id INTEGER PRIMARY KEY);
    CREATE TABLE mask_ref (base_id INTEGER PRIMARY KEY);
    CREATE TABLE mask_synthesis (file_path TEXT PRIMARY KEY) WITHOUT ROWID;
  `);
}

export function attachImmutableBase(db: SqliteDatabase, basePath: string): void {
  const url = pathToFileURL(basePath);
  url.search = '?mode=ro&immutable=1';
  db.prepare('ATTACH DATABASE ? AS base').run(url.href);
}

export function verifyOverlayReferences(db: SqliteDatabase): void {
  // SQLite's physical foreign keys cannot see a node in a different database.
  const visible = (expr: string) => `(EXISTS (SELECT 1 FROM main.nodes WHERE id = ${expr}) OR
    (EXISTS (SELECT 1 FROM base.nodes WHERE id = ${expr})
     AND NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id = ${expr})))`;
  const broken = db.prepare(`
    SELECT 1 FROM main.edges e WHERE NOT ${visible('e.source')} OR NOT ${visible('e.target')}
    UNION ALL SELECT 1 FROM main.unresolved_refs r WHERE NOT ${visible('r.from_node_id')}
    UNION ALL SELECT 1 FROM main.object_members o WHERE NOT ${visible('o.owner')}
    UNION ALL SELECT 1 FROM main.synthesis_inputs s
      WHERE NOT EXISTS (SELECT 1 FROM main.files WHERE path = s.file_path)
        AND (NOT EXISTS (SELECT 1 FROM base.files WHERE path = s.file_path)
          OR EXISTS (SELECT 1 FROM main.mask_path WHERE path = s.file_path))
    LIMIT 1
  `).get();
  if (broken) throw new Error('An overlay row refers to a hidden or missing input');

  // Start at an overlay key so validation costs only indexed base probes.
  const duplicate = db.prepare(`
    SELECT 1 FROM main.files f WHERE EXISTS (SELECT 1 FROM base.files b WHERE b.path = f.path)
      AND NOT EXISTS (SELECT 1 FROM main.mask_path WHERE path = f.path)
    UNION ALL SELECT 1 FROM main.nodes n WHERE EXISTS (SELECT 1 FROM base.nodes b WHERE b.id = n.id)
      AND NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id = n.id)
    UNION ALL SELECT 1 FROM main.edges e WHERE EXISTS (
      SELECT 1 FROM base.edges b WHERE b.source = e.source AND b.target = e.target AND b.kind = e.kind
        AND ifnull(b.line, -1) = ifnull(e.line, -1) AND ifnull(b.col, -1) = ifnull(e.col, -1)
        AND NOT EXISTS (SELECT 1 FROM main.mask_edge WHERE base_id = b.id)
    ) AND NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id IN (e.source, e.target))
    UNION ALL SELECT 1 FROM main.object_members o WHERE EXISTS (SELECT 1 FROM base.object_members b WHERE b.owner = o.owner)
      AND NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id = o.owner)
    UNION ALL SELECT 1 FROM main.synthesis_inputs s WHERE EXISTS (SELECT 1 FROM base.synthesis_inputs b WHERE b.file_path = s.file_path)
      AND NOT EXISTS (SELECT 1 FROM main.mask_synthesis WHERE file_path = s.file_path)
    LIMIT 1
  `).get();
  if (duplicate) throw new Error('An overlay row duplicates a visible base row');
}

export function attachBase(db: SqliteDatabase, basePath: string): number | null {
  attachImmutableBase(db, basePath);
  const value = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(SHARED_DIFFERENCES_KEY)?.value;
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  const differences = Number.isSafeInteger(count) ? count : null;
  const hasDelta = db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(SHARED_HAS_DELTA_KEY);
  if (differences === 0 && !hasDelta) {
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
  const ordered = db.prepare('SELECT 1 FROM main.sqlite_schema WHERE type = ? AND name = ?').get('table', OVERLAY_EDGE_ORDINAL);
  const order = overlaySpacedEdgeOrder(db, 'main');
  const overlayEdges = ordered
    ? `SELECT ${order.localId('m.id')} AS id, m.source, m.target, m.kind, m.metadata, m.line, m.col, m.provenance
       FROM main.edges m LEFT JOIN main.${OVERLAY_EDGE_ORDINAL} o ON o.edge_id = m.id ${order.localJoin('m.id')}`
    : 'SELECT * FROM main.edges';
  const baseEdgeId = order.visibleId(overlayBaseEdgeOrder(db, 'main').visibleId('e.id'));
  db.exec(`
    CREATE TEMP VIEW files AS
      SELECT * FROM main.files UNION ALL
      SELECT f.* FROM base.files f WHERE NOT EXISTS (SELECT 1 FROM main.mask_path m WHERE m.path = f.path);
    CREATE TEMP VIEW nodes AS
      SELECT m.rowid AS rowid, m.* FROM main.nodes m UNION ALL
      SELECT -n.rowid AS rowid, n.* FROM base.nodes n WHERE NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = n.id);
    CREATE TEMP VIEW edges AS
      ${overlayEdges} UNION ALL
      SELECT ${baseEdgeId} AS id, e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance FROM base.edges e
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_edge m WHERE m.base_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = e.source)
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = e.target);
    CREATE TEMP VIEW unresolved_refs AS
      SELECT * FROM main.unresolved_refs UNION ALL
      SELECT -r.id, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.candidates,
             r.file_path, r.language, r.status, r.name_tail FROM base.unresolved_refs r
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_ref m WHERE m.base_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = r.from_node_id);
    CREATE TEMP VIEW object_members AS
      SELECT * FROM main.object_members UNION ALL
      SELECT -o.id, o.owner, o.lines, o.names FROM base.object_members o
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = o.owner);
    CREATE TEMP VIEW synthesis_inputs AS
      SELECT * FROM main.synthesis_inputs UNION ALL
      SELECT s.* FROM base.synthesis_inputs s WHERE NOT EXISTS (SELECT 1 FROM main.mask_synthesis m WHERE m.file_path = s.file_path);
    CREATE TEMP VIEW name_segment_vocab AS
      SELECT * FROM main.name_segment_vocab UNION
      SELECT * FROM base.name_segment_vocab;
  `);
  return differences;
}
