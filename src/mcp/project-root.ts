import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { resolveServerRoot, type ServerRootResolution } from '../directory';
import type CodeGraph from '../index';
import { sharedCheckout } from '../shared/config';
import { isPerCheckoutGraph } from '../shared/read-provenance';
import { sensitiveDirectoryRefusal } from '../utils';

export const SHARED_CHECKOUT_GUIDANCE =
  'This checkout uses a shared CodeGraph index. MCP tools cannot query it. ' +
  'Use the CodeGraph CLI from the checkout instead.';

export class McpSharedCheckoutError extends Error {
  constructor() {
    super(SHARED_CHECKOUT_GUIDANCE);
  }
}

export function requirePerCheckoutGraph(graph: CodeGraph, projectRoot: string): CodeGraph {
  try {
    if (!isPerCheckoutGraph(graph, projectRoot)) throw new McpSharedCheckoutError();
    return graph;
  } catch (error) {
    graph.close();
    throw error;
  }
}

/** Check the checkout itself, even when index discovery would walk past it. */
export function isMcpSharedCheckout(location: string): boolean {
  if (!process.env.CODEGRAPH_SHARED_CONFIG) return false;
  let directory = resolve(location);
  // A missing path can include components below a file, so check existence before stat.
  while (!existsSync(directory) || !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
  return sharedCheckout(directory, { checkUnlistedOverlay: true }) !== null;
}

export function resolveMcpServerRoot(
  searchFrom: string,
  opts?: Parameters<typeof resolveServerRoot>[1],
): ServerRootResolution & { shared: boolean } {
  const refusal = sensitiveDirectoryRefusal(searchFrom);
  if (refusal || isMcpSharedCheckout(searchFrom)) {
    return { root: null, viaSubScan: false, candidates: [], refusal, shared: refusal === null };
  }
  const result = resolveServerRoot(searchFrom, opts);
  const shared = !result.refusal && result.root !== null &&
    result.root !== resolve(searchFrom) && isMcpSharedCheckout(result.root);
  return shared
    ? { root: null, viaSubScan: false, candidates: [], refusal: null, shared }
    : { ...result, shared };
}
