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
  DOMAIN_PARTITION, readSynthPassReceipt, RECEIPT_PARTITION, SYNTH_PASS_BOUNDARY, SYNTH_PASS_GATE_KIND, synthPassEvaluators,
  type CapturedView, type SynthesisChange, type SynthesisProposalEmit, type SynthesisSelection, type SynthesisSettlerInput,
  type SynthPassEvaluator, type SynthPassSettler,
} from '../resolution/synthesis-pass-evaluators';
import { captureQueries } from '../resolution/synthesis-queries';
import { SynthesisReads } from '../resolution/synthesis-reads';
import type { ResolutionContext } from '../resolution/types';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge, Node } from '../types';
import { priorDerivedReads, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import { requirePatch } from './replay-patch-proof';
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
  meets: (read: DerivedRead) => boolean = () => true,
): { met: boolean; partitions: Set<string> } {
  let met = false;
  const partitions = new Set<string>();
  for (const [kind, keys] of touched) {
    if (!reads.hasLookupKind(of, kind)) continue;
    for (const key of keys) {
      for (const read of reads.byLookup(of, kind, key)) {
        if (!meets(read)) continue;
        const { partition } = read;
        met = true;
        if (partition !== RECEIPT_PARTITION && partition !== DOMAIN_PARTITION) partitions.add(partition);
      }
    }
  }
  return { met, partitions };
}

