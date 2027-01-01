import type { SqliteDatabase } from '../db/sqlite-adapter';
import { REACT_TABLE_PASS, readReactReferenceOrder } from '../resolution/frameworks/react-table-order';
import type { UnresolvedReference } from '../types';
import type { FrameworkReferenceRankDelta } from './replay-bundle-coordinates';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { PREREQUISITE_REFERENCES } from './replay-facts';
import { FRAMEWORK_REFERENCE_ORDER_POSTING, isFrameworkReferenceCoordinate } from './replay-reference-order';
import { REFERENCE_FIELDS } from './replay-references';
import { DEPENDENCY_POSTINGS, seekDerivedPartitions } from './resolution-dependencies';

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
 * inherits the base's suffix and its order. When it appends another suffix whose
 * references the React route table pass places (the coordinates a keyed edit of
 * the table reconciles), the seed keeps each base reference it appends again at
 * its coordinate, inserts the others and withdraws the rest, as the keyed route's
 * framework reconcile does (D5 framework-suffix, PR b3). Any other suffix is not
 * sealed.
 */
const FRAMEWORK_REFERENCES = 'resolution_post_extract_refs';
const FRAMEWORK_ORDER = 'initial_framework_order';
const FRAMEWORK_WITHDRAWN = 'initial_framework_withdrawn';

/** The seed's producer order: raw occurrences, then the inherited framework suffix. */
export const INITIAL_REFERENCE_ORDER = 'temp.initial_reference_order';
/** Each ordered producer's payload as this replay read it. */
export const INITIAL_REFERENCE_INPUT = 'temp.initial_reference_input';

type SuffixRow = Record<string, unknown>;

/** The normalization `insertUnresolvedRefsBatch` and the replay feed's staging use. */
function samePayload(row: SuffixRow, ref: UnresolvedReference): boolean {
  const expected = [ref.fromNodeId, ref.referenceName, ref.referenceKind, ref.line, ref.column,
    ref.candidates ? JSON.stringify(ref.candidates) : null, ref.filePath ?? '', ref.language ?? 'unknown'];
  return row.status === 'pending' && REFERENCE_FIELDS.split(', ').every((field, position) => row[field] === expected[position]);
}

/**
 * The base's framework suffix IDs, in order, when `appended` repeats that suffix
 * payload for payload. Undefined when the suffix differs.
 */
function matchBaseFrameworkSuffix(db: SqliteDatabase, appended: readonly UnresolvedReference[]): number[] | undefined {
  const hasSuffix = db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = ?`).get(FRAMEWORK_REFERENCES);
  const rows = hasSuffix
    ? db.prepare(`SELECT id, ${REFERENCE_FIELDS}, status FROM base.${FRAMEWORK_REFERENCES} ORDER BY id`).all()
    : [];
  if (rows.length !== appended.length || appended.some((ref, index) => !samePayload(rows[index]!, ref))) return undefined;
  return rows.map(row => row.id as number);
}

/** The framework suffix the seed seals: per appended reference its base ID or coordinate, and the base's it withdraws. */
export interface FrameworkSuffix {
  readonly appended: ReadonlyArray<{ id: number } | { coordinate: string }>;
  readonly withdrawn: FrameworkReferenceRankDelta['withdrawn'];
}

/**
 * The coordinate of each appended reference: its React route table owner's winner in this replay's
 * post-extract partitions, with the checks the base build's seal makes (verifyBaseFrameworkReferences):
 * the payload of the owner's next occurrence, coordinates strictly increasing, every occurrence appended.
 */
function frameworkCoordinates(appended: readonly UnresolvedReference[],
  updates: readonly DerivedPartitionUpdate[]): string[] | undefined {
  const reads = new Map<string, DerivedPartitionUpdate['reads'][number][]>();
  for (const update of updates) {
    if (update.boundary === 'post-extract' && update.pass === REACT_TABLE_PASS) {
      reads.set(update.partition, [...reads.get(update.partition) ?? [], ...update.reads]);
    }
  }
  const byPartition = (boundary: string, pass: string, partition: string) =>
    boundary === 'post-extract' && pass === REACT_TABLE_PASS ? reads.get(partition) ?? [] : [];
  const owners = new Map<string, { occurrences: ReturnType<typeof readReactReferenceOrder>; seen: number }>();
  const coordinates: string[] = [];
  for (const ref of appended) {
    let owner = owners.get(ref.fromNodeId);
    if (!owner) owners.set(ref.fromNodeId, owner = { occurrences: readReactReferenceOrder({ byPartition }, ref.fromNodeId), seen: 0 });
    const ordered = owner.occurrences[owner.seen++];
    const occurrence = ordered?.reference;
    if (!ordered || !occurrence || !isFrameworkReferenceCoordinate(ordered.coordinate) ||
      (coordinates.at(-1) ?? '') >= ordered.coordinate || ref.referenceKind !== 'references' || ref.candidates ||
      occurrence.fromNodeId !== ref.fromNodeId || occurrence.referenceName !== ref.referenceName ||
      occurrence.referenceKind !== ref.referenceKind || occurrence.line !== ref.line ||
      (occurrence.column ?? 0) !== (ref.column ?? 0) || (occurrence.filePath ?? '') !== (ref.filePath ?? '') ||
      (occurrence.language ?? 'unknown') !== (ref.language ?? 'unknown')) return undefined;
    coordinates.push(ordered.coordinate);
  }
  return [...owners.values()].every(owner => owner.seen === owner.occurrences.length) ? coordinates : undefined;
}

/**
 * The suffix the seed can seal for `appended`: the base's when it repeats it; else, when the React
 * route table pass places every appended reference, the base reference at the same coordinate with the
 * same payload is kept, each other appended reference is inserted at its coordinate, and each base
 * reference not kept is withdrawn at its sealed coordinate. Undefined when neither holds.
 */
export function sealableFrameworkSuffix(db: SqliteDatabase, appended: readonly UnresolvedReference[],
  updates: readonly DerivedPartitionUpdate[]): FrameworkSuffix | undefined {
  const same = matchBaseFrameworkSuffix(db, appended);
  if (same) return { appended: same.map(id => ({ id })), withdrawn: [] };
  const coordinates = frameworkCoordinates(appended, updates);
  if (!coordinates) return undefined;
  const hasSuffix = db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = ?`).get(FRAMEWORK_REFERENCES);
  const rows = hasSuffix ? db.prepare(`SELECT r.id, ${REFERENCE_FIELDS.split(', ').map(field => `r.${field}`).join(', ')},
      r.status, p.key AS coordinate FROM base.${FRAMEWORK_REFERENCES} r
    LEFT JOIN base.${DEPENDENCY_POSTINGS} p ON p.producer = r.id AND p.kind = ? ORDER BY r.id`).all(FRAMEWORK_REFERENCE_ORDER_POSTING) : [];
  const base = new Map(rows.map(row => [row.coordinate, row] as const));
  if (base.size !== rows.length || new Set(rows.map(row => row.id)).size !== rows.length ||
    rows.some(row => !isFrameworkReferenceCoordinate(row.coordinate))) return undefined;
  const kept = new Set<number>();
  const suffix = appended.map((ref, index) => {
    const coordinate = coordinates[index]!;
    const row = base.get(coordinate);
    if (!row || !samePayload(row, ref)) return { coordinate };
    kept.add(row.id as number);
    return { id: row.id as number };
  });
  const withdrawn = rows.filter(row => !kept.has(row.id as number))
    .map(row => ({ id: row.id as number, coordinate: row.coordinate as string }));
  return { appended: suffix, withdrawn };
}

