import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Language } from '../types';

export const EXTRACTION_CONTEXT = 'raw_extraction_context';

export function captureExtractionContext(db: SqliteDatabase, signature: (file: string, language: Language) => string): void {
  db.transaction(() => {
    db.exec(`CREATE TABLE ${EXTRACTION_CONTEXT} (path TEXT PRIMARY KEY, signature TEXT NOT NULL) WITHOUT ROWID`);
    const insert = db.prepare(`INSERT INTO ${EXTRACTION_CONTEXT} VALUES (?, ?)`);
    for (const file of db.prepare('SELECT path, language FROM main.files').iterate()) {
      insert.run(file.path, signature(file.path, file.language));
    }
  })();
}

const INVERSE_TABLES = ['nodes', 'edges', 'object_members'] as const;

export function columns(db: SqliteDatabase, table: string): string[] {
  return db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => name);
}

export function captureBaseFacts(db: SqliteDatabase): void {
  db.transaction(() => {
    db.exec('CREATE TABLE raw_unresolved_refs AS SELECT * FROM main.unresolved_refs ORDER BY id');
    db.exec('CREATE INDEX raw_unresolved_refs_file ON raw_unresolved_refs(file_path, id)');
    for (const table of INVERSE_TABLES) {
      db.exec(`CREATE TEMP TABLE before_${table} AS SELECT rowid AS raw_order, * FROM main.${table}`);
      db.exec(`CREATE UNIQUE INDEX temp.before_${table}_id ON before_${table}(id)`);
    }
  })();
}

export function sealBaseFacts(db: SqliteDatabase): void {
  db.transaction(() => {
    for (const table of INVERSE_TABLES) {
      const fields = columns(db, table).filter((name) => name !== 'updated_at');
      const equal = fields.map((name) => `old.${name} IS n.${name}`).join(' AND ');
      db.exec(`
        CREATE TABLE raw_${table} AS SELECT old.* FROM temp.before_${table} old
          WHERE NOT EXISTS (SELECT 1 FROM main.${table} n WHERE n.id = old.id AND n.rowid = old.raw_order AND ${equal});
        CREATE UNIQUE INDEX raw_${table}_id ON raw_${table}(id);
        CREATE TABLE raw_${table}_scope AS SELECT COALESCE(MAX(raw_order), 0) AS max_order FROM temp.before_${table};
        CREATE TABLE raw_${table}_mask AS SELECT n.id FROM main.${table} n
          WHERE n.rowid <= (SELECT max_order FROM raw_${table}_scope)
            AND NOT EXISTS (SELECT 1 FROM temp.before_${table} old WHERE old.id = n.id);
        CREATE UNIQUE INDEX raw_${table}_mask_id ON raw_${table}_mask(id);
        DROP TABLE temp.before_${table};
      `);
    }
  })();
}

export function baseRawRows(db: SqliteDatabase, table: (typeof INVERSE_TABLES)[number]): string {
  const list = columns(db, table);
  return `SELECT n.rowid AS raw_order, ${list.map((name) => `n.${name}`).join(', ')} FROM base.${table} n
    WHERE n.rowid <= (SELECT max_order FROM base.raw_${table}_scope)
      AND NOT EXISTS (SELECT 1 FROM base.raw_${table}_mask m WHERE m.id = n.id)
      AND NOT EXISTS (SELECT 1 FROM base.raw_${table} p WHERE p.id = n.id)
    UNION ALL SELECT raw_order, ${list.join(', ')} FROM base.raw_${table}`;
}
