import type { SqliteDatabase } from '../db/sqlite-adapter';
import { referenceNameTail } from '../db/reference-tail';
import type { Language, UnresolvedReference, EdgeKind, Edge } from '../types';
import type { ResolutionContext, ResolutionResult, UnresolvedRef } from '../resolution/types';
import { LRUCache } from '../resolution/lru-cache';
import { safeJsonParse } from '../utils';
import { columns, PREREQUISITE_REFERENCES, type ReplayWork } from './replay-facts';
import { hasReplayReferenceGroups, planReplayReferenceGroups, type ReplayGroupAdmission, type ReplayReferenceGroup } from './replay-reference-groups';
import type { OverlayReferenceInput } from './overlay-reference-dependencies';
import type { AffectedExecution } from './replay-affected-references';
import type { DeferredReferencePhase, ReferencePhase } from './resolution-producers';
import { captureGoEdgeCandidates, prepareCarriedGoCallAdmission, prepareGoEdgeReceipts } from './go-affected-edge-receipts';
import { REFERENCE_FIELDS } from './replay-row-fields';

export { REFERENCE_FIELDS } from './replay-row-fields';

export interface ReplayReferenceWindow {
  rows: UnresolvedReference[];
  groups: ReplayReferenceGroup[];
  population: number;
  cursor: number;
  /** The fresh batch coordinate when the feed omits unaffected batches. */
  batch?: number;
  retained?: { resolved: number; failed: number; deferred?: number };
}

export interface ReplayReferenceWrites {
  inserted: number;
  deleted: number;
  omitted: number;
  retainedFailed: number;
}

export type ReplayDeferredPersistence = (
  phase: DeferredReferencePhase, result: ResolutionResult, edges: readonly Edge[],
  ordinals: readonly (number | undefined)[],
) => number;

export interface ReplayReferenceFeed {
  total: number;
  postExtractStart?: number;
  read(after: number, limit: number, prerequisites: boolean): UnresolvedReference[];
  hasNodeName?(name: string): boolean;
  /** Membership by JavaScript-lowercased name. Undefined delegates to the resolver's full lookup. */
  hasFoldedNodeName?(name: string): boolean | undefined;
  readWindow?(after: number, limit: number, prerequisites: boolean): ReplayReferenceWindow;
  admit?(group: ReplayReferenceGroup): void;
  phaseBarrier?: {
    /** Return false if the feed settled the affected identities itself. */
    beforeLink(phase: ReferencePhase, edges: readonly Edge[]): void | false;
    afterLink(phase: ReferencePhase): void;
  };
  afterDeferred?(phase: DeferredReferencePhase): void;
  persistDeferred?: ReplayDeferredPersistence;
  settleSynthesis?(context: ResolutionContext): Promise<number>;
  settleParameterFlow?(context: ResolutionContext): Promise<void>;
  persist(unresolved: readonly UnresolvedRef[], deferredIds: ReadonlySet<number>): number;
  writes: ReplayReferenceWrites;
}

interface ReferenceFileRun {
  path: string;
  local: 0 | 1;
  first: number;
  population: number;
  prerequisites: number;
  rawFirst: number;
}

export function referenceFromRow(row: Record<string, unknown>): UnresolvedReference {
  return {
    rowId: row.id as number, fromNodeId: row.from_node_id as string, referenceName: row.reference_name as string,
    referenceKind: row.reference_kind as EdgeKind, line: row.line as number, column: row.col as number,
    filePath: row.file_path as string, language: row.language as Language,
    candidates: row.candidates ? safeJsonParse<string[] | undefined>(row.candidates as string, undefined) : undefined,
  };
}

