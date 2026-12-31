import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import { createDatabase, registerReplayFunction } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import { attachImmutableBase, initializeMasks } from '../src/shared/attachment';
import { installReplayEdges } from '../src/shared/replay-edges';
import { captureExtractionContext, createReplayWork } from '../src/shared/replay-facts';
import { ReplayGroupAdmission } from '../src/shared/replay-reference-groups';
import { ReplayReferences } from '../src/shared/replay-references';
import { seedReplayPaths } from '../src/shared/replay-nodes';
import { sealReplayReferences, seedReplay } from '../src/shared/replay-sparse';
import type { UnresolvedRef } from '../src/resolution/types';

it('retains only payload-equal failed occurrences and exposes them to post-batch Go synthesis', () => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retained-ref-'));
  const basePath = path.join(area, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  const stage = DatabaseConnection.initialize(path.join(area, 'stage.db'));
  try {
    const original = base.getDb();
    original.exec(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at)
      VALUES ('type:X', 'struct', 'X', 'X', 'types.go', 'go', 1, 4, 0, 1, 0);
      CREATE TABLE raw_unresolved_refs AS SELECT * FROM unresolved_refs WHERE 0;
      INSERT INTO raw_unresolved_refs VALUES
        (10, 'type:X', 'External', 'extends', 2, 1, '["choice"]', 'types.go', 'go', 'pending', ''),
        (20, 'type:X', 'External', 'extends', 2, 1, '["choice"]', 'types.go', 'go', 'pending', ''),
        (30, 'type:X', 'External', 'extends', 2, 1, '["choice"]', 'types.go', 'go', 'pending', '');
      INSERT INTO unresolved_refs VALUES
        (10, 'type:X', 'External', 'extends', 2, 1, '["choice"]', 'types.go', 'go', 'failed', 'External'),
        (20, 'type:X', 'External', 'extends', 2, 1, '["other"]', 'types.go', 'go', 'failed', 'External'),
        (30, 'type:X', 'External', 'extends', 2, 1, '["choice"]', 'types.go', 'go', 'pending', ''),
        (40, 'type:X', 'External', 'extends', 2, 1, '["choice"]', 'types.go', 'go', 'failed', 'External');`);
    original.pragma('journal_mode = DELETE');
    base.close();

    const sql = stage.getDb();
    sql.pragma('foreign_keys = OFF');
    attachImmutableBase(sql, basePath);
    initializeMasks(sql);
    seedReplayPaths(sql, ['types.go'], new Set(), new Set());
    sql.exec('CREATE TABLE raw_unresolved_refs AS SELECT * FROM unresolved_refs WHERE 0');
    const source = new ReplayReferences(sql);
    const feed = source.prepare(true)!;
    feed.persist(feed.read(0, 50, true) as UnresolvedRef[], new Set());
    expect(source.writes.retainedFailed).toBe(1);
    expect(sql.prepare('SELECT id FROM main.unresolved_refs ORDER BY id').all()).toEqual([{ id: 2 }, { id: 3 }]);
    const graphQueries = new QueryBuilder(sql, false, true);
    expect(graphQueries.getUnresolvedReferencesFromNodes(['type:X'], ['extends']).map(({ rowId, referenceName }) => ({ rowId, referenceName })))
      .toEqual([1, 2, 3].map(rowId => ({ rowId, referenceName: 'External' })));

    sealReplayReferences(sql);
    expect(sql.prepare('SELECT id, status, candidates FROM main.unresolved_refs ORDER BY id').all())
      .toEqual([{ id: 3, status: 'failed', candidates: '["choice"]' }]);
    expect(sql.prepare('SELECT base_id FROM main.mask_ref ORDER BY base_id').all()).toEqual([{ base_id: 20 }, { base_id: 30 }]);
  } finally {
    base.close();
    stage.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});

it('rolls back only reference ordinals activated by an aborted writer', () => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retained-rollback-'));
  const basePath = path.join(area, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  const stage = DatabaseConnection.initialize(path.join(area, 'stage.db'));
  try {
    base.getDb().pragma('journal_mode = DELETE');
    base.close();
    const sql = stage.getDb();
    attachImmutableBase(sql, basePath);
    const admission = new ReplayGroupAdmission(createReplayWork(true));
    const logical = installReplayEdges(sql, (name, call) => registerReplayFunction(sql, name, call),
      undefined, undefined, admission);
    const ordinals = sql.prepare(`SELECT replay_base_reference_ordinal(10) AS before,
      replay_base_reference_ordinal(11) AS attempted`);
    logical.transaction(() => {
      expect(admission.retainReference(10, 1)).toBe(true);
    })();
    const abort = new Error('abort retained-reference transaction');
    expect(() => logical.transaction(() => {
      expect(admission.retainReference(11, 2)).toBe(true);
      expect(ordinals.get()).toMatchObject({ before: 1, attempted: 2 });
      throw abort;
    })()).toThrow(abort);
    expect(ordinals.get()).toMatchObject({ before: 1, attempted: 0 });
    logical.transaction(() => {
      expect(admission.retainReference(11, 3)).toBe(true);
    })();
    expect(ordinals.get()).toMatchObject({ before: 1, attempted: 3 });
  } finally {
    base.close();
    stage.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});

it('keeps both kinds of reference write when the outer SQLite transaction catches an error', async () => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retained-nested-'));
  const extractedPath = path.join(area, 'extracted.db');
  const root = path.join(area, 'checkout');
  const extracted = DatabaseConnection.initialize(extractedPath);
  const stage = DatabaseConnection.initialize(path.join(area, 'stage.db'));
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/nested\n\ngo 1.22\n');
    fs.writeFileSync(path.join(root, 'caller.go'), 'package nested\nfunc caller() { missing(); later() }\n');
    const index = await CodeGraph.init(root);
    try { expect((await index.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
    finally { index.close(); }
    const basePath = getDatabasePath(root);
    const base = createDatabase(basePath).db;
    try {
      // Force both occurrences through the regular resolver feed without
      // changing the dense layout or payloads of the sealed base.
      expect(base.prepare('DELETE FROM reference_group').run().changes).toBeGreaterThan(0);
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }
    captureExtractionContext(extracted.getDb(), () => 'unused');
    extracted.close();
    const sql = stage.getDb();
    // Attach a copy: an open of the legacy index path itself must take its locks (ruling 201).
    const baseCopy = path.join(area, 'base-copy.db');
    fs.copyFileSync(basePath, baseCopy);
    attachImmutableBase(sql, baseCopy);
    sql.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const work = createReplayWork(true);
    const state = new ReplayGroupAdmission(work);
    const db = seedReplay(sql, ['caller.go'], new Set(), new Set(), work, state);
    const feed = new ReplayReferences(db, work, state).prepare(true, {
      batchSize: 5000, verify: () => true, admit: () => { throw new Error('unexpected group'); },
    })!;
    const refs = feed.read(0, 5000, false) as UnresolvedRef[];
    expect(refs.map(ref => [ref.rowId, ref.referenceName])).toEqual([[1, 'missing'], [2, 'later']]);
    db.transaction(() => {
      expect(() => feed.persist([...refs, { ...refs[0]!, rowId: undefined }], new Set([2]))).toThrow('lost its source ordinal');
    })();
    expect(db.prepare('SELECT id, reference_name, status FROM temp.replay_visible_refs ORDER BY id').all()).toEqual([
      { id: 1, reference_name: 'missing', status: 'failed' },
      { id: 2, reference_name: 'later', status: 'pending' },
    ]);
    expect(work.tempReferencesWritten).toBe(0);
  } finally {
    extracted.close();
    stage.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});
