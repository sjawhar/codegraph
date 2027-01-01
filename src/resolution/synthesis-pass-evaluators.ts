/**
 * The per-pass evaluator interface for synthesis (INFRA-6812 R9, PR c3, D6): each
 * `SYNTH_PASSES` entry is evaluated with its reads captured per partition, so a
 * scoped sync decides a pass's activity from the reads an edit meets, not from the
 * languages present, and re-runs only the partitions it selects.
 *
 * The registry (`synthPassEvaluators`) holds one evaluator per `SYNTH_PASSES`
 * entry, in registry order. A pass with an entry in `TAIL_EVALUATORS` (c4) takes
 * that evaluator; a pass that captured its reads before c3 keeps its own capture
 * code and boundaries; every other pass takes the default evaluator, which runs
 * `pass.run` with its reads captured in one partition. At a base build each pass
 * also stores a receipt (its evaluator's version and the boundaries of its reads)
 * and the reads of its gate, in `RECEIPT_PARTITION` under `SYNTH_PASS_BOUNDARY`.
 */
import type { QueryBuilder } from '../db/queries';
import type { SynthesisChangedLookup } from '../shared/replay-bundle-synthesis';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import type { DerivedRead } from '../shared/resolution-dependencies';
import { captureCFnPtrSynthesis } from '../shared/scoped-c-fnptr-synthesis';
import { fieldChannelSynthPassEvaluator } from '../shared/scoped-field-channel-synthesis';
import { reactRenderSettler } from '../shared/scoped-react-render-synthesis';
import { sealGoFuncFieldSynthesis } from '../shared/scoped-go-func-field-synthesis';
import { createInterfaceOverrideCapture, interfaceOverrideSettler } from '../shared/scoped-interface-override';
import { JSX_SYNTHESIS_PASS } from '../shared/scoped-jsx-synthesis';
import { captureTierSynthesis, tierSettler } from '../shared/scoped-tier-synthesis';
import {
  compareSynthesisProposalOrders, type SynthesisProposal, type SynthesisProposalOrder, type SynthesisProposalReplacement,
} from '../shared/synthesis-proposals';
import type { Edge, Node } from '../types';
import { C_FN_PTR_PASS } from './c-fnptr-synthesizer';
import { reactJsxChildEdges, SYNTH_PASSES, type SynthPassDef } from './callback-synthesizer';
import { CONST_ALIAS_PASS, constAliasEdges, constAliasReady } from './const-alias-synthesizer';
import type { MaybeYield } from './cooperative-yield';
import { EMITTER_PASS, eventEmitterEdges, type EventEmitterPartition } from './event-emitter-synthesizer';
import { FIELD_CHANNEL_PASS, MAX_CALLBACKS_PER_CHANNEL } from './field-channel-synthesizer';
import { GoFuncFieldCapture, type GoFuncFieldProof } from './go-func-field-inputs';
import { GO_FUNC_FIELD_PASS } from './go-func-field-synthesizer';
import { IFACE_OVERRIDE_PASS, interfaceOverrideEdges } from './interface-override-synthesis';
import { OBJECT_REGISTRY_PASS, objectRegistryEdges } from './object-registry-synthesizer';
import { REACT_RENDER_PASS, reactRenderEdges } from './react-render-synthesizer';
import { REACT_ROUTER_LINK_PASS, reactRouterLinkEdges } from './react-router-synthesizer';
import { captureQueries } from './synthesis-queries';
import { SynthesisReads } from './synthesis-reads';
import { TAIL_EVALUATORS } from './tail-synthesis/evaluators';
import { TIER_PASS } from './tier-synthesizer';
import type { ResolutionContext } from './types';
import { VUEX_DISPATCH_PASS, vuexDispatchEdges } from './vuex-dispatch-synthesizer';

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
  /**
   * The pass's own stored order for this proposal (a settler's shape: channel,
   * file and offset, priority, tie). Only an ordered emit carries one, and its
   * `partition` is the emit's. When set, it is stored unchanged, at a base build
   * and in a scoped run, and decides the pass's winner at a pair
   * (`compareSynthesisProposalOrders`); when absent, the stored order is
   * `{ partition, file: '', offset: 0, ordinal }`.
   */
  readonly order?: SynthesisProposalOrder;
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
  /** Progress within the pass, a fraction from 0 to 1 (the base build's progress bar). */
  readonly progress?: (fraction: number) => void;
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

