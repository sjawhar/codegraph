import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { GO_RECEIVER_KINDS, type GoOwnershipPass, type GoOwnershipRead, type OwnershipCandidate, type ReceiverKey } from '../resolution/go-method-ownership';
import type { Edge, Node } from '../types';

const VERSION = 1;
const KINDS_SQL = GO_RECEIVER_KINDS.map(value => `'${value}'`).join(', ');

export interface GoOwnershipWork {
  mode: 'exact' | 'bounded';
  producerVisits: number;
  edgeInsertAttempts: number;
  candidateVisits: number;
}

export function installGoOwnershipCandidateIndex(db: SqliteDatabase, table: 'nodes' | 'replay_nodes'): void {
  const slashPath = `replace(file_path, char(92), '/')`;
  // Trim the suffix after the last slash, then its delimiter. The
  // normalization matches the resolver and needs no connection-local UDF.
  const directory = `rtrim(rtrim(${slashPath}, replace(${slashPath}, '/', '')), '/')`;
  const schema = table === 'nodes' ? 'main' : 'temp';
  db.exec(`CREATE TABLE ${schema}.go_ownership_type (
    directory TEXT NOT NULL, name TEXT NOT NULL, file_path TEXT NOT NULL, start_line INTEGER NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY(directory, name, file_path, start_line, id)
  ) WITHOUT ROWID;
  INSERT INTO ${schema}.go_ownership_type
    SELECT ${directory}, name, file_path, start_line, id FROM main.${table}
    WHERE language = 'go' AND kind IN (${KINDS_SQL});
  CREATE INDEX ${schema}.go_ownership_type_id ON go_ownership_type(id);`);
}

export function goOwnershipCandidates(db: SqliteDatabase): (directory: string, name: string) => OwnershipCandidate[] {
  const seek = db.prepare(`SELECT id FROM main.go_ownership_type WHERE directory = ? AND name = ? ORDER BY file_path, start_line, id`);
  return (directory, name) => seek.all(directory, name) as OwnershipCandidate[];
}

export class GoOwnershipCapture {
  private firstEdge: number | null = null;
  private lastEdge: number | null = null;
  private captured = false;
  private complete = true;

  constructor(private readonly db: SqliteDatabase) {}

  start(): GoOwnershipPass {
    const db = this.db;
    installGoOwnershipCandidateIndex(db, 'nodes');
    db.exec(`CREATE TABLE main.go_ownership_meta (version INTEGER PRIMARY KEY, first_edge INTEGER, last_edge INTEGER);
      CREATE TABLE main.go_ownership_producer (
        method_id TEXT PRIMARY KEY, directory TEXT, receiver TEXT, line INTEGER NOT NULL,
        candidates TEXT NOT NULL, winner INTEGER, source TEXT
      ) WITHOUT ROWID;
      CREATE INDEX main.go_ownership_receiver ON go_ownership_producer(directory, receiver, method_id);
      CREATE TABLE main.go_ownership_parent (
        parent_id TEXT NOT NULL, method_id TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT,
        PRIMARY KEY (parent_id, method_id, ordinal)
      ) WITHOUT ROWID;`);
    const producer = db.prepare('INSERT INTO main.go_ownership_producer VALUES (?, ?, ?, ?, ?, NULL, NULL)');
    const parent = db.prepare('INSERT INTO main.go_ownership_parent VALUES (?, ?, ?, ?)');
    const winner = db.prepare('UPDATE main.go_ownership_producer SET winner = ?, source = ? WHERE method_id = ?');
    this.captured = true;
    return {
      observe: ({ method, receiver, parents, candidates }: GoOwnershipRead) => {
        producer.run(method.id, receiver?.directory ?? null, receiver?.name ?? null, method.startLine,
          JSON.stringify(candidates.map(({ id }) => id)));
        for (let ordinal = 0; ordinal < parents.length; ordinal++) {
          const value = parents[ordinal]!;
          parent.run(value.id, method.id, ordinal, value.kind);
        }
      },
      insert: (edges, queries) => {
        queries.insertEdges(edges, (attempt, outcome, edgeId) => {
          if (outcome !== 'inserted' || edgeId === null) { this.complete = false; return; }
          const edge = edges[attempt]!;
          winner.run(edgeId, edge.source, edge.target);
          this.firstEdge = Math.min(this.firstEdge ?? edgeId, edgeId);
          this.lastEdge = Math.max(this.lastEdge ?? edgeId, edgeId);
        });
      },
    };
  }

  seal(): void {
    if (!this.captured || !this.complete) return;
    const db = this.db;
    // The phase arm may reuse an ID range only if each physical row in it is
    // an actual winner and its final row still has the phase-visible payload.
    const invalid = db.prepare(`SELECT 1 FROM main.go_ownership_producer p
      LEFT JOIN main.edges e ON e.id = p.winner WHERE p.winner IS NOT NULL AND (e.id IS NULL
        OR e.source IS NOT p.source OR e.target IS NOT p.method_id OR e.kind IS NOT 'contains' OR e.line IS NOT p.line
        OR e.col IS NOT NULL OR e.provenance IS NOT NULL OR e.metadata IS NOT '{"synthesizedBy":"go-method-contains"}') LIMIT 1`).get();
    if (invalid) return;
    const count = db.prepare('SELECT count(*) AS n FROM main.edges WHERE id BETWEEN ? AND ?');
    if (count.get(this.firstEdge, this.lastEdge)?.n !== db.prepare('SELECT count(winner) AS n FROM main.go_ownership_producer').get()?.n) return;
    db.prepare('INSERT INTO main.go_ownership_meta VALUES (?, ?, ?)').run(VERSION, this.firstEdge, this.lastEdge);
    for (const table of ['go_ownership_producer', 'go_ownership_parent', 'go_ownership_type']) {
      for (const operation of ['insert', 'update', 'delete']) {
        db.exec(`CREATE TRIGGER main.${table}_${operation} AFTER ${operation} ON ${table}
          BEGIN DELETE FROM go_ownership_meta; END;`);
      }
    }
  }
}

