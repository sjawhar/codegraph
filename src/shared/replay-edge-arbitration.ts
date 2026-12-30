import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import { DEPENDENCY_STAGE_EDGES } from './replay-dependency-stage';
import { requirePatch } from './replay-patch-storage';
import { EDGE_PAYLOAD, PATCH_EDGE_FIELDS } from './replay-row-fields';
import { prepareResolutionEdgeCandidateLookup, type DeferredReferencePhase, type ReferencePhase } from './resolution-producers';

export type EdgeIdentity = Pick<Edge, 'source' | 'target' | 'kind' | 'line' | 'column'>;
export type AttemptRow = {
  source: string; target: string; kind: Edge['kind']; line: number | null; col: number | null;
  metadata: string | null; provenance: Edge['provenance'] | null;
};

export type ReplayReferenceEdgePhase = ReferencePhase | DeferredReferencePhase;

export type ReplayEdgeOwner =
  | { phase: 'raw'; file: string; attempt: number }
  | { phase: ReplayReferenceEdgePhase; rawId: number; attempt: number };

type Contender = AttemptRow & { rawId: number; phase: ReplayReferenceEdgePhase; attempt: number; order: number };
type Winner = { payload: AttemptRow; owner: ReplayEdgeOwner };

const phaseOrder: Record<ReplayReferenceEdgePhase, number> = { prerequisite: 0, dependent: 1, conformance: 2, 'this-member': 3 };
const identityArgs = (edge: EdgeIdentity) => ({ source: edge.source, target: edge.target, kind: edge.kind,
  line: edge.line ?? -1, col: edge.column ?? -1 });
const where = `source = @source AND target = @target AND kind = @kind AND ifnull(line, -1) = @line AND ifnull(col, -1) = @col`;

