import type { QueryBuilder } from '../db/queries';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PAIR, FIELD_CHANNEL_PASS, FIELD_CHANNEL_RECEIPT,
  fieldChannelFile } from '../resolution/field-channel-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { parseIntact, requireIntact, requireStable } from './replay-refusals';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

interface ScopedFieldChannelInput {
  queries: Pick<QueryBuilder, 'getNodesByFile' | 'getIncomingEdges' | 'getOutgoingEdges' | 'getNodeById'>;
  context: Pick<ResolutionContext, 'readFile'>;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: Iterable<string>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  activePasses: ReadonlySet<string>;
  onYield: MaybeYield;
}

interface RegistryUpdate {
  source: string;
  target: string;
  pass: string;
  proposals: SynthesisProposal[];
}

interface ScopedFieldChannelSynthesis {
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RegistryUpdate[];
}

/** A dispatcher can only belong to the partition of its own source file. */
export async function planScopedFieldChannelSynthesis(input: ScopedFieldChannelInput): Promise<ScopedFieldChannelSynthesis> {
  const { priorReads, onYield, queries, context } = input;
  const boundary = FIELD_CHANNEL_BOUNDARY;
  const pass = FIELD_CHANNEL_PASS;
  const result: ScopedFieldChannelSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [],
  };
  if (!input.activePasses.has(pass)) return result;
  const [format, extra] = priorReads.byPartition(boundary, pass, FIELD_CHANNEL_RECEIPT.partition);
  if (!format || extra || format.lookupKind !== FIELD_CHANNEL_RECEIPT.lookupKind ||
      format.lookupKey !== FIELD_CHANNEL_RECEIPT.lookupKey || format.empty) return result;

  const files = new Set(input.changedFiles);
  const seenLookups = new Set<string>();
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' || kind === 'graph-file') files.add(key);
    // Callers can be in any file. A missing incoming call or a missing
    // function-value reference still has an address in the predecessor.
    if (kind !== 'source' && kind !== 'node' &&
        !(kind === 'incoming' && key.endsWith(',"calls"]')) &&
        !(kind === 'outgoing' && key.endsWith(',"references"]'))) continue;
    const address = JSON.stringify([kind, key]);
    if (seenLookups.has(address)) continue;
    seenLookups.add(address);
    for (const read of priorReads.byLookup(boundary, pass, kind, key)) files.add(read.partition);
    const pause = onYield();
    if (pause) await pause;
  }

  const touched = new Map<string, RegistryUpdate>();
  function touch(source: string, target: string): RegistryUpdate {
    const key = JSON.stringify([source, target]);
    let pair = touched.get(key);
    if (!pair) touched.set(key, (pair = { source, target, pass, proposals: [] }));
    return pair;
  }

  for (const file of files) {
    const pause = onYield();
    if (pause) await pause;
    if (file === FIELD_CHANNEL_RECEIPT.partition) throw new Error('A field-channel file path equals the receipt partition');
    const previous = [...priorReads.byPartition(boundary, pass, file)];
    let hadProposals = false;
    for (const row of previous) {
      if (row.lookupKind !== FIELD_CHANNEL_PAIR) continue;
      const pair = parseIntact(row.lookupKey, 'damaged-synthesis-derived-read');
      requireIntact(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' &&
        typeof pair[1] === 'string' && !row.empty, 'damaged-synthesis-derived-read');
      touch(pair[0], pair[1]);
      hadProposals = true;
    }
    const current = await fieldChannelFile(queries, context, file, onYield);
    if (!current && previous.length === 0) continue;
    requireStable(!current?.reads.some(row => row.lookupKind === 'source' && row.empty), 'unreadable-required-input');
    const proposals = current?.proposals ?? [];
    result.derivedPartitions.push({ boundary, pass, partition: file, reads: current?.reads ?? [] });
    if (hadProposals || proposals.length) result.proposalReplacements.push({ pass, partition: file, proposals });
    for (const proposal of proposals) touch(proposal.edge.source, proposal.edge.target).proposals.push(proposal);
  }

  result.registryUpdates = [...touched.values()];
  result.settledPasses.push(pass);
  return result;
}
