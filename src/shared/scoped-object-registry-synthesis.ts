import type { QueryBuilder } from '../db/queries';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  isObjectRegistryFile, objectRegistryFile, OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PAIR,
  OBJECT_REGISTRY_PASS, OBJECT_REGISTRY_RECEIPT,
} from '../resolution/object-registry-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

interface ScopedObjectRegistryInput {
  queries: Pick<QueryBuilder, 'getFileByPath'>;
  context: ResolutionContext;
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

interface ScopedObjectRegistrySynthesis {
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RegistryUpdate[];
}

/** Re-evaluate a changed dispatcher file or one that read a changed graph key. */
export async function planScopedObjectRegistrySynthesis(
  input: ScopedObjectRegistryInput,
): Promise<ScopedObjectRegistrySynthesis> {
  const { priorReads, onYield } = input;
  const boundary = OBJECT_REGISTRY_BOUNDARY;
  const pass = OBJECT_REGISTRY_PASS;
  const result: ScopedObjectRegistrySynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [],
  };
  if (!input.activePasses.has(pass)) return result;
  const [format, extra] = priorReads.byPartition(boundary, pass, OBJECT_REGISTRY_RECEIPT.partition);
  if (!format || extra || format.lookupKind !== OBJECT_REGISTRY_RECEIPT.lookupKind ||
      format.lookupKey !== OBJECT_REGISTRY_RECEIPT.lookupKey || format.empty) {
    throw new Error('Cannot settle object registry synthesis without a compatible membership receipt');
  }

  const selected = new Set<string>();
  for (const file of input.changedFiles) if (isObjectRegistryFile(file)) selected.add(file);
  const lookedUp = new Set<string>();
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' && isObjectRegistryFile(key)) selected.add(key);
    if (kind !== 'name' && kind !== 'graph-file') continue;
    const address = JSON.stringify([kind, key]);
    if (lookedUp.has(address)) continue;
    lookedUp.add(address);
    for (const read of priorReads.byLookup(boundary, pass, kind, key)) selected.add(read.partition);
    const pause = onYield();
    if (pause) await pause;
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

  for (const file of selected) {
    const pause = onYield();
    if (pause) await pause;
    if (!isObjectRegistryFile(file)) throw new Error('Invalid object registry file partition');
    const previous = [...priorReads.byPartition(boundary, pass, file)];
    for (const row of previous) {
      if (row.lookupKind !== OBJECT_REGISTRY_PAIR) continue;
      const pair: unknown = JSON.parse(row.lookupKey);
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || row.empty) {
        throw new Error('Invalid object registry proposal pair');
      }
      touch(pair[0], pair[1]);
    }

    // An on-disk file can be outside the indexed population. Use the linked
    // view's keyed inventory, where a deletion and a re-add have opposite answers.
    const indexed = input.queries.getFileByPath(file);
    const current = indexed ? objectRegistryFile(input.context, file) : undefined;
    if (!current && previous.length === 0) continue;
    // A file over the source size limit reads as null here and in a full pass
    // alike; any other indexed file that reads as null is damaged input.
    const oversize = !!indexed && indexed.size > MAX_SOURCE_FILE_SIZE_BYTES;
    if (!oversize && current?.reads.some(row => row.lookupKind === 'source' && row.empty)) {
      throw new Error(`Cannot read indexed object registry source ${file}`);
    }
    const proposals = current?.proposals ?? [];
    result.derivedPartitions.push({ boundary, pass, partition: file, reads: current?.reads ?? [] });
    result.proposalReplacements.push({ pass, partition: file, proposals });
    for (const proposal of proposals) {
      const { source, target } = proposal.edge;
      touch(source, target).proposals.push(proposal);
    }
  }
  // The source node belongs to exactly one file. Replacing its file's
  // proposals supplies the whole pass at each old or new pair, including misses.
  result.registryUpdates = [...touched.values()];
  result.settledPasses.push(pass);
  return result;
}