export interface SynthesisPassActivity {
  /** The settlement must settle the pass: re-run it, or refuse. */
  readonly active: boolean;
  /** The prior holds no current receipt of the pass. */
  readonly unproved: boolean;
  /** The partitions the edit's touched addresses meet, never '' or '#domain'. */
  readonly met: ReadonlySet<string>;
  /** `met` by the boundary of the met reads (a settler adapter must replace each). */
  readonly metIn: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * The language of a pass's gate read, or undefined for any other read: a gate
 * read is a row of kind `SYNTH_PASS_GATE_KIND` with key `JSON[language, 'file']`
 * in `RECEIPT_PARTITION` under `SYNTH_PASS_BOUNDARY` (`synthPassReceiptReads`).
 */
function gateReadLanguage(boundary: string, read: DerivedRead): string | undefined {
  if (boundary !== SYNTH_PASS_BOUNDARY || read.partition !== RECEIPT_PARTITION || read.lookupKind !== SYNTH_PASS_GATE_KIND) {
    return undefined;
  }
  const key: unknown = JSON.parse(read.lookupKey);
  return Array.isArray(key) && key.length === 2 && typeof key[0] === 'string' && key[1] === 'file' ? key[0] : undefined;
}

/**
 * Pass activity by lookup (design 3.2; replaces activity by language). A pass is
 * active when the prior holds no current receipt of it, or when a stored read of it
 * is keyed at a touched address, under `SYNTH_PASS_BOUNDARY` or a boundary its
 * receipt lists. A gate read (`gateReadLanguage`) meets the edit only when its
 * language's presence differs between the two views: the gate's answer depends on
 * nothing else, and every changed file node touches its address. Every other read,
 * a `language-kind` read in a pass's own partition included, meets the edit when
 * its address is touched. A partitioner's `candidates` are the driver's, not this
 * function's.
 */
export function activeSynthesisPasses(
  reads: SynthesisActivityReads, prior: Pick<ScopedSynthesisInput['prior'], 'byPartition'>, change: SynthesisChange,
  languages: { previous: ReadonlySet<string>; next: ReadonlySet<string> },
  evaluators: readonly SynthPassEvaluator[] = synthPassEvaluators(),
): Map<string, SynthesisPassActivity> {
  const touched = touchedByKind(change.touched);
  const meetsIn = (boundary: string) => (read: DerivedRead) => {
    const language = gateReadLanguage(boundary, read);
    return language === undefined || languages.previous.has(language) !== languages.next.has(language);
  };
  const activity = new Map<string, SynthesisPassActivity>();
  for (const { pass, version } of evaluators) {
    const receipt = readSynthPassReceipt(prior, pass);
    if (!receipt || receipt.version !== version) {
      activity.set(pass, { active: true, unproved: true, met: new Set(), metIn: new Map() });
      continue;
    }
    let active = false;
    const met = new Set<string>();
    const metIn = new Map<string, ReadonlySet<string>>();
    for (const boundary of new Set([SYNTH_PASS_BOUNDARY, ...receipt.boundaries])) {
      const found = metSynthesisPartitions(reads, { pass, boundary }, touched, meetsIn(boundary));
      active ||= found.met;
      for (const partition of found.partitions) met.add(partition);
      if (found.partitions.size) metIn.set(boundary, found.partitions);
    }
    activity.set(pass, { active, unproved: false, met, metIn });
  }
  return activity;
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

/**
 * The lookup kind of a partitioned pass's pair row: key `JSON[source, target]`,
 * one row in a partition for each pair the partition proposes. It lets a scoped
 * run find the pairs a partition proposed before, as the emitter's pair rows do.
 * No edit touches this kind, so it never makes a pass active.
 */
export const SYNTH_PASS_PAIR_KIND = 'synthesis-pass-pair';

/**
 * A partitioner's emits as they are stored, the same at a base build and in a
 * scoped run. Each proposal carries its partition in `order`, so replacing a
 * partition masks exactly its stored proposals, and the pass's winner at a pair
 * is its lowest emit ordinal, as the fresh run's sort by ordinal gives it
 * (`compareSynthesisProposals`). An emit that carries its pass's own `order` is
 * stored with that order unchanged, so the pass's winner is decided by it, as the
 * pass's settler stored it. Each partition gets one `SYNTH_PASS_PAIR_KIND`
 * read per pair it proposes, after `reads`. Proposals are in ordinal order (emit
 * order breaks a tie), and `ordinal` is the proposal's place in that order.
 */
export function partitionerCapture(
  of: SynthesisReadsOf, emits: readonly SynthesisProposalEmit[], reads: readonly DerivedRead[],
): { reads: DerivedRead[]; proposals: SynthesisProposal[] } {
  const stored = [...reads];
  const pairs = new Set<string>();
  // A programming error in the evaluator: the base build's capture throws, and
  // c4's capture test (every proposal is ordered, or none is) catches it.
  if (emits.some(emit => emit.ordered !== emits[0]!.ordered)) throw new Error(`Synthesis pass ${of.pass} mixed ordered and unordered proposals`);
  if (emits.some(emit => !emit.order !== !emits[0]!.order)) throw new Error(`Synthesis pass ${of.pass} mixed proposals with and without an order`);
  const sorted = emits.map((emit, i) => ({ emit, i })).sort((a, b) => a.emit.ordinal - b.emit.ordinal || a.i - b.i);
  const proposals = sorted.map(({ emit }, ordinal): SynthesisProposal => {
    const { partition, source, target, edge } = emit;
    if (partition === RECEIPT_PARTITION || partition === DOMAIN_PARTITION) {
      throw new Error(`Synthesis pass ${of.pass} emitted a proposal in a reserved partition`);
    }
    if (source !== edge.source || target !== edge.target) throw new Error(`Synthesis pass ${of.pass} emitted a pair its edge does not hold`);
    if (emit.order && !emit.ordered) throw new Error(`Synthesis pass ${of.pass} emitted an order on an unordered proposal`);
    if (emit.order && emit.order.partition !== partition) throw new Error(`Synthesis pass ${of.pass} emitted an order of another partition`);
    const pair = JSON.stringify([source, target]);
    const address = JSON.stringify([partition, pair]);
    if (!pairs.has(address)) {
      pairs.add(address);
      stored.push({ boundary: of.boundary, pass: of.pass, partition, lookupKind: SYNTH_PASS_PAIR_KIND, lookupKey: pair, empty: false });
    }
    return { pass: of.pass, ordinal, edge, order: emit.order ?? { partition, file: '', offset: 0, ordinal: emit.ordinal } };
  });
  return { reads: stored, proposals };
}

/** A pass's counters in a scoped sync (`ReplayWork.synthesis.passes`, less `active`). */
export interface PartitionedPassWork {
  partitionsSelected: string[];
  partitionsEvaluated: string[];
  evaluatorCalls: number;
}

export interface PartitionedSynthesisInput {
  queries: QueryBuilder;
  context: ResolutionContext;
  prior: ScopedSynthesisInput['prior'];
  /** Effective prior proposals at a pair, in every registry slot (`PriorSynthesisProposals.seek`). */
  seekProposals(source: string, target: string): readonly SynthesisProposal[] | undefined;
  change: SynthesisChange;
  activity: ReadonlyMap<string, SynthesisPassActivity>;
  /** The graph's languages before and after the edit (a settler adapter's gate). */
  languages: SynthesisSettlerInput['languages'];
  /** Passes an earlier provider already settled (the Go function-field reuse route): the driver leaves them. */
  settled?: ReadonlySet<string>;
  onYield: MaybeYield;
}

export interface PartitionedSynthesis {
  /** The passes this driver settled, in registry order. */
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  /** The pass's complete proposals at each pair a replaced partition proposed before or proposes now. */
  registryUpdates: { source: string; target: string; pass: string; proposals: SynthesisProposal[] }[];
  work: Record<string, PartitionedPassWork>;
  /** Settled passes whose settler made a whole-project read (the sync refuses `global-synthesis-reads`). */
  globalPasses: string[];
}

/** `SynthesisReads` with capture on, that lists the partitions an evaluation entered. */
function partitionListingReads(of: SynthesisReadsOf): { reads: SynthesisReads; entered: Set<string> } {
  const reads = new SynthesisReads(of.boundary, of.pass);
  const entered = new Set<string>();
  const inPartition = reads.inPartition.bind(reads);
  const inPartitionAsync = reads.inPartitionAsync.bind(reads);
  reads.inPartition = <T>(partition: string, run: () => T): T => {
    entered.add(partition);
    return inPartition(partition, run);
  };
  reads.inPartitionAsync = <T>(partition: string, run: () => Promise<T>): Promise<T> => {
    entered.add(partition);
    return inPartitionAsync(partition, run);
  };
  return { reads, entered };
}

/**
 * The scoped driver (design 3.5). For each pass with a current receipt and a
 * `partitioner`: selected = the partitions its met reads are in, plus
 * `candidates(change, view)`, minus `RECEIPT_PARTITION` and `DOMAIN_PARTITION`.
 * The pass is settled here when a read of it is met or a candidate remains.
 * With nothing selected the pass is settled and its evaluator is not called.
 * Otherwise `evaluate` runs once over the selection, with capture on, and the
 * driver replaces exactly the selected partitions: their reads (an empty update
 * for a partition that now reads nothing), their proposals, and the pass's
 * registry proposals at every pair those partitions proposed before or propose
 * now. The pass's winner at a pair is its lowest emit ordinal, as in the fresh
 * merge, so an ordered pass gives a proposal the same ordinal in every run that
 * evaluates its partition, or carries its own stable `order`, which is stored
 * unchanged and compared in place of the ordinal. An unordered pass's ordinals
 * are run order, so when it proposes one pair from a re-run partition and from
 * another, the sync refuses with `unordered-synthesis-shared-pair: <pass>`. A
 * read or an emit outside the selection, or a mix of ordered and unordered
 * emits, throws (an evaluator bug). An active pass with no partitioner, or with
 * no current receipt, is not settled here: it refuses with
 * `unproved-synthesis-passes`.
 */
export async function settleSynthesisPartitioners(
  input: PartitionedSynthesisInput, evaluators: readonly SynthPassEvaluator[] = synthPassEvaluators(),
): Promise<PartitionedSynthesis> {
  const result: PartitionedSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [], work: {}, globalPasses: [],
  };
  for (const { pass, boundary, partitioner, settler } of evaluators) {
    if (input.settled?.has(pass)) continue;
    const activity = input.activity.get(pass);
    if (settler && activity && !activity.unproved) {
      await settleByAdapter(input, pass, settler, activity, result);
      continue;
    }
    if (!partitioner || !activity || activity.unproved) continue;
    const of = { pass, boundary };
    const { reads, entered } = partitionListingReads(of);
    const view: CapturedView = { reads, ctx: reads.context(input.context), queries: captureQueries(input.queries, reads) };
    const candidates = new Set(partitioner.candidates(input.change, view));
    candidates.delete(RECEIPT_PARTITION);
    candidates.delete(DOMAIN_PARTITION);
    // Design 3.2 (c): a candidate makes the pass active, as a met read does.
    if (!activity.active && !candidates.size) continue;
    const selected = new Set([...activity.met, ...candidates]);
    const order = [...selected].sort();
    const work: PartitionedPassWork = { partitionsSelected: order, partitionsEvaluated: [], evaluatorCalls: 0 };
    result.work[pass] = work;
    result.settledPasses.push(pass);
    if (!order.length) continue;

    const emits: SynthesisProposalEmit[] = [];
    await partitioner.evaluate(synthesisSelection(input.prior, of, order, input.change), view, emit => { emits.push(emit); }, input.onYield);
    work.evaluatorCalls = 1;
    work.partitionsEvaluated = order;
    const outside = [...entered].filter(partition => !selected.has(partition) && reads.reads(partition).length > 0);
    if (outside.length) throw new Error(`Synthesis pass ${pass} recorded reads outside its selection: ${outside.join(', ')}`);
    if (emits.some(emit => !selected.has(emit.partition))) throw new Error(`Synthesis pass ${pass} emitted outside its selection`);
    const ordered = emits[0]?.ordered;

    const captured = partitionerCapture(of, emits, order.flatMap(partition => reads.reads(partition)));
    const readsOf = new Map(order.map(partition => [partition, [] as DerivedRead[]]));
    for (const read of captured.reads) readsOf.get(read.partition)!.push(read);
    const proposalsOf = new Map(order.map(partition => [partition, [] as SynthesisProposal[]]));
    const next = new Map<string, SynthesisProposal[]>();
    const pairs = new Map<string, Pair>();
    for (const proposal of captured.proposals) {
      proposalsOf.get(proposal.order!.partition)!.push(proposal);
      const key = JSON.stringify([proposal.edge.source, proposal.edge.target]);
      pairs.set(key, [proposal.edge.source, proposal.edge.target]);
      const atPair = next.get(key);
      if (atPair) atPair.push(proposal);
      else next.set(key, [proposal]);
    }
    for (const partition of order) {
      for (const row of input.prior.byPartition(boundary, pass, partition)) {
        if (row.lookupKind === SYNTH_PASS_PAIR_KIND) pairs.set(row.lookupKey, readPair(row.lookupKey));
      }
      result.derivedPartitions.push({ boundary, pass, partition, reads: readsOf.get(partition)! });
      result.proposalReplacements.push({ pass, partition, proposals: proposalsOf.get(partition)! });
    }
    for (const [key, [source, target]] of pairs) {
      const prior = input.seekProposals(source, target);
      if (!prior) throw new Error('Unavailable synthesis proposals for an affected pair');
      const kept = prior.filter(proposal => {
        if (proposal.pass !== pass) return false;
        if (!proposal.order) throw new Error(`A stored proposal of partitioned synthesis pass ${pass} names no partition`);
        return !selected.has(proposal.order.partition);
      });
      // A run-order ordinal ranks nothing outside its own run (risk 7.1): when an
      // unordered pass proposes one pair from a re-run partition and another, the
      // winner cannot be decided here, and the sync falls back.
      requirePatch(!(ordered === false && kept.length && next.has(key)), `unordered-synthesis-shared-pair: ${pass}`);
      result.registryUpdates.push({ source, target, pass, proposals: [...kept, ...next.get(key) ?? []] });
      const pause = input.onYield();
      if (pause) await pause;
    }
  }
  return result;
}

/**
 * The settler adapter's dispatch (C3Lead4's decision): the settler is called when
 * a stored read of its pass meets the edit or its `candidates` name something.
 * It must write a partition update for every met partition (it may grow the
 * selection, never shrink it), else the sync refuses with the typed reason
 * `unsettled-synthesis-partition: <pass>`. Counters: selected = the met
 * partitions plus what it replaced, evaluated = what it replaced.
 */
async function settleByAdapter(
  input: PartitionedSynthesisInput, pass: string, settler: SynthPassSettler, activity: SynthesisPassActivity, result: PartitionedSynthesis,
): Promise<void> {
  const candidates = new Set(settler.candidates(input.change, input.queries, input.context));
  if (!activity.active && !candidates.size) return;
  const settlement = await settler.settle({
    queries: input.queries, context: input.context, prior: input.prior, seekProposals: input.seekProposals, change: input.change,
    languages: input.languages, met: activity.metIn, candidates, onYield: input.onYield,
  });
  const replaced = new Set<string>();
  const evaluated = new Set<string>();
  for (const update of settlement.derivedPartitions) {
    if (update.pass !== pass) throw new Error(`Synthesis settler ${pass} wrote a partition of ${update.pass}`);
    replaced.add(JSON.stringify([update.boundary, update.partition]));
    if (update.partition !== RECEIPT_PARTITION && update.partition !== DOMAIN_PARTITION) evaluated.add(update.partition);
  }
  for (const [boundary, partitions] of activity.metIn) {
    for (const partition of partitions) {
      requirePatch(replaced.has(JSON.stringify([boundary, partition])), `unsettled-synthesis-partition: ${pass}`);
    }
  }
  if (settlement.proposalReplacements.some(replacement => replacement.pass !== pass) ||
      settlement.registryUpdates.some(update => update.pass !== pass || update.proposals.some(proposal => proposal.pass !== pass))) {
    throw new Error(`Synthesis settler ${pass} replaced another pass's proposals`);
  }
  const order = [...evaluated].sort();
  result.work[pass] = {
    partitionsSelected: [...new Set([...activity.met, ...order])].sort(), partitionsEvaluated: order, evaluatorCalls: Number(order.length > 0),
  };
  result.settledPasses.push(pass);
  for (const update of settlement.derivedPartitions) result.derivedPartitions.push(update);
  for (const replacement of settlement.proposalReplacements) result.proposalReplacements.push(replacement);
  for (const { source, target, proposals } of settlement.registryUpdates) {
    result.registryUpdates.push({ source, target, pass, proposals: [...proposals] });
  }
  if (settlement.globalRead) result.globalPasses.push(pass);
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
