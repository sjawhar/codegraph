import type { QueryBuilder } from '../db/queries';
import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  captureInterfaceOverrideOwner, compareInterfaceOverrideOwners, createInterfaceOverrideEvaluator,
  IFACE_OVERRIDE_CONTENDER, IFACE_OVERRIDE_PASS, isInterfaceOverrideOwner, settleInterfaceOverrideOwners,
  type InterfaceOverrideCapture, type InterfaceOverrideOwner,
} from '../resolution/interface-override-synthesis';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

const BOUNDARY = 'callback-after-go-implements';
const FORMAT = 'interface-override-v1';
const OWNER_WITH_CONTENDERS = 'owner-with-contenders';
const WINNER_PAIR = 'proposal-pair';

interface RegistryUpdate {
  source: string;
  target: string;
  pass: string;
  proposals: readonly SynthesisProposal[];
}

export interface ScopedInterfaceOverrideInput {
  queries: QueryBuilder;
  context: ResolutionContext;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: Iterable<string>;
  changedNodes: Iterable<Node>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  activePasses: ReadonlySet<string>;
  ifaceActive: boolean;
  onYield: MaybeYield;
}

export interface ScopedInterfaceOverride {
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RegistryUpdate[];
  settledPasses: string[];
  work: { owners: number; contenderKeys: number; postingRows: number };
}

function membership(partition: string, lookupKind: string, lookupKey: string, empty = false): DerivedRead {
  return { boundary: BOUNDARY, pass: IFACE_OVERRIDE_PASS, partition, lookupKind, lookupKey, empty };
}

function update(partition: string, reads: readonly DerivedRead[]): DerivedPartitionUpdate {
  return { boundary: BOUNDARY, pass: IFACE_OVERRIDE_PASS, partition, reads };
}

function readyPartition(active: boolean): DerivedPartitionUpdate {
  return update('', [membership('', FORMAT, active ? 'active' : 'inactive')]);
}

function collectInterfaceOverrideCapture(attempts?: SynthesisProposal[]) {
  const derivedPartitions: DerivedPartitionUpdate[] = [];
  const byOwner = new Map<string, DerivedRead[]>();
  const capture: InterfaceOverrideCapture = {
    owner(id, reads) {
      const rows = reads.map(({ kind, key, empty }) => membership(id, kind, key, empty));
      if (reads.some(read => read.kind === IFACE_OVERRIDE_CONTENDER)) rows.push(membership(id, OWNER_WITH_CONTENDERS, ''));
      byOwner.set(id, rows);
      derivedPartitions.push(update(id, rows));
    },
    proposal(proposal) {
      attempts?.push(proposal);
      const { source, target } = proposal.edge;
      const { partition } = proposal.order;
      byOwner.get(partition)!.push(membership(partition, WINNER_PAIR, JSON.stringify([source, target])));
    },
  };
  return { capture, derivedPartitions };
}

/** The empty ready partition key is outside the node ID space, even when there are no contenders. */
export function createInterfaceOverrideCapture(active: boolean) {
  const attempts: SynthesisProposal[] = [];
  const captured = collectInterfaceOverrideCapture(attempts);
  captured.derivedPartitions.push(readyPartition(active));
  return { ...captured, attempts };
}

