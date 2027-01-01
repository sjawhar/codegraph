import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { UnresolvedReference } from '../types';
import { BUNDLE_REFERENCE_ORDER_TABLES, FRAMEWORK_REFERENCE_ORDER_PREFIX, type FrameworkReferenceRankDelta } from './replay-bundle-coordinates';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { requirePatch } from './replay-patch-storage';
import { requireIntact } from './replay-refusals';
import { FRAMEWORK_REFERENCE_ORDER_POSTING, isFrameworkReferenceCoordinate, openBaseReferenceOrder } from './replay-reference-order';
import { REFERENCE_FIELDS } from './replay-references';
import { DEPENDENCY_POSTINGS } from './resolution-dependencies';
import type { PostExtractReferenceChanges } from './scoped-post-extract';

const REFERENCE_HIGH_WATER_MARK = 'overlay_reference_high_water_mark';
export const FRAMEWORK_REFERENCES = 'resolution_post_extract_refs';
export const FRAMEWORK_REFERENCE_EDGE_CLOSURE = 2;
export const LIVE_FRAMEWORK_REFERENCES = 'dependency_framework_refs';
export const PRIOR_FRAMEWORK_REFERENCES = 'dependency_prior_framework_refs';

export type RawReference = Record<string, unknown> & {
  id: number;
  file_path: string;
  reference_kind: string;
};

export interface ReferenceBundleReplacement {
  path: string;
  before: readonly RawReference[];
  after: readonly RawReference[];
}

export interface ReferenceBundlePatch {
  changes: readonly ReferenceBundleReplacement[];
  withdrawn: ReadonlySet<number>;
  inserted: readonly RawReference[];
  highWaterMark: number;
  framework?: FrameworkReferenceRankDelta;
}

export function hasBaseReferenceBundleIndex(db: SqliteDatabase): boolean {
  return db.prepare(`SELECT 1 FROM base.sqlite_schema
    WHERE type = 'index' AND tbl_name = 'raw_unresolved_refs' AND name = 'raw_unresolved_refs_file'`).get() !== undefined;
}

/** The private stage has raw extraction rows for edited files only. */
export function replaceReferenceBundles(db: SqliteDatabase, paths: readonly string[]): ReferenceBundlePatch {
  const previousHighWater = db.prepare('SELECT value FROM prior_overlay.project_metadata WHERE key = ?')
    .get(REFERENCE_HIGH_WATER_MARK)?.value;
  const baseMax = db.prepare(`SELECT max(
    coalesce((SELECT id FROM base.raw_unresolved_refs ORDER BY rowid DESC LIMIT 1), 0),
    coalesce((SELECT max(raw_id) FROM base.resolution_reference_producers), 0)) AS id`).get().id as number;
  const overlayMax = db.prepare('SELECT coalesce(max(id), 0) AS id FROM prior_overlay.raw_unresolved_refs').get().id as number;
  const freshMax = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_unresolved_refs').get().id as number;
  const finalMax = (schema: 'base' | 'prior_overlay') => {
    const present = db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = 'unresolved_refs'`).get();
    return present ? db.prepare(`SELECT coalesce(max(id), 0) AS id FROM ${schema}.unresolved_refs`).get().id as number : 0;
  };
  const previous = previousHighWater === undefined ? 0 : Number(previousHighWater);
  const offset = Math.max(previous, baseMax, overlayMax, freshMax, finalMax('base'), finalMax('prior_overlay'));
  const highWaterMark = offset + freshMax;
  requirePatch(Number.isSafeInteger(previous) && previous >= 0 && Number.isSafeInteger(highWaterMark),
    'invalid-reference-bundle-storage-key');

  // The destination range is also disjoint from the temporary input range:
  // an in-place SQLite primary key shift can otherwise collide on small bases.
  db.prepare('UPDATE main.raw_unresolved_refs SET id = id + ?').run(offset);
  db.prepare(`UPDATE main.${EXTRACTION_RECEIPT}
    SET unresolved_refs_after = unresolved_refs_after + ?, unresolved_refs_through = unresolved_refs_through + ?`)
    .run(offset, offset);

  const masked = db.prepare('SELECT 1 FROM prior_overlay.mask_path WHERE path = ?');
  const base = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs
    INDEXED BY raw_unresolved_refs_file WHERE file_path = ? ORDER BY id`);
  function extraction(schema: 'main' | 'prior_overlay') {
    const receipt = db.prepare(`SELECT unresolved_refs_after, unresolved_refs_through
      FROM ${schema}.${EXTRACTION_RECEIPT} WHERE path = ?`);
    const refs = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM ${schema}.raw_unresolved_refs
      WHERE id > ? AND id <= ? ORDER BY id`);
    return (path: string): RawReference[] | undefined => {
      const row = receipt.get(path);
      if (!row) return;
      const found = refs.all(row.unresolved_refs_after, row.unresolved_refs_through) as RawReference[];
      requireIntact(found.every(ref => ref.file_path === path), 'damaged-overlay-extraction-receipt');
      return found;
    };
  }
  const prior = extraction('prior_overlay');
  const current = extraction('main');
  const changes: ReferenceBundleReplacement[] = [];
  const withdrawn = new Set<number>();
  const inserted: RawReference[] = [];
  for (const path of paths) {
    const before = prior(path) ?? (masked.get(path) ? [] : base.all(path) as RawReference[]);
    const after = current(path) ?? [];
    for (const ref of before) withdrawn.add(ref.id);
    for (const ref of after) inserted.push(ref);
    changes.push({ path, before, after });
  }
  return { changes, withdrawn, inserted, highWaterMark };
}

export function hasFrameworkReferences(db: SqliteDatabase, schema: 'base' | 'main' | 'prior_overlay'): boolean {
  return db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`)
    .get(FRAMEWORK_REFERENCES) !== undefined;
}

