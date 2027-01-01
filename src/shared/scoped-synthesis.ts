import type { QueryBuilder } from '../db/queries';
import { admitSynthesisProposal, SYNTH_PASSES } from '../resolution/callback-synthesizer';
import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  EMITTER_BOUNDARY, EMITTER_FILE, EMITTER_PAIR, EMITTER_PASS,
  eventEmitterEdges, eventEmitterLiterals, type EventEmitterPartition,
} from '../resolution/event-emitter-synthesizer';
import {
  GO_OWNERSHIP_BOUNDARY, GO_OWNERSHIP_MEMBER, GO_OWNERSHIP_PASS, goCrossFileMethodContainsEdges, goOwnershipKey,
} from '../resolution/go-method-contains-synthesizer';
import { isManualMockPath } from '../resolution/name-matcher';
import {
  DOMAIN_PARTITION, RECEIPT_PARTITION, type SynthesisChange, type SynthesisSelection,
} from '../resolution/synthesis-pass-evaluators';
import type { ResolutionContext } from '../resolution/types';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge, Node } from '../types';
import { priorDerivedReads } from './replay-derived-dependencies';
import { derivedLookupKindSeek, type DerivedRead } from './resolution-dependencies';
import { compareSynthesisProposalOrders, type SynthesisProposal, type SynthesisProposalReplacement } from './synthesis-proposals';

type Lookup = { kind: string; key: string };
type NodeContext = Pick<ResolutionContext, 'getNodeById'>;
type Pair = [source: string, target: string];
export type SynthesisPair = Readonly<{ source: string; target: string }>;

export interface ScopedSynthesisInput {
  changedFiles: Iterable<string>;
  changedLookups: Iterable<Lookup>;
  /** Earlier graph phases touched an identity at this pair. */
  competingPairs?: Iterable<SynthesisPair>;
  prior: {
    byLookup(boundary: string, pass: string, kind: string, key: string): Iterable<DerivedRead>;
    byPartition(boundary: string, pass: string, partition: string): Iterable<DerivedRead>;
  };
  /** Effective prior proposals, in every registry slot, including losing attempts. */
  seekProposals(source: string, target: string): readonly SynthesisProposal[] | undefined;
  previousContext: NodeContext;
  /** Complete replacement for one other pass at a pair, computed by its evaluator. */
  registryUpdates?: Iterable<{
    source: string; target: string; pass: string; proposals: readonly SynthesisProposal[];
  }>;
}

export interface SynthesisRegistryDelta {
  source: string;
  target: string;
  before?: Edge;
  after?: Edge;
  beforeProposal?: SynthesisProposal;
  afterProposal?: SynthesisProposal;
}

export interface ScopedEmitterSynthesis {
  updates: { boundary: string; pass: string; partition: string; reads: readonly DerivedRead[] }[];
  proposals: SynthesisProposalReplacement[];
  pairs: SynthesisRegistryDelta[];
  work: { partitions: number; files: number; postingRows: number; wholeFileInventoryReaders: number };
}

function readPair(value: string): Pair {
  const pair: unknown = JSON.parse(value);
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
    throw new Error('Invalid derived synthesis proposal pair');
  }
  return [pair[0], pair[1]];
}

const registryOrder = new Map(SYNTH_PASSES.map(({ name }, i) => [name, i]));

/** A pass's stored reads, under the boundary its evaluator stores them. */
export type SynthesisReadsOf = Readonly<{ pass: string; boundary: string }>;

/**
 * The stored reads an activity decision consults (base plus prior overlay, minus
 * replaced partitions), with the seeks it makes counted in `work.activitySeeks`.
 */
export interface SynthesisActivityReads {
  readonly work: { activitySeeks: number };
  /** Whether the base or the prior overlay stores any lookup of this kind for the pass. */
  hasLookupKind(reads: SynthesisReadsOf, kind: string): boolean;
  byLookup(reads: SynthesisReadsOf, kind: string, key: string): Iterable<DerivedRead>;
}

