import type { SqliteDatabase } from '../db/sqlite-adapter';
import { referenceNameTail } from '../db/reference-tail';
import type { Language, UnresolvedReference, EdgeKind } from '../types';
import type { UnresolvedRef } from '../resolution/types';
import { safeJsonParse } from '../utils';
import { columns, type ReplayWork } from './replay-facts';

export const PREREQUISITE_REFERENCES = "'imports', 'extends', 'implements'";

export interface ReplayReferenceWrites {
  inserted: number;
  deleted: number;
  omitted: number;
  retainedFailed: number;
}

export interface ReplayReferenceFeed {
  total: number;
  read(after: number, limit: number, prerequisites: boolean): UnresolvedReference[];
  persist(unresolved: readonly UnresolvedRef[], deferredIds: ReadonlySet<number>): number;
  writes: ReplayReferenceWrites;
}

export class ReplayReferences {
  readonly writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
  private readonly fields: string;
  private readonly total: number;
  private materialized = false;

  constructor(private readonly db: SqliteDatabase, work?: ReplayWork) {
    const fields = columns(db, 'unresolved_refs').filter((name) => name !== 'id');
    this.fields = fields.join(', ');
    const fact = work?.measured ? 'replay_raw_reference_visit(r.rowid)' : 'r.rowid';
    db.exec(`CREATE TEMP TABLE replay_ref_order (id INTEGER PRIMARY KEY, fact INTEGER NOT NULL, local INTEGER NOT NULL, prerequisite INTEGER NOT NULL)`);
    this.total = db.prepare(`INSERT INTO temp.replay_ref_order (fact, local, prerequisite) SELECT fact, local, prerequisite FROM (
        SELECT ${fact} AS fact, 0 AS local, r.reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite, p.position, r.id AS raw_id
          FROM base.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path WHERE p.changed = 0
        UNION ALL
        SELECT ${fact}, 1, r.reference_kind IN (${PREREQUISITE_REFERENCES}), p.position, r.id
          FROM main.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path
      ) ORDER BY position, raw_id;`).run().changes;
    if (work) work.rawReferencePopulation = this.total;
    if (work?.measured) work.tempReferencesWritten += this.total;
    db.exec(`
      CREATE TEMP TABLE replay_retained_ref (base_id INTEGER PRIMARY KEY, replay_id INTEGER NOT NULL UNIQUE);
      CREATE TEMP VIEW replay_ref_input AS SELECT q.id, q.prerequisite, b.id AS base_hint,
        ${fields.map((name) => `CASE q.local WHEN 1 THEN c.${name} ELSE b.${name} END AS ${name}`).join(', ')},
        ${work?.measured ? 'replay_raw_reference_visit(q.id)' : 'q.id'} AS visit_id
      FROM temp.replay_ref_order q
      LEFT JOIN main.raw_unresolved_refs c ON q.local = 1 AND c.rowid = q.fact
      LEFT JOIN base.raw_unresolved_refs b ON q.local = 0 AND b.rowid = q.fact;
      CREATE TEMP VIEW replay_visible_refs AS SELECT * FROM main.unresolved_refs
      UNION ALL SELECT a.replay_id AS id, ${fields.map(name => `b.${name}`).join(', ')}
        FROM temp.replay_retained_ref a JOIN base.unresolved_refs b ON b.id = a.base_id;
    `);
    if (work?.measured) {
      db.exec(`CREATE TEMP TRIGGER replay_retained_reference_write AFTER INSERT ON temp.replay_retained_ref
        BEGIN SELECT replay_temp_reference_write(); END;
        ${['INSERT', 'UPDATE', 'DELETE'].map(op => `CREATE TEMP TRIGGER replay_reference_${op.toLowerCase()}_count
          AFTER ${op} ON main.unresolved_refs BEGIN SELECT replay_main_reference_write(); END;`).join('\n')}`);
    }
  }

  prepare(canStream: boolean): ReplayReferenceFeed | undefined {
    if (this.materialized) return undefined;
    const db = this.db;
    if (!canStream) {
      this.writes.inserted = db.prepare(`INSERT INTO main.unresolved_refs (id, ${this.fields})
        SELECT visit_id, ${this.fields} FROM temp.replay_ref_input ORDER BY id`).run().changes;
      this.materialized = true;
      return undefined;
    }
    const batch = db.prepare(`SELECT visit_id AS id, from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language
      FROM temp.replay_ref_input r WHERE r.id > ? AND prerequisite = ? ORDER BY r.id LIMIT ?`);
    const total = this.total;
    // Later flow repairs may insert rows without explicit IDs; reserve every
    // streamed ordinal, including those represented only by an activated row.
    db.prepare(`INSERT INTO main.sqlite_sequence (name, seq) SELECT 'unresolved_refs', ?
      WHERE NOT EXISTS (SELECT 1 FROM main.sqlite_sequence WHERE name = 'unresolved_refs')`).run(total);
    db.prepare(`UPDATE main.sqlite_sequence SET seq = max(seq, ?) WHERE name = 'unresolved_refs'`).run(total);
    const retain = db.prepare(`INSERT OR IGNORE INTO temp.replay_retained_ref (base_id, replay_id)
      SELECT b.id, r.id FROM temp.replay_ref_input r JOIN base.unresolved_refs b ON b.id = r.base_hint
      WHERE r.id = ? AND r.language IN ('go', 'typescript', 'tsx', 'javascript', 'jsx', 'cpp')
        AND b.status = 'failed' AND b.name_tail IS ?
        AND b.from_node_id IS r.from_node_id AND b.reference_name IS r.reference_name
        AND b.reference_kind IS r.reference_kind AND b.line IS r.line AND b.col IS r.col
        AND b.candidates IS r.candidates AND b.file_path IS r.file_path AND b.language IS r.language`);
    const put = db.prepare(`INSERT INTO main.unresolved_refs (id, from_node_id, reference_name, reference_kind,
      line, col, candidates, file_path, language, status, name_tail)
      SELECT id, from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language, ?, ?
      FROM temp.replay_ref_input WHERE id = ?`);
    const persist = db.transaction((unresolved: readonly UnresolvedRef[], deferred: ReadonlySet<number>) => {
      let inserted = 0;
      for (const ref of unresolved) {
        if (ref.rowId === undefined) throw new Error('A replay reference lost its source ordinal');
        const pending = deferred.has(ref.rowId);
        const status = pending ? 'pending' : 'failed';
        const tail = pending ? '' : ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind);
        // Ruby and other unclassified languages can use the physical table.
        // Synthesis's Go/C++ readers explicitly read both arms.
        if (!pending && retain.run(ref.rowId, tail).changes === 1) {
          this.writes.retainedFailed++;
          continue;
        }
        if (put.run(status, tail, ref.rowId).changes !== 1) throw new Error('A replay reference has no raw source row');
        inserted++;
      }
      return inserted;
    });
    return {
      total,
      read(after, limit, prerequisites) {
        return batch.all(after, Number(prerequisites), limit).map((row) => ({
          rowId: row.id as number, fromNodeId: row.from_node_id as string, referenceName: row.reference_name as string,
          referenceKind: row.reference_kind as EdgeKind, line: row.line as number, column: row.col as number,
          filePath: row.file_path as string, language: row.language as Language,
          candidates: row.candidates ? safeJsonParse<string[] | undefined>(row.candidates as string, undefined) : undefined,
        }));
      },
      persist: (unresolved, deferred) => {
        const inserted = persist(unresolved, deferred);
        this.writes.inserted += inserted;
        return inserted;
      },
      writes: this.writes,
    };
  }
}
