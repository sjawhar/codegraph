import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase, initializeMasks } from '../src/shared/attachment';
import { holdLock } from '../src/shared/files';

test.each(['0', '00'])('attaches a zero-difference base (%s) read-only without a compound point lookup', (differences) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-storage-'));
  try {
    const base = path.join(dir, 'base with ? and #.db');
    DatabaseConnection.initialize(base).close();
    const direct = createDatabase(base).db;
    try {
      direct.exec("INSERT INTO project_metadata VALUES ('donor', 'writable without attachment', 0)");
      direct.exec('PRAGMA journal_mode = DELETE');
    } finally { direct.close(); }
    const overlay = DatabaseConnection.initialize(path.join(dir, 'overlay.db'));
    try {
      const db = overlay.getDb();
      initializeMasks(db);
      db.prepare("INSERT INTO main.project_metadata VALUES ('shared_differences', ?, 0)").run(differences);
      attachBase(db, base);
      db.exec("INSERT INTO main.project_metadata VALUES ('checkout', 'local', 0)");
      expect(db.prepare("SELECT value FROM main.project_metadata WHERE key = 'checkout'").get()).toMatchObject({ value: 'local' });
      expect(db.prepare('SELECT value FROM base.project_metadata').get()).toMatchObject({ value: 'writable without attachment' });
      expect(() => db.exec("UPDATE base.project_metadata SET value = 'incorrect' WHERE key = 'donor'")).toThrow(/readonly/);
      const plan = (statement: string) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all('sample').map(row => row.detail).join('\n');
      expect(plan('SELECT id FROM base.nodes NOT INDEXED WHERE id = ?')).toMatch(/SCAN (?:base\.)?nodes\b/);
      expect(plan('SELECT id FROM nodes WHERE id = ?')).toMatch(/SEARCH (?:base\.)?nodes USING/);
      expect(plan('SELECT id FROM nodes WHERE id = ?')).not.toMatch(/COMPOUND QUERY/);
      expect(fs.existsSync(`${base}-wal`)).toBe(false);
      expect(fs.existsSync(`${base}-shm`)).toBe(false);
    } finally { overlay.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.runIf(process.platform === 'linux')('a shared lease excludes a writer for the lifetime of the held descriptor', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-lease-'));
  try {
    const file = path.join(dir, 'lease');
    fs.writeFileSync(file, '');
    holdLock(file, 'try-exclusive')();
    const reader = holdLock(file, 'shared');
    try {
      expect(() => holdLock(file, 'try-exclusive')).toThrow(/another command holds the lock/);
    } finally { reader(); }
    holdLock(file, 'try-exclusive')();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('shared file coverage seeks both node shards and excludes masked symbols', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-coverage-'));
  try {
    const basePath = path.join(dir, 'base.db');
    const overlayPath = path.join(dir, 'overlay.db');
    const base = DatabaseConnection.initialize(basePath);
    const overlay = DatabaseConnection.initialize(overlayPath);
    try {
      const insertFile = `INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count)
        VALUES (?, 'hash', 'typescript', 20, 0, 0, 1)`;
      const insertNode = `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
        start_column, end_column, updated_at) VALUES (?, 'function', 'run', 'run', ?, 'typescript', 1, 1, 0, 1, 0)`;
      const donor = base.getDb();
      for (const file of ['visible.ts', 'masked.ts', 'empty.ts']) donor.prepare(insertFile).run(file);
      donor.prepare(insertNode).run('shared-visible', 'visible.ts');
      donor.prepare(insertNode).run('shared-masked', 'masked.ts');
      donor.pragma('journal_mode = DELETE');
      const db = overlay.getDb();
      initializeMasks(db);
      db.prepare(insertFile).run('local.ts');
      db.prepare(insertNode).run('local-visible', 'local.ts');
      db.exec("INSERT INTO mask_node VALUES ('shared-masked'); INSERT INTO project_metadata VALUES ('shared_differences', '1', 0)");
      attachBase(db, basePath);
      const plans: string[] = [];
      const traced = new Proxy(db, {
        get(target, key) {
          if (key === 'prepare') return (sql: string) => {
            if (sql.includes('SUM(CASE')) {
              for (const row of target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) plans.push(row.detail);
            }
            return target.prepare(sql);
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect(new QueryBuilder(traced, true).getParsedFileCounts()).toEqual([{ language: 'typescript', files: 4, parsed: 2 }]);
      expect(plans.filter(plan => /^SEARCH .*idx_nodes_file_.*\(file_path=\?\)/.test(plan))).toHaveLength(2);
    } finally {
      overlay.close();
      base.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
