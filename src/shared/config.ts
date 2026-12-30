import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { runConsumerCommand } from './consumer-command';
import { engineHash } from './engine-id';
import { holdLock, missing, ownedEntry } from './files';

type BucketPair = Record<string, string>;

export interface SharedRepository {
  repo: string;
  repositoryId?: number;
  defaultBranch: string;
  sourceClone?: string;
}

export interface SharedConfig {
  store: string;
  repositories: SharedRepository[];
  listRevision?: number;
  buckets?: BucketPair;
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

function readJson(filename: string): unknown {
  try {
    return JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function readRepositories(input: unknown, filename: string, managed = false): SharedRepository[] {
  if (!Array.isArray(input)) throw new Error(`Expected repository list in ${filename}`);
  const seen = new Set<string>();
  const ids = new Set<number>();
  return input.map((entry: SharedRepository) => {
    if (!entry || typeof entry.repo !== 'string' || !validRepo(entry.repo) || seen.has(entry.repo) ||
      typeof entry.defaultBranch !== 'string' || !entry.defaultBranch || entry.defaultBranch.startsWith('-') ||
      (entry.sourceClone !== undefined && typeof entry.sourceClone !== 'string')) {
      throw new Error(`Invalid or repeated repository in ${filename}`);
    }
    seen.add(entry.repo);
    const { repo, defaultBranch, sourceClone, repositoryId } = entry;
    if (repositoryId === undefined ? managed
      : !validRepositoryId(repositoryId) || ids.has(repositoryId)) {
      throw new Error(`Invalid or repeated repository ID in ${filename}`);
    }
    if (repositoryId !== undefined) ids.add(repositoryId);
    return {
      repo, defaultBranch,
      ...(repositoryId === undefined ? {} : { repositoryId }),
      ...(sourceClone === undefined ? {} : { sourceClone: absoluteSetting(sourceClone) }),
    };
  });
}

function readBuckets(input: unknown): BucketPair | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const entries = Object.entries(input);
  const atom = /^[^\s/\\]+$/;
  if (entries.length !== 2 || entries[0]![1] === entries[1]![1] ||
    !entries.every(([region, bucket]) => atom.test(region) && typeof bucket === 'string' && atom.test(bucket))) {
    return undefined;
  }
  return Object.fromEntries(entries);
}

function configuredBuckets(): BucketPair | undefined {
  const text = process.env.CODEGRAPH_BASES_BUCKETS;
  if (!text) return undefined;
  const entries = text.split(',').map(part => /^([^=]+)=(.+)$/.exec(part)?.slice(1));
  if (entries.every(entry => entry !== undefined)) {
    const pair = readBuckets(Object.fromEntries(entries));
    if (pair && entries.length === 2) return pair;
  }
  throw new Error('CODEGRAPH_BASES_BUCKETS must contain two distinct region=bucket entries');
}

function sameBuckets(a: BucketPair | undefined, b: BucketPair | undefined): boolean {
  if (!a || !b) return a === b;
  return Object.entries(a).every(([region, bucket]) => Object.hasOwn(b, region) && b[region] === bucket);
}

function validRevision(revision: unknown): revision is number {
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0;
}

export function consumerConfigPath(): string | undefined {
  const filename = process.env.CODEGRAPH_SHARED_CONFIG;
  return filename ? path.resolve(filename) : undefined;
}

function readConfigFile(filename: string, pair?: BucketPair, keepUntagged = false): SharedConfig | null {
  const input = readJson(filename) as Partial<SharedConfig> | null | undefined;
  if (input === undefined) return null;
  const buckets = readBuckets(input?.buckets);
  if (pair && buckets && !sameBuckets(pair, buckets)) return null;
  if (!input || !Array.isArray(input.repositories)) throw new Error(`Expected repositories array in ${filename}`);
  if ((input.buckets !== undefined && !buckets) ||
      ((buckets || input.listRevision !== undefined) && !validRevision(input.listRevision))) {
    throw new Error(`Invalid bucket pair or list revision in ${filename}`);
  }
  if (pair && !buckets && !keepUntagged) return null;
  const store = process.env.CODEGRAPH_SHARED_DIR || input.store;
  if (typeof store !== 'string') throw new Error(`Expected store path in ${filename}`);
  return {
    store: absoluteSetting(store),
    repositories: readRepositories(input.repositories, filename, buckets !== undefined),
    listRevision: input.listRevision,
    buckets,
  };
}

export function readSharedConfig(): SharedConfig | null {
  const filename = consumerConfigPath();
  return filename === undefined ? null : readConfigFile(filename);
}

function newestHeldConfig(filename: string, installed: SharedConfig | null, pair = installed?.buckets): SharedConfig | null {
  const imagePath = process.env.CODEGRAPH_BASES_IMAGE_LIST || '/etc/codegraph-bases/sources.json';
  const image = readJson(imagePath) as { revision?: unknown; sources?: unknown; buckets?: unknown } | undefined;
  if (!image || !validRevision(image.revision) || image.revision < (installed?.listRevision ?? -1)) return installed;
  const buckets = readBuckets(image.buckets);
  if ((image.buckets !== undefined && !buckets) || !sameBuckets(pair, buckets)) return installed;
  const repositories = readRepositories(image.sources, imagePath, buckets !== undefined);
  if (installed?.listRevision === image.revision) {
    if (JSON.stringify(installed.repositories) !== JSON.stringify(repositories)) {
      throw new Error(`Conflicting source lists at revision ${image.revision}`);
    }
    return installed;
  }
  const store = installed?.store ?? absoluteSetting(process.env.CODEGRAPH_SHARED_DIR || path.join(path.dirname(filename), engineHash));
  return { store, repositories, listRevision: image.revision, buckets };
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
    const config = readSharedConfig();
    if (!config) throw new Error('No CodeGraph shared store is configured');
    const configuredStore = config.store;
    const store = storeOverride ? absoluteSetting(storeOverride) : configuredStore;
    // An explicit local source list can name a standalone store. Managed lists
    // and inherited fetch locks must both use the consumer's engine-store layout.
    if (!config.buckets && process.env.CODEGRAPH_FETCH_LOCK_FD === undefined &&
        !/^[a-f0-9]{64}$/.test(path.basename(configuredStore))) return { store, fetchLockRoot: store };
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

function checkOverlay<T>(
  checkout: Pick<SharedCheckout, 'root'> & Partial<Pick<SharedCheckout, 'repoDir'>>,
  proceed: (migrate: boolean) => T, rebuildLegacy = false,
): T {
  const { withUnlistedOverlay }: typeof import('./store') = require('./store');
  return withUnlistedOverlay(checkout, proceed, rebuildLegacy);
}

export function sharedCheckout(location: string, options: {
  refresh?: boolean; checkUnlistedOverlay?: boolean; rebuildLegacy?: boolean; newestHeld?: boolean;
} = {}): SharedCheckout | null {
  const filename = consumerConfigPath();
  if (!filename) return null;
  const pair = configuredBuckets();
  const installed = readConfigFile(filename, pair, options.newestHeld);
  let config = pair && !installed?.buckets ? null : installed;
  if (options.newestHeld) config = newestHeldConfig(filename, config, pair);
  // An untagged installed list can still show that a checkout was listed.
  // A verified list for the configured pair supersedes that evidence, at any revision.
  const unverified = options.newestHeld && !config ? installed?.repositories : undefined;
  if (!config?.repositories.length && !unverified?.length && !options.refresh && !options.checkUnlistedOverlay) return null;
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
      config = newestHeldConfig(filename, readConfigFile(filename, pair), pair);
      return config?.repositories.find(entry => entry.repo === origin);
    }, options.rebuildLegacy);
  }
  if (!repository) {
    if (unverified?.some(entry => entry.repo === origin)) {
      throw new Error('base-missing: Cannot verify source list bucket provenance. Run "codegraph-bases prepare" for this checkout.');
    }
    return null;
  }
  const store = currentStore();
  return { root, store, repository, repoDir: path.join(store, repository.repo), consumerRoot };
}

/** An unlisted checkout is admitted while holding the list publisher's lock. */
export function recheckBuildAdmission(location: string): SharedCheckout | null {
  const filename = consumerConfigPath();
  if (!filename) return null;
  const fifo = process.platform === 'linux' ? process.env.CODEGRAPH_TEST_HOLD_BEFORE_ADMISSION : undefined;
  if (fifo) {
    const fd = openSync(fifo, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFIFO()) throw new Error(`Expected a FIFO at ${fifo}`);
      if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 1) throw new Error(`FIFO closed before build admission: ${fifo}`);
    } finally {
      closeSync(fd);
    }
  }
  const root = path.dirname(filename);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const unlock = holdLock(path.join(root, 'sources.lock'), 'wait-exclusive');
  try {
    return sharedCheckout(location, { newestHeld: true });
  } finally {
    unlock();
  }
}