/** What a settler adapter settles with (`SynthPassSettler.settle`). */
export interface SynthesisSettlerInput {
  readonly queries: QueryBuilder;
  readonly context: ResolutionContext;
  /** Stored reads before this run, in every boundary: base plus prior overlay, minus what the prior overlay replaced. */
  readonly prior: {
    byLookup(boundary: string, pass: string, kind: string, key: string): Iterable<DerivedRead>;
    byPartition(boundary: string, pass: string, partition: string): Iterable<DerivedRead>;
  };
  /** Effective prior proposals at a pair, in every registry slot (undefined: the pair cannot be read). */
  seekProposals(source: string, target: string): readonly SynthesisProposal[] | undefined;
  readonly change: SynthesisChange;
  /** The languages of the graph before and after the edit (a settler's gate). */
  readonly languages: { readonly previous: ReadonlySet<string>; readonly next: ReadonlySet<string> };
  /**
   * The partitions the shared lookup met, by boundary, never `RECEIPT_PARTITION`
   * or `DOMAIN_PARTITION`. The settler must write a partition update for each
   * (it may write more), or the sync refuses `unsettled-synthesis-partition: <pass>`.
   */
  readonly met: ReadonlyMap<string, ReadonlySet<string>>;
  /** The settler's own `candidates`. */
  readonly candidates: ReadonlySet<string>;
  readonly onYield: MaybeYield;
}

/** What a settler adapter replaces: all of it belongs to its own pass. */
export interface SynthesisSettlement {
  readonly derivedPartitions: readonly DerivedPartitionUpdate[];
  readonly proposalReplacements: readonly SynthesisProposalReplacement[];
  /** The pass's complete proposals at each pair the settlement changes. */
  readonly registryUpdates: readonly { source: string; target: string; pass: string; proposals: readonly SynthesisProposal[] }[];
  /** The settler read something with no key (a whole-project read): the sync refuses `global-synthesis-reads`. */
  readonly globalRead?: boolean;
}

/**
 * A pass whose scoped run keeps its own replacement code (design 3.5, "Existing
 * settlers"; C3Lead4's adapter decision): it grows its selection during
 * evaluation, or evaluates from the stored facts of other partitions, so it is
 * not a `SynthPartitioner`. Its base capture stays its own. The driver decides
 * its activity from the shared lookup, checks its receipt, gives it the met
 * partitions, checks that it replaced each one, and keeps its counters.
 */
export interface SynthPassSettler {
  /**
   * What the change can create or join that no stored read meets (new items):
   * with none, and no met read, the settler is not called.
   */
  candidates(change: SynthesisChange, queries: QueryBuilder, context: ResolutionContext): Iterable<string>;
  settle(input: SynthesisSettlerInput): Promise<SynthesisSettlement>;
}

/**
 * One `SYNTH_PASSES` entry, evaluated with capture. A scoped sync in which the
 * pass is active and that has neither a `partitioner` nor a `settler` refuses
 * with the unchanged reason `unproved-synthesis-passes: <names>`.
 */
export interface SynthPassEvaluator {
  /** The `SYNTH_PASSES` name. */
  readonly pass: string;
  /**
   * The boundary of the reads `evaluateAll` records in `view.reads`. A pass that
   * captured before c3 keeps its own boundaries at a base build; its receipt names
   * every boundary its stored reads use.
   */
  readonly boundary: string;
  /** The receipt version, written in `RECEIPT_PARTITION`. */
  readonly version: number;
  /** Evaluate every partition of the pass's domain (the base build and a fresh run). */
  evaluateAll(view: CapturedView, emit: SynthesisEmit, onYield: MaybeYield): Promise<void>;
  readonly partitioner?: SynthPartitioner;
  /** A settler adapter (never with a `partitioner`). */
  readonly settler?: SynthPassSettler;
}

