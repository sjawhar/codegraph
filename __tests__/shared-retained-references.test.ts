import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { attachImmutableBase, initializeMasks } from '../src/shared/attachment';
import { ReplayReferences } from '../src/shared/replay-references';
import { seedReplayPaths } from '../src/shared/replay-nodes';
import { sealReplayReferences } from '../src/shared/replay-sparse';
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