/** Settle only identities that an edited or re-evaluated producer could change. */
export function openReferenceEdgeArbitration(
  db: SqliteDatabase, retired: ReadonlySet<number>, rawOrdinal: (id: number) => number,
) {
  const seekBase = prepareResolutionEdgeCandidateLookup(db);
  requirePatch(seekBase, 'missing-base-edge-competitors');
  const source = db.prepare('SELECT file_path FROM temp.nodes WHERE id = ?');
  const baseOwner = db.prepare(`SELECT NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path) AS live
    FROM base.raw_unresolved_refs r WHERE r.rowid = ?`);
  const priorOverride = db.prepare('SELECT 1 FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?');
  const readAttempts = (schema: 'main' | 'prior_overlay') => db.prepare(`SELECT ${PATCH_EDGE_FIELDS.split(', ').map(field => `a.${field}`).join(', ')},
    a.raw_id AS rawId, a.phase, a.attempt,
    (SELECT count(*) FROM ${schema}.resolution_edge_attempts p INDEXED BY resolution_attempts_producer
      WHERE p.raw_id = a.raw_id AND p.phase = a.phase AND p.batch = a.batch AND p.attempt < a.attempt) AS "order"
    FROM ${schema}.resolution_edge_attempts a INDEXED BY resolution_attempts_identity WHERE ${where}`);
  const next = readAttempts('main');
  const prior = readAttempts('prior_overlay');
  const baseOrder = db.prepare(`SELECT count(*) AS ordinal FROM base.resolution_edge_admission INDEXED BY resolution_admission_reference
    WHERE raw_id = ? AND phase = ? AND batch = ? AND attempt < ?`);
  const local = db.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM main.${DEPENDENCY_STAGE_EDGES} WHERE ${where}`);
  const old = db.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM temp.dependency_old_edges WHERE ${where}`);
  const raw = db.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM temp.dependency_raw_edges WHERE ${where} LIMIT 1`);
  const withdraw = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_edge VALUES (?)');
  const removeLocal = db.prepare(`DELETE FROM main.${DEPENDENCY_STAGE_EDGES} WHERE id = ?`);
  const insert = db.prepare(`INSERT INTO main.${DEPENDENCY_STAGE_EDGES} (${PATCH_EDGE_FIELDS}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const dirty = new Map<string, EdgeIdentity>();
  const settledEdges = new Set<number>();
  const owners = new Map<number, ReplayEdgeOwner>();
  const later = new Map<string, { edge: EdgeIdentity; phase: ReplayReferenceEdgePhase }>();
  const work = { identities: 0, candidateRows: 0, graphWrites: 0 };

  const affect = (identity: EdgeIdentity) => {
    const bound = identityArgs(identity);
    dirty.set(JSON.stringify(Object.values(bound)), identity);
  };
  function candidates(edge: EdgeIdentity): Contender[] {
    const args = identityArgs(edge);
    const result = next.all(args) as Contender[];
    const retained = prior.all(args) as Contender[];
    const base = seekBase!(edge);
    work.candidateRows += result.length + retained.length + base.length;
    for (const row of retained) if (!retired.has(row.rawId)) result.push(row);
    for (const row of base) {
      if (row.rawId === null ||
          retired.has(row.rawId) || priorOverride.get(row.rawId) || !baseOwner.get(row.rawId)?.live) continue;
      result.push({ rawId: row.rawId, phase: row.phase, attempt: row.attempt,
        order: baseOrder.get(row.rawId, row.phase, row.batch, row.attempt).ordinal,
        source: row.source, target: row.target, kind: row.kind, line: row.line, col: row.column,
        metadata: row.metadata, provenance: row.provenance });
    }
    return result;
  }
  function winner(edge: EdgeIdentity, address: string, through: ReplayReferenceEdgePhase): Winner | undefined {
    const owner = source.get(edge.source);
    if (!owner || !source.get(edge.target)) return;
    const extracted = raw.get(identityArgs(edge)) as (AttemptRow & { id: number }) | undefined;
    if (extracted) return { payload: extracted, owner: { phase: 'raw', file: owner.file_path, attempt: Math.abs(extracted.id) } };
    let first: Contender | undefined;
    for (const attempt of candidates(edge)) {
      if (phaseOrder[attempt.phase] > phaseOrder[through]) {
        const pending = later.get(address);
        if (!pending || phaseOrder[attempt.phase] < phaseOrder[pending.phase]) later.set(address, { edge, phase: attempt.phase });
        continue;
      }
      if (!first || phaseOrder[attempt.phase] < phaseOrder[first.phase] || attempt.phase === first.phase &&
          (rawOrdinal(attempt.rawId) < rawOrdinal(first.rawId) || attempt.rawId === first.rawId && attempt.order < first.order)) {
        first = attempt;
      }
    }
    return first && { payload: first, owner: { phase: first.phase, rawId: first.rawId, attempt: first.order } };
  }
  return {
    affectAttempt(row: AttemptRow) {
      affect({ source: row.source, target: row.target, kind: row.kind, line: row.line ?? undefined, column: row.col ?? undefined });
    },
    affect,
    settledEdges,
    owners,
    work,
    settle(through: ReplayReferenceEdgePhase = 'dependent') {
      for (const [address, pending] of later) {
        if (phaseOrder[pending.phase] <= phaseOrder[through] && !dirty.has(address)) dirty.set(address, pending.edge);
      }
      db.transaction(() => {
        for (const [address, edge] of dirty) {
          work.identities++;
          const args = identityArgs(edge);
          later.delete(address);
          const desired = winner(edge, address, through);
          const staged = local.get(args);
          const existing = old.get(args);
          if (existing) work.graphWrites += withdraw.run(existing.id).changes;
          if (staged && desired && EDGE_PAYLOAD.every(field => staged[field] === desired.payload[field])) {
            settledEdges.add(staged.id);
            owners.set(staged.id, desired.owner);
            continue;
          }
          if (staged) {
            work.graphWrites += removeLocal.run(staged.id).changes;
            settledEdges.delete(staged.id);
            owners.delete(staged.id);
          }
          if (desired) {
            const result = insert.run(...EDGE_PAYLOAD.map(field => desired.payload[field]));
            work.graphWrites += result.changes;
            const id = Number(result.lastInsertRowid);
            settledEdges.add(id);
            owners.set(id, desired.owner);
          }
        }
      })();
      dirty.clear();
    },
  };
}
