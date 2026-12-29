import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { OVERLAY_BASE_EDGE_ORDER } from './attachment';
import type { ReplayWork } from './replay-facts';
import { overlayEdgeOrdinalRanges, type EdgeOrdinalRange, type RawEdgeGroups } from './replay-edge-groups';
import { replayGapTable, type ReplayGroupAdmission, type ReplayReferenceGroup } from './replay-reference-groups';

const PAGE_BITS = 4096;
const EDGE_PAYLOAD = ['source', 'target', 'kind', 'metadata', 'line', 'col', 'provenance'] as const;
const COLUMNS = EDGE_PAYLOAD.join(', ');

type Register = (name: string, fn: ((id: number) => number) | (() => number)) => void;

const edgeActivations = new WeakMap<SqliteDatabase, EdgeActivation>();
const rawGroupReaders = new WeakMap<SqliteDatabase, RawEdgeGroups>();
const groupAdmissions = new WeakMap<SqliteDatabase, { state: ReplayGroupAdmission; reserve: (count: number) => number }>();

export function admitReplayReferenceGroup(db: SqliteDatabase, group: ReplayReferenceGroup): void {
  const entry = groupAdmissions.get(db);
  if (!entry) throw new Error('Missing stage group admission state');
  entry.state.admit(group, entry.reserve);
}

/** Row IDs are sparse after ignored inserts. Allocate activation pages only where there are live matches. */
class EdgeActivation {
  private readonly pages = new Map<number, Uint32Array>();
  private readonly undo: Array<[id: number, ordinal: number]> = [];
  private depth = 0;

  constructor(private nextOrdinal: number) {}

  ordinal(id: number): number {
    return this.pages.get(Math.floor(id / PAGE_BITS))?.[id % PAGE_BITS] ?? 0;
  }

  *ordinalRanges(): IterableIterator<EdgeOrdinalRange> {
    let range: EdgeOrdinalRange | undefined;
    for (const [index, page] of [...this.pages].sort(([a], [b]) => a - b)) {
      for (let slot = 0; slot < page.length; slot++) {
        const ordinal = page[slot]!;
        if (ordinal === 0) continue;
        const id = index * PAGE_BITS + slot;
        const offset = ordinal - id;
        if (range && range.last + 1 === id && range.offset === offset) {
          range.last = id;
        } else {
          if (range) yield range;
          range = { first: id, last: id, offset };
        }
      }
    }
    if (range) yield range;
  }

  next(count = 1): number {
    if (this.nextOrdinal + count > 0xffff_ffff) throw new Error('Replay exceeded its edge ordinal space');
    const first = this.nextOrdinal + 1;
    this.nextOrdinal += count;
    return first;
  }

  set(id: number, ordinal: number): number {
    const pageNumber = Math.floor(id / PAGE_BITS);
    let page = this.pages.get(pageNumber);
    const offset = id % PAGE_BITS;
    const previous = page?.[offset] ?? 0;
    if (previous === ordinal) return ordinal;
    if (!page) this.pages.set(pageNumber, (page = new Uint32Array(PAGE_BITS)));
    if (this.depth > 0) this.undo.push([id, previous]);
    page[offset] = ordinal;
    return ordinal;
  }

  atomic<T>(write: () => T): T {
    const checkpoint = this.undo.length;
    const beforeNext = this.nextOrdinal;
    this.depth++;
    try {
      return write();
    } catch (error) {
      for (let i = this.undo.length - 1; i >= checkpoint; i--) {
        const [id, prior] = this.undo[i]!;
        this.pages.get(Math.floor(id / PAGE_BITS))![id % PAGE_BITS] = prior;
      }
      this.undo.length = checkpoint;
      this.nextOrdinal = beforeNext;
      throw error;
    } finally {
      if (--this.depth === 0) this.undo.length = 0;
    }
  }
}

function identity(row: string, candidate: string): string {
  return `${row}.source = ${candidate}.source AND ${row}.target = ${candidate}.target AND ${row}.kind = ${candidate}.kind
    AND IFNULL(${row}.line, -1) = IFNULL(${candidate}.line, -1) AND IFNULL(${row}.col, -1) = IFNULL(${candidate}.col, -1)`;
}

