import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge, UnresolvedReference } from '../types';
import { safeJsonParse } from '../utils';

export const GO_EDGE_RECEIPT = 'overlay_reference_edge';
const CARRIED = 'temp.affected_carried_producer';
const POSTINGS = 'temp.affected_carried_posting';
const CANDIDATES = 'temp.affected_edge_candidate';
const EDGE_COLUMNS = 'source, target, kind, metadata, line, col, provenance';

export interface CarriedGoCalls {
  readonly slots: readonly { rawId: number; edgeId: number }[];
  readonly checks: readonly [probe: string, digest: string][];
  readonly postings: number;
}

export function snapshotCarriedGoCalls(
  db: SqliteDatabase, selected: readonly number[], expected: number, population: number,
): CarriedGoCalls | undefined {
  if (!db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`).get(GO_EDGE_RECEIPT) ||
      !db.prepare('PRAGMA prior_overlay.table_info(overlay_reference_producers)').all().some(row => row.name === 'carry_checks')) {
    return undefined;
  }
  db.exec(`CREATE TEMP TABLE ${CARRIED} (
    id INTEGER PRIMARY KEY, path TEXT NOT NULL, raw_id INTEGER UNIQUE, target_node_id TEXT, carry_checks TEXT,
    edge_id INTEGER UNIQUE, source TEXT, kind TEXT, metadata TEXT, line INTEGER, col INTEGER, provenance TEXT);`);
  db.prepare(`INSERT INTO ${CARRIED}
    SELECT p.id, p.path, p.base_raw_id, p.target_node_id, p.carry_checks,
      e.id, e.source, e.kind, e.metadata, e.line, e.col, e.provenance
    FROM prior_overlay.overlay_reference_producers p
    LEFT JOIN prior_overlay.${GO_EDGE_RECEIPT} r ON r.raw_id = p.base_raw_id
    LEFT JOIN prior_overlay.edges e ON e.id = r.edge_id AND e.target = p.target_node_id
    WHERE p.base_raw_id IS NULL OR p.base_raw_id NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(selected));
  const slots: Array<{ rawId: number; edgeId: number }> = [];
  const checks = new Map<string, string>();
  const existing = db.prepare(`SELECT 1 FROM edges WHERE source = ? AND target = ? AND kind = ?
    AND ifnull(line, -1) = ? AND ifnull(col, -1) = ? LIMIT 1`);
  const nodes = db.prepare('SELECT 1 FROM nodes WHERE id = ? LIMIT 2');
  const seenNodes = new Set<string>();
  for (const row of db.prepare(`SELECT * FROM ${CARRIED} ORDER BY raw_id`).iterate()) {
    if (!Number.isSafeInteger(row.raw_id) || row.raw_id < 1 || row.raw_id > population ||
        !Number.isSafeInteger(row.edge_id) || row.edge_id < 1 || row.kind !== 'calls' ||
        row.source == null || row.target_node_id == null || typeof row.carry_checks !== 'string' ||
        existing.get(row.source, row.target_node_id, row.kind, row.line ?? -1, row.col ?? -1)) return undefined;
    for (const id of [row.source, row.target_node_id]) {
      if (seenNodes.has(id)) continue;
      if (nodes.all(id).length !== 1) return undefined;
      seenNodes.add(id);
    }
    const parsed = safeJsonParse<unknown>(row.carry_checks, null);
    if (!Array.isArray(parsed)) return undefined;
    for (const check of parsed) {
      if (!Array.isArray(check) || check.length !== 2 || typeof check[0] !== 'string' || typeof check[1] !== 'string') return undefined;
      const previous = checks.get(check[0]);
      if (previous !== undefined && previous !== check[1]) return undefined;
      checks.set(check[0], check[1]);
    }
    slots.push({ rawId: row.raw_id, edgeId: row.edge_id });
  }
  if (slots.length !== expected) return undefined;
  // A selected occurrence at the same position could produce the same edge.
  // The sealed all-failed base has an identical parked row for its location.
  db.exec(`CREATE INDEX temp.affected_carried_position ON affected_carried_producer(source, ifnull(line, -1), ifnull(col, -1))`);
  const position = db.prepare(`SELECT EXISTS (
    SELECT 1 FROM ${CARRIED} c WHERE c.source = b.from_node_id AND ifnull(c.line, -1) = ifnull(b.line, -1)
      AND ifnull(c.col, -1) = ifnull(b.col, -1)) AS competes FROM base.unresolved_refs b WHERE b.id = ?`);
  for (const rawId of selected) if (position.get(rawId)?.competes !== 0) return undefined;
  db.exec(`CREATE TEMP TABLE ${POSTINGS} AS SELECT k.kind, k.key, k.producer_id
    FROM prior_overlay.overlay_reference_posting k JOIN ${CARRIED} c ON c.id = k.producer_id`);
  const postings = db.prepare(`SELECT count(*) AS n FROM ${POSTINGS}`).get().n;
  return { slots, checks: [...checks], postings };
}

