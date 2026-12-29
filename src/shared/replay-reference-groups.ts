import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { ReplayWork } from './replay-facts';
import { LRUCache } from '../resolution/lru-cache';
import type { ReferencePhase } from './resolution-producers';
import { selectReferenceGroupChecks } from './reference-source-receipts';
import type { EdgeOrdinalRange } from './replay-edge-groups';
import type { GroupContact } from './reference-group-dependencies';

export { seekOverlayReferenceProducers } from './overlay-reference-dependencies';

export interface ReplayReferenceGroup {
  phase: ReferencePhase;
  batch: number;
  phaseStart: number;
  first: number;
  last: number;
  rawStart: number;
  rawEnd: number;
  edgeStart: number | null;
  edgeEnd: number | null;
  failed: number;
  population?: number;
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

function committedRanges(ranges: readonly ActiveRange[]): readonly EdgeOrdinalRange[] {
  return ranges.filter((range): range is EdgeOrdinalRange => range.offset !== undefined);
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
    this.work.groupReferencesAdmitted += group.population ?? group.last - group.first + 1;
  }

  retainFailureRanges(ranges: readonly { first: number; last: number }[]): void {
    this.activeReferences.push(...ranges.map(range => ({ ...range, offset: 0 })));
    if (!prepareRanges(this.activeReferences)) throw new Error('Overlapping inherited failure ranges');
  }

  withdrawEdge(id: number): void {
    if (!this.edgeOrdinal(id)) return;
    this.changedEdges.add(id);
    if (this.depth > 0) this.undo.push(id);
  }

  maskedEdgeCandidates(): ReadonlySet<number> {
    return this.changedEdges;
  }

