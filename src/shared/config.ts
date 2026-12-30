import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { runConsumerCommand } from './consumer-command';
import { engineHash } from './engine-id';
import { missing } from './files';

export interface SharedRepository {
  repo: string;
  defaultBranch: string;
  sourceClone?: string;
}

export interface SharedConfig {
  store: string;
  repositories: SharedRepository[];
  listRevision?: number;
}

export interface SharedCheckout {
  root: string;
  store: string;
  repository: SharedRepository;
  repoDir: string;
  consumerRoot?: string;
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

function validRepo(repo: string): boolean {
  return /^[a-z0-9][a-z0-9.-]*\/[\w.-]+\/[\w.-]+$/.test(repo) &&
    repo.split('/').every((segment) => segment !== '.' && segment !== '..');
}

function absoluteSetting(value: string): string {
  const resolved = value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(resolved)) throw new Error('CodeGraph shared paths must be absolute');
  return path.normalize(resolved);
}

function readJson(filename: string): unknown {
  try {
    return JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function readRepositories(input: unknown, filename: string): SharedRepository[] {
  if (!Array.isArray(input)) throw new Error(`Expected repository list in ${filename}`);
  const seen = new Set<string>();
  return input.map((entry: SharedRepository) => {
    if (!entry || typeof entry.repo !== 'string' || !validRepo(entry.repo) || seen.has(entry.repo) ||
      typeof entry.defaultBranch !== 'string' || !entry.defaultBranch || entry.defaultBranch.startsWith('-') ||
      (entry.sourceClone !== undefined && typeof entry.sourceClone !== 'string')) {
      throw new Error(`Invalid or repeated repository in ${filename}`);
    }
    seen.add(entry.repo);
    const { repo, defaultBranch, sourceClone } = entry;
    return sourceClone === undefined
      ? { repo, defaultBranch }
      : { repo, defaultBranch, sourceClone: absoluteSetting(sourceClone) };
  });
}

export function consumerConfigPath(): string | undefined {
  const filename = process.env.CODEGRAPH_SHARED_CONFIG;
  return filename ? path.resolve(filename) : undefined;
}

function readConfigFile(filename: string): SharedConfig | null {
  const input = readJson(filename) as Partial<SharedConfig> | null | undefined;
  if (input === undefined) return null;
  if (!input || !Array.isArray(input.repositories)) throw new Error(`Expected repositories array in ${filename}`);
  const store = process.env.CODEGRAPH_SHARED_DIR || input.store;
  if (typeof store !== 'string') throw new Error(`Expected store path in ${filename}`);
  return {
    store: absoluteSetting(store),
    repositories: readRepositories(input.repositories, filename),
    listRevision: input.listRevision,
  };
}

export function readSharedConfig(): SharedConfig | null {
  const filename = consumerConfigPath();
  return filename === undefined ? null : readConfigFile(filename);
}

function imageRepositories(config: SharedConfig | null): SharedRepository[] {
  const filename = process.env.CODEGRAPH_BASES_IMAGE_LIST || '/etc/codegraph-bases/sources.json';
  const image = readJson(filename) as { revision?: number; sources?: unknown } | null;
  if (image?.revision !== undefined && Number.isSafeInteger(image.revision) && image.revision > (config?.listRevision ?? -1)) {
    return readRepositories(image.sources, filename);
  }
  return config?.repositories ?? [];
}

export function checkoutOrigin(root: string): string | null {
  const values = git(root, ['config', '--null', '--get-all', 'remote.origin.url']).split('\0');
  const url = values[0];
  return values.length === 2 && url ? normalizeOrigin(url) : null;
}

function checkOverlay<T>(
  checkout: Pick<SharedCheckout, 'root'> & Partial<Pick<SharedCheckout, 'repoDir'>>,
  proceed: (migrate: boolean) => T, rebuildLegacy = false,
): T {
  const { withUnlistedOverlay }: typeof import('./store') = require('./store');
  return withUnlistedOverlay(checkout, proceed, rebuildLegacy);
}

export function sharedCheckout(location: string, options: {
  refresh?: boolean; checkUnlistedOverlay?: boolean; rebuildLegacy?: boolean;
} = {}): SharedCheckout | null {
  const filename = consumerConfigPath();
  if (!filename) return null;
  let config = readConfigFile(filename);
  if (!config?.repositories.length && !options.refresh && !options.checkUnlistedOverlay) return null;
  let root: string;
  try {
    root = realpathSync(git(location, ['rev-parse', '--show-toplevel']).trimEnd());
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && (error.status === 1 || error.status === 128)) {
      return options.checkUnlistedOverlay ? checkOverlay({ root: path.resolve(location) }, () => null) : null;
    }
    throw error;
  }
  let origin: string | null;
  try { origin = checkoutOrigin(root); } catch (error) {
    if (!(error && typeof error === 'object' && 'status' in error && (error.status === 1 || error.status === 128))) throw error;
    origin = null;
  }
  if (!origin) return options.checkUnlistedOverlay ? checkOverlay({ root }, () => null) : null;
  const consumerRoot = path.dirname(filename);
  const currentStore = () => config?.store ?? absoluteSetting(process.env.CODEGRAPH_SHARED_DIR || path.join(consumerRoot, engineHash));
  let repository = config?.repositories.find((entry) => entry.repo === origin);
  if (!repository && (options.refresh || options.checkUnlistedOverlay)) {
    repository = checkOverlay({ root, repoDir: path.join(currentStore(), origin) }, migrate => {
      if (!options.refresh) return undefined;
      const refreshed = runConsumerCommand('sources');
      if (migrate && !refreshed) return undefined;
      config = readConfigFile(filename);
      const repositories = refreshed ? config?.repositories ?? [] : imageRepositories(config);
      return repositories.find(entry => entry.repo === origin);
    }, options.rebuildLegacy);
  }
  if (!repository) return null;
  const store = currentStore();
  return { root, store, repository, repoDir: path.join(store, repository.repo), consumerRoot };
}