export function prepareGoEdgeReceipts(db: SqliteDatabase, carried: CarriedGoCalls | undefined): void {
  db.exec(`CREATE TEMP TABLE ${CANDIDATES} (
    raw_id INTEGER PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
    metadata TEXT, line INTEGER, col INTEGER, provenance TEXT);`);
  if (!carried) return;
  db.transaction(() => {
    db.exec(`INSERT INTO main.overlay_reference_producers (id, path, base_raw_id, target_node_id, carry_checks)
      SELECT id, path, raw_id, target_node_id, carry_checks FROM ${CARRIED};
      INSERT INTO main.overlay_reference_posting (kind, key, producer_id) SELECT kind, key, producer_id FROM ${POSTINGS};
      INSERT INTO ${CANDIDATES} SELECT raw_id, source, target_node_id, kind, metadata, line, col, provenance FROM ${CARRIED};`);
  })();
}

export function carriedGoProducerCount(db: SqliteDatabase): number {
  if (!db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE name = 'affected_carried_producer'`).get()) return 0;
  return db.prepare(`SELECT count(*) AS n FROM ${CARRIED}`).get().n;
}

export function prepareCarriedGoCallAdmission(db: SqliteDatabase): (rawId: number) => void {
  const insert = db.prepare(`INSERT INTO edges (${EDGE_COLUMNS})
    SELECT ${EDGE_COLUMNS} FROM ${CANDIDATES} WHERE raw_id = ?`);
  return rawId => { insert.run(rawId); };
}

function occurrenceKey(source: string, line: number | null | undefined, column: number | null | undefined, name: string): string {
  return JSON.stringify([source, line ?? -1, column ?? -1, name]);
}

export function captureGoEdgeCandidates(db: SqliteDatabase, rows: readonly UnresolvedReference[], edges: readonly Edge[]): void {
  const locations = new Map<string, number | null>();
  for (const row of rows) {
    const key = occurrenceKey(row.fromNodeId, row.line, row.column, row.referenceName);
    locations.set(key, locations.has(key) ? null : row.rowId ?? null);
  }
  const attempts = new Map<number, Edge | null>();
  for (const edge of edges) {
    const name = edge.metadata?.refName;
    if (typeof name !== 'string') continue;
    const id = locations.get(occurrenceKey(edge.source, edge.line, edge.column, name));
    if (id != null) attempts.set(id, attempts.has(id) ? null : edge);
  }
  const existing = db.prepare(`SELECT 1 FROM edges WHERE source = ? AND target = ? AND kind = ?
    AND ifnull(line, -1) = ? AND ifnull(col, -1) = ? LIMIT 1`);
  const put = db.prepare(`INSERT INTO ${CANDIDATES} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    for (const [id, edge] of attempts) {
      if (edge?.kind !== 'calls' || existing.get(edge.source, edge.target, edge.kind, edge.line ?? -1, edge.column ?? -1)) continue;
      put.run(id, edge.source, edge.target, edge.kind, edge.metadata ? JSON.stringify(edge.metadata) : null,
        edge.line ?? null, edge.column ?? null, edge.provenance ?? null);
    }
  })();
}

export function sealGoEdgeReceipts(db: SqliteDatabase, certificate: string): void {
  // The phase attempt can be superseded by synthesis or flow. Only reference
  // a published payload when it is still byte-equal to the original attempt.
  db.exec(`CREATE TABLE main.${GO_EDGE_RECEIPT} (raw_id INTEGER PRIMARY KEY, edge_id INTEGER NOT NULL UNIQUE);
    INSERT INTO main.${GO_EDGE_RECEIPT}
      SELECT a.raw_id, e.id FROM ${CANDIDATES} a
      CROSS JOIN main.overlay_reference_producers p ON p.base_raw_id = a.raw_id AND p.target_node_id = a.target
      CROSS JOIN main.replay_edges e ON e.source = a.source AND e.target = a.target AND e.kind = a.kind
        AND ifnull(e.line, -1) = ifnull(a.line, -1) AND ifnull(e.col, -1) = ifnull(a.col, -1)
      WHERE p.carry_checks IS NOT NULL AND e.metadata IS a.metadata AND e.provenance IS a.provenance
        AND e.line IS a.line AND e.col IS a.col;
    ${['INSERT', 'UPDATE', 'DELETE'].map(op => `CREATE TRIGGER go_edge_receipt_${op.toLowerCase()}
      AFTER ${op} ON ${GO_EDGE_RECEIPT} BEGIN DELETE FROM ${certificate}; END;`).join('\n')}
    ${['INSERT', 'UPDATE', 'DELETE'].map(op => `CREATE TRIGGER go_edge_receipt_payload_${op.toLowerCase()}
      AFTER ${op} ON replay_edges WHEN EXISTS (SELECT 1 FROM ${GO_EDGE_RECEIPT} WHERE edge_id = ${op === 'INSERT' ? 'NEW' : 'OLD'}.id)
      BEGIN DELETE FROM ${certificate}; END;`).join('\n')}`);
}
