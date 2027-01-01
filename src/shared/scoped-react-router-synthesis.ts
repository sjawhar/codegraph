import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  isReactRouterLinkFile, isReactRouterLinkRoute, REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS,
  REACT_ROUTER_ROUTE_FILE, reactRouterFileReads,
} from '../resolution/react-router-synthesizer';
import type { ResolutionContext } from '../resolution/types';
import type { Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { DerivedRead } from './resolution-dependencies';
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
  /**
   * Receives the changed files' own `wrapper:` and `link:` partitions that the
   * edit changed, re-derived. Publish them only when the result is true.
   */
  collect?: (update: DerivedPartitionUpdate) => void;
}

const WORKSPACE_MANIFEST = /(?:^|\/)(?:package\.json|oh-package\.json5|pnpm-workspace\.yaml)$/;

/** A changed file's source is read in its own partitions only: the wrapper scan and the link scan. */
function ownPartition(read: DerivedRead, file: string): boolean {
  return read.partition === `wrapper:${file}` || read.partition === `link:${file}`;
}

function readsEqual(a: readonly DerivedRead[], b: readonly DerivedRead[]): boolean {
  const key = (read: DerivedRead) => JSON.stringify([read.lookupKind, read.lookupKey, read.empty]);
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.length === right.length && left.every((entry, i) => entry === right[i]);
}

/**
 * Retain the existing proposal stream in its original order. The caller
 * still arbitrates affected pairs using the normal registry proposal lookup.
 *
 * A changed file keeps the stream only when its own inputs prove it adds no
 * proposal before or after the edit: it was and is no styled(Link) wrapper,
 * its old link scan stopped before the file's nodes (so it emitted nothing),
 * and its new link scan stops at the source test. No other partition may read
 * the file. Its re-derived partitions go to `collect`.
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
  /** A read of the file's source outside its own wrapper and link partitions. */
  function hasForeignSourceRead(file: string): boolean {
    for (const read of priorReads.byLookup(boundary, pass, 'source', file)) if (!ownPartition(read, file)) return true;
    return false;
  }
  const updates: DerivedPartitionUpdate[] = [];

  let sourceOrderChanged = false;
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' || kind === 'graph-file' || kind === 'path-exists') paths.add(key);
    if (kind === 'source-order') sourceOrderChanged = true;
    // The per-file proof below decides a file's source read in its own partitions.
    if (kind === 'source' ? hasForeignSourceRead(key) : hasRead(kind, key)) return false;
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
    // A `graph-file` read of the file is its old link scan reaching its nodes: it may have emitted.
    if (hasRead(REACT_ROUTER_ROUTE_FILE, file) || hasForeignSourceRead(file) ||
        hasRead('graph-file', file) || hasRead('path-exists', file)) return false;
    const indexed = context.isIndexedFile?.(file);
    if (isReactRouterLinkFile(file)) {
      const wrapper = [...priorReads.byPartition(boundary, pass, `wrapper:${file}`)];
      const link = [...priorReads.byPartition(boundary, pass, `link:${file}`)];
      // A wrapper's old scan found 'styled' and read the file; a non-wrapper's is one empty source read.
      if (wrapper.length > 1 || wrapper.some(read => read.lookupKind !== 'source' || read.lookupKey !== file || !read.empty)) {
        return false;
      }
      if (indexed === false) {
        // Removed from the domain: clear what the file's scans recorded.
        if (wrapper.length) updates.push({ boundary, pass, partition: `wrapper:${file}`, reads: [] });
        if (link.length) updates.push({ boundary, pass, partition: `link:${file}`, reads: [] });
      } else {
        // A newly indexed file has no wrapper scan yet: whether the table serves it needs the route population.
        if (!wrapper.length) return false;
        const next = reactRouterFileReads(context, file, link.length > 0);
        if (!next) return false;
        for (const update of next) {
          if (!readsEqual(update.partition === `wrapper:${file}` ? wrapper : link, update.reads)) updates.push(update);
        }
      }
    }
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

  for (const update of updates) input.collect?.(update);
  return true;
}