/** Each presence check is one prefix seek per schema; each address is one seek per schema. */
export function synthesisActivityReads(
  db: SqliteDatabase, prior: ScopedSynthesisInput['prior'] = priorDerivedReads(db),
): SynthesisActivityReads {
  const overlay = derivedLookupKindSeek(db, 'prior_overlay');
  const base = derivedLookupKindSeek(db, 'base');
  const work = { activitySeeks: 0 };
  return {
    work,
    hasLookupKind({ pass, boundary }, kind) {
      work.activitySeeks++;
      if (overlay(boundary, pass, kind)) return true;
      work.activitySeeks++;
      return base(boundary, pass, kind);
    },
    byLookup({ pass, boundary }, kind, key) {
      work.activitySeeks += 2;
      return prior.byLookup(boundary, pass, kind, key);
    },
  };
}

/** Group an edit's touched addresses by kind, once per settlement. */
export function touchedByKind(touched: Iterable<Lookup>): ReadonlyMap<string, ReadonlySet<string>> {
  const byKind = new Map<string, Set<string>>();
  for (const { kind, key } of touched) {
    let keys = byKind.get(kind);
    if (!keys) byKind.set(kind, keys = new Set());
    keys.add(key);
  }
  return byKind;
}

/**
 * The stored reads of one pass that the edit touches (design 3.2, decision C): for
 * each touched kind, one presence seek, then the touched addresses of that kind only
 * when the pass stores the kind. `met` says whether any read was touched, in any
 * partition; `partitions` holds the touched partitions, never `RECEIPT_PARTITION` or
 * `DOMAIN_PARTITION`.
 */
export function metSynthesisPartitions(
  reads: SynthesisActivityReads, of: SynthesisReadsOf, touched: ReadonlyMap<string, ReadonlySet<string>>,
): { met: boolean; partitions: Set<string> } {
  let met = false;
  const partitions = new Set<string>();
  for (const [kind, keys] of touched) {
    if (!reads.hasLookupKind(of, kind)) continue;
    for (const key of keys) {
      for (const { partition } of reads.byLookup(of, kind, key)) {
        met = true;
        if (partition !== RECEIPT_PARTITION && partition !== DOMAIN_PARTITION) partitions.add(partition);
      }
    }
  }
  return { met, partitions };
}

/**
 * The selection a partitioner evaluates (`SynthesisSelection`): the selected
 * partitions (never reserved, never empty) and each partition's stored reads before
 * this run, base plus prior overlay minus replaced partitions.
 */
export function synthesisSelection(
  prior: Pick<ScopedSynthesisInput['prior'], 'byPartition'>, of: SynthesisReadsOf,
  partitions: Iterable<string>, change: SynthesisChange,
): SynthesisSelection {
  const selected: ReadonlySet<string> = new Set(partitions);
  if (selected.has(RECEIPT_PARTITION) || selected.has(DOMAIN_PARTITION)) {
    throw new Error('A synthesis selection cannot hold a reserved partition');
  }
  if (!selected.size) throw new Error('A synthesis selection holds at least one partition');
  const stored = new Map<string, readonly Lookup[]>();
  return {
    partitions: selected,
    change,
    priorReads(partition) {
      let reads = stored.get(partition);
      if (!reads) {
        reads = Array.from(prior.byPartition(of.boundary, of.pass, partition),
          ({ lookupKind, lookupKey }) => ({ kind: lookupKind, key: lookupKey }));
        stored.set(partition, reads);
      }
      return reads;
    },
  };
}

/** A pass gated out in both views has no proposals to carry or produce. */
export function activeUnscopedSynthesisPasses(
  before: ReadonlySet<string>, after: ReadonlySet<string>,
): string[] {
  const active = SYNTH_PASSES.filter(pass => pass.name !== EMITTER_PASS &&
    (pass.gate((...languages) => languages.some(language => before.has(language))) ||
     pass.gate((...languages) => languages.some(language => after.has(language))))).map(pass => pass.name);
  if (before.has('go') || after.has('go')) active.unshift('goImplements');
  return active;
}

