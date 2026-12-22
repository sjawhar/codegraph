import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { CodeGraphPackageVersion } from '../mcp/version';
import type { ConfiguredRepo } from './config';
import { isMissing, ownedPath } from './filesystem';

export const engine = { cli: CodeGraphPackageVersion, extraction: EXTRACTION_VERSION, schema: CURRENT_SCHEMA_VERSION, search: 1 };
export const engineId = JSON.stringify(engine);
export const overlayBasename = `overlay-${createHash('sha256').update(engineId).digest('hex').slice(0, 24)}.db`;
export const BASE_ID_KEY = 'shared_base_identity';

export type SharedState = 'ready' | 'not-initialized' | 'base-missing' | 'needs-rebase' | 'incompatible';
export type Unavailable = Exclude<SharedState, 'ready'>;
export class SharedIndexError extends Error {
  constructor(readonly state: Unavailable, detail: string, readonly differences: number | null = null) {
    super(`${state}: ${detail}`);
  }
}

export interface ManifestFile {
  path: string;
  size: number;
  contentHash: string;
  blobId: string | null;
  extraction: { language: string };
}

export interface Manifest {
  repo: string;
  generation: string;
  parent: string | null;
  commit: string;
  tree: string;
  engine: typeof engine;
  files: ManifestFile[];
}

export interface Base {
  generation: string;
  directory: string;
  database: string;
  lease: string;
}

export interface PublishedGeneration {
  base: Base;
  manifest: Manifest;
}

export function requireRepoDirectory(config: ConfiguredRepo, create = false): void {
  if (create) fs.mkdirSync(config.store, { recursive: true, mode: 0o700 });
  let current = config.store;
  ownedPath(current, true);
  for (const part of config.repo.split('/')) {
    current = path.join(current, part);
    if (create && !fs.existsSync(current)) {
      try { fs.mkdirSync(current, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    ownedPath(current, true);
  }
}

export function baseAt(config: ConfiguredRepo, generation: string): Base {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(generation)) {
    throw new SharedIndexError('incompatible', 'Invalid base generation name');
  }
  const bases = path.join(config.repoDir, 'bases');
  const directory = path.join(bases, generation);
  const database = path.join(directory, 'codegraph.db');
  const lease = path.join(directory, 'lease');
  try {
    requireRepoDirectory(config);
    ownedPath(bases, true);
    ownedPath(directory, true);
    if ((ownedPath(database).mode & 0o222) !== 0) {
      throw new SharedIndexError('incompatible', `Published base is writable: ${database}`);
    }
    ownedPath(lease);
  } catch (error) {
    if (isMissing(error)) throw new SharedIndexError('base-missing', `Base ${generation} is not available for ${config.repo}`);
    throw error;
  }
  return { generation, directory, database, lease };
}

export function readManifest(base: Base, config: ConfiguredRepo): Manifest {
  const filename = path.join(base.directory, 'manifest.json');
  ownedPath(filename);
  const manifest: Manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (manifest.repo !== config.repo || manifest.generation !== base.generation || !/^[0-9a-f]{40,64}$/.test(manifest.commit) ||
      !/^[0-9a-f]{40,64}$/.test(manifest.tree) ||
      !Array.isArray(manifest.files)) throw new SharedIndexError('incompatible', `Invalid manifest for ${config.repo} generation ${base.generation}`);
  return manifest;
}

export function sameEngine(candidate: typeof engine | undefined): boolean {
  return candidate?.cli === engine.cli && candidate.extraction === engine.extraction &&
    candidate.schema === engine.schema && candidate.search === engine.search;
}

export function newestBase(config: ConfiguredRepo): PublishedGeneration {
  const newest = path.join(config.repoDir, 'newest');
  let generation: string;
  try {
    requireRepoDirectory(config);
    ownedPath(newest);
    generation = fs.readFileSync(newest, 'utf8').trim();
  } catch (error) {
    if (isMissing(error)) throw new SharedIndexError('base-missing', `Run "codegraph base build --repo ${config.repo}" on the host`);
    throw error;
  }
  const base = baseAt(config, generation);
  const manifest = readManifest(base, config);
  if (!sameEngine(manifest.engine)) {
    throw new SharedIndexError('incompatible', `Base ${generation} requires a different CodeGraph engine`);
  }
  return { base, manifest };
}

export function baseIdentity(repo: string, generation: string): string {
  return JSON.stringify({ repo, generation, engine });
}
