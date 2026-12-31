import type { QueryBuilder } from '../db/queries';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import type { reactJsxChildEdges } from '../resolution/callback-synthesizer';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { compareSynthesisPaths } from '../resolution/event-emitter-synthesizer';
import { SynthesisReads } from '../resolution/synthesis-reads';
import type { ResolutionContext } from '../resolution/types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { INPUT_OPERATION_POSTING_KIND, type DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';
import { inputOperationKey } from './witnesses';

export const JSX_SYNTHESIS_PASS = 'jsxEdges';
export const JSX_SYNTHESIS_BOUNDARY = 'callback-jsx';
export const JSX_SYNTHESIS_PAIR = 'proposal-pair';
export const JSX_SYNTHESIS_CANDIDATE = 'source-candidate';
export const JSX_SYNTHESIS_RECEIPT = {
  boundary: JSX_SYNTHESIS_BOUNDARY, pass: JSX_SYNTHESIS_PASS, partition: '',
  lookupKind: 'format', lookupKey: '1', empty: false,
} as const satisfies DerivedRead;

export interface JsxSynthesisPartition extends DerivedPartitionUpdate {
  proposals: readonly SynthesisProposal[];
}

export interface JsxSynthesisScope {
  /** Full capture supplies no list. Scoped capture supplies source paths in registry order. */
  files?: Iterable<string>;
  /** Capture source candidates even when the registry language gate is closed. */
  active?: boolean;
  /**
   * Scoped files the index stores over the source size limit. Their source
   * reads as null here as in a full capture, which records them as files with
   * no content; for any other scoped file a null read is damaged input.
   */
  oversize?: ReadonlySet<string>;
  capture(partition: JsxSynthesisPartition): void;
}

export function createJsxSynthesisReads(
  context: ResolutionContext, enabled: boolean, identity: Pick<DerivedRead, 'boundary' | 'pass'> = JSX_SYNTHESIS_RECEIPT,
): {
  context: ResolutionContext;
  reads: SynthesisReads;
} {
  const reads = new SynthesisReads(identity.boundary, identity.pass, enabled);
  const view = reads.context(context);
  if (!enabled) return { context: view, reads };
  if (context.getNodesInFileNamed) view.getNodesInFileNamed = (file, name) => {
    const nodes = context.getNodesInFileNamed!(file, name);
    reads.read('graph-file', file, nodes.length === 0);
    return nodes;
  };
  if (context.getFileLines) view.getFileLines = file => {
    const lines = context.getFileLines!(file);
    reads.read('source', file, lines === null);
    return lines;
  };
  if (context.getWorkspacePackages) view.getWorkspacePackages = () => {
    const answer = context.getWorkspacePackages!(view.observeDependency);
    reads.read('workspace-set', '', answer === null);
    reads.read(INPUT_OPERATION_POSTING_KIND,
      inputOperationKey({ op: 'derived', name: 'workspace-fingerprint', path: '.', profile: 'resolver' }), answer === null);
    return answer;
  };
  if (context.isDeclaredPackage) view.isDeclaredPackage = (source, file) =>
    context.isDeclaredPackage!(source, file, view);
  if (context.isOutOfRepoImport) view.isOutOfRepoImport = (source, file, language) =>
    context.isOutOfRepoImport!(source, file, language, view);
  return { context: view, reads };
}

export interface ScopedJsxSynthesisInput {
  queries: Pick<QueryBuilder, 'getFileByPath'>;
  context: ResolutionContext;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: Iterable<string>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  activePasses: ReadonlySet<string>;
  previousJsxActive: boolean;
  jsxActive: boolean;
  onYield: MaybeYield;
}

interface RegistryUpdate {
  source: string;
  target: string;
  pass: string;
  proposals: SynthesisProposal[];
}

export interface ScopedJsxSynthesis {
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RegistryUpdate[];
  globalPasses: string[];
}

