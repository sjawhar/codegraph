import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { getCodeGraphDir } from '../directory';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { CodeGraphPackageVersion } from '../mcp/version';
import type { SharedCheckout } from './config';
import { SharedIndexError, type SharedState } from './errors';
import { ownedEntry, missing } from './files';
import { isInputWitness, replayInput, type InputWitness } from './witnesses';
import { firstDifferentInput, sameSourceOrder, snapshot, type InputFile } from './snapshot';

export { SharedIndexError, type SharedState } from './errors';

export const engine = {
  cli: CodeGraphPackageVersion,
  extraction: EXTRACTION_VERSION,
  schema: CURRENT_SCHEMA_VERSION,
  search: 1,
  resolutionInputs: 5,
  sourceOrder: 1,
};
export const engineId = JSON.stringify(engine);

export interface BaseManifest {
  repo: string;
  generation: string;
  parent: string | null;
  commit: string;
  tree: string;
  engine: typeof engine;
  extractionInputs: InputFile[];
  sourcePaths: string[];
  resolutionInputs: InputWitness[];
  files: Array<{ path: string; size: number; contentHash: string; blob: string | null; language: string }>;
}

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
};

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
    !Array.isArray(value.files) || !value.files.length || !Array.isArray(value.resolutionInputs) ||
    (JSON.stringify(value.engine) === engineId && (
      !Array.isArray(value.sourcePaths) || !value.sourcePaths.length ||
      !value.sourcePaths.every(file => typeof file === 'string' && file.length > 0) ||
      !value.resolutionInputs.every(isInputWitness)
    ))) {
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

export function verifyInputs(checkout: SharedCheckout, manifest: BaseManifest): void {
  if (manifest.repo !== checkout.repository.repo) throw new SharedIndexError('incompatible', 'Base belongs to another repository');
  const current = snapshot(checkout.root);
  const changed = firstDifferentInput(manifest.extractionInputs, current.inputs);
  if (changed !== undefined) throw new SharedIndexError('needs-rebase', `Checkout input differs from the base: ${changed}`);
  if (!sameSourceOrder(manifest.sourcePaths, current.sourcePaths)) {
    throw new SharedIndexError('needs-rebase', 'Source discovery order differs from the base');
  }
  for (const witness of manifest.resolutionInputs) {
    if (!replayInput(checkout.root, witness)) {
      throw new SharedIndexError('needs-rebase', `Resolver input differs from the base: ${witness.op.path || '.'}`);
    }
  }
}

export function openBase(repoDir: string, repo: string, generation: string, expectedEngine = engineId): DatabaseConnection {
  const directory = generationDirectory(repoDir, generation);
  ownedEntry(directory, true);
  ownedEntry(path.join(directory, 'manifest.json'));
  const connection = DatabaseConnection.openShared(path.join(directory, 'codegraph.db'));
  try {
    const rows = connection.getDb().prepare('SELECT key, value FROM base.project_metadata WHERE key IN (?, ?, ?)')
      .all(META.repo, META.generation, META.engine);
    const metadata = new Map(rows.map(row => [row.key, row.value]));
    if (metadata.get(META.repo) !== repo || metadata.get(META.generation) !== generation || metadata.get(META.engine) !== expectedEngine) {
      throw new SharedIndexError('incompatible', `Base database metadata does not match ${generation}`);
    }
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

export function readReusableBase(repoDir: string, generation: string, repo: string): BaseManifest | null {
  const manifest = readBaseManifest(generationDirectory(repoDir, generation), generation);
  const publishedEngine = JSON.stringify(manifest.engine);
  const connection = openBase(repoDir, repo, generation, publishedEngine);
  try { return publishedEngine === engineId && manifest.repo === repo ? manifest : null; }
  finally { connection.close(); }
}

export function sharedStatePath(checkout: SharedCheckout): string {
  return path.join(getCodeGraphDir(checkout.root), 'shared-base.json');
}

export function readSharedState(checkout: SharedCheckout): string | null {
  const filename = sharedStatePath(checkout);
  const state = readStateFile(filename);
  if (state === null) return null;
  if (!generationName(state.generation) || state.repo !== checkout.repository.repo || state.store !== checkout.store || state.engine !== engineId) {
    throw new SharedIndexError('incompatible', 'Shared checkout state belongs to another store or engine; run codegraph uninit --force, then init');
  }
  return state.generation;
}

function readStateFile(filename: string): Record<string, unknown> | null {
  try {
    ownedEntry(filename);
    const data: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Invalid shared state: ${filename}`);
    return data as Record<string, unknown>;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

export const refusalPath = (checkout: SharedCheckout): string => `${sharedStatePath(checkout)}.refusal`;

function readRefusal(checkout: SharedCheckout): string | undefined {
  const marker = readStateFile(refusalPath(checkout));
  if (!marker) return undefined;
  if (!generationName(marker.generation) || typeof marker.reason !== 'string' || !marker.reason) {
    throw new SharedIndexError('incompatible', 'Invalid shared refusal record');
  }
  return marker.reason;
}

export function openSharedIndex(checkout: SharedCheckout): { status: SharedIndex; connection: DatabaseConnection | null } {
  const { repoDir, store, repository: { repo } } = checkout;
  const status: SharedIndex = { mode: 'shared', repo, store, generation: null, differences: null, state: 'base-missing' };
  let connection: DatabaseConnection | null = null;
  try {
    const local = path.dirname(sharedStatePath(checkout));
    try { ownedEntry(local, true); } catch (error) { if (!missing(error)) throw error; }
    status.generation = readSharedState(checkout);
    if (!status.generation) {
      status.generation = newest(repoDir);
      if (status.generation) status.state = 'not-initialized';
      return { status, connection: null };
    }
    for (;;) {
      const generation: string = status.generation;
      status.refusal = readRefusal(checkout);
      if (status.refusal) break;
      connection = openBase(repoDir, repo, generation);
      // Verification during init/sync does not attest to edits made afterwards.
      const manifest = readManifest(repoDir, generation);
      verifyInputs(checkout, manifest);
      // A fresh reader must observe a verification that began while it opened.
      status.refusal = readRefusal(checkout);
      status.generation = readSharedState(checkout);
      if (status.refusal) break;
      if (status.generation === generation) {
        status.differences = 0;
        status.state = 'ready';
        return { status, connection };
      }
      connection.close();
      connection = null;
      if (!status.generation) {
        status.state = 'not-initialized';
        return { status, connection };
      }
    }
    status.state = 'needs-rebase';
  } catch (error) {
    if (!missing(error) && !(error instanceof SharedIndexError)) {
      connection?.close();
      throw error;
    }
    status.state = error instanceof SharedIndexError ? error.state : 'needs-rebase';
    if (error instanceof SharedIndexError) status.refusal = error.detail;
  }
  connection?.close();
  return { status, connection: null };
}

export function readFailure(status: SharedIndex): SharedIndexError {
  if (status.refusal !== undefined) return new SharedIndexError(status.state, status.refusal);
  if (status.state === 'base-missing') return new SharedIndexError(status.state, `Run "codegraph base build --repo ${status.repo}" on the host`);
  if (status.state === 'not-initialized') return new SharedIndexError(status.state, 'Run "codegraph init" in this checkout');
  return new SharedIndexError(status.state, `The shared checkout cannot use base ${status.generation}`);
}