/**
 * The closure separates overlays with suffix payloads from earlier keyed writers. Undefined when
 * the framework reference table lacks one of its three seal triggers: the caller decides the class
 * (damage in a predecessor, a defect in this sync's own publication).
 */
export function frameworkReferenceClosure(db: SqliteDatabase, schema: 'main' | 'prior_overlay'): number | undefined {
  if (!hasFrameworkReferences(db, schema)) return 1;
  const guards = db.prepare(`SELECT count(*) AS n FROM ${schema}.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?
    AND name IN (?, ?, ?)`).get(FRAMEWORK_REFERENCES, ...['insert', 'update', 'delete'].map(operation =>
      `dependency_${FRAMEWORK_REFERENCES}_${operation}`));
  return guards?.n === 3 ? FRAMEWORK_REFERENCE_EDGE_CLOSURE : undefined;
}


/** The base uses its sealed posting for the coordinate. The overlay owns only its inserted inputs. */
export function initializeFrameworkReferences(db: SqliteDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS main.${FRAMEWORK_REFERENCES} AS
    SELECT *, CAST(NULL AS TEXT) AS coordinate FROM main.unresolved_refs WHERE 0;
    CREATE UNIQUE INDEX IF NOT EXISTS main.resolution_post_extract_ref_id ON ${FRAMEWORK_REFERENCES}(id);
    CREATE UNIQUE INDEX IF NOT EXISTS main.resolution_post_extract_ref_coordinate ON ${FRAMEWORK_REFERENCES}(coordinate);`);
}

export function installFrameworkReferenceStage(db: SqliteDatabase, bundles: ReferenceBundlePatch) {
  initializeFrameworkReferences(db);
  const hasPrior = hasFrameworkReferences(db, 'prior_overlay');
  const hasBase = hasFrameworkReferences(db, 'base');
  const hasPriorOrder = db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`)
    .get(BUNDLE_REFERENCE_ORDER_TABLES[1]);
  const fields = REFERENCE_FIELDS.split(', ');
  const payload = fields.map(field => `r.${field}`).join(', ');
  const priorBase = hasBase ? `UNION ALL SELECT r.id, ${payload}, r.status, r.name_tail, p.key AS coordinate, 1 AS basal
    FROM base.${FRAMEWORK_REFERENCES} r
    CROSS JOIN base.${DEPENDENCY_POSTINGS} p INDEXED BY resolution_dependency_by_producer
    ON p.producer = r.id AND p.kind = '${FRAMEWORK_REFERENCE_ORDER_POSTING}'
    ${hasPriorOrder ? `WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.${BUNDLE_REFERENCE_ORDER_TABLES[1]}
      WHERE kind = 'withdrawn' AND path = '${FRAMEWORK_REFERENCE_ORDER_PREFIX}' || p.key)` : ''}` : '';
  db.exec(`CREATE TEMP TABLE dependency_retired_framework_ref (id INTEGER PRIMARY KEY);
    CREATE TEMP VIEW ${PRIOR_FRAMEWORK_REFERENCES} AS
      SELECT id, ${REFERENCE_FIELDS}, status, name_tail, coordinate, 0 AS basal
      FROM ${hasPrior ? 'prior_overlay' : 'main'}.${FRAMEWORK_REFERENCES} ${hasPrior ? '' : 'WHERE 0'}
      ${priorBase};
    CREATE TEMP VIEW ${LIVE_FRAMEWORK_REFERENCES} AS
      SELECT id, ${REFERENCE_FIELDS}, status, name_tail FROM main.${FRAMEWORK_REFERENCES}
      UNION ALL SELECT id, ${REFERENCE_FIELDS}, status, name_tail FROM ${PRIOR_FRAMEWORK_REFERENCES} r
      WHERE NOT EXISTS (SELECT 1 FROM dependency_retired_framework_ref w WHERE w.id = r.id);`);
  const priorByCoordinate = hasPrior ? db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM prior_overlay.${FRAMEWORK_REFERENCES}
    WHERE coordinate = ?`) : undefined;
  const priorBaseById = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM temp.${PRIOR_FRAMEWORK_REFERENCES}
    WHERE basal = 1 AND id = ?`);
  const baseLive = db.prepare(`SELECT 1 FROM temp.${PRIOR_FRAMEWORK_REFERENCES} WHERE basal = 1 AND id = ?`);
  const retire = db.prepare('INSERT INTO temp.dependency_retired_framework_ref VALUES (?)');
  const insert = db.prepare(`INSERT INTO main.${FRAMEWORK_REFERENCES} (id, ${REFERENCE_FIELDS}, status, name_tail, coordinate)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const payloadFor = (ref: UnresolvedReference) => ({
    from_node_id: ref.fromNodeId, reference_name: ref.referenceName, reference_kind: ref.referenceKind,
    line: ref.line, col: ref.column, candidates: ref.candidates ? JSON.stringify(ref.candidates) : null,
    file_path: ref.filePath ?? '', language: ref.language ?? 'unknown',
  });
  return {
    baseLive: (id: number) => baseLive.get(id) !== undefined,
    reconcile(changes: PostExtractReferenceChanges, batchSize: number) {
      if (!changes.appended.length && !changes.removed.length) return;
      const order = changes.referenceOrder;
      // D1 classes (review M3). The patch calls this only for the React route table pass, which runs
      // once per sync and gives each reference it appends or removes a coordinate, of kind
      // `references`: a delta outside that is a defect of the pass (invariant). The references it
      // removes are the ones the predecessor's partition records say it wrote; a predecessor whose
      // framework reference table does not hold them is damaged.
      if (bundles.framework || !order || order.appended.length !== changes.appended.length ||
        order.removed.length !== changes.removed.length) {
        throw new Error('Framework reference reconcile has no one-to-one coordinate order for its delta');
      }
      const base = hasBase && openBaseReferenceOrder(db, batchSize);
      const withdrawn = new Set(bundles.withdrawn);
      const inserted = [...bundles.inserted];
      const retired = changes.removed.map((ref, index) => {
        const coordinate = order.removed[index];
        if (!isFrameworkReferenceCoordinate(coordinate)) throw new Error(`Invalid retired framework reference coordinate ${coordinate}`);
        const local = priorByCoordinate?.get(coordinate);
        const fromBase = !local && base ? base.frameworkAt(ref.fromNodeId, coordinate) : undefined;
        const before = local ?? (fromBase && priorBaseById.get(fromBase.id));
        const payload = payloadFor(ref);
        requireIntact(before && fields.every(field => before[field] === payload[field as keyof typeof payload]),
          'damaged-predecessor-framework-reference');
        // Two removals of one reference, or an extraction withdrawal of a suffix id, is a defect.
        if (withdrawn.has(before.id)) throw new Error(`Framework reference ${before.id} is withdrawn twice`);
        retire.run(before.id);
        withdrawn.add(before.id);
        return { id: before.id as number, coordinate };
      });
      let highWaterMark = bundles.highWaterMark;
      const added = changes.appended.map((ref, index) => {
        const coordinate = order.appended[index];
        if (!isFrameworkReferenceCoordinate(coordinate) || ref.referenceKind !== 'references' ||
          !Number.isSafeInteger(++highWaterMark)) {
          throw new Error(`Invalid inserted framework reference at ${coordinate}`);
        }

        const payload = payloadFor(ref);
        const row: RawReference = { id: highWaterMark, ...payload };
        insert.run(row.id, ...Object.values(payload), 'pending', '', coordinate);
        inserted.push(row);
        return { row, coordinate };
      });
      Object.assign(bundles, { withdrawn, inserted, highWaterMark, framework: { withdrawn: retired, inserted: added } });
    },
  };
}

/** Commit the high-water mark even if every new producer resolved. */
export function writeReferenceHighWaterMark(db: SqliteDatabase, highWaterMark: number): void {
  db.prepare(`INSERT OR REPLACE INTO main.project_metadata (key, value, updated_at) VALUES (?, ?, ?)`)
    .run(REFERENCE_HIGH_WATER_MARK, String(highWaterMark), Date.now());
}
