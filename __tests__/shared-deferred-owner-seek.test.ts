import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachImmutableBase, initializeMasks } from '../src/shared/attachment';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { installDependencyStage } from '../src/shared/replay-dependency-stage';
import { replayExtractionSelection, seedReplayExtraction } from '../src/shared/replay-extraction';
import { captureBaseFacts, sealBaseFacts } from '../src/shared/replay-facts';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { DEFERRED_PRODUCERS, ResolutionProducers } from '../src/shared/resolution-producers';

const REF_FIELDS = 'id, from_node_id, reference_name, reference_kind, line, col, file_path, language';

function addBackground(db: SqliteDatabase, table: string, offset: number, background: number): void {
  db.prepare(`WITH RECURSIVE noise(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM noise WHERE n < ?)
    INSERT INTO ${table} (${REF_FIELDS}, status, name_tail)
    SELECT n + ?, 'Noise' || n, 'missing', 'calls', 1, 0, 'noise.go', 'go', 'pending', '' FROM noise`)
    .run(background, offset);
}

function writeBase(db: SqliteDatabase, background: number): void {
  db.pragma('foreign_keys = OFF');
  db.exec(`INSERT INTO unresolved_refs (${REF_FIELDS}) VALUES
    (1, 'BaseOwner', 'BasePending', 'calls', 1, 0, 'base.go', 'go'),
    (2, 'BaseOwner', 'OverlayReplayedBase', 'calls', 2, 0, 'base.go', 'go'),
    (3, 'BaseOwner', 'SelectedBase', 'calls', 3, 0, 'base.go', 'go'),
    (4, 'BaseOwner', 'BaseEmbedding', 'extends', 4, 0, 'base.go', 'go'),
    (5, 'Masked', 'MaskedBase', 'calls', 1, 0, 'masked.go', 'go'),
    (6, 'TouchedBase', 'TouchedBase', 'calls', 1, 0, 'base-touched.go', 'go'),
    (7, 'BaseCallsOnly', 'OtherBase', 'calls', 1, 0, 'other.go', 'go');`);
  addBackground(db, 'unresolved_refs', 7, background);
  captureBaseFacts(db);
  const producers = new ResolutionProducers(db);
  producers.capturePostExtractReferences();
  const deferred: number[] = [];
  for (const { id, from_node_id } of db.prepare('SELECT id, from_node_id FROM unresolved_refs ORDER BY id').iterate()) {
    producers.dependencies.begin(id, from_node_id);
    producers.dependencies.end(true);
    if (id !== 4) deferred.push(id);
  }
  producers.recordReferences('prerequisite', 0, [], [4], new Set());
  producers.recordReferences('dependent', 1, [], deferred, new Set(deferred));
  producers.recordDeferred('conformance', deferred, new Set());
  db.exec("UPDATE unresolved_refs SET status = 'failed'");
  producers.seal();
  sealBaseFacts(db);
  db.pragma('journal_mode = DELETE');
}

function writePriorOverlay(db: SqliteDatabase, background: number): void {
  db.pragma('foreign_keys = OFF');
  initializeMasks(db);
  seedReplayExtraction(db, 'main');
  const capture = new ResolutionDependencyCapture(db);
  new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
  db.exec(`CREATE TABLE overlay_edge_ordinal (edge_id INTEGER PRIMARY KEY, visible_id INTEGER NOT NULL);
    CREATE TABLE ${DEFERRED_PRODUCERS} (raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, outcome TEXT NOT NULL);
    INSERT INTO raw_unresolved_refs (${REF_FIELDS}, status, name_tail) VALUES
      (1001, 'OverlayOwner', 'OverlayPending', 'calls', 1, 0, 'prior.go', 'go', 'pending', ''),
      (1002, 'OverlayOwner', 'OverlayEmbedding', 'extends', 2, 0, 'prior.go', 'go', 'pending', ''),
      (1003, 'OverlayOwner', 'SelectedPrior', 'calls', 3, 0, 'prior.go', 'go', 'pending', ''),
      (1004, 'TouchedPrior', 'TouchedPrior', 'calls', 1, 0, 'prior-touched.go', 'go', 'pending', ''),
      (1005, 'OverlayCallsOnly', 'OtherPrior', 'calls', 1, 0, 'other-prior.go', 'go', 'pending', '');
    INSERT INTO raw_extraction_reuse_v1 VALUES ('prior-touched.go', '', '', 0, 0, 0, 0, 1003, 1004, 0, 0);
    INSERT INTO mask_path VALUES ('masked.go');
    INSERT INTO mask_ref VALUES (2), (5);
    INSERT INTO resolution_reference_producers VALUES (2, 'dependent', 1, 'deferred');
    INSERT INTO ${DEFERRED_PRODUCERS} VALUES (2, 'this-member', 'failed');
    INSERT INTO unresolved_refs (${REF_FIELDS}, status)
      VALUES (2, 'BaseOwner', 'OverlayReplayedBase', 'calls', 2, 0, 'base.go', 'go', 'failed');`);
  addBackground(db, 'raw_unresolved_refs', 1005, background);
  db.exec(`INSERT INTO resolution_reference_producers
      SELECT id, 'dependent', 1, 'deferred' FROM raw_unresolved_refs WHERE reference_kind = 'calls';
    INSERT INTO ${DEFERRED_PRODUCERS}
      SELECT id, 'this-member', CASE WHEN id = 1001 THEN 'resolved' ELSE 'failed' END
      FROM raw_unresolved_refs WHERE reference_kind = 'calls';
    INSERT INTO unresolved_refs SELECT * FROM raw_unresolved_refs WHERE id <> 1001;
    UPDATE unresolved_refs SET status = 'failed';`);
  capture.begin(2, 'BaseOwner');
  capture.end(true);
  for (const { id, from_node_id } of db.prepare('SELECT id, from_node_id FROM raw_unresolved_refs').iterate()) {
    capture.begin(id, from_node_id);
    if (id === 1001) capture.read('node', 'ContactOnly');
    capture.end(true);
  }
  capture.seal([DEFERRED_PRODUCERS]);
}

