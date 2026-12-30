import type { SqliteDatabase } from '../db/sqlite-adapter';
import { requirePatch } from './replay-patch-storage';
import type { RawReference, ReferenceBundlePatch } from './replay-reference-bundles';
import {
  openBaseReferenceOrder, referenceCoordinate, ReferenceOrderTree,
  type BaseReferenceOccurrence, type BaseReferenceOrder, type ReferenceCounts, type ReferenceOrderNode,
  type ReferenceOrderTotals, type ReplayReferenceCoordinate,
} from './replay-reference-order';
import type { ReferencePhase } from './resolution-producers';

const FILES = 'overlay_reference_order_files';
const NODES = 'overlay_reference_order_nodes';
const OCCURRENCES = 'overlay_reference_order_occurrences';
const RECEIPT = 'overlay_reference_order_receipt';
export const BUNDLE_REFERENCE_ORDER_TABLES = [FILES, NODES, OCCURRENCES, RECEIPT] as const;
const LEGACY_FILE_COUNTS = 'overlay_reference_file_counts';
const prerequisiteKinds: Record<string, true> = { imports: true, extends: true, implements: true };
type OrderAlias = 'main' | 'prior_overlay';
type TreeKind = 'withdrawn' | 'inserted';
type OrderFile = ReferenceCounts & { readonly path: string; readonly replaced: 0 | 1 };
type OrderOccurrence = BaseReferenceOccurrence & { readonly id: number };
interface OrderReceipt {
  readonly version: 1;
  readonly baseRaw: number;
  readonly basePrerequisite: number;
  readonly batchSize: number;
  readonly withdrawn: string | null;
  readonly inserted: string | null;
}

export interface BundleReferenceOrderWork {
  indexRowsRead: number;
  indexRowsWritten: number;
  baseFileSeeks: number;
}

interface RowChange<Row> {
  readonly before: Row | undefined;
  readonly after: Row | undefined;
}

export interface BundleReferenceOrderPatch {
  readonly before: OrderReceipt | undefined;
  readonly after: OrderReceipt;
  readonly files: ReadonlyMap<string, RowChange<OrderFile>>;
  readonly withdrawn: ReadonlyMap<string, RowChange<ReferenceOrderNode>>;
  readonly inserted: ReadonlyMap<string, RowChange<ReferenceOrderNode>>;
  readonly occurrences: ReadonlyMap<number, RowChange<OrderOccurrence>>;
}

export interface BundleReferenceRanks {
  readonly totals: ReferenceOrderTotals;
  coordinate(id: RawReference['id']): { phase: ReferencePhase; coordinate: ReplayReferenceCoordinate };
}

export interface BundleReferenceOrderPlan extends BundleReferenceRanks {
  readonly orderPatch: BundleReferenceOrderPatch;
  readonly work: BundleReferenceOrderWork;
}

interface OrderStorage {
  readonly receipt: OrderReceipt | undefined;
  readonly files: OrderRows<string, OrderFile>;
  readonly occurrences: OrderRows<number, OrderOccurrence>;
  readonly withdrawn: ReferenceOrderTree;
  readonly inserted: ReferenceOrderTree;
  readonly withdrawnRows: OrderRows<string, ReferenceOrderNode>;
  readonly insertedRows: OrderRows<string, ReferenceOrderNode>;
  readonly work: BundleReferenceOrderWork;
}

class OrderRows<Key extends number | string, Row> {
  private readonly cache = new Map<Key, Row | undefined>();
  readonly changes = new Map<Key, RowChange<Row>>();

  constructor(private readonly read: (key: Key) => Row | undefined, private readonly work: BundleReferenceOrderWork) {}

  get(key: Key): Row | undefined {
    const changed = this.changes.get(key);
    if (changed) return changed.after;
    if (!this.cache.has(key)) {
      const row = this.read(key);
      if (row) this.work.indexRowsRead++;
      this.cache.set(key, row);
    }
    return this.cache.get(key);
  }

  set(key: Key, after: Row | undefined): void {
    const change = this.changes.get(key);
    const before = change ? change.before : this.get(key);
    if (sameRow(before, after)) {
      if (this.changes.delete(key)) this.work.indexRowsWritten--;
      return;
    }
    if (!change) this.work.indexRowsWritten++;
    this.changes.set(key, { before, after });
  }
}

function sameRow<Row>(a: Row | undefined, b: Row | undefined): boolean {
  if (!a || !b) return a === b;
  return (Object.keys(a) as (keyof Row)[]).every(key => a[key] === b[key]);
}