/** Registry order precedes the channel's first emit, then the pair's first site. */
export function compareSynthesisProposals(a: SynthesisProposal, b: SynthesisProposal): number {
  const aPass = registryOrder.get(a.pass);
  const bPass = registryOrder.get(b.pass);
  if (aPass === undefined || bPass === undefined) throw new Error('Unknown synthesis proposal pass');
  if (aPass !== bPass) return aPass - bPass;
  if (a.order && b.order) {
    return compareSynthesisProposalOrders(a.order, b.order);
  }
  if (a.order || b.order) throw new Error('Mixed scoped and unscoped proposals in a synthesis pass');
  return a.ordinal - b.ordinal;
}

export function synthesisRegistryWinnerProposal(proposals: readonly SynthesisProposal[], ctx: NodeContext): SynthesisProposal | undefined {
  let first: SynthesisProposal | undefined;
  for (const proposal of proposals) {
    if (!first || compareSynthesisProposals(proposal, first) < 0) first = proposal;
  }
  if (!first) return undefined;
  const target = ctx.getNodeById?.(first.edge.target);
  if (admitSynthesisProposal(first.edge, () => target != null && isManualMockPath(target.filePath), ctx)) return first;
  return undefined;
}

export function synthesisRegistryWinner(proposals: readonly SynthesisProposal[], ctx: NodeContext): Edge | undefined {
  return synthesisRegistryWinnerProposal(proposals, ctx)?.edge;
}

