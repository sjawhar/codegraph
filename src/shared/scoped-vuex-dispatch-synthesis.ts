import { posix } from 'node:path';
import type { QueryBuilder } from '../db/queries';
import { isStoredOverSourceLimit } from '../file-limits';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { compareSynthesisPaths } from '../resolution/event-emitter-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import {
  createVuexCollectionEvaluator, createVuexDispatchEvaluator, isVuexSynthesisFile,
  VUEX_COLLECTION_BOUNDARY, VUEX_COLLECTION_CANDIDATE, VUEX_COLLECTION_LOOKUP, VUEX_COLLECTIONS,
  VUEX_DISPATCH_BOUNDARY, VUEX_DISPATCH_CANDIDATE, VUEX_DISPATCH_PAIR, VUEX_DISPATCH_PASS, VUEX_DISPATCH_RECEIPT,
  vuexCollectionClaimKind,
} from '../resolution/vuex-dispatch-synthesizer';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { INPUT_OPERATION_POSTING_KIND } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

interface ScopedVuexDispatchInput {
  queries: Pick<QueryBuilder, 'getFileByPath'>;
  context: ResolutionContext;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: Iterable<string>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  activePasses: ReadonlySet<string>;
  previousVuexActive: boolean;
  vuexActive: boolean;
  onYield: MaybeYield;
}

type Collection = (typeof VUEX_COLLECTIONS)[number];
type Winner = { file: string; collection: Collection };
interface RegistryUpdate {
  source: string;
  target: string;
  pass: string;
  proposals: SynthesisProposal[];
}

interface ScopedVuexDispatchSynthesis {
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RegistryUpdate[];
  globalPasses: string[];
}

const DISPATCH_READS: Readonly<Record<string, true>> = { name: true, source: true, 'graph-file': true };
const STORE_READS: Readonly<Record<string, true>> = {
  source: true, 'graph-file': true, 'path-exists': true, 'alias-config': true, 'workspace-set': true,
  'declared-package': true, 'source-order': true, [INPUT_OPERATION_POSTING_KIND]: true,
};
const WORKSPACE_INPUT = /(?:^|\/)(?:package\.json|oh-package\.json5|pnpm-workspace\.yaml)$/;
const INVENTORY_READS: Readonly<Record<string, true>> = {
  'source-order': true, 'project-package-inventory': true, 'workspace-manifest-inventory': true,
};

function earlier(current: Winner | undefined, file: string, collection: Collection): Winner {
  return !current || compareSynthesisPaths(file, current.file) < 0 ? { file, collection } : current;
}