function openOrderStorage(db: SqliteDatabase, base: BaseReferenceOrder, alias?: OrderAlias): OrderStorage {
  const table = alias && db.prepare(`SELECT 1 FROM ${alias}.sqlite_schema WHERE type = 'table' AND name = ?`);
  const hasReceipt = Boolean(table && table.get(RECEIPT));
  let receipt: OrderReceipt | undefined;
  if (table && hasReceipt) {
    requirePatch(BUNDLE_REFERENCE_ORDER_TABLES.every(name => table.get(name)), 'incomplete-bundle-reference-order');
    receipt = db.prepare(`SELECT * FROM ${alias}.${RECEIPT} WHERE version = 1`).get() as OrderReceipt | undefined;
    requirePatch(receipt?.version === 1 && receipt.baseRaw === base.totals.raw &&
      receipt.basePrerequisite === base.totals.prerequisite && receipt.batchSize === base.batchSize,
    'incompatible-bundle-reference-order');
  } else if (table) {
    const nonempty = (name: string) => table.get(name) && db.prepare(`SELECT 1 FROM ${alias}.${name} LIMIT 1`).get();
    requirePatch(BUNDLE_REFERENCE_ORDER_TABLES.every(name => !table.get(name)) &&
      !nonempty(LEGACY_FILE_COUNTS) && !nonempty('raw_unresolved_refs') && !nonempty('mask_path'),
    'missing-predecessor-bundle-reference-order');
  }
  const work: BundleReferenceOrderWork = { indexRowsRead: Number(hasReceipt), indexRowsWritten: 0, baseFileSeeks: 0 };
  const file = hasReceipt ? db.prepare(`SELECT * FROM ${alias}.${FILES} WHERE path = ?`) : undefined;
  const occurrence = hasReceipt ? db.prepare(`SELECT * FROM ${alias}.${OCCURRENCES} WHERE id = ?`) : undefined;
  const node = hasReceipt ? db.prepare(`SELECT path, cut, raw, prerequisite, left, right, parent, height, subtreeRaw, subtreePrerequisite
    FROM ${alias}.${NODES} WHERE kind = ? AND path = ?`) : undefined;
  const treeRows = (kind: TreeKind) => new OrderRows((path: string) => node?.get(kind, path) as ReferenceOrderNode | undefined, work);
  const files = new OrderRows((path: string) => file?.get(path) as OrderFile | undefined, work);
  const occurrences = new OrderRows((id: number) => occurrence?.get(id) as OrderOccurrence | undefined, work);
  const withdrawnRows = treeRows('withdrawn');
  const insertedRows = treeRows('inserted');
  const withdrawn = new ReferenceOrderTree(receipt?.withdrawn ?? null, path => withdrawnRows.get(path), (path, row) => withdrawnRows.set(path, row));
  const inserted = new ReferenceOrderTree(receipt?.inserted ?? null, path => insertedRows.get(path), (path, row) => insertedRows.set(path, row));
  return { receipt, files, occurrences, withdrawn, inserted, withdrawnRows, insertedRows, work };
}

function applyCounts(base: ReferenceCounts, removed: ReferenceCounts, added: ReferenceCounts): ReferenceOrderTotals {
  const raw = base.raw - removed.raw + added.raw;
  const prerequisite = base.prerequisite - removed.prerequisite + added.prerequisite;
  requirePatch(removed.raw <= base.raw && removed.prerequisite <= base.prerequisite &&
    removed.raw - removed.prerequisite <= base.raw - base.prerequisite &&
    Number.isSafeInteger(raw) && Number.isSafeInteger(prerequisite) && raw >= prerequisite && prerequisite >= 0,
  'invalid-bundle-reference-counts');
  return { raw, prerequisite, dependent: raw - prerequisite };
}