/** Rebuild only an event's old and new member files. The caller supplies pre-callback graph views. */
export async function planScopedEmitterSynthesis(
  queries: QueryBuilder, ctx: ResolutionContext, input: ScopedSynthesisInput, onYield: MaybeYield,
): Promise<ScopedEmitterSynthesis> {
  const work = { partitions: 0, files: 0, postingRows: 0, wholeFileInventoryReaders: 0 };
  const selected = new Set<string>();
  const touchedLookups = new Set<string>();
  const select = (kind: string, key: string): void => {
    const address = JSON.stringify([kind, key]);
    if (touchedLookups.has(address)) return;
    touchedLookups.add(address);
    for (const read of input.prior.byLookup(EMITTER_BOUNDARY, EMITTER_PASS, kind, key)) {
      work.postingRows++;
      selected.add(read.partition);
    }
  };
  for (const { kind, key } of input.changedLookups) select(kind, key);

  const files = new Map<string, Set<string>>();
  for (const file of new Set(input.changedFiles)) {
    await onYield();
    work.files++;
    select(EMITTER_FILE, file);
    select('source', file);
    select('graph-file', file);
    const text = ctx.isIndexedFile?.(file) === false ? null : ctx.readFile(file);
    if (text === null) continue;
    const events = eventEmitterLiterals(text);
    if (events.size === 0) continue;
    files.set(file, events);
    for (const event of events) selected.add(event);
  }

  const evaluated = new Map<string, EventEmitterPartition>();
  const touchedPairs = new Map<string, Pair>();
  for (const { source, target } of input.competingPairs ?? []) touchedPairs.set(JSON.stringify([source, target]), [source, target]);
  for (const partition of selected) {
    await onYield();
    evaluated.set(partition, { partition, reads: [], proposals: [] });
    for (const row of input.prior.byPartition(EMITTER_BOUNDARY, EMITTER_PASS, partition)) {
      work.postingRows++;
      if (row.lookupKind === EMITTER_PAIR) touchedPairs.set(row.lookupKey, readPair(row.lookupKey));
      if (row.lookupKind !== EMITTER_FILE || ctx.isIndexedFile?.(row.lookupKey) === false) continue;
      let events = files.get(row.lookupKey);
      if (!events) files.set(row.lookupKey, events = new Set());
      events.add(partition);
    }
  }
  work.partitions = selected.size;
  work.files += files.size;
  // No selected channel and no file with a channel literal: nothing to re-run (design 3.5, "Refusal").
  if (selected.size > 0 || files.size > 0) {
    await eventEmitterEdges(queries, ctx, onYield, partition => evaluated.set(partition.partition, partition), files);
  }

  const updates: ScopedEmitterSynthesis['updates'] = [];
  const proposals: ScopedEmitterSynthesis['proposals'] = [];
  const nextByPair = new Map<string, SynthesisProposal[]>();
  for (const { partition, reads, proposals: edges } of evaluated.values()) {
    if (reads.some(read => read.lookupKind === 'source-order')) work.wholeFileInventoryReaders++;
    updates.push({ boundary: EMITTER_BOUNDARY, pass: EMITTER_PASS, partition, reads });
    const replacement: SynthesisProposal[] = [];
    for (const { edge, order } of edges) {
      const { source, target } = edge;
      const key = JSON.stringify([source, target]);
      const proposal = { pass: EMITTER_PASS, ordinal: order.ordinal, edge, order };
      replacement.push(proposal);
      touchedPairs.set(key, [source, target]);
      const pair = nextByPair.get(key);
      if (pair) pair.push(proposal);
      else nextByPair.set(key, [proposal]);
    }
    proposals.push({ pass: EMITTER_PASS, partition, proposals: replacement });
  }
  const replaced = new Map<string, Set<string>>();
  for (const { source, target, pass, proposals } of input.registryUpdates ?? []) {
    if (pass === EMITTER_PASS || !registryOrder.has(pass) ||
        proposals.some(proposal => proposal.pass !== pass || proposal.edge.source !== source || proposal.edge.target !== target)) {
      throw new Error('Invalid synthesis registry replacement');
    }
    const key = JSON.stringify([source, target]);
    let passes = replaced.get(key);
    if (!passes) replaced.set(key, passes = new Set());
    if (passes.has(pass)) throw new Error('Duplicate synthesis registry replacement');
    passes.add(pass);
    touchedPairs.set(key, [source, target]);
    let next = nextByPair.get(key);
    if (!next) nextByPair.set(key, next = []);
    for (const proposal of proposals) next.push(proposal);
  }
  const pairs: SynthesisRegistryDelta[] = [];
  for (const [key, [source, target]] of touchedPairs) {
    const prior = input.seekProposals(source, target);
    if (!prior) throw new Error('Unavailable synthesis proposals for an affected pair');
    const next = prior.filter(proposal => {
      if (proposal.pass !== EMITTER_PASS) return !replaced.get(key)?.has(proposal.pass);
      if (!proposal.order) throw new Error('Emitter proposal lacks channel order');
      return !selected.has(proposal.order.partition);
    });
    for (const proposal of nextByPair.get(key) ?? []) next.push(proposal);
    const beforeProposal = synthesisRegistryWinnerProposal(prior, input.previousContext);
    const afterProposal = synthesisRegistryWinnerProposal(next, ctx);
    pairs.push({ source, target, before: beforeProposal?.edge, after: afterProposal?.edge, beforeProposal, afterProposal });
    await onYield();
  }
  return { updates, proposals, pairs, work };
}

export interface ScopedGoOwnershipInput {
  /** Both sides of changed bundles. Removed receivers can expose another declaration. */
  changedNodes: Iterable<Node>;
  changedLookups: Iterable<Lookup>;
  competingPairs?: Iterable<SynthesisPair>;
  prior: ScopedSynthesisInput['prior'];
  seekStructuralProposals(source: string, target: string): readonly SynthesisProposal[] | undefined;
}