/** The boundary of every pass's receipt and gate reads, and of the default evaluator's reads. */
export const SYNTH_PASS_BOUNDARY = 'synthesis-pass-v1';
/** The lookup kind of a pass's receipt row in `RECEIPT_PARTITION`; its key is the evaluator's version. */
export const SYNTH_PASS_RECEIPT = 'synthesis-pass-receipt';
/** The lookup kind of a receipt row that names a boundary the pass's stored reads use. */
export const SYNTH_PASS_READ_BOUNDARY = 'synthesis-pass-boundary';
/** The lookup kind of a gate read: key `JSON.stringify([language, 'file'])`, empty when the language is absent. */
export const SYNTH_PASS_GATE_KIND = 'language-kind';
/** The default evaluator's one partition: the whole run of `pass.run`. */
export const WHOLE_RUN_PARTITION = '*';
/** The receipt version of the default evaluator. */
export const DEFAULT_SYNTH_PASS_VERSION = 1;
/** The receipt version of the evaluators of the passes that captured before c3. */
const OWN_CAPTURE_VERSION = 1;

/** A proposal as the base stores it: the edge, and the pass's own order when the pass orders its proposals. */
export type StoredSynthesisProposal = Pick<SynthesisProposal, 'edge' | 'order'>;

/** The reads and proposals one pass leaves for the base seal. */
export interface SynthPassCaptured {
  /** The pass's stored reads, in any boundary; receipt and gate rows are not here. */
  readonly reads: readonly DerivedRead[];
  /** The proposals the base stores for the pass, in ordinal order. */
  readonly proposals: readonly StoredSynthesisProposal[];
}

/** One evaluation of a pass, as the driver (main thread or pool worker) gets it. */
export interface SynthPassRun {
  /** The pass's edges, in the order the registry's first-seen merge takes them. */
  readonly edges: Edge[];
  /** Present when the environment captures. */
  readonly capture?: SynthPassCaptured;
  /** The Go func-field proof, when the environment asks for it. */
  readonly proof?: GoFuncFieldProof;
}

/** One pass's share of a base seal, in registry order. */
export interface SynthPassCapture extends SynthPassCaptured {
  readonly pass: string;
  readonly version: number;
  /** Each language the gate asked, in the order asked, with whether the project has it. */
  readonly gate: readonly (readonly [language: string, present: boolean])[];
}

/** What the driver evaluates a pass with. */
export interface SynthPassEnvironment {
  readonly queries: QueryBuilder;
  readonly ctx: ResolutionContext;
  readonly onYield: MaybeYield;
  /** Capture reads and proposals: a base build that seals synthesis. */
  readonly capture: boolean;
  /** Compute the Go func-field proof, which the base seals with the pass's edges. */
  readonly goProof?: boolean;
  readonly progress?: (fraction: number) => void;
}

/** A pass that captured its reads before c3: its capture code and boundaries, behind the evaluator. */
interface OwnCaptureEvaluator extends SynthPassEvaluator {
  /** A base build with capture: the pass's own capture when its gate holds, its gated-out capture when not. */
  captureBase(env: SynthPassEnvironment, open: boolean): Promise<SynthPassRun>;
}

type OwnCapture = OwnCaptureEvaluator['captureBase'];

function isOwnCapture(evaluator: SynthPassEvaluator): evaluator is OwnCaptureEvaluator {
  return typeof (evaluator as Partial<OwnCaptureEvaluator>).captureBase === 'function';
}

/** `SynthesisReads` that knows its partitions, so the driver can store every partition an evaluator used. */
class EvaluatorReads extends SynthesisReads {
  private readonly names = new Set<string>();

  override inPartition<T>(partition: string, run: () => T): T {
    this.names.add(partition);
    return super.inPartition(partition, run);
  }

  override inPartitionAsync<T>(partition: string, run: () => Promise<T>): Promise<T> {
    this.names.add(partition);
    return super.inPartitionAsync(partition, run);
  }

  all(): DerivedRead[] {
    const reads: DerivedRead[] = [];
    for (const partition of this.names) for (const read of this.reads(partition)) reads.push(read);
    return reads;
  }
}

