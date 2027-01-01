import { createHash } from 'node:crypto';
import type { CallSiteRow, ParameterFlowQueries } from '../db/parameter-flow-queries';
import type { QueryBuilder } from '../db/queries';
import { referenceNameTail } from '../db/reference-tail';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { isStoredOverSourceLimit, MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { createYielder } from '../resolution/cooperative-yield';
import {
  evaluateParameterFlowPartition, type FlowLookupObserver, type FlowPartitionQueries, type ParameterFlowDecision, type ParameterFlowPlan,
} from '../resolution/parameter-flow';
import { countRubyFlowWrites, createRubyFlowSources } from '../resolution/ruby-parameter-flow';
import type { ResolutionContext, ResolvedRef } from '../resolution/types';
import type { Edge, Node, UnresolvedReference } from '../types';
import { priorDerivedReads, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { ReplayEdgeOwner } from './replay-edge-arbitration';
import { RUBY_FLOW_BOUNDARY as boundary, RUBY_FLOW_OUTPUT_PASS as outputPass,
  type SharedFlowOutput, type SharedFlowOutputOrder } from './replay-flow-output-order';
import { PATCH_EDGE_FIELDS } from './replay-patch-storage';
import { IncompatibleOrDamaged, parseIntact, requireIntact, requireStable } from './replay-refusals';
import { REFERENCE_FIELDS } from './replay-references';
import type { DerivedRead } from './resolution-dependencies';
import { prepareResolutionEdgeCandidateLookup } from './resolution-producers';

export { readSharedFlowOutputOrders, type SharedFlowOutput, type SharedFlowOutputOrder } from './replay-flow-output-order';

const flowPass = 'ruby-parameter-flow';
const writesPass = 'ruby-parameter-flow-writes';
const inputPass = 'ruby-parameter-flow-input';
const language = 'ruby';
/** Every pass the flow planner writes at its boundary. */
export const RUBY_FLOW_PASSES = [flowPass, writesPass, inputPass, outputPass] as const;

/** One old or new ordinary call outcome, including failed calls and unchanged callers re-resolved by replay. */
export interface SharedFlowCallInput {
  callerId: string;
  filePath: string;
  line: number;
  column: number;
  refName: string;
  targetId: string | null;
  targetName?: string;
  /** A before row retires one predecessor outcome. An untagged row marks a fully replaced site. */
  phase?: 'before' | 'after';
  /** Original candidates of a retired failed occurrence. */
  failedCandidates?: string | null;
  /** Positive raw producer key of a single failed occurrence. */
  producerId?: number;
}

interface FlowMemberships {
  byLookup(boundary: string, pass: string, kind: string, key: string): Iterable<DerivedRead>;
}

export type SharedFlowOrdinaryEdgeOwner = Extract<ReplayEdgeOwner, { rawId: number }>;
const ordinaryPhaseOrder = { prerequisite: 0, dependent: 1, conformance: 2, 'this-member': 3 };

function ordinaryOwner(rawId: unknown, phase: unknown, attempt: unknown): SharedFlowOrdinaryEdgeOwner {
  requireIntact(typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 &&
    typeof phase === 'string' && Object.hasOwn(ordinaryPhaseOrder, phase) &&
    typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 0, 'damaged-ruby-flow-receipt');
  return { rawId, phase: phase as SharedFlowOrdinaryEdgeOwner['phase'], attempt };
}

export interface SharedParameterFlowScope {
  prior: FlowMemberships;
  /** Replaced files that the index holds as Ruby, now or in the predecessor (rubyFlowFiles). */
  changedFiles: readonly string[];
  /** Old and new Ruby calls: the caller keeps a call by its raw reference's or source node's indexed language. */
  changedCalls: Iterable<SharedFlowCallInput>;
  /** Proof for a visible ordinary edge before the flow consumes it. */
  ordinaryEdgeOwner?(id: number): SharedFlowOrdinaryEdgeOwner;
  /** Current full raw reference order, addressed by positive producer key. */
  rawOrdinal?(id: number): number;
}

interface FlowWork {
  partitionsEvaluated: number;
  postingRows: number;
  writeFilesRead: number;
  writeTermsChanged: number;
  ordinaryOutcomesRead: number;
}

export interface SharedParameterFlowApplication {
  /** Exact IDs as exposed by the before-flow stage views. Apply all withdrawals first. */
  withdrawEdgeIds: number[];
  withdrawRefIds: number[];
  retarget: ResolvedRef[];
  retargetOrder: SharedFlowOutputOrder[];
  drop: UnresolvedReference[];
  dropOrder: SharedFlowOutputOrder[];
  restore: UnresolvedReference[];
  restoreEdges: Edge[];
  restoreEdgeOwners: SharedFlowOrdinaryEdgeOwner[];
  restoreFailed: Array<{ reference: UnresolvedReference; candidates: string | null; producerId: number }>;
}

export interface SharedParameterFlowPlan {
  plan: Omit<ParameterFlowPlan, 'drop'> & {
    drop: Array<{ edgeId?: number; reference: UnresolvedReference }>;
  };
  application: SharedParameterFlowApplication;
  partitions: DerivedPartitionUpdate[];
  work: FlowWork;
}

function update(pass: string, partition: string, keys: ReadonlyArray<readonly [string, string]>): DerivedPartitionUpdate {
  return { boundary, pass, partition, reads: keys.map(([lookupKind, lookupKey]) => ({
    boundary, pass, partition, lookupKind, lookupKey, empty: false,
  })) };
}

function outputUpdate(callerId: string, outputs: readonly SharedFlowOutput[]): DerivedPartitionUpdate {
  return update(outputPass, callerId, outputs.map(({ kind, line, column, value, order }) =>
    ['order', JSON.stringify([kind, line, column, value, order[1]])]));
}

/** Site identity is independent of the row number and of what kind of row currently holds the call. */
const siteAddress = (site: SharedFlowCallInput): string => JSON.stringify([site.callerId, site.line, site.column, site.refName]);
const outcomeAddress = (site: SharedFlowCallInput): string =>
  JSON.stringify([siteAddress(site), site.targetId, site.targetId === null ? site.failedCandidates ?? null : null]);
type FlowEdgePayload = NonNullable<CallSiteRow['edgePayload']>;
type OrdinaryEdge = FlowEdgePayload & { owner: SharedFlowOrdinaryEdgeOwner };
type OrdinaryCallSite = CallSiteRow & { edgeOwner?: SharedFlowOrdinaryEdgeOwner };

function payloadFingerprint(payload: FlowEdgePayload): string {
  return createHash('sha256').update(JSON.stringify([payload.metadata, payload.provenance])).digest('hex');
}

const inputAddress = (site: FlowInputReceipt): string =>
  JSON.stringify([outcomeAddress(site), site.confidence, site.fingerprint]);

function referenceAt(site: SharedFlowCallInput): UnresolvedReference {
  return {
    fromNodeId: site.callerId, filePath: site.filePath, referenceName: site.refName, referenceKind: 'calls',
    line: site.line, column: site.column, language,
  };
}

interface FlowInputReceipt extends SharedFlowCallInput {
  confidence: number;
  fingerprint: string | null;
  failedCandidates: string | null;
  edgeOwner?: SharedFlowOrdinaryEdgeOwner;
}

function inputUpdate(
  site: FlowInputReceipt, count: number, producerIds: readonly number[], queries: ParameterFlowQueries,
): DerivedPartitionUpdate {
  const targetName = site.targetId === null ? undefined : queries.getNodeOutline(site.targetId)?.name;
  const keys: Array<[string, string]> = [['caller', site.callerId], ['name', targetName ?? referenceNameTail(site.refName, 'calls')]];
  if (site.targetId !== null) keys.push(['target', site.targetId]);
  const owner = site.edgeOwner;
  const fields = [site.callerId, site.filePath, site.line, site.column, site.refName, site.targetId,
    site.confidence, count, site.fingerprint, site.failedCandidates, producerIds];
  const partition = JSON.stringify(owner ? [...fields, [owner.rawId, owner.phase, owner.attempt]] : fields);
  return update(inputPass, partition, keys);
}

interface RetainedFlowInput extends FlowInputReceipt {
  count: number;
  producerIds: number[];
}

function receiptInput(partition: string): RetainedFlowInput {
  const [callerId, filePath, line, column, refName, targetId, confidence, count, fingerprint, failedCandidates, producerIds, owner] =
    parseIntact(partition, 'damaged-ruby-flow-receipt') as unknown[];
  if (typeof callerId !== 'string' || typeof filePath !== 'string' || typeof line !== 'number' ||
    typeof column !== 'number' || typeof refName !== 'string' || (targetId !== null && typeof targetId !== 'string') ||
    typeof confidence !== 'number' || !Number.isFinite(confidence) ||
    typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 ||
    (targetId === null ? fingerprint !== null : typeof fingerprint !== 'string') ||
    (failedCandidates !== null && typeof failedCandidates !== 'string') ||
    !Array.isArray(producerIds) || !producerIds.every(id => Number.isSafeInteger(id) && id > 0) ||
    producerIds.length !== (targetId === null ? count : 0) || new Set(producerIds).size !== producerIds.length) {
    throw new IncompatibleOrDamaged('damaged-ruby-flow-receipt');
  }
  requireIntact(owner == null || targetId !== null && Array.isArray(owner) && owner.length === 3, 'damaged-ruby-flow-receipt');
  const edgeOwner = Array.isArray(owner) ? ordinaryOwner(owner[0], owner[1], owner[2]) : undefined;
  return { callerId, filePath, line, column, refName, targetId, confidence, count, fingerprint: fingerprint as string | null,
    failedCandidates, producerIds, edgeOwner };
}

function receiptWord(partition: string): [file: string, word: string, count: number] {
  const [file, word, count] = parseIntact(partition, 'damaged-ruby-flow-receipt') as unknown[];
  if (typeof file !== 'string' || typeof word !== 'string' || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
    throw new IncompatibleOrDamaged('damaged-ruby-flow-receipt');
  }
  return [file, word, count];
}

/** Recover the exact original winner, including an overlay winner that lost in the base. */
function retainedOrdinaryCalls(db: SqliteDatabase): (site: FlowInputReceipt) => OrdinaryEdge {
  const base = prepareResolutionEdgeCandidateLookup(db);
  const baseAttempt = base && db.prepare(`SELECT count(*) AS ordinal
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_reference
    WHERE raw_id = ? AND phase = ? AND batch = ? AND attempt < ?`);
  const hasPrior = db.prepare(`SELECT 1 FROM pragma_database_list WHERE name = 'prior_overlay'`).get() &&
    db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = 'resolution_edge_attempts'`).get();
  const priorProducer = hasPrior && db.prepare(`SELECT 1 FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?`);
  const prior = hasPrior && db.prepare(`SELECT source, target, kind, line, col, metadata, provenance
    FROM prior_overlay.resolution_edge_attempts INDEXED BY resolution_attempts_producer
    WHERE raw_id = ? AND phase = ? ORDER BY batch, attempt LIMIT 1 OFFSET ?`);
  return site => {
    const owner = site.edgeOwner;
    // Both callers pass only a receipt with a target (PreFlowCalls.ordinaryEdge, the checkpoint projection).
    if (site.targetId === null) throw new Error('A failed Ruby flow call has no ordinary edge winner');
    const identity = { source: site.callerId, target: site.targetId, kind: 'calls' as const, line: site.line, column: site.column };
    if (owner && prior && priorProducer && priorProducer.get(owner.rawId)) {
      const row = prior.get(owner.rawId, owner.phase, owner.attempt);
      requireIntact(row && row.metadata !== null && row.source === identity.source && row.target === identity.target &&
        row.kind === identity.kind && row.line === identity.line && (row.col ?? 0) === identity.column &&
        payloadFingerprint(row as FlowEdgePayload) === site.fingerprint, 'damaged-ruby-flow-ordinary-winner');
      return { metadata: row.metadata, provenance: row.provenance, owner };
    }
    const matches: OrdinaryEdge[] = [];
    for (const candidate of base?.(identity) ?? []) {
      if (candidate.rawId === null || candidate.metadata === null) continue;
      if (owner ? candidate.rawId !== owner.rawId || candidate.phase !== owner.phase : candidate.outcome !== 'inserted') continue;
      const attempt = baseAttempt!.get(candidate.rawId, candidate.phase, candidate.batch, candidate.attempt).ordinal;
      if (owner && attempt !== owner.attempt) continue;
      const payload = { metadata: candidate.metadata, provenance: candidate.provenance };
      if (payloadFingerprint(payload) === site.fingerprint) {
        matches.push({ ...payload, owner: ordinaryOwner(candidate.rawId, candidate.phase, attempt) });
      }
    }
    requireIntact(matches.length === 1, 'damaged-ruby-flow-ordinary-winner');
    return matches[0]!;
  };
}

/** Project the ordinary inputs that the prior flow removed, for the pre-flow checkpoint only. */
export function projectOrdinaryRubyFlowCheckpoint(db: SqliteDatabase, owners: Map<number, ReplayEdgeOwner>): void {
  const callers = db.prepare(`SELECT n.id FROM checkpoint.nodes n
    WHERE n.language = 'ruby' AND n.kind = 'method'
      AND NOT EXISTS (SELECT 1 FROM temp.dependency_touched_file f WHERE f.path = n.file_path)`);
  const prior = priorDerivedReads(db);
  const ordinaryEdge = retainedOrdinaryCalls(db);
  const liveEdge = db.prepare(`SELECT 1 FROM temp.edges WHERE source = ? AND target = ? AND kind = 'calls'
    AND ifnull(line, -1) = ? AND ifnull(col, -1) = ? LIMIT 1`);
  const target = db.prepare('SELECT 1 FROM temp.nodes WHERE id = ?');
  const retainedProducer = db.prepare(`SELECT 1 FROM temp.dependency_raw_refs WHERE id = @producer
    AND NOT EXISTS (SELECT 1 FROM temp.dependency_selected_ref s WHERE s.id = @producer)`);
  const priorOutcome = db.prepare('SELECT outcome FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?');
  const baseOutcome = db.prepare('SELECT outcome FROM base.resolution_reference_producers WHERE raw_id = ?');
  const liveRef = db.prepare('SELECT 1 FROM temp.unresolved_refs WHERE id = ? LIMIT 1');
  const putEdge = db.prepare(`INSERT INTO checkpoint.edges (id, ${PATCH_EDGE_FIELDS}) VALUES (?, ?, ?, 'calls', ?, ?, ?, ?)`);
  const putRef = db.prepare(`INSERT INTO checkpoint.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail)
    VALUES (?, ?, ?, 'calls', ?, ?, ?, ?, 'ruby', 'failed', ?)`);
  let nextEdgeId = db.prepare('SELECT max(0, coalesce(max(id), 0)) AS id FROM checkpoint.edges').get()!.id as number;
  for (const { id } of callers.iterate()) {
    for (const { partition } of prior.byLookup(boundary, inputPass, 'caller', id)) {
      const input = receiptInput(partition);
      if (input.targetId !== null) {
        const { callerId, targetId, line, column } = input;
        if (!target.get(targetId) || liveEdge.get(callerId, targetId, line, column)) continue;
        const { owner, metadata, provenance } = ordinaryEdge(input);
        if ((owner.phase !== 'prerequisite' && owner.phase !== 'dependent') ||
            !retainedProducer.get({ producer: owner.rawId })) continue;
        const edgeId = ++nextEdgeId;
        if (!Number.isSafeInteger(edgeId)) throw new Error('Ruby flow checkpoint edge ID passed the safe integer range');
        putEdge.run(edgeId, callerId, targetId, metadata, line, column, provenance);
        owners.set(edgeId, owner);
      } else {
        for (const producer of input.producerIds) {
          if (!retainedProducer.get({ producer }) || liveRef.get(producer) || liveRef.get(-producer)) continue;
          const outcome = priorOutcome.get(producer) ?? baseOutcome.get(producer);
          if (outcome?.outcome !== 'failed') continue;
          putRef.run(producer, input.callerId, input.refName, input.line, input.column, input.failedCandidates,
            input.filePath, referenceNameTail(input.refName, 'calls'));
        }
      }
    }
  }
}

type Callers = { get(id: string): { filePath: string } | undefined };

/** Read before-flow sites from the staged graph and the receipts of calls the previous pass changed. */
class PreFlowCalls {
  private readonly sourceEdges = new Map<string, CallSiteRow[]>();
  private readonly sourceFailures = new Map<string, CallSiteRow[]>();
  private readonly ordinaryEdges = new Map<string, CallSiteRow[]>();
  private readonly ordinaryFailures = new Map<string, CallSiteRow[]>();
  private readonly corrections = new Map<string, Array<{ partition: string; input: RetainedFlowInput }>>();
  private readonly callerOutlines = new Map<string, { filePath: string } | undefined>();
  private readonly retainedEdges = new Map<string, OrdinaryEdge>();
  private readonly liveOwners = new Map<number, SharedFlowOrdinaryEdgeOwner>();
  private readonly callers: Callers;

  constructor(private readonly queries: ParameterFlowQueries, private readonly scope: SharedParameterFlowScope | undefined,
    private readonly retained: (input: RetainedFlowInput) => { count: number; producerIds: readonly number[] },
    private readonly readOrdinary: ((site: FlowInputReceipt) => OrdinaryEdge) | undefined,
    private readonly work: FlowWork) {
    this.callers = { get: id => {
      if (!this.callerOutlines.has(id)) {
        const node = queries.getNodeOutline(id);
        this.callerOutlines.set(id, node?.language === language && (node.kind === 'method' || node.kind === 'function') ? node : undefined);
      }
      return this.callerOutlines.get(id);
    } };
  }

  private edgesFrom(caller: string): CallSiteRow[] {
    let rows = this.sourceEdges.get(caller);
    if (!rows) this.sourceEdges.set(caller, (rows = this.queries.getCallEdges({ source: caller }, this.callers)));
    return rows;
  }

  private failedFrom(caller: string): CallSiteRow[] {
    let rows = this.sourceFailures.get(caller);
    if (!rows) this.sourceFailures.set(caller, (rows = this.queries.getFailedCallSites(language, { callerId: caller })));
    return rows;
  }

  liveSites(caller: string): CallSiteRow[] {
    return [...this.edgesFrom(caller), ...this.failedFrom(caller)];
  }

  priorInputs(kind: string, key: string): Array<{ partition: string; input: RetainedFlowInput }> {
    const address = JSON.stringify([kind, key]);
    let found = this.corrections.get(address);
    if (found) return found;
    found = [];
    for (const { partition } of this.scope?.prior.byLookup(boundary, inputPass, kind, key) ?? []) {
      this.work.postingRows++;
      found.push({ partition, input: receiptInput(partition) });
    }
    this.corrections.set(address, found);
    return found;
  }

  ordinaryEdge(input: FlowInputReceipt): OrdinaryEdge {
    const address = inputAddress(input);
    let edge = this.retainedEdges.get(address);
    if (!edge) {
      // A retained input's target outlives the sync: an edit that removes it re-selects the input's producer, which
      // retires the outcome (retained count 0), so no caller asks for it.
      if (input.targetId === null || !this.queries.getNodeOutline(input.targetId)) {
        throw new Error(`Retained Ruby flow input ${inputAddress(input)} has no target node`);
      }
      edge = this.readOrdinary!(input);
      this.work.ordinaryOutcomesRead++;
      this.retainedEdges.set(address, edge);
    }
    return edge;
  }

  owner(site: OrdinaryCallSite): SharedFlowOrdinaryEdgeOwner | undefined {
    const id = site.edgeId;
    if (site.edgeOwner || id === undefined || !this.scope?.ordinaryEdgeOwner) return site.edgeOwner;
    let owner = this.liveOwners.get(id);
    if (!owner) {
      owner = this.scope.ordinaryEdgeOwner(id);
      this.liveOwners.set(id, owner);
    }
    return owner;
  }

  private corrected(kind: string, key: string, failed: boolean): OrdinaryCallSite[] {
    const rows: OrdinaryCallSite[] = [];
    for (const { input } of this.priorInputs(kind, key)) {
      if ((input.targetId === null) !== failed) continue;
      const { count, producerIds } = this.retained(input);
      if (!count || !this.callers.get(input.callerId)) continue;
      const ordinary = input.targetId === null ? undefined : this.ordinaryEdge(input);
      for (let i = 0; i < count; i++) rows.push({
        ...input, edgePayload: ordinary, edgeOwner: ordinary?.owner, ordinaryProducerId: producerIds[i], viaFlow: false,
      });
    }
    return rows;
  }

  edges(of: Parameters<FlowPartitionQueries['getCallEdges']>[0]): CallSiteRow[] {
    const [kind, key]: [string, string] = 'source' in of ? ['caller', of.source]
      : 'target' in of ? ['target', of.target] : ['name', of.targetName];
    const address = JSON.stringify([kind, key]);
    let rows = this.ordinaryEdges.get(address);
    if (!rows) {
      const live = 'source' in of ? this.edgesFrom(of.source) : this.queries.getCallEdges(of, this.callers);
      rows = [...live.filter(row => !row.viaFlow), ...this.corrected(kind, key, false)];
      const rawOrdinal = this.scope?.rawOrdinal;
      if ('source' in of && rawOrdinal && rows.length > 1) {
        // The full source index visits ordinary winners in edge insertion order.
        // Stage row IDs can reflect replay time instead of producer order.
        const ranked = rows.map(row => {
          if (row.confidence >= 0.85) return { row, phase: Infinity, rank: 0, attempt: 0 };
          const owner = this.owner(row);
          // A keyed scope sets rawOrdinal with ordinaryEdgeOwner, a live row has an edge ID, and a corrected row an owner.
          if (!owner) throw new Error('A Ruby flow ordinary call has no source order owner');
          return { row, phase: ordinaryPhaseOrder[owner.phase], rank: rawOrdinal(owner.rawId), attempt: owner.attempt };
        });
        ranked.sort((a, b) => a.phase - b.phase || a.rank - b.rank || a.attempt - b.attempt);
        rows = ranked.map(({ row }) => row);
      } else if ('source' in of && !this.scope) {
        rows.sort((a, b) => a.edgeId! - b.edgeId!);
      }
      this.ordinaryEdges.set(address, rows);
    }
    return rows;
  }

  failed(of: Parameters<FlowPartitionQueries['getFailedCallSites']>[1]): CallSiteRow[] {
    const [kind, key]: [string, string] = 'callerId' in of ? ['caller', of.callerId] : ['name', of.tail];
    const address = JSON.stringify([kind, key]);
    let rows = this.ordinaryFailures.get(address);
    if (!rows) {
      const live = 'callerId' in of ? this.failedFrom(of.callerId) : this.queries.getFailedCallSites(language, of);
      rows = [...live.filter(row => !row.viaFlow), ...this.corrected(kind, key, true)];
      const rawOrdinal = this.scope?.rawOrdinal;
      if ('callerId' in of && rawOrdinal && rows.length > 1) {
        const ranked = rows.map(row => ({
          row, rank: rawOrdinal(row.ordinaryProducerId ?? Math.abs(row.rowId!)),
        }));
        ranked.sort((a, b) => a.rank - b.rank);
        rows = ranked.map(({ row }) => row);
      } else if ('callerId' in of && !this.scope) {
        rows.sort((a, b) => a.rowId! - b.rowId!);
      }
      this.ordinaryFailures.set(address, rows);
    }
    return rows;
  }
}

/**
 * Ruby's nested class and method lookups include reads performed by its ancestry and initializer helpers.
 * A file the index stores over the source limit reads as the wrapped context reads it in the full pass; a null
 * read of any other file is an unreadable required input (ruling 136 section 5).
 */
function observedContext(context: ResolutionContext, observe: FlowLookupObserver,
  oversize: (file: string) => boolean): ResolutionContext {
  const nodes = (kind: string, key: string, result: Node[]): Node[] => {
    observe(kind, key, !result.some(node => node.language === language));
    for (const node of result) if (node.language === language) observe('file', node.filePath);
    return result;
  };
  return {
    ...context,
    getNodesByName: name => nodes('name', name, context.getNodesByName(name)),
    getNodesByQualifiedName: name => nodes('qualified', name, context.getNodesByQualifiedName(name)),
    getNodesInFile: file => {
      const result = context.getNodesInFile(file);
      observe('file', file, result.length === 0);
      return result;
    },
    getNodeById: context.getNodeById && (id => {
      const node = context.getNodeById!(id);
      observe('node', id, !node);
      if (node?.language === language) observe('file', node.filePath);
      return node;
    }),
    readFile: file => {
      const text = context.readFile(file);
      requireStable(text !== null || oversize(file), 'unreadable-required-input');
      observe('file', file);
      return text;
    },
    getFileLines: context.getFileLines && (file => {
      const lines = context.getFileLines!(file);
      requireStable(lines || oversize(file), 'unreadable-required-input');
      observe('file', file);
      return lines;
    }),
  };
}

function observedQueries(queries: ParameterFlowQueries, calls: PreFlowCalls, observe: FlowLookupObserver): FlowPartitionQueries {
  return {
    getCallEdges(of) {
      const rows = calls.edges(of);
      if ('target' in of) observe('incoming', of.target, !rows.length);
      else if ('source' in of) observe('outgoing', of.source, !rows.length);
      else observe('call-name', of.targetName, !rows.length);
      for (const row of rows) observe('file', row.filePath);
      return rows;
    },
    getFailedCallSites(_language, of) {
      const rows = calls.failed(of);
      if ('callerId' in of) observe('outgoing', of.callerId, !rows.length);
      else observe('call-name', of.tail, !rows.length);
      for (const row of rows) observe('file', row.filePath);
      return rows;
    },
    getNodeOutline(id) {
      const row = queries.getNodeOutline(id);
      observe('node', id, !row);
      if (row) observe('file', row.filePath);
      return row;
    },
    getScopesInFile(file) {
      const rows = queries.getScopesInFile(file);
      observe('file', file, !rows.length);
      return rows;
    },
    hasMethodNamed(name, lang) {
      const files = queries.getMethodFilesNamed(name, lang);
      observe('method-name', name, files.length === 0);
      for (const file of files) observe('file', file);
      return files.length !== 0;
    },
  };
}

/** Edge insertion arbitrates at caller, target and location. Failed rows retain occurrence multiplicity. */
function settleFlowOutputs(
  callerId: string, live: readonly CallSiteRow[], decisions: readonly ParameterFlowDecision[], ordinaryRestoreStart: number,
  application: SharedParameterFlowApplication, plan: SharedParameterFlowPlan['plan'], scoped: boolean,
): SharedFlowOutput[] {
  const edgeKey = (site: CallSiteRow, target: string) => JSON.stringify([site.callerId, site.line, site.column, target]);
  const wantedEdges = new Map<string, { decision: Extract<ParameterFlowDecision, { kind: 'retarget' }>; output: SharedFlowOutput }>();
  const failures: Array<{ key: string; reference: UnresolvedReference; output: SharedFlowOutput }> = [];
  const wantedFailures = new Map<string, number>();
  const retargetedInputs = new Set<string>();
  const droppedInputs = new Set<string>();
  for (const [index, decision] of decisions.entries()) {
    const { site } = decision;
    const { edgeId, rowId, line, column } = site;
    const order: SharedFlowOutputOrder = [callerId, index];
    if (edgeId !== undefined) application.withdrawEdgeIds.push(edgeId);
    if (rowId !== undefined) application.withdrawRefIds.push(rowId);
    if (decision.kind === 'retarget') {
      if (site.targetId !== null) retargetedInputs.add(edgeKey(site, site.targetId));
      const value = decision.resolved.targetNodeId;
      const key = edgeKey(site, value);
      if (!wantedEdges.has(key)) wantedEdges.set(key, { decision, output: { kind: 'edge', line, column, value, order } });
      if (!scoped) plan.retarget.push({ resolved: decision.resolved, edgeId, rowId });
    } else {
      if (site.targetId !== null) droppedInputs.add(edgeKey(site, site.targetId));
      const key = siteAddress(site);
      const reference = referenceAt(site);
      failures.push({ key, reference, output: { kind: 'failure', line, column, value: site.refName, order } });
      wantedFailures.set(key, (wantedFailures.get(key) ?? 0) + 1);
      if (!scoped) plan.drop.push({ edgeId, reference });
    }
  }
  for (const row of live) {
    if (!row.viaFlow && row.edgeId !== undefined && row.targetId !== null) {
      const key = edgeKey(row, row.targetId);
      if (!retargetedInputs.has(key)) wantedEdges.delete(key);
    }
  }
  // The full pass inserts retargets before it removes dropped ordinary edges.
  for (const key of droppedInputs) if (!retargetedInputs.has(key)) wantedEdges.delete(key);
  for (let i = ordinaryRestoreStart; i < application.restoreEdges.length; i++) {
    const edge = application.restoreEdges[i]!;
    wantedEdges.delete(JSON.stringify([edge.source, edge.line, edge.column, edge.target]));
  }
  const outputs = [...wantedEdges.values()].map(({ output }) => output).concat(failures.map(({ output }) => output));
  const retainedFailures = new Map<string, number>();
  for (const row of live) {
    if (!row.viaFlow) continue;
    if (row.edgeId === undefined || row.targetId === null) continue;
    const key = edgeKey(row, row.targetId);
    const wanted = wantedEdges.get(key)?.decision;
    if (wanted && row.refName === wanted.site.refName && row.confidence === wanted.resolved.confidence &&
      row.flowParameter === wanted.resolved.metadata?.parameterFlow) wantedEdges.delete(key);
    else application.withdrawEdgeIds.push(row.edgeId);
  }
  // Keep the earliest occurrences for each identical failure. New occurrences of a key append to its prefix.
  const marked = live.filter(row => row.viaFlow && row.rowId !== undefined)
    .sort((a, b) => Number(a.rowId! > 0) - Number(b.rowId! > 0) || Math.abs(a.rowId!) - Math.abs(b.rowId!));
  for (const row of marked) {
    const key = siteAddress(row);
    const count = retainedFailures.get(key) ?? 0;
    if (count < (wantedFailures.get(key) ?? 0)) retainedFailures.set(key, count + 1);
    else application.withdrawRefIds.push(row.rowId!);
  }
  for (const { decision: { site, resolved }, output } of wantedEdges.values()) {
    application.retarget.push(resolved);
    application.retargetOrder.push(output.order);
    if (scoped) plan.retarget.push({ resolved });
    if (site.targetId === null) plan.stats.added++;
    else plan.stats.moved++;
  }
  for (const { key, reference, output } of failures) {
    const retained = retainedFailures.get(key) ?? 0;
    if (retained > 0) {
      retainedFailures.set(key, retained - 1);
      continue;
    }
    application.drop.push(reference);
    application.dropOrder.push(output.order);
    if (scoped) plan.drop.push({ reference });
    plan.stats.dropped++;
  }
  return outputs;
}

/** Base sealing and scoped replay evaluate methods against the same ordinary graph boundary. */
export async function planSharedParameterFlows(
  queries: QueryBuilder, context: ResolutionContext, db: SqliteDatabase, scope?: SharedParameterFlowScope,
): Promise<SharedParameterFlowPlan> {
  const flow = queries.parameterFlows;
  const prior = scope?.prior;
  const changed = new Set(scope?.changedFiles);
  const work: FlowWork = { partitionsEvaluated: 0, postingRows: 0, writeFilesRead: 0, writeTermsChanged: 0, ordinaryOutcomesRead: 0 };
  const partitions: DerivedPartitionUpdate[] = [];
  const selected = new Set<string>();
  const invalidated = new Set<string>();
  const replacedSites = new Set<string>();
  const retiredOutcomes = new Map<string, number>();
  const retiredFailedIds = new Set<number>();
  const countDeltas = new Map<string, number>();
  const counts = new Map<string, number>();
  const maybeYield = createYielder();
  // The index stores a file over the source limit as its size marker, and every pass reads it as an empty
  // file (file-limits.ts), as the full Ruby pass does. A null read of any other file is unreadable input.
  const oversize = (file: string): boolean => isStoredOverSourceLimit(queries.getFileByPath(file));
  const readText = (file: string): string => {
    const text = context.input.readText(file, { maxBytes: MAX_SOURCE_FILE_SIZE_BYTES });
    if (text !== null) return text;
    requireStable(oversize(file), 'unreadable-required-input');
    return '';
  };
  const sources = createRubyFlowSources(readText);
  const invalidate = (kind: string, key: string): void => {
    const address = JSON.stringify([kind, key]);
    if (invalidated.has(address)) return;
    invalidated.add(address);
    for (const { partition } of prior?.byLookup(boundary, flowPass, kind, key) ?? []) {
      work.postingRows++;
      selected.add(partition);
    }
  };
  const files = scope ? [...changed] : flow.getFilePathsByLanguage(language);
  for (const file of files) {
    const previous = new Map<string, { partition: string; count: number }>();
    for (const { partition } of prior?.byLookup(boundary, writesPass, 'file', file) ?? []) {
      work.postingRows++;
      const [, name, count] = receiptWord(partition);
      previous.set(name, { partition, count });
    }
    const present = !scope || flow.isFlowFile(file, language);
    const next = present ? countRubyFlowWrites(readText(file)) : new Map<string, number>();
    work.writeFilesRead += Number(present);
    for (const name of new Set([...previous.keys(), ...next.keys()])) {
      const old = previous.get(name);
      const count = next.get(name) ?? 0;
      const delta = count - (old?.count ?? 0);
      if (!delta) continue;
      work.writeTermsChanged++;
      countDeltas.set(name, (countDeltas.get(name) ?? 0) + delta);
      if (old) partitions.push(update(writesPass, old.partition, []));
      if (count) partitions.push(update(writesPass, JSON.stringify([file, name, count]), [['file', file], ['name', name]]));
    }
    if (scope) {
      invalidate('file', file);
      for (const node of flow.getFlowNodesInFile(file, language)) {
        invalidate('node', node.id);
        invalidate('name', node.name);
        invalidate('qualified', node.qualifiedName);
        if (node.kind === 'class' || node.kind === 'module') invalidate('hierarchy', node.qualifiedName);
        if (node.kind === 'method' || node.kind === 'function') invalidate('method-name', node.name);
        if (node.kind === 'method') selected.add(node.id);
      }
    }
    const pause = maybeYield();
    if (pause) await pause;
  }
  for (const [name, delta] of countDeltas) if (delta) invalidate('write-count', name);
  for (const call of scope?.changedCalls ?? []) {
    if (call.phase === 'before' && call.targetId === null && call.producerId !== undefined) {
      retiredFailedIds.add(call.producerId);
    } else if (call.phase === 'before') {
      const outcome = outcomeAddress(call);
      retiredOutcomes.set(outcome, (retiredOutcomes.get(outcome) ?? 0) + 1);
    } else if (call.phase === undefined) {
      replacedSites.add(siteAddress(call));
    }
    invalidate('outgoing', call.callerId);
    invalidate('call-name', referenceNameTail(call.refName, 'calls'));
    if (call.targetId !== null) {
      const name = call.targetName ?? flow.getNodeOutline(call.targetId)?.name;
      if (name) invalidate('call-name', name);
      invalidate('incoming', call.targetId);
      selected.add(call.targetId);
    }
    selected.add(call.callerId);
  }
  if (!scope && files.length !== 0) {
    for (const method of flow.getReachedMethods(language)) if (method.kind === 'method') selected.add(method.id);
  }
  const retained = (input: RetainedFlowInput): { count: number; producerIds: readonly number[] } => {
    if (changed.has(input.filePath) || replacedSites.has(siteAddress(input))) return { count: 0, producerIds: [] };
    const retired = retiredOutcomes.get(outcomeAddress(input)) ?? 0;
    if (input.targetId !== null) return { count: Math.max(0, input.count - retired), producerIds: [] };
    const producerIds = input.producerIds.filter(id => !retiredFailedIds.has(id)).slice(retired);
    return { count: producerIds.length, producerIds };
  };
  let readOrdinary: ((site: FlowInputReceipt) => OrdinaryEdge) | undefined;
  const calls = new PreFlowCalls(flow, scope, retained,
    scope ? site => (readOrdinary ??= retainedOrdinaryCalls(db))(site) : undefined, work);
  const stats = { typed: 0, calls: 0, moved: 0, added: 0, confirmed: 0, noMethod: 0, dropped: 0, restored: 0,
    abstained: {} as Record<string, number>, ...(scope ? { looked: selected.size } : {}) };
  const plan: SharedParameterFlowPlan['plan'] = { retarget: [], drop: [], restore: [], stats, language, record: '' };
  const application: SharedParameterFlowApplication = {
    withdrawEdgeIds: [], withdrawRefIds: [], retarget: [], retargetOrder: [], drop: [], dropOrder: [],
    restore: [], restoreEdges: [], restoreEdgeOwners: [], restoreFailed: [],
  };
  for (const partition of [...selected].sort()) {
    work.partitionsEvaluated++;
    const reads = new Map<string, DerivedRead>();
    const observe: FlowLookupObserver = (lookupKind, lookupKey, empty = false) => {
      const address = JSON.stringify([lookupKind, lookupKey]);
      if (empty || !reads.has(address)) reads.set(address, { boundary, pass: flowPass, lookupKind, lookupKey, partition, empty });
    };
    const written = (name: string): number => {
      let count = counts.get(name);
      if (count === undefined) {
        count = countDeltas.get(name) ?? 0;
        for (const { partition: word } of prior?.byLookup(boundary, writesPass, 'name', name) ?? []) {
          work.postingRows++;
          count += receiptWord(word)[2];
        }
        counts.set(name, count);
      }
      observe('write-count', name, count === 0);
      return count;
    };
    const decisions = await evaluateParameterFlowPartition(observedQueries(flow, calls, observe),
      observedContext(context, observe, oversize), partition, written, observe, stats, maybeYield, sources);
    const caller = flow.getNodeOutline(partition);
    if (caller?.kind !== 'method' || caller.language !== language) reads.clear();
    partitions.push({ boundary, pass: flowPass, partition, reads: [...reads.values()] });
    const previousInputs = calls.priorInputs('caller', partition);
    if (!previousInputs.length && !decisions.length) continue;
    const previous = new Set(previousInputs.map(input => input.partition));
    const transformed = new Map<string, { site: FlowInputReceipt; count: number; retained: number; producerIds: number[] }>();
    for (const { site } of decisions) {
      const evidence = { ...site,
        fingerprint: site.edgePayload ? payloadFingerprint(site.edgePayload) : null,
        failedCandidates: site.failedCandidates ?? null,
        edgeOwner: site.targetId === null ? undefined : calls.owner(site),
      };
      const address = inputAddress(evidence);
      let input = transformed.get(address);
      if (!input) transformed.set(address, (input = { site: evidence, count: 0, retained: 0, producerIds: [] }));
      if (site.targetId === null) {
        const producerId = site.ordinaryProducerId ?? Math.abs(site.rowId ?? 0);
        if (!Number.isSafeInteger(producerId) || producerId === 0) throw new Error('Ruby flow lost an ordinary failed producer key');
        input.producerIds.push(producerId);
      }
      input.count++;
      if (site.edgeId === undefined && site.rowId === undefined) input.retained++;
    }
    for (const { site, count, producerIds } of transformed.values()) {
      const receipt = inputUpdate(site, count, producerIds.sort((a, b) => a - b), flow);
      if (!previous.delete(receipt.partition)) partitions.push(receipt);
    }
    const ordinaryRestoreStart = application.restoreEdges.length;
    for (const { partition: inputPartition, input } of previousInputs) {
      if (previous.has(inputPartition)) partitions.push(update(inputPass, inputPartition, []));
      if (!caller) continue;
      const next = transformed.get(inputAddress(input));
      const remaining = retained(input);
      const nextIds = new Set(next?.producerIds);
      const restoredIds = remaining.producerIds.filter(id => !nextIds.has(id));
      const restored = input.targetId === null ? restoredIds.length : remaining.count - (next?.retained ?? 0);
      if (restored <= 0) continue;
      const reference = referenceAt(input);
      if (input.targetId !== null) {
        const payload = calls.ordinaryEdge(input);
        application.restoreEdges.push({
          source: input.callerId, target: input.targetId, kind: 'calls', line: input.line, column: input.column,
          metadata: JSON.parse(payload.metadata) as Edge['metadata'], provenance: payload.provenance ?? undefined,
        });
        application.restoreEdgeOwners.push(payload.owner);
      }
      for (let i = 0; i < restored; i++) {
        plan.stats.restored++;
        plan.restore.push({ reference });
        application.restore.push(reference);
        if (input.targetId === null) application.restoreFailed.push({
          reference, candidates: input.failedCandidates, producerId: restoredIds[i]!,
        });
      }
    }
    const outputs = settleFlowOutputs(partition, calls.liveSites(partition), decisions, ordinaryRestoreStart, application, plan, scope !== undefined);
    if (scope || outputs.length) partitions.push(outputUpdate(partition, outputs));
  }
  application.withdrawEdgeIds = [...new Set(application.withdrawEdgeIds)];
  application.withdrawRefIds = [...new Set(application.withdrawRefIds)];
  return { plan, application, partitions, work };
}
