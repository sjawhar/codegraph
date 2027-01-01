import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { UnresolvedReference } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { PREREQUISITE_REFERENCES } from './replay-facts';
import { REFERENCE_FIELDS } from './replay-references';
import { IncompatibleOrDamaged } from './replay-refusals';
import { seekDerivedPartitions, seekDerivedReadsByPartition } from './resolution-dependencies';

/**
 * Repair plan D2, seal family 3: the exact replay seed's post-extract receipts.
 *
 * Exact replay with a prior overlay runs post-extract on the base build's path
 * (`ReferenceResolver.postExtractPartitions`), so the seed records the derived
 * partitions of a full evaluation, for the framework set this replay detected,
 * as the base build records them. The keyed route reads them for a prior overlay
 * (`priorDerivedReads`).
 *
 * A framework can append references after extraction (a React route table). The
 * base build keeps them after the raw stream (`resolution_post_extract_refs`, the
 * framework suffix) with sealed order postings. When this replay appends the same
 * suffix, each appended producer takes its base suffix ID, and the overlay
 * inherits the base's suffix and its order. Any other suffix is not sealed.
 */
const FRAMEWORK_REFERENCES = 'resolution_post_extract_refs';
const FRAMEWORK_ORDER = 'initial_framework_order';

/** The seed's producer order: raw occurrences, then the inherited framework suffix. */
export const INITIAL_REFERENCE_ORDER = 'temp.initial_reference_order';
/** Each ordered producer's payload as this replay read it. */
export const INITIAL_REFERENCE_INPUT = 'temp.initial_reference_input';

/**
 * The base's framework suffix IDs, in order, when `appended` repeats that suffix
 * payload for payload (the normalization `insertUnresolvedRefsBatch` and the
 * replay feed's staging use). Undefined when the suffix differs.
 */
export function matchBaseFrameworkSuffix(db: SqliteDatabase, appended: readonly UnresolvedReference[]): number[] | undefined {
  const hasSuffix = db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = ?`).get(FRAMEWORK_REFERENCES);
  const rows = hasSuffix
    ? db.prepare(`SELECT id, ${REFERENCE_FIELDS}, status FROM base.${FRAMEWORK_REFERENCES} ORDER BY id`).all()
    : [];
  if (rows.length !== appended.length) return undefined;
  const fields = REFERENCE_FIELDS.split(', ');
  for (const [index, ref] of appended.entries()) {
    const row = rows[index]!;
    const expected = [ref.fromNodeId, ref.referenceName, ref.referenceKind, ref.line, ref.column,
      ref.candidates ? JSON.stringify(ref.candidates) : null, ref.filePath ?? '', ref.language ?? 'unknown'];
    if (row.status !== 'pending' || fields.some((field, position) => row[field] !== expected[position])) return undefined;
  }
  return rows.map(row => row.id as number);
}

/** Stage the inherited suffix: the feed's fresh ordinals from `firstId`, each with its base ID. */
export function stageBaseFrameworkSuffix(db: SqliteDatabase, ids: readonly number[], firstId: number | undefined): void {
  db.exec(`CREATE TEMP TABLE ${FRAMEWORK_ORDER} (id INTEGER PRIMARY KEY, fact INTEGER NOT NULL UNIQUE)`);
  if (!ids.length) return;
  if (firstId === undefined) throw new Error('The replay feed staged no framework suffix for its appended references');
  const put = db.prepare(`INSERT INTO temp.${FRAMEWORK_ORDER} VALUES (?, ?)`);
  db.transaction(() => { for (const [index, id] of ids.entries()) put.run(firstId + index, id); })();
}

/** The seed reads raw occurrences and the staged suffix as one producer order. */
export function installInitialReferenceOrder(db: SqliteDatabase): void {
  const suffix = db.prepare(`SELECT 1 FROM temp.${FRAMEWORK_ORDER} LIMIT 1`).get() !== undefined;
  db.exec(`CREATE TEMP VIEW initial_reference_order AS
      SELECT id, fact, local, prerequisite FROM temp.replay_ref_order
      ${suffix ? `UNION ALL SELECT f.id, f.fact, 0 AS local, b.reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite
        FROM temp.${FRAMEWORK_ORDER} f CROSS JOIN base.${FRAMEWORK_REFERENCES} b ON b.id = f.fact` : ''};
    CREATE TEMP VIEW initial_reference_input AS
      SELECT id, ${REFERENCE_FIELDS} FROM temp.replay_ref_input
      ${suffix ? `UNION ALL SELECT r.id, ${REFERENCE_FIELDS.split(', ').map(field => `r.${field}`).join(', ')}
        FROM temp.replay_post_extract_refs r CROSS JOIN temp.${FRAMEWORK_ORDER} f ON f.id = r.id` : ''};`);
}

/**
 * The partitions the overlay publishes: the full evaluation's, and an empty one for
 * each base partition of the same boundaries that the evaluation no longer writes
 * (a deleted route file's). So a reader of the overlay sees the partitions a base
 * build of the same tree has, not a base partition for a file that is gone.
 */
export function withRetiredBasePartitions(db: SqliteDatabase,
  updates: readonly DerivedPartitionUpdate[]): DerivedPartitionUpdate[] {
  const written = new Set(updates.map(({ boundary, pass, partition }) => JSON.stringify([boundary, pass, partition])));
  const retired: DerivedPartitionUpdate[] = [];
  for (const boundary of new Set(updates.map(update => update.boundary))) {
    for (const { pass, partition } of seekDerivedPartitions(db, 'base', boundary)) {
      if (!written.has(JSON.stringify([boundary, pass, partition]))) retired.push({ boundary, pass, partition, reads: [] });
    }
  }
  return [...updates, ...retired];
}

/**
 * Review finding 9: the partitions of `updates` whose reads differ from the base's.
 * A reader of the overlay reads the base's partition where the overlay replaces
 * none (`priorDerivedReads`), so a partition equal to the base's needs no overlay copy.
 */
export function changedFromBasePartitions(db: SqliteDatabase,
  updates: readonly DerivedPartitionUpdate[]): DerivedPartitionUpdate[] {
  return updates.filter(update => !equalsBasePartition(db, update));
}

/** Reads equal as the postings store them: one row per lookup, a miss if any read of it missed. */
function equalsBasePartition(db: SqliteDatabase, { boundary, pass, partition, reads }: DerivedPartitionUpdate): boolean {
  const own = new Map<string, boolean>();
  for (const { lookupKind, lookupKey, empty } of reads) {
    const lookup = JSON.stringify([lookupKind, lookupKey]);
    own.set(lookup, own.get(lookup) === true || empty);
  }
  let count = 0;
  try {
    for (const { lookupKind, lookupKey, empty } of seekDerivedReadsByPartition(db, 'base', boundary, pass, partition)) {
      if (own.get(JSON.stringify([lookupKind, lookupKey])) !== empty) return false;
      count++;
    }
  } catch (error) {
    // A base partition this engine cannot read equals none it writes: the overlay replaces it, so
    // the exact rebuild still recovers from a damaged base posting.
    if (error instanceof IncompatibleOrDamaged) return false;
    throw error;
  }
  return count === own.size;
}
