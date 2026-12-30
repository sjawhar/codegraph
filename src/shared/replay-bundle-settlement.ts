import type { SqliteDatabase } from '../db/sqlite-adapter';
import { bundleCoordinates } from './replay-bundle-coordinates';
import { bundleReferenceFeed, type BundleFeedHooks, type RankedReference } from './replay-bundle-feed';
import type { DependencySelection } from './replay-dependency-selection';
import type { DependencyStage } from './replay-dependency-stage';
import { openReferenceEdgeArbitration, type AttemptRow } from './replay-edge-arbitration';
import { PATCH_EDGE_FIELDS, requirePatch } from './replay-patch-storage';
import type { RawReference } from './replay-reference-bundles';
import { REFERENCE_FIELDS, type ReplayReferenceWrites } from './replay-references';

/** The caller supplies the accepted visibility policy before starting this feed. */
export function prepareBundleSettlement(
  db: SqliteDatabase, stage: DependencyStage, selection: DependencySelection, sourcePositions: ReadonlyMap<string, number>,
  batchSize: number, writes: ReplayReferenceWrites, settleSynthesis?: BundleFeedHooks['settleSynthesis'],
) {
  const bundles = stage.bundles;
  requirePatch(bundles, 'missing-reference-replacements');
  const coords = bundleCoordinates(db, bundles, sourcePositions, batchSize);
  const getRef = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM temp.dependency_raw_refs WHERE id = ?`);
  const exact = new Map<number, RawReference>(bundles.inserted.map(row => [row.id, row]));
  for (const id of selection.producers) {
    const row = getRef.get(id) as RawReference | undefined;
    requirePatch(row, 'missing-live-dependency-producer');
    exact.set(id, row);
  }
  const ranked: RankedReference[] = [];
  for (const row of exact.values()) {
    const { phase, coordinate } = coords.coordinate(row.id);
    ranked.push({ row, phase, batch: coordinate.batch, rawOrdinal: coordinate.rawOrdinal });
  }
  const superseded = new Set([...bundles.withdrawn, ...selection.producers]);
  stage.withdrawReferences(superseded);
  const arbitration = openReferenceEdgeArbitration(db, superseded, id => coords.coordinate(id).coordinate.rawOrdinal);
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
  for (const id of superseded) {
    const attempts = priorProducer.get(id) ? priorAttempts : baseAttempts;
    for (const attempt of attempts.iterate(id) as Iterable<AttemptRow>) {
      arbitration.affectAttempt(attempt);
      oldAttemptsRead++;
    }
  }
  const currentRaw = db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM main.raw_edges`);
  for (const attempt of currentRaw.iterate() as Iterable<AttemptRow>) arbitration.affectAttempt(attempt);
  const withdrawnRaw = db.prepare(`SELECT ${PATCH_EDGE_FIELDS.split(', ').map(field => `e.${field}`).join(', ')}
    FROM temp.dependency_withdrawn_edge w CROSS JOIN temp.dependency_old_edges e ON e.id = w.id`);
  for (const attempt of withdrawnRaw.iterate() as Iterable<AttemptRow>) arbitration.affectAttempt(attempt);

  const feed = bundleReferenceFeed(db, ranked, writes, {
    settle(_phase, _batch, edges) {
      for (const edge of edges) arbitration.affect(edge);
      arbitration.settle();
    },
    afterBatch: stage.afterBatch,
    linked() {
      arbitration.settle();
      stage.linked();
    },
    afterDeferred: stage.afterDeferred,
    settleSynthesis,
  });
  return { feed, bundles, fileCounts: coords.changedCounts, population: coords.totals.raw,
    exactProducers: ranked.length, oldAttemptsRead, arbitration: arbitration.work, settledEdges: arbitration.settledEdges };
}