/**
 * Run a pass's gate with a `has` that records each language it asks, stopping a
 * call at its first present language as `some` does. The result depends only on
 * the languages asked, so those are the gate's reads.
 */
export function recordSynthPassGate(
  pass: Pick<SynthPassDef, 'gate'>, languages: ReadonlySet<string>,
): { open: boolean; asked: Array<[language: string, present: boolean]> } {
  const asked: Array<[string, boolean]> = [];
  const seen = new Set<string>();
  const open = pass.gate((...ls) => {
    for (const language of ls) {
      const present = languages.has(language);
      if (!seen.has(language)) {
        seen.add(language);
        asked.push([language, present]);
      }
      if (present) return true;
    }
    return false;
  });
  return { open, asked };
}

/** The receipt and gate rows of one pass, stored beside its reads. */
export function synthPassReceiptReads(capture: SynthPassCapture): DerivedRead[] {
  const row = (lookupKind: string, lookupKey: string, empty = false): DerivedRead => ({
    boundary: SYNTH_PASS_BOUNDARY, pass: capture.pass, partition: RECEIPT_PARTITION, lookupKind, lookupKey, empty,
  });
  const boundaries = new Set<string>();
  for (const read of capture.reads) if (read.pass === capture.pass) boundaries.add(read.boundary);
  return [
    row(SYNTH_PASS_RECEIPT, String(capture.version)),
    ...[...boundaries].sort().map(boundary => row(SYNTH_PASS_READ_BOUNDARY, boundary)),
    ...capture.gate.map(([language, present]) => row(SYNTH_PASS_GATE_KIND, JSON.stringify([language, 'file']), !present)),
  ];
}

/** A pass's receipt as stored, or undefined when it has none or more than one version. */
export function readSynthPassReceipt(
  prior: { byPartition(boundary: string, pass: string, partition: string): Iterable<DerivedRead> }, pass: string,
): { version: number; boundaries: string[] } | undefined {
  const versions: number[] = [];
  const boundaries: string[] = [];
  for (const read of prior.byPartition(SYNTH_PASS_BOUNDARY, pass, RECEIPT_PARTITION)) {
    if (read.lookupKind === SYNTH_PASS_RECEIPT) versions.push(Number(read.lookupKey));
    else if (read.lookupKind === SYNTH_PASS_READ_BOUNDARY) boundaries.push(read.lookupKey);
  }
  const [version] = versions;
  return versions.length === 1 && Number.isSafeInteger(version) ? { version: version!, boundaries } : undefined;
}

function noCapture(): SynthPassRun {
  return { edges: [], capture: { reads: [], proposals: [] } };
}

function stored({ edge, order }: StoredSynthesisProposal): StoredSynthesisProposal {
  return order ? { edge, order } : { edge };
}

function readsOf(partitions: Iterable<{ readonly reads: readonly DerivedRead[] }>): DerivedRead[] {
  const reads: DerivedRead[] = [];
  for (const partition of partitions) for (const read of partition.reads) reads.push(read);
  return reads;
}

type PartitionCapture = (partition: DerivedPartitionUpdate & { proposals: readonly SynthesisProposal[] }) => void;

/** Run a pass that reports its partitions through a capture callback (the shape the ordered passes share). */
async function capturePartitions(
  evaluate: (capture: PartitionCapture) => Promise<Edge[]>, open: boolean, sortProposals = false,
): Promise<SynthPassRun> {
  const reads: DerivedRead[] = [];
  const proposals: SynthesisProposal[] = [];
  const edges = await evaluate(partition => {
    for (const read of partition.reads) reads.push(read);
    for (const proposal of partition.proposals) proposals.push(proposal);
  });
  if (sortProposals) proposals.sort((a, b) => compareSynthesisProposalOrders(a.order!, b.order!));
  return { edges: open ? edges : [], capture: { reads, proposals: proposals.map(stored) } };
}

let ownCaptureTable: Readonly<Record<string, OwnCapture>> | undefined;

/**
 * The capture code of the passes that stored reads at base build before c3 and
 * are not yet partitioners, by pass name: c3's own evaluators. Built on first use, as every imported name
 * here may still be loading when this module loads (the modules import each other).
 */
