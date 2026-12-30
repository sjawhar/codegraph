import type { MaybeYield } from '../resolution/cooperative-yield';
import { compareSynthesisPaths } from '../resolution/event-emitter-synthesizer';
import {
  evaluateTierGroup, tierCanPair, tierFileCollector, tierGroup, tierHttpAnchors, TIER_FILE_BOUNDARY, TIER_PASS,
  type TierFact, type TierFileFacts,
} from '../resolution/tier-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { Edge, Node } from '../types';
import type { DerivedRead } from './resolution-dependencies';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import { compareSynthesisProposalOrders, type SynthesisProposal, type SynthesisProposalReplacement } from './synthesis-proposals';

const FACTS = 'callback-tier-facts';
const GROUPS = 'callback-tier-groups';
const FILE_MEMBER = 'tier-fact';
const VALUE = 'tier-value';
const PAIR = 'proposal-pair';
type Key = readonly [kind: string, lookupKey: string];
type Prior = ScopedSynthesisInput['prior'];

export interface TierSynthesisSeal {
  derivedPartitions: readonly DerivedPartitionUpdate[];
  attempts: readonly SynthesisProposal[];
  edges: Edge[];
}

export interface TierSynthesisInput {
  context: ResolutionContext;
  prior: { scopedTier?: boolean; seek: ScopedSynthesisInput['seekProposals'] };
  priorReads: Prior;
  changedFiles: Iterable<string>;
  changedNodes: Iterable<Node>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  activePasses: ReadonlySet<string>;
  tierActive: boolean;
  onYield: MaybeYield;
}

export interface ScopedTierSynthesis {
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: NonNullable<ScopedSynthesisInput['registryUpdates']>;
  settledPasses: string[];
  globalPasses: string[];
  work: { files: number; groups: number; postingRows: number };
}

const key = (kind: string, ...parts: unknown[]): Key => [kind, JSON.stringify(parts)];
const tierFactId = (fact: TierFact): string => JSON.stringify([fact.file, fact.kind, fact.ordinal]);
const pairKey = (edge: Edge): string => JSON.stringify([edge.source, edge.target]);

function* prefixes(text: string): IterableIterator<string> {
  yield '';
  for (let length = 1; length <= text.length; length *= 2) yield text.slice(0, length);
}

function globPrefix(pattern: string): string {
  const literal = pattern.indexOf('*');
  return literal <= 0 ? '' : pattern.slice(0, 2 ** Math.floor(Math.log2(literal)));
}

function httpKeys(kind: string, method: string | null, fact: Extract<TierFact, { kind: 'http' | 'route' }>): Key[] {
  return tierHttpAnchors(fact).map(anchor => key(kind, method, ...anchor));
}

/** Addresses of a site's actual join values. Exact priority and caps are evaluated after the seek. */
function indexes(fact: TierFact): Key[] {
  switch (fact.kind) {
    case 'http': return [...httpKeys('http-site', fact.site.method, fact), ...httpKeys('http-site', null, fact)];
    case 'route': return httpKeys('http-route', fact.site.method, fact);
    case 'queue': return [key('queue-job', fact.site.queue, fact.site.job), key('queue-job-any', fact.site.job),
      key('queue-name', fact.site.queue)];
    case 'consumer': return fact.site.job !== null
      ? [key('consumer-job', fact.site.queue, fact.site.job), key('consumer-job-any', fact.site.job)]
      : [key('consumer-default', fact.site.queue)];
    case 'event': return [key('event-source', fact.site.shape, fact.site.event), ...(fact.site.shape === 'bus'
      ? [...prefixes(fact.site.event)].map(prefix => key('bus-source-prefix', prefix)) : [])];
    case 'handler': return fact.site.kind === 'bus' && fact.site.pattern.includes('*')
      ? [key('bus-handler-prefix', globPrefix(fact.site.pattern))] : [key('event-handler', fact.site.kind, fact.site.pattern)];
  }
}

/** Addresses to seek on the other side, including both queue fallbacks and bus glob prefixes. */
function peerKeys(fact: TierFact): Key[] {
  switch (fact.kind) {
    case 'http': return [...new Set([fact.site.method, 'ALL', 'ANY'])].flatMap(method => httpKeys('http-route', method, fact));
    case 'route': return httpKeys('http-site', fact.site.method === 'ALL' || fact.site.method === 'ANY' ? null : fact.site.method, fact);
    case 'queue': return fact.site.queue === null ? [key('consumer-job-any', fact.site.job)]
      : [key('consumer-job', fact.site.queue, fact.site.job), key('consumer-job', null, fact.site.job),
        key('consumer-default', fact.site.queue)];
    case 'consumer': return fact.site.job !== null
      ? fact.site.queue === null ? [key('queue-job-any', fact.site.job)]
        : [key('queue-job', fact.site.queue, fact.site.job), key('queue-job', null, fact.site.job)]
      : fact.site.queue === null ? [] : [key('queue-name', fact.site.queue)];
    case 'event': return [key('event-handler', fact.site.shape, fact.site.event), ...(fact.site.shape === 'bus'
      ? [...prefixes(fact.site.event)].map(prefix => key('bus-handler-prefix', prefix)) : [])];
    case 'handler': return fact.site.kind === 'bus' && fact.site.pattern.includes('*')
      ? [key('bus-source-prefix', globPrefix(fact.site.pattern))] : [key('event-source', fact.site.kind, fact.site.pattern)];
  }
}