/**
 * Stage the sealed suffix: the feed's fresh ordinals from `firstId`, each with its base ID (local 0)
 * or, for an inserted reference, its rank among the insertions (local 2) and its coordinate; and the
 * base references it withdraws.
 */
export function stageFrameworkSuffix(db: SqliteDatabase, suffix: FrameworkSuffix, firstId: number | undefined): void {
  db.exec(`CREATE TEMP TABLE ${FRAMEWORK_ORDER} (id INTEGER PRIMARY KEY, fact INTEGER NOT NULL, local INTEGER NOT NULL,
      coordinate TEXT, UNIQUE (local, fact));
    CREATE TEMP TABLE ${FRAMEWORK_WITHDRAWN} (id INTEGER PRIMARY KEY, coordinate TEXT NOT NULL UNIQUE);`);
  if (suffix.appended.length && firstId === undefined) {
    throw new Error('The replay feed staged no framework suffix for its appended references');
  }
  const put = db.prepare(`INSERT INTO temp.${FRAMEWORK_ORDER} VALUES (?, ?, ?, ?)`);
  const withdraw = db.prepare(`INSERT INTO temp.${FRAMEWORK_WITHDRAWN} VALUES (?, ?)`);
  db.transaction(() => {
    let rank = 0;
    for (const [index, entry] of suffix.appended.entries()) {
      if ('id' in entry) put.run(firstId! + index, entry.id, 0, null);
      else put.run(firstId! + index, ++rank, 2, entry.coordinate);
    }
    for (const { id, coordinate } of suffix.withdrawn) withdraw.run(id, coordinate);
  })();
}

/**
 * The suffix change the seed seals (the keyed route's framework reconcile delta): each inserted
 * reference with its storage ID (`highWaterMark` plus its rank) and coordinate, and each withdrawn
 * base reference. Undefined when the seed inherits the base's suffix unchanged.
 */
export function stagedFrameworkSuffixDelta(db: SqliteDatabase, highWaterMark: number): FrameworkReferenceRankDelta | undefined {
  const withdrawn = db.prepare(`SELECT id, coordinate FROM temp.${FRAMEWORK_WITHDRAWN} ORDER BY id`).all()
    .map(row => ({ id: row.id as number, coordinate: row.coordinate as string }));
  // The feed stages appended references (temp.replay_post_extract_refs) only when the replay appended some.
  const inserting = db.prepare(`SELECT 1 FROM temp.${FRAMEWORK_ORDER} WHERE local = 2 LIMIT 1`).get() !== undefined;
  const inserted = !inserting ? [] : db.prepare(`SELECT f.fact + ? AS id, ${REFERENCE_FIELDS.split(', ').map(field => `r.${field}`).join(', ')},
      f.coordinate FROM temp.${FRAMEWORK_ORDER} f CROSS JOIN temp.replay_post_extract_refs r ON r.id = f.id
    WHERE f.local = 2 ORDER BY f.fact`).all(highWaterMark)
    .map(({ coordinate, ...row }) => ({ row: row as FrameworkReferenceRankDelta['inserted'][number]['row'], coordinate: coordinate as string }));
  return withdrawn.length || inserted.length ? { withdrawn, inserted } : undefined;
}

/** The seed reads raw occurrences and the staged suffix as one producer order. */
export function installInitialReferenceOrder(db: SqliteDatabase): void {
  const suffix = db.prepare(`SELECT 1 FROM temp.${FRAMEWORK_ORDER} LIMIT 1`).get() !== undefined;
  db.exec(`CREATE TEMP VIEW initial_reference_order AS
      SELECT id, fact, local, prerequisite FROM temp.replay_ref_order
      ${suffix ? `UNION ALL SELECT f.id, f.fact, f.local, r.reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite
        FROM temp.${FRAMEWORK_ORDER} f CROSS JOIN temp.replay_post_extract_refs r ON r.id = f.id` : ''};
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
