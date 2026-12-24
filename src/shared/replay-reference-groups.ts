import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { GroupRejections, ReplayWork } from './replay-facts';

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
  const excluded = db.prepare(`SELECT 1 FROM temp.replay_path p JOIN main.raw_nodes n ON n.file_path = p.path
      WHERE p.changed = 0 LIMIT 1`).get();
  if (excluded) return groups;
  db.exec(`
    CREATE TEMP TABLE replay_group_contact_changes (kind TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (kind, key)) WITHOUT ROWID;
    INSERT INTO temp.replay_group_contact_changes SELECT 'graph-file', path FROM main.mask_path
      UNION SELECT 'graph-file', path FROM temp.replay_path WHERE changed = 1;
    CREATE TEMP VIEW replay_group_changed_nodes AS
      SELECT n.id, n.name, n.qualified_name FROM main.mask_path p CROSS JOIN base.nodes n INDEXED BY idx_nodes_file_path ON n.file_path = p.path
      UNION ALL SELECT id, name, qualified_name FROM main.raw_nodes
      UNION ALL SELECT id, name, qualified_name FROM base.raw_nodes r JOIN main.mask_path p ON p.path = r.file_path
      UNION ALL SELECT id, name, qualified_name FROM main.replay_nodes
      UNION ALL SELECT b.id, b.name, b.qualified_name FROM main.replay_nodes r CROSS JOIN base.nodes b ON b.id = r.id;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'graph-file', file_path FROM main.replay_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'name', name FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'qualified', qualified_name FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'node', id FROM temp.replay_group_changed_nodes;
    CREATE TEMP TABLE replay_group_excluded (path TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO temp.replay_group_excluded SELECT c.path FROM temp.replay_group_contact_changes x
      CROSS JOIN base.reference_group_contact c ON c.kind = x.kind AND c.key = x.key;
  `);
  const prerequisites = db.prepare('SELECT COALESCE(SUM(prerequisites), 0) AS total FROM temp.replay_reference_files').get().total as number;
  const check = db.prepare('SELECT probe, digest FROM base.reference_group_check WHERE path = ?');
  const choices = db.prepare(`SELECT p.*, x.path IS NOT NULL AS excluded FROM temp.replay_reference_files p
    LEFT JOIN temp.replay_group_excluded x ON x.path = p.path
    WHERE p.local = 0 AND EXISTS (SELECT 1 FROM base.reference_group g WHERE g.path = p.path)
    ORDER BY p.position`);
  const runs = db.prepare('SELECT * FROM base.reference_group WHERE path = ? ORDER BY first_raw');
  const prerequisiteBatches = Math.ceil(prerequisites / batchSize);
  for (const p of choices.iterate()) {
    const proposed = runs.all(p.path);
    const population = proposed.reduce((sum, run) => sum + Number(run.population), 0);
    if (p.excluded) {
      if (rejected) rejected.contactChanged += population;
      continue;
    }
    const cohort: ReplayReferenceGroup[] = [];
    for (const run of proposed) {
      const prior = p.prior_dependents + run.prior_dependent;
      const batch = prerequisiteBatches + Math.floor(prior / batchSize);
      if (batch !== run.batch || prior % batchSize + run.population > batchSize ||
        run.prior_raw + run.population > p.population) break;
      const first = p.first + run.prior_raw;
      cohort.push({ batch, first, last: first + run.population - 1,
        rawStart: run.first_raw, rawEnd: run.last_raw,
        edgeStart: run.first_edge, edgeEnd: run.last_edge, failed: run.failed });
    }
    if (cohort.length !== proposed.length) {
      if (rejected) rejected.batchChanged += population;
      continue;
    }
    const proof = check.all(p.path);
    if (proof.length === 0 || !proof.every(({ probe, digest }) => verify(probe, digest))) {
      if (rejected) rejected.probeChanged += population;
      continue;
    }
    for (const run of cohort) groups.push(run);
  }
  return groups;
}
