import { FLOW_MARK } from '../db/parameter-flow-queries';
import { referenceNameTail } from '../db/reference-tail';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge, UnresolvedReference } from '../types';
import type { DependencyStage } from './replay-dependency-stage';
import { DEPENDENCY_STAGE_EDGES } from './replay-dependency-stage';
import type { ReplayEdgeOwner } from './replay-edge-arbitration';
import { PATCH_EDGE_FIELDS } from './replay-patch-storage';
import { REFERENCE_FIELDS } from './replay-references';
import type { SharedParameterFlowApplication } from './scoped-parameter-flow';

export interface ReplayFlowWrites {
  readonly insertedEdges: ReadonlyMap<number, ReplayEdgeOwner | 'parameter-flow'>;
  readonly insertedFailureIds: ReadonlySet<number>;
  readonly removedEdgeIds: ReadonlySet<number>;
  readonly highWaterMark: number;
  withdrawPredecessor(rows: { edgeIds: readonly number[]; refIds: readonly number[] }): void;
  apply(plan: SharedParameterFlowApplication, retargets: readonly Edge[]): void;
}

/** Rewrites only flow outputs whose owners the planner has selected. */
export function openReplayFlowWrites(db: SqliteDatabase, stage: DependencyStage): ReplayFlowWrites {
  if (!stage.bundles) throw new Error('Flow writes opened without the stage reference bundles');
  let nextId = stage.bundles.highWaterMark;
  const localEdges = new Map<number, ReplayEdgeOwner | 'parameter-flow'>();
  const localFailures = new Set<number>();
  const removedEdges = new Set<number>();
  const deleteLocalEdge = db.prepare(`DELETE FROM main.${DEPENDENCY_STAGE_EDGES} WHERE id = ?`);
  const withdrawEdge = db.prepare('INSERT OR IGNORE INTO temp.dependency_withdrawn_edge VALUES (?)');
  const putEdge = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_STAGE_EDGES} (${PATCH_EDGE_FIELDS})
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const visibleEdge = db.prepare(`SELECT 1 FROM temp.edges WHERE source = ? AND target = ? AND kind = ?
    AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`);
  const putRef = db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?)`);

  function withdrawEdges(ids: Iterable<number>) {
    for (const id of ids) {
      if (id > 0 && deleteLocalEdge.run(id).changes) {
        localEdges.delete(id);
        removedEdges.add(id);
      } else withdrawEdge.run(id);
    }
  }
  function insertEdge(edge: Edge, owner: ReplayEdgeOwner | 'parameter-flow') {
    if (visibleEdge.get(edge.source, edge.target, edge.kind, edge.line ?? -1, edge.column ?? -1)) return;
    const written = putEdge.run(edge.source, edge.target, edge.kind,
      edge.metadata === undefined ? null : JSON.stringify(edge.metadata), edge.line ?? null, edge.column ?? null,
      edge.provenance ?? null);
    if (written.changes) localEdges.set(Number(written.lastInsertRowid), owner);
  }
  function insertReference(id: number, ref: UnresolvedReference, candidates: string | null) {
    // The planner builds each reference from a call site or a receipt (referenceAt), with its file and language.
    if (ref.filePath === undefined || ref.language === undefined) throw new Error('Ruby flow reference has no file or language');
    const tail = referenceNameTail(ref.referenceName, ref.referenceKind);
    putRef.run(id, ref.fromNodeId, ref.referenceName, ref.referenceKind, ref.line, ref.column ?? 0,
      candidates, ref.filePath, ref.language, tail);
  }
  function withdrawRefs(ids: Iterable<number>) {
    stage.withdrawDerivedReferences(ids);
  }
  return {
    insertedEdges: localEdges,
    insertedFailureIds: localFailures,
    removedEdgeIds: removedEdges,
    get highWaterMark() { return nextId; },
    withdrawPredecessor({ edgeIds, refIds }) {
      for (const id of edgeIds) withdrawEdge.run(id);
      withdrawRefs(refIds);
    },
    apply(plan, retargets) {
      // The planner pushes each output with its order, and createEdges makes one edge of a flow retarget (a Ruby
      // call onto a method, with no other targets).
      if (plan.restoreEdges.length !== plan.restoreEdgeOwners.length ||
        retargets.length !== plan.retargetOrder.length || plan.drop.length !== plan.dropOrder.length) {
        throw new Error('Ruby flow plan outputs and their orders differ in length');
      }
      db.transaction(() => {
        withdrawEdges(plan.withdrawEdgeIds);
        withdrawRefs(plan.withdrawRefIds);
        for (const [index, edge] of plan.restoreEdges.entries()) insertEdge(edge, plan.restoreEdgeOwners[index]!);
        for (const { producerId, reference, candidates } of plan.restoreFailed) {
          withdrawRefs([producerId, -producerId]);
          insertReference(producerId, reference, candidates);
        }
        for (const [index, edge] of retargets.entries()) {
          if (edge.kind !== 'calls' || edge.source !== plan.retargetOrder[index]![0]) {
            throw new Error('Ruby flow retarget is not a call from its ordered caller');
          }
          insertEdge(edge, 'parameter-flow');
        }
        for (const [index, ref] of plan.drop.entries()) {
          const id = ++nextId;
          if (!Number.isSafeInteger(id) || ref.fromNodeId !== plan.dropOrder[index]![0]) {
            throw new Error('Ruby flow dropped reference is not from its ordered caller');
          }
          insertReference(id, ref, FLOW_MARK);
          localFailures.add(id);
        }
      })();
    },
  };
}
