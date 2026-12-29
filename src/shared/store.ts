import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir } from '../directory';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { CodeGraphPackageVersion } from '../mcp/version';
import type { SharedCheckout } from './config';
import { ownedEntry, missing } from './files';
import { attachImmutableBase, SHARED_DIFFERENCES_KEY } from './attachment';
import { isInputWitness, type InputWitness } from './witnesses';
import type { InputFile } from './snapshot';

export const engine = {
  cli: CodeGraphPackageVersion,
  extraction: EXTRACTION_VERSION,
  schema: CURRENT_SCHEMA_VERSION,
  search: 1,
  resolutionInputs: 4,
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

function readBaseManifest(dir: string, generation: string): BaseManifest {
  ownedEntry(dir, true);
  const filename = path.join(dir, 'manifest.json');
  ownedEntry(filename);
  const value: BaseManifest | null = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (!value || value.generation !== generation || typeof value.repo !== 'string' ||
    !value.engine || typeof value.engine.cli !== 'string' || !value.engine.cli ||
    ![value.engine.extraction, value.engine.schema, value.engine.search, value.engine.resolutionInputs]
      .every((version) => Number.isSafeInteger(version) && version > 0) ||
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

export function readManifest(repoDir: string, generation: string): BaseManifest {
  const value = readBaseManifest(generationDirectory(repoDir, generation), generation);
  if (JSON.stringify(value.engine) !== engineId) {
    throw new SharedIndexError('incompatible', `Invalid base manifest for ${generation}`);
  }
  return value;
}

export function readReusableBase(repoDir: string, generation: string, repo: string): BaseManifest | null {
  const dir = generationDirectory(repoDir, generation);
  ownedEntry(path.dirname(dir), true);
  const manifest = readBaseManifest(dir, generation);
  if (manifest.repo !== repo) throw new SharedIndexError('incompatible', 'Published base belongs to another repository');
  const database = path.join(dir, 'codegraph.db');
  ownedEntry(database);
  ownedEntry(path.join(dir, 'lease'));
  const publishedEngine = JSON.stringify(manifest.engine);
  const { db } = createDatabase(':memory:');
  try {
    attachImmutableBase(db, database);
    const donor = metadata(db, 'base');
    if (donor.get(META.repo) !== repo || donor.get(META.generation) !== generation || donor.get(META.engine) !== publishedEngine) {
      throw new SharedIndexError('incompatible', `Base database metadata does not match the manifest for ${generation}`);
    }
    if (publishedEngine === engineId) return manifest;
    if (db.pragma('base.quick_check', { simple: true }) !== 'ok') {
      throw new SharedIndexError('incompatible', `Base database validation failed for ${generation}`);
    }
    return null;
  } finally {
    db.close();
  }
}

export function overlayPath(checkout: SharedCheckout): string {
  return path.join(getCodeGraphDir(checkout.root), overlayName);
}

export function refusalMarkerPath(overlay: string): string {
  return `${overlay}.refusal`;
}

interface RefusalMarker {
  generation: string;
  head: string;
  reason: string;
}

export function readRefusalMarker(overlay: string): RefusalMarker | null {
  const filename = refusalMarkerPath(overlay);
  try {
    ownedEntry(filename);
    const marker = JSON.parse(fs.readFileSync(filename, 'utf8')) as Partial<RefusalMarker> | null;
    if (!marker || !generationName(marker.generation) ||
        typeof marker.head !== 'string' || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(marker.head) ||
        typeof marker.reason !== 'string' || !marker.reason) {
      throw new SharedIndexError('incompatible', 'Invalid shared refusal marker');
    }
    return { generation: marker.generation, head: marker.head, reason: marker.reason };
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function metadata(db: SqliteDatabase, schema: 'main' | 'base'): Map<string, string> {
  return new Map(db.prepare(`SELECT key, value FROM ${schema}.project_metadata WHERE key IN (?, ?, ?, ?)`)
    .all(META.repo, META.generation, META.engine, META.refusal).map((row) => [row.key, row.value]));
}

export function openSharedIndex(
  checkout: SharedCheckout,
  purpose: 'read' | 'verify' = 'read',
): { status: SharedIndex; connection: DatabaseConnection | null } {
  const { repoDir, store, repository: { repo } } = checkout;
  const status: SharedIndex = { mode: 'shared', repo, store, generation: null, differences: null, state: 'base-missing' };
  const overlay = overlayPath(checkout);
  let saved: Map<string, string>;
  let marker: RefusalMarker | null;
  try {
    ownedEntry(path.dirname(overlay), true);
    ownedEntry(overlay);
    marker = readRefusalMarker(overlay);
    if (purpose === 'read' && marker) {
      status.generation = marker.generation;
      status.state = 'needs-rebase';
      status.refusal = marker.reason;
      return { status, connection: null };
    }
    status.generation = newest(repoDir);
    if (!status.generation) return { status, connection: null };
    const db = DatabaseConnection.open(overlay, { readOnly: true });
    try { saved = metadata(db.getDb(), 'main'); } finally { db.close(); }
  } catch (error) {
    if (!missing(error)) throw error;
    status.generation ??= newest(repoDir);
    if (status.generation) status.state = 'not-initialized';
    return { status, connection: null };
  }
  const generation = saved.get(META.generation);
  if (saved.get(META.repo) !== repo || saved.get(META.engine) !== engineId || !generationName(generation) ||
      (marker && marker.generation !== generation)) {
    status.state = 'incompatible';
    return { status, connection: null };
  }
  status.generation = generation;
  const knownRefusal = saved.get(META.refusal);
  if (purpose === 'read' && knownRefusal !== undefined) {
    status.state = 'needs-rebase';
    status.refusal = knownRefusal;
    return { status, connection: null };
  }
  const baseDir = generationDirectory(repoDir, generation);
  const base = path.join(baseDir, 'codegraph.db');
  try {
    ownedEntry(baseDir, true);
    ownedEntry(base);
    ownedEntry(path.join(baseDir, 'manifest.json'));
  } catch (error) {
    if (!missing(error)) throw error;
    status.state = 'needs-rebase';
    return { status, connection: null };
  }
  const connection = DatabaseConnection.openShared(overlay, base, purpose);
  try {
    const donor = metadata(connection.getDb(), 'base');
    // Read overlay metadata again on the attached handle: a writer may have
    // published a different overlay while we were acquiring the base lease.
    const actual = metadata(connection.getDb(), 'main');
    if (donor.get(META.repo) !== repo || donor.get(META.engine) !== engineId || donor.get(META.generation) !== generation ||
      actual.get(META.repo) !== repo || actual.get(META.engine) !== engineId || actual.get(META.generation) !== generation) {
      connection.close();
      status.state = 'incompatible';
      return { status, connection: null };
    }
    const refusal = (purpose === 'read' ? readRefusalMarker(overlay) : marker)?.reason ?? actual.get(META.refusal);
    if (purpose === 'read' && refusal !== undefined) {
      connection.close();
      status.state = 'needs-rebase';
      status.refusal = refusal;
      return { status, connection: null };
    }
    const differences = connection.sharedDifferenceCount;
    if (differences === null) {
      throw new SharedIndexError('incompatible', 'Invalid overlay difference count');
    }
    if (differences !== 0) {
      throw new SharedIndexError('needs-rebase', 'This shared index requires a checkout with zero differences');
    }
    status.differences = differences;
    if (refusal !== undefined) status.refusal = refusal;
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