function membership(boundary: string, partition: string, lookupKind: string, lookupKey: string): DerivedRead {
  return { boundary, pass: TIER_PASS, partition, lookupKind, lookupKey, empty: false };
}

function update(boundary: string, partition: string, reads: readonly DerivedRead[]): DerivedPartitionUpdate {
  return { boundary, pass: TIER_PASS, partition, reads };
}

function compareFacts(a: TierFact, b: TierFact): number {
  return compareSynthesisPaths(a.file, b.file) || a.ordinal - b.ordinal;
}

function compareAttempts(a: SynthesisProposal, b: SynthesisProposal): number {
  return compareSynthesisProposalOrders(a.order!, b.order!);
}

class TierInputs {
  readonly updates: DerivedPartitionUpdate[] = [];
  readonly changed: TierFact[] = [];
  readonly groups = new Set<string>();
  readonly work = { files: 0, groups: 0, postingRows: 0 };
  private readonly replaced = new Set<string>();
  private readonly pending = new Map<string, Map<string, TierFact>>();
  private readonly retained = new Map<string, TierFact>();
  private readonly live = new Map<string, TierFact[]>();

  constructor(private readonly prior?: Prior) {}

  *partition(boundary: string, partition: string): IterableIterator<DerivedRead> {
    for (const read of this.prior?.byPartition(boundary, TIER_PASS, partition) ?? []) {
      this.work.postingRows++;
      yield read;
    }
  }

  *readers(kind: string, lookupKey: string): IterableIterator<string> {
    for (const read of this.prior?.byLookup(TIER_FILE_BOUNDARY, TIER_PASS, kind, lookupKey) ?? []) {
      this.work.postingRows++;
      yield read.partition;
    }
  }

  private oldFact(id: string): TierFact {
    const cached = this.retained.get(id);
    if (cached) return cached;
    let fact: TierFact | undefined;
    for (const row of this.partition(FACTS, id)) if (row.lookupKind === VALUE) {
      if (fact) throw new Error('Duplicate tier site in the predecessor receipt');
      fact = JSON.parse(row.lookupKey) as TierFact;
    }
    if (!fact || tierFactId(fact) !== id) throw new Error('Missing tier site in the predecessor receipt');
    this.retained.set(id, fact);
    return fact;
  }

  replaceFile(file: string, current: TierFileFacts): void {
    this.work.files++;
    const old = new Set<string>();
    const previousReads = [...this.partition(TIER_FILE_BOUNDARY, file)];
    for (const row of previousReads) if (row.lookupKind === FILE_MEMBER) old.add(row.lookupKey);
    const fileReads = [...current.reads];
    for (const fact of current.facts) {
      const id = tierFactId(fact);
      const before = old.delete(id) ? this.oldFact(id) : undefined;
      fileReads.push(membership(TIER_FILE_BOUNDARY, file, FILE_MEMBER, id));
      const payload = JSON.stringify(fact);
      if (before && JSON.stringify(before) === payload) continue;
      if (before) this.changed.push(before);
      if (this.prior) this.changed.push(fact);
      this.replaced.add(id);
      const reads = [membership(FACTS, id, VALUE, payload)];
      const group = tierGroup(fact);
      const addresses = indexes(fact);
      if (group !== undefined) {
        this.groups.add(group);
        addresses.push(['source-group', group]);
      }
      for (const [kind, lookupKey] of addresses) {
        reads.push(membership(FACTS, id, kind, lookupKey));
        const address = JSON.stringify([kind, lookupKey]);
        let facts = this.pending.get(address);
        if (!facts) this.pending.set(address, facts = new Map());
        facts.set(id, fact);
      }
      this.updates.push(update(FACTS, id, reads));
    }
    for (const id of old) {
      this.changed.push(this.oldFact(id));
      this.replaced.add(id);
      this.updates.push(update(FACTS, id, []));
    }
    if (fileReads.length || previousReads.length) this.updates.push(update(TIER_FILE_BOUNDARY, file, fileReads));
  }

  seek(keys: Iterable<Key>): TierFact[] {
    const hits = new Map<string, TierFact>();
    for (const [kind, lookupKey] of keys) {
      const address = JSON.stringify([kind, lookupKey]);
      let facts = this.live.get(address);
      if (!facts) {
        facts = [...(this.pending.get(address)?.values() ?? [])];
        for (const row of this.prior?.byLookup(FACTS, TIER_PASS, kind, lookupKey) ?? []) {
          this.work.postingRows++;
          if (!this.replaced.has(row.partition)) facts.push(this.oldFact(row.partition));
        }
        this.live.set(address, facts);
      }
      for (const fact of facts) hits.set(tierFactId(fact), fact);
    }
    return [...hits.values()].sort(compareFacts);
  }

