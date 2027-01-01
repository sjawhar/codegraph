import type { SqliteDatabase } from '../db/sqlite-adapter';
import { DEPENDENCY_BATCHES, DEPENDENCY_FILES, readBaseDependencySchedule } from './replay-base-schedule';
import { EditShapeRefusal } from './edit-shape-exit';
import { requireIntact } from './replay-refusals';
import { DEPENDENCY_POSTINGS, dependencyReceipt } from './resolution-dependencies';
import type { ReferencePhase } from './resolution-producers';

export const FRAMEWORK_REFERENCE_ORDER_POSTING = 'framework-reference-order';

export interface ReferenceCounts {
  readonly raw: number;
  readonly prerequisite: number;
}

export interface ReferenceOrderTotals extends ReferenceCounts {
  readonly dependent: number;
}

export interface BaseReferenceFile extends ReferenceCounts {
  readonly path: string;
  readonly firstRawId: number;
}

export interface ReferenceOccurrencePosition {
  readonly rawOffset: number;
  readonly phase: ReferencePhase;
  readonly phaseOffset: number;
}

export interface BaseReferenceOccurrence extends ReferenceOccurrencePosition {
  readonly path: string;
}

export interface BaseFrameworkReference {
  readonly id: number;
  readonly ownerId: string;
  readonly path: string;
  readonly coordinate: string;
  readonly phase: 'dependent';
}

export interface BaseReferenceOrder {
  readonly totals: ReferenceOrderTotals;
  /** Dense extraction IDs precede the post-extract suffix in the sealed schedule. */
  readonly extractionRaw: number;
  readonly batchSize: number;
  /** Zero-reference files have no run in the sealed schedule. */
  file(path: string): BaseReferenceFile | undefined;
  fileAt(rawId: number): BaseReferenceFile | undefined;
  /** Counts strictly before the physical raw ID. The end sentinel is totals.raw + 1. */
  prefix(rawId: number): ReferenceOrderTotals;
  occurrence(rawId: number): BaseReferenceOccurrence | undefined;
  framework(rawId: number): BaseFrameworkReference | undefined;
  frameworkAt(ownerId: string, coordinate: string): BaseFrameworkReference | undefined;
  frameworkByOwner(ownerId: string): readonly BaseFrameworkReference[];
}

export interface ReplayReferenceCoordinate {
  /** Fresh raw order, starting at 1. */
  readonly rawOrdinal: number;
  /** Fresh order within the phase, starting at 0. */
  readonly phaseOrdinal: number;
  /** Fresh batch number across both phases, starting at 0. */
  readonly batch: number;
  readonly phaseTotal: number;
}

export interface ReplayReferenceOrder {
  readonly totals: ReferenceOrderTotals;
  coordinate(path: string, occurrence: ReferenceOccurrencePosition): ReplayReferenceCoordinate | undefined;
}

export interface ReplayReferenceOrderOptions {
  /** Position in this snapshot's authorized extraction scan. Absent paths return undefined. */
  sourcePosition(path: string): number | undefined;
  /**
   * Optional known cut for a replacement. Use the start of the next retained
   * referenceful base file in this snapshot, or base.totals.raw + 1 at the end.
   * Undefined lets the order view seek that cut using sourcePosition.
   */
  baseBoundary?(path: string): number | undefined;
  /**
   * Live counts for every cumulative change from the sealed base. Zero counts
   * cover deletions and empty bundles. Include order-only moves with their
   * unchanged counts, so the remaining base runs are in original relative order.
   */
  readonly replacements: ReadonlyMap<string, ReferenceCounts>;
}

export class UnprovedReplayReferenceOrder extends EditShapeRefusal {}

interface SealedBatch {
  batch: number;
  phase: ReferencePhase;
  first_raw: number;
  last_raw: number;
  population: number;
}

function requireOrder(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new UnprovedReplayReferenceOrder(reason);
}