/** Dense raw IDs already encode the within-file order; keep only a file offset. */
function denseOrder(db: SqliteDatabase, admission: ReplayGroupAdmission, sealed: boolean, work?: ReplayWork) {
  const stores = ['base', 'main'] as const;
  const prereq = `reference_kind IN (${PREREQUISITE_REFERENCES})`;
  db.exec(`CREATE UNIQUE INDEX main.raw_unresolved_refs_file ON raw_unresolved_refs(file_path, id);
    CREATE INDEX main.raw_unresolved_refs_prerequisite ON raw_unresolved_refs(file_path, id) WHERE ${prereq}`);
  const bounds = stores.map(schema => db.prepare(`SELECT
    (SELECT id FROM ${schema}.raw_unresolved_refs WHERE file_path = @path ORDER BY id LIMIT 1) AS first,
    (SELECT id FROM ${schema}.raw_unresolved_refs WHERE file_path = @path ORDER BY id DESC LIMIT 1) AS last,
    ${schema === 'base' && !sealed ? `(SELECT count(*) FROM base.raw_unresolved_refs INDEXED BY raw_unresolved_refs_prerequisite
      WHERE file_path = @path AND ${prereq})` : 'NULL'} AS prerequisites`));
  const runs: ReferenceFileRun[] = [];
  const prerequisiteRuns: ReferenceFileRun[] = [];
  const dependentRuns: ReferenceFileRun[] = [];
  for (const file of db.prepare(`SELECT path, local, first, population, prerequisites
    FROM temp.replay_reference_files ORDER BY position`).iterate()) {
    const range = bounds[file.local as 0 | 1]!.get({ path: file.path });
    // The sealed population and IDs come from one extraction transaction.
    // A unique key and the bounds prove density without reading each payload.
    if (!Number.isSafeInteger(range.first) || range.last - range.first + 1 !== file.population ||
      (range.prerequisites !== null && range.prerequisites !== file.prerequisites)) return undefined;
    const run = { ...file, rawFirst: range.first };
    runs.push(run);
    if (run.prerequisites !== 0) prerequisiteRuns.push(run);
    if (run.prerequisites !== run.population) dependentRuns.push(run);
  }
  const locate = (source: readonly ReferenceFileRun[], id: number) => {
    let lo = 0;
    let hi = source.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const file = source[mid]!;
      if (file.first + file.population <= id) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const ordinal = work?.measured ? 'replay_raw_reference_visit(r.id + ?)' : 'r.id + ?';
  const inputs = stores.map(schema => [true, false].map(prerequisites => {
    const index = prerequisites ? 'prerequisite' : schema === 'base' && sealed ? 'dependent' : 'file';
    return db.prepare(`SELECT ${ordinal} AS id, ${REFERENCE_FIELDS}
      FROM ${schema}.raw_unresolved_refs r INDEXED BY raw_unresolved_refs_${index}
      WHERE file_path = ? AND r.id BETWEEN ? AND ? AND ${prerequisites ? prereq : `NOT (${prereq})`}
      ORDER BY r.id LIMIT ?`);
  }));
  const retain = db.prepare(`SELECT 1 FROM base.raw_unresolved_refs r JOIN base.unresolved_refs b ON b.id = r.id
    WHERE r.file_path = ? AND r.id = ? AND ${sameFailedReference}`);
  const put = stores.map(schema => db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
    SELECT ?, ${REFERENCE_FIELDS}, ?, ? FROM ${schema}.raw_unresolved_refs WHERE file_path = ? AND id = ?`));
  return {
    input(id: number): OverlayReferenceInput | undefined {
      const file = runs[locate(runs, id)];
      if (!file || file.first > id) return undefined;
      return { local: file.local === 1, path: file.path, rawId: file.rawFirst + id - file.first };
    },
    write(id: number, status: 'pending' | 'failed', tail: string): number | 'retained' {
      const file = runs[locate(runs, id)];
      if (!file || file.first > id) return 0;
      const rawId = file.rawFirst + id - file.first;
      if (status === 'failed' && !file.local && retain.get(file.path, rawId, tail) &&
          admission.retainReference(rawId, id)) return 'retained';
      return put[file.local]!.run(id, status, tail, file.path, rawId).changes;
    },
    read(after: number, limit: number, prerequisites: boolean, last: number) {
      const rows = [];
      const source = prerequisites ? prerequisiteRuns : dependentRuns;
      for (let i = locate(source, after + 1); i < source.length && rows.length < limit; i++) {
        const file = source[i]!;
        if (file.first > last) break;
        const offset = file.first - file.rawFirst;
        const start = Math.max(file.first, after + 1) - offset;
        const end = Math.min(file.first + file.population - 1, last) - offset;
        if (start > end) continue;
        const batch = inputs[file.local]![prerequisites ? 0 : 1]!.all(offset, file.path, start, end, limit - rows.length);
        for (const row of batch) rows.push(row);
      }
      return rows;
    },
  };
}

const sameFailedReference = `r.language IN ('go', 'typescript', 'tsx', 'javascript', 'jsx', 'cpp')
  AND b.status = 'failed' AND b.name_tail IS ?
  AND b.from_node_id IS r.from_node_id AND b.reference_name IS r.reference_name
  AND b.reference_kind IS r.reference_kind AND b.line IS r.line AND b.col IS r.col
  AND b.candidates IS r.candidates AND b.file_path IS r.file_path AND b.language IS r.language`;

export class ReplayReferences {
  readonly writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
  private readonly fields: string;
  private total = 0;
  private populated = false;
  private materialized = false;
  private denseScheduled = false;
  private observedInput?: (id: number) => OverlayReferenceInput | undefined;

  overlayInput(ref: UnresolvedRef): OverlayReferenceInput | undefined {
    const input = ref.rowId === undefined ? undefined : this.observedInput?.(ref.rowId);
    return input?.path === ref.filePath ? input : undefined;
  }

  constructor(private readonly db: SqliteDatabase, private readonly work?: ReplayWork,
    private readonly admission?: ReplayGroupAdmission) {
    const fields = columns(db, 'unresolved_refs').filter((name) => name !== 'id');
    this.fields = fields.join(', ');
    db.exec(`CREATE TEMP TABLE replay_ref_order (id INTEGER PRIMARY KEY, fact INTEGER NOT NULL, local INTEGER NOT NULL, prerequisite INTEGER NOT NULL);
      CREATE TEMP TABLE replay_reference_files (
        position INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, local INTEGER NOT NULL,
        population INTEGER NOT NULL, prerequisites INTEGER NOT NULL, first INTEGER NOT NULL,
        prior_dependents INTEGER NOT NULL, prior_prerequisites INTEGER NOT NULL
      );`);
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
      ${admission ? `UNION ALL SELECT replay_base_reference_ordinal(b.id) AS id, ${fields.map(name => `b.${name}`).join(', ')}
        FROM base.unresolved_refs b WHERE replay_base_reference_ordinal(b.id) != 0` : ''};
    `);
    if (work?.measured) {
      db.exec(`CREATE TEMP TRIGGER replay_retained_reference_write AFTER INSERT ON temp.replay_retained_ref
        BEGIN SELECT replay_temp_reference_write(); END;
        ${['INSERT', 'UPDATE', 'DELETE'].map(op => `CREATE TEMP TRIGGER replay_reference_${op.toLowerCase()}_count
          AFTER ${op} ON main.unresolved_refs BEGIN SELECT replay_main_reference_write(); END;`).join('\n')}`);
    }
  }

  private populate(dense = false): void {
    if (this.populated) return;
    const db = this.db;
    const fact = this.work?.measured ? 'replay_raw_reference_visit(r.rowid)' : 'r.rowid';
    this.denseScheduled = dense;
    if (!dense) {
      this.total = db.prepare(`INSERT INTO temp.replay_ref_order (fact, local, prerequisite) SELECT fact, local, prerequisite FROM (
        SELECT ${fact} AS fact, 0 AS local, r.reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite, p.position, r.id AS raw_id
        FROM base.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path WHERE p.changed = 0
        UNION ALL
        SELECT ${fact}, 1, r.reference_kind IN (${PREREQUISITE_REFERENCES}), p.position, r.id
        FROM main.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path
      ) ORDER BY position, raw_id`).run().changes;
      if (this.work?.measured) this.work.tempReferencesWritten += this.total;
    }
    if (this.work) this.work.rawReferencePopulation = this.total;
    this.populated = true;
  }

  private seedFileSchedule(): 'sealed' | 'legacy' | undefined {
    if (!hasReplayReferenceGroups(this.db)) return undefined;
    const sealed = this.db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'reference_group_schedule'`).get();
    if (sealed && !this.db.prepare('SELECT 1 FROM base.reference_group_schedule WHERE version = 1').get()) return undefined;
    const indexes = this.db.prepare('PRAGMA base.index_list(raw_unresolved_refs)').all();
    if (!indexes.some(row => row.name === 'raw_unresolved_refs_file' && row.unique === 1) ||
        !indexes.some(row => row.name === 'raw_unresolved_refs_prerequisite' && row.partial === 1) ||
        (sealed && !indexes.some(row => row.name === 'raw_unresolved_refs_dependent' && row.partial === 1))) return undefined;
    // A missing count normally means the file produced no references. Check
    // that at the raw-file index before dropping the path from the schedule.
    if (this.db.prepare(`SELECT 1 FROM temp.replay_path p WHERE p.changed = 0
      AND NOT EXISTS (SELECT 1 FROM base.raw_reference_file_counts f WHERE f.path = p.path)
      AND EXISTS (SELECT 1 FROM base.raw_unresolved_refs r INDEXED BY raw_unresolved_refs_file WHERE r.file_path = p.path)
      LIMIT 1`).get()) return undefined;
    this.db.exec(`INSERT INTO temp.replay_reference_files WITH source AS (
      SELECT p.position, p.path, 0 AS local, f.population, f.prerequisites
      FROM temp.replay_path p JOIN base.raw_reference_file_counts f ON f.path = p.path WHERE p.changed = 0
      UNION ALL
      SELECT p.position, p.path, 1, COUNT(*), SUM(r.reference_kind IN (${PREREQUISITE_REFERENCES}))
      FROM main.raw_unresolved_refs r JOIN temp.replay_path p ON p.path = r.file_path GROUP BY p.position, p.path
    ) SELECT *, COALESCE(SUM(population) OVER prior, 0) + 1,
      COALESCE(SUM(population - prerequisites) OVER prior, 0), COALESCE(SUM(prerequisites) OVER prior, 0)
      FROM source WINDOW prior AS (ORDER BY position ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`);
    this.total = this.db.prepare(`SELECT first + population - 1 AS n
      FROM temp.replay_reference_files ORDER BY position DESC LIMIT 1`).get()?.n ?? 0;
    return sealed ? 'sealed' : 'legacy';
  }

  private stagePostExtractReferences(refs: readonly UnresolvedReference[]): void {
    const db = this.db;
    db.transaction(() => {
      db.exec(`CREATE TEMP TABLE replay_post_extract_refs AS SELECT * FROM main.unresolved_refs WHERE 0;
        CREATE UNIQUE INDEX temp.replay_post_extract_ref_id ON replay_post_extract_refs(id);`);
      const put = db.prepare(`INSERT INTO temp.replay_post_extract_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '')`);
      let id = this.total;
      for (const ref of refs) {
        put.run(++id, ref.fromNodeId, ref.referenceName, ref.referenceKind, ref.line, ref.column,
          ref.candidates ? JSON.stringify(ref.candidates) : null, ref.filePath ?? '', ref.language ?? 'unknown');
      }
    })();
    if (this.work?.measured) this.work.tempReferencesWritten += refs.length;
  }

  prepareAffected(
    { population, selected, carried }: AffectedExecution, admit: (group: ReplayReferenceGroup) => void,
    verify?: (probe: string, expected: string) => boolean,
  ): ReplayReferenceFeed | undefined {
    const db = this.db;
    if (carried && (!verify || !carried.checks.every(([probe, digest]) => verify(probe, digest)))) {
      if (this.work) this.work.affectedExecution = { result: 'fallback', reason: 'retained-probe-changed' };
      return undefined;
    }
    prepareGoEdgeReceipts(db, carried);
    const carriedSlots = carried?.slots ?? [];
    const groups: ReplayReferenceGroup[] = [];
    const retainRange = (first: number, last: number) => {
      if (first <= last) groups.push({ first, last, rawStart: first, rawEnd: last, phase: 'dependent',
        phaseStart: first - 1, batch: 0, failed: last - first + 1, edgeStart: null, edgeEnd: null });
    };
    let first = 1;
    const excluded = [...selected, ...carriedSlots].sort((a, b) => a.rawId - b.rawId);
    for (const { rawId } of excluded) {
      retainRange(first, rawId - 1);
      first = rawId + 1;
    }
    retainRange(first, population);
    if (!this.admission!.prepare(groups)) throw new Error('Overlapping affected replay ranges');
    // These edges are interleaved by occurrence ID. Their edge IDs belong to
    // the prior overlay, so they do not enter base range admission.
    for (const { rawId, edgeId } of carriedSlots) {
      groups.push({ first: rawId, last: rawId, rawStart: rawId, rawEnd: rawId, phase: 'dependent',
        phaseStart: rawId - 1, batch: 0, failed: 0, edgeStart: edgeId, edgeEnd: edgeId });
    }
    groups.sort((a, b) => a.first - b.first);
    const admitCarried = carried && prepareCarriedGoCallAdmission(db);
    if (this.work) {
      this.work.rawReferencePopulation = population;
      const execution = { result: 'used' as const, producers: selected.length,
        retainedProducersCopied: carriedSlots.length, retainedPostingsCopied: carried?.postings ?? 0,
        retainedEdgePayloadsCopied: carriedSlots.length };
      this.work.affectedExecution = execution;
    }
    this.reserveReferenceIds(population);
    const visit = this.work?.measured ? 'replay_raw_reference_visit(id)' : 'id';
    const byOccurrence = db.prepare(`SELECT ${visit} AS id, ${REFERENCE_FIELDS}
      FROM base.raw_unresolved_refs INDEXED BY raw_unresolved_refs_file WHERE file_path = ? AND id = ?`);
    const identities = new Map(selected.map(({ path, rawId }) => [rawId, { path, rawId, local: false, captureCarryProof: true }]));
    this.observedInput = id => identities.get(id);
    const put = db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
      SELECT id, ${REFERENCE_FIELDS}, ?, ? FROM base.raw_unresolved_refs INDEXED BY raw_unresolved_refs_file
      WHERE file_path = ? AND id = ?`);
    const baseFailure = db.prepare('SELECT name_tail FROM base.unresolved_refs WHERE id = ?');
    const nameLookup = db.prepare('SELECT 1 FROM nodes WHERE name = ? LIMIT 1');
    const read = (after: number, limit: number, prerequisites: boolean) => {
      if (prerequisites || after >= population) return [];
      return selected.filter(({ rawId }) => rawId > after).slice(0, limit).map(({ path, rawId }) => {
        const row = byOccurrence.get(path, rawId);
        if (!row) throw new Error('An affected producer lost its source occurrence');
        return referenceFromRow(row);
      });
    };
    let exactRows: UnresolvedReference[] = [];
    return {
      total: population,
      read,
      readWindow: (after, limit, prerequisites) => {
        if (prerequisites || after >= population) return { rows: [], groups: [], population: 0, cursor: after };
        if (after !== 0 || limit < population) throw new Error('An affected reference window crossed its fresh batch');
        exactRows = read(after, limit, false);
        return { rows: exactRows, groups, population, cursor: population };
      },
      hasNodeName: name => nameLookup.get(name) !== undefined,
      admit: group => {
        if (group.edgeStart !== null && admitCarried) admitCarried(group.first);
        else admit(group);
      },
      phaseBarrier: {
        beforeLink: (_phase, edges) => captureGoEdgeCandidates(db, exactRows, edges),
        afterLink: () => { exactRows = []; },
      },
      persist: db.transaction((unresolved, deferred) => {
        let inserted = 0;
        for (const ref of unresolved) {
          const id = ref.rowId!;
          const pending = deferred.has(id);
          const tail = pending ? '' : ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind);
          if (!pending && baseFailure.get(id)?.name_tail === tail && this.admission!.retainReference(id, id)) {
            this.writes.retainedFailed++;
          } else {
            if (put.run(pending ? 'pending' : 'failed', tail, ref.filePath, id).changes !== 1) {
              throw new Error('An affected producer lost its source occurrence');
            }
            inserted++;
          }
        }
        this.writes.inserted += inserted;
        return inserted;
      }),
      writes: this.writes,
    };
  }

  private reserveReferenceIds(total: number): void {
    this.db.prepare(`INSERT INTO main.sqlite_sequence (name, seq) SELECT 'unresolved_refs', ?
      WHERE NOT EXISTS (SELECT 1 FROM main.sqlite_sequence WHERE name = 'unresolved_refs')`).run(total);
    this.db.prepare(`UPDATE main.sqlite_sequence SET seq = max(seq, ?) WHERE name = 'unresolved_refs'`).run(total);
  }

  prepare(canStream: boolean, groupProof?: {
    batchSize: number;
    verify: (probe: string, digest: string) => boolean;
    admit: (group: ReplayReferenceGroup) => void;
    hasPriorOverlay?: boolean;
  }, appended: readonly UnresolvedReference[] = []): ReplayReferenceFeed | undefined {
    if (this.materialized) return undefined;
    const db = this.db;
    const schedule = canStream && groupProof && this.admission && !this.populated ? this.seedFileSchedule() : undefined;
    const dense = schedule ? denseOrder(db, this.admission!, schedule === 'sealed', this.work) : undefined;
    if (!canStream && this.denseScheduled) {
      this.populated = false;
      if (this.work) {
        const rejected = this.work.groupRejections;
        rejected.contactChanged = rejected.batchChanged = rejected.probeChanged = 0;
      }
    }
    this.populate(dense !== undefined);
    const postExtractStart = appended.length ? this.total + 1 : undefined;
    if (postExtractStart !== undefined) this.stagePostExtractReferences(appended);
    const appendedPrerequisites = dense && postExtractStart !== undefined ? db.prepare(`SELECT count(*) AS n
      FROM temp.replay_post_extract_refs WHERE reference_kind IN (${PREREQUISITE_REFERENCES})`).get().n : 0;
    const groupPlan = dense && groupProof && planReplayReferenceGroups(
      db, groupProof.batchSize, groupProof.verify, this.work, appendedPrerequisites, groupProof.hasPriorOverlay);
    this.observedInput = canStream && dense ? id => {
      const input = dense.input(id);
      const affected = groupPlan && groupPlan.affected;
      return input && (input.local || affected?.(input.path, input.rawId)) ? input : undefined;
    } : undefined;
    let groups = groupPlan ? groupPlan.groups : undefined;
    if (groups?.length && !this.admission!.prepare(groups)) groups = undefined;
    const planned = groups?.reduce((sum, group) => sum + group.last - group.first + 1, 0) ?? 0;
    if (this.work) {
      const rejected = this.work.groupRejections;
      rejected.noProof = this.total - planned - rejected.contactChanged - rejected.batchChanged - rejected.probeChanged;
    }
    if (!canStream) {
      this.writes.inserted = db.prepare(`INSERT INTO main.unresolved_refs (id, ${this.fields})
        SELECT visit_id, ${this.fields} FROM temp.replay_ref_input ORDER BY id`).run().changes;
      if (postExtractStart !== undefined) {
        this.writes.inserted += db.prepare(`INSERT INTO main.unresolved_refs (id, ${this.fields})
          SELECT id, ${this.fields} FROM temp.replay_post_extract_refs ORDER BY id`).run().changes;
      }
      this.materialized = true;
      return undefined;
    }
    const batch = dense ? undefined : db.prepare(`SELECT visit_id AS id, ${REFERENCE_FIELDS}
      FROM temp.replay_ref_input r WHERE r.id > ? AND prerequisite = ? AND r.id <= ? ORDER BY r.id LIMIT ?`);
    const total = this.total + appended.length;
    // Later flow repairs may insert rows without explicit IDs; reserve every
    // streamed ordinal, including those represented only by an activated row.
    this.reserveReferenceIds(total);
    const retain = dense ? undefined : db.prepare(`INSERT OR IGNORE INTO temp.replay_retained_ref (base_id, replay_id)
      SELECT b.id, r.id FROM temp.replay_ref_input r JOIN base.unresolved_refs b ON b.id = r.base_hint
      WHERE r.id = ? AND ${sameFailedReference}`);
    const put = dense ? undefined : db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
      SELECT id, ${REFERENCE_FIELDS}, ?, ? FROM temp.replay_ref_input WHERE id = ?`);
    const suffixBatch = postExtractStart === undefined ? undefined : db.prepare(`SELECT id, ${REFERENCE_FIELDS}
      FROM temp.replay_post_extract_refs WHERE id > ? AND id <= ?
      AND (reference_kind IN (${PREREQUISITE_REFERENCES})) = ? ORDER BY id LIMIT ?`);
    const putAppended = suffixBatch && db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
      SELECT id, ${REFERENCE_FIELDS}, ?, ? FROM temp.replay_post_extract_refs WHERE id = ?`);
    const persist = db.transaction((unresolved: readonly UnresolvedRef[], deferred: ReadonlySet<number>) => {
      let inserted = 0;
      for (const ref of unresolved) {
        if (ref.rowId === undefined) throw new Error('A replay reference lost its source ordinal');
        const pending = deferred.has(ref.rowId);
        const status = pending ? 'pending' : 'failed';
        const tail = pending ? '' : ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind);
        // A retained failure is visible to later passes without a new row in
        // main. A deferred pass still needs a physical pending input.
        const written = putAppended && ref.rowId >= postExtractStart! ? putAppended.run(status, tail, ref.rowId).changes
          : dense ? dense.write(ref.rowId, status, tail)
          : !pending && retain!.run(ref.rowId, tail).changes === 1 ? 'retained' : put!.run(status, tail, ref.rowId).changes;
        if (written === 'retained') {
          this.writes.retainedFailed++;
          continue;
        }
        if (written !== 1) throw new Error('A replay reference has no raw source row');
        inserted++;
      }
      return inserted;
    });
    const read = (after: number, limit: number, prerequisites: boolean, last = Number.MAX_SAFE_INTEGER) => {
      const rows = dense ? dense.read(after, limit, prerequisites, last)
        : batch!.all(after, Number(prerequisites), last, limit);
      // The append follows the entire raw stream in each phase. Fill any
      // space in this batch after the last eligible raw ordinal.
      if (suffixBatch && last >= postExtractStart! && rows.length < limit) {
        for (const row of suffixBatch.all(after, last, Number(prerequisites), limit - rows.length)) rows.push(row);
      }
      return rows.map(referenceFromRow);
    };
    // When at most one batch's worth remains exact, seek the names it asks for.
    const indexedName = groupProof && planned !== 0 && total - planned <= groupProof.batchSize
      ? db.prepare('SELECT 1 FROM nodes WHERE name = ? LIMIT 1') : undefined;
    const names = new LRUCache<string, boolean>(4096);
    const groupsByPhase = {
      prerequisite: groups?.filter(group => group.phase === 'prerequisite') ?? [],
      dependent: groups?.filter(group => group.phase === 'dependent') ?? [],
    };
    const nextGroup = { prerequisite: 0, dependent: 0 };
    const nextRank = { prerequisite: 0, dependent: 0 };
    return {
      total,
      postExtractStart,
      read,
      hasNodeName: indexedName && ((name) => {
        const cached = names.get(name);
        if (cached !== undefined) return cached;
        const found = indexedName.get(name) !== undefined;
        names.set(name, found);
        return found;
      }),
      readWindow: groups?.length ? (after, limit, prerequisites) => {
        const phase = prerequisites ? 'prerequisite' : 'dependent';
        const rows: UnresolvedReference[] = [];
        const admitted: ReplayReferenceGroup[] = [];
        let population = 0;
        let cursor = after;
        while (population < limit) {
          const group = groupsByPhase[phase][nextGroup[phase]];
          const space = limit - population;
          const gap = group ? group.phaseStart - nextRank[phase] - population : space;
          // Raw IDs can have gaps occupied only by the other phase.
          const exact = gap > 0
            ? read(cursor, Math.min(space, gap), prerequisites, group ? group.first - 1 : undefined)
            : [];
          for (const ref of exact) rows.push(ref);
          population += exact.length;
          cursor = exact.at(-1)?.rowId ?? cursor;
          if (!group || population === limit) break;
          const size = group.last - group.first + 1;
          if (nextRank[phase] + population !== group.phaseStart || cursor >= group.first || size > limit - population) {
            throw new Error('A proven reference run crossed its fresh batch');
          }
          admitted.push(group);
          population += size;
          cursor = group.last;
          nextGroup[phase]++;
        }
        nextRank[phase] += population;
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
