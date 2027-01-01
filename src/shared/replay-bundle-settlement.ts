import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import { bundleCoordinates, type BundleReferenceOrderPlan } from './replay-bundle-coordinates';
import { bundleReferenceFeed, type BundleFeedHooks, type RankedReference } from './replay-bundle-feed';
import type { BundleSynthesisPhase, BundleSynthesisStageResult, SynthesisChangedLookup } from './replay-bundle-synthesis';
import type { DependencySelection } from './replay-dependency-selection';
import type { DependencyStage } from './replay-dependency-stage';
import { openReferenceEdgeArbitration, type AttemptRow, type ReplayEdgeOwner } from './replay-edge-arbitration';
import { PATCH_EDGE_FIELDS, requirePatch } from './replay-patch-storage';
import { REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import type { RawReference, ReferenceBundlePatch } from './replay-reference-bundles';
import { REFERENCE_FIELDS, type ReplayReferenceFeed, type ReplayReferenceWrites } from './replay-references';
import { DEFERRED_PRODUCERS, type ReferencePhase } from './resolution-producers';
import type { SynthesisPair, SynthesisRegistryDelta } from './scoped-synthesis';
import { DEPENDENCY_POSTINGS } from './resolution-dependencies';

export interface BundleSettlement {
  feed: ReplayReferenceFeed;
  bundles: ReferenceBundlePatch;
  ranks: BundleReferenceOrderPlan;
  orderPatch: BundleReferenceOrderPlan['orderPatch'];
  orderWork: BundleReferenceOrderPlan['work'];
  population: number;
  exactProducers: number;
  oldAttemptsRead: number;
  arbitration: { identities: number; candidateRows: number; graphWrites: number };
  settledEdges: ReadonlySet<number>;
  edgeOwners: ReadonlyMap<number, ReplayEdgeOwner>;
  selected: ReadonlySet<number>;
  synthesisInputs(): { competingPairs: Iterable<SynthesisPair>; changedLookups: Iterable<SynthesisChangedLookup> };
  applySynthesis(phase: BundleSynthesisPhase, pairs: readonly SynthesisRegistryDelta[]): BundleSynthesisStageResult;
}

interface BundleVisibilityChange {
  producer: number;
  edges: readonly Edge[];
}

export interface BundleSettlementHooks {
  order?: BundleReferenceOrderPlan;
  initialVisibilityReaders?: Iterable<number>;
  afterBatch?(phase: ReferencePhase, batch: number, changes: Iterable<BundleVisibilityChange>): Iterable<number>;
  settleSynthesis?: BundleFeedHooks['settleSynthesis'];
  settleParameterFlow?: BundleFeedHooks['settleParameterFlow'];
}

function toEdge(row: AttemptRow): Edge {
  return { source: row.source, target: row.target, kind: row.kind, line: row.line ?? undefined,
    column: row.col ?? undefined, metadata: row.metadata === null ? undefined : JSON.parse(row.metadata),
    provenance: row.provenance ?? undefined };
}

/** The caller supplies the accepted visibility policy before starting this feed. */
export function prepareBundleSettlement(
  db: SqliteDatabase, stage: DependencyStage, selection: DependencySelection, sourcePositions: ReadonlyMap<string, number>,
  batchSize: number, writes: ReplayReferenceWrites, hooks: BundleSettlementHooks = {},
): BundleSettlement {
  const bundles = stage.bundles;
  if (!bundles) throw new Error('Bundle settlement ran without the stage reference bundles');
  const coords = hooks.order ?? bundleCoordinates(db, bundles, sourcePositions, batchSize);
  // Keep the ids of the reached producers, not their rows: the feed reads a producer's row when
  // its batch starts. The rows grow with the reach (c-r6 on Legion: 1.4-1.77M producers, about
  // 1.1-1.4 GiB held until the feed ended). The edit's own rows stay in `bundles.inserted`.
  const getRef = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM temp.dependency_raw_refs WHERE id = ?`);
  const hasRef = db.prepare('SELECT 1 FROM temp.dependency_raw_refs WHERE id = ?');
  const inserted = new Map<number, RawReference>(bundles.inserted.map(row => [row.id, row]));
  const exact = new Set<number>(inserted.keys());
  for (const ids of [selection.producers, hooks.initialVisibilityReaders ?? []]) {
    for (const id of ids) {
      requirePatch(hasRef.get(id) !== undefined, 'missing-live-dependency-producer');
      exact.add(id);
    }
  }
  const load = (id: number): RawReference => {
    const row = inserted.get(id) ?? getRef.get(id) as RawReference | undefined;
    // A member was admitted with its row present, and the view's inputs do not change during the replay.
    if (!row) throw new Error(`Bundle settlement lost the raw reference row of admitted producer ${id}`);
    return row;
  };
  const rank = (id: number): RankedReference => {
    const { phase, coordinate } = coords.coordinate(id);
    return { id, phase, batch: coordinate.batch, rawOrdinal: coordinate.rawOrdinal };
  };
  const ranked = Array.from(exact, rank);
  const superseded = new Set(bundles.withdrawn);
  for (const id of exact) superseded.add(id);
  stage.withdrawReferences(superseded);
  const arbitration = openReferenceEdgeArbitration(db, superseded, id => coords.coordinate(id).coordinate.rawOrdinal,
    hooks.settleSynthesis !== undefined);
  if (hooks.afterBatch) {
    const previousHasWinners = db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`)
      .get(REPLAY_EDGE_ORDER_WINNERS);
    const previousWinner = previousHasWinners && db.prepare(`SELECT raw_id FROM prior_overlay.${REPLAY_EDGE_ORDER_WINNERS}
      WHERE edge_id = ? AND phase = 'prerequisite'`);
    const inheritedWinner = db.prepare(`SELECT raw_id FROM base.resolution_edge_admission INDEXED BY resolution_admission_edge
      WHERE edge_id = ? AND uses_final_edge = 1 AND outcome = 'inserted' AND phase = 'prerequisite'`);
    stage.setBundleVisibility((id, batch) => {
      const local = arbitration.owners.get(id);
      if (local) return local.phase === 'prerequisite' && coords.coordinate(local.rawId).coordinate.batch < batch;
      const prior = previousWinner ? previousWinner.get(id) : undefined;
      const owner = prior ?? (id < 0 ? inheritedWinner.get(-id) : undefined);
      return !!owner && !superseded.has(owner.raw_id) && coords.coordinate(owner.raw_id).coordinate.batch < batch;
    });
  }
  const priorProducer = db.prepare('SELECT 1 FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?');
  const priorAttempts = db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM prior_overlay.resolution_edge_attempts
    INDEXED BY resolution_attempts_producer WHERE raw_id = ?`);
  const baseAttempts = db.prepare(`SELECT ${PATCH_EDGE_FIELDS.split(', ').map(field =>
    `CASE WHEN a.uses_final_edge THEN e.${field} ELSE x.${field} END AS ${field}`).join(', ')}
    FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
    LEFT JOIN base.edges e ON e.id = a.edge_id
    LEFT JOIN base.resolution_edge_exceptions x ON x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
    WHERE a.raw_id = ?`);
  let oldAttemptsRead = 0;
  const affectPrevious = (id: number) => {
    const attempts = priorProducer.get(id) ? priorAttempts : baseAttempts;
    for (const attempt of attempts.iterate(id) as Iterable<AttemptRow>) {
      arbitration.affectAttempt(attempt);
      oldAttemptsRead++;
    }
  };
  for (const id of superseded) affectPrevious(id);
  const currentRaw = db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM main.raw_edges`);
  for (const attempt of currentRaw.iterate() as Iterable<AttemptRow>) arbitration.affectAttempt(attempt);
  const withdrawnRaw = db.prepare(`SELECT ${PATCH_EDGE_FIELDS.split(', ').map(field => `e.${field}`).join(', ')}
    FROM temp.dependency_withdrawn_edge w CROSS JOIN temp.dependency_old_edges e ON e.id = w.id`);
  for (const attempt of withdrawnRaw.iterate() as Iterable<AttemptRow>) arbitration.affectAttempt(attempt);
  // A withdrawal can expose a retained contender before the first replayed batch.
  arbitration.settle('prerequisite');

  db.exec(`CREATE TABLE main.${DEFERRED_PRODUCERS} (
    raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, outcome TEXT NOT NULL
  )`);
  const deferred = db.prepare(`INSERT INTO main.${DEFERRED_PRODUCERS} VALUES (?, ?, ?)`);
  const putAttempt = db.prepare(`INSERT INTO main.resolution_edge_attempts
    (phase, batch, attempt, raw_id, ${PATCH_EDGE_FIELDS}) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const postTarget = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS} VALUES ('node', ?, ?, 0)`);
  const deleteFailure = db.prepare("DELETE FROM main.unresolved_refs WHERE id = ? AND status = 'pending'");
  const parkFailure = db.prepare("UPDATE main.unresolved_refs SET status = 'failed' WHERE id = ? AND status = 'pending'");
  const hierarchyAttempts = hooks.afterBatch && db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM main.resolution_edge_attempts
    INDEXED BY resolution_attempts_producer WHERE raw_id = ? AND phase = ? AND batch = ?
      AND kind IN ('extends', 'implements') ORDER BY attempt`);
  const feed = bundleReferenceFeed(db, ranked, writes, {
    load,
    beforeBatch(_phase, batch) {
      stage.beforeBatch(batch);
    },
    settle(phase, _batch, edges) {
      requirePatch(hooks.afterBatch || edges.every(edge => edge.kind !== 'extends' && edge.kind !== 'implements'),
        'missing-hierarchy-visibility-plan');
      for (const edge of edges) arbitration.affect(edge);
      arbitration.settle(phase);
    },
    afterBatch(phase, batch, rows) {
      stage.afterBatch(batch);
      if (!hooks.afterBatch || !hierarchyAttempts) return;
      const changes = rows.map(({ id }) => ({
        producer: id, edges: (hierarchyAttempts.all(id, phase, batch) as AttemptRow[]).map(toEdge),
      }));
      for (const id of hooks.afterBatch(phase, batch, changes)) {
        if (exact.has(id) || superseded.has(id)) continue;
        requirePatch(hasRef.get(id) !== undefined, 'missing-live-visibility-reader');
        feed.add(rank(id));
        exact.add(id);
        superseded.add(id);
        stage.withdrawReferences([id]);
        affectPrevious(id);
      }
    },
    linked() {
      arbitration.settle('dependent');
      stage.linked();
    },
    persistDeferred(phase, result, edges, ordinals) {
      db.transaction(() => {
        for (const [i, edge] of edges.entries()) {
          const rawId = ordinals[i];
          requirePatch(rawId !== undefined && exact.has(rawId), 'missing-deferred-bundle-producer');
          putAttempt.run(phase, i, rawId, edge.source, edge.target, edge.kind,
            edge.metadata === undefined ? null : JSON.stringify(edge.metadata), edge.line ?? null, edge.column ?? null,
            edge.provenance ?? null);
          postTarget.run(edge.target, rawId);
          arbitration.affect(edge);
        }
        for (const { original } of result.resolved) {
          requirePatch(original.rowId !== undefined && deleteFailure.run(original.rowId).changes === 1, 'missing-deferred-bundle-row');
          deferred.run(original.rowId, phase, 'resolved');
          writes.deleted++;
        }
        for (const ref of result.unresolved) {
          requirePatch(ref.rowId !== undefined && parkFailure.run(ref.rowId).changes === 1, 'missing-deferred-bundle-row');
          deferred.run(ref.rowId, phase, 'failed');
        }
      })();
      return edges.length;
    },
    afterDeferred(phase) {
      arbitration.settle(phase);
      stage.afterDeferred(phase);
    },
    settleSynthesis: hooks.settleSynthesis,
    settleParameterFlow: hooks.settleParameterFlow,
  });
  return { feed, bundles, ranks: coords, orderPatch: coords.orderPatch, orderWork: coords.work,
    population: coords.totals.raw, get exactProducers() { return exact.size; }, get oldAttemptsRead() { return oldAttemptsRead; },
    arbitration: arbitration.work, settledEdges: arbitration.settledEdges, edgeOwners: arbitration.owners,
    synthesisInputs: arbitration.synthesisInputs,
    applySynthesis(phase, pairs) {
      const result = arbitration.applySynthesis(phase, pairs);
      stage.afterSynthesis(phase);
      return result;
    },
    get selected() { return new Set(exact); } };
}
