import type { QueryBuilder } from '../db/queries';
import { isStoredOverSourceLimit } from '../file-limits';
import {
  ConstAliasGlobalRead, CONST_ALIAS_BOUNDARY, CONST_ALIAS_FORMAT, CONST_ALIAS_INPUT, CONST_ALIAS_LIVE,
  CONST_ALIAS_PAIR, CONST_ALIAS_PASS, CONST_ALIAS_VALUE, constAliasPartition,
  createConstAliasEvaluator, isConstAliasCandidate, liveConstAliases, type ConstAliasBinding, type ConstAliasFile,
} from '../resolution/const-alias-synthesizer';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { compareSynthesisPaths } from '../resolution/event-emitter-synthesizer';
import { PACKAGE_INVENTORY_KIND } from '../resolution/manifest-scope';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { INPUT_OPERATION_POSTING_KIND, type DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

interface ScopedConstAliasInput {
  queries: Pick<QueryBuilder, 'getFileByPath'>;
  context: ResolutionContext;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: Iterable<string>;
  changedNodes: Iterable<Node>;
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

export interface ScopedConstAliasWork {
  candidateFiles: number;
  evaluatedFiles: number;
  inventoryRequired: boolean;
  inventory?: ConstAliasGlobalRead['inventory'];
}

interface ScopedConstAliasSynthesis {
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RegistryUpdate[];
  globalPasses: string[];
  work: ScopedConstAliasWork;
}

/**
 * The lookup kinds an alias partition reads. `workspace-manifest-inventory` is read by a predecessor
 * built before the evaluator posted `workspace-set` '' in its place.
 */
const ALIAS_LOOKUPS: Readonly<Record<string, true>> = {
  source: true, 'path-exists': true, 'alias-config': true, 'declared-package': true, 'workspace-set': true,
  'source-order': true, ambient: true, 'export-name': true, 'import-name': true, 'file-name': true,
  'graph-file': true, node: true, name: true, qualified: true, extends: true, outgoing: true,
  [PACKAGE_INVENTORY_KIND]: true, 'workspace-manifest-inventory': true, [INPUT_OPERATION_POSTING_KIND]: true,
};

/** The manifests the resolver's workspace map is read from (dependency-selection.ts WORKSPACE_MANIFEST). */
const WORKSPACE_MANIFEST = /(?:^|\/)(?:package\.json|oh-package\.json5|pnpm-workspace\.yaml)$/;

function readBinding(row: DerivedRead): ConstAliasBinding {
  const binding: unknown = JSON.parse(row.lookupKey);
  if (row.empty || binding === null || typeof binding !== 'object' || !('id' in binding) ||
      typeof binding.id !== 'string' || !('line' in binding) || !Number.isSafeInteger(binding.line) ||
      !('links' in binding) || !Array.isArray(binding.links) || binding.links.length === 0 ||
      binding.links.some(link => link === null || typeof link !== 'object' || typeof link.target !== 'string' ||
        typeof link.value !== 'boolean' || typeof link.via !== 'string')) {
    throw new Error('Invalid constant alias binding receipt');
  }
  return binding as ConstAliasBinding;
}

/** Recompute changed bindings, then propagate liveness through retained reverse links. */
export async function planScopedConstAliasSynthesis(input: ScopedConstAliasInput): Promise<ScopedConstAliasSynthesis> {
  const { context, priorReads, onYield } = input;
  const boundary = CONST_ALIAS_BOUNDARY;
  const pass = CONST_ALIAS_PASS;
  const result: ScopedConstAliasSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [], globalPasses: [],
    work: { candidateFiles: 0, evaluatedFiles: 0, inventoryRequired: false },
  };
  if (!input.activePasses.has(pass)) return result;
  const [format, extra] = priorReads.byPartition(boundary, pass, '');
  if (!format || extra || format.lookupKind !== 'format' || format.lookupKey !== CONST_ALIAS_FORMAT || format.empty) {
    throw new Error('Cannot settle constant alias synthesis without a compatible membership receipt');
  }
  result.settledPasses.push(pass);

  const selected = new Set<string>();
  const lookups = new Map<string, { kind: string; key: string }>();
  function changed(kind: string, key: string): void {
    if (!Object.hasOwn(ALIAS_LOOKUPS, kind)) return;
    lookups.set(JSON.stringify([kind, key]), { kind, key });
  }
  function changeFile(file: string): void {
    if (/\.[cm]?[jt]sx?$/i.test(file)) selected.add(file);
    if (/\.d\.[cm]?ts$/i.test(file)) changed('ambient', 'declaration-files');
    if (/\.jsonc?$/i.test(file)) changed('alias-config', '');
    if (/(?:^|\/)package\.json$/.test(file)) {
      changed('declared-package', '');
      // The project's own package names are read from every package.json at or above an indexed file.
      changed(PACKAGE_INVENTORY_KIND, '');
    }
    if (WORKSPACE_MANIFEST.test(file)) {
      changed('workspace-set', '');
      changed('workspace-manifest-inventory', '');
    }
  }
  for (const file of input.changedFiles) changeFile(file);
  for (const { kind, key } of input.changedLookups) {
    changed(kind, key);
    if (kind === 'source' || kind === 'path-exists') changeFile(key);
  }
  for (const node of input.changedNodes) {
    if (isConstAliasCandidate(node)) selected.add(node.filePath);
    changed('node', node.id);
    changed('name', node.name);
    changed('qualified', node.qualifiedName);
    changed('graph-file', node.filePath);
  }
  for (const { kind, key } of lookups.values()) {
    const pause = onYield();
    if (pause) await pause;
    for (const row of priorReads.byLookup(boundary, pass, kind, key)) selected.add(row.partition);
  }

  const direct = new Set(selected);
  result.work.candidateFiles = direct.size;
  const evaluate = createConstAliasEvaluator(context, true, true,
    file => isStoredOverSourceLimit(input.queries.getFileByPath(file)));
  const files = new Map<string, ConstAliasFile>();
  const affected = new Set<string>();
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
    if (!file) throw new Error('Invalid constant alias file partition');
    const previous: ConstAliasFile = { file, bindings: [], reads: [] };
    const bindings: ConstAliasBinding[] = [];
    const reads: DerivedRead[] = [];
    for (const row of priorReads.byPartition(boundary, pass, file)) {
      switch (row.lookupKind) {
        case CONST_ALIAS_INPUT: bindings.push(readBinding(row)); break;
        case CONST_ALIAS_VALUE:
        case CONST_ALIAS_LIVE: break;
        case CONST_ALIAS_PAIR: {
          const pair: unknown = JSON.parse(row.lookupKey);
          if (row.empty || !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
            throw new Error('Invalid constant alias proposal pair');
          }
          touch(pair[0], pair[1]);
          break;
        }
        default: reads.push(row);
      }
    }
    bindings.sort((a, b) => a.line - b.line || compareSynthesisPaths(a.id, b.id));
    previous.bindings = bindings;
    previous.reads = reads;
    let current = previous;
    if (direct.has(file)) {
      try {
        if (input.queries.getFileByPath(file)) {
          result.work.evaluatedFiles++;
          current = evaluate(file, context.getNodesInFile(file));
        } else {
          current = { file, reads: [], bindings: [] };
        }
      } catch (error) {
        if (!(error instanceof ConstAliasGlobalRead)) throw error;
        result.work.inventoryRequired = true;
        result.work.inventory = error.inventory;
        return { ...result, globalPasses: [pass] };
      }
    }
    if (current.reads.length || previous.reads.length || current.bindings.length || previous.bindings.length) files.set(file, current);
    // Every new reverse link belongs to a directly evaluated file, already in
    // selected. Only inherited reverse links can add readers to this closure.
    for (const { id } of [...previous.bindings, ...current.bindings]) {
      if (affected.has(id)) continue;
      affected.add(id);
      for (const row of priorReads.byLookup(boundary, pass, CONST_ALIAS_VALUE, id)) selected.add(row.partition);
    }
  }

  const retained = new Map<string, boolean>();
  function retainedLive(target: string): boolean {
    if (affected.has(target)) return false;
    let live = retained.get(target);
    if (live === undefined) {
      const [read, other] = priorReads.byLookup(boundary, pass, CONST_ALIAS_LIVE, target);
      if (other) throw new Error('Ambiguous constant alias liveness receipt');
      live = read !== undefined && !read.empty;
      retained.set(target, live);
    }
    return live;
  }
  const live = liveConstAliases(files.values(), retainedLive);
  for (const file of files.values()) {
    const pause = onYield();
    if (pause) await pause;
    const { proposals, ...partition } = constAliasPartition(file, id => live.has(id) || retainedLive(id));
    result.derivedPartitions.push(partition);
    result.proposalReplacements.push({ pass, partition: partition.partition, proposals });
    for (const proposal of proposals) {
      const { source, target } = proposal.edge;
      touch(source, target).proposals.push(proposal);
    }
  }
  result.registryUpdates = [...touched.values()];
  return result;
}
