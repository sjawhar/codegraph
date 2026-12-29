import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { UnresolvedRef } from '../resolution/types';
import { witnessedGroupContacts, type GroupContact } from './reference-group-dependencies';
import type { ReferenceOutcome, ReplayWitnessCapture } from './reference-witnesses';
import { EXTRACTION_RECEIPT } from './replay-extraction';

export interface OverlayReferenceInput {
  readonly path: string;
  readonly rawId: number;
  readonly local: boolean;
  readonly localOrdinal?: number;
  readonly captureCarryProof?: boolean;
}

type OverlayReferenceIdentity =
  | { origin: 'base'; path: string; rawId: number }
  | { origin: 'local'; path: string; ordinal: number; digest: string; signature: string };

interface OverlayReferenceProducer {
  identity: OverlayReferenceIdentity;
  outcome: 'resolved' | 'failed';
  targetNodeId?: string;
}

export interface OverlayReferenceSeekWork {
  postingsVisited: number;
  producers: number;
  pathsCompared?: number;
  pathsVisited?: number;
  fallback: 'missing-overlay-proof' | 'incomplete-overlay-proof' | 'missing-changed-paths';
}

interface OverlayReferenceSeek extends Omit<OverlayReferenceSeekWork, 'producers'> {
  producers: OverlayReferenceProducer[];
}

export function createOverlayReferenceTables(db: SqliteDatabase): void {
  db.exec(`CREATE TABLE overlay_reference_proof (version INTEGER PRIMARY KEY);
    INSERT INTO overlay_reference_proof VALUES (1);
    CREATE TABLE overlay_reference_producers (
      id INTEGER PRIMARY KEY, path TEXT NOT NULL, base_raw_id INTEGER UNIQUE,
      extraction_ordinal INTEGER, target_node_id TEXT, carry_checks TEXT,
      UNIQUE (path, extraction_ordinal), CHECK ((base_raw_id IS NULL) != (extraction_ordinal IS NULL))
    );
    CREATE TABLE overlay_reference_posting (
      kind TEXT NOT NULL, key TEXT NOT NULL, producer_id INTEGER NOT NULL,
      PRIMARY KEY (kind, key, producer_id)
    ) WITHOUT ROWID;
    CREATE INDEX overlay_reference_posting_by_producer ON overlay_reference_posting(producer_id);`);
}

type ProducerWrite = {
  input: OverlayReferenceInput;
  ordinal: number | null;
  target: string | null;
  carryChecks: string | null;
  contacts: GroupContact[];
};

export class OverlayReferenceCapture implements ReplayWitnessCapture {
  private readonly receipt?: SqliteStatement;
  private readonly putProducer: SqliteStatement;
  private readonly indexedSource: SqliteStatement;
  private readonly uniqueName: SqliteStatement;
  private readonly uniqueQualifiedName: SqliteStatement;
  private readonly putPosting: SqliteStatement;
  private readonly pending: ProducerWrite[] = [];

  constructor(private readonly db: SqliteDatabase, private readonly input: (ref: UnresolvedRef) => OverlayReferenceInput | undefined,
    private readonly append?: (table: 'overlay_reference_producers' | 'overlay_reference_posting', changes: number) => void) {
    if (!append) createOverlayReferenceTables(db);
    if (db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(EXTRACTION_RECEIPT)) {
      this.receipt = db.prepare(`SELECT unresolved_refs_after AS first, unresolved_refs_through AS last
        FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`);
    }
    this.putProducer = db.prepare(`INSERT INTO main.overlay_reference_producers
      (path, base_raw_id, extraction_ordinal, target_node_id, carry_checks) VALUES (?, ?, ?, ?, ?)`);
    this.indexedSource = db.prepare('SELECT 1 FROM files WHERE path = ?');
    this.uniqueName = db.prepare('SELECT 1 FROM nodes WHERE name = ? LIMIT 1 OFFSET 1');
    this.uniqueQualifiedName = db.prepare('SELECT 1 FROM nodes WHERE qualified_name = ? LIMIT 1 OFFSET 1');
    this.putPosting = db.prepare(`INSERT OR IGNORE INTO main.overlay_reference_posting VALUES (?, ?, ?)`);
  }

