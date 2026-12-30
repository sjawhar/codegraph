import { registerReplayFunction, type SqliteDatabase } from '../db/sqlite-adapter';
import { splitIdentifierSegments } from '../search/identifier-segments';
import { initializeMasks } from './attachment';
import { installReplayEdges, sealReplayEdges } from './replay-edges';
import { baseRawRows, columns, createReplayWork, type ReplayWork } from './replay-facts';
import { seedReplayExtraction } from './replay-extraction';
import { hasRawEdgeGroups, RawEdgeGroups } from './replay-edge-groups';
import { replayGapTable, type ReplayGroupAdmission } from './replay-reference-groups';
import { installReplayNodes, sealReplayNodes, seedReplayPaths } from './replay-nodes';

export function seedReplay(
  sql: SqliteDatabase, scanned: readonly string[], changed: ReadonlySet<string>, deleted: ReadonlySet<string>,
  work: ReplayWork = createReplayWork(true, false),
  groups?: ReplayGroupAdmission,
): SqliteDatabase {
  sql.pragma('foreign_keys = OFF');
  sql.pragma('temp_store = FILE');
  initializeMasks(sql);
  seedReplayPaths(sql, scanned, changed, deleted);
  const raw = work.grouped && hasRawEdgeGroups(sql) ? new RawEdgeGroups(sql, work) : undefined;
  if (raw) registerReplayFunction(sql, 'replay_changed_edge_start', (position: number) => raw.changedStart(position));
  if (work.measured) {
    registerReplayFunction(sql, 'replay_raw_reference_visit', (id: number) => { work.rawReferencesVisited++; return id; });
    registerReplayFunction(sql, 'replay_seal_reference_visit', () => ++work.sealReferencesVisited);
    registerReplayFunction(sql, 'replay_main_reference_write', () => ++work.mainReferencesWritten);
    registerReplayFunction(sql, 'replay_temp_reference_write', () => ++work.tempReferencesWritten);
  }
  const rawEdges = raw ? undefined : baseRawRows(sql, 'edges');
  // SQLite reparses indexes during a rename; graph views must not shadow the
  // physical names while it does so.
  sql.exec(`ALTER TABLE main.files RENAME TO replay_files;
    ALTER TABLE main.nodes RENAME TO replay_nodes;
    ALTER TABLE main.object_members RENAME TO replay_members;`);
  const db = installReplayEdges(sql, (name, fn) => registerReplayFunction(sql, name, fn), work, raw, groups);
  db.transaction(() => {
    installReplayNodes(db);
    seedReplayExtraction(db);
    const edgeFields = columns(db, 'replay_edges').filter((name) => name !== 'id');
    const edgeCsv = edgeFields.join(', ');
    const edgeSelect = edgeFields.map((name) => `r.${name}`).join(', ');
    if (rawEdges) {
      db.exec(`INSERT INTO edges (${edgeCsv}) SELECT ${edgeCsv} FROM (
        SELECT ${edgeSelect}, r.raw_order, p.position FROM (${rawEdges}) r JOIN nodes n ON n.id = r.source
          JOIN temp.replay_path p ON p.path = n.file_path WHERE p.changed = 0
        UNION ALL
        SELECT ${edgeSelect}, r.id AS raw_order, p.position FROM extracted.edges r JOIN extracted.nodes n ON n.id = r.source
          JOIN temp.replay_path p ON p.path = n.file_path
      ) ORDER BY position, raw_order`);
    } else {
      // Changed raw edges have no unchanged source owner and each extracted
      // file already has unique edge keys, so they need no activation probe.
      db.exec(`INSERT INTO main.replay_edges (id, ${edgeCsv})
        SELECT replay_changed_edge_start(p.position) + row_number() OVER (PARTITION BY p.position ORDER BY r.id), ${edgeSelect}
        FROM extracted.edges r JOIN extracted.nodes n ON n.id = r.source
          JOIN temp.replay_path p ON p.path = n.file_path`);
    }
    const insertSegment = db.prepare(`INSERT OR IGNORE INTO main.name_segment_vocab (segment, name)
      SELECT ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM base.name_segment_vocab WHERE segment = ? AND name = ?
      )`);
    const names = db.prepare("SELECT DISTINCT name FROM main.replay_nodes WHERE kind NOT IN ('file', 'import')");
    for (const { name } of names.iterate()) {
      for (const segment of splitIdentifierSegments(name)) insertSegment.run(segment, name, segment, name);
    }
  })();
  return db;
}