const JSX_LOOKUPS: Readonly<Record<string, true>> = {
  name: true, node: true, 'graph-file': true, source: true, 'path-exists': true,
  'alias-config': true, 'workspace-set': true, 'declared-package': true, 'source-order': true,
  'export-name': true, [INPUT_OPERATION_POSTING_KIND]: true,
};

export async function planScopedJsxSynthesis(
  input: ScopedJsxSynthesisInput, evaluate: typeof reactJsxChildEdges,
): Promise<ScopedJsxSynthesis> {
  const { priorReads, onYield } = input;
  const boundary = JSX_SYNTHESIS_BOUNDARY;
  const pass = JSX_SYNTHESIS_PASS;
  const active = input.activePasses.has(pass);
  const result: ScopedJsxSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [], globalPasses: [],
  };
  const [format, extra] = priorReads.byPartition(boundary, pass, JSX_SYNTHESIS_RECEIPT.partition);
  if (!format || extra || format.lookupKind !== JSX_SYNTHESIS_RECEIPT.lookupKind ||
      format.lookupKey !== JSX_SYNTHESIS_RECEIPT.lookupKey || format.empty) {
    if (active) throw new Error('Cannot settle JSX synthesis without a compatible membership receipt');
    return result;
  }

  const selected = new Set(input.changedFiles);
  if (input.previousJsxActive !== input.jsxActive) {
    for (const read of priorReads.byLookup(boundary, pass, JSX_SYNTHESIS_CANDIDATE, '')) selected.add(read.partition);
  }
  const seenAddresses = new Set<string>();
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' || kind === 'graph-file') selected.add(key);
    if (!Object.hasOwn(JSX_LOOKUPS, kind)) continue;
    const address = JSON.stringify([kind, key]);
    if (seenAddresses.has(address)) continue;
    seenAddresses.add(address);
    for (const read of priorReads.byLookup(boundary, pass, kind, key)) selected.add(read.partition);
    const pause = onYield();
    if (pause) await pause;
  }

  const paths = [...selected].sort(compareSynthesisPaths);
  const existing: string[] = [];
  const oversize = new Set<string>();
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
  function replace(file: string, reads: readonly DerivedRead[], proposals: readonly SynthesisProposal[]): void {
    result.derivedPartitions.push({ boundary, pass, partition: file, reads });
    if (!active) return;
    result.proposalReplacements.push({ pass, partition: file, proposals });
    for (const proposal of proposals) touch(proposal.edge.source, proposal.edge.target).proposals.push(proposal);
  }

  const previousPartitions = new Set<string>();
  for (const file of paths) {
    const pause = onYield();
    if (pause) await pause;
    for (const row of priorReads.byPartition(boundary, pass, file)) {
      previousPartitions.add(file);
      if (row.lookupKind !== JSX_SYNTHESIS_PAIR) continue;
      const pair: unknown = JSON.parse(row.lookupKey);
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || row.empty) {
        throw new Error('Invalid JSX proposal pair');
      }
      touch(pair[0], pair[1]);
    }
    const row = input.queries.getFileByPath(file);
    if (row) {
      existing.push(file);
      if (row.size > MAX_SOURCE_FILE_SIZE_BYTES) oversize.add(file);
    } else if (previousPartitions.has(file)) replace(file, [], []);
  }

  if (existing.length) await evaluate(input.context, onYield, { files: existing, oversize, active: input.jsxActive, capture(partition) {
    if (!oversize.has(partition.partition) &&
      partition.reads.some(read => read.lookupKind === 'source' && read.lookupKey === partition.partition && read.empty)) {
      throw new Error(`Cannot read indexed JSX source ${partition.partition}`);
    }
    if (!result.globalPasses.length && partition.reads.some(read =>
      read.lookupKind === 'project-package-inventory' || read.lookupKind === 'workspace-manifest-inventory')) {
      result.globalPasses.push(pass);
    }
    if (partition.reads.length || previousPartitions.has(partition.partition)) {
      replace(partition.partition, partition.reads, partition.proposals);
    }
  } });
  if (active) result.settledPasses.push(pass);
  result.registryUpdates = [...touched.values()];
  return result;
}