function rankLookup(base: BaseReferenceOrder, storage: OrderStorage): BundleReferenceRanks {
  const { files, occurrences, withdrawn, inserted, insertedRows } = storage;
  const totals = applyCounts(base.totals, withdrawn.totals(), inserted.totals());
  const locations = new Map<string, { readonly start: ReferenceOrderTotals; readonly live: ReferenceCounts }>();
  const ranks = new Map<number, { phase: ReferencePhase; coordinate: ReplayReferenceCoordinate }>();
  return {
    totals,
    coordinate(id: RawReference['id']) {
      const cached = ranks.get(id);
      if (cached) return cached;
      const fromBase = id <= base.totals.raw;
      const located = fromBase ? base.occurrence(id) : occurrences.get(id);
      requirePatch(located, 'missing-bundle-reference-coordinate');
      const { path, phase } = located;
      requirePatch(phase === 'prerequisite' || phase === 'dependent', 'invalid-bundle-reference-phase');
      const replacement = files.get(path);
      requirePatch(fromBase ? !replacement?.replaced : replacement?.replaced === 1, 'withdrawn-bundle-reference-coordinate');
      let location = locations.get(path);
      if (!location) {
        if (replacement) {
          const run = insertedRows.get(path);
          const before = inserted.prefixAtPath(path);
          requirePatch(run && before && run.raw === replacement.raw && run.prerequisite === replacement.prerequisite,
            'missing-inserted-bundle-reference-run');
          location = { start: applyCounts(base.prefix(run.cut), withdrawn.prefix(run.cut), before), live: run };
        } else {
          const original = base.file(path);
          requirePatch(original, 'missing-retained-bundle-reference-run');
          const cut = original.firstRawId;
          location = { start: applyCounts(base.prefix(cut), withdrawn.prefix(cut), inserted.prefix(cut, true)), live: original };
        }
        locations.set(path, location);
      }
      const coordinate = referenceCoordinate(base.batchSize, totals, location.start, location.live, located);
      requirePatch(coordinate, 'missing-bundle-reference-coordinate');
      const result = { phase, coordinate };
      ranks.set(id, result);
      return result;
    },
  };
}

/** Look up positive raw storage IDs on an attached overlay with its immutable base attached as `base`. */
export function openBundleReferenceOrder(db: SqliteDatabase, batchSize: number, alias: OrderAlias): BundleReferenceRanks | undefined {
  const base = openBaseReferenceOrder(db, batchSize);
  if (!base) return undefined;
  const storage = openOrderStorage(db, base, alias);
  return storage.receipt ? rankLookup(base, storage) : undefined;
}

/**
 * Use positions from the authorized source scan. `movedPaths` contains the verified
 * order-only moves. After excluding them and bundle changes, all surviving paths
 * must be in predecessor order. A Git-index promotion can move an unchanged file.
 */
export function bundleCoordinates(
  db: SqliteDatabase, bundles: ReferenceBundlePatch, sourcePositions: ReadonlyMap<string, number>, batchSize: number,
  movedPaths: ReadonlySet<string> = new Set(),
): BundleReferenceOrderPlan {
  const base = openBaseReferenceOrder(db, batchSize);
  requirePatch(base, 'missing-bundle-reference-order');
  return planBundleOrder(base, openOrderStorage(db, base, 'prior_overlay'), bundles, sourcePositions, movedPaths);
}

/** Seed a new full replay. New raw storage IDs and their producer IDs must already be normalized. */
export function seedBundleOrder(
  db: SqliteDatabase, bundles: ReferenceBundlePatch, sourcePositions: ReadonlyMap<string, number>, batchSize: number,
  movedPaths: ReadonlySet<string> = new Set(),
): BundleReferenceOrderPatch {
  const base = openBaseReferenceOrder(db, batchSize);
  requirePatch(base, 'missing-bundle-reference-order');
  return planBundleOrder(base, openOrderStorage(db, base), bundles, sourcePositions, movedPaths).orderPatch;
}

