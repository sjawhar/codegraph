import type { SqliteDatabase } from '../db/sqlite-adapter';

export { PATCH_EDGE_FIELDS } from './replay-row-fields';
export { requirePatch, UnprovedOverlayPatch } from './replay-patch-proof';

export interface SparsePublicationWork {
  donorBytes: number;
  clone: 'copy' | 'in-place' | 'new';
  source: { verifiedReads: number; verifiedBytes: number; predecessorInputs: number; filePathVisits: number; witnesses: number };
  tables: Record<string, { read: number; copied: number; written: number }>;
}

/** A keyed publication: applied in place to the live overlay, or validated in a private copy. */
export interface PatchPublication {
  kind: 'patched';
  apply?(db: SqliteDatabase): void;
  validate(db: SqliteDatabase): void;
  discardSnapshots(): void;
  work: SparsePublicationWork;
}

export function patchWork(donorBytes: number, clone: SparsePublicationWork['clone'] = 'copy'): SparsePublicationWork {
  return { donorBytes, clone,
    source: { verifiedReads: 0, verifiedBytes: 0, predecessorInputs: 0, filePathVisits: 0, witnesses: 0 }, tables: {} };
}

type PatchRow = Record<string, string | number | null>;
type RawFact = 'nodes' | 'edges' | 'unresolved_refs' | 'object_members';
export type PatchExtractionReceipt = { path: string; digest: string; signature: string } &
  Record<`${RawFact}_${'after' | 'through'}`, number>;

export class PatchRows {
  constructor(readonly db: SqliteDatabase, private readonly work: SparsePublicationWork) {}

  count(table: string, operation: 'read' | 'copied' | 'written', count: number): void {
    if (count === 0) return;
    const totals = this.work.tables[table] ??= { read: 0, copied: 0, written: 0 };
    totals[operation] += count;
  }

  all<T = PatchRow>(table: string, sql: string, ...args: unknown[]): T[] {
    const rows = this.db.prepare(sql).all(...args);
    this.count(table, 'read', rows.length);
    return rows;
  }

  one<T = PatchRow>(table: string, sql: string, ...args: unknown[]): T | undefined {
    const row = this.db.prepare(sql).get(...args);
    this.count(table, 'read', row === undefined ? 0 : 1);
    return row;
  }

  run(table: string, sql: string, ...args: unknown[]): number {
    const changes = this.db.prepare(sql).run(...args).changes;
    this.count(table, 'written', changes);
    return changes;
  }

  insert(table: string, row: Record<string, unknown>, copied = false): void {
    const fields = Object.keys(row);
    const changes = this.run(table, `INSERT INTO main.${table} (${fields.join(', ')})
      VALUES (${fields.map(() => '?').join(', ')})`, ...Object.values(row));
    if (copied) this.count(table, 'copied', changes);
  }
}