function size(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

function counts(raw: number, prerequisite: number): ReferenceOrderTotals {
  requireOrder(size(raw) && size(prerequisite) && prerequisite <= raw, 'Invalid reference order counts');
  return { raw, prerequisite, dependent: raw - prerequisite };
}

export function lowerBound(lo: number, hi: number, found: (index: number) => boolean): number {
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (found(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function baseExtractionExtent(db: SqliteDatabase, population: number): number {
  const last = db.prepare('SELECT rowid AS physical, id FROM base.raw_unresolved_refs ORDER BY rowid DESC LIMIT 1').get();
  const raw = last?.id ?? 0;
  // Invalid base extraction extent.
  requireIntact(size(raw) && raw <= population && (!last || last.physical === raw && raw > 0),
    'damaged-base-reference-schedule');
  return raw;
}

export function isFrameworkReferenceCoordinate(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[^0-9a-f]/.test(value);
}

function baseFrameworkReferences(db: SqliteDatabase, first: number, last: number) {
  if (first > last) return {
    byOwner: (_ownerId: string): readonly BaseFrameworkReference[] => [],
    byId: (_id: number): BaseFrameworkReference | undefined => undefined,
    byCoordinate: (_ownerId: string, _coordinate: string): BaseFrameworkReference | undefined => undefined,
  };
  // The same predicate as the predecessor proof's base receipt check.
  requireIntact(dependencyReceipt(db, 'base') === 'sealed', 'damaged-dependency-receipt');
  const fields = `d.producer AS id, d.key AS coordinate, d.empty, r.from_node_id AS ownerId,
    r.file_path AS path, r.reference_kind AS kind, p.phase`;
  const joins = `LEFT JOIN base.resolution_post_extract_refs r ON r.id = d.producer
    LEFT JOIN base.resolution_reference_producers p ON p.raw_id = d.producer`;
  const atId = db.prepare(`SELECT ${fields}
    FROM base.${DEPENDENCY_POSTINGS} d INDEXED BY resolution_dependency_by_producer ${joins}
    WHERE d.producer = ? AND d.kind = ? LIMIT 2`);
  const atCoordinate = db.prepare(`SELECT ${fields}
    FROM base.${DEPENDENCY_POSTINGS} d ${joins} WHERE d.kind = ? AND d.key = ? LIMIT 2`);
  const rowsByOwner = db.prepare(`SELECT d.producer AS id FROM base.${DEPENDENCY_POSTINGS} d
    CROSS JOIN base.resolution_post_extract_refs r ON r.id = d.producer AND r.from_node_id = d.key
    WHERE d.kind = 'node' AND d.key = ? AND d.producer >= ? AND d.producer <= ? ORDER BY d.producer`);
  const byId = new Map<number, BaseFrameworkReference>();
  function checked(rows: Record<string, unknown>[]): BaseFrameworkReference | undefined {
    requireIntact(rows.length <= 1, 'damaged-base-reference-schedule');
    const row = rows[0];
    if (!row) return;
    const { id, coordinate, ownerId, path, kind, phase, empty } = row;
    requireIntact(typeof id === 'number' && size(id) && id >= first && id <= last &&
      isFrameworkReferenceCoordinate(coordinate) && typeof ownerId === 'string' && typeof path === 'string' &&
      kind === 'references' && phase === 'dependent' && empty === 0, 'damaged-base-reference-schedule');
    return { id, ownerId, path, coordinate, phase };
  }
  function at(id: number): BaseFrameworkReference | undefined {
    if (id < first || id > last) return;
    const cached = byId.get(id);
    if (cached) return cached;
    const row = checked(atId.all(id, FRAMEWORK_REFERENCE_ORDER_POSTING));
    // Missing base framework reference order posting: the base seals one per framework coordinate.
    requireIntact(row, 'damaged-base-reference-schedule');
    byId.set(id, row);
    return row;
  }
  return {
    byId: at,
    byCoordinate(ownerId: string, coordinate: string): BaseFrameworkReference | undefined {
      requireOrder(isFrameworkReferenceCoordinate(coordinate), 'Invalid requested framework reference coordinate');
      const row = checked(atCoordinate.all(FRAMEWORK_REFERENCE_ORDER_POSTING, coordinate));
      requireOrder(!row || row.ownerId === ownerId, 'Wrong owner for base framework reference coordinate');
      return row;
    },
    byOwner(ownerId: string): readonly BaseFrameworkReference[] {
      return rowsByOwner.all(ownerId, first, last).map(({ id }) => {
        const row = at(id);
        requireOrder(row?.ownerId === ownerId, 'Wrong owner for base framework reference ID');
        return row;
      });
    },
  };
}

/** Seek a sealed base occurrence by its coordinate and check its React owner. */
export function seekBaseFrameworkReference(db: SqliteDatabase, ownerId: string, coordinate: string): BaseFrameworkReference | undefined {
  const receipt = readBaseDependencySchedule(db);
  if (!receipt) return;
  const first = baseExtractionExtent(db, receipt.population) + 1;
  return baseFrameworkReferences(db, first, receipt.population).byCoordinate(ownerId, coordinate);
}

/** Seek the ordinary resolution schedule using only indices already present in the sealed base. */
export function openBaseReferenceOrder(db: SqliteDatabase, batchSize: number): BaseReferenceOrder | undefined {
  const receipt = readBaseDependencySchedule(db);
  if (!receipt) return undefined;
  requireOrder(size(batchSize) && batchSize > 0 && size(receipt.population + 1), 'Invalid base reference schedule size');
  const rawTotal = receipt.population;
  const extractionRaw = baseExtractionExtent(db, rawTotal);
  const batches = `base.${DEPENDENCY_BATCHES}`;
  const last = db.prepare(`SELECT batch FROM ${batches} ORDER BY batch DESC LIMIT 1`).get() as Pick<SealedBatch, 'batch'> | undefined;
  const endBatch = (last?.batch ?? -1) + 1;
  // Invalid base batch extent.
  requireIntact(size(endBatch) && endBatch <= rawTotal && (endBatch === 0) === (rawTotal === 0), 'damaged-base-reference-schedule');
  const batchById = db.prepare(`SELECT batch, phase, first_raw, last_raw, population FROM ${batches} WHERE batch = ?`);
  const batchCache = new Map<number, SealedBatch>();
  const readBatch = (index: number): SealedBatch => {
    const cached = batchCache.get(index);
    if (cached) return cached;
    const row = batchById.get(index) as SealedBatch | undefined;
    // Invalid sealed reference batch.
    requireIntact(row && (row.phase === 'prerequisite' || row.phase === 'dependent') && size(row.first_raw) &&
      row.first_raw > 0 && size(row.last_raw) && row.last_raw <= rawTotal && size(row.population) &&
      row.population > 0 && row.population <= batchSize && row.population <= row.last_raw - row.first_raw + 1,
      'damaged-base-reference-schedule');
    batchCache.set(index, row);
    return row;
  };
  // Nonempty batches have consecutive keys, with all prerequisites first.
  const firstDependent = lowerBound(0, endBatch, i => readBatch(i).phase === 'dependent');
  const batchCountAtEnd = (row: SealedBatch) => (row.batch - (row.phase === 'dependent' ? firstDependent : 0)) * batchSize + row.population;
  const prerequisiteTotal = firstDependent ? batchCountAtEnd(readBatch(firstDependent - 1)) : 0;
  const dependentTotal = firstDependent < endBatch ? batchCountAtEnd(readBatch(endBatch - 1)) : 0;
  // Sealed reference batch geometry differs.
  requireIntact(prerequisiteTotal + dependentTotal === rawTotal, 'damaged-base-reference-schedule');
  const totals = counts(rawTotal, prerequisiteTotal);
  // Appended React references occupy the dependent suffix.
  requireIntact(prerequisiteTotal <= extractionRaw, 'damaged-base-reference-schedule');
  const framework = baseFrameworkReferences(db, extractionRaw + 1, rawTotal);

  const files = `SELECT f.path, f.first_raw AS firstRawId, c.population AS raw, c.prerequisites AS prerequisite
    FROM base.${DEPENDENCY_FILES} f LEFT JOIN base.raw_reference_file_counts c ON c.path = f.path`;
  const fileByPath = db.prepare(`${files} WHERE f.path = ?`);
  const fileByRaw = db.prepare(`${files} WHERE f.first_raw <= ? ORDER BY f.first_raw DESC LIMIT 1`);
  const fileCache = new Map<string, BaseReferenceFile | null>();
  const ensureFile = (file: BaseReferenceFile | undefined) => {
    // Invalid sealed reference file run.
    if (file) requireIntact(size(file.firstRawId) && file.firstRawId > 0 && size(file.raw) && file.raw > 0 &&
      file.firstRawId + file.raw - 1 <= extractionRaw && size(file.prerequisite) && file.prerequisite <= file.raw,
      'damaged-base-reference-schedule');
    return file;
  };
  const fileAt = (rawId: number) => {
    if (!size(rawId) || rawId === 0 || rawId > extractionRaw) return undefined;
    const file = ensureFile(fileByRaw.get(rawId));
    // Missing sealed reference file run.
    requireIntact(file && rawId - file.firstRawId < file.raw, 'damaged-base-reference-schedule');
    fileCache.set(file.path, file);
    return file;
  };

  const countTail = db.prepare(`SELECT count(*) AS raw, sum(phase = 'prerequisite') AS prerequisite
    FROM base.resolution_reference_producers WHERE raw_id > ? AND raw_id < ?`);
  const phaseByRaw = db.prepare('SELECT phase FROM base.resolution_reference_producers WHERE raw_id = ?');
  const pastBatch = (from: number, through: number, rawId: number) => {
    const next = lowerBound(from, through, i => readBatch(i).last_raw >= rawId);
    return next === from ? undefined : readBatch(next - 1);
  };
  const prefixCache = new Map<number, ReferenceOrderTotals>();
  const prefix = (rawId: number): ReferenceOrderTotals => {
    requireOrder(size(rawId) && rawId > 0 && rawId <= rawTotal + 1, 'Invalid sealed reference cut');
    const raw = rawId - 1;
    if (raw === rawTotal) return totals;
    if (raw === 0 || prerequisiteTotal === 0) return counts(raw, 0);
    if (dependentTotal === 0) return counts(raw, raw);
    const cached = prefixCache.get(rawId);
    if (cached) return cached;
    const prerequisite = pastBatch(0, firstDependent, rawId);
    const dependent = pastBatch(firstDependent, endBatch, rawId);
    const anchor = (prerequisite?.last_raw ?? 0) > (dependent?.last_raw ?? 0) ? prerequisite : dependent;
    const anchorRaw = anchor?.last_raw ?? 0;
    const anchorPrerequisite = anchor ? (anchor.phase === 'prerequisite' ? batchCountAtEnd(anchor) : anchorRaw - batchCountAtEnd(anchor)) : 0;
    // Any further complete batch of either phase would be a later anchor.
    // The remaining dense interval therefore contains at most B - 1 rows per phase.
    const tailLength = raw - anchorRaw;
    // Sealed reference prefix exceeds its batch bound.
    requireIntact(tailLength >= 0 && tailLength <= 2 * (batchSize - 1), 'damaged-base-reference-schedule');
    const tail = tailLength ? countTail.get(anchorRaw, rawId) : { raw: 0, prerequisite: 0 };
    // Missing sealed reference producer in batch tail.
    requireIntact(tail.raw === tailLength, 'damaged-base-reference-schedule');
    const result = counts(raw, anchorPrerequisite + tail.prerequisite);
    prefixCache.set(rawId, result);
    return result;
  };
  return {
    totals, extractionRaw, batchSize, prefix, fileAt, framework: framework.byId,
    frameworkAt: framework.byCoordinate, frameworkByOwner: framework.byOwner,
    file(path) {
      const cached = fileCache.get(path);
      if (cached !== undefined) return cached ?? undefined;
      const file = ensureFile(fileByPath.get(path));
      fileCache.set(path, file ?? null);
      return file;
    },
    occurrence(rawId) {
      const file = fileAt(rawId);
      if (!file) return undefined;
      const phase = phaseByRaw.get(rawId)?.phase as ReferencePhase | undefined;
      // Missing sealed reference producer.
      requireIntact(phase === 'prerequisite' || phase === 'dependent', 'damaged-base-reference-schedule');
      const rawOffset = rawId - file.firstRawId;
      const onePhase = file.prerequisite === 0 || file.prerequisite === file.raw;
      const phaseOffset = onePhase ? rawOffset : prefix(rawId)[phase] - prefix(file.firstRawId)[phase];
      return { path: file.path, rawOffset, phase, phaseOffset };
    },
  };
}

interface PositionedCounts extends ReferenceCounts {
  readonly position: number;
}

function cumulative(entries: PositionedCounts[]): PositionedCounts[] {
  let prior = -1;
  let raw = 0;
  let prerequisite = 0;
  return entries.sort((a, b) => a.position - b.position).map(entry => {
    requireOrder(entry.position > prior, 'Two reference file runs share a position');
    prior = entry.position;
    raw += entry.raw;
    prerequisite += entry.prerequisite;
    return { position: entry.position, raw, prerequisite };
  });
}

function countsBefore(entries: readonly PositionedCounts[], position: number): ReferenceCounts {
  return entries[lowerBound(0, entries.length, i => entries[i]!.position >= position) - 1] ?? { raw: 0, prerequisite: 0 };
}

/** Translate file-local occurrence positions to fresh raw and resolution coordinates. */
export function createReplayReferenceOrder(base: BaseReferenceOrder, options: ReplayReferenceOrderOptions): ReplayReferenceOrder {
  const sourcePosition = (path: string): number => {
    const position = options.sourcePosition(path);
    requireOrder(position !== undefined && size(position), `Reference file missing from extraction scan: ${path}`);
    return position;
  };
  const replacements = new Map<string, ReferenceCounts>();
  const removed: PositionedCounts[] = [];
  const added: PositionedCounts[] = [];
  for (const [path, replacement] of options.replacements) {
    const live = counts(replacement.raw, replacement.prerequisite);
    replacements.set(path, live);
    const old = base.file(path);
    if (old) removed.push({ position: old.firstRawId, raw: old.raw, prerequisite: old.prerequisite });
    if (live.raw) added.push({ position: sourcePosition(path), raw: live.raw, prerequisite: live.prerequisite });
  }
  const withdrawn = cumulative(removed);
  const inserted = cumulative(added);
  const removedTotal = countsBefore(withdrawn, Infinity);
  const addedTotal = countsBefore(inserted, Infinity);
  const retainedRaw = base.extractionRaw - removedTotal.raw;
  const totals = counts(base.totals.raw - removedTotal.raw + addedTotal.raw,
    base.totals.prerequisite - removedTotal.prerequisite + addedTotal.prerequisite);
  const end = base.extractionRaw + 1;

  // Binary search positions among retained raw rows. Withdrawn file runs are
  // holes in that sequence. Consecutive holes have the same retained position.
  const physicalRawId = (offset: number) => {
    const next = lowerBound(0, withdrawn.length, i => {
      const prior = withdrawn[i - 1]?.raw ?? 0;
      return withdrawn[i]!.position - 1 - prior > offset;
    });
    return offset + 1 + (withdrawn[next - 1]?.raw ?? 0);
  };
  const positionAt = (rawId: number) => {
    const file = base.fileAt(rawId);
    requireOrder(file && !replacements.has(file.path), 'Expected a retained reference file run');
    return sourcePosition(file.path);
  };
  const locate = (path: string, position: number): number => {
    const known = options.baseBoundary?.(path);
    if (known === undefined) {
      const offset = lowerBound(0, retainedRaw, i => positionAt(physicalRawId(i)) >= position);
      return physicalRawId(offset);
    }
    requireOrder(size(known) && known > 0 && known <= end, 'Invalid replay reference boundary');
    const offset = known - 1 - countsBefore(withdrawn, known).raw;
    requireOrder(offset >= 0 && offset <= retainedRaw && physicalRawId(offset) === known &&
      (known === end || base.fileAt(known)?.firstRawId === known && positionAt(known) > position) &&
      (offset === 0 || positionAt(physicalRawId(offset - 1)) < position), 'Replay reference boundary disagrees with extraction order');
    return known;
  };

  const starts = new Map<string, ReferenceOrderTotals>();
  return {
    totals,
    coordinate(path, occurrence) {
      const replacement = replacements.get(path);
      const old = replacement ? undefined : base.file(path);
      const live = replacement ?? old;
      if (!live?.raw) return undefined;
      let start = starts.get(path);
      if (!start) {
        const position = sourcePosition(path);
        const boundary = old?.firstRawId ?? locate(path, position);
        const original = base.prefix(boundary);
        const minus = countsBefore(withdrawn, boundary);
        const plus = countsBefore(inserted, position);
        start = counts(original.raw - minus.raw + plus.raw, original.prerequisite - minus.prerequisite + plus.prerequisite);
        starts.set(path, start);
      }
      return referenceCoordinate(base.batchSize, totals, start, live, occurrence);
    },
  };
}

export function referenceCoordinate(
  batchSize: number, totals: ReferenceOrderTotals, start: ReferenceOrderTotals, live: ReferenceCounts,
  { rawOffset, phase, phaseOffset }: ReferenceOccurrencePosition,
): ReplayReferenceCoordinate | undefined {
  const phaseTotalInFile = phase === 'prerequisite' ? live.prerequisite : live.raw - live.prerequisite;
  if (!phaseTotalInFile) return undefined;
  requireOrder(size(rawOffset) && rawOffset < live.raw && size(phaseOffset) && phaseOffset < phaseTotalInFile &&
    rawOffset >= phaseOffset && rawOffset - phaseOffset <= live.raw - phaseTotalInFile, 'Invalid within-file reference position');
  const rawOrdinal = start.raw + rawOffset + 1;
  const phaseOrdinal = start[phase] + phaseOffset;
  const phaseTotal = totals[phase];
  requireOrder(rawOrdinal <= totals.raw && phaseOrdinal < phaseTotal, 'Reference position outside fresh schedule');
  return { rawOrdinal, phaseOrdinal, phaseTotal,
    batch: Math.floor(phaseOrdinal / batchSize) + (phase === 'dependent' ? Math.ceil(totals.prerequisite / batchSize) : 0) };
}

export interface ReferenceOrderRun extends ReferenceCounts {
  readonly path: string;
  /** Original raw ID at the cut, or the original end sentinel. */
  readonly cut: number;
}

export interface ReferenceOrderNode extends ReferenceOrderRun {
  readonly left: string | null;
  readonly right: string | null;
  readonly parent: string | null;
  readonly height: number;
  readonly subtreeRaw: number;
  readonly subtreePrerequisite: number;
}

/** Sparse AVL tree. Keys are paths and ordering is carried by the child links. */
export class ReferenceOrderTree {
  constructor(
    public root: string | null,
    private readonly load: (path: string) => ReferenceOrderNode | undefined,
    private readonly store: (path: string, node: ReferenceOrderNode | undefined) => void,
  ) {}

  private at(path: string | null): ReferenceOrderNode | undefined {
    if (path === null) return;
    const node = this.load(path);
    requireIntact(node && node.path === path && size(node.cut) && node.cut > 0 && size(node.height) && node.height > 0 &&
      size(node.raw) && node.raw > 0 && size(node.prerequisite) && node.prerequisite <= node.raw &&
      size(node.subtreeRaw) && node.raw <= node.subtreeRaw &&
      size(node.subtreePrerequisite) && node.prerequisite <= node.subtreePrerequisite &&
      node.subtreePrerequisite <= node.subtreeRaw && node.left !== path && node.right !== path && node.parent !== path &&
      (node.left === null || node.left !== node.right), 'damaged-predecessor-reference-order');
    return node;
  }

  private child(node: ReferenceOrderNode, side: 'left' | 'right') {
    const child = this.at(node[side]);
    requireIntact(!child || child.parent === node.path && child.height < node.height &&
      (side === 'left' ? child.cut <= node.cut : child.cut >= node.cut), 'damaged-predecessor-reference-order');
    return child;
  }

  private checked(node: ReferenceOrderNode) {
    const left = this.child(node, 'left');
    const right = this.child(node, 'right');
    const leftHeight = left?.height ?? 0;
    const rightHeight = right?.height ?? 0;
    requireIntact(node.height === Math.max(leftHeight, rightHeight) + 1 && Math.abs(leftHeight - rightHeight) <= 1 &&
      node.subtreeRaw === node.raw + (left?.subtreeRaw ?? 0) + (right?.subtreeRaw ?? 0) &&
      node.subtreePrerequisite === node.prerequisite + (left?.subtreePrerequisite ?? 0) + (right?.subtreePrerequisite ?? 0),
    'damaged-predecessor-reference-order');
    return { left, right };
  }

  private rooted() {
    const root = this.at(this.root);
    requireIntact(!root || root.parent === null, 'damaged-predecessor-reference-order');
    return root;
  }

  totals(): ReferenceOrderTotals {
    const root = this.rooted();
    if (root) this.checked(root);
    return counts(root?.subtreeRaw ?? 0, root?.subtreePrerequisite ?? 0);
  }

  prefix(cut: number, inclusive = false): ReferenceOrderTotals {
    let raw = 0;
    let prerequisite = 0;
    let node = this.rooted();
    while (node) {
      const { left, right } = this.checked(node);
      if (node.cut < cut || inclusive && node.cut === cut) {
        raw += node.raw + (left?.subtreeRaw ?? 0);
        prerequisite += node.prerequisite + (left?.subtreePrerequisite ?? 0);
        node = right;
      } else node = left;
    }
    return counts(raw, prerequisite);
  }

  findBoundary(compare: (node: ReferenceOrderRun) => number): {
    readonly previous: ReferenceOrderRun | undefined;
    readonly next: ReferenceOrderRun | undefined;
  } {
    let previous: ReferenceOrderRun | undefined;
    let next: ReferenceOrderRun | undefined;
    let node = this.rooted();
    while (node) {
      const { left, right } = this.checked(node);
      const relative = compare(node);
      requireIntact(relative !== 0, 'damaged-predecessor-reference-order');
      if (relative < 0) {
        next = node;
        node = left;
      } else {
        previous = node;
        node = right;
      }
    }
    return { previous, next };
  }

  /** Select one raw ID in the base after the tree's file runs are removed. */
  retainedRawId(offset: number): number {
    let removed = 0;
    let node = this.rooted();
    while (node) {
      const { left, right } = this.checked(node);
      const removedBefore = removed + (left?.subtreeRaw ?? 0);
      if (offset < node.cut - 1 - removedBefore) {
        node = left;
      } else {
        removed = removedBefore + node.raw;
        node = right;
      }
    }
    return offset + 1 + removed;
  }

  /** Find an inserted file by its zero-based prerequisite offset in this tree. */
  prerequisiteFileAt(offset: number): ReferenceOrderRun | undefined {
    requireOrder(size(offset), 'Invalid inserted prerequisite offset');
    let node = this.rooted();
    while (node) {
      const { left, right } = this.checked(node);
      const before = left?.subtreePrerequisite ?? 0;
      if (offset < before) node = left;
      else if (offset < before + node.prerequisite) return node;
      else {
        offset -= before + node.prerequisite;
        node = right;
      }
    }
    return undefined;
  }

  prefixAtPath(path: string): ReferenceOrderTotals | undefined {
    if (!this.load(path)) return;
    let node: ReferenceOrderNode = this.at(path)!;
    const { left } = this.checked(node);
    let raw = left?.subtreeRaw ?? 0;
    let prerequisite = left?.subtreePrerequisite ?? 0;
    while (node.parent !== null) {
      const parent: ReferenceOrderNode = this.at(node.parent)!;
      const children = this.checked(parent);
      if (parent.right === node.path) {
        raw += parent.raw + (children.left?.subtreeRaw ?? 0);
        prerequisite += parent.prerequisite + (children.left?.subtreePrerequisite ?? 0);
      } else requireIntact(parent.left === node.path, 'damaged-predecessor-reference-order');
      node = parent;
    }
    requireIntact(node.path === this.root, 'damaged-predecessor-reference-order');
    return counts(raw, prerequisite);
  }

  private setParent(node: ReferenceOrderNode | undefined, parent: string | null) {
    if (node && node.parent !== parent) this.store(node.path, { ...node, parent });
  }

  private setRoot(root: ReferenceOrderNode | undefined) {
    this.root = root?.path ?? null;
    this.setParent(root, null);
  }

  private branch(node: ReferenceOrderNode, left: ReferenceOrderNode | undefined, right: ReferenceOrderNode | undefined) {
    const updated = {
      ...node, left: left?.path ?? null, right: right?.path ?? null,
      height: Math.max(left?.height ?? 0, right?.height ?? 0) + 1,
      subtreeRaw: node.raw + (left?.subtreeRaw ?? 0) + (right?.subtreeRaw ?? 0),
      subtreePrerequisite: node.prerequisite + (left?.subtreePrerequisite ?? 0) + (right?.subtreePrerequisite ?? 0),
    };
    counts(updated.subtreeRaw, updated.subtreePrerequisite);
    this.store(node.path, updated);
    this.setParent(left, node.path);
    this.setParent(right, node.path);
    return updated;
  }

  private balance(node: ReferenceOrderNode, left: ReferenceOrderNode | undefined, right: ReferenceOrderNode | undefined): ReferenceOrderNode {
    const heightDiff = (left?.height ?? 0) - (right?.height ?? 0);
    if (left && heightDiff > 1) {
      let ll = this.at(left.left);
      let lr = this.at(left.right);
      if (lr && lr.height > (ll?.height ?? 0)) {
        ll = this.branch(left, ll, this.at(lr.left));
        left = lr;
        lr = this.at(lr.right);
      }
      return this.branch(left, ll, this.branch(node, lr, right));
    }
    if (right && heightDiff < -1) {
      let rl = this.at(right.left);
      let rr = this.at(right.right);
      if (rl && rl.height > (rr?.height ?? 0)) {
        rr = this.branch(right, this.at(rl.right), rr);
        right = rl;
        rl = this.at(rl.left);
      }
      return this.branch(right, this.branch(node, left, rl), rr);
    }
    return this.branch(node, left, right);
  }

  insert(run: ReferenceOrderRun, compare: (node: ReferenceOrderRun) => number): void {
    requireIntact(!this.load(run.path), 'damaged-predecessor-reference-order');
    const add = (node: ReferenceOrderNode | undefined): ReferenceOrderNode => {
      if (!node) {
        return this.branch({ ...run, parent: null, left: null, right: null,
          height: 1, subtreeRaw: run.raw, subtreePrerequisite: run.prerequisite }, undefined, undefined);
      }
      const { left, right } = this.checked(node);
      const relative = compare(node);
      requireIntact(relative !== 0, 'damaged-predecessor-reference-order');
      return relative < 0 ? this.balance(node, add(left), right) : this.balance(node, left, add(right));
    };
    this.setRoot(add(this.rooted()));
  }

  private removeFirst(node: ReferenceOrderNode): [ReferenceOrderNode, ReferenceOrderNode | undefined] {
    const { left, right } = this.checked(node);
    if (!left) return [node, right];
    const [first, rest] = this.removeFirst(left);
    return [first, this.balance(node, rest, right)];
  }

  remove(path: string): void {
    const node = this.at(path)!;
    const { left, right } = this.checked(node);
    let replacement = left ?? right;
    if (left && right) {
      const [first, rest] = this.removeFirst(right);
      replacement = this.balance(first, left, rest);
    }
    let child = path;
    let parent = node.parent;
    while (parent !== null) {
      const next = this.at(parent)!;
      requireIntact(next.left === child || next.right === child, 'damaged-predecessor-reference-order');
      replacement = next.left === child
        ? this.balance(next, replacement, this.child(next, 'right'))
        : this.balance(next, this.child(next, 'left'), replacement);
      child = next.path;
      parent = next.parent;
    }
    requireIntact(child === this.root, 'damaged-predecessor-reference-order');
    this.setRoot(replacement);
    this.store(path, undefined);
  }
}