function planBundleOrder(
  base: BaseReferenceOrder, storage: OrderStorage, bundles: ReferenceBundlePatch,
  sourcePositions: ReadonlyMap<string, number>, movedPaths: ReadonlySet<string>,
): BundleReferenceOrderPlan {
  const { files, occurrences, withdrawn, inserted, withdrawnRows, insertedRows, work } = storage;
  const sourcePosition = (path: string) => {
    const position = sourcePositions.get(path);
    requirePatch(position !== undefined && Number.isSafeInteger(position) && position >= 0, 'missing-bundle-source-position');
    return position;
  };
  const touched = new Map<string, OrderFile>();
  let handledWithdrawals = 0;
  const expectedInsertions = new Set(bundles.inserted.map(ref => ref.id));
  requirePatch(expectedInsertions.size === bundles.inserted.length, 'duplicate-bundle-reference-id');
  for (const { path, before, after } of bundles.changes) {
    requirePatch(!touched.has(path), 'duplicate-reference-bundle-change');
    const old = files.get(path);
    const original = base.file(path);
    const previous = old ?? original;
    let previousPrerequisites = 0;
    requirePatch(before.length === (previous?.raw ?? 0), 'wrong-predecessor-bundle-reference-counts');
    for (const [rawOffset, ref] of before.entries()) {
      requirePatch(ref.file_path === path && bundles.withdrawn.has(ref.id), 'wrong-withdrawn-bundle-reference');
      const phaseOffset = phase === 'prerequisite' ? previousPrerequisites++ : rawOffset - previousPrerequisites;
      handledWithdrawals++;
      if (ref.id <= base.totals.raw) {
        requirePatch(!old?.replaced && original && ref.id === original.firstRawId + rawOffset,
          'wrong-withdrawn-base-reference');
      } else {
        const occurrence = occurrences.get(ref.id);
        requirePatch(occurrence && occurrence.path === path && occurrence.rawOffset === rawOffset &&
          occurrence.phase === phase && occurrence.phaseOffset === phaseOffset, 'wrong-withdrawn-overlay-reference');
        occurrences.set(ref.id, undefined);
      }
    }
    requirePatch(previousPrerequisites === (previous?.prerequisite ?? 0), 'wrong-predecessor-bundle-reference-counts');
    let prerequisite = 0;
    let dependent = 0;
    for (const [rawOffset, ref] of after.entries()) {
      requirePatch(ref.file_path === path && ref.id > base.totals.raw && Number.isSafeInteger(ref.id) &&
        ref.id <= bundles.highWaterMark && !bundles.withdrawn.has(ref.id) && !occurrences.get(ref.id) &&
        expectedInsertions.delete(ref.id), 'invalid-inserted-bundle-reference');
      const phase = Object.hasOwn(prerequisiteKinds, ref.reference_kind) ? 'prerequisite' : 'dependent';
      const phaseOffset = phase === 'prerequisite' ? prerequisite++ : dependent++;
      occurrences.set(ref.id, { id: ref.id, path, rawOffset, phase, phaseOffset });
    }
    const run = { path, raw: after.length, prerequisite, replaced: 1 } as const;
    touched.set(path, run);
  }
  requirePatch(handledWithdrawals === bundles.withdrawn.size && !expectedInsertions.size,
    'incomplete-bundle-reference-replacements');
  for (const path of movedPaths) {
    if (touched.has(path)) continue;
    const old = files.get(path);
    const counts = old ?? base.file(path);
    if (counts?.raw) touched.set(path, { path, raw: counts.raw, prerequisite: counts.prerequisite, replaced: old?.replaced ?? 0 });
  }

  // Remove all changed placements first. Searches within the remaining trees
  // then see the same relative order in the previous and current source scans.
  for (const [path, run] of touched) {
    const old = files.get(path);
    const original = base.file(path);
    if (old?.raw) inserted.remove(path);
    if (original && !old) {
      withdrawn.insert({ path, raw: original.raw, prerequisite: original.prerequisite, cut: original.firstRawId },
        node => original.firstRawId - node.cut);
    }
    files.set(path, run.raw || original ? run : undefined);
  }
  const retained = base.totals.raw - withdrawn.totals().raw;
  requirePatch(retained >= 0, 'invalid-retained-bundle-reference-count');
  const end = base.totals.raw + 1;
  const retainedFileAt = (offset: number) => {
    work.baseFileSeeks++;
    const file = base.fileAt(withdrawn.retainedRawId(offset));
    requirePatch(file && !files.get(file.path), 'missing-retained-bundle-source-run');
    return file;
  };
  for (const run of touched.values()) {
    if (!run.raw) continue;
    const position = sourcePosition(run.path);
    let lo = 0;
    let hi = retained;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (sourcePosition(retainedFileAt(mid).path) >= position) hi = mid;
      else lo = mid + 1;
    }
    const baseNext = lo < retained ? retainedFileAt(lo) : undefined;
    const basePrevious = lo > 0 ? retainedFileAt(lo - 1) : undefined;
    requirePatch((!baseNext || sourcePosition(baseNext.path) > position && withdrawn.retainedRawId(lo) === baseNext.firstRawId) &&
      (!basePrevious || sourcePosition(basePrevious.path) < position), 'unproved-retained-bundle-order');
    const { previous, next } = inserted.findBoundary(node => position - sourcePosition(node.path));
    const cut = Math.min(baseNext?.firstRawId ?? end, next?.cut ?? end);
    requirePatch((!basePrevious || cut > basePrevious.firstRawId) &&
      (!previous || previous.cut <= cut && sourcePosition(previous.path) < position) &&
      (!next || sourcePosition(next.path) > position), 'unproved-inserted-bundle-order');
    inserted.insert({ path: run.path, raw: run.raw, prerequisite: run.prerequisite, cut },
      node => cut - node.cut || position - sourcePosition(node.path));
  }

  const lookup = rankLookup(base, storage);
  const after: OrderReceipt = { version: 1, baseRaw: base.totals.raw, basePrerequisite: base.totals.prerequisite,
    batchSize: base.batchSize, withdrawn: withdrawn.root, inserted: inserted.root };
  if (!sameRow(storage.receipt, after)) work.indexRowsWritten++;
  const orderPatch: BundleReferenceOrderPatch = { before: storage.receipt, after, files: files.changes,
    withdrawn: withdrawnRows.changes, inserted: insertedRows.changes, occurrences: occurrences.changes };
  return { ...lookup, orderPatch, work };
}

