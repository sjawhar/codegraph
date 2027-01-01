import type { QueryBuilder } from '../db/queries';
import {
  canScopeReactRenderClass, compareReactRenderClasses, createReactRenderEvaluator,
  REACT_RENDER_BOUNDARY, REACT_RENDER_OWNER, REACT_RENDER_PAIR, REACT_RENDER_PASS,
  type ReactRenderClass, type ReactRenderPartition,
} from '../resolution/react-render-synthesizer';
import type {
  SynthesisChange, SynthesisSettlement, SynthesisSettlerInput, SynthPassSettler,
} from '../resolution/synthesis-pass-evaluators';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { requirePatch } from './replay-patch-proof';
import { parseIntact, requireIntact, requireStable } from './replay-refusals';
import type { DerivedRead } from './resolution-dependencies';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

interface RegistryUpdate {
  source: string;
  target: string;
  pass: string;
  proposals: SynthesisProposal[];
}

/**
 * The classes a change can give a first render that no stored read meets: a
 * changed class, a class that contains a changed method named render, and a class
 * whose contains edges the edit touches. The full name lookup is exact and
 * untruncated for methods, so only these can admit a previously absent partition.
 */
function reactRenderCandidates(change: SynthesisChange, queries: Pick<QueryBuilder, 'getIncomingEdges'>): Set<string> {
  const classes = new Set<string>();
  for (const { kind, key } of change.touched) {
    if (kind !== 'outgoing') continue;
    const address: unknown = JSON.parse(key);
    // This sync builds every outgoing address as JSON of two strings (changedEdgeInputs): a defect check.
    if (!Array.isArray(address) || address.length !== 2 || typeof address[0] !== 'string' || typeof address[1] !== 'string') {
      throw new Error('A changed outgoing lookup is not a node and edge kind pair');
    }
    if (address[1] === 'contains') classes.add(address[0]);
  }
  for (const node of change.changedNodes) {
    if (node.kind === 'class') classes.add(node.id);
    if (node.kind === 'method' && node.name === 'render') {
      for (const { source } of queries.getIncomingEdges(node.id, ['contains'])) classes.add(source);
    }
  }
  return classes;
}

/**
 * The reactRenderEdges settler adapter (C3Lead4's decision): re-evaluate the met
 * class partitions and the candidates, and close the selection over the classes
 * that share a first render method (REACT_RENDER_OWNER): the full pass has one
 * seen-pair set and one cap across those classes. The base capture stays the
 * pass's own (`reactRenderEdges` with capture).
 */
export function reactRenderSettler(maxPerChannel: number): SynthPassSettler {
  return {
    candidates: (change, queries) => reactRenderCandidates(change, queries),
    settle: input => settleReactRender(input, maxPerChannel),
  };
}

async function settleReactRender(input: SynthesisSettlerInput, maxPerChannel: number): Promise<SynthesisSettlement> {
  const { queries, prior: priorReads, onYield } = input;
  const boundary = REACT_RENDER_BOUNDARY;
  const pass = REACT_RENDER_PASS;
  const derivedPartitions: DerivedPartitionUpdate[] = [];
  const proposalReplacements: SynthesisProposalReplacement[] = [];

  const selected = new Set<string>([...input.met.get(boundary) ?? [], ...input.candidates]);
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

  const evaluator = createReactRenderEvaluator(queries, input.context, maxPerChannel, true);
  const current = new Map<string, ReactRenderClass>();
  const previous = new Map<string, DerivedRead[]>();
  // Set iteration visits the classes a shared render owner adds.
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

  function replace(partition: ReactRenderPartition) {
    derivedPartitions.push(partition);
    proposalReplacements.push({ pass, partition: partition.partition, proposals: partition.proposals });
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
  // A selected class with no first render now, and with stored reads, is emptied;
  // a met one always has stored reads, so every met partition is replaced.
  for (const id of previous.keys()) {
    if (!current.has(id)) replace({ boundary, pass, partition: id, reads: [], proposals: [] });
  }
  return { derivedPartitions, proposalReplacements, registryUpdates: [...touched.values()] };
}
