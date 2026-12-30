import type { QueryBuilder } from '../db/queries';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import type { DerivedRead } from '../shared/resolution-dependencies';
import type { ScopedSynthesisInput, SynthesisPair, SynthesisRegistryDelta } from '../shared/scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReceipt, SynthesisProposalReplacement } from '../shared/synthesis-proposals';
import type { Node } from '../types';
import {
  compareGoImplementsNodes, createGoImplementsEvaluator, goImplementsCohort, isGoImplementsType,
  GO_IMPLEMENTS_COHORTS, GO_IMPLEMENTS_PASS, GO_IMPLEMENTS_TYPES, GO_IMPLEMENTS_UNRESOLVED_EXTENDS,
} from './callback-synthesizer';
import type { MaybeYield } from './cooperative-yield';
import type { ResolutionContext } from './types';

export { GO_IMPLEMENTS_COHORTS };

export interface GoImplementsPartition extends DerivedPartitionUpdate {
  proposals: readonly SynthesisProposal[];
}

interface GoImplementsInput {
  queries: QueryBuilder;
  context: ResolutionContext;
  prior: Pick<SynthesisProposalReceipt, 'seekGoStructural'>;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: readonly string[];
  changedNodes: readonly Node[];
  changedLookups: readonly { kind: string; key: string }[];
  competingPairs: readonly SynthesisPair[];
  activePasses: ReadonlySet<string>;
  onYield: MaybeYield;
}

interface MethodMembership {
  isInterface: boolean;
  methods: Set<string>;
  opaque: Set<string>;
}

function membership(reads: readonly DerivedRead[]): MethodMembership | undefined {
  if (!reads.length) return undefined;
  const methods = new Set<string>();
  const opaque = new Set<string>();
  let isInterface = false;
  for (const { lookupKind, lookupKey } of reads) {
    switch (lookupKind) {
      case 'type': isInterface = lookupKey === 'interface'; break;
      case 'interface-method':
      case 'implementer-method': methods.add(lookupKey); break;
      case 'interface-opaque':
      case 'implementer-opaque': opaque.add(lookupKey); break;
    }
  }
  return { isInterface, methods, opaque };
}

