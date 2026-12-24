import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';

it.each(['insert', 'update'])('invalidates sealed groups when %s replaces a member witness', async (operation) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-group-replace-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/test\n\ngo 1.22\n');
    for (const suffix of ['A', 'B']) {
      fs.writeFileSync(path.join(root, `${suffix}.go`), `package example
func target${suffix}() {}
func call${suffix}() { target${suffix}() }
`);
    }
    const graph = await CodeGraph.init(root);
    try {
      expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true);
    } finally { graph.close(); }
    const { db } = createDatabase(getDatabasePath(root));
    try {
      db.pragma('recursive_triggers = OFF');
      const cohorts = db.prepare('SELECT path FROM reference_group ORDER BY path');
      expect(cohorts.all()).toEqual([{ path: 'A.go' }, { path: 'B.go' }]);
      const key = db.prepare('SELECT key FROM reference_group_witness WHERE path = ?');
      const first = key.get('A.go').key;
      const second = key.get('B.go').key;
      expect(first).not.toBe(second);
      if (operation === 'insert') {
        expect(db.prepare(`INSERT OR REPLACE INTO reference_witness VALUES (?, '{}', '[]')`).run(second).changes).toBe(1);
        expect(cohorts.all()).toEqual([{ path: 'A.go' }]);
      } else {
        expect(db.prepare(`UPDATE OR REPLACE reference_witness SET key = ? WHERE key = ?`).run(second, first).changes).toBe(1);
        expect(cohorts.all()).toEqual([]);
      }
    } finally { db.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
