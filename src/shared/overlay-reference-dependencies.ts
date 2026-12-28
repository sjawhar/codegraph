import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { UnresolvedRef } from '../resolution/types';
import { witnessedGroupContacts, type GroupContact } from './reference-group-dependencies';
import type { ReferenceOutcome, ReplayWitnessCapture } from './reference-witnesses';
import { EXTRACTION_RECEIPT } from './replay-extraction';

export interface OverlayReferenceInput {
  readonly path: string;
  readonly rawId: number;
  readonly local: boolean;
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
  fallback: 'missing-overlay-proof' | 'incomplete-overlay-proof';
}

interface OverlayReferenceSeek extends Omit<OverlayReferenceSeekWork, 'producers'> {
  producers: OverlayReferenceProducer[];
}

type ProducerWrite = {
  input: OverlayReferenceInput;
  ordinal: number | null;
  target: string | null;
  contacts: GroupContact[];
};

export class OverlayReferenceCapture implements ReplayWitnessCapture {
  private readonly receipt?: SqliteStatement;
  private readonly putProducer: SqliteStatement;
  private readonly putPosting: SqliteStatement;
  private readonly pending: ProducerWrite[] = [];

  constructor(private readonly db: SqliteDatabase, private readonly input: (ref: UnresolvedRef) => OverlayReferenceInput | undefined) {
    db.exec(`
      CREATE TABLE overlay_reference_proof (version INTEGER PRIMARY KEY);
      INSERT INTO overlay_reference_proof VALUES (1);
      CREATE TABLE overlay_reference_producers (
        id INTEGER PRIMARY KEY, path TEXT NOT NULL, base_raw_id INTEGER UNIQUE,
        extraction_ordinal INTEGER, target_node_id TEXT,
        UNIQUE (path, extraction_ordinal), CHECK ((base_raw_id IS NULL) != (extraction_ordinal IS NULL))
      );
      CREATE TABLE overlay_reference_posting (
        kind TEXT NOT NULL, key TEXT NOT NULL, producer_id INTEGER NOT NULL,
        PRIMARY KEY (kind, key, producer_id)
      ) WITHOUT ROWID;`);
    if (db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(EXTRACTION_RECEIPT)) {
      this.receipt = db.prepare(`SELECT unresolved_refs_after AS first, unresolved_refs_through AS last
        FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`);
    }
    this.putProducer = db.prepare(`INSERT INTO main.overlay_reference_producers
      (path, base_raw_id, extraction_ordinal, target_node_id) VALUES (?, ?, ?, ?)`);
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
    if (input.local) {
      const bounds = this.receipt?.get(input.path);
      if (!bounds || input.rawId <= bounds.first || input.rawId > bounds.last) return;
      ordinal = input.rawId - bounds.first;
    }
    contacts.push(['node', ref.fromNodeId]);
    if (target !== null) contacts.push(['node', target]);
    this.pending.push({ input, ordinal, target, contacts });
  }

  flush(): void {
    if (!this.pending.length) return;
    this.db.transaction(() => {
      for (const { input, ordinal, target, contacts } of this.pending) {
        const { lastInsertRowid } = this.putProducer.run(input.path, input.local ? null : input.rawId, ordinal, target);
        for (const [kind, key] of contacts) this.putPosting.run(kind, key, lastInsertRowid);
      }
    })();
    this.pending.length = 0;
  }
}

type OverlaySchema = 'main' | 'prior_overlay';

function hasOverlayReferenceProof(db: SqliteDatabase, schema: OverlaySchema): boolean {
  const tables = db.prepare(`SELECT count(*) AS n FROM ${schema}.sqlite_schema WHERE type = 'table'
    AND name IN ('overlay_reference_proof', 'overlay_reference_producers', 'overlay_reference_posting', ?)`);
  return tables.get(EXTRACTION_RECEIPT).n === 4 &&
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

export function seekPreviousOverlayReferences(db: SqliteDatabase): OverlayReferenceSeekWork {
  if (!hasOverlayReferenceProof(db, 'prior_overlay') || !db.prepare(`SELECT 1 FROM main.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(EXTRACTION_RECEIPT)) {
    return { postingsVisited: 0, producers: 0, fallback: 'missing-overlay-proof' };
  }
  const changes = db.prepare(`WITH paths AS MATERIALIZED (
    SELECT f.path FROM main.raw_files f
    LEFT JOIN main.${EXTRACTION_RECEIPT} n ON n.path = f.path
    LEFT JOIN prior_overlay.${EXTRACTION_RECEIPT} o ON o.path = f.path
    WHERE n.digest IS NULL OR o.digest IS NULL OR n.digest IS NOT o.digest OR n.signature IS NOT o.signature
    UNION SELECT f.path FROM prior_overlay.raw_files f WHERE NOT EXISTS (SELECT 1 FROM main.raw_files n WHERE n.path = f.path)
    UNION SELECT m.path FROM main.mask_path m WHERE NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path o WHERE o.path = m.path)
    UNION SELECT m.path FROM prior_overlay.mask_path m WHERE NOT EXISTS (SELECT 1 FROM main.mask_path n WHERE n.path = m.path)
  ), changed_nodes AS MATERIALIZED (
    SELECT n.id, n.name, n.qualified_name FROM paths p
    CROSS JOIN main.${EXTRACTION_RECEIPT} r ON r.path = p.path
    CROSS JOIN main.raw_nodes n ON n.raw_order > r.nodes_after AND n.raw_order <= r.nodes_through
    UNION ALL SELECT n.id, n.name, n.qualified_name FROM paths p
    CROSS JOIN prior_overlay.${EXTRACTION_RECEIPT} r ON r.path = p.path
    CROSS JOIN prior_overlay.raw_nodes n ON n.raw_order > r.nodes_after AND n.raw_order <= r.nodes_through
    UNION ALL SELECT n.id, n.name, n.qualified_name FROM paths p
    CROSS JOIN base.nodes n INDEXED BY idx_nodes_file_path ON n.file_path = p.path
  ) SELECT 'source' AS kind, path AS key FROM paths
    UNION SELECT 'graph-file', path FROM paths
    UNION SELECT 'name', name FROM changed_nodes
    UNION SELECT 'lower-name', lower(name) FROM changed_nodes
    UNION SELECT 'qualified', qualified_name FROM changed_nodes
    UNION SELECT 'node', id FROM changed_nodes`);
  function* contacts(): IterableIterator<GroupContact> {
    for (const { kind, key } of changes.iterate()) yield [kind, key];
  }
  const { postingsVisited, producers, fallback } = seekOverlayReferenceProducers(db, contacts(), 'prior_overlay');
  return { postingsVisited, producers: producers.length, fallback };
}
