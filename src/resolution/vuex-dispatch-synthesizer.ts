import * as path from 'node:path';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import { INPUT_OPERATION_POSTING_KIND, type DerivedRead } from '../shared/resolution-dependencies';
import type { SynthesisProposal } from '../shared/synthesis-proposals';
import { inputOperationKey } from '../shared/witnesses';
import type { Edge, Language, Node } from '../types';
import type { MaybeYield } from './cooperative-yield';
import { resolveImportPath } from './import-resolver';
import { loadProjectAliases, type AliasConfigReader, type AliasMap } from './path-aliases';
import { stripCommentsForRegex } from './strip-comments';
import { enclosingFn, makeLineAt } from './synth-utils';
import { SynthesisReads } from './synthesis-reads';
import type { ResolutionContext } from './types';

export const VUEX_DISPATCH_PASS = 'vuexEdges';
export const VUEX_DISPATCH_BOUNDARY = 'callback-vuex-dispatch';
export const VUEX_COLLECTION_BOUNDARY = 'callback-vuex-collection';
export const VUEX_DISPATCH_PAIR = 'proposal-pair';
export const VUEX_DISPATCH_CANDIDATE = 'dispatch-candidate';
export const VUEX_COLLECTION_CANDIDATE = 'store-candidate';
export const VUEX_COLLECTION_LOOKUP = 'collection-owner';
export const VUEX_DISPATCH_RECEIPT = {
  boundary: VUEX_DISPATCH_BOUNDARY, pass: VUEX_DISPATCH_PASS,
  partition: '', lookupKind: 'format', lookupKey: '1', empty: false,
} as const satisfies DerivedRead;

export const VUEX_COLLECTIONS = ['actions', 'mutations', 'getters'] as const;
type Collection = (typeof VUEX_COLLECTIONS)[number];
type CollectionClaims = ReadonlyMap<string, Collection>;
type CollectionOf = (target: string) => Collection | undefined;