export function snapshotReplay(db: SqliteDatabase, filename: string, refs: 'raw' | 'streamed' | 'stored'): void {
  db.prepare('ATTACH DATABASE ? AS checkpoint').run(filename);
  try {
    db.transaction(() => {
      for (const table of ['files', 'nodes', 'edges', 'unresolved_refs'] as const) {
        const source = table === 'unresolved_refs' ? table : `replay_${table}`;
        const fields = columns(db, source);
        if (table === 'unresolved_refs' && refs !== 'stored') {
          // The base and extracted bundles each have their own physical
          // ordinals. Both checkpoints expose the dense fresh source order.
          const payload = fields.filter(name => name !== 'id').join(', ');
          const selected = fields.map(name => `r.${name}`).join(', ');
          const hasAppends = refs === 'streamed' &&
            db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE name = 'replay_post_extract_refs'`).get();
          db.exec(`CREATE TABLE checkpoint.unresolved_refs AS
            SELECT row_number() OVER (ORDER BY position, id) AS id, ${payload} FROM (
              SELECT p.position, ${selected} FROM base.raw_unresolved_refs r
                JOIN temp.replay_path p ON p.path = r.file_path WHERE p.changed = 0
              UNION ALL SELECT p.position, ${selected} FROM main.raw_unresolved_refs r
                JOIN temp.replay_path p ON p.path = r.file_path
            ) ${hasAppends ? `UNION ALL SELECT id, ${payload} FROM temp.replay_post_extract_refs` : ''}
            ORDER BY id`);
        } else if (table === 'edges') {
          const payload = fields.filter(name => name !== 'id').join(', ');
          db.exec(`CREATE TABLE checkpoint.edges AS
            SELECT replay_order AS id, ${payload} FROM temp.edges ORDER BY replay_order`);
        } else {
          const rows = table === 'unresolved_refs' ? 'temp.replay_visible_refs' : table;
          db.exec(`CREATE TABLE checkpoint.${table} AS SELECT ${fields.join(', ')} FROM ${rows}`);
        }
      }
      materializeCheckpointSearch(db, 'SELECT owner, lines, names FROM temp.object_members');
    })();
  } finally {
    db.exec('DETACH DATABASE checkpoint');
  }
}

export function materializeCheckpointSearch(db: SqliteDatabase, memberRows: string, inheritedOverlay = false): void {
  // Replay stages can hold unfinished production indexes. Build checkpoint
  // postings from the captured phase rows so comparison can query that graph.
  db.exec(`
    CREATE TABLE checkpoint.object_members (
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL UNIQUE, lines TEXT NOT NULL, names TEXT NOT NULL
    );
    INSERT INTO checkpoint.object_members (owner, lines, names) ${memberRows};
    CREATE TABLE checkpoint.name_segment_vocab (
      segment TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (segment, name)
    ) WITHOUT ROWID;
    INSERT INTO checkpoint.name_segment_vocab (segment, name)
      SELECT segment, name FROM main.name_segment_vocab
      UNION SELECT segment, name FROM base.name_segment_vocab
      ${inheritedOverlay ? 'UNION SELECT segment, name FROM prior_overlay.name_segment_vocab' : ''};
    CREATE INDEX checkpoint.checkpoint_node_name ON nodes (name, kind);

    CREATE VIRTUAL TABLE checkpoint.nodes_fts USING fts5(
      id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid'
    );
    INSERT INTO checkpoint.nodes_fts (nodes_fts) VALUES ('rebuild');
    CREATE VIRTUAL TABLE checkpoint.object_members_fts USING fts5(
      names, content='object_members', content_rowid='id', detail=none, columnsize=0
    );
    INSERT INTO checkpoint.object_members_fts (object_members_fts) VALUES ('rebuild');
  `);
}

export function sealReplayReferences(db: SqliteDatabase, work?: ReplayWork, groups?: ReplayGroupAdmission): void {
  const fields = columns(db, 'unresolved_refs').filter((name) => name !== 'id');
  const csv = fields.join(', ');
  const equal = fields.map((name) => `c.${name} IS b.${name}`).join(' AND ');
  const rank = `row_number() OVER (PARTITION BY ${csv} ORDER BY id) AS occurrence`;
  const baseRank = `row_number() OVER (PARTITION BY ${fields.map(name => `b.${name}`).join(', ')} ORDER BY b.id) AS occurrence`;
  const visit = work?.measured ? 'replay_seal_reference_visit() AND ' : '';
  const gaps = replayGapTable(db, 'reference', groups?.referenceRanges() ?? []);
  const fromBase = gaps ? `${gaps} g CROSS JOIN base.unresolved_refs b ON b.id BETWEEN g.first AND g.last` : 'base.unresolved_refs b';
  const hasActivations = groups?.hasReferenceActivations();
  const retained = hasActivations ? 'AND replay_base_reference_ordinal(b.id) = 0' : '';
  const retainedInGap = groups?.hasIndividuallyRetainedReferences() ? 'AND replay_retained_reference_ordinal(b.id) = 0' : '';
  db.exec(`
    CREATE TEMP TABLE replay_matched_ref (base_id INTEGER PRIMARY KEY, current_id INTEGER NOT NULL UNIQUE);
    INSERT INTO temp.replay_matched_ref WITH current AS MATERIALIZED (
      SELECT *, ${rank} FROM main.unresolved_refs
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_node n WHERE n.node_id = from_node_id)
    ), keys AS (
      SELECT DISTINCT from_node_id, reference_name FROM current
    ), shared AS (
      SELECT b.*, ${baseRank} FROM keys k CROSS JOIN base.unresolved_refs b INDEXED BY idx_unresolved_from_name
        ON b.from_node_id = k.from_node_id AND b.reference_name = k.reference_name
      WHERE NOT EXISTS (SELECT 1 FROM temp.replay_retained_ref a WHERE a.base_id = b.id) ${retained}
    ) SELECT b.id, c.id FROM shared b JOIN current c ON ${equal} AND c.occurrence = b.occurrence;
    INSERT INTO main.mask_ref SELECT b.id FROM ${fromBase}
      WHERE ${visit}NOT EXISTS (SELECT 1 FROM temp.replay_retained_ref a WHERE a.base_id = b.id)
        ${retainedInGap}
        AND NOT EXISTS (SELECT 1 FROM temp.replay_matched_ref m WHERE m.base_id = b.id)
        AND NOT EXISTS (SELECT 1 FROM main.mask_node n WHERE n.node_id = b.from_node_id);
    DELETE FROM main.unresolved_refs WHERE id IN (SELECT current_id FROM temp.replay_matched_ref);
    INSERT INTO main.unresolved_refs (id, ${csv})
      SELECT a.replay_id, ${fields.map(name => `b.${name}`).join(', ')}
      FROM temp.replay_retained_ref a JOIN base.unresolved_refs b ON b.id = a.base_id
      WHERE EXISTS (SELECT 1 FROM main.mask_node n WHERE n.node_id = b.from_node_id);
    ${hasActivations ? `INSERT INTO main.unresolved_refs (id, ${csv})
      SELECT replay_base_reference_ordinal(b.id), ${fields.map(name => `b.${name}`).join(', ')}
      FROM main.mask_node m CROSS JOIN base.unresolved_refs b INDEXED BY idx_unresolved_from_name ON b.from_node_id = m.node_id
      WHERE replay_base_reference_ordinal(b.id) != 0 AND EXISTS (SELECT 1 FROM main.replay_nodes n WHERE n.id = m.node_id);` : ''}
    DROP VIEW temp.replay_visible_refs;
    DROP TABLE temp.replay_matched_ref;
    DROP TABLE temp.replay_retained_ref;
  `);
}

export function sealReplay(db: SqliteDatabase, work?: ReplayWork, groups?: ReplayGroupAdmission): void {
  db.transaction(() => {
    sealReplayNodes(db);
    sealReplayEdges(db, work);
    sealReplayReferences(db, work, groups);
    db.exec(`DROP INDEX IF EXISTS main.raw_unresolved_refs_prerequisite;
      DROP INDEX IF EXISTS main.raw_unresolved_refs_file;
      INSERT INTO main.mask_synthesis SELECT file_path FROM base.synthesis_inputs
      EXCEPT SELECT file_path FROM main.synthesis_inputs;
      DELETE FROM main.synthesis_inputs WHERE file_path IN (SELECT file_path FROM base.synthesis_inputs);
      ALTER TABLE main.replay_files RENAME TO files;
      ALTER TABLE main.replay_members RENAME TO object_members;
      ALTER TABLE main.replay_nodes RENAME TO nodes;
      ALTER TABLE main.replay_edges RENAME TO edges;`);
  })();
  // The reference work table temporarily holds pending rows for the whole graph.
  // Do not publish the pages it freed when references resolved or matched base.
  db.exec('VACUUM main');
}
