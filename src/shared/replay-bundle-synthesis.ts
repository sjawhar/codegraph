import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { SYNTH_PASSES } from '../resolution/callback-synthesizer';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { C_FN_PTR_PASS } from '../resolution/c-fnptr-synthesizer';
import { GO_OWNERSHIP_PASS } from '../resolution/go-method-contains-synthesizer';
import { TIER_PASS } from '../resolution/tier-synthesizer';
import { IFACE_OVERRIDE_PASS } from '../resolution/interface-override-synthesis';
import { VUEX_DISPATCH_PASS } from '../resolution/vuex-dispatch-synthesizer';
import { EMITTER_PASS } from '../resolution/event-emitter-synthesizer';
import { DOMAIN_PARTITION, RECEIPT_PARTITION } from '../resolution/synthesis-pass-evaluators';
import { JSX_SYNTHESIS_PASS } from './scoped-jsx-synthesis';
import type { SynthesisWork } from './replay-facts';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import { priorDerivedReads, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import { requireIntact } from './replay-refusals';
import { openPriorSynthesisProposals, type PriorSynthesisProposals } from './replay-synthesis-proposals';
import type { ScopedConstAliasWork } from './scoped-const-alias-synthesis';
import {
  activeSynthesisPasses, activeUnscopedSynthesisPasses, planScopedEmitterSynthesis, planScopedGoOwnership, settleSynthesisPartitioners,
  synthesisActivityReads, synthesisRegistryWinnerProposal, type ScopedEmitterSynthesis, type ScopedGoOwnership, type ScopedSynthesisInput,
  type SynthesisPair, type SynthesisRegistryDelta,
} from './scoped-synthesis';
import { planGoFuncFieldSynthesis, type GoFuncFieldChangedInputs } from './synthesis-dependencies';
import { SYNTHESIS_ADMISSION_BOUNDARY } from './scoped-synthesis-admission';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

export { publishSynthesisProposalReplacements } from './replay-synthesis-proposals';

export type BundleSynthesisPhase = 'goMethodContains' | 'goImplements' | 'registry';
export type SynthesisChangedLookup = Readonly<{ kind: string; key: string }>;

export interface BundleSynthesisStageResult {
  writes: number;
  changedLookups?: Iterable<SynthesisChangedLookup>;
  competingPairs?: Iterable<SynthesisPair>;
}

interface ProviderInputs {
  queries: QueryBuilder;
  context: ResolutionContext;
  prior: PriorSynthesisProposals;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: readonly string[];
  changedNodes: readonly Node[];
  changedLookups: readonly SynthesisChangedLookup[];
  competingPairs: readonly SynthesisPair[];
  activePasses: ReadonlySet<string>;
  onYield: MaybeYield;
}

interface ProviderOutput {
  derivedPartitions: readonly DerivedPartitionUpdate[];
  proposalReplacements: readonly SynthesisProposalReplacement[];
  /** A global read is tracked separately from a missing settlement. */
  globalPasses?: readonly string[];
}

export interface BundleSynthesisInput {
  changedFiles: Iterable<string>;
  changedNodes: Iterable<Node>;
  changedLookups: Iterable<SynthesisChangedLookup>;
  /** Include earlier edge-identity changes, even when all synthesis inputs for the pair stayed equal. */
  competingPairs?: Iterable<SynthesisPair>;
  previousContext: ScopedSynthesisInput['previousContext'];
  previousLanguages: ReadonlySet<string>;
  nextLanguages: ReadonlySet<string>;
  /** Settle SQLite edge identities and advance the stage, even if the pair list is empty. */
  apply(phase: BundleSynthesisPhase, pairs: readonly SynthesisRegistryDelta[]): BundleSynthesisStageResult | Promise<BundleSynthesisStageResult>;
  onYield: MaybeYield;
  settleGoImplements?(input: ProviderInputs): Promise<ProviderOutput & { pairs: readonly SynthesisRegistryDelta[] }>;
  /** Complete changed Go function-field addresses relative to the immutable base, after both structural phases. */
  goFuncFieldChangesFromBase?(input: ProviderInputs): GoFuncFieldChangedInputs | Promise<GoFuncFieldChangedInputs>;
  settleRegistry?(input: ProviderInputs): Promise<ProviderOutput & {
    settledPasses: readonly string[];
    registryUpdates: NonNullable<ScopedSynthesisInput['registryUpdates']>;
    constAliasWork?: BundleSynthesisResult['work']['constAlias'];
  }>;
}

export interface BundleSynthesisResult {
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  writes: number;
  work: {
    priorProposals: PriorSynthesisProposals['work'];
    derivedPostings: { postingRowsRead: number; maskReads: number };
    goOwnership: ScopedGoOwnership['work'];
    emitter: ScopedEmitterSynthesis['work'];
    goFuncFieldReuse: 'not-checked' | 'overlay-replaced' | 'affected' | 'unavailable' | 'unaffected';
    constAlias?: ScopedConstAliasWork;
    synthesis: SynthesisWork;
  };
  unscopedPasses: string[];
  globalPasses: string[];
}

export interface BundleSynthesisPredecessor extends PriorSynthesisProposals {
  /** Null is a proven miss. Undefined is an unproved pair lookup. */
  seekRegistryWinner(source: string, target: string): SynthesisProposal | null | undefined;
}

const registry = SYNTH_PASSES.map(({ name }) => name);
const GO_FUNC_FIELD_PASS = 'goFuncFieldEdges';

/** Undefined means the receipt cannot prove this pair. Null is a proven absence of a registry winner. */
export function openBundleSynthesisPredecessor(
  db: SqliteDatabase, previousContext: ScopedSynthesisInput['previousContext'],
): BundleSynthesisPredecessor | undefined {
  const prior = openPriorSynthesisProposals(db, registry);
  if (!prior) return undefined;
  return {
    ...prior,
    seekRegistryWinner(source: string, target: string) {
      const candidates = prior.seek(source, target);
      return candidates === undefined ? undefined : synthesisRegistryWinnerProposal(candidates, previousContext) ?? null;
    },
  };
}

/** Starts at post-resolution, before the first Go structural pass. */
export async function settleBundleSynthesis(
  db: SqliteDatabase, queries: QueryBuilder, context: ResolutionContext, input: BundleSynthesisInput,
): Promise<BundleSynthesisResult> {
  const prior = openBundleSynthesisPredecessor(db, input.previousContext);
  // Undefined: a proposal receipt format this engine does not read (ruling 136 §5). The
  // seals were proven before this step, and a failed read throws instead.
  requireIntact(prior, 'unproved-synthesis-proposal-receipt');
  const priorReads = priorDerivedReads(db);
  const remaining = new Set(activeUnscopedSynthesisPasses(input.previousLanguages, input.nextLanguages));
  const settled = new Set<string>();
  const activityReads = synthesisActivityReads(db, priorReads);
  const globalPasses = new Set<string>();
  const changedFiles = [...new Set(input.changedFiles)];
  const changedNodes = [...input.changedNodes];
  const changedLookups: SynthesisChangedLookup[] = [];
  const changedAddresses = new Set<string>();
  const competingPairs = new Map<string, SynthesisPair>();
  const derivedPartitions: DerivedPartitionUpdate[] = [];
  const proposalReplacements: SynthesisProposalReplacement[] = [];
  let writes = 0;

  function affect(lookups: Iterable<SynthesisChangedLookup>, pairs: Iterable<SynthesisPair>): void {
    for (const lookup of lookups) {
      const key = JSON.stringify([lookup.kind, lookup.key]);
      if (changedAddresses.has(key)) continue;
      changedAddresses.add(key);
      changedLookups.push(lookup);
    }
    for (const pair of pairs) competingPairs.set(JSON.stringify([pair.source, pair.target]), { source: pair.source, target: pair.target });
  }
  affect(input.changedLookups, input.competingPairs ?? []);

  const providerInputs = (): ProviderInputs => ({
    queries, context, prior, priorReads, changedFiles, changedNodes, changedLookups,
    competingPairs: [...competingPairs.values()], activePasses: new Set(remaining), onYield: input.onYield,
  });

  async function apply(phase: BundleSynthesisPhase, pairs: readonly SynthesisRegistryDelta[]): Promise<void> {
    const result = await input.apply(phase, pairs);
    writes += result.writes;
    affect(result.changedLookups ?? [], result.competingPairs ?? []);
  }

  function record(output: ProviderOutput, passes: ReadonlySet<string>, allowPassiveTierMembership = false): void {
    for (const pass of passes) if (!remaining.has(pass)) throw new Error('Synthesis provider settled an inactive or duplicate pass');
    for (const pass of output.globalPasses ?? []) {
      if (!passes.has(pass)) throw new Error('Synthesis provider reported a global read in a pass it did not settle');
      globalPasses.add(pass);
    }
    for (const partition of output.derivedPartitions) {
      const passAdmission = partition.boundary === SYNTHESIS_ADMISSION_BOUNDARY && registry.includes(partition.pass);
      const passiveProvider = !remaining.has(partition.pass) &&
        (partition.pass === IFACE_OVERRIDE_PASS || partition.pass === JSX_SYNTHESIS_PASS ||
          partition.pass === VUEX_DISPATCH_PASS || partition.pass === C_FN_PTR_PASS ||
          (allowPassiveTierMembership && partition.pass === TIER_PASS));
      if (!passes.has(partition.pass) && !passAdmission && !passiveProvider) {
        throw new Error('Synthesis provider wrote a partition in a pass it did not settle');
      }
      derivedPartitions.push(partition);
    }
    for (const replacement of output.proposalReplacements) {
      if (!passes.has(replacement.pass)) throw new Error('Synthesis provider wrote a proposal in a pass it did not settle');
      proposalReplacements.push(replacement);
    }
    for (const pass of passes) {
      remaining.delete(pass);
      settled.add(pass);
    }
  }

  const ownership = await planScopedGoOwnership(queries, {
    changedNodes, changedLookups, competingPairs: competingPairs.values(), prior: priorReads,
    seekStructuralProposals: prior.seekGoStructural,
  }, input.onYield);
  for (const update of ownership.updates) derivedPartitions.push(update);
  for (const replacement of ownership.proposals) proposalReplacements.push(replacement);
  await apply(GO_OWNERSHIP_PASS, ownership.pairs);

  const goImplements = remaining.has('goImplements') ? await input.settleGoImplements?.(providerInputs()) : undefined;
  if (goImplements) record(goImplements, new Set(['goImplements']));
  await apply('goImplements', goImplements?.pairs ?? []);

  let goFuncFieldReuse: BundleSynthesisResult['work']['goFuncFieldReuse'] = 'not-checked';
  if (remaining.has(GO_FUNC_FIELD_PASS) && input.goFuncFieldChangesFromBase) {
    if (remaining.has('goImplements')) {
      goFuncFieldReuse = 'unavailable';
    } else if (prior.hasReplacement(GO_FUNC_FIELD_PASS)) {
      goFuncFieldReuse = 'overlay-replaced';
    } else {
      const changes = await input.goFuncFieldChangesFromBase(providerInputs());
      goFuncFieldReuse = planGoFuncFieldSynthesis(db, changes).result;
      if (goFuncFieldReuse === 'unaffected') {
        remaining.delete(GO_FUNC_FIELD_PASS);
        settled.add(GO_FUNC_FIELD_PASS);
      }
    }
  }

  // D6 step 2: the touched set as the structural phases left it decides which
  // registry passes must settle; a pass no stored read of which meets the edit
  // keeps its prior proposals and reads.
  const change = { changedFiles, changedNodes, touched: changedLookups };
  const languages = { previous: input.previousLanguages, next: input.nextLanguages };
  const activity = activeSynthesisPasses(activityReads, priorReads, change, languages);
  // D6 step 3: an active pass with a partitioner re-runs only its selected partitions;
  // a settler adapter replaces at least its met partitions.
  const partitioned = await settleSynthesisPartitioners({
    queries, context, prior: priorReads, seekProposals: prior.seek, change, activity, languages, onYield: input.onYield,
  });
  for (const pass of partitioned.globalPasses) globalPasses.add(pass);
  for (const update of partitioned.derivedPartitions) derivedPartitions.push(update);
  for (const replacement of partitioned.proposalReplacements) proposalReplacements.push(replacement);
  for (const pass of partitioned.settledPasses) {
    remaining.delete(pass);
    settled.add(pass);
  }
  const registryOutput = await input.settleRegistry?.(providerInputs());
  let registryUpdates: ScopedSynthesisInput['registryUpdates'] = partitioned.registryUpdates.length ? partitioned.registryUpdates : undefined;
  if (registryOutput) {
    const passes = new Set(registryOutput.settledPasses);
    if (passes.has('goImplements')) throw new Error('Registry synthesis cannot settle the earlier Go interfaces pass');
    const updates = [...registryOutput.registryUpdates];
    if (updates.some(update => !passes.has(update.pass))) throw new Error('Synthesis provider returned a pair in a pass it did not settle');
    // Keep route membership current while both views have the tier pass gated off.
    const passiveTier = prior.scopedTier === true && !remaining.has(TIER_PASS);
    record(registryOutput, passes, passiveTier);
    registryUpdates = [...updates, ...partitioned.registryUpdates];
  }
  const emitter = await planScopedEmitterSynthesis(queries, context, {
    changedFiles, changedLookups, competingPairs: competingPairs.values(), prior: priorReads,
    seekProposals: prior.seek, previousContext: input.previousContext, registryUpdates,
  }, input.onYield);
  for (const update of emitter.updates) derivedPartitions.push(update);
  for (const replacement of emitter.proposals) proposalReplacements.push(replacement);
  if (emitter.work.wholeFileInventoryReaders) globalPasses.add('emitterEdges');
  await apply('registry', emitter.pairs);

  const evaluatedBy = new Map<string, Set<string>>();
  for (const { boundary, pass, partition } of derivedPartitions) {
    if (boundary === SYNTHESIS_ADMISSION_BOUNDARY || partition === RECEIPT_PARTITION || partition === DOMAIN_PARTITION) continue;
    let partitions = evaluatedBy.get(pass);
    if (!partitions) evaluatedBy.set(pass, partitions = new Set());
    partitions.add(partition);
  }
  const synthesis: SynthesisWork = { passes: {}, activitySeeks: activityReads.work.activitySeeks };
  for (const { name } of SYNTH_PASSES) {
    const evaluated = [...evaluatedBy.get(name) ?? []].sort();
    // The emitter selects, then evaluates every selected channel in one call.
    const emitterRan = name === EMITTER_PASS && emitter.work.partitions > 0;
    const scoped = partitioned.work[name];
    synthesis.passes[name] = name === EMITTER_PASS
      ? { active: emitterRan, partitionsSelected: evaluated, partitionsEvaluated: evaluated, evaluatorCalls: Number(emitterRan) }
      : scoped ? { active: true, ...scoped } : {
        // A legacy settler selects its own partitions until it becomes a
        // partitioner (item 6): what it re-captured is what it selected.
        active: activity.get(name)?.active ?? true,
        partitionsSelected: evaluated,
        partitionsEvaluated: evaluated,
        evaluatorCalls: Number(evaluated.length > 0),
      };
  }
  // A pass outside the registry (goImplements) settles by its own provider; a
  // registry pass refuses when it is active by lookup and no provider settled it.
  const unscopedPasses = [...remaining].filter(pass => !registry.includes(pass));
  for (const [pass, { active }] of activity) if (active && pass !== EMITTER_PASS && !settled.has(pass)) unscopedPasses.push(pass);

  return {
    derivedPartitions, proposalReplacements, writes, unscopedPasses, globalPasses: [...globalPasses],
    work: {
      priorProposals: prior.work, derivedPostings: priorReads.work, goOwnership: ownership.work,
      emitter: emitter.work, goFuncFieldReuse, constAlias: registryOutput?.constAliasWork, synthesis,
    },
  };
}