  selectChangedGroups(): void {
    for (const fact of this.changed) {
      const group = tierGroup(fact);
      if (group !== undefined) this.groups.add(group);
      else for (const peer of this.seek(peerKeys(fact))) {
        const peerGroup = tierGroup(peer);
        if (peerGroup !== undefined && tierCanPair(peer, fact)) this.groups.add(peerGroup);
      }
    }
  }

  async settle(onYield: MaybeYield): Promise<SynthesisProposalReplacement[]> {
    const replacements: SynthesisProposalReplacement[] = [];
    for (const partition of this.groups) {
      await onYield();
      this.work.groups++;
      const sources = this.seek([['source-group', partition]]);
      const first = sources[0];
      const targets = first ? this.seek(peerKeys(first)) : [];
      const proposals: SynthesisProposal[] = evaluateTierGroup(sources, targets).map(({ edge, rank, ordinal, priority }) => ({
        pass: TIER_PASS, edge, ordinal, order: { partition, file: rank.file, offset: rank.ordinal, ordinal, priority },
      }));
      this.updates.push(update(GROUPS, partition, proposals.map(({ edge }) => membership(GROUPS, partition, PAIR, pairKey(edge)))));
      replacements.push({ pass: TIER_PASS, partition, proposals });
    }
    return replacements;
  }
}

/** Full sealing uses the same channel evaluator and indexes as a scoped edit. */
export async function captureTierSynthesis(ctx: ResolutionContext, onYield: MaybeYield, active: boolean): Promise<TierSynthesisSeal> {
  const inputs = new TierInputs();
  const collect = tierFileCollector(ctx);
  const routes = new Map<string, Node[]>();
  for (const route of ctx.getNodesByKind('route')) {
    const group = routes.get(route.filePath);
    if (group) group.push(route);
    else routes.set(route.filePath, [route]);
  }
  const files = new Set(active ? ctx.getAllFiles() : []);
  for (const file of routes.keys()) files.add(file);
  for (const file of files) {
    await onYield();
    const local = collect(file, routes.get(file) ?? [], active);
    if (local.facts.length || local.reads.length) inputs.replaceFile(file, local);
  }
  const proposalReplacements = await inputs.settle(onYield);
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const ordered = proposalReplacements.flatMap(replacement => replacement.proposals).sort(compareAttempts);
  for (const { edge } of ordered) {
    const pair = pairKey(edge);
    if (seen.has(pair)) continue;
    seen.add(pair);
    edges.push(edge);
  }
  return { derivedPartitions: inputs.updates, attempts: ordered, edges };
}

export async function planScopedTierSynthesis(input: TierSynthesisInput): Promise<ScopedTierSynthesis> {
  const index = new TierInputs(input.priorReads);
  const result: ScopedTierSynthesis = { derivedPartitions: index.updates, proposalReplacements: [], registryUpdates: [],
    settledPasses: [], globalPasses: [], work: index.work };
  if (!input.prior.scopedTier) return result;
  const files = new Set(input.changedFiles);
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'graph-file') files.add(key);
    for (const reader of index.readers(kind, key)) files.add(reader);
  }
  for (const node of input.changedNodes) if (node.kind === 'route') files.add(node.filePath);
  const collect = tierFileCollector(input.context);
  for (const file of files) {
    await input.onYield();
    const current = collect(file, input.context.getNodesInFile(file), input.tierActive);
    if (current.reads.some(row => row.lookupKind === 'source-order') && !result.globalPasses.length) result.globalPasses.push(TIER_PASS);
    index.replaceFile(file, current);
  }
  index.selectChangedGroups();
  result.proposalReplacements = await index.settle(input.onYield);
  const touched = new Map<string, SynthesisProposal[]>();
  for (const { partition, proposals } of result.proposalReplacements) {
    for (const row of index.partition(GROUPS, partition)) {
      if (row.lookupKind === PAIR && !touched.has(row.lookupKey)) touched.set(row.lookupKey, []);
    }
    for (const proposal of proposals) {
      const pair = pairKey(proposal.edge);
      const entries = touched.get(pair);
      if (entries) entries.push(proposal);
      else touched.set(pair, [proposal]);
    }
  }
  const registryUpdates: Array<{ source: string; target: string; pass: string; proposals: readonly SynthesisProposal[] }> = [];
  for (const [pair, proposals] of touched) {
    await input.onYield();
    const [source, target] = JSON.parse(pair) as [string, string];
    const prior = input.prior.seek(source, target);
    if (!prior) throw new Error('Tier synthesis proposal receipt is unreadable at a changed pair');
    for (const proposal of prior) if (proposal.pass === TIER_PASS) {
      if (!proposal.order) throw new Error('An effective tier proposal has no channel order');
      if (!index.groups.has(proposal.order.partition)) proposals.push(proposal);
    }
    registryUpdates.push({ source, target, pass: TIER_PASS, proposals });
  }
  if (input.activePasses.has(TIER_PASS)) result.settledPasses.push(TIER_PASS);
  return { ...result, registryUpdates };
}
