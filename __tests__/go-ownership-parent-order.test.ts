import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { goCrossFileMethodContainsEdges, type GoOwnershipRead } from '../src/resolution/go-method-ownership';

it('records incoming parents in stock order up to the first type, including after that type disappears', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-parent-order-'));
  const graph = DatabaseConnection.initialize(path.join(root, 'graph.db'));
  try {
    const db = graph.getDb();
    const put = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
      start_column, end_column, updated_at) VALUES (?, ?, ?, ?, ?, 'go', 1, 20, 0, 1, 0)`);
    put.run('method', 'method', 'Run', 'Worker::Run', 'pkg/method.go');
    put.run('a-file', 'file', 'method.go', 'method.go', 'pkg/method.go');
    put.run('b-first', 'type_alias', 'first', 'first', 'pkg/types.go');
    put.run('z-next', 'struct', 'next', 'next', 'pkg/types.go');
    put.run('owner', 'struct', 'Worker', 'Worker', 'pkg/types.go');
    const queries = new QueryBuilder(db);
    queries.insertEdges(['z-next', 'b-first', 'a-file'].map(source => ({ source, target: 'method', kind: 'contains' })));
    const run = async () => {
      const reads: GoOwnershipRead[] = [];
      const edges = await goCrossFileMethodContainsEdges(new QueryBuilder(db), async () => {}, { observe: read => reads.push(read) });
      expect(reads).toHaveLength(1);
      return { parents: reads[0]!.parents, edges };
    };
    expect(await run()).toEqual({
      parents: [{ id: 'a-file', kind: 'file' }, { id: 'b-first', kind: 'type_alias' }], edges: [],
    });
    db.exec("UPDATE nodes SET kind = 'function' WHERE id = 'b-first'");
    expect(await run()).toEqual({ parents: [
      { id: 'a-file', kind: 'file' }, { id: 'b-first', kind: 'function' }, { id: 'z-next', kind: 'struct' },
    ], edges: [] });
    db.exec("DELETE FROM edges WHERE source = 'z-next'");
    expect(await run()).toEqual({ parents: [
      { id: 'a-file', kind: 'file' }, { id: 'b-first', kind: 'function' },
    ], edges: [{ source: 'owner', target: 'method', kind: 'contains', line: 1, metadata: { synthesizedBy: 'go-method-contains' } }] });
  } finally {
    graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
