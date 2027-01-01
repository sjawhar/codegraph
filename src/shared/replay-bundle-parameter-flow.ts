import { FLOW_MARK } from '../db/parameter-flow-queries';
import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { ResolutionContext } from '../resolution/types';
import type { Edge } from '../types';
import { priorDerivedReads, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { ReplayEdgeOwner } from './replay-edge-arbitration';
import { REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import { PATCH_EDGE_FIELDS } from './replay-patch-storage';
import { requireIntact } from './replay-refusals';
import { REFERENCE_FIELDS } from './replay-references';
import { DEFERRED_PRODUCERS, prepareResolutionEdgeCandidateLookup } from './resolution-producers';
import {
  planSharedParameterFlows, type SharedFlowCallInput, type SharedFlowOrdinaryEdgeOwner, type SharedParameterFlowApplication,
} from './scoped-parameter-flow';

export interface ReplayParameterFlowScope {
  /** Positive raw producer keys run in this stage, including new bundle occurrences. */
  selectedIds: Iterable<number>;
  /** Positive predecessor raw producer keys withdrawn with their source bundles. */
  retiredIds: Iterable<number>;
  /** Signed physical IDs, before applying any logical edge-order projection. */
  withdrawPredecessor?(rows: { edgeIds: readonly number[]; refIds: readonly number[] }): void;
  replacedFiles: readonly string[];
  /** Look up the current raw ordinal. Caller-local evaluation uses the full producer order. */
  rawOrdinal(id: number): number;
  /** Winner for edges inserted by this stage's ordinary arbitration, keyed by physical edge ID. */
  stagedOrdinaryEdgeOwner(id: number): ReplayEdgeOwner | undefined;
  apply(application: SharedParameterFlowApplication): void;
  collect(partitions: readonly DerivedPartitionUpdate[]): void;
}

interface RawCall {
  id: number;
  from_node_id: string;
  reference_name: string;
  reference_kind: string;
  line: number;
  col: number;
  candidates: string | null;
  file_path: string;
  language: string;
}

interface CallAttempt {
  source: string;
  target: string;
  kind: Edge['kind'];
  line: number | null;
  col: number | null;
  metadata: string | null;
}

type CallIdentity = Pick<Edge, 'source' | 'target' | 'kind' | 'line' | 'column'>;
const identityWhere = `source = @source AND target = @target AND kind = @kind
  AND ifnull(line, -1) = @line AND ifnull(col, -1) = @column`;

/** Replaced endpoints can hide an inherited output even when a replacement kept the same node ID. */
function withdrawReplacedFlowOutputs(db: SqliteDatabase, scope: ReplayParameterFlowScope, files: readonly string[]): void {
  if (!scope.withdrawPredecessor || !files.length) return;
  const fileNodes = db.prepare(`SELECT id FROM base.nodes WHERE file_path = ?
    UNION SELECT id FROM prior_overlay.nodes WHERE file_path = ?`);
  const incident = (field: 'source' | 'target') => db.prepare(`SELECT e.id FROM temp.dependency_old_edges e
    WHERE e.${field} = ? AND e.kind = 'calls' AND json_type(e.metadata, '$.parameterFlow') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM temp.dependency_withdrawn_edge w WHERE w.id = e.id)`);
  const outgoing = incident('source');
  const incoming = incident('target');
  const failed = db.prepare(`SELECT r.id AS id FROM prior_overlay.unresolved_refs r
    WHERE r.file_path = ? AND r.status = 'failed' AND r.candidates = ?
    UNION ALL SELECT -r.id FROM base.unresolved_refs r
    WHERE r.file_path = ? AND r.status = 'failed' AND r.candidates = ?
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_ref m WHERE m.base_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = r.from_node_id)`);
  const nodes = new Set<string>();
  const edgeIds = new Set<number>();
  const refIds = new Set<number>();
  for (const file of files) {
    for (const { id } of fileNodes.iterate(file, file)) nodes.add(id);
    for (const { id } of failed.iterate(file, FLOW_MARK, file, FLOW_MARK)) refIds.add(id);
  }
  for (const node of nodes) {
    for (const { id } of outgoing.iterate(node)) edgeIds.add(id);
    for (const { id } of incoming.iterate(node)) edgeIds.add(id);
  }
  if (edgeIds.size || refIds.size) scope.withdrawPredecessor({ edgeIds: [...edgeIds], refIds: [...refIds] });
}

function failedInput(call: RawCall, phase: 'before' | 'after'): SharedFlowCallInput {
  return {
    callerId: call.from_node_id, filePath: call.file_path, line: call.line, column: call.col,
    refName: call.reference_name, targetId: null, failedCandidates: call.candidates, producerId: call.id, phase,
  };
}

/** Read the old and settled ordinary inputs that can change a Ruby flow partition. */
function changedRubyCalls(db: SqliteDatabase, scope: ReplayParameterFlowScope): SharedFlowCallInput[] {
  const selected = new Set(scope.selectedIds);
  const retired = new Set(scope.retiredIds);
  const oldIds = new Set([...retired, ...selected]);
  if (!oldIds.size) return [];
  const result: SharedFlowCallInput[] = [];
  const identities = new Map<string, CallIdentity>();
  const oldOverlayRaw = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM prior_overlay.raw_unresolved_refs WHERE id = ?`);
  const oldBaseRaw = db.prepare(`SELECT r.rowid AS id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs r WHERE r.rowid = ?
    AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path)`);
  const nextRaw = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM temp.dependency_raw_refs WHERE id = ?`);
  const outcome = (schema: 'main' | 'prior_overlay' | 'base') =>
    db.prepare(`SELECT outcome FROM ${schema}.resolution_reference_producers WHERE raw_id = ?`);
  const oldOverlayOutcome = outcome('prior_overlay');
  const oldBaseOutcome = outcome('base');
  const oldBaseDeferred = db.prepare(`SELECT outcome FROM base.${DEFERRED_PRODUCERS} WHERE raw_id = ?`);
  const hasPriorDeferred = db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(DEFERRED_PRODUCERS);
  const oldOverlayDeferred = hasPriorDeferred && db.prepare(
    `SELECT outcome FROM prior_overlay.${DEFERRED_PRODUCERS} WHERE raw_id = ?`);
  const nextOutcome = outcome('main');
  const nextFailure = db.prepare(`SELECT status, candidates FROM main.unresolved_refs WHERE id = ?`);
  const attempts = (schema: 'main' | 'prior_overlay') => db.prepare(`SELECT ${PATCH_EDGE_FIELDS}
    FROM ${schema}.resolution_edge_attempts INDEXED BY resolution_attempts_producer WHERE raw_id = ? AND kind = 'calls'`);
  const oldOverlayAttempts = attempts('prior_overlay');
  const nextAttempts = attempts('main');
  const oldBaseAttempts = db.prepare(`SELECT ${PATCH_EDGE_FIELDS.split(', ').map(field =>
    `CASE WHEN a.uses_final_edge THEN e.${field} ELSE x.${field} END AS ${field}`).join(', ')}
    FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
    LEFT JOIN base.edges e ON e.id = a.edge_id
    LEFT JOIN base.resolution_edge_exceptions x ON x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
    WHERE a.raw_id = ? AND CASE WHEN a.uses_final_edge THEN e.kind ELSE x.kind END = 'calls'`);
  const markIdentity = (row: CallAttempt): void => {
    if (row.line === null || row.metadata === null) return;
    const key = JSON.stringify([row.source, row.target, row.line, row.col]);
    identities.set(key, { source: row.source, target: row.target, kind: 'calls', line: row.line, column: row.col ?? undefined });
  };

  for (const id of oldIds) {
    // The bundle's withdrawn producers are raw reference row IDs.
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Ruby flow settlement got producer key ${id}`);
    const call = (oldOverlayRaw.get(id) ?? oldBaseRaw.get(id)) as RawCall | undefined;
    if (!call || call.language !== 'ruby' || call.reference_kind !== 'calls') continue;
    // Producer rows may have moved into an overlay while their raw input still lives in the base.
    const overlay = oldOverlayOutcome.get(id);
    const before = overlay ?? oldBaseOutcome.get(id);
    requireIntact(before, 'damaged-predecessor-reference-outcome');
    const deferred = overlay ? oldOverlayDeferred : oldBaseDeferred;
    const settled = before.outcome === 'deferred' ? deferred?.get(id)?.outcome : before.outcome;
    requireIntact(settled === 'failed' || settled === 'resolved', 'damaged-predecessor-reference-outcome');
    if (settled === 'failed') result.push(failedInput(call, 'before'));
    else for (const row of (overlay ? oldOverlayAttempts : oldBaseAttempts).iterate(id) as Iterable<CallAttempt>) markIdentity(row);
  }
  for (const id of selected) {
    const call = nextRaw.get(id) as RawCall | undefined;
    // The bundle selected these producers from the staged raw references; its settlement resolved each one.
    if (!call) throw new Error(`Ruby flow settlement lost selected producer ${id}`);
    if (call.language !== 'ruby' || call.reference_kind !== 'calls') continue;
    const ordinary = nextOutcome.get(id);
    if (!ordinary) throw new Error(`Selected producer ${id} has no staged outcome`);
    const failure = nextFailure.get(id);
    if (failure?.status === 'failed') result.push(failedInput({ ...call, candidates: failure.candidates }, 'after'));
    else if (ordinary.outcome !== 'resolved' && (ordinary.outcome !== 'deferred' || failure)) {
      throw new Error(`Selected producer ${id} is unsettled after both deferred passes`);
    }
    for (const row of nextAttempts.iterate(id) as Iterable<CallAttempt>) markIdentity(row);
  }
  if (!identities.size) return result;

  const seekBase = prepareResolutionEdgeCandidateLookup(db);
  requireIntact(seekBase, 'missing-base-dependency-schedule');
  const priorAttempts = db.prepare(`SELECT ${PATCH_EDGE_FIELDS}, raw_id AS rawId
    FROM prior_overlay.resolution_edge_attempts INDEXED BY resolution_attempts_identity WHERE ${identityWhere}`);
  const nextVisible = db.prepare(`SELECT ${PATCH_EDGE_FIELDS} FROM temp.edges WHERE ${identityWhere}
    AND json_extract(metadata, '$.parameterFlow') IS NULL`);
  const oldOverlayNode = db.prepare('SELECT name, file_path, language FROM prior_overlay.nodes WHERE id = ?');
  const oldBaseNode = db.prepare('SELECT name, file_path, language FROM base.nodes WHERE id = ?');
  const nextNode = db.prepare('SELECT name, file_path, language FROM temp.nodes WHERE id = ?');
  const seen = new Set<string>();
  type NodeFact = { name: string; file_path: string; language: string };
  const oldNode = (id: string): NodeFact | undefined => oldOverlayNode.get(id) ?? oldBaseNode.get(id);
  function record(row: CallAttempt, phase: 'before' | 'after', source: NodeFact | undefined, target: NodeFact | undefined): void {
    if (source?.language !== 'ruby' || row.line === null || row.metadata === null) return;
    const metadata = JSON.parse(row.metadata) as { refName?: string; parameterFlow?: string };
    if (!metadata.refName || metadata.parameterFlow !== undefined) return;
    const input: SharedFlowCallInput = { callerId: row.source, filePath: source.file_path, line: row.line,
      column: row.col ?? 0, refName: metadata.refName, targetId: row.target, targetName: target?.name, phase };
    const key = JSON.stringify(Object.values(input));
    if (seen.has(key)) return;
    seen.add(key);
    result.push(input);
  }
  for (const identity of identities.values()) {
    const { source, target, kind, line, column } = identity;
    const args = { source, target, kind, line: line ?? -1, column: column ?? -1 };
    const oldSource = oldNode(source);
    const oldTarget = oldNode(target);
    // Settling this edge identity materializes the whole current winner. Each predecessor contender is indexed by
    // its own spelling. At most one of them contributed the ordinary input withdrawn by the earlier flow.
    if (oldSource?.language === 'ruby') {
      for (const row of priorAttempts.iterate(args) as Iterable<CallAttempt>) record(row, 'before', oldSource, oldTarget);
      for (const row of seekBase(identity)) record({ ...row, col: row.column }, 'before', oldSource, oldTarget);
    }
    for (const row of nextVisible.iterate(args) as Iterable<CallAttempt>) record(row, 'after', nextNode.get(source), nextNode.get(target));
  }
  return result;
}

function openOrdinaryEdgeOwners(db: SqliteDatabase, scope: ReplayParameterFlowScope) {
  const hasPrior = db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`)
    .get(REPLAY_EDGE_ORDER_WINNERS);
  const prior = hasPrior && db.prepare(`SELECT phase, raw_id AS rawId, attempt FROM prior_overlay.${REPLAY_EDGE_ORDER_WINNERS}
    WHERE edge_id = ?`);
  const base = db.prepare(`SELECT phase, raw_id AS rawId, batch, attempt
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_edge
    WHERE edge_id = ? AND uses_final_edge = 1 AND outcome = 'inserted' LIMIT 2`);
  const localAttempt = db.prepare(`SELECT count(*) AS ordinal
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_reference
    WHERE raw_id = ? AND phase = ? AND batch = ? AND attempt < ?`);
  return (id: number): SharedFlowOrdinaryEdgeOwner => {
    const staged = scope.stagedOrdinaryEdgeOwner(id);
    if (staged) {
      // This sync staged the edge from a producer's attempt, which names its reference.
      if (!('rawId' in staged)) throw new Error(`Staged call edge ${id} has no reference owner`);
      return staged;
    }
    const old = prior && prior.get(id);
    if (old) {
      requireIntact(old.rawId !== null, 'damaged-ruby-flow-ordinary-winner');
      return old as SharedFlowOrdinaryEdgeOwner;
    }
    // A prior overlay published from a predecessor without the edge order receipt stores no winners (it keeps the
    // physical edge order), so its own call edge has no recorded owner: an older receipt format, not damage.
    requireIntact(prior || id < 0, 'unrecorded-prior-edge-order-winners');
    const admitted = id < 0 ? base.all(-id) : [];
    const winner = admitted[0];
    requireIntact(admitted.length === 1 && winner.rawId !== null, 'damaged-ruby-flow-ordinary-winner');
    return { phase: winner.phase, rawId: winner.rawId,
      attempt: localAttempt.get(winner.rawId, winner.phase, winner.batch, winner.attempt).ordinal };
  };
}

