import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Language } from '../types';
import type { GoFuncFieldReplayWork } from './go-func-field-replay';
import type { AffectedReferenceFallback } from './replay-reference-groups';
import type { OverlayReferenceSeekWork } from './overlay-reference-dependencies';
import type { AffectedExecutionWork } from './replay-affected-references';
import type { TransitiveExecutionWork } from './replay-transitive-references';
import type { DependencySelection } from './replay-dependency-selection';
import type { CFnPtrReplayWork } from './scoped-c-fnptr-synthesis';

export const EXTRACTION_CONTEXT = 'raw_extraction_context';
export const PREREQUISITE_REFERENCES = "'imports', 'extends', 'implements'";

export interface GroupRejections {
  noProof: number;
  contactChanged: number;
  batchChanged: number;
  probeChanged: number;
}

export interface DependencyExecutionWork {
  route: 'keyed' | 'fallback';
  producerVisits: number;
  postingReads: number;
  exactAttempts: number;
  donorBytes: number;
  reason?: string;
}

/** One registry pass's work in a scoped synthesis settlement (design section 4). */
export interface SynthesisPassWork {
  /** The settlement had to settle the pass: it did not carry the prior unchanged. */
  active: boolean;
  /** Partition names chosen for a re-run; never '' or '#domain'. */
  partitionsSelected: string[];
  /** Partition names whose reads the settlement re-captured; never '' or '#domain'. */
  partitionsEvaluated: string[];
  evaluatorCalls: number;
}

export interface SynthesisWork {
  /** Keyed by `SYNTH_PASSES` name. */
  passes: Record<string, SynthesisPassWork>;
  /** Prefix seeks and address seeks made to decide activity. */
  activitySeeks: number;
}

export interface ReplayWork {
  readonly grouped: boolean;
  readonly measured: boolean;
  groupsAdmitted: number;
  groupReferencesAdmitted: number;
  readonly groupRejections: GroupRejections;
  affectedReferences?: { postingsVisited: number; producers: number; fallback: AffectedReferenceFallback | null };
  overlayAffectedReferences?: OverlayReferenceSeekWork;
  affectedExecution?: AffectedExecutionWork;
  sparsePublicationFallback?: string;
  transitiveExecution?: TransitiveExecutionWork | { result: 'fallback'; reason: string };
  dependencyExecution?: DependencyExecutionWork;
  dependencySelection?: DependencySelection;
  cFnPtr?: CFnPtrReplayWork;
  synthesis?: SynthesisWork;
  rawEdgeGroupsAdmitted: number;
  rawReferencePopulation: number;
  rawReferencesVisited: number;
  tempReferencesWritten: number;
  mainReferencesWritten: number;
  edgeInsertAttempts: number;
  baseEdgesActivated: number;
  mainEdgesWritten: number;
  sealReferencesVisited: number;
  sealEdgesVisited: number;
  readonly goFuncField: GoFuncFieldReplayWork;
}

export function createReplayWork(grouped: boolean, measured = true): ReplayWork {
  return { grouped, measured, groupsAdmitted: 0, groupReferencesAdmitted: 0, rawEdgeGroupsAdmitted: 0,
    rawReferencePopulation: 0, rawReferencesVisited: 0, tempReferencesWritten: 0, mainReferencesWritten: 0,
    edgeInsertAttempts: 0, baseEdgesActivated: 0, mainEdgesWritten: 0, sealReferencesVisited: 0, sealEdgesVisited: 0,
    groupRejections: { noProof: 0, contactChanged: 0, batchChanged: 0, probeChanged: 0 },
    goFuncField: { result: 'not-attempted', checks: 0, edgeSeeks: 0, nodeSeeks: 0, proposals: 0 } };
}

export function captureExtractionContext(db: SqliteDatabase, signature: (file: string, language: Language) => string): void {
  db.transaction(() => {
    db.exec(`CREATE TABLE ${EXTRACTION_CONTEXT} (path TEXT PRIMARY KEY, signature TEXT NOT NULL) WITHOUT ROWID`);
    const insert = db.prepare(`INSERT INTO ${EXTRACTION_CONTEXT} VALUES (?, ?)`);
    for (const file of db.prepare('SELECT path, language FROM main.files').iterate()) {
      insert.run(file.path, signature(file.path, file.language));
    }
  })();
}

const INVERSE_TABLES = ['nodes', 'edges', 'object_members'] as const;

export function columns(db: SqliteDatabase, table: string): string[] {
  return db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => name);
}

