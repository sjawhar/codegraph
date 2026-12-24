import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { goCrossFileMethodContainsEdges } from '../src/resolution/go-method-ownership';
import { attachImmutableBase } from '../src/shared/attachment';
import { GoOwnershipCapture, GoOwnershipReplay } from '../src/shared/go-ownership-producers';
import { admitReplayOwnership } from '../src/shared/replay-edges';
import { captureBaseFacts, captureExtractionContext, createReplayWork, sealBaseFacts } from '../src/shared/replay-facts';
import { ReplayGroupAdmission } from '../src/shared/replay-reference-groups';
import { seedReplay } from '../src/shared/replay-sparse';

it('dirties a method through its recorded parent when only the parent node kind changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-parent-invalidation-'));
  const basePath = path.join(root, 'base.db');
  const inputPath = path.join(root, 'input.db');
  const base = DatabaseConnection.initialize(basePath);
  const input = DatabaseConnection.initialize(inputPath);
  const exactStage = DatabaseConnection.initialize(path.join(root, 'exact.db'));
  const boundedStage = DatabaseConnection.initialize(path.join(root, 'bounded.db'));
  const files = ['clean/method.go', 'clean/types.go', 'pkg/method.go', 'pkg/parent.go', 'pkg/types.go'];
  const edges = `SELECT source, target, kind, line, col, metadata, provenance FROM edges ORDER BY source, target, kind, line, col`;
  try {
    const db = base.getDb();
    const file = db.prepare(`INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at) VALUES (?, 'x', 'go', 1, 0, 0)`);
    for (const name of files) file.run(name);
    const node = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
      start_column, end_column, updated_at) VALUES (?, ?, ?, ?, ?, 'go', 1, 20, 0, 1, 0)`);
    node.run('method', 'method', 'Run', 'Worker::Run', 'pkg/method.go');
    node.run('a-file', 'file', 'method.go', 'method.go', 'pkg/method.go');
    node.run('parent', 'type_alias', 'first', 'first', 'pkg/parent.go');
    node.run('owner', 'struct', 'Worker', 'Worker', 'pkg/types.go');
    node.run('clean-method', 'method', 'Run', 'Worker::Run', 'clean/method.go');
    node.run('clean-owner', 'struct', 'Worker', 'Worker', 'clean/types.go');
    const original = new QueryBuilder(db);
    original.insertEdges(['parent', 'a-file'].map(source => ({ source, target: 'method', kind: 'contains' })));
    captureBaseFacts(db);
    const capture = new GoOwnershipCapture(db);
    const pass = capture.start();
    pass.insert!(await goCrossFileMethodContainsEdges(original, async () => {}, pass), original);
    capture.seal();
    sealBaseFacts(db);
    expect(db.prepare('SELECT parent_id, ordinal, kind FROM go_ownership_parent WHERE method_id = ? ORDER BY ordinal').all('method')).toEqual([
      { parent_id: 'a-file', ordinal: 0, kind: 'file' }, { parent_id: 'parent', ordinal: 1, kind: 'type_alias' },
    ]);
    expect(db.prepare('SELECT winner FROM go_ownership_producer WHERE method_id = ?').get('method')).toEqual({ winner: null });
    db.pragma('journal_mode = DELETE');
    base.close();
    captureExtractionContext(input.getDb(), () => 'go');
    input.getDb().pragma('journal_mode = DELETE');
    input.close();

    let exact;
    for (const [stage, bounded] of [[exactStage, false], [boundedStage, true]] as const) {
      const sql = stage.getDb();
      attachImmutableBase(sql, basePath);
      sql.prepare('ATTACH DATABASE ? AS extracted').run(inputPath);
      const work = createReplayWork(true, false);
      const groups = new ReplayGroupAdmission(work);
      const logical = seedReplay(sql, files, new Set(), new Set(), work, groups, true);
      sql.exec('DETACH DATABASE extracted');
      // No new method/receiver or changed contains edge can invalidate the
      // sealed producer. Only its reverse parent lookup can reach this edit.
      logical.exec("UPDATE nodes SET kind = 'function' WHERE id = 'parent'");
      expect(logical.prepare("SELECT target FROM temp.go_ownership_early_contains").all()).toEqual([]);
      const queries = new QueryBuilder(logical);
      const replay = new GoOwnershipReplay(logical, { forceExact: !bounded, allowBounded: true,
        activate: (first, last, dirty) => admitReplayOwnership(logical, first, last, dirty) });
      const pass = replay.start(queries);
      pass.before?.();
      pass.insert!(await goCrossFileMethodContainsEdges(queries, async () => {}, pass), queries);
      expect(replay.work.mode).toBe(bounded ? 'bounded' : 'exact');
      expect(replay.work.producerVisits).toBe(bounded ? 1 : 2);
      expect(replay.work.edgeInsertAttempts).toBe(bounded ? 1 : 2);
      expect(logical.prepare("SELECT source FROM edges WHERE target = 'method' AND json_extract(metadata,'$.synthesizedBy') = 'go-method-contains'").all())
        .toEqual([{ source: 'owner' }]);
      if (!bounded) exact = logical.prepare(edges).all();
      else expect(logical.prepare(edges).all()).toEqual(exact);
    }
  } finally {
    base.close();
    input.close();
    exactStage.close();
    boundedStage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
