import { join, resolve } from 'node:path';
import { getCodeGraphDir } from '../directory';
import type { CodeGraph } from '../index';

/** Verify the opened connection, since the source list can change during open. */
export function isPerCheckoutGraph(graph: CodeGraph, projectRoot: string): boolean {
  // Keep this at the consumer boundary until CodeGraph can expose a lease's provenance.
  const connection = graph['db'];
  if (connection?.sharedDifferenceCount !== null) return false;
  const expected = join(getCodeGraphDir(resolve(projectRoot)), 'codegraph.db');
  if (process.platform === 'linux' && process.env.CODEGRAPH_SHARED_CONFIG) {
    return connection.isVerifiedLegacyFile?.(expected) === true;
  }
  return connection.getPath?.() === expected;
}