export function ownSynthPassCaptures(): Readonly<Record<string, OwnCapture>> {
  return ownCaptureTable ??= Object.freeze({
    [TIER_PASS]: async (env, open) => {
      const tier = await captureTierSynthesis(env.ctx, env.onYield, open);
      return { edges: open ? tier.edges : [], capture: { reads: readsOf(tier.derivedPartitions), proposals: tier.attempts.map(stored) } };
    },
    [EMITTER_PASS]: async (env, open) => {
      if (!open) return noCapture();
      const partitions: EventEmitterPartition[] = [];
      const edges = await eventEmitterEdges(env.queries, env.ctx, env.onYield, partition => partitions.push(partition));
      const proposals: StoredSynthesisProposal[] = [];
      for (const partition of partitions) for (const proposal of partition.proposals) proposals.push(stored(proposal));
      return { edges, capture: { reads: readsOf(partitions), proposals } };
    },
    [REACT_RENDER_PASS]: async (env, open) => open
      ? capturePartitions(capture => reactRenderEdges(env.queries, env.ctx, env.onYield, MAX_CALLBACKS_PER_CHANNEL, capture), open)
      : noCapture(),
    [JSX_SYNTHESIS_PASS]: (env, open) => capturePartitions(capture =>
      reactJsxChildEdges(env.ctx, env.onYield, open ? { capture } : { active: false, capture }), open),
    [IFACE_OVERRIDE_PASS]: async (env, open) => {
      const seal = createInterfaceOverrideCapture(open);
      const edges = await interfaceOverrideEdges(env.queries, env.ctx, env.onYield, seal.capture, open);
      return { edges: open ? edges : [], capture: { reads: readsOf(seal.derivedPartitions), proposals: seal.attempts.map(stored) } };
    },
    [CONST_ALIAS_PASS]: async (env, open) => open
      ? capturePartitions(capture => constAliasEdges(env.queries, env.ctx, env.onYield, capture), open)
      : { edges: [], capture: { reads: readsOf([constAliasReady()]), proposals: [] } },
    [OBJECT_REGISTRY_PASS]: async (env, open) => open
      ? capturePartitions(capture => objectRegistryEdges(env.ctx, env.onYield, capture), open) : noCapture(),
    [VUEX_DISPATCH_PASS]: (env, open) => capturePartitions(capture =>
      vuexDispatchEdges(env.ctx, env.onYield, open ? { capture } : { active: false, capture }), open),
    [C_FN_PTR_PASS]: async (env, open) => {
      const sealed = await captureCFnPtrSynthesis(env.queries, env.ctx, env.onYield, open ? env.progress : undefined, open);
      return { edges: open ? sealed.edges : [], capture: { reads: readsOf(sealed.derivedPartitions), proposals: sealed.attempts.map(stored) } };
    },
    [GO_FUNC_FIELD_PASS]: async (env, open) => {
      const capture = open && env.goProof ? new GoFuncFieldCapture() : undefined;
      const sealed = await sealGoFuncFieldSynthesis(env.queries, env.ctx, env.onYield, MAX_CALLBACKS_PER_CHANNEL, capture);
      const proof = capture?.proof();
      return {
        edges: open ? sealed.edges : [],
        capture: { reads: readsOf(sealed.derivedPartitions), proposals: sealed.attempts.map(stored) },
        ...(proof ? { proof } : {}),
      };
    },
    [REACT_ROUTER_LINK_PASS]: async (env, open) => open
      ? capturePartitions(capture => reactRouterLinkEdges(env.ctx, env.onYield, capture), open) : noCapture(),
  } satisfies Record<string, OwnCapture>);
}

let settlerTable: Readonly<Record<string, SynthPassSettler>> | undefined;

/**
 * The settler adapters of passes that keep their own base capture (an entry of
 * `ownSynthPassCaptures`), by pass name: C3Lead4's adapter decision for the
 * settlers that grow their selection or evaluate from other partitions' stored
 * facts. Built on first use, as the modules it reads may still be loading.
 */
