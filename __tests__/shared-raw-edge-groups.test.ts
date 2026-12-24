import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { attachImmutableBase } from '../src/shared/attachment';
import { captureBaseFacts, captureExtractionContext, createReplayWork, sealBaseFacts } from '../src/shared/replay-facts';
import { ReplayReferences } from '../src/shared/replay-references';
import { sealReplay, seedReplay } from '../src/shared/replay-sparse';

it.each([false, true])('admits raw extraction payload before final base payload (replacement=%s)', (replace) => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-raw-edge-groups-'));
  const basePath = path.join(area, 'base.db');
  const extractedPath = path.join(area, 'extracted.db');
  const base = DatabaseConnection.initialize(basePath);
  const extracted = DatabaseConnection.initialize(extractedPath);
  const stage = DatabaseConnection.initialize(path.join(area, 'stage.db'));
  try {
    const original = base.getDb();
    original.exec(`INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
      VALUES ('one.ts', 'same', 'typescript', 1, 0, 0);
      INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('caller', 'function', 'caller', 'caller', 'one.ts', 'typescript', 1, 2, 0, 1, 0),
      ('target', 'function', 'target', 'target', 'one.ts', 'typescript', 3, 4, 0, 1, 0);
      INSERT INTO edges (source, target, kind, metadata) VALUES ('caller', 'target', 'calls', '{"pass":"raw"}');`);
    captureBaseFacts(original);
    original.exec(`UPDATE edges SET metadata = '{"pass":"final"}' WHERE source = 'caller'`);
    sealBaseFacts(original);
    original.pragma('journal_mode = DELETE');
    base.close();
    captureExtractionContext(extracted.getDb(), () => 'unused');
    extracted.close();

    const sql = stage.getDb();
    attachImmutableBase(sql, basePath);
    sql.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const work = createReplayWork(true);
    const db = seedReplay(sql, ['one.ts'], new Set(), new Set(), work);
    sql.exec('DETACH DATABASE extracted');
    expect(work.groupsAdmitted).toBeGreaterThan(0);
    expect(work.edgeInsertAttempts).toBe(0);
    const visible = db.prepare('SELECT metadata FROM edges WHERE source = ?');
    expect(visible.all('caller')).toEqual([{ metadata: '{"pass":"raw"}' }]);
    const insert = db.prepare(`INSERT OR IGNORE INTO edges (source, target, kind, metadata) VALUES ('caller', 'target', 'calls', ?)`);
    insert.run('{"pass":"loser"}');
    expect(visible.all('caller')).toEqual([{ metadata: '{"pass":"raw"}' }]);
    if (replace) {
      db.exec('DELETE FROM edges');
      insert.run('{"pass":"final"}');
      expect(visible.all('caller')).toEqual([{ metadata: '{"pass":"final"}' }]);
    }
    new ReplayReferences(db, work).prepare(false);
    sealReplay(db, work);
    expect(sql.prepare('SELECT metadata FROM main.edges').all()).toEqual(replace ? [] : [{ metadata: '{"pass":"raw"}' }]);
    expect(sql.prepare('SELECT base_id FROM main.mask_edge').all()).toEqual(replace ? [] : [{ base_id: 1 }]);
  } finally {
    base.close();
    extracted.close();
    stage.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});

it('interleaves changed raw edges before later unchanged raw and derived edges', () => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-raw-order-'));
  const basePath = path.join(area, 'base.db');
  const extractedPath = path.join(area, 'extracted.db');
  const base = DatabaseConnection.initialize(basePath);
  const extracted = DatabaseConnection.initialize(extractedPath);
  const stage = DatabaseConnection.initialize(path.join(area, 'stage.db'));
  try {
    const insertFile = (database: ReturnType<typeof base.getDb>, file: string, metadata: string) => {
      database.prepare(`INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
        VALUES (?, ?, 'typescript', 1, 0, 0)`).run(file, metadata);
      for (const role of ['caller', 'target']) {
        database.prepare(`INSERT INTO nodes
          (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at)
          VALUES (?, 'function', ?, ?, ?, 'typescript', 1, 2, 0, 1, 0)`)
          .run(file + role, role, file + role, file);
      }
      database.prepare(`INSERT INTO edges (source, target, kind, metadata) VALUES (?, ?, 'calls', ?)`)
        .run(`${file}caller`, `${file}target`, metadata);
    };
    for (const prefix of ['a', 'b', 'c']) insertFile(base.getDb(), `${prefix}.ts`, JSON.stringify(prefix));
    captureBaseFacts(base.getDb());
    sealBaseFacts(base.getDb());
    base.getDb().pragma('journal_mode = DELETE');
    base.close();
    insertFile(extracted.getDb(), 'b.ts', '"changed"');
    captureExtractionContext(extracted.getDb(), () => 'typescript');
    extracted.close();

    const sql = stage.getDb();
    attachImmutableBase(sql, basePath);
    sql.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const db = seedReplay(sql, ['a.ts', 'b.ts', 'c.ts'], new Set(['b.ts']), new Set(), createReplayWork(true));
    sql.exec('DETACH DATABASE extracted');
    db.exec(`INSERT INTO edges (source, target, kind, metadata)
      VALUES ('a.tscaller', 'c.tstarget', 'calls', '"derived"');`);
    expect(db.prepare('SELECT metadata FROM edges ORDER BY replay_order').all())
      .toEqual(['a', 'changed', 'c', 'derived'].map(value => ({ metadata: JSON.stringify(value) })));
  } finally {
    base.close();
    extracted.close();
    stage.close();
    fs.rmSync(area, { recursive: true, force: true });
  }
});