export function installReplayEdges(db: SqliteDatabase, register: Register, work?: ReplayWork, raw?: RawEdgeGroups,
  groups?: ReplayGroupAdmission): SqliteDatabase {
  const activation = new EdgeActivation(raw?.lastRawOrder ?? 0);
  register('replay_edge_ordinal', (id) => activation.ordinal(id) || groups?.edgeOrdinal(id) || 0);
  if (groups) {
    register('replay_base_reference_ordinal', (id) => groups.referenceOrdinal(id));
    register('replay_retained_reference_ordinal', (id) => groups.retainedReferenceOrdinal(id));
  }
  register('replay_edge_activate', (id) => {
    if (work?.measured) work.baseEdgesActivated++;
    return activation.set(id, activation.next());
  });
  register('replay_edge_deactivate', (id) => {
    groups?.withdrawEdge(id);
    return activation.set(id, 0);
  });
  register('replay_edge_next', () => activation.next());
  if (work?.measured) {
    register('replay_edge_attempt', () => ++work.edgeInsertAttempts);
    register('replay_edge_written', () => ++work.mainEdgesWritten);
    register('replay_edge_seal_visit', () => ++work.sealEdgesVisited);
  }
  if (raw) {
    register('replay_raw_edge_ordinal', (id) => raw.ordinal(id));
    register('replay_raw_edge_withdraw', (id) => { raw.withdraw(id); return 0; });
  }
  const noRawConflict = raw ? `AND NOT EXISTS (SELECT 1 FROM temp.replay_raw_edges r WHERE ${identity('r', 'NEW')})` : '';
  const payload = `b.metadata IS NEW.metadata AND b.provenance IS NEW.provenance AND b.line IS NEW.line AND b.col IS NEW.col`;
  const fromNew = EDGE_PAYLOAD.map((name) => `NEW.${name}`).join(', ');
  // Base IDs identify the active base arm; negative IDs identify newly written rows.
  // Preserve fresh edge admission order separately for parameter-flow evidence.
  db.exec(`
    ALTER TABLE main.edges RENAME TO replay_edges;
    ${work?.measured ? `CREATE TEMP TRIGGER replay_edge_write_count AFTER INSERT ON main.replay_edges
      BEGIN SELECT replay_edge_written(); END;` : ''}
    ${raw ? `CREATE TEMP VIEW replay_raw_edges AS
      SELECT b.id, ${COLUMNS}, replay_raw_edge_ordinal(b.id) AS replay_order FROM base.edges b
      WHERE b.id <= ${raw.lastRawId} AND replay_raw_edge_ordinal(b.id) != 0
        AND NOT EXISTS (SELECT 1 FROM base.raw_edge_other_final x WHERE x.id = b.id)
      UNION ALL SELECT ${raw.lastFinalId} + r.id AS id, ${COLUMNS}, replay_raw_edge_ordinal(${raw.lastFinalId} + r.id)
        FROM base.raw_edges r WHERE replay_raw_edge_ordinal(${raw.lastFinalId} + r.id) != 0;` : ''}
    CREATE TEMP VIEW edges AS
      SELECT -id AS id, ${COLUMNS}, id AS replay_order FROM main.replay_edges
      UNION ALL SELECT id, ${COLUMNS}, replay_edge_ordinal(id) AS replay_order FROM base.edges WHERE replay_edge_ordinal(id) != 0
      ${raw ? 'UNION ALL SELECT * FROM temp.replay_raw_edges' : ''};
    CREATE TEMP TRIGGER replay_insert_edge INSTEAD OF INSERT ON edges BEGIN
      ${work?.measured ? 'SELECT replay_edge_attempt();' : ''}
      INSERT OR IGNORE INTO replay_edges (id, ${COLUMNS})
        SELECT replay_edge_next(), ${fromNew}
        WHERE NOT EXISTS (SELECT 1 FROM base.edges b WHERE ${identity('b', 'NEW')}
          AND (replay_edge_ordinal(b.id) != 0 OR (${payload})))
          AND NOT EXISTS (SELECT 1 FROM main.replay_edges s WHERE ${identity('s', 'NEW')}) ${noRawConflict};
      SELECT replay_edge_activate(b.id) FROM base.edges b WHERE ${identity('b', 'NEW')}
        AND (${payload}) AND replay_edge_ordinal(b.id) = 0
        AND NOT EXISTS (SELECT 1 FROM main.replay_edges s WHERE ${identity('s', 'NEW')}) ${noRawConflict};
    END;
    CREATE TEMP TRIGGER replay_delete_edge INSTEAD OF DELETE ON edges BEGIN
      ${raw ? 'SELECT replay_raw_edge_withdraw(OLD.id) WHERE EXISTS (SELECT 1 FROM temp.replay_raw_edges WHERE id = OLD.id);' : ''}
      DELETE FROM replay_edges WHERE id = -OLD.id;
      SELECT replay_edge_deactivate(OLD.id) WHERE OLD.id > 0;
    END;
  `);

  // A statement failure rolls back its trigger writes; a failed outer transaction
  // also rolls back every successful inner statement's bitmap mutations.
  const groupAtomic = <T>(write: () => T): T => groups ? groups.atomic(write) : write();
  const atomic = <T>(write: () => T): T => activation.atomic(() => raw ? raw.atomic(() => groupAtomic(write)) : groupAtomic(write));
  let inReplayTransaction = false;
  const logical: SqliteDatabase = {
    replayStorage: true,
    get open() { return db.open; },
    get inTransaction() { return db.inTransaction; },
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { ...stmt, run: (...args) => atomic(() => stmt.run(...args)) };
    },
    exec(sql) { atomic(() => db.exec(sql)); },
    pragma(sql, options) { return db.pragma(sql, options); },
    transaction(fn, options) {
      const transaction = db.transaction(fn, options);
      return (...args) => {
        // A nested adapter transaction has no savepoint. If its caller
        // catches an error, preserve both the SQL writes and their ordinals.
        if (inReplayTransaction) return transaction(...args);
        return atomic(() => {
          inReplayTransaction = true;
          try { return transaction(...args); }
          finally { inReplayTransaction = false; }
        });
      };
    },
    close() { db.close(); },
  };
  edgeActivations.set(logical, activation);
  if (raw) rawGroupReaders.set(logical, raw);
  if (groups) groupAdmissions.set(logical, { state: groups, reserve: count => activation.next(count) });
  return logical;
}