export function ownSynthPassSettlers(): Readonly<Record<string, SynthPassSettler>> {
  return settlerTable ??= Object.freeze({
    [REACT_RENDER_PASS]: reactRenderSettler(MAX_CALLBACKS_PER_CHANNEL),
    [IFACE_OVERRIDE_PASS]: interfaceOverrideSettler(),
    [TIER_PASS]: tierSettler(),
  });
}

let partitionedTable: Readonly<Record<string, SynthPassEvaluator>> | undefined;

/**
 * c3's partitioned evaluators, by pass name: a settler that became its pass's
 * partitioner (design 3.5, "Existing settlers"). The base build stores such a pass
 * as a scoped run stores it (`partitionerCapture`). Built on first use, as the
 * modules it reads may still be loading when this module loads.
 */
export function partitionedSynthPassEvaluators(): Readonly<Record<string, SynthPassEvaluator>> {
  return partitionedTable ??= Object.freeze({
    [FIELD_CHANNEL_PASS]: fieldChannelSynthPassEvaluator(),
  });
}

/** `evaluateAll` of the default evaluator: `pass.run` in `WHOLE_RUN_PARTITION`, proposals unordered in run order. */
function evaluateWholeRun(pass: SynthPassDef): SynthPassEvaluator['evaluateAll'] {
  return async (view, emit, onYield) => {
    const edges = await view.reads.inPartitionAsync(WHOLE_RUN_PARTITION, () => pass.run(view.queries, view.ctx, onYield, view.progress));
    for (const [ordinal, edge] of edges.entries()) {
      emit({ partition: WHOLE_RUN_PARTITION, source: edge.source, target: edge.target, edge, ordered: false, ordinal });
    }
  };
}

/**
 * The default evaluator of a pass: boundary `SYNTH_PASS_BOUNDARY`, version
 * `DEFAULT_SYNTH_PASS_VERSION`, no partitioner. Its reads are the whole run's
 * reads, in `WHOLE_RUN_PARTITION`; its proposals are the run's edges, unordered,
 * with ordinal = run order, as the registry merge has always taken them.
 */
export function defaultSynthPassEvaluator(pass: SynthPassDef): SynthPassEvaluator {
  return { pass: pass.name, boundary: SYNTH_PASS_BOUNDARY, version: DEFAULT_SYNTH_PASS_VERSION, evaluateAll: evaluateWholeRun(pass) };
}

/**
 * One evaluator per pass, in registry order: the `tail` entry for the pass, else
 * its `partitioned` evaluator, else its `own` capture, else the default evaluator.
 * Throws when a pass is named in two of `tail`, `partitioned` and `own`, when one
 * of them names no registry pass, when a `tail` or `partitioned` entry's `pass`
 * is not its key, and when `settlers` names a pass with no own capture. An own
 * capture with an entry in `settlers` carries it as its `settler`.
 */
