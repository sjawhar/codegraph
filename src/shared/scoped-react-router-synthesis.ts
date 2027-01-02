import type { QueryBuilder } from '../db/queries';
import type { MaybeYield } from '../resolution/cooperative-yield';
import { compareSynthesisPaths } from '../resolution/event-emitter-synthesizer';
import { matchRoute, type RouteTable } from '../resolution/frameworks/expo-router';
import {
  createReactRouterLinkEvaluator, isReactRouterLinkFile, isReactRouterLinkRoute, noReactRouterWrapper,
  reactRouterDynamicReads, reactRouterExactKey, reactRouterLinkDestination, reactRouterLinkReceipt,
  reactRouterRouteMembership, reactRouterRouteRead, reactRouterTableForNodes,
  reactRouterWrapper, reactRouterWrapperKey, REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_CANDIDATE, REACT_ROUTER_LINK_FORMAT,
  REACT_ROUTER_LINK_PAIR, REACT_ROUTER_LINK_PASS, REACT_ROUTER_ROUTE_ANSWER, REACT_ROUTER_ROUTE_DYNAMIC,
  REACT_ROUTER_ROUTE_EXACT, REACT_ROUTER_ROUTE_FILE, REACT_ROUTER_ROUTE_ROOT, REACT_ROUTER_WRAPPER,
  REACT_ROUTER_WRAPPER_READ, type ReactRouterWrapper,
} from '../resolution/react-router-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';

interface ScopedReactRouterSynthesisInput {
  context: ResolutionContext;
  priorReads: ScopedSynthesisInput['prior'];
  /** Include changed membership and paths that moved relative to other retained source paths. */
  changedFiles: Iterable<string>;
  /** Both versions of changed nodes, including post-extraction route nodes. */
  changedNodes: Iterable<Node>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  onYield: MaybeYield;
}

const WORKSPACE_MANIFEST = /(?:^|\/)(?:package\.json|oh-package\.json5|pnpm-workspace\.yaml)$/;

/**
 * Retain the existing proposal stream in its original order. The caller
 * still arbitrates affected pairs using the normal registry proposal lookup.
 */
export async function canRetainReactRouterSynthesis(input: ScopedReactRouterSynthesisInput): Promise<boolean> {
  const { priorReads, context, onYield } = input;
  const boundary = REACT_ROUTER_LINK_BOUNDARY;
  const pass = REACT_ROUTER_LINK_PASS;
  const header = [...priorReads.byPartition(boundary, pass, '')];
  if (header.length !== 2 || !header.some(read => read.lookupKind === 'format' && read.lookupKey === '1' && !read.empty)) {
    return false;
  }
  const domain = header.find(read => read.lookupKind === 'route-domain' && read.lookupKey === '');
  if (!domain) return false;

  const paths = new Set(input.changedFiles);
  for (const node of input.changedNodes) {
    if (isReactRouterLinkRoute(node, context)) return false;
    paths.add(node.filePath);
  }
  if (domain.empty) return true;

  function hasRead(kind: string, key: string): boolean {
    for (const _ of priorReads.byLookup(boundary, pass, kind, key)) return true;
    return false;
  }

  let sourceOrderChanged = false;
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' || kind === 'graph-file' || kind === 'path-exists') paths.add(key);
    if (kind === 'source-order') sourceOrderChanged = true;
    if (hasRead(kind, key)) return false;
    const pause = onYield();
    if (pause) await pause;
  }

  const workspaceRead = hasRead('workspace-set', '') || hasRead('workspace-manifest-inventory', '') ||
    hasRead('project-package-inventory', '');
  // The bounded package walk can also change when directories are added or removed.
  if (workspaceRead && sourceOrderChanged) return false;
  const directories = new Set<string>();
  for (const file of paths) {
    // Route membership can stay byte-identical while a source bundle moves.
    // Both the route table and the link scan retain the order of untouched rows.
    if (hasRead(REACT_ROUTER_ROUTE_FILE, file) || hasRead('source', file) ||
        hasRead('graph-file', file) || hasRead('path-exists', file)) return false;
    // A newly indexed file can introduce JSX or a styled wrapper with no previous reader.
    const indexed = context.isIndexedFile?.(file);
    if (isReactRouterLinkFile(file) && indexed !== false) return false;
    if (workspaceRead && (WORKSPACE_MANIFEST.test(file) || indexed !== true)) return false;
    for (let separator = file.lastIndexOf('/'); separator >= 0; separator = file.lastIndexOf('/', separator - 1)) {
      const dir = file.slice(0, separator);
      if (!dir || directories.has(dir)) break;
      directories.add(dir);
      if (hasRead('path-exists', dir)) return false;
    }
    const pause = onYield();
    if (pause) await pause;
  }

  return true;
}