  edgeRanges(): readonly EdgeOrdinalRange[] {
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

type PythonMembership = 'python-module-file' | 'python-module-dir' | 'python-folder-suffix';

function visitPythonMembership(file: string, visit: (kind: PythonMembership, key: string) => void): void {
  const modulePath = file.replace(/\\/g, '/');
  if (modulePath.endsWith('.py')) {
    visit('python-module-file', modulePath);
    for (let i = modulePath.lastIndexOf('/'); i > 0; i = modulePath.lastIndexOf('/', i - 1)) {
      visit('python-module-dir', modulePath.slice(0, i));
    }
  }
  for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) {
    visit('python-folder-suffix', file.slice(0, i));
    for (let slash = file.indexOf('/'); slash < i; slash = file.indexOf('/', slash + 1)) {
      visit('python-folder-suffix', file.slice(slash + 1, i));
    }
  }
}

function markPythonMembershipChanges(db: SqliteDatabase): void {
  if (!db.prepare(`SELECT 1 FROM base.reference_group_contact WHERE kind IN
    ('python-module-file', 'python-module-dir', 'python-root-head', 'python-folder-suffix') LIMIT 1`).get()) return;
  const changed = db.prepare(`SELECT m.path, 1 AS membership FROM main.mask_path m
    WHERE NOT EXISTS (SELECT 1 FROM main.replay_files f WHERE f.path = m.path)
    UNION ALL SELECT f.path, 2 FROM main.replay_files f
    WHERE NOT EXISTS (SELECT 1 FROM base.files b WHERE b.path = f.path)`).all();
  if (changed.length === 0) return;

  // A directory or suffix can have many contributing files. Compare presence,
  // so adding a sibling in an existing namespace does not reopen its readers.
  const contacts = new Map<string, { kind: PythonMembership; key: string; membership: number }>();
  for (const { path, membership } of changed) {
    visitPythonMembership(path, (kind, key) => {
      const id = `${kind}\0${key}`;
      const prior = contacts.get(id);
      if (prior) prior.membership |= membership;
      else contacts.set(id, { kind, key, membership });
    });
  }
  if (!contacts.size) return;
  const unchanged = db.prepare(`SELECT b.path FROM base.files b
    WHERE NOT EXISTS (SELECT 1 FROM main.mask_path m WHERE m.path = b.path)
      OR EXISTS (SELECT 1 FROM main.replay_files f WHERE f.path = b.path)`);
  for (const { path } of unchanged.iterate()) {
    visitPythonMembership(path, (kind, key) => contacts.delete(`${kind}\0${key}`));
  }
  const put = db.prepare(`INSERT OR IGNORE INTO temp.replay_group_contact_changes VALUES (?, ?)`);
  const moduleHead = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  for (const { kind, key, membership } of contacts.values()) {
    if (membership === 3) continue;
    put.run(kind, key);
    if (kind === 'python-module-dir') put.run('python-root-head', moduleHead(key));
    if (kind === 'python-module-file') {
      put.run('python-root-head', moduleHead(key).slice(0, -3));
      if (key.endsWith('/__init__.py')) put.run('python-root-head', moduleHead(key.slice(0, key.lastIndexOf('/'))));
    }
  }
}

interface RawRange {
  first: number;
  last: number;
}

function hasRangeColumns(db: SqliteDatabase, table: string, expected: readonly string[]): boolean {
  const columns = db.prepare(`PRAGMA base.table_info(${table})`).all();
  return columns.length === expected.length && columns.every((column, i) => column.name === expected[i]);
}

function appendRange(ranges: RawRange[], first: number, last: number): void {
  const previous = ranges.at(-1);
  if (previous && previous.last + 1 >= first) previous.last = Math.max(previous.last, last);
  else ranges.push({ first, last });
}

export interface AffectedReferenceProducer {
  path: string;
  rawId: number;
  phase: ReferencePhase;
  batch: number;
  outcome: 'resolved' | 'failed' | 'deferred';
}

export type AffectedReferenceFallback = 'missing-base-proof' | 'missing-overlay-proof' |
  'uncovered-base-producers' | 'missing-producer';

interface AffectedReferenceRanges {
  readonly ranges: Map<string, RawRange[]> | undefined;
  readonly postingsVisited: number;
  readonly sealed: boolean;
}

interface AffectedReferenceSeek {
  readonly ranges: Map<string, RawRange[]> | undefined;
  readonly producers: AffectedReferenceProducer[];
  readonly postingsVisited: number;
  readonly coverage: { population: number; covered: number } | undefined;
  readonly fallback: AffectedReferenceFallback | null;
}

/**
 * Find sealed base producers for the supplied contacts. Group postings include
 * their source-position closure. The caller must still prove current resolver
 * inputs and supply all changed keys before using this set to schedule work.
 */
export function seekAffectedReferenceProducers(
  db: SqliteDatabase, contacts: Iterable<GroupContact>, hasPriorOverlay = false,
): AffectedReferenceSeek {
  return readAffectedReferenceProducers(db, seekAffectedReferenceRanges(db, contacts), hasPriorOverlay);
}

function seekAffectedReferenceRanges(db: SqliteDatabase, contacts?: Iterable<GroupContact>): AffectedReferenceRanges {
  const hasTable = db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = ?`);
  const hasSchedule = hasTable.get('reference_group_schedule') !== undefined;
  if (!hasRangeColumns(db, 'reference_group_contact_range', ['kind', 'key', 'path', 'first_raw', 'last_raw']) ||
      (hasSchedule &&
        !db.prepare('SELECT 1 FROM base.reference_group_schedule WHERE version = 1').get())) {
    return { ranges: undefined, postingsVisited: 0, sealed: false };
  }

  const source = contacts === undefined
    ? `temp.replay_group_contact_changes x
      CROSS JOIN base.reference_group_contact_range c ON c.kind = x.kind AND c.key = x.key
      CROSS JOIN temp.replay_reference_files p ON p.path = c.path AND p.local = 0`
    : `json_each(?) x
      CROSS JOIN base.reference_group_contact_range c
        ON c.kind = json_extract(x.value, '$[0]') AND c.key = json_extract(x.value, '$[1]')`;
  const args: string[] = [];
  if (contacts !== undefined) {
    const unique = new Set<string>();
    for (const contact of contacts) unique.add(JSON.stringify(contact));
    args.push(`[${[...unique].join(',')}]`);
  }
  const postings = db.prepare(`SELECT c.path, c.first_raw AS first, c.last_raw AS last
    FROM ${source} ORDER BY c.path, c.first_raw, c.last_raw`);
  const byPath = new Map<string, RawRange[]>();
  let postingsVisited = 0;
  for (const { path, first, last } of postings.iterate(...args)) {
    postingsVisited++;
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
      return { ranges: undefined, postingsVisited, sealed: false };
    }
    let ranges = byPath.get(path);
    if (!ranges) byPath.set(path, ranges = []);
    appendRange(ranges, first, last);
  }
  return { ranges: byPath, postingsVisited, sealed: hasSchedule };
}

function readAffectedReferenceProducers(
  db: SqliteDatabase, { ranges, postingsVisited, sealed }: AffectedReferenceRanges, hasPriorOverlay: boolean,
): AffectedReferenceSeek {
  const unavailable: AffectedReferenceSeek = {
    ranges, postingsVisited, producers: [], coverage: undefined, fallback: 'missing-base-proof',
  };
  // Legacy groups still have their own checks for using the contact ranges.
  if (!ranges || !sealed ||
      !hasRangeColumns(db, 'resolution_producer_version', ['version']) ||
      !hasRangeColumns(db, 'resolution_reference_producers', ['raw_id', 'phase', 'batch', 'outcome']) ||
      !hasRangeColumns(db, 'reference_producer_coverage', ['version', 'population', 'covered']) ||
      !db.prepare(`SELECT 1 FROM base.sqlite_schema
        WHERE type = 'index' AND name = 'raw_unresolved_refs_file'`).get()) return unavailable;

  const coverage = db.prepare(`SELECT population, covered FROM base.reference_producer_coverage
    WHERE version = 1 AND EXISTS (SELECT 1 FROM base.resolution_producer_version WHERE version = 2)`).get();
  if (!coverage || !Number.isSafeInteger(coverage.population) || !Number.isSafeInteger(coverage.covered) ||
      coverage.covered < 0 || coverage.covered > coverage.population) return unavailable;

  const read = db.prepare(`SELECT r.file_path AS path, p.raw_id AS rawId, p.phase, p.batch, p.outcome
    FROM base.raw_unresolved_refs r INDEXED BY raw_unresolved_refs_file
    CROSS JOIN base.resolution_reference_producers p ON p.raw_id = r.id
    WHERE r.file_path = ? AND r.id BETWEEN ? AND ?`);
  const producers: AffectedReferenceProducer[] = [];
  let missing = false;
  for (const [path, spans] of ranges) {
    for (const { first, last } of spans) {
      const start = producers.length;
      for (const producer of read.iterate(path, first, last)) producers.push(producer);
      if (producers.length - start !== last - first + 1) missing = true;
    }
  }
  producers.sort((a, b) => Number(b.phase === 'prerequisite') - Number(a.phase === 'prerequisite') ||
    a.batch - b.batch || a.rawId - b.rawId);
  const fallback = hasPriorOverlay ? 'missing-overlay-proof' : missing ? 'missing-producer' :
    coverage.covered < coverage.population ? 'uncovered-base-producers' : null;
  return { ranges, producers, postingsVisited, coverage, fallback };
}

function unchangedRanges(first: number, last: number, changed: readonly RawRange[]): RawRange[] {
  const retained: RawRange[] = [];
  let low = 0;
  let high = changed.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (changed[mid]!.last < first) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < changed.length; i++) {
    const range = changed[i]!;
    if (range.first > last) break;
    if (first < range.first) retained.push({ first, last: range.first - 1 });
    first = range.last + 1;
  }
  if (first <= last) retained.push({ first, last });
  return retained;
}

function referenceGroupSlicer(db: SqliteDatabase, batchSize: number, ranked: boolean) {
  const edgeAt = (direction: 'ASC' | 'DESC') => db.prepare(`SELECT edge_id FROM base.resolution_edge_admission
    INDEXED BY resolution_admission_reference
    WHERE raw_id BETWEEN ? AND ? AND phase = ? AND batch = ? AND outcome = 'inserted'
    ORDER BY raw_id ${direction}, phase ${direction}, batch ${direction}, attempt ${direction} LIMIT 1`);
  const readRank = ranked ? db.prepare('SELECT prefix FROM base.reference_group_failure_rank WHERE first_raw = ?') : undefined;
  let firstEdge: ReturnType<typeof edgeAt> | undefined;
  let lastEdge: ReturnType<typeof edgeAt> | undefined;
  return (group: ReplayReferenceGroup, baseBatch: number, range: RawRange): ReplayReferenceGroup | undefined => {
    if (range.first === group.rawStart && range.last === group.rawEnd) return group;
    const size = range.last - range.first + 1;
    const offset = range.first - group.rawStart;
    if (size < 1 || offset < 0 || range.last > group.rawEnd) return undefined;
    const phaseStart = group.phaseStart + offset;
    const population = group.rawEnd - group.rawStart + 1;
    let failed = 0;
    if (group.failed === population) {
      failed = size;
    } else if (group.failed !== 0) {
      const rank = readRank?.get(group.rawStart)?.prefix;
      if (!(rank instanceof Uint8Array) || rank.byteLength !== (population + 1) * 4) return undefined;
      const prefix = Buffer.from(rank.buffer, rank.byteOffset, rank.byteLength);
      if (prefix.readUInt32LE(0) !== 0 || prefix.readUInt32LE(population * 4) !== group.failed) return undefined;
      failed = prefix.readUInt32LE((offset + size) * 4) - prefix.readUInt32LE(offset * 4);
      if (failed < 0 || failed > size) return undefined;
    }
    let edgeStart: number | null = null;
    let edgeEnd: number | null = null;
    if (failed !== size) {
      const args = [range.first, range.last, group.phase, baseBatch];
      edgeStart = (firstEdge ??= edgeAt('ASC')).get(...args)?.edge_id;
      edgeEnd = (lastEdge ??= edgeAt('DESC')).get(...args)?.edge_id;
      if (group.edgeStart === null || group.edgeEnd === null || edgeStart === null || edgeEnd === null ||
        !Number.isSafeInteger(edgeStart) || !Number.isSafeInteger(edgeEnd) ||
        edgeStart < group.edgeStart || edgeEnd > group.edgeEnd || edgeEnd < edgeStart) return undefined;
    }
    return {
      ...group, phaseStart, first: group.first + offset, last: group.first + offset + size - 1,
      batch: group.batch + Math.floor(phaseStart / batchSize) - Math.floor(group.phaseStart / batchSize),
      rawStart: range.first, rawEnd: range.last, edgeStart, edgeEnd, failed,
    };
  };
}

interface ReplayReferenceGroupPlan {
  groups: ReplayReferenceGroup[];
  affected?: (path: string, rawId: number) => boolean;
}

export function planReplayReferenceGroups(
  db: SqliteDatabase, batchSize: number, verify: (probe: string, digest: string) => boolean, work?: ReplayWork,
  appendedPrerequisites = 0, hasPriorOverlay = false,
): ReplayReferenceGroupPlan {
  const rejected = work?.groupRejections;
  const groups: ReplayReferenceGroup[] = [];
  const excluded = db.prepare(`SELECT 1 FROM main.raw_nodes n CROSS JOIN temp.replay_path p
      ON p.path = n.file_path WHERE p.changed = 0 LIMIT 1`).get();
  if (excluded) return { groups };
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
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'lower-name', lower(name) FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'qualified', qualified_name FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'node', id FROM temp.replay_group_changed_nodes;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes SELECT 'node', from_node_id FROM main.raw_unresolved_refs;
    INSERT OR IGNORE INTO temp.replay_group_contact_changes
      SELECT 'node', source FROM main.replay_edges WHERE kind IN ('imports', 'calls', 'references');
  `);
  markPythonMembershipChanges(db);
  const hasCheckRanges = hasRangeColumns(db, 'reference_group_check_range', ['path', 'probe', 'digest', 'first_raw', 'last_raw']);
  const hasContactRanges = hasCheckRanges &&
    hasRangeColumns(db, 'reference_group_failure_rank', ['first_raw', 'prefix']);
  const seek = hasContactRanges ? seekAffectedReferenceRanges(db) : undefined;
  const contactRanges = seek?.ranges;
  if (work?.measured && seek) {
    const { postingsVisited, producers, fallback } = readAffectedReferenceProducers(db, seek, hasPriorOverlay);
    work.affectedReferences = { postingsVisited, producers: producers.length, fallback };
  }
  db.exec('CREATE TEMP TABLE replay_group_excluded (path TEXT PRIMARY KEY) WITHOUT ROWID');
  if (!contactRanges) db.exec(`INSERT OR IGNORE INTO temp.replay_group_excluded
    SELECT c.path FROM temp.replay_group_contact_changes x
    CROSS JOIN base.reference_group_contact c ON c.kind = x.kind AND c.key = x.key`);
  const lastFile = db.prepare(`SELECT prior_prerequisites + prerequisites AS total
    FROM temp.replay_reference_files ORDER BY position DESC LIMIT 1`).get();
  const check = selectReferenceGroupChecks(db);
  const hasCheck = db.prepare('SELECT 1 FROM base.reference_group_check WHERE path = ? LIMIT 1');
  const checkRanges = hasCheckRanges ? db.prepare(`SELECT first_raw AS first, last_raw AS last
    FROM base.reference_group_check_range WHERE path = ? AND probe = ? AND digest = ? ORDER BY first_raw`) : undefined;
  const choices = db.prepare(`SELECT p.*, f.language,
      (SELECT r.id FROM base.raw_unresolved_refs r WHERE r.file_path = p.path ORDER BY r.id LIMIT 1) AS raw_first
    FROM temp.replay_reference_files p JOIN base.files f ON f.path = p.path
    WHERE p.local = 0 AND EXISTS (SELECT 1 FROM base.reference_group g WHERE g.path = p.path)
      AND NOT EXISTS (SELECT 1 FROM temp.replay_group_excluded x WHERE x.path = p.path)
    ORDER BY p.position`);
  const runs = db.prepare('SELECT * FROM base.reference_group WHERE path = ? ORDER BY first_raw');
  const slice = referenceGroupSlicer(db, batchSize, contactRanges !== undefined);
  if (rejected) {
    rejected.contactChanged += db.prepare(`SELECT COALESCE(SUM(g.population), 0) AS population
      FROM temp.replay_group_excluded x CROSS JOIN temp.replay_reference_files p ON p.path = x.path
      CROSS JOIN base.reference_group g ON g.path = x.path WHERE p.local = 0`).get().population as number;
  }
  const verified = new LRUCache<string, boolean>(4096);
  const verifyProbe = (probe: string, digest: string): boolean => {
    const key = JSON.stringify([probe, digest]);
    const previous = verified.get(key);
    if (previous !== undefined) return previous;
    const admitted = verify(probe, digest);
    verified.set(key, admitted);
    return admitted;
  };
  // An appended prerequisite adds to the phase length without shifting the
  // earlier ranks. It can still move the first dependent batch.
  const prerequisiteBatches = Math.ceil(((lastFile?.total ?? 0) + appendedPrerequisites) / batchSize);
  file: for (const p of choices.iterate()) {
    const proposed = runs.all(p.path);
    const changed = contactRanges?.get(p.path);
    const keep = (ranges: readonly RawRange[]) => proposed.map(run => unchangedRanges(run.first_raw, run.last_raw, ranges));
    let retained = changed && keep(changed);
    const basePopulation = () => proposed.reduce((sum, run) => sum + Number(run.population), 0);
    const population = () => retained
      ? retained.reduce((sum, run) => sum + run.reduce((size, range) => size + range.last - range.first + 1, 0), 0)
      : basePopulation();
    if (retained) {
      const remaining = population();
      if (rejected) rejected.contactChanged += basePopulation() - remaining;
      if (remaining === 0) continue;
    }
    const planCohort = () => {
      const cohort: ReplayReferenceGroup[] = [];
      const basePrerequisiteBatches = proposed[0]?.prerequisite_batches;
      let sameDependentRanks = Number.isSafeInteger(basePrerequisiteBatches) && basePrerequisiteBatches >= 0;
      let sameBatches = true;
      for (const [index, run] of proposed.entries()) {
        const phase = run.phase ?? 'dependent';
        if (phase !== 'prerequisite' && phase !== 'dependent') return undefined;
        const prerequisite = phase === 'prerequisite';
        const origin = prerequisite ? 0 : prerequisiteBatches;
        const prior = prerequisite ? p.prior_prerequisites + run.prior_raw - run.prior_dependent
          : p.prior_dependents + run.prior_dependent;
        const phaseBatch = Math.floor(prior / batchSize);
        const batch = origin + phaseBatch;
        const baseRank = prerequisite ? run.prerequisite_start : run.dependent_start;
        const baseOrigin = prerequisite ? 0 : run.prerequisite_batches;
        const validBaseRank = Number.isSafeInteger(baseRank) && baseRank >= 0 &&
          Number.isSafeInteger(baseOrigin) && baseOrigin >= 0 &&
          baseOrigin + Math.floor(baseRank / batchSize) === run.batch &&
          baseRank % batchSize + run.population <= batchSize;
        if (p.language === 'python' && run.phase !== undefined) {
          // The Python proof excludes edge reads. Keep the same phase-local
          // window even if edits move the run inside it.
          if (!validBaseRank || Math.floor(baseRank / batchSize) !== phaseBatch) return undefined;
        } else {
          if (prerequisite) return undefined;
          sameBatches &&= batch === run.batch;
          sameDependentRanks &&= validBaseRank && baseRank === prior && baseOrigin === basePrerequisiteBatches;
          if (!sameBatches && !sameDependentRanks) return undefined;
        }
        const phasePopulation = prerequisite ? p.prerequisites - run.prior_raw + run.prior_dependent
          : p.population - p.prerequisites - run.prior_dependent;
        if (!Number.isSafeInteger(prior) || prior < 0 ||
          run.population < 1 || run.population > phasePopulation || run.prior_raw + run.population > p.population ||
          run.first_raw !== p.raw_first + run.prior_raw || run.last_raw - run.first_raw + 1 !== run.population ||
          run.failed < 0 || run.failed > run.population || (prerequisite && run.failed !== 0) ||
          (run.first_edge === null) !== (run.last_edge === null)) return undefined;
        const first = p.first + run.prior_raw;
        const group = { phase, batch, phaseStart: prior, first, last: first + run.population - 1,
          rawStart: run.first_raw, rawEnd: run.last_raw,
          edgeStart: run.first_edge, edgeEnd: run.last_edge, failed: run.failed } satisfies ReplayReferenceGroup;
        const beforeBoundary = batchSize - prior % batchSize;
        const ranges = retained?.[index];
        if (!ranges && run.population <= beforeBoundary) {
          cohort.push(group);
          continue;
        }
        // A changed selector excludes its source-position closure. Keep the
        // complement in the same stream, splitting it at the fresh batch edge.
        if (!validBaseRank) return undefined;
        const cut = group.rawStart + beforeBoundary;
        for (const range of ranges ?? [{ first: group.rawStart, last: group.rawEnd }]) {
          if (range.first < cut && range.last >= cut) {
            const left = slice(group, run.batch, { first: range.first, last: cut - 1 });
            const right = slice(group, run.batch, { first: cut, last: range.last });
            if (!left || !right || left.edgeEnd !== null && right.edgeStart !== null && left.edgeEnd >= right.edgeStart) {
              return undefined;
            }
            cohort.push(left, right);
          } else {
            const part = slice(group, run.batch, range);
            if (!part) return undefined;
            cohort.push(part);
          }
        }
      }
      return cohort;
    };
    let cohort = planCohort();
    if (!cohort) {
      if (rejected) rejected.batchChanged += population();
      continue;
    }
    const proof = check.all(p.path);
    if (!proof.length && !hasCheck.get(p.path)) {
      if (rejected) rejected.probeChanged += population();
      continue;
    }
    const failedChecks: RawRange[] = [];
    for (const { probe, digest } of proof) {
      if (verifyProbe(probe, digest)) continue;
      const ranges = checkRanges?.all(p.path, probe, digest);
      if (!ranges?.length || ranges.some(({ first, last }) => !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < p.raw_first || last < first || last >= p.raw_first + p.population)) {
        if (rejected) rejected.probeChanged += population();
        continue file;
      }
      for (const range of ranges) failedChecks.push(range);
    }
    if (failedChecks.length) {
      const beforeChecks = population();
      const excludedRanges: RawRange[] = [];
      const allChanges = [...(changed ?? []), ...failedChecks].sort((a, b) => a.first - b.first);
      for (const { first, last } of allChanges) appendRange(excludedRanges, first, last);
      retained = keep(excludedRanges);
      const remaining = population();
      if (rejected) rejected.probeChanged += beforeChecks - remaining;
      if (remaining === 0) continue;
      const narrowed = planCohort();
      if (!narrowed) {
        if (rejected) rejected.batchChanged += remaining;
        continue;
      }
      cohort = narrowed;
    }
    for (const run of cohort) {
      const previous = groups.at(-1);
      // The same raw-to-replay offset and adjacent edge IDs let one range preserve both orders.
      if (previous && previous.phase === run.phase && previous.batch === run.batch && previous.last + 1 === run.first &&
        previous.rawEnd + 1 === run.rawStart &&
        previous.phaseStart + previous.last - previous.first + 1 === run.phaseStart &&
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
  return {
    groups,
    affected: contactRanges && ((path, rawId) => {
      const ranges = contactRanges.get(path);
      return ranges !== undefined && rangeAt(ranges, rawId) !== undefined;
    }),
  };
}
