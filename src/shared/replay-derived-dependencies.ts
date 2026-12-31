import type { SqliteDatabase } from '../db/sqlite-adapter';
import {
  replaceDerivedReadsByPartition, seekDerivedReadsByLookup, seekDerivedReadsByPartition, type DerivedRead,
} from './resolution-dependencies';

export const REPLACED_PARTITIONS = 'derived_dependency_replaced_partition';

export interface DerivedPartitionUpdate {
  boundary: string;
  pass: string;
  partition: string;
  reads: readonly DerivedRead[];
}

/** Read the last published partition, including an explicit empty replacement. */
export function priorDerivedReads(db: SqliteDatabase, overlay: 'main' | 'prior_overlay' = 'prior_overlay') {
  const hasReplacements = db.prepare(`SELECT 1 FROM ${overlay}.sqlite_schema WHERE type = 'table' AND name = ?`)
    .get(REPLACED_PARTITIONS);
  const replaced = hasReplacements ? db.prepare(`SELECT 1 FROM ${overlay}.${REPLACED_PARTITIONS}
    WHERE boundary = ? AND pass = ? AND partition = ?`) : undefined;
  const work = { postingRowsRead: 0, maskReads: 0 };
  function isReplaced(boundary: string, pass: string, partition: string): boolean {
    if (!replaced) return false;
    work.maskReads++;
    return replaced.get(boundary, pass, partition) !== undefined;
  }
  return {
    work,
    *byLookup(boundary: string, pass: string, lookupKind: string, lookupKey: string): IterableIterator<DerivedRead> {
      for (const read of seekDerivedReadsByLookup(db, overlay, boundary, pass, lookupKind, lookupKey)) {
        work.postingRowsRead++;
        yield read;
      }
      for (const read of seekDerivedReadsByLookup(db, 'base', boundary, pass, lookupKind, lookupKey)) {
        work.postingRowsRead++;
        if (!isReplaced(boundary, pass, read.partition)) yield read;
      }
    },
    *byPartition(boundary: string, pass: string, partition: string): IterableIterator<DerivedRead> {
      const schema = isReplaced(boundary, pass, partition) ? overlay : 'base';
      for (const read of seekDerivedReadsByPartition(db, schema, boundary, pass, partition)) {
        work.postingRowsRead++;
        yield read;
      }
    },
  };
}

/** The caller clears, then reseals the dependency receipt in the graph transaction. */
export function publishDerivedPartitions(db: SqliteDatabase, updates: readonly DerivedPartitionUpdate[]): void {
  if (!updates.length) return;
  if (!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(REPLACED_PARTITIONS)) {
    db.exec(`CREATE TABLE main.${REPLACED_PARTITIONS} (
      boundary TEXT NOT NULL, pass TEXT NOT NULL, partition TEXT NOT NULL,
      PRIMARY KEY (boundary, pass, partition)
    ) WITHOUT ROWID;
    ${['INSERT', 'UPDATE', 'DELETE'].map(operation => `
      CREATE TRIGGER main.${REPLACED_PARTITIONS}_${operation.toLowerCase()}
        AFTER ${operation} ON ${REPLACED_PARTITIONS}
        BEGIN DELETE FROM resolution_dependency_seal; END;`).join('\n')}`);
  }
  const mask = db.prepare(`INSERT OR IGNORE INTO main.${REPLACED_PARTITIONS} VALUES (?, ?, ?)`);
  for (const { boundary, pass, partition, reads } of updates) {
    replaceDerivedReadsByPartition(db, boundary, pass, partition, reads);
    mask.run(boundary, pass, partition);
  }
}
