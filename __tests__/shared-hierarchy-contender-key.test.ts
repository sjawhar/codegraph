/**
 * Spec item S-k (INFRA-6812, R9 repair plan section 10, sixth change log):
 * ruling 142 gives a prerequisite contender of `hierarchy-visibility` the key
 * member `[sourceNodeId, targetNodeId, edgeKind, line, column]` (5 elements);
 * the engine writes `[producer, source, target, edgeKind, line, column]`
 * (`contributionKeys`, src/shared/replay-hierarchy-visibility.ts), and ruling
 * 217 (rulings v74) amends ruling 142 to the engine's form. The form is
 * decided by behaviour, not by the declared shape: a reader whose answer
 * changes only because its contender's producer moved to another prerequisite
 * batch must be selected through the contender key, and the keyed sync must
 * equal a fresh index of the target.
 *
 * The fixture is the matrix shape `prerequisite-batch-boundary`: the CodeIgniter
 * include in z-reader.php asks for an edge that depends on the hierarchy
 * visible in its prerequisite batch (`Boundary extends VisibilityParent`,
 * whose attempt is the include's contender). In the parent both references are
 * in batch 0 (the matrix pins ranks 4999 and 5000, 5,000 ranks a batch). The
 * first edit adds one earlier prerequisite in another file, so the `extends`
 * reference takes rank 5000 (still batch 0) and the include rank 5001 (batch
 * 1), and the include loses its target. Nothing the include reads changes; the
 * planner finds the batch of the contender from the producer the contender key
 * names (`compare`: previousBatch and ranks.coordinate of that producer).
 */
import { expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import type { Edge } from '../src/types';
import type { BundleReferenceRanks } from '../src/shared/replay-bundle-coordinates';
import { planHierarchyVisibility, sealBaseHierarchyVisibility } from '../src/shared/replay-hierarchy-visibility';
import { DEPENDENCY_POSTINGS } from '../src/shared/resolution-dependencies';
import { differing, runReaderCase } from './shared-d3-reader-fixture';
import { shapes } from './shared-scoped-sync-matrix-shapes';

test.runIf(process.platform === 'linux')('S-k: a reader whose contender crosses a batch boundary is selected through the contender key', async () => {
  const shape = shapes.find(candidate => candidate.id === 'prerequisite-batch-boundary');
  if (!shape?.edits[0]) throw new Error('the matrix has no prerequisite-batch-boundary shape with an edit');
  // Every ('scope','project') read is dropped, so the include is selected only through the
  // keys it posts (Job b2l5-rd-sk-ctl-2: with the catch-all kept, a planner that had no
  // contender batch still re-resolved the include).
  const run = await runReaderCase({ before: shape.initial, change: shape.edits[0] }, {
    catchAll: 'removed',
    // Batches of the two references in the parent base, where the resolver wrote them.
    baseProbe: db => db.prepare(`SELECT r.reference_kind AS kind, p.batch AS batch FROM raw_unresolved_refs r
      JOIN resolution_reference_producers p ON p.raw_id = r.id
      WHERE (r.file_path = 'application/controllers/Boundary.php' AND r.reference_kind = 'extends')
         OR (r.file_path = 'z-reader.php' AND r.reference_kind = 'imports') ORDER BY r.reference_kind`).all(),
  });
  // The parent puts the contender's producer and its reader in one batch (the matrix's ranks
  // 4999 and 5000); the fresh target index shows the reader's answer changed.
  expect(run.probes.base, 'parent batches of the contender (extends) and its reader (imports)')
    .toEqual([{ kind: 'extends', batch: 0 }, { kind: 'imports', batch: 0 }]);
  expect(run.scopeProjectPostings, "('scope','project') postings in the base with the catch-all removed").toBe(0);
  expect(differing(run.parent.edges, run.target.edges).length + differing(run.parent.refs, run.target.refs).length,
    'the change alters a fresh index (the include loses its target)').toBeGreaterThan(0);
  expect(run.routes.length, `sync replay runs ${JSON.stringify(run.routes)}`).toBeGreaterThan(0);
  for (const route of run.routes) expect(route, `sync replay routes ${JSON.stringify(run.routes)}`).toEqual({ route: 'keyed', reason: undefined });
  expect(differing(run.target.edges, run.synced.edges), 'published edges against a fresh index of the target (+ published only)').toEqual([]);
  expect(differing(run.target.refs, run.synced.refs), 'published references against a fresh index of the target (+ published only)').toEqual([]);
}, 900_000);

/**
 * Ruling 217 (architect rulings v74) amends ruling 142 to the engine's contender key: `c` +
 * `[producer, source, target, kind, line or -1, column or -1]`, the posting's producer column 0.
 * The second reason for the producer in the member (`/work/b2lead5.X4UxVu/reader-report.md`, reason
 * 2): a contender posting's primary key is (kind, key, producer 0), and a keyed publication retires
 * a withdrawn producer's contribution by deleting each key the planner retires
 * (`retiredContributionKeys`, replay-dependency-publication.ts). Two producers that attempt one edge
 * (the second attempt is a duplicate) each keep a contender only when the key names the producer;
 * with the edge identity alone they share one row, so retiring one producer's contribution also
 * deletes the contender the other producer still holds.
 *
 * The row runs the planner on a prior overlay that one keyed batch wrote: the planner's own writer
 * (`afterBatch`) stores both producers' contributions, and what each withdrawal retires is the
 * planner's `retiredContributionKeys` for it.
 */
const duplicated: Edge = { source: 'Boundary', target: 'Parent', kind: 'extends', line: 3, column: 0 };
const [firstProducer, secondProducer] = [12000, 12001];

/** Both producers are prerequisite references of the overlay's edited file, in batch 0. */
const overlayRanks: BundleReferenceRanks = {
  totals: { raw: 12001, prerequisite: 12001, dependent: 0 },
  coordinate(id) {
    if (id !== firstProducer && id !== secondProducer) throw new Error(`Reference ${id} is not live`);
    return { phase: 'prerequisite', coordinate: { batch: 0, phaseOrdinal: id - 1, phaseTotal: 12001, rawOrdinal: id } };
  },
};

test('S-k ruling 217: retiring one of two producers of an edge keeps the other contender', () => {
  const { db } = createDatabase(':memory:');
  try {
    const postings = (schema: string) => `CREATE TABLE ${schema}.${DEPENDENCY_POSTINGS} (kind TEXT, key TEXT, producer INTEGER,
        empty INTEGER, PRIMARY KEY (kind, key, producer)) WITHOUT ROWID;
      CREATE INDEX ${schema}.resolution_dependency_by_producer ON ${DEPENDENCY_POSTINGS}(producer, kind, key);`;
    db.exec(`CREATE TABLE main.nodes (id TEXT PRIMARY KEY, name TEXT, language TEXT, kind TEXT);
      INSERT INTO main.nodes VALUES ('Boundary', 'Boundary', 'php', 'class'), ('Parent', 'Parent', 'php', 'class');
      CREATE TABLE main.edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, line INTEGER, col INTEGER);
      CREATE TABLE main.resolution_edge_admission (phase TEXT, batch INTEGER, attempt INTEGER, raw_id INTEGER,
        outcome TEXT, edge_id INTEGER, uses_final_edge INTEGER);
      CREATE INDEX main.resolution_admission_edge ON resolution_edge_admission(edge_id) WHERE uses_final_edge = 1;
      CREATE INDEX main.resolution_admission_rank ON resolution_edge_admission(phase, batch, attempt);
      CREATE TABLE main.resolution_edge_exceptions (phase TEXT, batch INTEGER, attempt INTEGER, source TEXT, target TEXT,
        kind TEXT, line INTEGER, col INTEGER);
      ${postings('main')}
      ATTACH DATABASE ':memory:' AS base;
      ATTACH DATABASE ':memory:' AS prior_overlay;
      ${postings('base')}
      CREATE TABLE base.raw_unresolved_refs (id INTEGER PRIMARY KEY, file_path TEXT);
      CREATE TABLE base.nodes (id TEXT PRIMARY KEY, name TEXT, language TEXT, kind TEXT);
      INSERT INTO base.nodes SELECT * FROM main.nodes;
      CREATE TABLE base.edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, line INTEGER, col INTEGER);
      CREATE TABLE base.resolution_edge_admission AS SELECT * FROM main.resolution_edge_admission;
      CREATE INDEX base.resolution_admission_reference ON resolution_edge_admission(raw_id, phase, batch, attempt);
      CREATE TABLE base.resolution_edge_exceptions AS SELECT * FROM main.resolution_edge_exceptions;
      CREATE TABLE base.resolution_reference_producers (raw_id INTEGER PRIMARY KEY, phase TEXT, batch INTEGER);
      ${postings('prior_overlay')}
      CREATE TABLE prior_overlay.raw_unresolved_refs (id INTEGER PRIMARY KEY, file_path TEXT);
      CREATE TABLE prior_overlay.resolution_reference_producers (raw_id INTEGER PRIMARY KEY, phase TEXT, batch INTEGER);
      CREATE TABLE prior_overlay.resolution_edge_attempts (raw_id INTEGER, phase TEXT, source TEXT, target TEXT,
        kind TEXT, line INTEGER, col INTEGER);
      CREATE INDEX prior_overlay.resolution_attempts_producer ON resolution_edge_attempts(raw_id, phase);
      CREATE TABLE prior_overlay.nodes (id TEXT PRIMARY KEY, name TEXT, language TEXT, kind TEXT);
      CREATE TABLE prior_overlay.mask_node (node_id TEXT PRIMARY KEY);
      CREATE TABLE prior_overlay.mask_path (path TEXT PRIMARY KEY);`);
    // The base resolution seals the visibility marker posting; this base has no hierarchy attempt of its own.
    sealBaseHierarchyVisibility(db);
    db.exec(`INSERT INTO base.${DEPENDENCY_POSTINGS} SELECT * FROM main.${DEPENDENCY_POSTINGS};
      DELETE FROM main.${DEPENDENCY_POSTINGS};`);

    // The keyed batch that published the prior overlay: both producers attempt the same edge.
    const writer = planHierarchyVisibility(db, { ranks: overlayRanks, withdrawn: new Set(), prerequisiteCutRanges: [] });
    expect([...writer.select()], 'the first batch selects no reader').toEqual([]);
    writer.afterBatch('prerequisite', 0, [firstProducer, secondProducer].map(producer => ({ producer, edges: [duplicated] })));
    // Its publication copies the stage's postings and the producers' rows into the overlay.
    db.exec(`INSERT INTO prior_overlay.${DEPENDENCY_POSTINGS} SELECT * FROM main.${DEPENDENCY_POSTINGS};
      DELETE FROM main.${DEPENDENCY_POSTINGS};`);
    for (const producer of [firstProducer, secondProducer]) {
      db.prepare("INSERT INTO prior_overlay.raw_unresolved_refs VALUES (?, 'boundary.php')").run(producer);
      db.prepare("INSERT INTO prior_overlay.resolution_reference_producers VALUES (?, 'prerequisite', 0)").run(producer);
      db.prepare("INSERT INTO prior_overlay.resolution_edge_attempts VALUES (?, 'prerequisite', ?, ?, ?, ?, ?)")
        .run(producer, duplicated.source, duplicated.target, duplicated.kind, duplicated.line ?? null, duplicated.column ?? null);
    }

    // What a later edit that withdraws one producer retires: the planner's own answer for each.
    const retired = (producer: number) => {
      const plan = planHierarchyVisibility(db, { predecessor: overlayRanks, ranks: overlayRanks,
        withdrawn: new Set([producer]), prerequisiteCutRanges: [] });
      plan.select();
      return [...plan.retiredContributionKeys];
    };
    const first = retired(firstProducer);
    const second = retired(secondProducer);
    expect(first.length, 'withdrawing the first producer retires its contribution').toBeGreaterThan(0);
    expect(second.length, 'the second producer holds a contribution of the same edge').toBeGreaterThan(0);
    expect(first.filter(key => second.includes(key)),
      "retiring the first producer's contribution deletes a contender the second producer still holds").toEqual([]);
  } finally { db.close(); }
});