export function captureBaseFacts(db: SqliteDatabase): void {
  db.transaction(() => {
    db.exec('CREATE TABLE raw_unresolved_refs AS SELECT * FROM main.unresolved_refs ORDER BY id');
    db.exec(`CREATE UNIQUE INDEX raw_unresolved_refs_file ON raw_unresolved_refs(file_path, id);
      CREATE INDEX raw_unresolved_refs_prerequisite ON raw_unresolved_refs(file_path, id)
        WHERE reference_kind IN (${PREREQUISITE_REFERENCES});`);
    db.exec('CREATE INDEX raw_unresolved_refs_owner ON raw_unresolved_refs(from_node_id, file_path)');
    db.exec(`CREATE TABLE raw_reference_file_counts (path TEXT PRIMARY KEY, population INTEGER NOT NULL, prerequisites INTEGER NOT NULL)
      WITHOUT ROWID;
      INSERT INTO raw_reference_file_counts SELECT file_path, COUNT(*), SUM(reference_kind IN (${PREREQUISITE_REFERENCES}))
      FROM raw_unresolved_refs GROUP BY file_path;`);
    db.exec(`CREATE TABLE raw_edge_group_meta (version INTEGER PRIMARY KEY, last_final_id INTEGER NOT NULL, last_raw_id INTEGER NOT NULL)`);
    for (const table of INVERSE_TABLES) {
      db.exec(`CREATE TEMP TABLE before_${table} AS SELECT rowid AS raw_order, * FROM main.${table}`);
      db.exec(`CREATE UNIQUE INDEX temp.before_${table}_id ON before_${table}(id)`);
    }
  })();
}

export function sealBaseFacts(db: SqliteDatabase): void {
  db.transaction(() => {
    // Fresh extraction writes a file's local relations together. Record each
    // consecutive run instead of assigning a stored membership row to every edge.
    db.exec(`CREATE TABLE raw_edge_groups AS WITH ranked AS (
      SELECT e.id, n.file_path,
        row_number() OVER (ORDER BY e.id) - row_number() OVER (PARTITION BY n.file_path ORDER BY e.id) AS run
      FROM temp.before_edges e JOIN temp.before_nodes n ON n.id = e.source
    ) SELECT file_path, MIN(id) AS first_id, MAX(id) AS last_id, COUNT(*) AS population
      FROM ranked GROUP BY file_path, run ORDER BY first_id;
    CREATE UNIQUE INDEX raw_edge_group_start ON raw_edge_groups(first_id);
    CREATE INDEX raw_edge_group_file ON raw_edge_groups(file_path);
    INSERT INTO raw_edge_group_meta
      SELECT 1, (SELECT COALESCE(MAX(id), 0) FROM main.edges), (SELECT COALESCE(MAX(id), 0) FROM temp.before_edges)
      WHERE (SELECT COUNT(*) FROM temp.before_edges) = (SELECT COALESCE(SUM(population), 0) FROM raw_edge_groups);`);
    for (const table of INVERSE_TABLES) {
      const fields = columns(db, table).filter((name) => name !== 'updated_at');
      const equal = fields.map((name) => `old.${name} IS n.${name}`).join(' AND ');
      db.exec(`
        CREATE TABLE raw_${table} AS SELECT old.* FROM temp.before_${table} old
          WHERE NOT EXISTS (SELECT 1 FROM main.${table} n WHERE n.id = old.id AND n.rowid = old.raw_order AND ${equal});
        CREATE UNIQUE INDEX raw_${table}_id ON raw_${table}(id);
        CREATE TABLE raw_${table}_scope AS SELECT COALESCE(MAX(raw_order), 0) AS max_order FROM temp.before_${table};
        CREATE TABLE raw_${table}_mask AS SELECT n.id FROM main.${table} n
          WHERE n.rowid <= (SELECT max_order FROM raw_${table}_scope)
            AND NOT EXISTS (SELECT 1 FROM temp.before_${table} old WHERE old.id = n.id);
        CREATE UNIQUE INDEX raw_${table}_mask_id ON raw_${table}_mask(id);
        DROP TABLE temp.before_${table};
      `);
      if (table === 'edges') db.exec(`CREATE INDEX raw_edges_source_kind ON raw_edges(source, kind);
        CREATE INDEX raw_edges_target_kind ON raw_edges(target, kind);`);
      if (table === 'nodes') db.exec('CREATE INDEX raw_nodes_file ON raw_nodes(file_path, raw_order)');
    }
    db.exec(`CREATE TABLE raw_edge_other_final (id INTEGER PRIMARY KEY);
      INSERT INTO raw_edge_other_final SELECT e.id FROM main.edges e
      WHERE e.id > (SELECT max_order FROM raw_edges_scope)
        OR EXISTS (SELECT 1 FROM raw_edges_mask m WHERE m.id = e.id)
        OR EXISTS (SELECT 1 FROM raw_edges r WHERE r.id = e.id);`);
  })();
}

export function baseRawRows(db: SqliteDatabase, table: (typeof INVERSE_TABLES)[number]): string {
  const list = columns(db, table);
  return `SELECT n.rowid AS raw_order, ${list.map((name) => `n.${name}`).join(', ')} FROM base.${table} n
    WHERE n.rowid <= (SELECT max_order FROM base.raw_${table}_scope)
      AND NOT EXISTS (SELECT 1 FROM base.raw_${table}_mask m WHERE m.id = n.id)
      AND NOT EXISTS (SELECT 1 FROM base.raw_${table} p WHERE p.id = n.id)
    UNION ALL SELECT raw_order, ${list.join(', ')} FROM base.raw_${table}`;
}