test.each([16, 256, 512])('seeks staged pending receipts with %i unrelated receipts per shard', background => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-deferred-owner-'));
  const basePath = path.join(root, 'base.db');
  const priorPath = path.join(root, 'prior.db');
  const stage = DatabaseConnection.initialize(':memory:');
  try {
    const base = DatabaseConnection.initialize(basePath);
    try { writeBase(base.getDb(), background); } finally { base.close(); }
    const prior = DatabaseConnection.initialize(priorPath);
    try { writePriorOverlay(prior.getDb(), background); } finally { prior.close(); }
    const extracted = DatabaseConnection.initialize(path.join(root, 'extracted.db'));
    try { replayExtractionSelection(extracted.getDb(), new Set(), new Map(), () => ''); }
    finally { extracted.close(); }

    const db = stage.getDb();
    attachImmutableBase(db, basePath);
    db.prepare('ATTACH DATABASE ? AS prior_overlay').run(priorPath);
    db.prepare('ATTACH DATABASE ? AS extracted').run(path.join(root, 'extracted.db'));
    const view = installDependencyStage(db, ['base-touched.go', 'prior-touched.go'], new Set());
    view.withdrawReferences([3, 1003]);
    expect(db.prepare(`SELECT (SELECT count(*) FROM base.${DEFERRED_PRODUCERS}) AS base,
        (SELECT count(*) FROM prior_overlay.${DEFERRED_PRODUCERS}) AS prior`).get())
      .toEqual({ base: background + 6, prior: background + 5 });

    const queries = new QueryBuilder(db, false, true);
    const prepare = vi.spyOn(db, 'prepare');
    const cases = [
      { owners: ['OverlayOwner', 'BaseOwner'], kinds: ['calls', 'extends'], rows: [
        [1, 'BasePending'], [2, 'OverlayReplayedBase'], [4, 'BaseEmbedding'],
        [1001, 'OverlayPending'], [1002, 'OverlayEmbedding'],
      ] },
      { owners: ['BaseOwner'], kinds: ['extends'], rows: [[4, 'BaseEmbedding']] },
      { owners: ['BaseCallsOnly', 'OverlayCallsOnly'], kinds: ['extends'], rows: [] },
      { owners: ['Missing'], kinds: ['extends'], rows: [] },
      { owners: ['Masked', 'TouchedBase', 'TouchedPrior', 'ContactOnly'], kinds: ['calls'], rows: [] },
    ];
    const statements = cases.map(({ owners, kinds, rows }) => {
      prepare.mockClear();
      expect(queries.getUnresolvedReferencesFromNodes(owners, kinds).map(ref => [ref.rowId, ref.referenceName]))
        .toEqual(rows);
      expect(prepare).toHaveBeenCalledTimes(1);
      return { sql: prepare.mock.calls[0]![0], args: [...owners, ...kinds] };
    });
    prepare.mockRestore();

    const visible = db.prepare(`SELECT id, status FROM temp.unresolved_refs
      WHERE from_node_id IN ('BaseOwner', 'OverlayOwner') AND reference_kind = 'calls' ORDER BY abs(id)`);
    expect(visible.all()).toEqual([
      { id: -1, status: 'pending' }, { id: 2, status: 'pending' }, { id: 1001, status: 'pending' },
    ]);
    view.afterDeferred('conformance');
    expect(visible.all()).toEqual([
      { id: -1, status: 'failed' }, { id: 2, status: 'pending' }, { id: 1001, status: 'pending' },
    ]);
    view.afterDeferred('this-member');
    expect(visible.all()).toEqual([{ id: -1, status: 'failed' }, { id: 2, status: 'failed' }]);

    const plans = statements.map(({ sql, args }) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args)
      .map(({ detail }) => detail as string));
    for (const plan of plans) {
      const scans = plan.filter(detail => /^SCAN (d|owner|r|(?:base|main|prior_overlay)\.raw_unresolved_refs)\b/.test(detail));
      expect(scans, plan.join('\n')).toEqual([]);
      expect(plan).toContainEqual(expect.stringMatching(/SEARCH r USING INDEX raw_unresolved_refs_owner \(from_node_id=\?\)/));
      expect(plan.filter(detail => /^SEARCH owner USING PRIMARY KEY \(kind=\? AND key=\?\)/.test(detail))).toHaveLength(3);
      expect(plan.filter(detail => /^SEARCH (r|main\.raw_unresolved_refs) USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(detail)))
        .toHaveLength(3);
    }
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