/**
 * The files of `files` that the index holds as Ruby in this stage or in the predecessor. A file's language is
 * the index's (`files.language`, which honours codegraph.json's extension overrides), never its path's; a
 * removed file keeps the predecessor's.
 */
export function rubyFlowFiles(db: SqliteDatabase, files: readonly string[]): string[] {
  if (!files.length) return [];
  const current = db.prepare('SELECT language FROM temp.files WHERE path = ?');
  const previous = db.prepare(`SELECT language FROM prior_overlay.files WHERE path = @path
    UNION ALL SELECT language FROM base.files WHERE path = @path
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
  return files.filter(path => current.get(path)?.language === 'ruby' || previous.get({ path })?.language === 'ruby');
}

/** Called after ordinary resolution and both deferred passes, before final publication. */
export async function settleReplayParameterFlow(
  db: SqliteDatabase, queries: QueryBuilder, context: ResolutionContext, scope: ReplayParameterFlowScope,
): Promise<void> {
  const rubyFiles = rubyFlowFiles(db, scope.replacedFiles);
  if (!rubyFiles.length && !queries.parameterFlows.hasFlowFiles('ruby')) return;
  withdrawReplacedFlowOutputs(db, scope, rubyFiles);
  const changedCalls = changedRubyCalls(db, scope);
  if (!rubyFiles.length && !changedCalls.length) return;
  const result = await planSharedParameterFlows(queries, context, db, {
    prior: priorDerivedReads(db), changedFiles: rubyFiles, changedCalls,
    rawOrdinal: id => scope.rawOrdinal(id), ordinaryEdgeOwner: openOrdinaryEdgeOwners(db, scope),
  });
  scope.apply(result.application);
  scope.collect(result.partitions);
}
