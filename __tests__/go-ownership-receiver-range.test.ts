import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { installGoOwnershipCandidateIndex, goOwnershipCandidates } from '../src/shared/go-ownership-producers';

it('seeks the same ordered alias and duplicate candidates without including neighboring packages', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-ownership-range-'));
  const graph = DatabaseConnection.initialize(path.join(root, 'graph.db'));
  try {
    const db = graph.getDb();
    const put = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
      start_column, end_column, updated_at) VALUES (?, ?, 'Worker', 'Worker', ?, ?, ?, 20, 0, 1, 0)`);
    put.run('later', 'struct', 'pkg/z.go', 'go', 1);
    put.run('nested', 'struct', 'pkg/sub/a.go', 'go', 1);
    put.run('alias-b', 'type_alias', 'pkg/a.go', 'go', 3);
    put.run('nearby', 'struct', 'pkg-other/a.go', 'go', 1);
    put.run('alias-a', 'type_alias', 'pkg/a.go', 'go', 3);
    put.run('function', 'function', 'pkg/a.go', 'go', 1);
    put.run('typescript', 'class', 'pkg/a.ts', 'typescript', 1);
    put.run('other-line', 'struct', 'pkg/a.go', 'go', 9);
    put.run('root', 'struct', 'root.go', 'go', 1);
    put.run('win-separator', 'struct', 'pkg\\win.go', 'go', 1);
    const names = new QueryBuilder(db).getNodesByName('Worker');
    installGoOwnershipCandidateIndex(db, 'nodes');
    const seek = goOwnershipCandidates(db);
    const expected = names.filter(node => {
      const file = node.filePath.replace(/\\/g, '/');
      return node.language === 'go' && (node.kind === 'struct' || node.kind === 'type_alias') && file.slice(0, file.lastIndexOf('/')) === 'pkg';
    }).map(({ id }) => id);
    expect(expected).toEqual(['alias-a', 'alias-b', 'other-line', 'later', 'win-separator']);
    expect(seek('pkg', 'Worker').map(({ id }) => id)).toEqual(expected);
    expect(seek('', 'Worker').map(({ id }) => id)).toEqual(['root']);
    expect(seek('pkg', 'PreviouslyMissing')).toEqual([]);
  } finally {
    graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
