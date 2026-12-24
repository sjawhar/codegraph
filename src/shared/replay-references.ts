import type { SqliteDatabase } from '../db/sqlite-adapter';
import { referenceNameTail } from '../db/reference-tail';
import type { Language, UnresolvedReference, EdgeKind } from '../types';
import type { UnresolvedRef } from '../resolution/types';
import { safeJsonParse } from '../utils';
import { columns, PREREQUISITE_REFERENCES, type ReplayWork } from './replay-facts';
import { hasReplayReferenceGroups, planReplayReferenceGroups, type ReplayReferenceGroup } from './replay-reference-groups';

export interface ReplayReferenceWindow {
  rows: UnresolvedReference[];
  groups: ReplayReferenceGroup[];
  population: number;
  cursor: number;
}

export interface ReplayReferenceWrites {
  inserted: number;
  deleted: number;
  omitted: number;
  retainedFailed: number;
}

export interface ReplayReferenceFeed {
  total: number;
  read(after: number, limit: number, prerequisites: boolean): UnresolvedReference[];
  readWindow?(after: number, limit: number, prerequisites: boolean): ReplayReferenceWindow;
  admit?(group: ReplayReferenceGroup): void;
  persist(unresolved: readonly UnresolvedRef[], deferredIds: ReadonlySet<number>): number;
  writes: ReplayReferenceWrites;
}

export class ReplayReferences {
  readonly writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
  private readonly fields: string;
  private total = 0;
  private populated = false;
  private materialized = false;
  private grouped = false;