interface ReplayGoOwnershipOptions {
  forceExact: boolean;
  allowBounded: boolean;
  activate: (first: number, last: number, dirtyWinners: readonly number[]) => void;
  checkpoint?: (point: 'input' | 'output') => void;
}

export class GoOwnershipReplay {
  readonly work: GoOwnershipWork = { mode: 'exact', producerVisits: 0, edgeInsertAttempts: 0, candidateVisits: 0 };

  constructor(private readonly db: SqliteDatabase, private readonly options: ReplayGoOwnershipOptions) {}

  start(queries: QueryBuilder): GoOwnershipPass {
    const pass: GoOwnershipPass = {
      before: () => this.options.checkpoint?.('input'),
      after: () => this.options.checkpoint?.('output'),
      observe: ({ candidates }) => {
        this.work.producerVisits++;
        this.work.candidateVisits += candidates.length;
      },
      insert: (edges: Edge[], writer) => {
        this.work.edgeInsertAttempts += edges.length;
        writer.insertEdges(edges);
      },
    };
    if (this.options.forceExact || !this.options.allowBounded) return pass;
    const db = this.db;
    const seal = db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'go_ownership_meta'`).get() &&
      db.prepare('SELECT first_edge, last_edge FROM base.go_ownership_meta WHERE version = ?').get(VERSION);
    if (!seal) return pass;
    installGoOwnershipCandidateIndex(db, 'replay_nodes');
    db.exec(`CREATE TEMP TABLE dirty_go_method (id TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT OR IGNORE INTO dirty_go_method SELECT p.method_id FROM main.mask_node m
        CROSS JOIN base.go_ownership_producer p ON p.method_id = m.node_id;
      INSERT OR IGNORE INTO dirty_go_method SELECT n.id FROM main.replay_nodes n WHERE kind = 'method' AND language = 'go';
      INSERT OR IGNORE INTO dirty_go_method SELECT p.method_id FROM main.mask_node m
        CROSS JOIN base.go_ownership_parent p ON p.parent_id = m.node_id;
      INSERT OR IGNORE INTO dirty_go_method SELECT p.method_id FROM main.replay_nodes n
        CROSS JOIN base.go_ownership_parent p ON p.parent_id = n.id;
      INSERT OR IGNORE INTO dirty_go_method SELECT p.method_id FROM main.mask_node m
        CROSS JOIN base.go_ownership_type t ON t.id = m.node_id
        CROSS JOIN base.go_ownership_producer p ON p.directory = t.directory AND p.receiver = t.name;
      INSERT OR IGNORE INTO dirty_go_method SELECT p.method_id FROM temp.go_ownership_type t
        CROSS JOIN base.go_ownership_producer p ON p.directory = t.directory AND p.receiver = t.name;
      INSERT OR IGNORE INTO dirty_go_method SELECT target FROM main.raw_edges WHERE kind = 'contains';`);
    db.exec(`INSERT OR IGNORE INTO temp.dirty_go_method SELECT target FROM temp.go_ownership_early_contains;
      DELETE FROM temp.go_ownership_tracking;`);
    const dirty = db.prepare(`SELECT id FROM (
      SELECT n.id, n.file_path, n.start_line FROM temp.dirty_go_method d CROSS JOIN main.replay_nodes n ON n.id = d.id
        WHERE n.language = 'go' AND n.kind = 'method'
      UNION ALL
      SELECT n.id, n.file_path, n.start_line FROM temp.dirty_go_method d CROSS JOIN base.nodes n ON n.id = d.id
        WHERE n.language = 'go' AND n.kind = 'method'
          AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = n.id)
    ) ORDER BY file_path, start_line, id`);
    const former = db.prepare(`SELECT p.winner FROM temp.dirty_go_method d CROSS JOIN base.go_ownership_producer p ON p.method_id = d.id
      WHERE p.winner IS NOT NULL`);
    const seek = db.prepare(`SELECT id FROM (
      SELECT id, file_path, start_line FROM temp.go_ownership_type WHERE directory = ? AND name = ?
      UNION ALL
      SELECT t.id, t.file_path, t.start_line FROM base.go_ownership_type t WHERE t.directory = ? AND t.name = ?
        AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = t.id)
    ) ORDER BY file_path, start_line, id`);
    this.work.mode = 'bounded';
    const checkpoint = pass.before;
    pass.before = () => {
      checkpoint?.();
      if (seal.first_edge !== null && seal.last_edge !== null) {
        const ids = former.all().map(({ winner }) => Number(winner));
        this.options.activate(Number(seal.first_edge), Number(seal.last_edge), ids);
      }
    };
    pass.methods = (function* (): IterableIterator<Node> {
      for (const { id } of dirty.iterate()) {
        const node = queries.getNodeById(id);
        if (!node) throw new Error('An indexed Go ownership producer disappeared');
        yield node;
      }
    })();
    pass.lookup = ({ directory, name }: ReceiverKey) => seek.all(directory, name, directory, name) as OwnershipCandidate[];
    return pass;
  }
}
