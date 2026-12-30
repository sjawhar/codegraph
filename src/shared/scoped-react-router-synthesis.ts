import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  isReactRouterLinkFile, isReactRouterLinkRoute, REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS,
  REACT_ROUTER_ROUTE_FILE,
} from '../resolution/react-router-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import type { ScopedSynthesisInput } from './scoped-synthesis';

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
