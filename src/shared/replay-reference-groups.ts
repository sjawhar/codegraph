import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { GroupRejections, ReplayWork } from './replay-facts';
import { LRUCache } from '../resolution/lru-cache';

export interface ReplayReferenceGroup {
  batch: number;
  first: number;
  last: number;
  rawStart: number;
  rawEnd: number;
  edgeStart: number | null;
  edgeEnd: number | null;
  failed: number;
}

const REFERENCE_PAGE_SIZE = 4096;

interface ActiveRange {
  first: number;
  last: number;
  offset?: number;
}

function rangeAt(ranges: readonly ActiveRange[], id: number): ActiveRange | undefined {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const range = ranges[mid]!;
    if (id < range.first) high = mid;
    else if (id > range.last) low = mid + 1;
    else return range;
  }
  return undefined;
}

function prepareRanges(ranges: ActiveRange[]): boolean {
  ranges.sort((a, b) => a.first - b.first);
  return ranges.every((range, index) => range.first <= range.last && (index === 0 || ranges[index - 1]!.last < range.first));
}

function committedRanges(ranges: readonly ActiveRange[]): readonly ActiveRange[] {
  return ranges.every(range => range.offset !== undefined) ? ranges : ranges.filter(range => range.offset !== undefined);
}

export class ReplayGroupAdmission {
  private readonly activeEdges: ActiveRange[] = [];
  private readonly activeReferences: ActiveRange[] = [];
  private readonly retainedReferences = new Map<number, Uint32Array>();
  private retainedReferenceCount = 0;
  private readonly referenceUndo: number[] = [];
  private readonly changedEdges = new Set<number>();
  private readonly undo: number[] = [];
  private depth = 0;

  constructor(private readonly work: ReplayWork) {}

  prepare(groups: readonly ReplayReferenceGroup[]): boolean {
    for (const group of groups) {
      if (group.edgeStart !== null && group.edgeEnd !== null) {
        this.activeEdges.push({ first: group.edgeStart, last: group.edgeEnd });
      }
      if (group.failed !== 0) this.activeReferences.push({ first: group.rawStart, last: group.rawEnd });
    }
    if (prepareRanges(this.activeEdges) && prepareRanges(this.activeReferences)) return true;
    this.activeEdges.length = this.activeReferences.length = 0;
    return false;
  }

  edgeOrdinal(id: number): number {
    if (this.changedEdges.has(id)) return 0;
    const offset = rangeAt(this.activeEdges, id)?.offset;
    return offset === undefined ? 0 : id + offset;
  }

  retainedReferenceOrdinal(id: number): number {
    return this.retainedReferences.get(Math.floor(id / REFERENCE_PAGE_SIZE))?.[id % REFERENCE_PAGE_SIZE] ?? 0;
  }

  referenceOrdinal(id: number): number {
    const ordinal = this.retainedReferenceOrdinal(id);
    if (ordinal) return ordinal;
    const offset = rangeAt(this.activeReferences, id)?.offset;
    return offset === undefined ? 0 : id + offset;
  }

  retainReference(id: number, ordinal: number): boolean {
    if (ordinal > 0xffff_ffff) return false;
    const pageNumber = Math.floor(id / REFERENCE_PAGE_SIZE);
    const offset = id % REFERENCE_PAGE_SIZE;
    let page = this.retainedReferences.get(pageNumber);
    if (page?.[offset] || rangeAt(this.activeReferences, id)?.offset !== undefined) return false;
    if (!page) this.retainedReferences.set(pageNumber, (page = new Uint32Array(REFERENCE_PAGE_SIZE)));
    page[offset] = ordinal;
    this.retainedReferenceCount++;
    if (this.depth > 0) this.referenceUndo.push(id);
    return true;
  }

  hasIndividuallyRetainedReferences(): boolean {
    return this.retainedReferenceCount > 0;
  }

  hasReferenceActivations(): boolean {
    return this.hasIndividuallyRetainedReferences() || this.activeReferences.some(range => range.offset !== undefined);
  }

  admit(group: ReplayReferenceGroup, reserveEdges: (count: number) => number): void {
    if (group.edgeStart !== null && group.edgeEnd !== null) {
      const range = rangeAt(this.activeEdges, group.edgeStart);
      if (!range || range.first !== group.edgeStart || range.last !== group.edgeEnd || range.offset !== undefined) {
        throw new Error('Unplanned reference group edge range');
      }
      range.offset = reserveEdges(group.edgeEnd - group.edgeStart + 1) - group.edgeStart;
    }
    if (group.failed !== 0) {
      const range = rangeAt(this.activeReferences, group.rawStart);
      if (!range || range.first !== group.rawStart || range.last !== group.rawEnd || range.offset !== undefined) {
        throw new Error('Unplanned failed reference range');
      }
      range.offset = group.first - group.rawStart;
    }
    this.work.groupsAdmitted++;
    this.work.groupReferencesAdmitted += group.last - group.first + 1;
  }

