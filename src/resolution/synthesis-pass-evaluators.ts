/**
 * The per-pass evaluator interface for synthesis (INFRA-6812 R9, PR c3, D6): each
 * `SYNTH_PASSES` entry is evaluated with its reads captured per partition, so a
 * scoped sync decides a pass's activity from the reads an edit meets, not from the
 * languages present, and re-runs only the partitions it selects.
 *
 * Types and reserved partition names only; the evaluators, the captured view and
 * the drivers that use them come in later commits.
 */
import type { QueryBuilder } from '../db/queries';
import type { SynthesisChangedLookup } from '../shared/replay-bundle-synthesis';
import type { Edge, Node } from '../types';
import type { MaybeYield } from './cooperative-yield';
import type { SynthesisReads } from './synthesis-reads';
import type { ResolutionContext } from './types';

/**
 * The partition that holds a pass's receipt (its `version`) and its gate reads. It
 * holds no proposal, and a scoped sync never selects it for a re-run.
 */
export const RECEIPT_PARTITION = '';

/**
 * The partition that holds a partitioned pass's domain enumeration reads (which
 * files, nodes or keys the pass looks at). It holds no proposal, and a scoped sync
 * never selects it for a re-run: a met domain read is answered by the
 * partitioner's `candidates`.
 */
export const DOMAIN_PARTITION = '#domain';

/** One edge a pass proposes, with the partition whose reads produced it. */
export interface SynthesisProposalEmit {
  /** The partition the edge belongs to: never `RECEIPT_PARTITION` or `DOMAIN_PARTITION`. */
  readonly partition: string;
  /** `edge.source` and `edge.target`: the registry's first-seen pair. */
  readonly source: string;
  readonly target: string;
  readonly edge: Edge;
  /** True when the pass orders its proposals itself; false when the order is the run order. */
  readonly ordered: boolean;
  /** The proposal's position in the pass's order. */
  readonly ordinal: number;
}

export type SynthesisEmit = (proposal: SynthesisProposalEmit) => void;

/**
 * What an evaluator reads through. Every read of `ctx` and `queries` is recorded
 * in `reads`, in the partition that is active when the read is made.
 */
export interface CapturedView {
  readonly reads: SynthesisReads;
  readonly ctx: ResolutionContext;
  /** The captured facade keeps QueryBuilder's shape. */
  readonly queries: QueryBuilder;
}

/** The edit a scoped sync settles, as the synthesis providers already receive it. */
export interface SynthesisChange {
  readonly changedFiles: readonly string[];
  /** The prior and the next row of every changed node (both, when both exist). */
  readonly changedNodes: readonly Node[];
  /** Every lookup address the edit touches. */
  readonly touched: readonly SynthesisChangedLookup[];
}

/** The partitions a scoped sync re-runs for one pass, with what it knows about the edit. */
export interface SynthesisSelection {
  /**
   * The partitions to evaluate: those whose stored reads the edit meets, plus the
   * partitioner's `candidates`. Never holds `RECEIPT_PARTITION` or
   * `DOMAIN_PARTITION`, and is never empty: with no partition selected the
   * evaluator is not called.
   */
  readonly partitions: ReadonlySet<string>;
  /** The edit being settled. */
  readonly change: SynthesisChange;
  /**
   * The stored reads of one partition before this run replaces them: the base's,
   * plus the prior overlay's, minus what the prior overlay replaced. A channel pass
   * finds a channel's site files here (with `change.changedFiles`).
   */
  priorReads(partition: string): readonly SynthesisChangedLookup[];
}

/**
 * A pass that can re-run some of its partitions. `evaluateAll` of the same pass
 * must be `evaluate` over every partition of its domain (the same code), so the
 * scoped result for a partition equals the full run's.
 */
export interface SynthPartitioner {
  /** The partitions the changed files or nodes can create or join, beyond those whose stored reads the edit meets. */
  candidates(change: SynthesisChange, view: CapturedView): Iterable<string>;
  /** Evaluate exactly `selection.partitions`, with capture on, and replace their reads and proposals. */
  evaluate(selection: SynthesisSelection, view: CapturedView, emit: SynthesisEmit, onYield: MaybeYield): Promise<void>;
}

/**
 * One `SYNTH_PASSES` entry, evaluated with capture. A scoped sync in which the
 * pass is active and that has no `partitioner` refuses with the unchanged reason
 * `unproved-synthesis-passes: <names>`.
 */
export interface SynthPassEvaluator {
  /** The `SYNTH_PASSES` name. */
  readonly pass: string;
  /** The derived-read boundary the pass's reads are stored under. */
  readonly boundary: string;
  /** The receipt version, written in `RECEIPT_PARTITION`. */
  readonly version: number;
  /** Evaluate every partition of the pass's domain (the base build and a fresh run). */
  evaluateAll(view: CapturedView, emit: SynthesisEmit, onYield: MaybeYield): Promise<void>;
  readonly partitioner?: SynthPartitioner;
}
