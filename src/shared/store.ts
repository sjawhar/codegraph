import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { getCodeGraphDir } from '../directory';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { CodeGraphPackageVersion } from '../mcp/version';
import type { SharedCheckout } from './config';
import { ownedEntry, missing } from './files';
import { SHARED_DIFFERENCES_KEY } from './attachment';
import { isInputWitness, type InputWitness } from './witnesses';
import type { InputFile } from './snapshot';

export const engine = {
  cli: CodeGraphPackageVersion,
  extraction: EXTRACTION_VERSION,
  schema: CURRENT_SCHEMA_VERSION,
  search: 1,
  resolutionInputs: 2,
};
export const engineId = JSON.stringify(engine);
const engineHash = createHash('sha256').update(engineId).digest('hex');
export const overlayName = `overlay-${engineHash}.db`;

export interface BaseManifest {
  repo: string;
  generation: string;
  parent: string | null;
  commit: string;
  tree: string;
  engine: typeof engine;
  extractionInputs: InputFile[];
  resolutionInputs: InputWitness[];
  files: Array<{ path: string; size: number; contentHash: string; blob: string | null; language: string }>;
}

export type SharedState = 'ready' | 'not-initialized' | 'base-missing' | 'needs-rebase' | 'incompatible';

export interface SharedIndex {
  mode: 'shared';
  repo: string;
  store: string;
  generation: string | null;
  differences: number | null;
  state: SharedState;
  refusal?: string;
}

export const META = {
  repo: 'shared_repo',
  generation: 'shared_generation',
  engine: 'shared_engine',
  differences: SHARED_DIFFERENCES_KEY,
  refusal: 'shared_refusal',
};

export class SharedIndexError extends Error {
  constructor(readonly state: SharedState, readonly detail: string) {
    super(`${state}: ${detail}`);
  }
}

function generationName(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

export function generationDirectory(repoDir: string, generation: string): string {
  if (!generationName(generation)) throw new SharedIndexError('incompatible', 'Invalid base generation identifier');
  return path.join(repoDir, 'bases', generation);
}

export function newest(repoDir: string): string | null {
  const filename = path.join(repoDir, 'newest');
  try { ownedEntry(filename); } catch (error) { if (missing(error)) return null; throw error; }
  const generation = fs.readFileSync(filename, 'utf8').trimEnd();
  if (!generationName(generation)) throw new SharedIndexError('incompatible', 'Invalid newest generation pointer');
  return generation;
}

export function readManifest(repoDir: string, generation: string): BaseManifest {
  const dir = generationDirectory(repoDir, generation);
  ownedEntry(dir, true);
  const filename = path.join(dir, 'manifest.json');
  ownedEntry(filename);
  const value: BaseManifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (value.generation !== generation || JSON.stringify(value.engine) !== engineId ||
    !Array.isArray(value.extractionInputs) ||
    !value.extractionInputs.every((entry, index, inputs) =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[0].length > 0 &&
      (index === 0 || inputs[index - 1]![0] < entry[0]) &&
      typeof entry[1] === 'string' && /^[\da-f]{64}$/.test(entry[1])) ||
    !Array.isArray(value.files) || !value.files.length ||
    !Array.isArray(value.resolutionInputs) || !value.resolutionInputs.every(isInputWitness)) {
    throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
  }
  return value;
}

export function overlayPath(checkout: SharedCheckout): string {
  return path.join(getCodeGraphDir(checkout.root), overlayName);
}

function metadata(connection: DatabaseConnection, schema: 'main' | 'base'): Map<string, string> {
  return new Map(connection.getDb().prepare(`SELECT key, value FROM ${schema}.project_metadata WHERE key IN (?, ?, ?, ?)`)
    .all(META.repo, META.generation, META.engine, META.refusal).map((row) => [row.key, row.value]));
}

export function locateSharedIndex(checkout: SharedCheckout): { status: SharedIndex; base: string | null } {
  const { repoDir, store, repository: { repo } } = checkout;
  const status: SharedIndex = { mode: 'shared', repo, store, generation: null, differences: null, state: 'base-missing' };
  status.generation = newest(repoDir);
  if (!status.generation) return { status, base: null };
  const overlay = overlayPath(checkout);
  let saved: Map<string, string>;
  try {
    ownedEntry(path.dirname(overlay), true);
    ownedEntry(overlay);
    const db = DatabaseConnection.open(overlay, { readOnly: true });
    try { saved = metadata(db, 'main'); } finally { db.close(); }
  } catch (error) {
    if (!missing(error)) throw error;
    status.state = 'not-initialized';
    return { status, base: null };
  }
  const generation = saved.get(META.generation);
  if (saved.get(META.repo) !== repo || saved.get(META.engine) !== engineId || !generationName(generation)) {
    status.state = 'incompatible';
    return { status, base: null };
  }
  status.generation = generation;
  const baseDir = generationDirectory(repoDir, generation);
  const base = path.join(baseDir, 'codegraph.db');
  try {
    ownedEntry(baseDir, true);
    ownedEntry(base);
    ownedEntry(path.join(baseDir, 'manifest.json'));
  } catch (error) {
    if (!missing(error)) throw error;
    status.state = 'needs-rebase';
    return { status, base: null };
  }
  if (saved.has(META.refusal)) {
    status.state = 'needs-rebase';
    status.refusal = saved.get(META.refusal)!;
  } else {
    status.state = 'ready';
  }
  return { status, base };
}

export function openSharedIndex(checkout: SharedCheckout): { status: SharedIndex; connection: DatabaseConnection | null } {
  const { status, base } = locateSharedIndex(checkout);
  if (!base || status.state !== 'ready') return { status, connection: null };
  const { repo, generation } = status;
  const connection = DatabaseConnection.openShared(overlayPath(checkout), base);
  try {
    const donor = metadata(connection, 'base');
    // Read overlay metadata again on the attached handle: a writer may have
    // published a different overlay while we were acquiring the base lease.
    const actual = metadata(connection, 'main');
    if (donor.get(META.repo) !== repo || donor.get(META.engine) !== engineId || donor.get(META.generation) !== generation ||
      actual.get(META.repo) !== repo || actual.get(META.engine) !== engineId || actual.get(META.generation) !== generation) {
      connection.close();
      status.state = 'incompatible';
      return { status, connection: null };
    }
    if (actual.has(META.refusal)) {
      connection.close();
      status.state = 'needs-rebase';
      status.refusal = actual.get(META.refusal)!;
      return { status, connection: null };
    }
    const differences = connection.sharedDifferenceCount;
    if (differences === null) {
      throw new SharedIndexError('incompatible', 'Invalid overlay difference count');
    }
    status.differences = differences;
    status.state = 'ready';
    return { status, connection };
  } catch (error) {
    connection.close();
    throw error;
  }
}

export function readFailure(status: SharedIndex): SharedIndexError {
  if (status.state === 'base-missing') return new SharedIndexError(status.state, `Run "codegraph base build --repo ${status.repo}" on the host`);
  if (status.state === 'not-initialized') return new SharedIndexError(status.state, 'Run "codegraph init" in this checkout');
  if (status.refusal !== undefined) return new SharedIndexError(status.state, status.refusal);
  return new SharedIndexError(status.state, `The shared checkout cannot use base ${status.generation}`);
}
