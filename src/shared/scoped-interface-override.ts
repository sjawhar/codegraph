import {
  captureInterfaceOverrideOwner, compareInterfaceOverrideOwners, createInterfaceOverrideEvaluator,
  IFACE_OVERRIDE_CONTENDER, IFACE_OVERRIDE_PASS, interfaceOverrideGate, isInterfaceOverrideOwner, settleInterfaceOverrideOwners,
  type InterfaceOverrideCapture, type InterfaceOverrideOwner,
} from '../resolution/interface-override-synthesis';
import type {
  SynthesisChange, SynthesisSettlement, SynthesisSettlerInput, SynthPassSettler,
} from '../resolution/synthesis-pass-evaluators';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { DerivedRead } from './resolution-dependencies';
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

/** The gate of the pass in one view of the graph's languages. */
function gateOpen(languages: ReadonlySet<string>): boolean {
  return interfaceOverrideGate((...enabled) => enabled.some(language => languages.has(language)));
}

/**
 * The owners a change can give a first override that no stored read meets: a
 * changed owner node (a new class, or one whose declaration changed).
 */
function interfaceOverrideCandidates(change: SynthesisChange): Set<string> {
  const owners = new Set<string>();
  for (const node of change.changedNodes) if (isInterfaceOverrideOwner(node)) owners.add(node.id);
  return owners;
}

/**
 * The ifaceEdges settler adapter (C3Lead4's decision): re-evaluate the met owner
 * partitions and the candidates, and close the selection over both generations of
 * pair competitors (IFACE_OVERRIDE_CONTENDER) before spending any cap: owners that
 * propose one pair share the original pass's first-seen state. When the gate
 * flips between the two views, every owner with contenders is selected and the
 * ready partition is rewritten. The base capture stays the pass's own
 * (`createInterfaceOverrideCapture`). Implicit Go implements settle before the
 * driver runs (`settleBundleSynthesis`).
 */
export function interfaceOverrideSettler(): SynthPassSettler {
  return {
    candidates: change => interfaceOverrideCandidates(change),
    settle: settleInterfaceOverride,
  };
}

async function settleInterfaceOverride(input: SynthesisSettlerInput): Promise<SynthesisSettlement> {
  const { queries, context, prior: priorReads, onYield } = input;
  const wasActive = gateOpen(input.languages.previous);
  const ifaceActive = gateOpen(input.languages.next);
  const activePass = wasActive || ifaceActive;
  const { capture, derivedPartitions } = collectInterfaceOverrideCapture();

  const selected = new Set<string>([...input.met.get(BOUNDARY) ?? []]); // CONTROL: the candidates are dropped
  const lookedUp = new Set<string>();
  function select(kind: string, key: string): void {
    const address = JSON.stringify([kind, key]);
    if (lookedUp.has(address)) return;
    lookedUp.add(address);
    for (const read of priorReads.byLookup(BOUNDARY, IFACE_OVERRIDE_PASS, kind, key)) selected.add(read.partition);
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
      for (const read of priorReads.byPartition(BOUNDARY, IFACE_OVERRIDE_PASS, id)) {
        if (read.lookupKind === IFACE_OVERRIDE_CONTENDER) select(read.lookupKind, read.lookupKey);
        if (read.lookupKind === WINNER_PAIR) touched.set(read.lookupKey, []);
      }
    }
    const node = queries.getNodeById(id);
    if (node && isInterfaceOverrideOwner(node)) {
      const owner = captureInterfaceOverrideOwner(evaluate, node, scopedCapture);
      if (ifaceActive) owners.push(owner);
    } else derivedPartitions.push(update(id, []));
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
  return { derivedPartitions, proposalReplacements, registryUpdates };
}
