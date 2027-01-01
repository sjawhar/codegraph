import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { shiftedPrerequisiteSpans, type PrerequisiteOrdinalSpan } from './replay-hierarchy-cut-ranges';
import type { HierarchyCutRange } from './replay-hierarchy-visibility';
import { requirePatch } from './replay-patch-proof';
import { requireIntact } from './replay-refusals';
import type { RawReference, ReferenceBundlePatch } from './replay-reference-bundles';
import {
  isFrameworkReferenceCoordinate, lowerBound, openBaseReferenceOrder, referenceCoordinate, ReferenceOrderTree,
  type BaseReferenceFile, type BaseReferenceOccurrence, type BaseReferenceOrder, type ReferenceCounts, type ReferenceOrderNode,
  type ReferenceOrderTotals, type ReplayReferenceCoordinate,
} from './replay-reference-order';
import type { ReferencePhase } from './resolution-producers';

const FILES = 'overlay_reference_order_files';
const NODES = 'overlay_reference_order_nodes';
const OCCURRENCES = 'overlay_reference_order_occurrences';
const RECEIPT = 'overlay_reference_order_receipt';
export const BUNDLE_REFERENCE_ORDER_TABLES = [FILES, NODES, OCCURRENCES, RECEIPT] as const;
const LEGACY_FILE_COUNTS = 'overlay_reference_file_counts';
// Source paths are project-relative. The leading slash reserves these keys
// for the one-occurrence runs emitted after ordinary source extraction.
export const FRAMEWORK_REFERENCE_ORDER_PREFIX = '/react-reference/';
const FRAMEWORK_PREFIX = FRAMEWORK_REFERENCE_ORDER_PREFIX;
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
  baseFrameworkSeeks: number;
  cutAllocationSeeks: number;
  cutOffsetProbes: number;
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
  prerequisiteCutRanges(): IterableIterator<HierarchyCutRange>;
}

export interface FrameworkReferenceRankDelta {
  readonly withdrawn: readonly { id: number; coordinate: string }[];
  readonly inserted: readonly { row: RawReference; coordinate: string }[];
}

interface OrderView {
  readonly files: Pick<OrderRows<string, OrderFile>, 'get'>;
  readonly occurrences: Pick<OrderRows<number, OrderOccurrence>, 'get'>;
  readonly withdrawn: ReferenceOrderTree;
  readonly inserted: ReferenceOrderTree;
  readonly withdrawnRows: Pick<OrderRows<string, ReferenceOrderNode>, 'get'>;
  readonly insertedRows: Pick<OrderRows<string, ReferenceOrderNode>, 'get'>;
  readonly work: BundleReferenceOrderWork;
}

interface OrderStorage extends OrderView {
  readonly receipt: OrderReceipt | undefined;
  readonly files: OrderRows<string, OrderFile>;
  readonly occurrences: OrderRows<number, OrderOccurrence>;
  readonly withdrawnRows: OrderRows<string, ReferenceOrderNode>;
  readonly insertedRows: OrderRows<string, ReferenceOrderNode>;
}

class OrderRows<Key extends number | string, Row> {
  private readonly cache = new Map<Key, Row | undefined>();
  readonly changes = new Map<Key, RowChange<Row>>();

  constructor(private readonly read: (key: Key) => Row | undefined, private readonly work: BundleReferenceOrderWork) {}

  get(key: Key): Row | undefined {
    const change = this.changes.get(key);
    return change ? change.after : this.original(key);
  }

