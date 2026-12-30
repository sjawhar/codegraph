import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import { DEPENDENCY_STAGE_EDGES } from './replay-dependency-stage';
import { PATCH_EDGE_FIELDS, requirePatch } from './replay-patch-storage';
import { prepareResolutionEdgeCandidateLookup, type ReferencePhase } from './resolution-producers';

export type EdgeIdentity = Pick<Edge, 'source' | 'target' | 'kind' | 'line' | 'column'>;
export type AttemptRow = {
  source: string; target: string; kind: Edge['kind']; line: number | null; col: number | null;
  metadata: string | null; provenance: Edge['provenance'] | null;
};

type Contender = AttemptRow & { rawId: number; phase: ReferencePhase; attempt: number };

const phaseOrder: Record<ReferencePhase, number> = { prerequisite: 0, dependent: 1 };
const identityArgs = (edge: EdgeIdentity) => ({ source: edge.source, target: edge.target, kind: edge.kind,
  line: edge.line ?? -1, col: edge.column ?? -1 });
const where = `source = @source AND target = @target AND kind = @kind AND ifnull(line, -1) = @line AND ifnull(col, -1) = @col`;
const payloadFields = PATCH_EDGE_FIELDS.split(', ') as (keyof AttemptRow)[];

/** Settle only identities that an edited or re-evaluated producer could change. */
export function openReferenceEdgeArbitration(
  db: SqliteDatabase, retired: ReadonlySet<number>, rawOrdinal: (id: number) => number,
) {
  const seekBase = prepareResolutionEdgeCandidateLookup(db);
  requirePatch(seekBase, 'missing-base-edge-competitors');
  const source = db.prepare('SELECT 1 FROM temp.nodes WHERE id = ?');
  const baseOwner = db.prepare(`SELECT NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path) AS live
    FROM base.raw_unresolved_refs r WHERE r.rowid = ?`);
  const priorOverride = db.prepare('SELECT 1 FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?');
  const readAttempts = (schema: 'main' | 'prior_overlay') => db.prepare(`SELECT ${PATCH_EDGE_FIELDS}, raw_id AS rawId, phase, attempt
    FROM ${schema}.resolution_edge_attempts INDEXED BY resolution_attempts_identity WHERE ${where}`);
  const next = readAttempts('main');
  const prior = readAttempts('prior_overlay');
  const local = db.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM main.${DEPENDENCY_STAGE_EDGES} WHERE ${where}`);
  const old = db.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM temp.dependency_old_edges WHERE ${where}`);
  const raw = db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM temp.dependency_raw_edges WHERE ${where} LIMIT 1`);
  const withdraw = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_edge VALUES (?)');
  const removeLocal = db.prepare(`DELETE FROM main.${DEPENDENCY_STAGE_EDGES} WHERE id = ?`);
  const insert = db.prepare(`INSERT INTO main.${DEPENDENCY_STAGE_EDGES} (${PATCH_EDGE_FIELDS}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const dirty = new Map<string, EdgeIdentity>();
  const settledEdges = new Set<number>();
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
      if (row.rawId === null || row.phase === 'conformance' || row.phase === 'this-member' ||
          retired.has(row.rawId) || priorOverride.get(row.rawId) || !baseOwner.get(row.rawId)?.live) continue;
      result.push({ rawId: row.rawId, phase: row.phase, attempt: row.attempt,
        source: row.source, target: row.target, kind: row.kind, line: row.line, col: row.column,
        metadata: row.metadata, provenance: row.provenance });
    }
    return result;
  }
  function winner(edge: EdgeIdentity): AttemptRow | undefined {
    if (!source.get(edge.source) || !source.get(edge.target)) return;
    const extracted = raw.get(identityArgs(edge)) as AttemptRow | undefined;
    if (extracted) return extracted;
    let first: Contender | undefined;
    for (const attempt of candidates(edge)) {
      if (!first || phaseOrder[attempt.phase] < phaseOrder[first.phase] || attempt.phase === first.phase &&
          (rawOrdinal(attempt.rawId) < rawOrdinal(first.rawId) || attempt.rawId === first.rawId && attempt.attempt < first.attempt)) {
        first = attempt;
      }
    }
    return first;
  }
  return {
    affectAttempt(row: AttemptRow) {
      affect({ source: row.source, target: row.target, kind: row.kind, line: row.line ?? undefined, column: row.col ?? undefined });
    },
    affect,
    settledEdges,
    work,
    settle() {
      db.transaction(() => {
        for (const edge of dirty.values()) {
          work.identities++;
          const args = identityArgs(edge);
          const desired = winner(edge);
          const staged = local.get(args);
          const existing = old.get(args);
          if (existing) work.graphWrites += withdraw.run(existing.id).changes;
          if (staged && desired && payloadFields.every(field => staged[field] === desired[field])) {
            settledEdges.add(staged.id);
            continue;
          }
          if (staged) {
            work.graphWrites += removeLocal.run(staged.id).changes;
            settledEdges.delete(staged.id);
          }
          if (desired) {
            const result = insert.run(...payloadFields.map(field => desired[field]));
            work.graphWrites += result.changes;
            settledEdges.add(Number(result.lastInsertRowid));
          }
        }
      })();
      dirty.clear();
    },
  };
}