  withdrawEdge(id: number): void {
    if (!this.edgeOrdinal(id)) return;
    this.changedEdges.add(id);
    if (this.depth > 0) this.undo.push(id);
  }

  maskedEdgeCandidates(): ReadonlySet<number> {
    return this.changedEdges;
  }

  edgeRanges(): readonly ActiveRange[] {
    return committedRanges(this.activeEdges);
  }

  referenceRanges(): readonly ActiveRange[] {
    return committedRanges(this.activeReferences);
  }

  atomic<T>(write: () => T): T {
    const checkpoint = this.undo.length;
    const referencesBefore = this.referenceUndo.length;
    this.depth++;
    try {
      return write();
    } catch (error) {
      for (let i = checkpoint; i < this.undo.length; i++) this.changedEdges.delete(this.undo[i]!);
      this.undo.length = checkpoint;
      for (let i = referencesBefore; i < this.referenceUndo.length; i++) {
        const id = this.referenceUndo[i]!;
        this.retainedReferences.get(Math.floor(id / REFERENCE_PAGE_SIZE))![id % REFERENCE_PAGE_SIZE] = 0;
      }
      this.retainedReferenceCount -= this.referenceUndo.length - referencesBefore;
      this.referenceUndo.length = referencesBefore;
      throw error;
    } finally {
      if (--this.depth === 0) {
        this.undo.length = 0;
        this.referenceUndo.length = 0;
      }
    }
  }
}

export function hasReplayReferenceGroups(db: SqliteDatabase): boolean {
  return db.prepare(`SELECT count(*) AS n FROM base.sqlite_schema WHERE type = 'table'
    AND name IN ('reference_group', 'reference_group_contact', 'reference_group_check', 'raw_reference_file_counts')`).get().n === 4 &&
    db.prepare('PRAGMA base.table_info(reference_group)').all().some(({ name }) => name === 'prior_dependent');
}

/** Physical IDs are positive; scan only the gaps between admitted ranges. */
export function replayGapTable(db: SqliteDatabase, kind: 'edge' | 'reference', ranges: readonly ActiveRange[]): string | undefined {
  if (!ranges.length) return undefined;
  const table = `temp.replay_${kind}_gaps`;
  db.exec(`CREATE TABLE ${table} (first INTEGER PRIMARY KEY, last INTEGER NOT NULL) WITHOUT ROWID`);
  const put = db.prepare(`INSERT INTO ${table} VALUES (?, ?)`);
  let next = 1;
  for (const range of ranges) {
    if (range.first > next) put.run(next, range.first - 1);
    next = Math.max(next, range.last + 1);
  }
  put.run(next, Number.MAX_SAFE_INTEGER);
  return table;
}