/** Select read changes, then close over both generations of pair competitors before spending any cap. */
export async function planScopedInterfaceOverride(input: ScopedInterfaceOverrideInput): Promise<ScopedInterfaceOverride> {
  const { queries, context, priorReads, onYield, ifaceActive } = input;
  const { capture, derivedPartitions } = collectInterfaceOverrideCapture();
  const work = { owners: 0, contenderKeys: 0, postingRows: 0 };
  function* partition(id: string): IterableIterator<DerivedRead> {
    for (const read of priorReads.byPartition(BOUNDARY, IFACE_OVERRIDE_PASS, id)) {
      work.postingRows++;
      yield read;
    }
  }
  const ready = [...partition('')];
  if (ready.length !== 1 || ready[0]!.lookupKind !== FORMAT || ready[0]!.empty ||
      (ready[0]!.lookupKey !== 'active' && ready[0]!.lookupKey !== 'inactive')) {
    throw new Error('Cannot settle interface overrides without a compatible contender receipt');
  }
  const wasActive = ready[0]!.lookupKey === 'active';
  const activePass = input.activePasses.has(IFACE_OVERRIDE_PASS);
  if (activePass !== (wasActive || ifaceActive)) throw new Error('Interface override gate disagrees with the synthesis stage');
  if (input.activePasses.has('goImplements')) throw new Error('Cannot settle interface overrides before implicit Go implements');

  const selected = new Set<string>();
  const lookedUp = new Set<string>();
  function select(kind: string, key: string): void {
    const address = JSON.stringify([kind, key]);
    if (lookedUp.has(address)) return;
    lookedUp.add(address);
    for (const read of priorReads.byLookup(BOUNDARY, IFACE_OVERRIDE_PASS, kind, key)) {
      work.postingRows++;
      selected.add(read.partition);
    }
    if (kind === IFACE_OVERRIDE_CONTENDER) work.contenderKeys++;
  }

  for (const node of input.changedNodes) if (isInterfaceOverrideOwner(node)) selected.add(node.id);
  for (const file of input.changedFiles) select('source', file);
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' || kind === 'graph-file' || kind === 'node' || kind === 'name') select(kind, key);
    if (kind === 'outgoing') {
      const [, edgeKind] = JSON.parse(key) as [string, string];
      if (edgeKind === 'contains' || edgeKind === 'extends' || edgeKind === 'implements') select(kind, key);
    }
  }
  if (wasActive !== ifaceActive) {
    select(OWNER_WITH_CONTENDERS, '');
    derivedPartitions.push(readyPartition(ifaceActive));
  }

  const evaluate = createInterfaceOverrideEvaluator(queries, context, true);
  const owners: InterfaceOverrideOwner[] = [];
  const touched = new Map<string, SynthesisProposal[]>();
  const proposalReplacements: SynthesisProposalReplacement[] = [];
  const replacements = new Map<string, SynthesisProposal[]>();
  const scopedCapture: InterfaceOverrideCapture = {
    owner(id, reads) {
      capture.owner(id, reads);
      if (activePass) for (const read of reads) if (read.kind === IFACE_OVERRIDE_CONTENDER) select(read.kind, read.key);
    },
    proposal(proposal) {
      capture.proposal(proposal);
      replacements.get(proposal.order.partition)!.push(proposal);
      const key = JSON.stringify([proposal.edge.source, proposal.edge.target]);
      touched.set(key, [proposal]);
    },
  };

  // Set iteration visits owners added by an old or a newly discovered contender.
  for (const id of selected) {
    if (activePass) {
      const proposals: SynthesisProposal[] = [];
      replacements.set(id, proposals);
      proposalReplacements.push({ pass: IFACE_OVERRIDE_PASS, partition: id, proposals });
      for (const read of partition(id)) {
        if (read.lookupKind === IFACE_OVERRIDE_CONTENDER) select(read.lookupKind, read.lookupKey);
        if (read.lookupKind === WINNER_PAIR) touched.set(read.lookupKey, []);
      }
    }
    const node = queries.getNodeById(id);
    if (node && isInterfaceOverrideOwner(node)) {
      const owner = captureInterfaceOverrideOwner(evaluate, node, scopedCapture);
      if (ifaceActive) owners.push(owner);
    } else derivedPartitions.push(update(id, []));
    work.owners++;
    await onYield();
  }
  if (ifaceActive) {
    owners.sort((a, b) => compareInterfaceOverrideOwners(a.node, b.node));
    await settleInterfaceOverrideOwners(owners, onYield, true, scopedCapture);
  }

  const registryUpdates: RegistryUpdate[] = [];
  for (const [key, proposals] of touched) {
    const [source, target] = JSON.parse(key) as [string, string];
    registryUpdates.push({ source, target, pass: IFACE_OVERRIDE_PASS, proposals });
    await onYield();
  }
  return { derivedPartitions, proposalReplacements, registryUpdates, settledPasses: activePass ? [IFACE_OVERRIDE_PASS] : [], work };
}
