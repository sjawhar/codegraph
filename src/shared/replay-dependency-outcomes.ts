import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { ResolutionResult, UnresolvedRef } from '../resolution/types';
import type { Edge } from '../types';
import { DEFERRED_PRODUCERS, type DeferredReferencePhase, type ReferencePhase } from './resolution-producers';
import { DEPENDENCY_POSTINGS } from './resolution-dependencies';

const edgeFields = ['source', 'target', 'kind', 'metadata', 'line', 'col', 'provenance'] as const;

function edgePayload(edge: Edge) {
  return [edge.source, edge.target, edge.kind, edge.metadata ? JSON.stringify(edge.metadata) : null,
    edge.line ?? null, edge.column ?? null, edge.provenance ?? null] as const;
}

/** Overlay replacements use the same producer identity as their read postings. */
export class ReplayDependencyOutcomes {
  private readonly writeReference?: SqliteStatement;
  private readonly writeEdge?: SqliteStatement;
  private readonly postTarget: SqliteStatement;

  stable = true;
  private deferredObserved = 0;
  /** Exact replay seeding a keyed predecessor: a deferred result had no producer to record. */
  deferredIncomplete = false;
  private readonly writeDeferred?: SqliteStatement;

  /**
   * `recordsDeferred`: exact replay that seeds a keyed predecessor records each deferred producer
   * (its outcome and edge attempts) as keyed replay's settlement writes them. Its target postings
   * come from the capture, as in the base build: the deferred passes post each node they resolve to.
   */
  constructor(private readonly db: SqliteDatabase, private readonly producer: (ref: UnresolvedRef) => number | undefined,
    private readonly compareBase: () => boolean, retainOutcomes = true, private readonly recordsDeferred?: () => boolean) {
    if (retainOutcomes) {
      db.exec(`CREATE TABLE main.resolution_reference_producers (
      raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, batch INTEGER NOT NULL, outcome TEXT NOT NULL
    );
    CREATE TABLE main.resolution_edge_attempts (
      phase TEXT NOT NULL, batch INTEGER NOT NULL, attempt INTEGER NOT NULL, raw_id INTEGER NOT NULL,
      source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, metadata TEXT,
      line INTEGER, col INTEGER, provenance TEXT,
      PRIMARY KEY (phase, batch, attempt)
    ) WITHOUT ROWID;
    CREATE INDEX main.resolution_attempts_producer ON resolution_edge_attempts(raw_id, phase, batch, attempt);
    CREATE INDEX main.resolution_attempts_identity
      ON resolution_edge_attempts(source, target, kind, ifnull(line, -1), ifnull(col, -1));`);
      this.writeReference = db.prepare('INSERT INTO main.resolution_reference_producers VALUES (?, ?, ?, ?)');
      const attemptFields = ['phase', 'batch', 'attempt', 'raw_id', ...edgeFields];
      this.writeEdge = db.prepare(`INSERT INTO main.resolution_edge_attempts (${attemptFields.join(', ')})
        VALUES (${attemptFields.map(() => '?').join(', ')})`);
    }
    this.postTarget = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS} VALUES ('node', ?, ?, 0)`);
    if (recordsDeferred) {
      // The schema keyed replay publishes (replay-bundle-settlement.ts, replay-dependency-publication.ts).
      db.exec(`CREATE TABLE main.${DEFERRED_PRODUCERS} (
        raw_id INTEGER PRIMARY KEY, phase TEXT NOT NULL, outcome TEXT NOT NULL
      )`);
      this.writeDeferred = db.prepare(`INSERT INTO main.${DEFERRED_PRODUCERS} VALUES (?, ?, ?)`);
    }
  }

  record(phase: ReferencePhase, batch: number, result: ResolutionResult, deferred: ReadonlySet<number>,
    edges: readonly Edge[], ordinals: readonly (number | undefined)[]): void {
    const compare = this.compareBase();
    const baseReference = compare && this.db.prepare('SELECT phase, batch, outcome FROM base.resolution_reference_producers WHERE raw_id = ?');
    const baseEdges = compare && this.db.prepare(`SELECT ${edgeFields.map(field =>
      `CASE a.uses_final_edge WHEN 1 THEN e.${field} ELSE x.${field} END AS ${field}`).join(', ')}
      FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
      LEFT JOIN base.edges e ON e.id = a.edge_id
      LEFT JOIN base.resolution_edge_exceptions x ON x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
      WHERE a.raw_id = ? AND a.phase = ? ORDER BY a.attempt`);
    const attempts = new Map<number, { rank: number; payload: ReturnType<typeof edgePayload> }[]>();
    for (const [rank, edge] of edges.entries()) {
      const ordinal = ordinals[rank];
      if (ordinal === undefined) {
        if (compare) this.stable = false;
        continue;
      }
      const candidates = attempts.get(ordinal);
      const entry = { rank, payload: edgePayload(edge) };
      if (candidates) candidates.push(entry);
      else attempts.set(ordinal, [entry]);
    }
    const record = (ref: UnresolvedRef, outcome: 'resolved' | 'failed' | 'deferred') => {
      const producer = this.producer(ref);
      if (producer === undefined || ref.rowId === undefined) {
        if (compare) this.stable = false;
        return;
      }
      const candidates = attempts.get(ref.rowId) ?? [];
      if (baseReference && baseEdges) {
        const previous = baseReference.get(producer);
        if (!previous || previous.phase !== phase || previous.batch !== batch ||
            (outcome === 'deferred') !== (previous.outcome === 'deferred')) this.stable = false;
        if (previous?.outcome === outcome) {
          const before = baseEdges.all(producer, phase);
          if (before.length === candidates.length && before.every((edge, i) =>
            edgeFields.every((field, n) => edge[field] === candidates[i]!.payload[n]))) return;
        }
      }
      this.writeReference?.run(producer, phase, batch, outcome);
      for (const { rank, payload } of candidates) {
        this.writeEdge?.run(phase, batch, rank, producer, ...payload);
        this.postTarget.run(payload[1], producer);
      }
    };
    this.db.transaction(() => {
      for (const { original } of result.resolved) record(original, 'resolved');
      for (const ref of result.unresolved) record(ref, ref.rowId !== undefined && deferred.has(ref.rowId) ? 'deferred' : 'failed');
    })();
  }

  observesDeferred(): boolean {
    return this.recordsDeferred?.() === true || (this.compareBase() && this.stable);
  }

  verifyDeferred(phase: DeferredReferencePhase, result: ResolutionResult, edges: readonly Edge[],
    ordinals: readonly (number | undefined)[]): void {
    if (this.recordsDeferred?.()) {
      this.recordDeferred(phase, result, edges, ordinals);
      return;
    }
    if (!this.compareBase() || !this.stable) return;
    const read = this.db.prepare(`SELECT raw_id, outcome FROM base.${DEFERRED_PRODUCERS} WHERE phase = ? AND raw_id = ?`);
    const before = this.db.prepare(`SELECT ${edgeFields.map(field => `e.${field}`).join(', ')}
      FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
      CROSS JOIN base.edges e ON e.id = a.edge_id
      WHERE a.raw_id = ? AND a.phase = ? ORDER BY a.attempt`);
    const candidates = new Map<number | undefined, ReturnType<typeof edgePayload>[]>();
    for (const [index, edge] of edges.entries()) {
      const ordinal = ordinals[index];
      let attempts = candidates.get(ordinal);
      if (!attempts) candidates.set(ordinal, attempts = []);
      attempts.push(edgePayload(edge));
    }
    this.stable = !candidates.has(undefined);
    const check = (ref: UnresolvedRef, outcome: 'resolved' | 'failed'): void => {
      const id = this.producer(ref);
      const row = id === undefined ? undefined : read.get(phase, id);
      const expected = id === undefined ? [] : before.all(id, phase);
      const observed = candidates.get(ref.rowId) ?? [];
      this.stable &&= row?.outcome === outcome && expected.length === observed.length &&
        expected.every((edge, i) => edgeFields.every((field, j) => edge[field] === observed[i]![j]));
      this.deferredObserved++;
    };
    for (const { original } of result.resolved) check(original, 'resolved');
    for (const ref of result.unresolved) check(ref, 'failed');
  }

  /** One deferred pass: attempt i of batch 0 is its i-th edge, as keyed replay's settlement numbers them. */
  private recordDeferred(phase: DeferredReferencePhase, result: ResolutionResult, edges: readonly Edge[],
    ordinals: readonly (number | undefined)[]): void {
    this.db.transaction(() => {
      for (const [attempt, edge] of edges.entries()) {
        const producer = ordinals[attempt];
        if (producer === undefined) {
          this.deferredIncomplete = true;
          continue;
        }
        this.writeEdge?.run(phase, 0, attempt, producer, ...edgePayload(edge));
      }
      const settle = (ref: UnresolvedRef, outcome: 'resolved' | 'failed') => {
        const producer = this.producer(ref);
        if (producer === undefined) this.deferredIncomplete = true;
        else this.writeDeferred?.run(producer, phase, outcome);
      };
      for (const { original } of result.resolved) settle(original, 'resolved');
      for (const ref of result.unresolved) settle(ref, 'failed');
    })();
  }

  coversDeferredPopulation(): boolean {
    if (!this.stable) return false;
    const hasDeferred = this.db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE name = ?`).get(DEFERRED_PRODUCERS);
    const base = hasDeferred ? this.db.prepare(`SELECT count(*) AS n FROM base.${DEFERRED_PRODUCERS}`).get().n : 0;
    return this.deferredObserved === base;
  }
}