/** Refresh a store's claims first, then callers that read a changed collection or graph answer. */
export async function planScopedVuexDispatchSynthesis(input: ScopedVuexDispatchInput): Promise<ScopedVuexDispatchSynthesis> {
  const { priorReads, onYield, vuexActive } = input;
  const pass = VUEX_DISPATCH_PASS;
  const active = input.activePasses.has(pass);
  const result: ScopedVuexDispatchSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [], globalPasses: [],
  };
  const [format, extra] = [...priorReads.byPartition(VUEX_DISPATCH_BOUNDARY, pass, VUEX_DISPATCH_RECEIPT.partition)];
  if (!format || extra || format.lookupKind !== VUEX_DISPATCH_RECEIPT.lookupKind ||
      format.lookupKey !== VUEX_DISPATCH_RECEIPT.lookupKey || format.empty) {
    if (active) throw new Error('Cannot settle Vuex dispatch without a compatible membership receipt');
    return result;
  }

  const stores = new Set<string>();
  const callers = new Set<string>();
  for (const file of input.changedFiles) {
    if (!isVuexSynthesisFile(file)) continue;
    stores.add(file);
    callers.add(file);
  }
  const contacted = new Set<string>();
  function select(boundary: string, kind: string, key: string, files: Set<string>): void {
    const address = JSON.stringify([boundary, kind, key]);
    if (contacted.has(address)) return;
    contacted.add(address);
    for (const row of priorReads.byLookup(boundary, pass, kind, key)) files.add(row.partition);
  }
  const probedDirectories = new Set<string>();
  function selectChangedDirectories(file: string): void {
    // Import path probes accept directories. A changed child can create or
    // remove one even though the discovery list only names changed files.
    for (let dir = posix.dirname(file); dir !== '.' && dir !== '/'; dir = posix.dirname(dir)) {
      if (probedDirectories.has(dir)) break;
      probedDirectories.add(dir);
      for (const key of [dir, `${dir}/`]) {
        let exists: boolean | undefined;
        for (const row of priorReads.byLookup(VUEX_COLLECTION_BOUNDARY, pass, 'path-exists', key)) {
          exists ??= input.context.fileExists(key);
          if (row.empty === exists) stores.add(row.partition);
        }
      }
    }
  }
  if (input.previousVuexActive !== vuexActive) {
    select(VUEX_COLLECTION_BOUNDARY, VUEX_COLLECTION_CANDIDATE, '', stores);
    select(VUEX_DISPATCH_BOUNDARY, VUEX_DISPATCH_CANDIDATE, '', callers);
  }
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source') {
      if (isVuexSynthesisFile(key)) {
        stores.add(key);
        callers.add(key);
      }
      // The workspace answer can change through pnpm or ohpm manifests too.
      if (WORKSPACE_INPUT.test(key)) select(VUEX_COLLECTION_BOUNDARY, 'workspace-set', '', stores);
    }
    if (Object.hasOwn(DISPATCH_READS, kind)) select(VUEX_DISPATCH_BOUNDARY, kind, key, callers);
    if (Object.hasOwn(STORE_READS, kind)) select(VUEX_COLLECTION_BOUNDARY, kind, key, stores);
    if (kind === 'path-exists') selectChangedDirectories(key);
    const pause = onYield();
    if (pause) await pause;
  }

  const sourceCache = new Map<string, string | null>();
  function indexedSource(file: string): string | null {
    const cached = sourceCache.get(file);
    if (cached !== undefined) return cached;
    let source: string | null = null;
    const row = input.queries.getFileByPath(file);
    if (row) {
      source = input.context.readFile(file);
      // A file over the source size limit reads as null here, and the full pass skips it.
      if (source === null && !isStoredOverSourceLimit(row)) throw new Error(`Cannot read indexed Vuex source ${file}`);
    }
    sourceCache.set(file, source);
    return source;
  }

  const changedTargets = new Set<string>();
  const newWinners = new Map<string, Winner>();
  if (stores.size) {
    const evaluate = createVuexCollectionEvaluator(input.context);
    for (const file of stores) {
      const pause = onYield();
      if (pause) await pause;
      if (!isVuexSynthesisFile(file)) throw new Error('Invalid Vuex collection partition');
      const previous = [...priorReads.byPartition(VUEX_COLLECTION_BOUNDARY, pass, file)];
      for (const row of previous) {
        if (VUEX_COLLECTIONS.some(collection => row.lookupKind === vuexCollectionClaimKind(collection))) {
          if (row.empty) throw new Error('Invalid Vuex collection claim');
          changedTargets.add(row.lookupKey);
        }
      }

      const source = indexedSource(file);
      const store = source === null ? undefined : evaluate(file, source, vuexActive);
      for (const [target, collection] of store?.claims ?? []) {
        changedTargets.add(target);
        newWinners.set(target, earlier(newWinners.get(target), file, collection));
      }
      if (previous.length || store) {
        const reads = store?.partition.reads ?? [];
        result.derivedPartitions.push({ boundary: VUEX_COLLECTION_BOUNDARY, pass, partition: file, reads });
        if (!result.globalPasses.length && reads.some(row => Object.hasOwn(INVENTORY_READS, row.lookupKind))) {
          result.globalPasses.push(pass);
        }
      }
    }
  }

  const collections = new Map<string, Collection | undefined>();
  function collectionOf(target: string): Collection | undefined {
    if (collections.has(target)) return collections.get(target);
    let before: Winner | undefined;
    let after = newWinners.get(target);
    for (const collection of VUEX_COLLECTIONS) {
      for (const row of priorReads.byLookup(VUEX_COLLECTION_BOUNDARY, pass, vuexCollectionClaimKind(collection), target)) {
        if (row.empty) throw new Error('Invalid Vuex collection claim');
        before = earlier(before, row.partition, collection);
        if (!stores.has(row.partition)) after = earlier(after, row.partition, collection);
      }
    }
    collections.set(target, after?.collection);
    if (before?.collection !== after?.collection) select(VUEX_DISPATCH_BOUNDARY, VUEX_COLLECTION_LOOKUP, target, callers);
    return after?.collection;
  }
  // Even a caller that missed or rejected this target recorded its lookup.
  for (const target of changedTargets) {
    collectionOf(target);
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
  const evaluate = createVuexDispatchEvaluator(input.context, collectionOf, true);
  for (const file of [...callers].sort(compareSynthesisPaths)) {
    const pause = onYield();
    if (pause) await pause;
    if (!isVuexSynthesisFile(file)) throw new Error('Invalid Vuex dispatcher partition');
    const previous = [...priorReads.byPartition(VUEX_DISPATCH_BOUNDARY, pass, file)];
    for (const row of previous) {
      if (row.lookupKind !== VUEX_DISPATCH_PAIR) continue;
      const pair: unknown = JSON.parse(row.lookupKey);
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || row.empty) {
        throw new Error('Invalid Vuex proposal pair');
      }
      touch(pair[0], pair[1]);
    }
    const source = indexedSource(file);
    const dispatch = source === null ? undefined : evaluate(file, source, vuexActive);
    if (!dispatch && !previous.length) continue;
    result.derivedPartitions.push({ boundary: VUEX_DISPATCH_BOUNDARY, pass, partition: file, reads: dispatch?.reads ?? [] });
    if (!active) continue;
    const proposals = dispatch?.proposals ?? [];
    result.proposalReplacements.push({ pass, partition: file, proposals });
    for (const proposal of proposals) touch(proposal.edge.source, proposal.edge.target).proposals.push(proposal);
  }
  if (active) result.settledPasses.push(pass);
  result.registryUpdates = [...touched.values()];
  return result;
}