const VUEX_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|vue)$/;
const VUEX_DISPATCH_RE = /\b(dispatch|commit)\s*\(\s*['"]([A-Za-z][\w/]*)['"]/g;
const VUEX_STORE_SIGNAL = /\bdefineStore\b|\bcreateStore\b|\bVuex\b|\bmutations\b|\bactions\b|\bgetters\b|\bnamespaced\b/g;
const VUEX_COLLECTION_IMPORT = /\bimport\s+(?:actions|mutations|getters)\s+from\b/;
const VUEX_FANOUT_CAP = 120;

export function isVuexSynthesisFile(file: string): boolean {
  return VUEX_FILE.test(file);
}

export function vuexCollectionClaimKind(collection: Collection): string {
  return `claim-${collection}`;
}

function isCollection(name: string): name is Collection {
  return name === 'actions' || name === 'mutations' || name === 'getters';
}

function hasStoreSignals(source: string | null): boolean {
  if (!source) return false;
  VUEX_STORE_SIGNAL.lastIndex = 0;
  const first = VUEX_STORE_SIGNAL.exec(source)?.[0];
  if (!first) return false;
  let match: RegExpExecArray | null;
  while ((match = VUEX_STORE_SIGNAL.exec(source))) if (match[0] !== first) return true;
  return false;
}

function storeLanguage(file: string): Language {
  if (file.endsWith('.tsx')) return 'tsx';
  if (file.endsWith('.ts')) return 'typescript';
  if (file.endsWith('.jsx')) return 'jsx';
  if (file.endsWith('.vue')) return 'vue';
  return 'javascript';
}

/** The earliest import in one store file owns that target on behalf of the file. */
function collectionClaims(context: ResolutionContext, file: string): CollectionClaims {
  const claims = new Map<string, Collection>();
  const language = storeLanguage(file);
  for (const mapping of context.getImportMappings(file, language)) {
    if (!mapping.isDefault || !isCollection(mapping.localName)) continue;
    const target = mapping.resolvedPath ?? resolveImportPath(mapping.source, file, language, context);
    if (target && !claims.has(target)) claims.set(target, mapping.localName);
  }
  return claims;
}

/** Mirror the alias loader's file probes because resolver alias caches own their InputReader. */
function watchAliasInputs(context: ResolutionContext, reads: SynthesisReads, view: ResolutionContext): void {
  const root = context.getProjectRoot();
  const relative = (file: string) => path.relative(root, file).replace(/\\/g, '/');
  const reader: AliasConfigReader = {
    read(file) {
      const key = relative(file);
      const text = context.input.readText(key);
      reads.read('source', key, text === null);
      return text;
    },
    exists(file, type) {
      const key = relative(file);
      const kind = context.input.kind(key);
      const exists = type === 'entry' ? kind !== 'absent' : kind === 'file';
      reads.read('source', key, !exists);
      return exists;
    },
  };
  const project = new Map<string, AliasMap | null>();
  const nearest = new Map<string, boolean>();
  function noteNearest(dir: string): boolean {
    if (dir === '.' || dir === '' || dir === '/') return false;
    return reads.memo(nearest, dir, () => {
      const folder = path.join(root, dir);
      const exists = ['tsconfig.json', 'jsconfig.json'].some(name => reader.exists(path.join(folder, name), 'entry'));
      return (exists && loadProjectAliases(folder, undefined, reader) !== null) || noteNearest(path.posix.dirname(dir));
    });
  }
  if (context.getProjectAliases) view.getProjectAliases = () => reads.memo(project, '', () => {
    loadProjectAliases(root, undefined, reader);
    return context.getProjectAliases!();
  });
  if (context.getNearestAliases) view.getNearestAliases = file => {
    noteNearest(path.posix.dirname(file.replace(/\\/g, '/')));
    return context.getNearestAliases!(file);
  };
}

export interface VuexSynthesisPartition extends DerivedPartitionUpdate {
  proposals: readonly SynthesisProposal[];
}

export function createVuexCollectionEvaluator(context: ResolutionContext) {
  const reads = new SynthesisReads(VUEX_COLLECTION_BOUNDARY, VUEX_DISPATCH_PASS);
  const view = reads.context(context);
  watchAliasInputs(context, reads, view);
  if (context.getWorkspacePackages) view.getWorkspacePackages = () => {
    const packages = context.getWorkspacePackages!(view.observeDependency);
    reads.read('workspace-set', '', packages === null);
    reads.read(INPUT_OPERATION_POSTING_KIND,
      inputOperationKey({ op: 'derived', name: 'workspace-fingerprint', path: '.', profile: 'resolver' }), packages === null);
    return packages;
  };
  if (context.isDeclaredPackage) view.isDeclaredPackage = (source, file) => context.isDeclaredPackage!(source, file, view);

  return (file: string, source: string, active: boolean): { claims: CollectionClaims; partition: VuexSynthesisPartition } | undefined => {
    if (!VUEX_COLLECTION_IMPORT.test(source) || !hasStoreSignals(source)) return undefined;
    const claims = reads.inPartition(file, () => {
      reads.read('source', file);
      reads.read(VUEX_COLLECTION_CANDIDATE, '');
      const targets = active ? collectionClaims(view, file) : new Map<string, Collection>();
      for (const [target, collection] of targets) reads.read(vuexCollectionClaimKind(collection), target);
      return targets;
    });
    return { claims, partition: {
      boundary: VUEX_COLLECTION_BOUNDARY, pass: VUEX_DISPATCH_PASS, partition: file, reads: reads.reads(file), proposals: [],
    } };
  };
}

/** A directory or filename stem, as in modules/user.js for namespace user. */
function pathHasSegment(file: string, segment: string): boolean {
  return new RegExp('[\\\\/]' + segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\\\/.]').test(file);
}

function resolveTarget(context: ResolutionContext, isStore: (file: string) => boolean, collectionOf: CollectionOf,
  verb: string, key: string, dispatchFile: string, reads: SynthesisReads): Node | null {
  const segments = key.split('/');
  const name = segments[segments.length - 1]!;
  const runs = verb === 'commit' ? 'mutations' : 'actions';
  const candidates = context.getNodesByName(name).filter(node => {
    if (node.kind !== 'function' || (!isStore(node.filePath) && collectionOf(node.filePath) === undefined)) return false;
    const cut = node.qualifiedName.lastIndexOf('::');
    const owner = cut < 0 ? '' : node.qualifiedName.slice(0, cut);
    const collection = isCollection(owner) ? owner : collectionOf(node.filePath);
    return collection === undefined || collection === runs;
  });
  const local = segments.length > 1
    ? candidates.find(node => pathHasSegment(node.filePath, segments[segments.length - 2]!))
    : candidates.find(node => node.filePath === dispatchFile);
  const found = local ?? (candidates.length === 1 ? candidates[0]! : null);
  if (!found) reads.read('name', name, true);
  return found;
}

/** Full indexing and replay share dispatch matching, target choice, deduplication and the cap. */
export function createVuexDispatchEvaluator(context: ResolutionContext, collectionOf: CollectionOf, capture: boolean) {
  const reads = new SynthesisReads(VUEX_DISPATCH_BOUNDARY, VUEX_DISPATCH_PASS, capture);
  const view = reads.context(context);
  const stores = new Map<string, boolean>();
  const isStore = (file: string) => reads.memo(stores, file, () => {
    const result = hasStoreSignals(view.readFile(file));
    reads.read('store-signals', file, !result);
    return result;
  });
  const collection = (file: string) => {
    const answer = collectionOf(file);
    reads.read(VUEX_COLLECTION_LOOKUP, file, answer === undefined);
    return answer;
  };

  return (file: string, content: string, active: boolean): VuexSynthesisPartition | undefined => {
    // Keep the original cheap raw gate before stripping comments and testing literals.
    if (!content.includes('dispatch(') && !content.includes('commit(')) return undefined;
    const safe = stripCommentsForRegex(content, /\.(?:jsx?|mjs|cjs)$/.test(file) ? 'javascript' : 'typescript');
    const matches = safe.matchAll(VUEX_DISPATCH_RE);
    let match = matches.next();
    if (match.done) return undefined;
    const proposals: SynthesisProposal[] = [];
    reads.inPartition(file, () => {
      reads.read('source', file);
      reads.read(VUEX_DISPATCH_CANDIDATE, '');
      if (!active) return;
      const lineAt = makeLineAt(safe, 1);
      const nodes = view.getNodesInFile(file);
      const fallback = nodes.find(node => node.kind === 'component');
      const seen = new Set<string>();
      const targets = new Map<string, Node | null>();
      for (; !match.done && proposals.length < VUEX_FANOUT_CAP; match = matches.next()) {
        const verb = match.value[1]!;
        const key = match.value[2]!;
        const line = lineAt(match.value.index!);
        const source = enclosingFn(nodes, line) ?? fallback;
        if (!source) continue;
        const dispatch = `${verb}/${key}`;
        let target = targets.get(dispatch);
        if (target === undefined) {
          target = resolveTarget(view, isStore, collection, verb, key, file, reads);
          targets.set(dispatch, target);
        }
        if (!target || target.id === source.id) continue;
        const pair = `${source.id}>${target.id}`;
        if (seen.has(pair)) continue;
        seen.add(pair);
        if (capture) reads.read(VUEX_DISPATCH_PAIR, JSON.stringify([source.id, target.id]));
        const ordinal = proposals.length;
        proposals.push({
          pass: VUEX_DISPATCH_PASS, ordinal, order: { partition: file, file, offset: 0, ordinal },
          edge: {
            source: source.id, target: target.id, line, kind: 'calls', provenance: 'heuristic',
            metadata: { synthesizedBy: 'vuex-dispatch', via: key, registeredAt: `${file}:${line}` },
          },
        });
      }
    });
    return { boundary: VUEX_DISPATCH_BOUNDARY, pass: VUEX_DISPATCH_PASS, partition: file, reads: reads.reads(file), proposals };
  };
}

/** getAllFiles is in SQLite BINARY path order, followed by each file's emission order. */
export async function vuexDispatchEdges(context: ResolutionContext, onYield: MaybeYield, scope?: {
  active?: boolean;
  capture(partition: VuexSynthesisPartition): void;
}): Promise<Edge[]> {
  const active = scope?.active ?? true;
  const files = context.getAllFiles();
  const owners = new Map<string, Collection>();
  const remember = (claims: CollectionClaims) => {
    for (const [target, collection] of claims) if (!owners.has(target)) owners.set(target, collection);
  };
  let scanned = 0;
  if (scope) {
    const evaluate = createVuexCollectionEvaluator(context);
    for (const file of files) {
      if ((++scanned & 15) === 0) await onYield();
      if (!isVuexSynthesisFile(file)) continue;
      const source = context.readFile(file);
      if (!source) continue;
      const store = evaluate(file, source, active);
      if (!store) continue;
      scope.capture(store.partition);
      remember(store.claims);
    }
  }
  // A non-sealing full pass only needs collection imports if a dispatch consults one.
  let ready = scope !== undefined;
  const collectionOf = (target: string) => {
    if (!ready) {
      ready = true;
      for (const file of files) {
        if (!isVuexSynthesisFile(file)) continue;
        const source = context.readFile(file);
        if (source && VUEX_COLLECTION_IMPORT.test(source) && hasStoreSignals(source)) remember(collectionClaims(context, file));
      }
    }
    return owners.get(target);
  };
  const evaluate = createVuexDispatchEvaluator(context, collectionOf, scope !== undefined);
  const edges: Edge[] = [];
  for (const file of files) {
    if ((++scanned & 15) === 0) await onYield();
    if (!isVuexSynthesisFile(file)) continue;
    const source = context.readFile(file);
    if (!source) continue;
    const result = evaluate(file, source, active);
    if (!result) continue;
    scope?.capture(result);
    for (const { edge } of result.proposals) edges.push(edge);
  }
  const receipt = VUEX_DISPATCH_RECEIPT;
  scope?.capture({ boundary: receipt.boundary, pass: receipt.pass, partition: receipt.partition, reads: [receipt], proposals: [] });
  return edges;
}