/** Settle implicit implements against the linked graph after Go receiver ownership. */
export async function settleGoImplements(input: GoImplementsInput) {
  const { queries, context, prior, priorReads, onYield } = input;
  const pass = GO_IMPLEMENTS_PASS;
  const derivedPartitions: DerivedPartitionUpdate[] = [];
  const proposalReplacements: SynthesisProposalReplacement[] = [];
  const pairs = new Map<string, SynthesisRegistryDelta>();
  if (!input.activePasses.has(pass)) return { derivedPartitions, proposalReplacements, pairs: [] };
  const ready = [...priorReads.byPartition(GO_IMPLEMENTS_TYPES, pass, '')];
  if (ready.length !== 1 || ready[0]!.lookupKind !== 'format' || ready[0]!.lookupKey !== '1' || ready[0]!.empty) {
    throw new Error('Cannot settle implicit Go implements without a compatible membership receipt');
  }

  const typeIds = new Set<string>();
  const changedAddresses = new Map<string, { kind: string; key: string }>();
  const changed = (kind: string, key: string) => changedAddresses.set(JSON.stringify([kind, key]), { kind, key });
  for (const file of input.changedFiles) if (/\.go$/i.test(file)) changed('source', file);
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'node' || kind === 'outgoing' || kind === 'hierarchy' || kind === 'source' ||
        kind === GO_IMPLEMENTS_UNRESOLVED_EXTENDS) changed(kind, key);
  }
  for (const node of input.changedNodes) {
    if (isGoImplementsType(node)) {
      typeIds.add(node.id);
      changed('node', node.id);
    } else if (node.language === 'go' && node.kind === 'method') {
      changed('node', node.id);
      // A newly extracted method has no old posting. Its linked owner does.
      for (const edge of queries.getIncomingEdges(node.id, ['contains'])) changed('outgoing', JSON.stringify([edge.source, 'contains']));
    }
  }
  for (const { kind, key } of changedAddresses.values()) {
    for (const read of priorReads.byLookup(GO_IMPLEMENTS_TYPES, pass, kind, key)) typeIds.add(read.partition);
    await onYield();
  }

  const previousReads = new Map<string, readonly DerivedRead[]>();
  const replacements = new Map<string, readonly DerivedRead[]>();
  function oldReads(id: string): readonly DerivedRead[] {
    let reads = previousReads.get(id);
    if (!reads) {
      reads = [...priorReads.byPartition(GO_IMPLEMENTS_TYPES, pass, id)];
      previousReads.set(id, reads);
    }
    return reads;
  }

  const previousPostings = new Map<string, Set<string>>();
  const nextPostings = new Map<string, Set<string>>();
  const addedPostings = new Map<string, Set<string>>();
  function members(kind: string, key: string, live: boolean): Set<string> {
    const address = JSON.stringify([kind, key]);
    let old = previousPostings.get(address);
    if (!old) {
      old = new Set();
      for (const row of priorReads.byLookup(GO_IMPLEMENTS_TYPES, pass, kind, key)) old.add(row.partition);
      previousPostings.set(address, old);
    }
    if (!live) return old;
    let next = nextPostings.get(address);
    if (!next) {
      next = new Set(addedPostings.get(address));
      for (const id of old) if (!replacements.has(id)) next.add(id);
      nextPostings.set(address, next);
    }
    return next;
  }

  const evaluator = createGoImplementsEvaluator(queries, context, onYield,
    name => members('true-alias', name, true).size > 0, true);
  const affectedTypes = new Set<string>();
  const changedAliases = new Set<string>();
  for (const id of typeIds) {
    const node = queries.getNodeById(id);
    const reads = isGoImplementsType(node) ? evaluator.typePartition(node).reads : [];
    replacements.set(id, reads);
    derivedPartitions.push({ boundary: GO_IMPLEMENTS_TYPES, pass, partition: id, reads });
    const before = oldReads(id);
    if (before.find(row => row.lookupKind === 'evaluator-input')?.lookupKey !==
        reads.find(row => row.lookupKind === 'evaluator-input')?.lookupKey) affectedTypes.add(id);
    for (const row of before) if (row.lookupKind === 'true-alias') changedAliases.add(row.lookupKey);
    for (const { lookupKind, lookupKey } of reads) {
      if (lookupKind === 'true-alias') changedAliases.add(lookupKey);
      if (lookupKind !== 'true-alias' && lookupKind !== 'signature-word' &&
          lookupKind !== 'interface-method' && lookupKind !== 'interface-opaque' &&
          lookupKind !== 'implementer-method' && lookupKind !== 'implementer-opaque') continue;
      const address = JSON.stringify([lookupKind, lookupKey]);
      let added = addedPostings.get(address);
      if (!added) addedPostings.set(address, added = new Set());
      added.add(id);
    }
    await onYield();
  }

  // A true alias is recognized by bare name across packages. Read the
  // signature users even if the alias itself had no methods or winners.
  for (const name of changedAliases) {
    if ((members('true-alias', name, false).size > 0) === (members('true-alias', name, true).size > 0)) continue;
    for (const id of members('signature-word', name, false)) affectedTypes.add(id);
    for (const id of members('signature-word', name, true)) affectedTypes.add(id);
    await onYield();
  }

  const cohorts = new Set<string>();
  for (const live of [false, true]) {
    const summaries = new Map<string, MethodMembership | undefined>();
    const summary = (id: string) => {
      if (!summaries.has(id)) summaries.set(id, membership((live ? replacements.get(id) : undefined) ?? oldReads(id)));
      return summaries.get(id);
    };
    for (const id of affectedTypes) {
      const have = summary(id);
      if (!have) continue;
      if (have.isInterface) {
        cohorts.add(id);
        continue;
      }
      const reached = new Set<string>();
      for (const name of have.methods) for (const iface of members('interface-method', name, live)) reached.add(iface);
      for (const name of have.opaque) for (const iface of members('interface-opaque', name, live)) reached.add(iface);
      for (const id of reached) {
        const want = summary(id);
        if (!want?.isInterface) throw new Error('Missing Go interface requirements at a membership posting');
        // A nonempty method set can admit the sole covering type even when
        // its opaque external embeddings differ. With no named methods, only
        // candidates with every required opaque embedding can produce edges.
        if (want.methods.size > 0 ? [...want.methods].every(name => have.methods.has(name)) :
          [...want.opaque].every(name => have.opaque.has(name))) cohorts.add(id);
      }
      await onYield();
    }
  }

  const rememberPrevious = (source: string, target: string, key: string) => {
    const beforeProposal = prior.seekGoStructural(source, target)?.find(proposal => proposal.pass === pass);
    if (!beforeProposal) throw new Error('Missing prior implicit Go implements proposal at a membership posting');
    const pair = { source, target, before: beforeProposal.edge, beforeProposal };
    pairs.set(key, pair);
    return pair;
  };
  for (const id of cohorts) {
    for (const row of priorReads.byPartition(GO_IMPLEMENTS_COHORTS, pass, id)) {
      if (row.lookupKind !== 'proposal-pair') continue;
      const [source, target] = JSON.parse(row.lookupKey) as [string, string];
      if (target !== id || typeof source !== 'string') throw new Error('Invalid Go implements proposal pair');
      rememberPrevious(source, target, row.lookupKey);
    }
    const iface = queries.getNodeById(id);
    if (!isGoImplementsType(iface) || iface.kind !== 'interface') {
      derivedPartitions.push({ boundary: GO_IMPLEMENTS_COHORTS, pass, partition: id, reads: [] });
      proposalReplacements.push({ pass, partition: id, proposals: [] });
      continue;
    }
    const want = evaluator.methodNames(id);
    const keys = want.methods.size > 0 ? want.methods : want.opaque;
    const kind = want.methods.size > 0 ? 'implementer-method' : 'implementer-opaque';
    // Start from one necessary key. The evaluator checks the remaining keys
    // and ranks even the candidates that the old cap excluded.
    let anchor: string | undefined;
    for (const key of keys) if (anchor === undefined || key.length > anchor.length) anchor = key;
    const candidates: Node[] = [];
    if (anchor !== undefined) {
      for (const id of members(kind, anchor, true)) {
        const node = queries.getNodeById(id);
        if (!isGoImplementsType(node) || node.kind === 'interface') throw new Error('Missing Go implementer at a membership posting');
        candidates.push(node);
        if ((candidates.length & 63) === 0) await onYield();
      }
    }
    const edges = await evaluator.evaluateInterface(iface, candidates.sort(compareGoImplementsNodes));
    const cohort = goImplementsCohort(iface, edges);
    derivedPartitions.push({ boundary: cohort.boundary, pass, partition: id, reads: cohort.reads });
    proposalReplacements.push({ pass, partition: id, proposals: cohort.proposals });
    for (const proposal of cohort.proposals) {
      const { source, target } = proposal.edge;
      const key = JSON.stringify([source, target]);
      const pair = pairs.get(key) ?? { source, target };
      pairs.set(key, { ...pair, after: proposal.edge, afterProposal: proposal });
    }
    await onYield();
  }
  // An earlier structural attempt can displace a retained proposal even when
  // none of the interface's inputs changed.
  for (const { source, target } of input.competingPairs) {
    const key = JSON.stringify([source, target]);
    if (cohorts.has(target) || pairs.has(key)) continue;
    for (const read of priorReads.byLookup(GO_IMPLEMENTS_COHORTS, pass, 'proposal-pair', key)) {
      if (read.partition !== target) throw new Error('Invalid Go implements proposal partition');
      const pair = rememberPrevious(source, target, key);
      pairs.set(key, { ...pair, after: pair.before, afterProposal: pair.beforeProposal });
    }
    await onYield();
  }
  return { derivedPartitions, proposalReplacements, pairs: [...pairs.values()] };
}
