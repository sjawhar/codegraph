import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import type { BundleSynthesisPhase, BundleSynthesisStageResult, SynthesisChangedLookup } from './replay-bundle-synthesis';
import { readBaseSynthesisEdgeSpan } from './replay-base-schedule';
import { DEPENDENCY_STAGE_EDGES } from './replay-dependency-stage';
import { REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import { requirePatch } from './replay-patch-storage';
import { requireIntact } from './replay-refusals';
import { PRIOR_FRAMEWORK_REFERENCES } from './replay-reference-bundles';
import { EDGE_PAYLOAD, PATCH_EDGE_FIELDS } from './replay-row-fields';
import { openSynthesisEdgeOrder, synthesisAttempt, synthesisEdgePhase, synthesisOwnerPhase,
  type ReplaySynthesisEdgeOwner, type SynthesisEdgeOrder } from './replay-synthesis-edge-order';
import type { SynthesisPair, SynthesisRegistryDelta } from './scoped-synthesis';
import { prepareResolutionEdgeCandidateLookup, type DeferredReferencePhase, type ReferencePhase } from './resolution-producers';

export type EdgeIdentity = Pick<Edge, 'source' | 'target' | 'kind' | 'line' | 'column'>;
export type AttemptRow = {
  source: string; target: string; kind: Edge['kind']; line: number | null; col: number | null;
  metadata: string | null; provenance: Edge['provenance'] | null;
};
type StoredEdge = AttemptRow & { id: number };

export type ReplayReferenceEdgePhase = ReferencePhase | DeferredReferencePhase;
type EdgePhase = ReplayReferenceEdgePhase | BundleSynthesisPhase;

export type ReplayEdgeOwner =
  | { phase: 'raw'; file: string; attempt: number }
  | { phase: ReplayReferenceEdgePhase; rawId: number; attempt: number }
  | ReplaySynthesisEdgeOwner;

type Contender = AttemptRow & { rawId: number; phase: ReplayReferenceEdgePhase; attempt: number; order: number };
type Winner = { payload: AttemptRow; owner: ReplayEdgeOwner };

const phaseOrder: Record<EdgePhase, number> = {
  prerequisite: 0, dependent: 1, goMethodContains: 2, goImplements: 3, registry: 4, conformance: 5, 'this-member': 6,
};
const identityArgs = (edge: EdgeIdentity) => ({ source: edge.source, target: edge.target, kind: edge.kind,
  line: edge.line ?? -1, col: edge.column ?? -1 });
const where = `source = @source AND target = @target AND kind = @kind AND ifnull(line, -1) = @line AND ifnull(col, -1) = @col`;
const addressOf = (edge: EdgeIdentity) => JSON.stringify(Object.values(identityArgs(edge)));
const samePayload = (a: AttemptRow, b: AttemptRow) => EDGE_PAYLOAD.every(field => a[field] === b[field]);

function changedEdgeInputs(edges: Iterable<EdgeIdentity>) {
  const pairs = new Map<string, SynthesisPair>();
  const lookups = new Map<string, SynthesisChangedLookup>();
  for (const edge of edges) {
    const { source, target, kind } = edge;
    pairs.set(JSON.stringify([source, target]), { source, target });
    for (const [direction, endpoint] of [['outgoing', source], ['incoming', target]] as const) {
      const key = JSON.stringify([endpoint, kind]);
      const lookup = { kind: direction, key };
      lookups.set(JSON.stringify([direction, key]), lookup);
    }
  }
  return { competingPairs: pairs.values(), changedLookups: lookups.values() };
}

/** Settle only identities that an edited or re-evaluated producer could change. */
export function openReferenceEdgeArbitration(
  db: SqliteDatabase, retired: ReadonlySet<number>, rawOrdinal: (id: number) => number,
  scopedSynthesis = false,
) {
  const seekBase = prepareResolutionEdgeCandidateLookup(db);
  requireIntact(seekBase, 'missing-base-dependency-schedule');
  const source = db.prepare('SELECT file_path FROM temp.nodes WHERE id = ?');
  const baseOwner = db.prepare(`SELECT NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path) AS live
    FROM base.raw_unresolved_refs r WHERE r.rowid = ?`);
  const baseFramework = db.prepare(`SELECT 1 FROM temp.${PRIOR_FRAMEWORK_REFERENCES} WHERE basal = 1 AND id = ?`);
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
  const span = scopedSynthesis ? readBaseSynthesisEdgeSpan(db) : undefined;
  const priorSynthesis = scopedSynthesis && db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(REPLAY_EDGE_ORDER_WINNERS) &&
    db.prepare(`SELECT owner FROM prior_overlay.${REPLAY_EDGE_ORDER_WINNERS} WHERE edge_id = ? AND phase = 'synthesis'`);
  const raw = db.prepare(`SELECT id, ${PATCH_EDGE_FIELDS} FROM temp.dependency_raw_edges WHERE ${where} LIMIT 1`);
  const withdraw = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_edge VALUES (?)');
  const withdrawn = db.prepare('SELECT 1 FROM temp.dependency_withdrawn_edge WHERE id = ?');
  const removeLocal = db.prepare(`DELETE FROM main.${DEPENDENCY_STAGE_EDGES} WHERE id = ?`);
  const insert = db.prepare(`INSERT INTO main.${DEPENDENCY_STAGE_EDGES} (${PATCH_EDGE_FIELDS}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const dirty = new Map<string, EdgeIdentity>();
  const ordinary = new Map<string, EdgeIdentity>();
  const synthesis = new Map<string, Map<BundleSynthesisPhase, Winner | null>>();
  let synthesisOrder: SynthesisEdgeOrder | undefined;
  let synthesisPhase = phaseOrder.dependent;
  const settledEdges = new Set<number>();
  const owners = new Map<number, ReplayEdgeOwner>();
  const later = new Map<string, { edge: EdgeIdentity; phase: EdgePhase }>();
  let lastSettledPhase = -1;
  const work = { identities: 0, candidateRows: 0, graphWrites: 0 };

  const affect = (identity: EdgeIdentity) => {
    const address = addressOf(identity);
    dirty.set(address, identity);
    if (scopedSynthesis && synthesisPhase === phaseOrder.dependent) ordinary.set(address, identity);
  };
  const touchAttempt = (row: AttemptRow) => affect({
    source: row.source, target: row.target, kind: row.kind, line: row.line ?? undefined, column: row.col ?? undefined,
  });
  const inheritedPhase = (edge: StoredEdge): BundleSynthesisPhase | undefined => {
    if (edge.id < 0) {
      return span && -edge.id > span.after && -edge.id <= span.through ? synthesisEdgePhase(edge.metadata) : undefined;
    }
    const receipt = priorSynthesis ? priorSynthesis.get(edge.id) : undefined;
    return receipt ? synthesisOwnerPhase(receipt.owner) ?? 'registry' : undefined;
  };
  function inheritedOwner(edge: StoredEdge): ReplaySynthesisEdgeOwner {
    if (edge.id > 0) {
      const row = priorSynthesis ? priorSynthesis.get(edge.id) : undefined;
      requirePatch(row && synthesisOwnerPhase(row.owner), 'missing-prior-synthesis-winner');
      return { phase: 'synthesis', position: row.owner };
    }
    synthesisOrder ??= openSynthesisEdgeOrder(db);
    requireIntact(synthesisOrder, 'unproved-synthesis-proposal-receipt');
    // The base build seals a proposal for every edge it inserts in its synthesis span.
    const base = synthesisOrder.baseOwner(edge);
    requireIntact(base, 'damaged-synthesis-proposal-receipt');
    return base;
  }
  // A replaced endpoint masks its incident base rows at publication. Seek those
  // synthesis identities now, including rows whose producer lived in a retained file.
  const fields = PATCH_EDGE_FIELDS.split(', ').map(field => `e.${field}`).join(', ');
  for (const endpoint of ['source', 'target']) {
    if (span && span.through > span.after) {
      const seek = db.prepare(`SELECT ${fields}
        FROM temp.dependency_touched_node n
        CROSS JOIN base.edges e INDEXED BY idx_edges_${endpoint}_kind ON e.${endpoint} = n.id
        WHERE e.id > ? AND e.id <= ?
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_edge m WHERE m.base_id = e.id)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.source)
          AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = e.target)`);
      for (const edge of seek.iterate(span.after, span.through) as Iterable<AttemptRow>) touchAttempt(edge);
    }
    if (priorSynthesis) {
      const seek = db.prepare(`SELECT ${fields}
        FROM temp.dependency_touched_node n
        CROSS JOIN prior_overlay.edges e INDEXED BY idx_edges_${endpoint}_kind ON e.${endpoint} = n.id
        CROSS JOIN prior_overlay.${REPLAY_EDGE_ORDER_WINNERS} w ON w.edge_id = e.id
        WHERE w.phase = 'synthesis'`);
      for (const edge of seek.iterate() as Iterable<AttemptRow>) touchAttempt(edge);
    }
  }
  function candidates(edge: EdgeIdentity): Contender[] {
    const args = identityArgs(edge);
    const result = next.all(args) as Contender[];
    const retained = prior.all(args) as Contender[];
    const base = seekBase!(edge);
    work.candidateRows += result.length + retained.length + base.length;
    for (const row of retained) if (!retired.has(row.rawId)) result.push(row);
    for (const row of base) {
      if (row.rawId === null || retired.has(row.rawId) || priorOverride.get(row.rawId)) continue;
      const owner = baseOwner.get(row.rawId);
      if (!(owner ? owner.live : baseFramework.get(row.rawId))) continue;
      result.push({ rawId: row.rawId, phase: row.phase, attempt: row.attempt,
        order: baseOrder.get(row.rawId, row.phase, row.batch, row.attempt).ordinal,
        source: row.source, target: row.target, kind: row.kind, line: row.line, col: row.column,
        metadata: row.metadata, provenance: row.provenance });
    }
    return result;
  }
  function winner(edge: EdgeIdentity, address: string, through: EdgePhase, existing?: StoredEdge): Winner | undefined {
    const owner = source.get(edge.source);
    if (!owner || !source.get(edge.target)) return;
    const extracted = raw.get(identityArgs(edge)) as (AttemptRow & { id: number }) | undefined;
    if (extracted) return { payload: extracted, owner: { phase: 'raw', file: owner.file_path, attempt: Math.abs(extracted.id) } };
    let first: Contender | undefined;
    const pend = (phase: EdgePhase) => {
      const pending = later.get(address);
      if (!pending || phaseOrder[phase] < phaseOrder[pending.phase]) later.set(address, { edge, phase });
    };
    for (const attempt of candidates(edge)) {
      if (phaseOrder[attempt.phase] > phaseOrder[through]) {
        pend(attempt.phase);
        continue;
      }
      if (!first || phaseOrder[attempt.phase] < phaseOrder[first.phase] || attempt.phase === first.phase &&
          (rawOrdinal(attempt.rawId) < rawOrdinal(first.rawId) || attempt.rawId === first.rawId && attempt.order < first.order)) {
        first = attempt;
      }
    }
    const changes = synthesis.get(address);
    const retained = existing && inheritedPhase(existing);
    if (retained && !changes?.has(retained) && phaseOrder[retained] > phaseOrder[through]) pend(retained);
    for (const phase of ['goMethodContains', 'goImplements', 'registry'] as const) {
      if (phaseOrder[phase] > phaseOrder[through] || first && phaseOrder[first.phase] < phaseOrder[phase]) break;
      const replacement = changes?.get(phase);
      if (replacement) return replacement;
      if (replacement === undefined && phase === retained && existing) {
        return { payload: existing, owner: inheritedOwner(existing) };
      }
    }
    return first && { payload: first, owner: { phase: first.phase, rawId: first.rawId, attempt: first.order } };
  }

  function settle(through: EdgePhase = 'dependent') {
    if (phaseOrder[through] > lastSettledPhase) {
      for (const [address, pending] of later) {
        if (phaseOrder[pending.phase] <= phaseOrder[through]) dirty.set(address, pending.edge);
      }
      lastSettledPhase = phaseOrder[through];
    }
    db.transaction(() => {
      for (const [address, edge] of dirty) {
        work.identities++;
        const args = identityArgs(edge);
        later.delete(address);
        const existing = old.get(args) as StoredEdge | undefined;
        const desired = winner(edge, address, through, existing);
        const staged = local.get(args) as StoredEdge | undefined;
        if (!staged && existing && desired?.owner.phase === 'synthesis' && inheritedPhase(existing) &&
            samePayload(existing, desired.payload) && !withdrawn.get(existing.id) &&
            inheritedOwner(existing).position === desired.owner.position) continue;
        if (existing) work.graphWrites += withdraw.run(existing.id).changes;
        if (staged && desired && samePayload(staged, desired.payload)) {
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
  }

  return {
    affectAttempt: touchAttempt,
    affect,
    settledEdges,
    owners,
    work,
    settle,
    synthesisInputs() {
      return changedEdgeInputs(ordinary.values());
    },
    applySynthesis(phase: BundleSynthesisPhase, pairs: readonly SynthesisRegistryDelta[]): BundleSynthesisStageResult {
      requirePatch(scopedSynthesis && phaseOrder[phase] === synthesisPhase + 1, 'out-of-order-synthesis-settlement');
      synthesisPhase = phaseOrder[phase];
      const changed: EdgeIdentity[] = [];
      const writesBefore = work.graphWrites;
      const put = (edge: EdgeIdentity, winner: Winner | null) => {
        const address = addressOf(edge);
        let phases = synthesis.get(address);
        if (!phases) synthesis.set(address, phases = new Map());
        phases.set(phase, winner);
        dirty.set(address, edge);
        changed.push(edge);
      };
      for (const { source, target, before, after, afterProposal } of pairs) {
        requirePatch([before, after].every(edge => !edge || edge.source === source && edge.target === target),
          'wrong-synthesis-edge-pair');
        if (before) put(before, null);
        if (!after) continue;
        const payload = synthesisAttempt(after);
        requirePatch(afterProposal && samePayload(synthesisAttempt(afterProposal.edge), payload), 'missing-synthesis-edge-proposal');
        synthesisOrder ??= openSynthesisEdgeOrder(db);
        requireIntact(synthesisOrder, 'unproved-synthesis-proposal-receipt');
        put(after, { payload, owner: synthesisOrder.owner(phase, afterProposal) });
      }
      settle(phase);
      return { writes: work.graphWrites - writesBefore, ...changedEdgeInputs(changed) };
    },
  };
}
