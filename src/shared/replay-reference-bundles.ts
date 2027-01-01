import type { SqliteDatabase } from '../db/sqlite-adapter';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { requirePatch } from './replay-patch-storage';
import { requireIntact } from './replay-refusals';
import { REFERENCE_FIELDS } from './replay-references';

const REFERENCE_HIGH_WATER_MARK = 'overlay_reference_high_water_mark';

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

/** Commit the high-water mark even if every new producer resolved. */
export function writeReferenceHighWaterMark(db: SqliteDatabase, highWaterMark: number): void {
  db.prepare(`INSERT OR REPLACE INTO main.project_metadata (key, value, updated_at) VALUES (?, ?, ?)`)
    .run(REFERENCE_HIGH_WATER_MARK, String(highWaterMark), Date.now());
}