  accepts(ref: UnresolvedRef): boolean {
    return ref.language === 'go' && ref.referenceKind === 'calls' && this.input(ref) !== undefined;
  }

  record(ref: UnresolvedRef, outcome: ReferenceOutcome, probes: string, matchesBase: boolean): void {
    const input = this.input(ref);
    if (!input || (!input.local && matchesBase) || outcome.result?.alsoTargets?.length) return;
    const target = outcome.result?.targetNodeId ?? null;
    const contacts = witnessedGroupContacts(probes, 'go', target !== null);
    if (!contacts) return;
    let ordinal: number | null = null;
    if (input.localOrdinal !== undefined) {
      ordinal = input.localOrdinal;
    } else if (input.local) {
      const bounds = this.receipt?.get(input.path);
      if (!bounds || input.rawId <= bounds.first || input.rawId > bounds.last) return;
      ordinal = input.rawId - bounds.first;
    }
    contacts.push(['node', ref.fromNodeId]);
    if (target !== null) contacts.push(['node', target]);
    const carryChecks = input.captureCarryProof && !input.local && target !== null && contacts.every(([kind, key]) =>
      kind !== 'source' || this.indexedSource.get(key) !== undefined) ? this.carryChecks(probes) : null;
    this.pending.push({ input, ordinal, target, carryChecks, contacts });
  }

  private carryChecks(serialized: string): string | null {
    const checks: Array<[string, string]> = [];
    // Whole-name probes with a single answer cannot change with file order
    // alone. The postings still invalidate them when a definition changes.
    for (const [probe, digest] of JSON.parse(serialized) as Array<[string, string]>) {
      const [method, args] = JSON.parse(probe) as [string, string[]];
      if ((method === 'getNodesByName' && this.uniqueName.get(args[0])) ||
          (method === 'getMethodMatches' && this.uniqueName.get(args[1])) ||
          (method === 'getNodesByQualifiedName' && this.uniqueQualifiedName.get(args[0]))) return null;
      if (method === 'getGoPackageDir' || method === 'ambientInputs' || method === 'frameworkOrder') {
        checks.push([probe, digest]);
      }
    }
    return JSON.stringify(checks);
  }

  flush(): void {
    if (!this.pending.length) return;
    this.db.transaction(() => {
      for (const { input, ordinal, target, carryChecks, contacts } of this.pending) {
        const { lastInsertRowid, changes } = this.putProducer.run(input.path, input.local ? null : input.rawId, ordinal, target, carryChecks);
        this.append?.('overlay_reference_producers', changes);
        for (const [kind, key] of contacts) {
          const write = this.putPosting.run(kind, key, lastInsertRowid);
          this.append?.('overlay_reference_posting', write.changes);
        }
      }
    })();
    this.pending.length = 0;
  }
}

type OverlaySchema = 'main' | 'prior_overlay';

export function hasOverlayReferenceProof(db: SqliteDatabase, schema: OverlaySchema): boolean {
  const info = (table: string) => db.prepare(`PRAGMA ${schema}.table_info(${table})`).all();
  const hasColumns = (table: string, names: readonly string[]) => {
    const fields = info(table);
    return names.every(name => fields.some(field => field.name === name));
  };
  const hasKey = (table: string, names: readonly string[]) => {
    const key = info(table).filter(field => field.pk > 0).sort((a, b) => a.pk - b.pk);
    return key.length === names.length && names.every((name, index) => key[index]!.name === name);
  };
  return hasKey('overlay_reference_proof', ['version']) &&
    hasKey('overlay_reference_producers', ['id']) &&
    hasColumns('overlay_reference_producers', ['path', 'base_raw_id', 'extraction_ordinal', 'target_node_id']) &&
    hasKey('overlay_reference_posting', ['kind', 'key', 'producer_id']) &&
    hasKey(EXTRACTION_RECEIPT, ['path']) &&
    hasColumns(EXTRACTION_RECEIPT, ['digest', 'signature', 'unresolved_refs_through', 'unresolved_refs_after',
      'nodes_after', 'nodes_through']) &&
    hasKey('raw_nodes', ['raw_order']) && hasColumns('raw_nodes', ['id', 'name', 'qualified_name']) &&
    db.prepare(`SELECT 1 FROM ${schema}.overlay_reference_proof WHERE version = 1`).get() !== undefined;
}