function sealBaseEdgeOrder(db: SqliteDatabase, ranges: Iterable<EdgeOrdinalRange>): void {
  let pending: EdgeOrdinalRange | undefined;
  let insert: SqliteStatement | undefined;
  for (const range of ranges) {
    if (range.offset === 0) continue;
    if (!insert) {
      db.exec(`CREATE TABLE main.${OVERLAY_BASE_EDGE_ORDER} (
        first_id INTEGER PRIMARY KEY, last_id INTEGER NOT NULL, offset INTEGER NOT NULL
      );
      CREATE INDEX main.overlay_base_edge_order_max ON ${OVERLAY_BASE_EDGE_ORDER}(last_id + offset);`);
      insert = db.prepare(`INSERT INTO main.${OVERLAY_BASE_EDGE_ORDER} VALUES (?, ?, ?)`);
    }
    if (pending && pending.last + 1 === range.first && pending.offset === range.offset) {
      pending.last = range.last;
    } else {
      if (pending) insert.run(pending.first, pending.last, pending.offset);
      pending = { ...range };
    }
  }
  if (pending) insert!.run(pending.first, pending.last, pending.offset);
}

export function sealReplayEdges(db: SqliteDatabase, work?: ReplayWork): void {
  const raw = rawGroupReaders.get(db);
  const groups = groupAdmissions.get(db)?.state;
  const visit = work?.measured ? 'replay_edge_seal_visit() AND ' : '';
  db.transaction(() => {
    const admitted = groups?.edgeRanges() ?? [];
    const gaps = replayGapTable(db, 'edge', admitted);
    const inherited = overlayEdgeOrdinalRanges(raw?.ordinalRanges() ?? [], admitted);
    const activated = edgeActivations.get(db)!.ordinalRanges();
    sealBaseEdgeOrder(db, overlayEdgeOrdinalRanges(inherited, activated));
    const fromBase = raw
      ? `${gaps ? `${gaps} gap CROSS JOIN base.raw_edge_other_final x ON x.id BETWEEN gap.first AND gap.last` : 'base.raw_edge_other_final x'}
        CROSS JOIN base.edges b ON b.id = x.id`
      : `${gaps ? `${gaps} gap CROSS JOIN base.edges b ON b.id BETWEEN gap.first AND gap.last` : 'base.edges b'}`;
    // Publication hides edges incident on a masked base node. Copy live rows
    // at their replay ordinals, which are unoccupied in the local arm.
    db.exec(`INSERT INTO main.replay_edges (id, ${COLUMNS}) WITH incident AS (
      SELECT b.id FROM main.mask_node m CROSS JOIN base.edges b INDEXED BY idx_edges_source_kind ON b.source = m.node_id
      UNION SELECT b.id FROM main.mask_node m CROSS JOIN base.edges b INDEXED BY idx_edges_target_kind ON b.target = m.node_id
    ) SELECT ${raw ? 'coalesce(nullif(replay_edge_ordinal(b.id), 0), replay_raw_edge_ordinal(b.id))' : 'replay_edge_ordinal(b.id)'},
      ${EDGE_PAYLOAD.map(name => `b.${name}`).join(', ')}
      FROM incident i CROSS JOIN base.edges b ON b.id = i.id
      WHERE ${visit}(replay_edge_ordinal(b.id) != 0 ${raw ? 'OR EXISTS (SELECT 1 FROM temp.replay_raw_edges r WHERE r.id = b.id)' : ''});`);
    db.exec(`INSERT INTO main.mask_edge SELECT b.id FROM ${fromBase}
      WHERE ${visit}replay_edge_ordinal(b.id) = 0 AND NOT EXISTS (
        SELECT 1 FROM main.mask_node n WHERE n.node_id = b.source OR n.node_id = b.target
      );`);
    if (groups) {
      const withdraw = db.prepare(`INSERT OR IGNORE INTO main.mask_edge(base_id)
        SELECT id FROM base.edges WHERE id = ? AND ${visit}replay_edge_ordinal(id) = 0`);
      for (const id of groups.maskedEdgeCandidates()) withdraw.run(id);
    }
    if (raw) {
      raw.sealWithdrawn(db, work);
      db.exec(`INSERT INTO main.replay_edges (id, ${COLUMNS}) SELECT replay_order, ${COLUMNS}
        FROM temp.replay_raw_edges WHERE id > ${raw.lastFinalId}`);
    }
    db.exec('DROP VIEW temp.edges');
    if (raw) db.exec('DROP VIEW temp.replay_raw_edges');
    if (work?.measured) db.exec('DROP TRIGGER temp.replay_edge_write_count');
  })();
}
