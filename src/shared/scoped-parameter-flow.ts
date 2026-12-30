import type { CallSiteRow, ParameterFlowQueries } from '../db/parameter-flow-queries';
import type { QueryBuilder } from '../db/queries';
import { referenceNameTail } from '../db/reference-tail';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { detectLanguage } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { createYielder } from '../resolution/cooperative-yield';
import {
  evaluateParameterFlowPartition, type FlowLookupObserver, type FlowPartitionQueries, type ParameterFlowPlan,
} from '../resolution/parameter-flow';
import { countRubyFlowWrites, createRubyFlowSources } from '../resolution/ruby-parameter-flow';
import type { ResolutionContext } from '../resolution/types';
import type { Node, UnresolvedReference } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { DerivedRead } from './resolution-dependencies';
import { prepareResolutionEdgeCandidateLookup } from './resolution-producers';

const boundary = 'pre-parameter-flow';
const flowPass = 'ruby-parameter-flow';
const writesPass = 'ruby-parameter-flow-writes';
const inputPass = 'ruby-parameter-flow-input';
const language = 'ruby';

/** One old or new ordinary call outcome, including failed calls and unchanged callers re-resolved by replay. */
export interface SharedFlowCallInput {
  callerId: string;
  filePath: string;
  line: number;
  column: number;
  refName: string;
  targetId: string | null;
  targetName?: string;
}

interface FlowMemberships {
  byLookup(boundary: string, pass: string, kind: string, key: string): Iterable<DerivedRead>;
}

export interface SharedParameterFlowScope {
  prior: FlowMemberships;
  changedFiles: readonly string[];
  changedCalls: Iterable<SharedFlowCallInput>;
}

interface FlowWork {
  partitionsEvaluated: number;
  postingRows: number;
  writeFilesRead: number;
  writeTermsChanged: number;
  ordinaryOutcomesRead: number;
}

export interface SharedParameterFlowPlan {
  plan: Omit<ParameterFlowPlan, 'drop'> & {
    drop: Array<{ edgeId?: number; reference: UnresolvedReference }>;
  };
  partitions: DerivedPartitionUpdate[];
  work: FlowWork;
}

function update(pass: string, partition: string, keys: ReadonlyArray<readonly [string, string]>): DerivedPartitionUpdate {
  return { boundary, pass, partition, reads: keys.map(([lookupKind, lookupKey]) => ({
    boundary, pass, partition, lookupKind, lookupKey, empty: false,
  })) };
}

/** Site identity is independent of the row number and of what kind of row currently holds the call. */
const siteAddress = (site: SharedFlowCallInput): string => JSON.stringify([site.callerId, site.line, site.column, site.refName]);

function referenceAt(site: SharedFlowCallInput): UnresolvedReference {
  return {
    fromNodeId: site.callerId, filePath: site.filePath, referenceName: site.refName, referenceKind: 'calls',
    line: site.line, column: site.column, language,
  };
}

interface FlowInputReceipt extends SharedFlowCallInput {
  confidence: number;
}

function inputUpdate(site: CallSiteRow, queries: ParameterFlowQueries): DerivedPartitionUpdate {
  const targetName = site.targetId === null ? undefined : queries.getNodeOutline(site.targetId)?.name;
  const keys: Array<[string, string]> = [['caller', site.callerId], ['name', targetName ?? referenceNameTail(site.refName, 'calls')]];
  if (site.targetId !== null) keys.push(['target', site.targetId]);
  const partition = JSON.stringify([site.callerId, site.filePath, site.line, site.column, site.refName, site.targetId, site.confidence]);
  return update(inputPass, partition, keys);
}

function receiptInput(partition: string): FlowInputReceipt {
  const [callerId, filePath, line, column, refName, targetId, confidence] = JSON.parse(partition) as unknown[];
  if (typeof callerId !== 'string' || typeof filePath !== 'string' || typeof line !== 'number' ||
    typeof column !== 'number' || typeof refName !== 'string' || (targetId !== null && typeof targetId !== 'string') ||
    typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    throw new Error('Invalid Ruby parameter-flow input receipt');
  }
  return { callerId, filePath, line, column, refName, targetId, confidence };
}

function receiptWord(partition: string): [file: string, word: string, count: number] {
  const [file, word, count] = JSON.parse(partition) as unknown[];
  if (typeof file !== 'string' || typeof word !== 'string' || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('Invalid Ruby parameter-flow write receipt');
  }
  return [file, word, count];
}