export function seekOverlayReferenceProducers(
  db: SqliteDatabase, contacts: Iterable<GroupContact>, schema: OverlaySchema = 'main',
): OverlayReferenceSeek {
  if (!hasOverlayReferenceProof(db, schema)) {
    return { postingsVisited: 0, producers: [], fallback: 'missing-overlay-proof' };
  }
  const seek = db.prepare(`SELECT p.id, p.path, p.base_raw_id, p.extraction_ordinal, p.target_node_id,
      r.digest, r.signature, r.unresolved_refs_through - r.unresolved_refs_after AS population
    FROM ${schema}.overlay_reference_posting k
    CROSS JOIN ${schema}.overlay_reference_producers p ON p.id = k.producer_id
    LEFT JOIN ${schema}.${EXTRACTION_RECEIPT} r ON p.base_raw_id IS NULL AND r.path = p.path
    WHERE k.kind = ? AND k.key = ?`);
  const selected = new Map<number, OverlayReferenceProducer>();
  const keys = new Set<string>();
  let postingsVisited = 0;
  for (const contact of contacts) {
    const key = JSON.stringify(contact);
    if (keys.has(key)) continue;
    keys.add(key);
    for (const row of seek.iterate(...contact)) {
      postingsVisited++;
      if (selected.has(row.id)) continue;
      let identity: OverlayReferenceIdentity;
      if (Number.isSafeInteger(row.base_raw_id) && row.base_raw_id > 0) {
        identity = { origin: 'base', path: row.path, rawId: row.base_raw_id };
      } else if (typeof row.digest === 'string' && typeof row.signature === 'string' &&
          Number.isSafeInteger(row.extraction_ordinal) && row.extraction_ordinal > 0 && row.extraction_ordinal <= row.population) {
        identity = { origin: 'local', path: row.path, ordinal: row.extraction_ordinal, digest: row.digest, signature: row.signature };
      } else continue;
      selected.set(row.id, row.target_node_id === null ? { identity, outcome: 'failed' }
        : { identity, outcome: 'resolved', targetNodeId: row.target_node_id });
    }
  }
  // These receipts cover witnessed Go calls in the dense feed. The full resolver
  // still owns deferred inputs, other kinds, and changes to unkeyed probes.
  return { postingsVisited, producers: [...selected.values()], fallback: 'incomplete-overlay-proof' };
}

export function overlayReferenceContacts(db: SqliteDatabase, paths: readonly string[], hasPrior: boolean): GroupContact[] {
  const localNodes = (schema: OverlaySchema) => `
    SELECT n.id, n.name, n.qualified_name FROM paths p
    CROSS JOIN ${schema}.${EXTRACTION_RECEIPT} r ON r.path = p.path
    CROSS JOIN ${schema}.raw_nodes n ON n.raw_order > r.nodes_after AND n.raw_order <= r.nodes_through`;
  const changes = db.prepare(`WITH paths AS MATERIALIZED (
    SELECT value AS path FROM json_each(?)
  ), changed_nodes AS MATERIALIZED (
    ${localNodes('main')}
    ${hasPrior ? `UNION ALL ${localNodes('prior_overlay')}` : ''}
    UNION ALL SELECT n.id, n.name, n.qualified_name FROM paths p
    CROSS JOIN base.nodes n INDEXED BY idx_nodes_file_path ON n.file_path = p.path
  ) SELECT 'source' AS kind, path AS key FROM paths
  UNION SELECT 'graph-file', path FROM paths
  UNION SELECT 'name', name FROM changed_nodes
  UNION SELECT 'lower-name', lower(name) FROM changed_nodes
  UNION SELECT 'qualified', qualified_name FROM changed_nodes
  UNION SELECT 'node', id FROM changed_nodes`);
  return changes.all(JSON.stringify(paths)).map(({ kind, key }) => [kind, key]);
}
