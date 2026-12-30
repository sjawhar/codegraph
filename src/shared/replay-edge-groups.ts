import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { ReplayWork } from './replay-facts';

export interface EdgeOrdinalRange {
  first: number;
  last: number;
  offset: number;
}

/** Both inputs are sorted and disjoint within each stream. */
export function* overlayEdgeOrdinalRanges(inherited: Iterable<EdgeOrdinalRange>,
  overrides: Iterable<EdgeOrdinalRange>): IterableIterator<EdgeOrdinalRange> {
  const source = inherited[Symbol.iterator]();
  let prior = source.next();
  for (const range of overrides) {
    while (!prior.done && prior.value.last < range.first) {
      yield prior.value;
      prior = source.next();
    }
    if (!prior.done && prior.value.first < range.first) yield { ...prior.value, last: range.first - 1 };
    yield range;
    while (!prior.done && prior.value.last <= range.last) prior = source.next();
    if (!prior.done && prior.value.first <= range.last) {
      prior = { done: false, value: { ...prior.value, first: range.last + 1 } };
    }
  }
  while (!prior.done) {
    yield prior.value;
    prior = source.next();
  }
}

export class RawEdgeGroups {
  readonly lastFinalId: number;
  readonly lastRawId: number;
  readonly lastRawOrder: number;
  private readonly groups: EdgeOrdinalRange[] = [];
  private readonly withdrawn = new Set<number>();
  private readonly undo: number[] = [];
  private depth = 0;
  private readonly changedStarts = new Map<number, number>();

  constructor(db: SqliteDatabase, work: ReplayWork) {
    const meta = db.prepare('SELECT last_final_id, last_raw_id FROM base.raw_edge_group_meta WHERE version = 1').get();
    this.lastFinalId = meta.last_final_id;
    this.lastRawId = meta.last_raw_id;
    let end = 0;
    for (const row of db.prepare(`SELECT p.position, g.first_id, g.last_id, 0 AS changed_count
      FROM base.raw_edge_groups g JOIN temp.replay_path p ON p.path = g.file_path AND p.changed = 0
      UNION ALL
      SELECT p.position, 0, 0, COUNT(*) FROM extracted.edges e
      JOIN extracted.nodes n ON n.id = e.source JOIN temp.replay_path p ON p.path = n.file_path
      GROUP BY p.position ORDER BY position, first_id`).iterate()) {
      if (row.changed_count) {
        this.changedStarts.set(row.position, end);
        end += row.changed_count;
      } else {
        this.groups.push({ first: row.first_id, last: row.last_id, offset: end + 1 - row.first_id });
        end += row.last_id - row.first_id + 1;
      }
    }
    // The lookup is by raw SQLite ID, not by the checkout's file order.
    this.groups.sort((a, b) => a.first - b.first);
    this.lastRawOrder = end;
    if (end >= 0xffff_ffff) throw new Error('Replay exceeded its raw edge ordinal space');
    work.rawEdgeGroupsAdmitted = this.groups.length;
    work.groupsAdmitted += this.groups.length;
  }

  ordinal(id: number): number {
    if (id < 1 || this.withdrawn.has(id)) return 0;
    const rawId = id > this.lastFinalId ? id - this.lastFinalId : id;
    let first = 0;
    let last = this.groups.length;
    while (first < last) {
      const mid = (first + last) >>> 1;
      const group = this.groups[mid]!;
      if (rawId < group.first) last = mid;
      else if (rawId > group.last) first = mid + 1;
      else return rawId + group.offset;
    }
    return 0;
  }

  ordinalRanges(): readonly EdgeOrdinalRange[] {
    return this.groups;
  }

  changedStart(position: number): number {
    const start = this.changedStarts.get(position);
    if (start === undefined) throw new Error('Changed raw edge escaped its extraction file');
    return start;
  }

  withdraw(id: number): void {
    if (this.withdrawn.has(id)) return;
    this.withdrawn.add(id);
    if (this.depth > 0) this.undo.push(id);
  }

  atomic<T>(write: () => T): T {
    const checkpoint = this.undo.length;
    this.depth++;
    try {
      return write();
    } catch (error) {
      for (let i = checkpoint; i < this.undo.length; i++) this.withdrawn.delete(this.undo[i]!);
      this.undo.length = checkpoint;
      throw error;
    } finally {
      if (--this.depth === 0) this.undo.length = 0;
    }
  }

  sealWithdrawn(db: SqliteDatabase, work: ReplayWork | undefined): void {
    const mask = db.prepare(`INSERT OR IGNORE INTO main.mask_edge(base_id)
      SELECT id FROM base.edges WHERE id = ? AND replay_edge_ordinal(id) = 0`);
    for (const id of this.withdrawn) {
      if (id > this.lastFinalId) continue;
      if (work?.measured) work.sealEdgesVisited++;
      mask.run(id);
    }
  }
}

export function hasRawEdgeGroups(db: SqliteDatabase): boolean {
  return !!db.prepare("SELECT 1 FROM base.sqlite_schema WHERE name = 'raw_edge_group_meta' AND type = 'table'").get() &&
    !!db.prepare(`SELECT 1 FROM base.raw_edge_group_meta WHERE version = 1
      AND last_final_id + last_raw_id <= 9007199254740991`).get() &&
    db.prepare(`SELECT count(*) AS n FROM base.sqlite_schema WHERE name IN ('raw_edge_groups', 'raw_edge_other_final') AND type = 'table'`).get().n === 2;
}