/** Verify the retained input against an existing admitted edge or prior replacement attempt. */
function retainedOrdinaryCalls(db: SqliteDatabase): (site: FlowInputReceipt) => void {
  const base = prepareResolutionEdgeCandidateLookup(db);
  const prior = db.prepare(`SELECT 1 FROM prior_overlay.resolution_edge_attempts INDEXED BY resolution_attempts_identity
    WHERE source = @source AND target = @target AND kind = 'calls'
      AND ifnull(line, -1) = @line AND ifnull(col, -1) = @column
      AND json_extract(metadata, '$.refName') = @refName
      AND coalesce(json_extract(metadata, '$.confidence'), 0) = @confidence
    LIMIT 1`);
  return site => {
    if (site.targetId === null) return;
    const identity = { source: site.callerId, target: site.targetId, kind: 'calls' as const, line: site.line, column: site.column };
    const overlay = prior.get({
      source: identity.source, target: identity.target, line: identity.line, column: identity.column,
      refName: site.refName, confidence: site.confidence,
    });
    if (overlay) return;
    const found = base?.(identity).some(candidate => {
      if (candidate.outcome !== 'inserted' || candidate.metadata === null) return false;
      const metadata = JSON.parse(candidate.metadata) as { confidence?: number; refName?: string };
      return metadata.refName === site.refName && (metadata.confidence ?? 0) === site.confidence;
    });
    if (!found) throw new Error('Ruby parameter-flow input receipt has no ordinary edge payload');
  };
}

type Callers = { get(id: string): { filePath: string } | undefined };

/** Read before-flow sites from the staged graph and the receipts of calls the previous pass changed. */
class PreFlowCalls {
  private readonly sourceEdges = new Map<string, CallSiteRow[]>();
  private readonly sourceFailures = new Map<string, CallSiteRow[]>();
  private readonly ordinaryEdges = new Map<string, CallSiteRow[]>();
  private readonly ordinaryFailures = new Map<string, CallSiteRow[]>();
  private readonly liveByCaller = new Map<string, Map<string, CallSiteRow>>();
  private readonly corrections = new Map<string, Array<{ partition: string; input: FlowInputReceipt }>>();
  private readonly callerOutlines = new Map<string, { filePath: string } | undefined>();
  private readonly checkedInputs = new Set<string>();
  private readonly callers: Callers;