export function buildSynthPassEvaluators(
  passes: readonly SynthPassDef[],
  own: Readonly<Record<string, OwnCapture>>,
  tail: Readonly<Record<string, SynthPassEvaluator>>,
  partitioned: Readonly<Record<string, SynthPassEvaluator>> = {},
  settlers: Readonly<Record<string, SynthPassSettler>> = {},
): SynthPassEvaluator[] {
  const unowned = Object.keys(settlers).filter(name => !Object.hasOwn(own, name) || Object.hasOwn(tail, name));
  if (unowned.length) throw new Error(`synthesis pass evaluators: settlers for ${unowned.join(', ')}, which have no own capture`);
  const both = Object.keys(tail).filter(name => Object.hasOwn(own, name) || Object.hasOwn(partitioned, name));
  if (both.length) {
    throw new Error(`synthesis pass evaluators: ${both.join(', ')} named both in TAIL_EVALUATORS and in c3's own evaluators`);
  }
  const twice = Object.keys(partitioned).filter(name => Object.hasOwn(own, name));
  if (twice.length) throw new Error(`synthesis pass evaluators: ${twice.join(', ')} named both as a partitioned and as an own capture`);
  const names = new Set(passes.map(pass => pass.name));
  const unknown = [...Object.keys(own), ...Object.keys(tail), ...Object.keys(partitioned)].filter(name => !names.has(name));
  if (unknown.length) throw new Error(`synthesis pass evaluators: ${unknown.join(', ')} not in SYNTH_PASSES`);
  const misnamed = [...Object.entries(tail), ...Object.entries(partitioned)]
    .filter(([name, evaluator]) => evaluator.pass !== name).map(([name]) => name);
  if (misnamed.length) throw new Error(`synthesis pass evaluators: ${misnamed.join(', ')} hold another pass's evaluator`);
  return passes.map(pass => {
    const replacement = Object.hasOwn(tail, pass.name) ? tail[pass.name]
      : Object.hasOwn(partitioned, pass.name) ? partitioned[pass.name] : undefined;
    if (replacement) return replacement;
    const captureBase = Object.hasOwn(own, pass.name) ? own[pass.name] : undefined;
    if (!captureBase) return defaultSynthPassEvaluator(pass);
    const settler = Object.hasOwn(settlers, pass.name) ? settlers[pass.name] : undefined;
    const evaluator: OwnCaptureEvaluator = {
      pass: pass.name, boundary: SYNTH_PASS_BOUNDARY, version: OWN_CAPTURE_VERSION, evaluateAll: evaluateWholeRun(pass), captureBase,
      ...(settler ? { settler } : {}),
    };
    return evaluator;
  });
}

let registry: readonly SynthPassEvaluator[] | undefined;

/**
 * The evaluator registry: one evaluator per `SYNTH_PASSES` entry, in registry
 * order. Built once, on first use (every base build, pool worker and receipt
 * check asks before it evaluates a pass), so a conflict in `TAIL_EVALUATORS`
 * throws before any pass runs. It is not built while this module loads, because
 * the modules it reads import each other and may not have finished loading.
 */
export function synthPassEvaluators(): readonly SynthPassEvaluator[] {
  return registry ??= Object.freeze(buildSynthPassEvaluators(
    SYNTH_PASSES, ownSynthPassCaptures(), TAIL_EVALUATORS, partitionedSynthPassEvaluators(), ownSynthPassSettlers()));
}

/**
 * Evaluate one pass. `open` is its gate's result: a closed pass runs only its
 * gated-out capture (a pass that captured before c3) and otherwise yields nothing.
 */
export async function runSynthPassEvaluator(
  evaluator: SynthPassEvaluator, env: SynthPassEnvironment, open: boolean,
): Promise<SynthPassRun> {
  if (env.capture && isOwnCapture(evaluator)) return evaluator.captureBase(env, open);
  if (!open) return env.capture ? noCapture() : { edges: [] };
  const reads = new EvaluatorReads(evaluator.boundary, evaluator.pass, env.capture);
  // The one call site of the captured QueryBuilder facade. Without capture the
  // pass reads the QueryBuilder itself, so an index that seals nothing pays no proxy.
  const queries = env.capture ? captureQueries(env.queries, reads) : env.queries;
  const view: CapturedView = { reads, ctx: reads.context(env.ctx), queries, progress: env.progress };
  const emitted: SynthesisProposalEmit[] = [];
  await evaluator.evaluateAll(view, proposal => { emitted.push(proposal); }, env.onYield);
  // Array sort is stable: equal ordinals keep their emit order.
  const edges = emitted.sort((a, b) => a.ordinal - b.ordinal).map(proposal => proposal.edge);
  if (!env.capture) return { edges };
  if (evaluator.partitioner) {
    // A partitioned pass stores what a scoped run of its partitions replaces: each
    // proposal ordered by its partition, and one pair read per partition and pair.
    // Loaded here, not at the top: scoped-synthesis reads SYNTH_PASSES while it
    // loads, and callback-synthesizer imports this module before it defines them.
    const { partitionerCapture } = await import('../shared/scoped-synthesis');
    const captured = partitionerCapture(evaluator, emitted, reads.all());
    return { edges, capture: { reads: captured.reads, proposals: captured.proposals.map(stored) } };
  }
  return { edges, capture: { reads: reads.all(), proposals: edges.map(edge => ({ edge })) } };
}
