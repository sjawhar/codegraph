/**
 * The Python root set in a shared index (ruling 202). The base stores its
 * root set in project_metadata `shared_python_roots`, written in the seal
 * transaction, and each overlay a replay publishes (keyed or full) stores
 * the set its stamp digests. A keyed sync whose change cannot move a root
 * takes the set from a row that digests to its predecessor's
 * `python_root_fingerprint`: the module search then probes the index path by
 * path (import-resolver.ts stagedPythonModuleIndex) and the stamp stays. Any
 * other sync builds the whole index, as a fresh index does.
 */
import * as path from 'node:path';
import { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { PYTHON_ROOTS_METADATA_KEY } from '../index';
import { ReferenceResolver } from '../resolution';
import { PYTHON_TOOL_CONFIGS, pythonRootsDigest } from '../resolution/import-resolver';
import type { PythonRoots } from '../resolution/types';

export const PYTHON_ROOTS_ROW = 'shared_python_roots';
const ROW_VERSION = 1;

export function encodePythonRoots(roots: PythonRoots): string {
  return JSON.stringify({ version: ROW_VERSION, projectRoots: roots.projectRoots, localRoots: roots.localRoots });
}

function decodePythonRoots(value: unknown): PythonRoots | undefined {
  if (typeof value !== 'string') return undefined;
  let stored: { version?: unknown; projectRoots?: unknown; localRoots?: unknown } | null;
  try { stored = JSON.parse(value); } catch { return undefined; }
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every(item => typeof item === 'string');
  if (stored?.version !== ROW_VERSION || !strings(stored.projectRoots) || !Array.isArray(stored.localRoots) ||
      !stored.localRoots.every(entry => strings(entry) && entry.length === 2)) return undefined;
  return { projectRoots: stored.projectRoots, localRoots: stored.localRoots as Array<[string, string]> };
}

/** The base's row: the root set of its indexed files and its configs, as the build's stamp digests it. */
export function basePythonRoots(db: SqliteDatabase, root: string): string {
  let roots: PythonRoots | undefined;
  new ReferenceResolver(root, new QueryBuilder(db)).getPythonRootFingerprint(undefined, found => { roots = found; });
  if (!roots) throw new Error('The Python root set of the base was not computed');
  return encodePythonRoots(roots);
}

/**
 * A changed path that is an input of the root set by its name: a build or
 * tool config, a `setup.py` or an `__init__.py`. The selection touches
 * ('python-root-set','') for these and for a folder that gains or loses its
 * first `.py` file; this check holds without the bundles that a config
 * touch there needs.
 */
export function isPythonRootInput(file: string): boolean {
  const name = path.posix.basename(file);
  return PYTHON_TOOL_CONFIGS.has(name) || name === 'pyproject.toml' || name === 'setup.cfg' ||
    name === 'setup.py' || name === '__init__.py';
}

/**
 * The root set a keyed sync stages, or undefined when it must build the
 * whole index. The predecessor's stamp is the digest of its root set
 * (pythonRootFingerprint), so a row whose roots digest to it holds that set:
 * the predecessor's own row, or the base's when the predecessor kept the
 * base's roots. An empty stamp (no Python file) never matches a digest.
 */
export function stageReplayPythonRoots(db: SqliteDatabase, predecessor: 'base' | 'prior_overlay'): PythonRoots | undefined {
  const read = (schema: string, key: string): unknown =>
    db.prepare(`SELECT value FROM ${schema}.project_metadata WHERE key = ?`).get(key)?.value;
  const stamp = read(predecessor, PYTHON_ROOTS_METADATA_KEY);
  if (typeof stamp !== 'string' || stamp === '') return undefined;
  for (const schema of predecessor === 'base' ? ['base'] : ['prior_overlay', 'base']) {
    const roots = decodePythonRoots(read(schema, PYTHON_ROOTS_ROW));
    if (roots && pythonRootsDigest(roots) === stamp) return roots;
  }
  return undefined;
}