/** Apply these row changes inside the candidate publication transaction. */
export function publishBundleOrder(db: SqliteDatabase, patch: BundleReferenceOrderPatch): void {
  db.exec(`CREATE TABLE IF NOT EXISTS main.${FILES} (
    path TEXT PRIMARY KEY, raw INTEGER NOT NULL, prerequisite INTEGER NOT NULL, replaced INTEGER NOT NULL CHECK (replaced IN (0, 1))
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS main.${NODES} (
    kind TEXT NOT NULL CHECK (kind IN ('withdrawn', 'inserted')), path TEXT NOT NULL, cut INTEGER NOT NULL,
    raw INTEGER NOT NULL, prerequisite INTEGER NOT NULL, left TEXT, right TEXT, parent TEXT, height INTEGER NOT NULL,
    subtreeRaw INTEGER NOT NULL, subtreePrerequisite INTEGER NOT NULL, PRIMARY KEY (kind, path)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS main.${OCCURRENCES} (
    id INTEGER PRIMARY KEY, path TEXT NOT NULL, rawOffset INTEGER NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('prerequisite', 'dependent')),
    phaseOffset INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS main.${RECEIPT} (
    version INTEGER PRIMARY KEY CHECK (version = 1), baseRaw INTEGER NOT NULL, basePrerequisite INTEGER NOT NULL,
    batchSize INTEGER NOT NULL, withdrawn TEXT, inserted TEXT
  );`);
  const receipt = db.prepare(`SELECT * FROM main.${RECEIPT} WHERE version = 1`).get() as OrderReceipt | undefined;
  requirePatch(sameRow(receipt, patch.before), 'changed-bundle-order-predecessor');
  const apply = <Key extends string | number, Row>(
    table: string, fields: string, keyColumn: string, changes: ReadonlyMap<Key, RowChange<Row>>, kind?: TreeKind,
  ) => {
    if (!changes.size) return;
    const columns = fields.split(', ') as (keyof Row & string)[];
    const scope = kind === undefined ? `${keyColumn} = ?` : `kind = ? AND ${keyColumn} = ?`;
    const read = db.prepare(`SELECT ${fields} FROM main.${table} WHERE ${scope}`);
    const remove = db.prepare(`DELETE FROM main.${table} WHERE ${scope}`);
    const put = db.prepare(`INSERT OR REPLACE INTO main.${table} (${kind === undefined ? '' : 'kind, '}${fields})
      VALUES (${kind === undefined ? '' : '?, '}${columns.map(() => '?').join(', ')})`);
    for (const [key, { before, after }] of changes) {
      const args = kind === undefined ? [key] : [kind, key];
      requirePatch(sameRow(read.get(...args) as Row | undefined, before), 'changed-bundle-order-row');
      if (after) put.run(...(kind === undefined ? [] : [kind]), ...columns.map(column => after[column]));
      else remove.run(...args);
    }
  };
  apply(FILES, 'path, raw, prerequisite, replaced', 'path', patch.files);
  const nodeFields = 'path, cut, raw, prerequisite, left, right, parent, height, subtreeRaw, subtreePrerequisite';
  apply(NODES, nodeFields, 'path', patch.withdrawn, 'withdrawn');
  apply(NODES, nodeFields, 'path', patch.inserted, 'inserted');
  apply(OCCURRENCES, 'id, path, rawOffset, phase, phaseOffset', 'id', patch.occurrences);
  if (!sameRow(patch.before, patch.after)) {
    const { version, baseRaw, basePrerequisite, batchSize, withdrawn, inserted } = patch.after;
    db.prepare(`INSERT OR REPLACE INTO main.${RECEIPT} VALUES (?, ?, ?, ?, ?, ?)`)
      .run(version, baseRaw, basePrerequisite, batchSize, withdrawn, inserted);
  }
}