  constructor(private readonly db: SqliteDatabase, private readonly work?: ReplayWork, groupViews = false) {
    const fields = columns(db, 'unresolved_refs').filter((name) => name !== 'id');
    this.fields = fields.join(', ');
    db.exec(`CREATE TEMP TABLE replay_ref_order (id INTEGER PRIMARY KEY, fact INTEGER NOT NULL, local INTEGER NOT NULL, prerequisite INTEGER NOT NULL);
      CREATE TEMP TABLE replay_reference_files (
        position INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, local INTEGER NOT NULL,
        population INTEGER NOT NULL, prerequisites INTEGER NOT NULL, first INTEGER NOT NULL, prior_dependents INTEGER NOT NULL
      );
      CREATE TEMP TABLE replay_scheduled_groups (position INTEGER PRIMARY KEY);`);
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
        FROM temp.replay_retained_ref a JOIN base.unresolved_refs b ON b.id = a.base_id
      ${groupViews ? `UNION ALL SELECT replay_group_reference_ordinal(b.id) AS id, ${fields.map(name => `b.${name}`).join(', ')}
        FROM base.unresolved_refs b WHERE replay_group_reference_ordinal(b.id) != 0` : ''};
    `);
    if (work?.measured) {
      db.exec(`CREATE TEMP TRIGGER replay_retained_reference_write AFTER INSERT ON temp.replay_retained_ref
        BEGIN SELECT replay_temp_reference_write(); END;
        ${['INSERT', 'UPDATE', 'DELETE'].map(op => `CREATE TEMP TRIGGER replay_reference_${op.toLowerCase()}_count
          AFTER ${op} ON main.unresolved_refs BEGIN SELECT replay_main_reference_write(); END;`).join('\n')}`);
    }
  }

  private populate(groups: readonly ReplayReferenceGroup[] | undefined): void {
    if (this.populated) return;
    const db = this.db;
    const fact = this.work?.measured ? 'replay_raw_reference_visit(r.rowid)' : 'r.rowid';
    this.grouped = !!groups?.length;
    let inserted = 0;
    if (groups?.length) {
      const select = db.prepare('INSERT INTO temp.replay_scheduled_groups VALUES (?)');
      db.transaction(() => {
        const seedGap = db.prepare(`INSERT INTO temp.replay_ref_order
          SELECT r.id + ?, ${fact}, 0, r.reference_kind IN (${PREREQUISITE_REFERENCES})
          FROM base.raw_unresolved_refs r INDEXED BY raw_unresolved_refs_file
          WHERE r.file_path = ? AND r.id BETWEEN ? AND ?`);
        let next = 0;
        for (const group of groups) {
          const previous = groups[next - 1];
          const from = previous?.position === group.position ? previous.rawEnd + 1 : group.fileRawStart;
          if (previous?.position !== group.position) select.run(group.position);
          const offset = group.first - group.rawStart;
          if (from < group.rawStart) inserted += seedGap.run(offset, group.path, from, group.rawStart - 1).changes;
          next++;
          const last = group.fileRawStart + group.filePopulation - 1;
          if (groups[next]?.position !== group.position && group.rawEnd < last) {
            inserted += seedGap.run(offset, group.path, group.rawEnd + 1, last).changes;
          }
        }
        const seed = (schema: 'base' | 'main', local: 0 | 1) => db.prepare(`INSERT INTO temp.replay_ref_order
          SELECT p.first - 1 + row_number() OVER (PARTITION BY p.position ORDER BY r.id),
            ${fact}, ${local}, r.reference_kind IN (${PREREQUISITE_REFERENCES})
          FROM temp.replay_reference_files p CROSS JOIN ${schema}.raw_unresolved_refs r
            ${schema === 'base' ? 'INDEXED BY raw_unresolved_refs_file' : ''} ON r.file_path = p.path
          WHERE p.local = ${local} AND NOT EXISTS (SELECT 1 FROM temp.replay_scheduled_groups g WHERE g.position = p.position)`).run().changes;
        inserted += seed('base', 0) + seed('main', 1);
        if (this.work?.measured) this.work.tempReferencesWritten += inserted;
      })();
    } else {
      this.total = db.prepare(`INSERT INTO temp.replay_ref_order (fact, local, prerequisite) SELECT fact, local, prerequisite FROM (
        SELECT ${fact} AS fact, 0 AS local, r.reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite, p.position, r.id AS raw_id
        FROM base.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path WHERE p.changed = 0
        UNION ALL
        SELECT ${fact}, 1, r.reference_kind IN (${PREREQUISITE_REFERENCES}), p.position, r.id
        FROM main.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path
      ) ORDER BY position, raw_id`).run().changes;
      if (this.work?.measured) this.work.tempReferencesWritten += this.total;
    }
    if (this.work) {
      this.work.rawReferencePopulation = this.total;
      const rejected = this.work.groupRejections;
      const planned = groups?.reduce((sum, group) => sum + group.last - group.first + 1, 0) ?? 0;
      rejected.noProof = this.total - planned - rejected.contactChanged - rejected.batchChanged - rejected.probeChanged;
    }
    this.populated = true;
  }

  private groupPlan(batchSize: number, verify: (probe: string, digest: string) => boolean): ReplayReferenceGroup[] {
    if (!hasReplayReferenceGroups(this.db)) return [];
    this.db.exec(`INSERT INTO temp.replay_reference_files WITH source AS (
      SELECT p.position, p.path, 0 AS local, f.population, f.prerequisites
      FROM temp.replay_path p JOIN base.raw_reference_file_counts f ON f.path = p.path WHERE p.changed = 0
      UNION ALL
      SELECT p.position, p.path, 1, COUNT(*), SUM(r.reference_kind IN (${PREREQUISITE_REFERENCES}))
      FROM main.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path GROUP BY p.position, p.path
    ) SELECT *, COALESCE(SUM(population) OVER prior, 0) + 1,
      COALESCE(SUM(population - prerequisites) OVER prior, 0)
      FROM source WINDOW prior AS (ORDER BY position ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`);
    this.total = this.db.prepare('SELECT COALESCE(SUM(population), 0) AS n FROM temp.replay_reference_files').get().n;
    return planReplayReferenceGroups(this.db, batchSize, verify, this.work?.groupRejections);
  }

  prepare(canStream: boolean, groupProof?: {
    batchSize: number;
    verify: (probe: string, digest: string) => boolean;
    admit: (group: ReplayReferenceGroup) => void;
  }): ReplayReferenceFeed | undefined {
    if (this.materialized) return undefined;
    const db = this.db;
    const groups = canStream && groupProof && !this.populated ? this.groupPlan(groupProof.batchSize, groupProof.verify) : undefined;
    this.populate(groups);
    if (!canStream) {
      if (this.grouped) {
        db.exec('DELETE FROM temp.replay_ref_order; DELETE FROM temp.replay_scheduled_groups');
        this.populated = false;
        if (this.work) {
          const rejected = this.work.groupRejections;
          rejected.contactChanged = rejected.batchChanged = rejected.probeChanged = 0;
        }
        this.populate(undefined);
      }
      this.writes.inserted = db.prepare(`INSERT INTO main.unresolved_refs (id, ${this.fields})
        SELECT visit_id, ${this.fields} FROM temp.replay_ref_input ORDER BY id`).run().changes;
      this.materialized = true;
      return undefined;
    }
    const batch = db.prepare(`SELECT visit_id AS id, from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language
      FROM temp.replay_ref_input r WHERE r.id > ? AND prerequisite = ? AND r.id <= ? ORDER BY r.id LIMIT ?`);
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
    const read = (after: number, limit: number, prerequisites: boolean, last = Number.MAX_SAFE_INTEGER) =>
      batch.all(after, Number(prerequisites), last, limit).map((row): UnresolvedReference => ({
        rowId: row.id as number, fromNodeId: row.from_node_id as string, referenceName: row.reference_name as string,
        referenceKind: row.reference_kind as EdgeKind, line: row.line as number, column: row.col as number,
        filePath: row.file_path as string, language: row.language as Language,
        candidates: row.candidates ? safeJsonParse<string[] | undefined>(row.candidates as string, undefined) : undefined,
      }));
    let nextGroup = 0;
    return {
      total,
      read,
      readWindow: groups?.length ? (after, limit, prerequisites) => {
        if (prerequisites) {
          const rows = read(after, limit, true);
          return { rows, groups: [], population: rows.length, cursor: rows.at(-1)?.rowId ?? after };
        }
        const rows: UnresolvedReference[] = [];
        const admitted: ReplayReferenceGroup[] = [];
        let population = 0;
        let cursor = after;
        while (population < limit) {
          const group = groups[nextGroup];
          const exact = read(cursor, limit - population, false, group ? group.first - 1 : undefined);
          for (const ref of exact) rows.push(ref);
          population += exact.length;
          cursor = exact.at(-1)?.rowId ?? cursor;
          if (!group || population === limit) break;
          const size = group.last - group.first + 1;
          if (cursor >= group.first || size > limit - population) throw new Error('A proven reference run crossed its fresh batch');
          admitted.push(group);
          population += size;
          cursor = group.last;
          nextGroup++;
        }
        return { rows, groups: admitted, population, cursor };
      } : undefined,
      admit: groupProof?.admit,
      persist: (unresolved, deferred) => {
        const inserted = persist(unresolved, deferred);
        this.writes.inserted += inserted;
        return inserted;
      },
      writes: this.writes,
    };
  }
}
