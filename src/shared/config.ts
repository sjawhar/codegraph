import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { ownedEntry } from './files';

export interface SharedRepository {
  repo: string;
  repositoryId?: number;
  defaultBranch: string;
  /** Only `base build` and `base update` need it, and both refuse to run without it. A consumer has none. */
  sourceClone?: string;
}

export interface SharedConfig {
  store: string;
  repositories: SharedRepository[];
}

export interface SharedCheckout {
  root: string;
  store: string;
  repository: SharedRepository;
  repoDir: string;
}

export function git(root: string, args: string[], input?: string): string {
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true,
    input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

export function normalizeOrigin(origin: string): string | null {
  let host: string;
  let repoPath: string;
  if (origin.includes('://')) {
    let url: URL;
    try { url = new URL(origin); } catch { return null; }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
    host = url.hostname;
    repoPath = url.pathname.replace(/^\//, '');
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):([^/].*)$/.exec(origin);
    if (!scp?.[1] || !scp[2]) return null;
    host = scp[1];
    repoPath = scp[2];
  }
  const repo = `${host.toLowerCase()}/${repoPath.replace(/\/$/, '').replace(/\.git$/, '')}`;
  return validRepo(repo) ? repo : null;
}

export function validRepo(repo: string): boolean {
  return /^[a-z0-9][a-z0-9.-]*\/[\w.-]+\/[\w.-]+$/.test(repo) &&
    repo.split('/').every((segment) => segment !== '.' && segment !== '..');
}

export function validRepositoryId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function absoluteSetting(value: string): string {
  const resolved = value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(resolved)) throw new Error('CodeGraph shared paths must be absolute');
  return path.normalize(resolved);
}

export function readSharedConfig(): SharedConfig | null {
  const configPath = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'codegraph', 'shared.json');
  let json: string;
  try { json = readFileSync(configPath, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const input = JSON.parse(json);
  if (!input || !Array.isArray(input.repositories)) throw new Error(`Expected repositories array in ${configPath}`);
  const store = process.env.CODEGRAPH_SHARED_DIR || input.store;
  if (typeof store !== 'string') throw new Error(`Expected store path in ${configPath}`);
  const seen = new Set<string>();
  const repositories = input.repositories.map((entry: SharedRepository) => {
    if (!entry || typeof entry.repo !== 'string' || !validRepo(entry.repo) || seen.has(entry.repo) ||
      typeof entry.defaultBranch !== 'string' || !entry.defaultBranch || entry.defaultBranch.startsWith('-') ||
      (entry.sourceClone !== undefined && typeof entry.sourceClone !== 'string')) {
      throw new Error(`Invalid or repeated repository in ${configPath}`);
    }
    if (entry.repositoryId !== undefined && !validRepositoryId(entry.repositoryId)) {
      throw new Error(`Invalid GitHub repository ID for ${entry.repo} in ${configPath}`);
    }
    seen.add(entry.repo);
    return {
      repo: entry.repo, repositoryId: entry.repositoryId,
      defaultBranch: entry.defaultBranch,
      sourceClone: entry.sourceClone === undefined ? undefined : absoluteSetting(entry.sourceClone),
    };
  });
  return { store: absoluteSetting(store), repositories };
}

export function resolveSharedStore(storeOverride = process.env.CODEGRAPH_SHARED_DIR): { store: string; fetchLockRoot: string } {
  const managedConfig = process.env.CODEGRAPH_SHARED_CONFIG;
  if (!managedConfig) {
    const store = storeOverride || readSharedConfig()?.store;
    if (!store) throw new Error('No CodeGraph shared store is configured');
    const root = absoluteSetting(store);
    return { store: root, fetchLockRoot: root };
  }

  try {
    const configFile = absoluteSetting(managedConfig);
    ownedEntry(configFile);
    const root = path.dirname(configFile);
    const configuredStore = absoluteSetting(JSON.parse(readFileSync(configFile, 'utf8')).store);
    const store = storeOverride ? absoluteSetting(storeOverride) : configuredStore;
    for (const engineStore of [configuredStore, store]) {
      if (path.dirname(engineStore) !== root || !/^[a-f0-9]{64}$/.test(path.basename(engineStore))) {
        throw new Error(`Expected ${engineStore} to be an engine store directly under ${root}`);
      }
    }
    return { store, fetchLockRoot: root };
  } catch (cause) {
    throw new Error(`Cannot resolve the shared store root from ${managedConfig}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export function checkoutOrigin(root: string): string | null {
  const values = git(root, ['config', '--null', '--get-all', 'remote.origin.url']).split('\0');
  const url = values[0];
  return values.length === 2 && url ? normalizeOrigin(url) : null;
}

export function sharedCheckout(location: string): SharedCheckout | null {
  const config = readSharedConfig();
  if (!config?.repositories.length) return null;
  let root: string;
  let origin: string | null;
  try {
    root = realpathSync(git(location, ['rev-parse', '--show-toplevel']).trimEnd());
    origin = checkoutOrigin(root);
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && (error.status === 1 || error.status === 128)) return null;
    throw error;
  }
  const repository = config.repositories.find((entry) => entry.repo === origin);
  return repository ? { root, store: config.store, repository, repoDir: path.join(config.store, repository.repo) } : null;
}