export function planReplayReferenceGroups(
  db: SqliteDatabase, batchSize: number, verify: (probe: string, digest: string) => boolean, rejected?: GroupRejections,
): ReplayReferenceGroup[] {
  const groups: ReplayReferenceGroup[] = [];
  const excluded = db.prepare(`SELECT 1 FROM main.raw_nodes n CROSS JOIN temp.replay_path p
      ON p.path = n.file_path WHERE p.changed = 0 LIMIT 1`).get();
  if (excluded) return groups;
  db.exec(`
    CREATE TEMP TABLE replay_group_contact_changes (kind TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (kind, key)) WITHOUT ROWID;
    WITH paths AS (
      SELECT path FROM main.mask_path UNION SELECT path FROM main.replay_files
    )
    INSERT INTO temp.replay_group_contact_changes
      SELECT 'graph-file', path FROM paths UNION ALL SELECT 'source', path FROM paths;
    CREATE TEMP VIEW replay_group_changed_nodes AS
      SELECT n.id, n.name, n.qualified_name, n.file_path FROM main.mask_node m CROSS JOIN base.nodes n ON n.id = m.node_id
      UNION ALL SELECT id, name, qualified_name, file_path FROM main.raw_nodes
      UNION ALL SELECT id, name, qualified_name, file_path FROM base.raw_nodes r JOIN main.mask_path p ON p.path = r.file_path
      UNION ALL SELECT id, name, qualified_name, file_path FROM main.replay_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'graph-file', file_path FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'name', name FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'qualified', qualified_name FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'node', id FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'node', from_node_id FROM main.raw_unresolved_refs;
    CREATE TEMP TABLE replay_group_excluded (path TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO temp.replay_group_excluded SELECT c.path FROM temp.replay_group_contact_changes x
      CROSS JOIN base.reference_group_contact c ON c.kind = x.kind AND c.key = x.key;
  `);
  const lastFile = db.prepare(`SELECT first - 1 - prior_dependents + prerequisites AS total
    FROM temp.replay_reference_files ORDER BY position DESC LIMIT 1`).get();
  const check = db.prepare('SELECT probe, digest FROM base.reference_group_check WHERE path = ?');
  const choices = db.prepare(`SELECT p.* FROM temp.replay_reference_files p
    WHERE p.local = 0 AND EXISTS (SELECT 1 FROM base.reference_group g WHERE g.path = p.path)
      AND NOT EXISTS (SELECT 1 FROM temp.replay_group_excluded x WHERE x.path = p.path)
    ORDER BY p.position`);
  const runs = db.prepare('SELECT * FROM base.reference_group WHERE path = ? ORDER BY first_raw');
  if (rejected) {
    rejected.contactChanged += db.prepare(`SELECT COALESCE(SUM(g.population), 0) AS population
      FROM temp.replay_group_excluded x CROSS JOIN temp.replay_reference_files p ON p.path = x.path
      CROSS JOIN base.reference_group g ON g.path = x.path WHERE p.local = 0`).get().population as number;
  }
  const verified = new LRUCache<string, boolean>(4096);
  const prerequisiteBatches = Math.ceil((lastFile?.total ?? 0) / batchSize);
  for (const p of choices.iterate()) {
    const proposed = runs.all(p.path);
    const population = () => proposed.reduce((sum, run) => sum + Number(run.population), 0);
    const cohort: ReplayReferenceGroup[] = [];
    const basePrerequisiteBatches = proposed[0]?.prerequisite_batches;
    let sameDependentRanks = Number.isSafeInteger(basePrerequisiteBatches) && basePrerequisiteBatches >= 0;
    let sameBatches = true;
    for (const run of proposed) {
      const prior = p.prior_dependents + run.prior_dependent;
      const dependentBatch = Math.floor(prior / batchSize);
      const batch = prerequisiteBatches + dependentBatch;
      sameBatches &&= batch === run.batch;
      // Only the phase base may move. The sealed start must stay at the
      // same rank, and its original phase base must explain its stored batch.
      sameDependentRanks &&= Number.isSafeInteger(prior) && prior >= 0 &&
        run.dependent_start === prior && run.prerequisite_batches === basePrerequisiteBatches &&
        basePrerequisiteBatches + dependentBatch === run.batch;
      if ((!sameBatches && !sameDependentRanks) || prior % batchSize + run.population > batchSize ||
        run.prior_raw + run.population > p.population) break;
      const first = p.first + run.prior_raw;
      cohort.push({ batch, first, last: first + run.population - 1,
        rawStart: run.first_raw, rawEnd: run.last_raw,
        edgeStart: run.first_edge, edgeEnd: run.last_edge, failed: run.failed });
    }
    if (cohort.length !== proposed.length) {
      if (rejected) rejected.batchChanged += population();
      continue;
    }
    const proof = check.all(p.path);
    if (proof.length === 0 || !proof.every(({ probe, digest }) => {
      const key = JSON.stringify([probe, digest]);
      const previous = verified.get(key);
      if (previous !== undefined) return previous;
      const admitted = verify(probe, digest);
      verified.set(key, admitted);
      return admitted;
    })) {
      if (rejected) rejected.probeChanged += population();
      continue;
    }
    for (const run of cohort) {
      const previous = groups.at(-1);
      // The same raw-to-replay offset and adjacent edge IDs let one range preserve both orders.
      if (previous && previous.batch === run.batch && previous.last + 1 === run.first &&
        previous.rawEnd + 1 === run.rawStart &&
        (previous.edgeEnd === null ? run.edgeStart === null : previous.edgeEnd + 1 === run.edgeStart)) {
        previous.last = run.last;
        previous.rawEnd = run.rawEnd;
        previous.edgeEnd = run.edgeEnd;
        previous.failed += run.failed;
      } else {
        groups.push(run);
      }
    }
  }
  return groups;
}
