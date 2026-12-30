import { expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { EXTRACTION_RECEIPT } from '../src/shared/replay-extraction';
import { replaceReferenceBundles, writeReferenceHighWaterMark } from '../src/shared/replay-reference-bundles';

const fields = `from_node_id TEXT NOT NULL, reference_name TEXT NOT NULL, reference_kind TEXT NOT NULL,
  line INTEGER, col INTEGER, candidates TEXT, file_path TEXT NOT NULL, language TEXT NOT NULL`;

test('withdraws only effective bundles and allocates IDs beyond published and retired occurrences', () => {
  const { db } = createDatabase(':memory:');
  try {
    db.exec(`ATTACH ':memory:' AS base;
      ATTACH ':memory:' AS prior_overlay;
      CREATE TABLE base.raw_unresolved_refs (id INTEGER NOT NULL, ${fields});
      CREATE UNIQUE INDEX base.raw_unresolved_refs_file ON raw_unresolved_refs(file_path, id);
      CREATE TABLE base.resolution_reference_producers (raw_id INTEGER PRIMARY KEY);
      INSERT INTO base.resolution_reference_producers VALUES (1), (2), (3), (4), (60);
      INSERT INTO base.raw_unresolved_refs VALUES
        (1, 'patch', 'oldImport', 'imports', 1, 0, NULL, 'patch.ts', 'typescript'),
        (2, 'patch', 'oldCall', 'calls', 2, 0, NULL, 'patch.ts', 'typescript'),
        (3, 'deleted', 'withdrawn', 'calls', 1, 0, NULL, 'deleted.ts', 'typescript'),
        (4, 'untouched', 'original', 'calls', 1, 0, NULL, 'untouched.ts', 'typescript');
      CREATE TABLE prior_overlay.raw_unresolved_refs (id INTEGER PRIMARY KEY, ${fields});
      CREATE TABLE prior_overlay.project_metadata (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
      INSERT INTO prior_overlay.project_metadata VALUES ('overlay_reference_high_water_mark', '65', 0);
      CREATE TABLE prior_overlay.mask_path (path TEXT PRIMARY KEY);
      INSERT INTO prior_overlay.mask_path VALUES ('patch.ts');
      CREATE TABLE prior_overlay.${EXTRACTION_RECEIPT} (
        path TEXT PRIMARY KEY, unresolved_refs_after INTEGER, unresolved_refs_through INTEGER);
      INSERT INTO prior_overlay.${EXTRACTION_RECEIPT} VALUES ('patch.ts', 50, 52);
      INSERT INTO prior_overlay.raw_unresolved_refs VALUES
        (51, 'patch', 'priorCall', 'calls', 1, 0, NULL, 'patch.ts', 'typescript'),
        (52, 'patch', 'priorImport', 'imports', 2, 0, NULL, 'patch.ts', 'typescript');
      CREATE TABLE main.raw_unresolved_refs (id INTEGER PRIMARY KEY, ${fields});
      CREATE TABLE main.project_metadata (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
      CREATE TABLE main.${EXTRACTION_RECEIPT} (
        path TEXT PRIMARY KEY, unresolved_refs_after INTEGER, unresolved_refs_through INTEGER);
      INSERT INTO main.${EXTRACTION_RECEIPT} VALUES ('patch.ts', 0, 1), ('added.ts', 1, 3);
      INSERT INTO main.raw_unresolved_refs VALUES
        (1, 'patch', 'replacement', 'implements', 1, 0, NULL, 'patch.ts', 'typescript'),
        (2, 'added', 'newCall', 'calls', 1, 0, NULL, 'added.ts', 'typescript'),
        (3, 'added', 'newImport', 'imports', 2, 0, NULL, 'added.ts', 'typescript');`);

    const edit = replaceReferenceBundles(db, ['patch.ts', 'deleted.ts', 'added.ts']);
    expect([...edit.withdrawn]).toEqual([51, 52, 3]);
    expect(edit.inserted.map(({ id, file_path, reference_kind }) => [id, file_path, reference_kind])).toEqual([
      [66, 'patch.ts', 'implements'], [67, 'added.ts', 'calls'], [68, 'added.ts', 'imports'],
    ]);
    expect(edit.changes.map(({ path, before, after }) => [path, before.length, after.length])).toEqual([
      ['patch.ts', 2, 1], ['deleted.ts', 1, 0], ['added.ts', 0, 2],
    ]);
    expect(db.prepare(`SELECT unresolved_refs_after, unresolved_refs_through FROM main.${EXTRACTION_RECEIPT}
      WHERE path = ?`).get('added.ts')).toEqual({ unresolved_refs_after: 66, unresolved_refs_through: 68 });
    expect(db.prepare('SELECT id FROM base.raw_unresolved_refs WHERE file_path = ?').get('untouched.ts')).toEqual({ id: 4 });
    writeReferenceHighWaterMark(db, edit.highWaterMark);
    expect(db.prepare('SELECT value FROM main.project_metadata').get()).toEqual({ value: '68' });
  } finally {
    db.close();
  }
});
