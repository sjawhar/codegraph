import type { SqliteDatabase } from '../db/sqlite-adapter';
import { requireIntact } from './replay-refusals';

export const BASE_SOURCE_PATHS = 'shared_dependency_source_paths';

export function readBaseSourcePaths(db: SqliteDatabase): readonly string[] | undefined {
  const row = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get(BASE_SOURCE_PATHS);
  return row && decodeSourcePaths(row.value);
}

/** Decode a stored source-order receipt; its writers store JSON of a duplicate-free path list, so anything else is damage. */
export function decodeSourcePaths(value: string): readonly string[] {
  let paths: unknown;
  try {
    paths = JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    paths = undefined;
  }
  requireIntact(Array.isArray(paths) && paths.every(file => typeof file === 'string') &&
    new Set(paths).size === paths.length, 'invalid-source-order-receipt');
  return paths;
}

/** Untouched runs in the increasing subsequence keep their previous relative order. */
export function movedSourcePaths(
  previous: readonly string[], positions: ReadonlyMap<string, number>, touched: ReadonlySet<string>,
): ReadonlySet<string> {
  const retained = previous.filter(path => !touched.has(path) && positions.has(path));
  if (retained.every((path, index) => index === 0 || positions.get(retained[index - 1]!)! < positions.get(path)!)) {
    return new Set();
  }
  const tails: number[] = [];
  const predecessors: number[] = [];
  for (const [index, path] of retained.entries()) {
    const position = positions.get(path)!;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (positions.get(retained[tails[mid]!]!)! < position) lo = mid + 1;
      else hi = mid;
    }
    predecessors[index] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = index;
  }
  const moved = new Set(retained);
  for (let index = tails[tails.length - 1]!; index >= 0; index = predecessors[index]!) {
    moved.delete(retained[index]!);
  }
  return moved;
}