export interface ScopedGoOwnership {
  updates: ScopedEmitterSynthesis['updates'];
  proposals: SynthesisProposalReplacement[];
  pairs: SynthesisRegistryDelta[];
  work: { partitions: number; members: number; postingRows: number };
}

/** Plan ownership on a view that excludes old Go structural and registry additions. */
export async function planScopedGoOwnership(
  queries: QueryBuilder, input: ScopedGoOwnershipInput, onYield: MaybeYield,
): Promise<ScopedGoOwnership> {
  const scope = new Map<string, Set<string>>();
  const members = (partition: string) => {
    let ids = scope.get(partition);
    if (!ids) scope.set(partition, ids = new Set());
    return ids;
  };
  const work = { partitions: 0, members: 0, postingRows: 0 };
  for (const node of input.changedNodes) {
    const partition = goOwnershipKey(node);
    if (partition !== undefined) members(partition).add(node.id);
  }
  for (const { kind, key } of input.changedLookups) {
    for (const { partition } of input.prior.byLookup(GO_OWNERSHIP_BOUNDARY, GO_OWNERSHIP_PASS, kind, key)) {
      work.postingRows++;
      members(partition);
    }
  }
  const pairs = new Map<string, SynthesisRegistryDelta>();
  const proposals: SynthesisProposalReplacement[] = [];
  for (const [partition, ids] of scope) {
    for (const row of input.prior.byPartition(GO_OWNERSHIP_BOUNDARY, GO_OWNERSHIP_PASS, partition)) {
      work.postingRows++;
      if (row.lookupKind === GO_OWNERSHIP_MEMBER) ids.add(row.lookupKey);
      if (row.lookupKind !== EMITTER_PAIR) continue;
      const [source, target] = readPair(row.lookupKey);
      const prior = input.seekStructuralProposals(source, target);
      const beforeProposal = prior?.find(candidate => candidate.pass === GO_OWNERSHIP_PASS);
      if (!beforeProposal) throw new Error('Unavailable prior Go method ownership proposal');
      pairs.set(row.lookupKey, { source, target, before: beforeProposal.edge, beforeProposal });
    }
    work.members += ids.size;
    await onYield();
  }
  work.partitions = scope.size;
  for (const { source, target } of input.competingPairs ?? []) {
    const key = JSON.stringify([source, target]);
    if (pairs.has(key)) continue;
    const prior = input.seekStructuralProposals(source, target);
    if (!prior) throw new Error('Unavailable prior structural candidates at a competing edge');
    const retained = prior.find(candidate => candidate.pass === GO_OWNERSHIP_PASS);
    if (retained) pairs.set(key, { source, target, before: retained.edge, after: retained.edge, beforeProposal: retained, afterProposal: retained });
  }
  const updates: ScopedGoOwnership['updates'] = [];
  await goCrossFileMethodContainsEdges(queries, onYield, ({ partition, reads, edges }) => {
    updates.push({ boundary: GO_OWNERSHIP_BOUNDARY, pass: GO_OWNERSHIP_PASS, partition, reads });
    const replacement: SynthesisProposal[] = [];
    for (const edge of edges) {
      const { source, target } = edge;
      const key = JSON.stringify([source, target]);
      const method = queries.getNodeById(target);
      if (!method || edge.line === undefined) throw new Error('Missing Go method position for a synthesized owner');
      const afterProposal: SynthesisProposal = {
        pass: GO_OWNERSHIP_PASS, ordinal: 0, edge, order: { partition, file: method.filePath, offset: edge.line, ordinal: 0 },
      };
      replacement.push(afterProposal);
      const prior = pairs.get(key);
      if (prior) {
        prior.after = edge;
        prior.afterProposal = afterProposal;
      } else {
        pairs.set(key, { source, target, after: edge, afterProposal });
      }
    }
    proposals.push({ pass: GO_OWNERSHIP_PASS, partition, proposals: replacement });
  }, scope);
  return { updates, proposals, pairs: [...pairs.values()], work };
}
