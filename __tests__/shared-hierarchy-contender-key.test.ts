/**
 * Spec item S-k (INFRA-6812, R9 repair plan section 10, sixth change log):
 * ruling 142 gives a prerequisite contender of `hierarchy-visibility` the key
 * member `[sourceNodeId, targetNodeId, edgeKind, line, column]` (5 elements);
 * the engine writes `[producer, source, target, edgeKind, line, column]`
 * (`contributionKeys`, src/shared/replay-hierarchy-visibility.ts). The form is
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
