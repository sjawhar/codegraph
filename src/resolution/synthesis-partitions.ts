/**
 * Shared pieces of the partitioned evaluators of the synthesis passes that had no
 * scoped settler before c3 (INFRA-6812 R9, PR c3, D6 step 3, design 3.5).
 *
 * Each such pass keeps one code path per partition: `evaluateAll` finds every
 * partition of its domain and runs that code on each, and the partitioner runs it
 * on the partitions a scoped sync selects. A pass's domain enumeration is recorded
 * in `DOMAIN_PARTITION` only, narrowed to `language-kind` or `node-kind` reads; the
 * lookups a pass makes only to find which partitions exist (or which members a new
 * partition has) run with no partition active, so no partition records them: a
 * change that can create or join a partition is found by `candidates` from the
 * changed files and nodes instead.
 */
import type { QueryBuilder } from '../db/queries';
import type { Edge } from '../types';
import type { MaybeYield } from './cooperative-yield';
import type { SynthesisEmit, SynthesisProposalEmit, SynthPassEvaluator } from './synthesis-pass-evaluators';
import { SynthesisReads } from './synthesis-reads';
import type { ResolutionContext } from './types';

/**
 * The receipt version of these evaluators. A base stored by the default evaluator
 * (version 1: every read in one whole-run partition) does not open for them, so a
 * scoped sync never reads that partition's name as one of theirs.
 */
export const PARTITIONED_PASS_VERSION = 2;

/** SQLite's BINARY order of two texts (the overlay compares order keys so). */
function binary(a: string, b: string): number {
  return a === b ? 0 : Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** One proposal and its key in the pass's stored order: unique in the pass, the same in every run that proposes it. */
export interface KeyedProposal {
  readonly partition: string;
  readonly edge: Edge;
  /** A path, or the partition's name. */
  readonly file: string;
  readonly offset: number;
  readonly tie: string;
}

/** The tie of a proposal's key: its pair. */
export function pairTie(edge: Edge): string {
  return `${edge.source}>${edge.target}`;
}

/**
 * Emit a run's proposals in their stored order: sorted by (file, offset, tie) as
 * `compareSynthesisProposalOrders` compares them, each with that key as its
 * `order` and its place as its ordinal. The fresh run orders a pass's edges by
 * ordinal and the overlay by the stored key, so both give one edge order, and a
 * scoped run's re-run partitions fall in place among the kept ones. Call once per
 * run, after every partition.
 */
export function emitInOrder(emit: SynthesisEmit, proposals: readonly KeyedProposal[]): void {
  const sorted = [...proposals].sort((a, b) => binary(a.file, b.file) || a.offset - b.offset || binary(a.tie, b.tie));
  sorted.forEach(({ partition, edge, file, offset, tie }, ordinal) => emit({
    partition, source: edge.source, target: edge.target, edge, ordered: true, ordinal,
    order: { partition, file, offset, tie, ordinal: 0 },
  }));
}

/** A collector of a run's edges keyed by (partition, 0, pair), for a pass none of whose pairs two partitions propose. */
export interface KeyedEmitter {
  (partition: string, edge: Edge): void;
  /** Emit the collected edges in their stored order (`emitInOrder`). */
  flush(): void;
}

export function keyedEmitter(emit: SynthesisEmit): KeyedEmitter {
  const proposals: KeyedProposal[] = [];
  const add = (partition: string, edge: Edge) => { proposals.push({ partition, edge, file: partition, offset: 0, tie: pairTie(edge) }); };
  return Object.assign(add, { flush: () => emitInOrder(emit, proposals) });
}

/** A pass's edges with nothing recorded: `evaluateAll`, in ordinal order, as `runSynthPassEvaluator` orders them. */
export async function uncapturedEdges(
  evaluator: SynthPassEvaluator, queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield,
): Promise<Edge[]> {
  const emitted: SynthesisProposalEmit[] = [];
  const reads = new SynthesisReads(evaluator.boundary, evaluator.pass, false);
  await evaluator.evaluateAll({ reads, ctx, queries }, proposal => { emitted.push(proposal); }, onYield);
  // Array sort is stable: equal ordinals keep their emit order.
  return emitted.sort((a, b) => a.ordinal - b.ordinal).map(proposal => proposal.edge);
}

/** The keys of one lookup kind among a partition's stored reads, in stored order, once each. */
export function storedKeys(reads: readonly { kind: string; key: string }[], kind: string): string[] {
  return [...new Set(reads.filter(read => read.kind === kind).map(read => read.key))];
}

/** `onYield`, called through only on every 64th call (`mask` 63). */
export function yieldEvery(onYield: MaybeYield, mask = 63): MaybeYield {
  let calls = 0;
  return () => ((++calls & mask) === 0 ? onYield() : undefined);
}
