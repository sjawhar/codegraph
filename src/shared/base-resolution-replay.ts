import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { ResolvedRef, UnresolvedRef } from '../resolution/types';
import type { Edge } from '../types';
import type { BaseResolutionScope } from './base-resolution-scope';
import { BaseInvariantError } from './base-invariants';
import { DEPENDENCY_POSTINGS, dependencyReceipt } from './resolution-dependencies';
import type { DeferredReferencePhase } from './resolution-producers';
import { FRAMEWORK_REFERENCE_ORDER_POSTING } from './replay-reference-order';
import { REFERENCE_FIELDS } from './replay-references';

export interface RetainedReferenceSpan { oldFirst: number; newFirst: number; population: number }

type AppendedReference = { file: string; oldId: number };
type HookReference = { id: number; file_path: string; facts: string };

export function matchPostExtractReferences(db: SqliteDatabase, spans: ReadonlyMap<string, RetainedReferenceSpan>) {
  const prior = new Map<string, HookReference[]>();
  const current = new Map<string, HookReference[]>();
  function group(schema: 'base' | 'main', files: Map<string, HookReference[]>) {
    if (!db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE name = 'resolution_post_extract_refs'`).get()) return;
    const rows = db.prepare(`SELECT id, file_path, json_array(${REFERENCE_FIELDS}, status, name_tail) AS facts
      FROM ${schema}.resolution_post_extract_refs ORDER BY id`);
    for (const row of rows.iterate() as Iterable<HookReference>) {
      let group = files.get(row.file_path);
      if (!group) files.set(row.file_path, (group = []));
      group.push(row);
    }
  }
  group('base', prior);
  group('main', current);
  const changed = new Set<string>();
  const appended = new Map<number, AppendedReference>();
  const slot = (span: RetainedReferenceSpan | undefined, id: number, old: boolean) => {
    if (!span) return undefined;
    const offset = id - (old ? span.oldFirst : span.newFirst);
    return offset >= 0 && offset < span.population ? offset : undefined;
  };
  for (const file of new Set([...prior.keys(), ...current.keys()])) {
    const before = prior.get(file) ?? [];
    const after = current.get(file) ?? [];
    const span = spans.get(file);
    if (before.length !== after.length || before.some((old, i) =>
      old.facts !== after[i]!.facts || slot(span, old.id, true) !== slot(span, after[i]!.id, false))) {
      changed.add(file);
      continue;
    }
    for (const [i, ref] of after.entries()) if (slot(span, ref.id, false) === undefined) {
      appended.set(ref.id, { file, oldId: before[i]!.id });
    }
  }

  if (db.prepare("SELECT 1 FROM base.sqlite_schema WHERE name = 'resolution_post_extract_removed'").get() &&
      db.prepare(`SELECT 1 FROM base.resolution_post_extract_removed
        UNION ALL SELECT 1 FROM main.resolution_post_extract_removed LIMIT 1`).get()) {
    const before = db.prepare('SELECT id - ? AS slot FROM base.resolution_post_extract_removed WHERE id BETWEEN ? AND ? ORDER BY id');
    const after = db.prepare('SELECT id - ? AS slot FROM main.resolution_post_extract_removed WHERE id BETWEEN ? AND ? ORDER BY id');
    for (const [file, span] of spans) {
      const old = before.all(span.oldFirst, span.oldFirst, span.oldFirst + span.population - 1);
      const next = after.all(span.newFirst, span.newFirst, span.newFirst + span.population - 1);
      if (old.length !== next.length || old.some((row, i) => row.slot !== next[i]!.slot)) changed.add(file);
    }
  }
  return { changed, appended };
}

type RetainedResult = {
  result?: ResolvedRef;
  deferred?: DeferredReferencePhase;
  nameTail?: string;
};

type EdgeRow = Omit<Edge, 'metadata' | 'column' | 'line' | 'provenance'> & {
  metadata: string | null; col: number | null; line: number | null; provenance: Edge['provenance'] | null;
};

/** Admit the parent's attempts at the same point as newly resolved occurrences. */
export class BaseResolutionReplay {
  private readonly exact: ReadonlySet<string>;
  private readonly carriedEdges = new WeakMap<ResolvedRef, Edge[]>();
  private readonly lookup?: SqliteStatement;
  private readonly edgeAttempts?: SqliteStatement;
  private readonly observed = new Set<string>();

  constructor(private readonly db: SqliteDatabase, readonly scope: BaseResolutionScope,
    private readonly spans: ReadonlyMap<string, RetainedReferenceSpan>,
    private readonly appended: ReadonlyMap<number, AppendedReference>) {
    this.exact = new Set(scope.expectedFiles);
    // Parent outcomes are read only for a retained reference outside the expected scope.
    const replays = [...spans.keys()].some(file => !this.exact.has(file)) ||
      [...appended.values()].some(({ file }) => !this.exact.has(file));
    if (!replays) return;
    if (dependencyReceipt(db, 'base') !== 'sealed' ||
        db.prepare('SELECT version FROM base.resolution_producer_version').get()?.version !== 2) {
      throw new BaseInvariantError('raw_facts', 'Parent base has no compatible sealed resolution producers');
    }
    this.lookup = db.prepare(`SELECT p.phase, p.outcome, d.phase AS deferred_phase, d.outcome AS deferred_outcome, f.name_tail
      FROM base.resolution_reference_producers p
      LEFT JOIN base.resolution_deferred_producers d ON d.raw_id = p.raw_id
      LEFT JOIN base.unresolved_refs f ON f.id = p.raw_id
      WHERE p.raw_id = ?`);
    const columns = ['source', 'target', 'kind', 'metadata', 'line', 'col', 'provenance'];
    this.edgeAttempts = db.prepare(`SELECT ${columns.map(column =>
      `CASE a.uses_final_edge WHEN 1 THEN e.${column} ELSE x.${column} END AS ${column}`).join(', ')}
      FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
      LEFT JOIN base.edges e ON a.uses_final_edge = 1 AND e.id = a.edge_id
      LEFT JOIN base.resolution_edge_exceptions x ON a.uses_final_edge = 0
        AND x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
      WHERE a.raw_id = ? AND a.phase = ? ORDER BY a.attempt`);
  }

  reuse(ref: UnresolvedRef, deferred?: DeferredReferencePhase): RetainedResult | undefined {
    if (this.exact.has(ref.filePath)) return undefined;
    const span = this.spans.get(ref.filePath);
    const offset = span && ref.rowId !== undefined ? ref.rowId - span.newFirst : -1;
    const appended = ref.rowId === undefined ? undefined : this.appended.get(ref.rowId);
    const id = span && offset >= 0 && offset < span.population ? span.oldFirst + offset : appended?.oldId;
    if (id === undefined) throw new BaseInvariantError('raw_facts', `Missing parent reference occurrence for ${ref.filePath}:${ref.line}:${ref.column}`);
    const saved = this.lookup?.get(id);
    if (!saved || deferred !== undefined && saved.deferred_phase !== deferred) {
      throw new BaseInvariantError('raw_facts', `Missing parent resolution outcome for ${ref.filePath}:${ref.line}:${ref.column}`);
    }
    const outcome = deferred === undefined ? saved.outcome : saved.deferred_outcome;
    if (outcome === 'deferred' && (saved.deferred_phase === 'conformance' || saved.deferred_phase === 'this-member')) {
      return { deferred: saved.deferred_phase };
    }
    if (outcome === 'failed') return typeof saved.name_tail === 'string' ? { nameTail: saved.name_tail } : {};
    if (outcome !== 'resolved') throw new BaseInvariantError('raw_facts', `Invalid parent resolution outcome at reference ${id}`);
    const rows = this.edgeAttempts!.all(id, deferred ?? saved.phase) as EdgeRow[];
    if (!rows.length || rows.some(edge => !edge.source || !edge.target || !edge.kind)) {
      throw new BaseInvariantError('raw_facts', `Incomplete parent edge attempts at reference ${id}`);
    }
    const edges = rows.map((row): Edge => ({
      source: row.source, target: row.target, kind: row.kind,
      ...(row.line !== null ? { line: row.line } : {}), ...(row.col !== null ? { column: row.col } : {}),
      ...(row.metadata !== null ? { metadata: JSON.parse(row.metadata) } : {}),
      ...(row.provenance !== null ? { provenance: row.provenance } : {}),
    }));
    const first = edges[0]!;
    const result: ResolvedRef = { original: ref, targetNodeId: first.target,
      confidence: Number(first.metadata?.confidence), resolvedBy: first.metadata?.resolvedBy as ResolvedRef['resolvedBy'] };
    this.carriedEdges.set(result, edges);
    return { result };
  }

  edges(result: ResolvedRef): Edge[] | undefined { return this.carriedEdges.get(result); }

  visit(file: string): void { this.observed.add(file); }

  seal(): void {
    this.scope.resolvedFiles = [...this.observed].sort();
    if (this.scope.expectedFiles.length !== this.scope.resolvedFiles.length ||
        this.scope.expectedFiles.some((file, i) => file !== this.scope.resolvedFiles[i])) {
      throw new BaseInvariantError('resolution_scope', 'Base update resolution visits differ from the selected files');
    }
    // Spec, Builder Jobs, update step 4: an update that resolves every in-scope file names its lawful
    // reason. Resolution visits only the files that hold a reference, so those are the whole project
    // here (review of 9a6282cd, Medium 10).
    if (this.scope.referenceFileCount > 0 && this.scope.resolvedFiles.length === this.scope.referenceFileCount &&
        !this.scope.wholeProjectReason) {
      throw new BaseInvariantError('resolution_scope', 'Base update resolved every in-scope file without a lawful reason');
    }
    if (!this.lookup) return;
    // The dependency schedule seal writes every appended reference's framework
    // order posting from the target's own coordinates (sealBaseDependencySchedule).
    const put = this.db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS}
      SELECT kind, key, producer + ?, empty FROM base.${DEPENDENCY_POSTINGS}
      INDEXED BY resolution_dependency_by_producer WHERE producer BETWEEN ? AND ? AND kind <> '${FRAMEWORK_REFERENCE_ORDER_POSTING}'`);
    const copyWitnesses = this.db.prepare(`INSERT INTO main.reference_witness
      SELECT key, outcome, probes FROM base.reference_witness WHERE key >= ? AND key < ?`);
    const groupWitnesses = this.db.prepare(`INSERT INTO temp.reference_group_occurrence
      SELECT min(r.id), w.key FROM main.raw_unresolved_refs r INDEXED BY raw_unresolved_refs_file
      CROSS JOIN main.reference_witness w ON w.key = json_array(r.file_path, r.language, r.from_node_id,
        r.reference_name, r.reference_kind, r.line, r.col, json(r.candidates))
      WHERE r.file_path = ? AND r.language IN ('go', 'typescript', 'javascript', 'python') GROUP BY w.key`);
    this.db.transaction(() => {
      const files = new Set<string>();
      for (const [file, span] of this.spans) if (!this.exact.has(file)) {
        put.run(span.newFirst - span.oldFirst, span.oldFirst, span.oldFirst + span.population - 1);
        files.add(file);
      }
      for (const [newId, { file, oldId }] of this.appended) if (!this.exact.has(file)) {
        put.run(newId - oldId, oldId, oldId);
        files.add(file);
      }
      for (const file of files) {
        // The JSON witness key starts with the quoted path and a comma.
        const fileKey = `[${JSON.stringify(file)}`;
        copyWitnesses.run(`${fileKey},`, `${fileKey}-`);
        groupWitnesses.run(file);
      }
    })();
  }
}