  constructor(private readonly queries: ParameterFlowQueries, private readonly prior: FlowMemberships | undefined,
    private readonly changedSites: ReadonlySet<string>, private readonly checkOrdinary: ((site: FlowInputReceipt) => void) | undefined,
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

  liveSites(caller: string): Map<string, CallSiteRow> {
    let sites = this.liveByCaller.get(caller);
    if (sites) return sites;
    sites = new Map();
    for (const row of [...this.edgesFrom(caller), ...this.failedFrom(caller)]) {
      const address = siteAddress(row);
      if (sites.has(address)) throw new Error('Ruby parameter flow has multiple live rows for one call site');
      sites.set(address, row);
    }
    this.liveByCaller.set(caller, sites);
    return sites;
  }

  priorInputs(kind: string, key: string): Array<{ partition: string; input: FlowInputReceipt }> {
    const address = JSON.stringify([kind, key]);
    let found = this.corrections.get(address);
    if (found) return found;
    found = [];
    for (const { partition } of this.prior?.byLookup(boundary, inputPass, kind, key) ?? []) {
      this.work.postingRows++;
      found.push({ partition, input: receiptInput(partition) });
    }
    this.corrections.set(address, found);
    return found;
  }

  private corrected(kind: string, key: string, failed: boolean): CallSiteRow[] {
    const rows: CallSiteRow[] = [];
    for (const { input } of this.priorInputs(kind, key)) {
      if ((input.targetId === null) !== failed) continue;
      const address = siteAddress(input);
      if (this.changedSites.has(address)) continue;
      if (!this.callers.get(input.callerId)) continue;
      const live = this.liveSites(input.callerId).get(address);
      if (live && !live.viaFlow) continue;
      if (input.targetId !== null && !this.checkedInputs.has(address)) {
        if (!this.queries.getNodeOutline(input.targetId)) {
          throw new Error('Ruby parameter-flow ordinary target vanished without a changed call outcome');
        }
        this.checkOrdinary!(input);
        this.work.ordinaryOutcomesRead++;
        this.checkedInputs.add(address);
      }
      rows.push({ ...input, viaFlow: false });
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
      this.ordinaryFailures.set(address, rows);
    }
    return rows;
  }
}

/** Ruby's nested class and method lookups include reads performed by its ancestry and initializer helpers. */
function observedContext(context: ResolutionContext, observe: FlowLookupObserver): ResolutionContext {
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
      if (text === null) throw new Error(`Cannot read Ruby parameter-flow input ${file}`);
      observe('file', file);
      return text;
    },
    getFileLines: context.getFileLines && (file => {
      const lines = context.getFileLines!(file);
      if (!lines) throw new Error(`Cannot read Ruby parameter-flow input ${file}`);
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

/** Base sealing and scoped replay evaluate methods against the same ordinary graph boundary. */
export async function planSharedParameterFlows(
  queries: QueryBuilder, context: ResolutionContext, db: SqliteDatabase, scope?: SharedParameterFlowScope,
): Promise<SharedParameterFlowPlan> {
  const flow = queries.parameterFlows;
  const prior = scope?.prior;
  const changed = new Set(scope?.changedFiles.filter(file => detectLanguage(file) === language));
  const work: FlowWork = { partitionsEvaluated: 0, postingRows: 0, writeFilesRead: 0, writeTermsChanged: 0, ordinaryOutcomesRead: 0 };
  const partitions: DerivedPartitionUpdate[] = [];
  const selected = new Set<string>();
  const invalidated = new Set<string>();
  const changedSites = new Set<string>();
  const countDeltas = new Map<string, number>();
  const counts = new Map<string, number>();
  const maybeYield = createYielder();
  const readText = (file: string): string => {
    const text = context.input.readText(file, { maxBytes: MAX_SOURCE_FILE_SIZE_BYTES });
    if (text === null) throw new Error(`Cannot read Ruby parameter-flow input ${file}`);
    return text;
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
    if (detectLanguage(call.filePath) !== language) continue;
    changedSites.add(siteAddress(call));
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
  let checkOrdinary: ((site: FlowInputReceipt) => void) | undefined;
  const calls = new PreFlowCalls(flow, prior, changedSites,
    scope ? site => (checkOrdinary ??= retainedOrdinaryCalls(db))(site) : undefined, work);
  const stats = { typed: 0, calls: 0, moved: 0, added: 0, confirmed: 0, noMethod: 0, dropped: 0, restored: 0,
    abstained: {} as Record<string, number>, ...(scope ? { looked: selected.size } : {}) };
  const plan: SharedParameterFlowPlan['plan'] = { retarget: [], drop: [], restore: [], stats, language, record: '' };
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
      observedContext(context, observe), partition, written, observe, stats, maybeYield, sources);
    const caller = flow.getNodeOutline(partition);
    if (caller?.kind !== 'method' || caller.language !== language) reads.clear();
    partitions.push({ boundary, pass: flowPass, partition, reads: [...reads.values()] });
    const previousInputs = calls.priorInputs('caller', partition);
    if (!previousInputs.length && !decisions.length) continue;
    const previous = new Set(previousInputs.map(input => input.partition));
    const previousSites = new Set(previousInputs.map(({ input }) => siteAddress(input)));
    const live = new Map(calls.liveSites(partition));
    for (const decision of decisions) {
      const address = siteAddress(decision.site);
      const visible = live.get(address);
      if (!visible && !previousSites.has(address)) {
        throw new Error('Ruby parameter-flow input has no live call site or earlier input receipt');
      }
      live.delete(address);
      const receipt = inputUpdate(decision.site, flow);
      if (!previous.delete(receipt.partition)) partitions.push(receipt);
      if (decision.kind === 'drop') {
        if (!visible?.viaFlow || visible.edgeId !== undefined) {
          stats.dropped++;
          plan.drop.push({ edgeId: visible?.edgeId, reference: referenceAt(decision.site) });
        }
      } else if (!visible?.viaFlow || visible.targetId !== decision.resolved.targetNodeId) {
        if (decision.site.targetId === null) stats.added++;
        else stats.moved++;
        plan.retarget.push({ resolved: decision.resolved, edgeId: visible?.edgeId, rowId: visible?.rowId });
      }
    }
    for (const { partition: inputPartition, input } of previousInputs) {
      if (!previous.has(inputPartition)) continue;
      partitions.push(update(inputPass, inputPartition, []));
      const address = siteAddress(input);
      if (caller && !live.has(address) && !changedSites.has(address)) {
        stats.restored++;
        plan.restore.push({ reference: referenceAt(input) });
      }
    }
    for (const site of live.values()) {
      if (!site.viaFlow) continue;
      stats.restored++;
      plan.restore.push({ edgeId: site.edgeId, rowId: site.rowId, reference: referenceAt(site) });
    }
  }
  return { plan, partitions, work };
}
