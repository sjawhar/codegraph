import type { SqliteDatabase } from '../db/sqlite-adapter';

const PAGE_BITS = 4096;
const EDGE_PAYLOAD = ['source', 'target', 'kind', 'metadata', 'line', 'col', 'provenance'] as const;
const COLUMNS = EDGE_PAYLOAD.join(', ');

type Register = (name: string, fn: ((id: number) => number) | (() => number)) => void;

/** Row IDs are sparse after ignored inserts. Allocate activation pages only where there are live matches. */
class EdgeActivation {
  private readonly pages = new Map<number, Uint32Array>();
  private readonly undo: Array<[id: number, ordinal: number]> = [];
  private nextOrdinal = 0;
  private depth = 0;

  ordinal(id: number): number {
    return this.pages.get(Math.floor(id / PAGE_BITS))?.[id % PAGE_BITS] ?? 0;
  }

  next(): number {
    if (this.nextOrdinal === 0xffff_ffff) throw new Error('Replay exceeded its edge ordinal space');
    return ++this.nextOrdinal;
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

export function installReplayEdges(db: SqliteDatabase, register: Register): SqliteDatabase {
  const activation = new EdgeActivation();
  register('replay_edge_ordinal', (id) => activation.ordinal(id));
  register('replay_edge_activate', (id) => activation.set(id, activation.next()));
  register('replay_edge_deactivate', (id) => activation.set(id, 0));
  register('replay_edge_next', () => activation.next());
  const payload = `b.metadata IS NEW.metadata AND b.provenance IS NEW.provenance AND b.line IS NEW.line AND b.col IS NEW.col`;
  const fromNew = EDGE_PAYLOAD.map((name) => `NEW.${name}`).join(', ');
  // Base IDs identify the active base arm; negative IDs identify newly written rows.
  // Preserve fresh edge admission order separately for parameter-flow evidence.
  db.exec(`
    ALTER TABLE main.edges RENAME TO replay_edges;
    CREATE TEMP VIEW edges AS
      SELECT -id AS id, ${COLUMNS}, id AS replay_order FROM main.replay_edges
      UNION ALL SELECT id, ${COLUMNS}, replay_edge_ordinal(id) AS replay_order FROM base.edges WHERE replay_edge_ordinal(id) != 0;
    CREATE TEMP TRIGGER replay_insert_edge INSTEAD OF INSERT ON edges BEGIN
      INSERT OR IGNORE INTO replay_edges (id, ${COLUMNS})
        SELECT replay_edge_next(), ${fromNew}
        WHERE NOT EXISTS (SELECT 1 FROM base.edges b WHERE ${identity('b', 'NEW')}
          AND (replay_edge_ordinal(b.id) != 0 OR (${payload})))
          AND NOT EXISTS (SELECT 1 FROM main.replay_edges s WHERE ${identity('s', 'NEW')});
      SELECT replay_edge_activate(b.id) FROM base.edges b WHERE ${identity('b', 'NEW')}
        AND (${payload}) AND replay_edge_ordinal(b.id) = 0
        AND NOT EXISTS (SELECT 1 FROM main.replay_edges s WHERE ${identity('s', 'NEW')});
    END;
    CREATE TEMP TRIGGER replay_delete_edge INSTEAD OF DELETE ON edges BEGIN
      DELETE FROM replay_edges WHERE id = -OLD.id;
      SELECT replay_edge_deactivate(OLD.id) WHERE OLD.id > 0;
    END;
  `);

  // A statement failure rolls back its trigger writes; a failed outer transaction
  // also rolls back every successful inner statement's bitmap mutations.
  return {
    replayStorage: true,
    get open() { return db.open; },
    get inTransaction() { return db.inTransaction; },
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { ...stmt, run: (...args) => activation.atomic(() => stmt.run(...args)) };
    },
    exec(sql) { activation.atomic(() => db.exec(sql)); },
    pragma(sql, options) { return db.pragma(sql, options); },
    transaction(fn, options) {
      const transaction = db.transaction(fn, options);
      return (...args) => activation.atomic(() => transaction(...args));
    },
    close() { db.close(); },
  };
}

export function sealReplayEdges(db: SqliteDatabase): void {
  db.transaction(() => {
    // A published overlay masks every edge incident on a replaced node, even
    // when the replacement kept its ID. Reinstate only edges replay activated.
    db.exec(`INSERT INTO main.replay_edges (${COLUMNS}) SELECT ${COLUMNS} FROM base.edges b
      WHERE replay_edge_ordinal(b.id) != 0 AND EXISTS (
        SELECT 1 FROM main.mask_node n WHERE n.node_id = b.source OR n.node_id = b.target
      );
      INSERT INTO main.mask_edge SELECT b.id FROM base.edges b
      WHERE replay_edge_ordinal(b.id) = 0 AND NOT EXISTS (
        SELECT 1 FROM main.mask_node n WHERE n.node_id = b.source OR n.node_id = b.target
      );
      DROP VIEW temp.edges;
    `);
  })();
}
