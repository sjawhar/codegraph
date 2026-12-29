import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { attachImmutableBase, initializeMasks } from '../src/shared/attachment';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { installDependencyStage } from '../src/shared/replay-dependency-stage';
import { seedReplayExtraction } from '../src/shared/replay-extraction';
import { captureBaseFacts, sealBaseFacts } from '../src/shared/replay-facts';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { ResolutionProducers } from '../src/shared/resolution-producers';

function writeBase(filename: string): void {
  const base = DatabaseConnection.initialize(filename);
  try {
    const db = base.getDb();
    db.exec(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('Child', 'class', 'Child', 'Child', 'child.ts', 'typescript', 1, 1, 0, 1, 0),
      ('Target', 'class', 'Target', 'Target', 'target.ts', 'typescript', 1, 1, 0, 1, 0);
      INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) VALUES
      ('Child', 'OldBinding', 'extends', 1, 0, 'child.ts', 'typescript'),
      ('Child', 'NewBinding', 'extends', 1, 0, 'child.ts', 'typescript');`);
    captureBaseFacts(db);
    const producers = new ResolutionProducers(db);
    producers.capturePostExtractReferences();
    for (const id of [1, 2]) {
      producers.dependencies.begin(id, 'Child');
      producers.dependencies.end(true);
    }
    producers.recordEdges('prerequisite', 0, [1], [
      { source: 'Child', target: 'Target', kind: 'extends', line: 1, column: 0 },
    ], new QueryBuilder(db));
    producers.recordReferences('prerequisite', 0, [1], [], new Set());
    producers.recordReferences('prerequisite', 1, [], [2], new Set());
    db.exec("DELETE FROM unresolved_refs WHERE id = 1; UPDATE unresolved_refs SET status = 'failed' WHERE id = 2");
    producers.seal();
    sealBaseFacts(db);
    expect(db.prepare('SELECT prerequisite_visibility FROM resolution_dependency_schedule').get())
      .toEqual({ prerequisite_visibility: 1 });
    expect(db.prepare('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' });
  } finally { base.close(); }
}

function prerequisiteWindows(moved: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-prerequisite-batch-'));
  const basePath = path.join(root, 'base.db');
  const priorPath = path.join(root, 'prior.db');
  const extractedPath = path.join(root, 'extracted.db');
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  try {
    writeBase(basePath);
    const prior = DatabaseConnection.initialize(priorPath);
    try {
      const db = prior.getDb();
      initializeMasks(db);
      seedReplayExtraction(db, 'main');
      new ResolutionDependencyCapture(db);
      new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
      db.exec('CREATE TABLE overlay_edge_ordinal (edge_id INTEGER PRIMARY KEY, visible_id INTEGER NOT NULL)');
      if (moved) {
        // Exact bootstrap can keep the physical base edge when a different
        // occurrence attempts the same identity in a later batch.
        db.exec(`INSERT INTO resolution_reference_producers VALUES
          (1, 'prerequisite', 0, 'failed'), (2, 'prerequisite', 1, 'resolved');
          INSERT INTO resolution_edge_attempts (phase, batch, attempt, raw_id, source, target, kind, line, col)
            VALUES ('prerequisite', 1, 0, 2, 'Child', 'Target', 'extends', 1, 0);
          INSERT INTO mask_ref VALUES (2);`);
      }
    } finally { prior.close(); }
    const extracted = DatabaseConnection.initialize(extractedPath);
    try { seedReplayExtraction(extracted.getDb(), 'main'); }
    finally { extracted.close(); }
    const db = stage.getDb();
    attachImmutableBase(db, basePath);
    db.prepare('ATTACH DATABASE ? AS prior_overlay').run(priorPath);
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const dependencyStage = installDependencyStage(db, []);
    const visible = db.prepare("SELECT id, target FROM edges WHERE source = 'Child' AND kind = 'extends'");
    const before = visible.all();
    dependencyStage.afterBatch(0);
    const first = visible.all();
    dependencyStage.afterBatch(1);
    return { before, first, second: visible.all() };
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the prerequisite window check detects a moved winner even when final edges agree', () => {
  const reachesTarget = [{ id: -1, target: 'Target' }];
  const original = prerequisiteWindows(false);
  const moved = prerequisiteWindows(true);
  const originalSchedule = { before: [], first: reachesTarget, second: reachesTarget };
  const movedSchedule = { before: [], first: [], second: reachesTarget };
  const compare = (actual: typeof original, expected: typeof original) => {
    expect(actual.before, 'before prerequisite batches').toEqual(expected.before);
    expect(actual.first, 'after prerequisite batch 0').toEqual(expected.first);
    expect(actual.second, 'after prerequisite batch 1').toEqual(expected.second);
  };

  expect(original.second).toEqual(moved.second);
  expect(() => compare(moved, originalSchedule)).toThrow('after prerequisite batch 0');
  expect(() => compare(original, movedSchedule)).toThrow('after prerequisite batch 0');
  compare(original, originalSchedule);
  compare(moved, movedSchedule);
});