interface RouterRegistryUpdate {
  source: string;
  target: string;
  pass: string;
  proposals: SynthesisProposal[];
}

interface ScopedReactRouterSynthesis {
  settledPasses: string[];
  derivedPartitions: DerivedPartitionUpdate[];
  proposalReplacements: SynthesisProposalReplacement[];
  registryUpdates: RouterRegistryUpdate[];
  incompatibleReceipt?: boolean;
  work: { linkFiles: number; wrapperFiles: number; routeAnswers: number };
}

const ROUTER_LOOKUP_KINDS = new Set([REACT_ROUTER_ROUTE_ROOT, REACT_ROUTER_ROUTE_EXACT, REACT_ROUTER_ROUTE_DYNAMIC]);

function compareRoutes(left: Node, right: Node): number {
  // Same order as QueryBuilder.getNodesByKind('route').
  return compareSynthesisPaths(left.filePath, right.filePath) || left.startLine - right.startLine ||
    compareSynthesisPaths(left.id, right.id);
}

export async function planScopedReactRouterSynthesis(
  input: ScopedReactRouterSynthesisInput & {
    queries: Pick<QueryBuilder, 'getFileByPath'>;
    activePasses: ReadonlySet<string>;
    wasActive: boolean;
    active: boolean;
  },
): Promise<ScopedReactRouterSynthesis> {
  const { priorReads, context, onYield } = input;
  const boundary = REACT_ROUTER_LINK_BOUNDARY;
  const pass = REACT_ROUTER_LINK_PASS;
  const result: ScopedReactRouterSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [],
    work: { linkFiles: 0, wrapperFiles: 0, routeAnswers: 0 },
  };
  const settle = input.activePasses.has(pass);
  if (!settle && (input.active || input.wasActive)) return result;
  const lookup = (kind: string, key: string) => priorReads.byLookup(boundary, pass, kind, key);
  const partitionReads = (partition: string) => priorReads.byPartition(boundary, pass, partition);
  const header = [...partitionReads('')];
  if (header.length !== 1 || header[0]!.lookupKind !== 'format' ||
      header[0]!.lookupKey !== REACT_ROUTER_LINK_FORMAT || header[0]!.empty === input.wasActive) {
    if (!settle) return result;
    if (input.active && input.wasActive && await canRetainReactRouterSynthesis(input)) result.settledPasses.push(pass);
    else result.incompatibleReceipt = true;
    return result;
  }
  if (input.active !== input.wasActive) result.derivedPartitions.push(reactRouterLinkReceipt(input.active));
  function replace(partition: string, keys: readonly { kind: string; key: string }[]): void {
    result.derivedPartitions.push({ boundary, pass, partition, reads: keys.map(({ kind, key }) => ({
      boundary, pass, partition, lookupKind: kind, lookupKey: key, empty: false,
    })) });
  }

  const routeChanges = new Set<string>();
  const newRoutes = new Map<string, Set<string>>();
  const changedRouteLookups = new Map<string, { kind: string; key: string }>();
  const routeIds = new Set<string>();
  for (const node of input.changedNodes) if (node.kind === 'route') routeIds.add(node.id);
  for (const id of routeIds) {
    const pause = onYield();
    if (pause) await pause;
    const partition = `route:${id}`;
    const old = [...partitionReads(partition)];
    const node = context.getNodeById?.(id);
    const keys = node ? reactRouterRouteMembership(context, node) : [];
    if (node && keys.length) keys.push({ kind: REACT_ROUTER_ROUTE_FILE, key: node.filePath });
    const addresses = new Set(keys.map(({ kind, key }) => JSON.stringify([kind, key])));
    if (addresses.size === old.length && old.every(row => addresses.has(JSON.stringify([row.lookupKind, row.lookupKey])))) continue;
    routeChanges.add(id);
    for (const { lookupKind: kind, lookupKey: key } of old) {
      if (ROUTER_LOOKUP_KINDS.has(kind)) changedRouteLookups.set(JSON.stringify([kind, key]), { kind, key });
    }
    for (const { kind, key } of keys) {
      if (!ROUTER_LOOKUP_KINDS.has(kind)) continue;
      const address = JSON.stringify([kind, key]);
      changedRouteLookups.set(address, { kind, key });
      let members = newRoutes.get(address);
      if (!members) newRoutes.set(address, (members = new Set()));
      members.add(id);
    }
    replace(partition, keys);
  }

  function* routeMembers(kind: string, key: string): IterableIterator<string> {
    for (const id of newRoutes.get(JSON.stringify([kind, key])) ?? []) yield id;
    for (const row of lookup(kind, key)) {
      if (!row.partition.startsWith('route:') || row.empty) throw new Error('Invalid React Router route member');
      const id = row.partition.slice('route:'.length);
      if (!routeChanges.has(id)) yield id;
    }
  }
  const roots = new Map<string, boolean>();
  function hasRoot(root: string): boolean {
    let present = roots.get(root);
    if (present === undefined) {
      for (const _ of routeMembers(REACT_ROUTER_ROUTE_ROOT, root)) {
        present = true;
        break;
      }
      roots.set(root, (present ??= false));
    }
    return present;
  }
  function table(root: string, ids: Iterable<string>): RouteTable | undefined {
    const nodes: Node[] = [];
    for (const id of ids) {
      const node = context.getNodeById?.(id);
      if (!node) throw new Error(`Missing React Router route member ${id}`);
      nodes.push(node);
    }
    return reactRouterTableForNodes(context, nodes.sort(compareRoutes)).byRoot.get(root);
  }
  const exactRoutes = new Map<string, Node | null>();
  const dynamicTables = new Map<string, RouteTable | undefined>();
  const routeInput = {
    hasRoot,
    exact(root: string, path: string): Node | null {
      const key = reactRouterExactKey(root, path);
      if (exactRoutes.has(key)) return exactRoutes.get(key)!;
      const target = table(root, routeMembers(REACT_ROUTER_ROUTE_EXACT, key))?.exact.get(path) ?? null;
      exactRoutes.set(key, target);
      return target;
    },
    dynamic(root: string, segments: string[]): Node | null {
      const keys = reactRouterDynamicReads(root, segments);
      const address = JSON.stringify(keys);
      if (!dynamicTables.has(address)) {
        const ids = new Set<string>();
        for (const key of keys) for (const id of routeMembers(REACT_ROUTER_ROUTE_DYNAMIC, key)) ids.add(id);
        dynamicTables.set(address, table(root, ids));
      }
      const candidates = dynamicTables.get(address);
      return candidates ? matchRoute(segments, candidates) : null;
    },
  };

  const direct = new Set<string>();
  const affectedRoutes = new Set<string>();
  function select(kind: string, key: string, selected = direct): void {
    for (const read of lookup(kind, key)) {
      if (!read.partition.startsWith('link:')) throw new Error('Invalid React Router link reader');
      selected.add(read.partition.slice('link:'.length));
    }
  }
  if (input.active !== input.wasActive) select(REACT_ROUTER_LINK_CANDIDATE, '');
  for (const { kind, key } of changedRouteLookups.values()) {
    const pause = onYield();
    if (pause) await pause;
    if (kind === REACT_ROUTER_ROUTE_ROOT) {
      let previouslyPresent = false;
      for (const _ of lookup(kind, key)) {
        previouslyPresent = true;
        break;
      }
      if (previouslyPresent !== hasRoot(key)) select(reactRouterRouteRead(kind), key);
    } else {
      select(reactRouterRouteRead(kind), key, affectedRoutes);
    }
  }

  const dirtySources = new Set(input.changedFiles);
  const paths = new Set(dirtySources);
  const addresses = new Set<string>();
  const directories = new Set<string>();
  for (const { kind, key } of input.changedLookups) {
    const address = JSON.stringify([kind, key]);
    if (addresses.has(address)) continue;
    addresses.add(address);
    if (kind === 'source' || kind === 'path-exists') dirtySources.add(key);
    if (kind === 'source' || kind === 'graph-file' || kind === 'path-exists') paths.add(key);
    if (kind === 'source-order') {
      select('workspace-manifest-inventory', '');
      select('project-package-inventory', '');
    }
    select(kind, key);
    const pause = onYield();
    if (pause) await pause;
  }
  for (const file of paths) {
    if (isReactRouterLinkFile(file)) direct.add(file);
    for (let slash = file.lastIndexOf('/'); slash > 0; slash = file.lastIndexOf('/', slash - 1)) {
      const directory = file.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
      select('path-exists', directory);
    }
    if (WORKSPACE_MANIFEST.test(file)) {
      select('workspace-set', '');
      select('workspace-manifest-inventory', '');
      select('project-package-inventory', '');
      select('declared-package', '');
    }
    const pause = onYield();
    if (pause) await pause;
  }

  const wrappers = new Map<string, ReactRouterWrapper>();
  function wrapper(file: string): ReactRouterWrapper {
    if (!isReactRouterLinkFile(file)) return noReactRouterWrapper;
    const cached = wrappers.get(file);
    if (cached) return cached;
    const partition = `wrapper:${file}`;
    const [previous, extra] = partitionReads(partition);
    const oldKey = previous?.lookupKey;
    if (previous && (extra || previous.lookupKind !== REACT_ROUTER_WRAPPER || previous.empty)) {
      throw new Error('Invalid React Router wrapper receipt');
    }
    let next: ReactRouterWrapper;
    if (oldKey !== undefined && !dirtySources.has(file)) {
      const [defaultExport, ...names]: [boolean, ...string[]] = JSON.parse(oldKey);
      next = { default: defaultExport, names: new Set(names) };
    } else {
      const indexed = input.queries.getFileByPath(file);
      next = indexed ? reactRouterWrapper(context, file) : noReactRouterWrapper;
      if (indexed) result.work.wrapperFiles++;
      const key = reactRouterWrapperKey(next);
      if (indexed && key !== oldKey) replace(partition, [{ kind: REACT_ROUTER_WRAPPER, key }]);
      else if (!indexed && previous) replace(partition, []);
      if (dirtySources.has(file) && key !== (oldKey ?? reactRouterWrapperKey(noReactRouterWrapper))) {
        select(REACT_ROUTER_WRAPPER_READ, file);
      }
    }
    wrappers.set(file, next);
    return next;
  }
  for (const file of dirtySources) {
    wrapper(file);
    const pause = onYield();
    if (pause) await pause;
  }

  const checkedAnswers = new Map<string, boolean>();
  for (const file of affectedRoutes) {
    const pause = onYield();
    if (pause) await pause;
    if (direct.has(file)) continue;
    for (const { lookupKind, lookupKey } of partitionReads(`link:${file}`)) {
      if (lookupKind !== REACT_ROUTER_ROUTE_ANSWER) continue;
      let changed = checkedAnswers.get(lookupKey);
      if (changed === undefined) {
        const [root, segments, oldId]: [string, string[], string | null] = JSON.parse(lookupKey);
        const exact = reactRouterExactKey(root, '/' + segments.join('/'));
        const touched = changedRouteLookups.has(JSON.stringify([REACT_ROUTER_ROUTE_EXACT, exact])) ||
          reactRouterDynamicReads(root, segments).some(key => changedRouteLookups.has(JSON.stringify([REACT_ROUTER_ROUTE_DYNAMIC, key])));
        if (!touched) continue;
        const current = reactRouterLinkDestination(routeInput, root, segments)?.id ?? null;
        result.work.routeAnswers++;
        checkedAnswers.set(lookupKey, (changed = current !== oldId));
      }
      if (changed) {
        direct.add(file);
        break;
      }
    }
  }

  const touched = new Map<string, RouterRegistryUpdate>();
  function pair(key: string): RouterRegistryUpdate {
    let delta = touched.get(key);
    if (!delta) {
      const [source, target]: [string, string] = JSON.parse(key);
      touched.set(key, (delta = { source, target, pass, proposals: [] }));
    }
    return delta;
  }
  function publish(partition: string, reads: readonly DerivedRead[], proposals: readonly SynthesisProposal[]): void {
    result.derivedPartitions.push({ boundary, pass, partition, reads });
    if (!settle) return;
    result.proposalReplacements.push({ pass, partition, proposals });
    for (const proposal of proposals) pair(JSON.stringify([proposal.edge.source, proposal.edge.target])).proposals.push(proposal);
  }
  const evaluate = createReactRouterLinkEvaluator(context, { ...routeInput, wrapper, active: input.active },
    ({ partition, reads, proposals }) => publish(partition, reads, proposals));
  for (const file of [...direct].sort(compareSynthesisPaths)) {
    const pause = onYield();
    if (pause) await pause;
    const partition = `link:${file}`;
    const previous = [...partitionReads(partition)];
    for (const row of previous) if (row.lookupKind === REACT_ROUTER_LINK_PAIR) pair(row.lookupKey);
    if (input.queries.getFileByPath(file)) {
      if (context.readFile(file) === null) throw new Error(`Cannot read indexed React Router link source ${file}`);
      result.work.linkFiles++;
      evaluate(file);
    } else if (previous.length) {
      publish(partition, [], []);
    }
  }
  result.registryUpdates = [...touched.values()];
  if (settle) result.settledPasses.push(pass);
  return result;
}
