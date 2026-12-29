import { join, resolve } from 'node:path';
import { getCodeGraphDir } from '../directory';
import type { CodeGraph } from '../index';

/** Verify the opened connection, since the source list can change during open. */
export function isPerCheckoutGraph(graph: CodeGraph, projectRoot: string): boolean {
  // Keep this check local to the consumer until CodeGraph exposes the identity
  // bound to its leased connection.
  const connection = graph['db'];
  return connection?.sharedDifferenceCount === null &&
    typeof connection.getPath === 'function' &&
    connection.getPath() === join(getCodeGraphDir(resolve(projectRoot)), 'codegraph.db');
}