  original(key: Key): Row | undefined {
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

function previousOrderView(storage: OrderStorage): OrderView {
  function original<Key extends number | string, Row>(rows: OrderRows<Key, Row>) {
    return { get: (key: Key) => rows.original(key) };
  }
  const insertedRows = original(storage.insertedRows);
  const withdrawnRows = original(storage.withdrawnRows);
  // No code writes to the predecessor's order: a write here is a defect, not a refusal.
  const rejectWrite = (): never => { throw new Error('A write reached the read-only predecessor reference order'); };
  return {
    files: original(storage.files), occurrences: original(storage.occurrences), work: storage.work,
    insertedRows, withdrawnRows,
    inserted: new ReferenceOrderTree(storage.receipt?.inserted ?? null, insertedRows.get, rejectWrite),
    withdrawn: new ReferenceOrderTree(storage.receipt?.withdrawn ?? null, withdrawnRows.get, rejectWrite),
  };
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
    requireIntact(BUNDLE_REFERENCE_ORDER_TABLES.every(name => table.get(name)), 'incomplete-bundle-reference-order');
    receipt = db.prepare(`SELECT * FROM ${alias}.${RECEIPT} WHERE version = 1`).get() as OrderReceipt | undefined;
    requireIntact(receipt?.version === 1 && receipt.baseRaw === base.totals.raw &&
      receipt.basePrerequisite === base.totals.prerequisite && receipt.batchSize === base.batchSize,
    'incompatible-bundle-reference-order');
  } else if (table) {
    const nonempty = (name: string) => table.get(name) && db.prepare(`SELECT 1 FROM ${alias}.${name} LIMIT 1`).get();
    requirePatch(BUNDLE_REFERENCE_ORDER_TABLES.every(name => !table.get(name)) &&
      !nonempty(LEGACY_FILE_COUNTS) && !nonempty('raw_unresolved_refs') && !nonempty('mask_path'),
    'missing-predecessor-bundle-reference-order');
  }
  const work: BundleReferenceOrderWork = { indexRowsRead: Number(hasReceipt), indexRowsWritten: 0,
    baseFileSeeks: 0, baseFrameworkSeeks: 0, cutAllocationSeeks: 0, cutOffsetProbes: 0 };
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

interface FileLocation {
  readonly start: ReferenceOrderTotals;
  readonly live: ReferenceCounts;
}

interface BundleRankView extends BundleReferenceRanks {
  fileLocation(path: string): FileLocation | undefined;
}

function rankLookup(base: BaseReferenceOrder, storage: OrderView): BundleRankView {
  const { files, occurrences, withdrawn, inserted, withdrawnRows, insertedRows } = storage;
  const totals = applyCounts(base.totals, withdrawn.totals(), inserted.totals());
  const locations = new Map<string, FileLocation>();
  const ranks = new Map<number, { phase: ReferencePhase; coordinate: ReplayReferenceCoordinate }>();
  function fileLocation(path: string): FileLocation | undefined {
    const cached = locations.get(path);
    if (cached) return cached;
    const replacement = files.get(path);
    let location: FileLocation;
    if (replacement) {
      if (!replacement.raw) return;
      const run = insertedRows.get(path);
      const before = inserted.prefixAtPath(path);
      requirePatch(run && before && run.raw === replacement.raw && run.prerequisite === replacement.prerequisite,
        'missing-inserted-bundle-reference-run');
      location = { start: applyCounts(base.prefix(run.cut), withdrawn.prefix(run.cut), before), live: run };
    } else {
      const original = base.file(path);
      if (!original) return;
      const cut = original.firstRawId;
      location = { start: applyCounts(base.prefix(cut), withdrawn.prefix(cut), inserted.prefix(cut, true)), live: original };
    }
    locations.set(path, location);
    return location;
  }
  return {
    totals, fileLocation,
    coordinate(id: RawReference['id']) {
      const cached = ranks.get(id);
      if (cached) return cached;
      const fromBase = id <= base.totals.raw;
      if (fromBase && id > base.extractionRaw) {
        storage.work.baseFrameworkSeeks++;
        const ref = base.framework(id);
        requirePatch(ref && !withdrawnRows.get(FRAMEWORK_PREFIX + ref.coordinate) && !files.get(FRAMEWORK_PREFIX + ref.coordinate),
          'withdrawn-framework-reference-coordinate');
        const start = applyCounts(base.prefix(id), withdrawn.prefix(id), inserted.prefix(id, true));
        const coordinate = referenceCoordinate(base.batchSize, totals, start, { raw: 1, prerequisite: 0 },
          { rawOffset: 0, phase: ref.phase, phaseOffset: 0 });
        requirePatch(coordinate, 'missing-framework-reference-coordinate');
        const result = { phase: ref.phase, coordinate };
        ranks.set(id, result);
        return result;
      }
      const located = fromBase ? base.occurrence(id) : occurrences.get(id);
      requirePatch(located, 'missing-bundle-reference-coordinate');
      const { path, phase } = located;
      requirePatch(phase === 'prerequisite' || phase === 'dependent', 'invalid-bundle-reference-phase');
      const replacement = files.get(path);
      requirePatch(fromBase ? !replacement?.replaced : replacement?.replaced === 1, 'withdrawn-bundle-reference-coordinate');
      const location = fileLocation(path);
      requirePatch(location, 'missing-retained-bundle-reference-run');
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
  frameworkDelta: FrameworkReferenceRankDelta | undefined = bundles.framework,
): BundleReferenceOrderPlan {
  const base = openBaseReferenceOrder(db, batchSize);
  // Undefined only when the base's schedule receipt is unreadable (the receipt the R2 check reads).
  requireIntact(base, 'missing-base-dependency-schedule');
  return planBundleOrder(db, base, openOrderStorage(db, base, 'prior_overlay'), bundles, sourcePositions, movedPaths, frameworkDelta);
}

/** Seed a new full replay. New raw storage IDs and their producer IDs must already be normalized. */
export function seedBundleOrder(
  db: SqliteDatabase, bundles: ReferenceBundlePatch, sourcePositions: ReadonlyMap<string, number>, batchSize: number,
  movedPaths: ReadonlySet<string> = new Set(),
  frameworkDelta: FrameworkReferenceRankDelta | undefined = bundles.framework,
): BundleReferenceOrderPatch {
  const base = openBaseReferenceOrder(db, batchSize);
  // The only caller (prepareInitialReferenceOrder) returned before when the schedule receipt is unreadable.
  if (!base) throw new Error('A seeded bundle order has no base dependency schedule');
  return planBundleOrder(db, base, openOrderStorage(db, base), bundles, sourcePositions, movedPaths, frameworkDelta).orderPatch;
}

function planBundleOrder(
  db: SqliteDatabase, base: BaseReferenceOrder, storage: OrderStorage, bundles: ReferenceBundlePatch,
  sourcePositions: ReadonlyMap<string, number>, movedPaths: ReadonlySet<string>,
  frameworkDelta: FrameworkReferenceRankDelta | undefined,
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
  // This sync's framework reconcile wrote every framework insertion into the bundle insertions
  // (invariant, review M3).
  for (const { row } of bundles.framework?.inserted ?? []) {
    if (!expectedInsertions.delete(row.id)) throw new Error(`Framework reference ${row.id} is not a bundle insertion`);
  }
  for (const { path, before, after } of bundles.changes) {
    requirePatch(!touched.has(path), 'duplicate-reference-bundle-change');
    requirePatch(!path.startsWith(FRAMEWORK_PREFIX), 'unexpected-framework-reference-bundle');
    const old = files.get(path);
    const original = base.file(path);
    const previous = old ?? original;
    let previousPrerequisites = 0;
    requirePatch(before.length === (previous?.raw ?? 0), 'wrong-predecessor-bundle-reference-counts');
    for (const [rawOffset, ref] of before.entries()) {
      requirePatch(ref.file_path === path && bundles.withdrawn.has(ref.id), 'wrong-withdrawn-bundle-reference');
      const phase = Object.hasOwn(prerequisiteKinds, ref.reference_kind) ? 'prerequisite' : 'dependent';
      const phaseOffset = phase === 'prerequisite' ? previousPrerequisites++ : rawOffset - previousPrerequisites;
      handledWithdrawals++;
      if (ref.id <= base.extractionRaw) {
        requirePatch(!old?.replaced && original && ref.id === original.firstRawId + rawOffset,
          'wrong-withdrawn-base-reference');
      } else {
        requirePatch(ref.id > base.totals.raw, 'unexpected-framework-reference-withdrawal');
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
  requirePatch(handledWithdrawals + (bundles.framework?.withdrawn.length ?? 0) === bundles.withdrawn.size &&
    !expectedInsertions.size, 'incomplete-bundle-reference-replacements');
  for (const path of movedPaths) {
    requirePatch(!path.startsWith(FRAMEWORK_PREFIX), 'unexpected-framework-reference-move');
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
  const end = base.extractionRaw + 1;
  const retained = base.extractionRaw - withdrawn.prefix(end).raw;
  requirePatch(retained >= 0, 'invalid-retained-bundle-reference-count');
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
    const comparePosition = (node: { path: string }) => node.path.startsWith(FRAMEWORK_PREFIX) ? -1 : position - sourcePosition(node.path);
    const { previous, next } = inserted.findBoundary(comparePosition);
    const cut = Math.min(baseNext?.firstRawId ?? end, next?.cut ?? end);
    requirePatch((!basePrevious || cut > basePrevious.firstRawId) &&
      (!previous || previous.cut <= cut && comparePosition(previous) > 0) &&
      (!next || comparePosition(next) < 0), 'unproved-inserted-bundle-order');
    inserted.insert({ path: run.path, raw: run.raw, prerequisite: run.prerequisite, cut },
      node => cut - node.cut || comparePosition(node));
  }
  if (frameworkDelta) applyFrameworkReferenceRanks(base, storage, bundles, frameworkDelta);

  const lookup = rankLookup(base, storage);
  const after: OrderReceipt = { version: 1, baseRaw: base.totals.raw, basePrerequisite: base.totals.prerequisite,
    batchSize: base.batchSize, withdrawn: withdrawn.root, inserted: inserted.root };
  if (!sameRow(storage.receipt, after)) work.indexRowsWritten++;
  const orderPatch: BundleReferenceOrderPatch = { before: storage.receipt, after, files: files.changes,
    withdrawn: withdrawnRows.changes, inserted: insertedRows.changes, occurrences: occurrences.changes };
  return {
    totals: lookup.totals, coordinate: lookup.coordinate, orderPatch, work,
    prerequisiteCutRanges: () => planPrerequisiteCutRanges(db, base, storage, lookup, touched.keys(), bundles, movedPaths),
  };
}

interface StoredPrerequisiteFile extends PrerequisiteOrdinalSpan {
  readonly path: string;
  readonly raw: number;
  readonly firstRawId: number;
  readonly overlay: boolean;
}

function* planPrerequisiteCutRanges(db: SqliteDatabase, base: BaseReferenceOrder, storage: OrderStorage,
  fresh: BundleRankView, touched: Iterable<string>, bundles: ReferenceBundlePatch,
  movedPaths: ReadonlySet<string>): IterableIterator<HierarchyCutRange> {
  const previous = previousOrderView(storage);
  const oldRanks = rankLookup(base, previous);
  const oldFiles = new Map<string, PrerequisiteOrdinalSpan>();
  const freshFiles = new Map<string, PrerequisiteOrdinalSpan>();
  for (const path of touched) {
    const before = oldRanks.fileLocation(path);
    if (before?.live.prerequisite) {
      const start = before.start.prerequisite;
      oldFiles.set(path, { start, end: start + before.live.prerequisite });
    }
    const after = fresh.fileLocation(path);
    if (after?.live.prerequisite) {
      const start = after.start.prerequisite;
      freshFiles.set(path, { start, end: start + after.live.prerequisite });
    }
  }
  if (!oldFiles.size && !freshFiles.size) return;
  const replaced = new Set(bundles.changes.map(change => change.path));
  const retainedMoves = new Set([...movedPaths].filter(path => !replaced.has(path)));
  const spans = shiftedPrerequisiteSpans({ total: oldRanks.totals.prerequisite, files: oldFiles },
    { total: fresh.totals.prerequisite, files: freshFiles }, retainedMoves, base.batchSize);
  yield* storedPrerequisiteRanges(db, base, previous, oldRanks, spans);
}

function* storedPrerequisiteRanges(db: SqliteDatabase, base: BaseReferenceOrder, previous: OrderView,
  ranks: BundleRankView, spans: Iterable<PrerequisiteOrdinalSpan>): IterableIterator<HierarchyCutRange> {
  const endOfBase = base.extractionRaw + 1;
  const retainedBase = base.extractionRaw - previous.withdrawn.prefix(endOfBase).raw;
  const retainedFileAt = (offset: number) => {
    previous.work.baseFileSeeks++;
    const file = base.fileAt(previous.withdrawn.retainedRawId(offset));
    requireIntact(file && !previous.files.get(file.path), 'damaged-predecessor-reference-order');
    return file;
  };
  const retainedRank = (file: BaseReferenceFile) => {
    const location = ranks.fileLocation(file.path);
    requireIntact(location, 'damaged-predecessor-reference-order');
    return location.start.prerequisite;
  };
  let overlayAllocation: SqliteStatement | undefined;
  let lastFile: StoredPrerequisiteFile | undefined;
  function fileAtOrdinal(ordinal: number): StoredPrerequisiteFile {
    if (lastFile && ordinal >= lastFile.start && ordinal < lastFile.end) return lastFile;
    // Find the first retained base file ending past this rank. If its start
    // is already past the rank, an inserted run between base files owns it.
    const offset = lowerBound(0, retainedBase, index => {
      const file = retainedFileAt(index);
      return retainedRank(file) + file.prerequisite > ordinal;
    });
    const next = offset < retainedBase ? retainedFileAt(offset) : undefined;
    if (next) {
      const start = retainedRank(next);
      if (start <= ordinal) {
        return lastFile = { path: next.path, start, end: start + next.prerequisite, raw: next.raw,
          firstRawId: next.firstRawId, overlay: false };
      }
    }
    const cut = next?.firstRawId ?? endOfBase;
    const precedingBase = base.prefix(cut).prerequisite - previous.withdrawn.prefix(cut).prerequisite;
    const run = previous.inserted.prerequisiteFileAt(ordinal - precedingBase);
    requirePatch(run, 'missing-predecessor-inserted-prerequisite-run');
    const location = ranks.fileLocation(run.path);
    requirePatch(location && ordinal >= location.start.prerequisite &&
      ordinal - location.start.prerequisite < location.live.prerequisite, 'wrong-predecessor-inserted-prerequisite-run');
    const overlay = previous.files.get(run.path)?.replaced === 1;
    let firstRawId: number;
    if (overlay) {
      overlayAllocation ??= db.prepare(`SELECT unresolved_refs_after + 1 AS first, unresolved_refs_through AS last
        FROM prior_overlay.${EXTRACTION_RECEIPT} WHERE path = ?`);
      previous.work.cutAllocationSeeks++;
      const allocation = overlayAllocation.get(run.path);
      requireIntact(allocation && Number.isSafeInteger(allocation.first) && Number.isSafeInteger(allocation.last) &&
        allocation.first > base.totals.raw && allocation.last - allocation.first + 1 === run.raw,
      'damaged-predecessor-reference-order');
      firstRawId = allocation.first;
    } else {
      const original = base.file(run.path);
      requireIntact(original && original.raw === run.raw, 'damaged-predecessor-reference-order');
      firstRawId = original.firstRawId;
    }
    const start = location.start.prerequisite;
    return lastFile = { path: run.path, start, end: start + run.prerequisite, raw: run.raw, firstRawId, overlay };
  }

  function rawAtOrdinal(file: StoredPrerequisiteFile, ordinal: number): number {
    const local = ordinal - file.start;
    if (file.raw === file.end - file.start) return file.firstRawId + local;
    const rawOffset = lowerBound(0, file.raw, offset => {
      const after = offset + 1;
      if (after === file.raw) return true;
      previous.work.cutOffsetProbes++;
      const id = file.firstRawId + after;
      if (!file.overlay) return base.prefix(id).prerequisite - base.prefix(file.firstRawId).prerequisite > local;
      const occurrence = previous.occurrences.get(id);
      requireIntact(occurrence?.path === file.path && occurrence.rawOffset === after, 'damaged-predecessor-reference-order');
      // A dependent offset counts the other phase among the preceding slots.
      const count = occurrence.phase === 'prerequisite' ? occurrence.phaseOffset : after - occurrence.phaseOffset;
      return count > local;
    });
    requireIntact(rawOffset < file.raw, 'damaged-predecessor-reference-order');
    return file.firstRawId + rawOffset;
  }

  for (const span of spans) {
    let start = span.start;
    while (start < span.end) {
      const file = fileAtOrdinal(start);
      const end = Math.min(file.end, span.end);
      const firstRawId = rawAtOrdinal(file, start);
      yield { firstRawId, lastRawId: start + 1 === end ? firstRawId : rawAtOrdinal(file, end - 1) };
      start = end;
    }
  }
}

function applyFrameworkReferenceRanks(
  base: BaseReferenceOrder, storage: OrderStorage, bundles: ReferenceBundlePatch, delta: FrameworkReferenceRankDelta,
): void {
  const { occurrences, files, inserted, withdrawn, withdrawnRows, work } = storage;
  const retired = new Set<number>();
  const locate = (id: number) => {
    if (id <= base.extractionRaw || id > base.totals.raw) return;
    work.baseFrameworkSeeks++;
    const ref = base.framework(id);
    // base.framework returns the sealed posting for an ID in the suffix, or throws first.
    if (!ref) throw new Error('A sealed framework reference ID has no base posting');
    return ref;
  };
  // The delta is this sync's framework reconcile (`bundles.framework`): an id or coordinate outside
  // its own bookkeeping is a defect (invariant, review M3).
  for (const { id, coordinate } of delta.withdrawn) {
    if (!(Number.isSafeInteger(id) && id > base.extractionRaw && isFrameworkReferenceCoordinate(coordinate) &&
      !retired.has(id) && bundles.withdrawn.has(id) === Boolean(bundles.framework))) {
      throw new Error(`Invalid withdrawn framework reference ${id}`);
    }
    retired.add(id);
    const path = FRAMEWORK_PREFIX + coordinate;
    if (id <= base.totals.raw) {
      const ref = locate(id);
      requirePatch(ref?.coordinate === coordinate && !files.get(path) && !withdrawnRows.get(path), 'wrong-base-framework-reference');
      withdrawn.insert({ path, cut: id, raw: 1, prerequisite: 0 }, node => id - node.cut);
    } else {
      const ref = occurrences.get(id);
      requirePatch(ref?.path === path && files.get(path)?.raw === 1, 'wrong-overlay-framework-reference');
      occurrences.set(id, undefined);
      files.set(path, undefined);
      inserted.remove(path);
    }
  }
  for (const { row, coordinate } of delta.inserted) {
    const { id } = row;
    const path = FRAMEWORK_PREFIX + coordinate;
    if (!(Number.isSafeInteger(id) && id > base.totals.raw && id <= bundles.highWaterMark &&
      row.reference_kind === 'references' && isFrameworkReferenceCoordinate(coordinate) &&
      !occurrences.get(id) && !files.get(path) && !retired.has(id) && !bundles.withdrawn.has(id))) {
      throw new Error(`Invalid inserted framework reference ${id}`);
    }

    // The immutable suffix is already in binary coordinate order. It can be
    // searched even through withdrawn IDs, since a cut always uses base IDs.
    let lo = base.extractionRaw + 1;
    let hi = base.totals.raw + 1;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      const ref = locate(mid)!;
      if (ref.coordinate < coordinate) lo = mid + 1;
      else hi = mid;
    }
    const before = locate(lo - 1);
    const next = locate(lo);
    requirePatch((!before || before.coordinate < coordinate) && (!next || next.coordinate >= coordinate),
      'unproved-framework-reference-cut');
    requirePatch(next?.coordinate !== coordinate || withdrawnRows.get(path)?.cut === lo, 'duplicate-base-framework-coordinate');
    files.set(path, { path, raw: 1, prerequisite: 0, replaced: 1 });
    occurrences.set(id, { id, path, phase: 'dependent', rawOffset: 0, phaseOffset: 0 });
    inserted.insert({ path, cut: lo, raw: 1, prerequisite: 0 }, node =>
      lo - node.cut || (!node.path.startsWith(FRAMEWORK_PREFIX) || node.path < path ? 1 : -1));
  }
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
