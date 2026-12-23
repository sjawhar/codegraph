import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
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
