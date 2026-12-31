import type { QueryBuilder } from '../db/queries';
import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  canScopeReactRenderClass, compareReactRenderClasses, createReactRenderEvaluator, reactRenderReceipt,
  REACT_RENDER_BOUNDARY, REACT_RENDER_OWNER, REACT_RENDER_PAIR, REACT_RENDER_PASS,
  type ReactRenderClass, type ReactRenderPartition, type ReactRenderQueries,
} from '../resolution/react-render-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { requirePatch } from './replay-patch-proof';
import { parseIntact, requireIntact, requireStable } from './replay-refusals';
import type { DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

interface ScopedReactRenderInput {
  queries: ReactRenderQueries & Pick<QueryBuilder, 'getFileByPath'>;
  context: Pick<ResolutionContext, 'readFile'>;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: Iterable<string>;
  changedNodes: Iterable<Node>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  activePasses: ReadonlySet<string>;
  onYield: MaybeYield;
  maxPerChannel: number;
}

interface RegistryUpdate {
  source: string;
  target: string;
  pass: string;
  proposals: SynthesisProposal[];
}

interface ScopedReactRenderSynthesis {
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RegistryUpdate[];
}

/** Re-evaluate the classes with changed inputs and the classes that share their first render method. */
export async function planScopedReactRenderSynthesis(input: ScopedReactRenderInput): Promise<ScopedReactRenderSynthesis> {
  const { queries, priorReads, onYield } = input;
  const boundary = REACT_RENDER_BOUNDARY;
  const pass = REACT_RENDER_PASS;
  const result: ScopedReactRenderSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [],
  };
  if (!input.activePasses.has(pass)) return result;
  const receipt = reactRenderReceipt(input.maxPerChannel);
  const [format, extra] = priorReads.byPartition(boundary, pass, receipt.partition);
  requirePatch(format && !extra && format.lookupKind === receipt.lookupKind && format.lookupKey === receipt.lookupKey && !format.empty,
    'unproved-react-render-membership');

  const selected = new Set<string>();
  const lookedUp = new Set<string>();
  function select(kind: string, key: string) {
    const address = JSON.stringify([kind, key]);
    if (lookedUp.has(address)) return;
    lookedUp.add(address);
    for (const read of priorReads.byLookup(boundary, pass, kind, key)) {
      requireIntact(read.partition, 'damaged-synthesis-derived-read');
      selected.add(read.partition);
    }
  }
  for (const file of input.changedFiles) {
    select('source', file);
    const pause = onYield();
    if (pause) await pause;
  }
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' || kind === 'node') select(kind, key);
    if (kind === 'outgoing') {
      const address: unknown = JSON.parse(key);
      // This sync builds every outgoing address as JSON of two strings (changedEdgeInputs): a defect check.
      if (!Array.isArray(address) || address.length !== 2 || typeof address[0] !== 'string' || typeof address[1] !== 'string') {
        throw new Error('A changed outgoing lookup is not a node and edge kind pair');
      }
      if (address[1] === 'contains') selected.add(address[0]);
    }
    const pause = onYield();
    if (pause) await pause;
  }

  // A first render can appear in a previously absent class partition. The
  // full name lookup is exact and untruncated for methods, so only a new
  // class, a changed contains answer, or a newly named render can admit one.
  const renderIds = new Set<string>();
  for (const node of input.changedNodes) {
    if (node.kind === 'class') selected.add(node.id);
    if (node.kind === 'method' && node.name === 'render') renderIds.add(node.id);
  }
  for (const id of renderIds) {
    for (const { source } of queries.getIncomingEdges(id, ['contains'])) selected.add(source);
    const pause = onYield();
    if (pause) await pause;
  }

  const evaluator = createReactRenderEvaluator(queries, input.context, input.maxPerChannel, true);
  const current = new Map<string, ReactRenderClass>();
  const previous = new Map<string, DerivedRead[]>();
  for (const id of selected) {
    const pause = onYield();
    if (pause) await pause;
    const before = [...priorReads.byPartition(boundary, pass, id)];
    if (before.length) previous.set(id, before);
    const owner = queries.getNodeById(id);
    const candidate = owner?.kind === 'class' ? evaluator.readClass(owner) : undefined;
    if (candidate) {
      requirePatch(canScopeReactRenderClass(candidate), `unproved-react-render-pair-encoding: ${id}`);
      current.set(id, candidate);
      select(REACT_RENDER_OWNER, candidate.render.id);
    }
    // A shared render target shares the original pass's seen-pair state. A
    // different winner can change what fits in a later owner's cap.
    for (const read of before) {
      if (read.lookupKind === REACT_RENDER_OWNER) {
        requireIntact(!read.empty && read.lookupKey, 'damaged-synthesis-derived-read');
        select(REACT_RENDER_OWNER, read.lookupKey);
      }
    }
  }

  const touched = new Map<string, RegistryUpdate>();
  function touch(source: string, target: string): RegistryUpdate {
    const key = JSON.stringify([source, target]);
    let pair = touched.get(key);
    if (!pair) {
      pair = { source, target, pass, proposals: [] };
      touched.set(key, pair);
    }
    return pair;
  }

  for (const reads of previous.values()) {
    for (const read of reads) {
      if (read.lookupKind !== REACT_RENDER_PAIR) continue;
      const pair = parseIntact(read.lookupKey, 'damaged-synthesis-derived-read');
      requireIntact(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string' && !read.empty,
        'damaged-synthesis-derived-read');
      touch(pair[0], pair[1]);
    }
  }

  for (const candidate of [...current.values()].sort((a, b) => compareReactRenderClasses(a.owner, b.owner))) {
    const pause = onYield();
    if (pause) await pause;
    const { partition } = evaluator.evaluate(candidate);
    requirePatch(partition, 'missing-react-render-partition');
    for (const read of partition.reads) {
      if (read.lookupKind === 'source' && read.empty) {
        requireStable(!queries.getFileByPath(read.lookupKey), 'unreadable-required-input');
      }
    }
    replace(partition);
    for (const proposal of partition.proposals) touch(proposal.edge.source, proposal.edge.target).proposals.push(proposal);
  }
  for (const id of previous.keys()) {
    if (!current.has(id)) replace({ boundary, pass, partition: id, reads: [], proposals: [] });
  }

  function replace(partition: ReactRenderPartition) {
    result.derivedPartitions.push(partition);
    result.proposalReplacements.push({ pass, partition: partition.partition, proposals: partition.proposals });
  }

  result.registryUpdates = [...touched.values()];
  result.settledPasses.push(pass);
  return result;
}
