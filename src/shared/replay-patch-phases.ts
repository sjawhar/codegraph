import * as fs from 'node:fs';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { observeSharedPhases, type SharedCheckpoint } from './phases';
import { baseRawRows, columns } from './replay-facts';
import { materializeCheckpointSearch } from './replay-sparse';

function writePatchedSnapshot(db: SqliteDatabase, filename: string, phase: SharedCheckpoint): void {
  const raw = phase === 'raw';
  const pending = raw || phase === 'post-extract';
  db.prepare('ATTACH DATABASE ? AS checkpoint').run(filename);
  try {
    db.transaction(() => {
      for (const table of ['files', 'nodes', 'edges', 'unresolved_refs'] as const) {
        const fields = columns(db, table).join(', ');
        let source: string;
        if (raw && table === 'files') {
          source = `SELECT ${fields} FROM base.files UNION ALL SELECT ${fields} FROM main.raw_files`;
        } else if (raw && (table === 'nodes' || table === 'edges')) {
          source = `SELECT ${fields} FROM (${baseRawRows(db, table)}) UNION ALL SELECT ${fields} FROM main.raw_${table}`;
        } else if (table === 'unresolved_refs' && pending) {
          // Patch admission proves the inherited raw reference order and that
          // extraction and post-extract have appended no pending rows.
          source = `SELECT ${fields} FROM base.raw_unresolved_refs ORDER BY id`;
        } else {
          source = `SELECT ${fields} FROM temp.${table}`;
        }
        db.exec(`CREATE TABLE checkpoint.${table} AS ${source}`);
      }
      const memberRows = raw ? `SELECT owner, lines, names FROM (${baseRawRows(db, 'object_members')})
        UNION ALL SELECT owner, lines, names FROM main.raw_object_members`
        : 'SELECT owner, lines, names FROM temp.object_members';
      materializeCheckpointSearch(db, memberRows);
    })();
  } finally { db.exec('DETACH DATABASE checkpoint'); }
}

export function observePatchedPhases(db: SqliteDatabase, stageDbPath: string, extractedPath: string) {
  const written: string[] = [];
  const phases = observeSharedPhases(db, [stageDbPath, extractedPath], (file, phase) => {
    fs.closeSync(fs.openSync(file, 'wx'));
    written.push(file);
    writePatchedSnapshot(db, file, phase);
  });
  return { phases, discard: () => {
    for (const file of written) fs.rmSync(file, { force: true });
  } };
}
