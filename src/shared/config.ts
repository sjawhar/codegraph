import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ConfiguredRepo {
  repo: string;
  defaultBranch: string;
  sourceClone: string;
  store: string;
  repoDir: string;
}

export interface SharedCheckout {
  root: string;
  config: ConfiguredRepo;
}

export function git(root: string, args: string[]): Buffer {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C' };
  // Path selection is part of the identity check, not Git's caller environment.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG'] as const) delete env[name];
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
    env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
}

/** The store key contains no URL credentials or components that can escape its root. */
export function normalizeOrigin(origin: string): string | null {
  let host: string;
  let pathname: string;
  if (origin.includes('://')) {
    let url: URL;
    try { url = new URL(origin); } catch { return null; }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
    if (url.port && !(url.protocol === 'ssh:' && url.port === '22') && !(url.protocol === 'git:' && url.port === '9418')) return null;
    host = url.hostname;
    pathname = url.pathname;
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):([^:].*)$/.exec(origin);
    if (!scp) return null;
    host = scp[1]!;
    pathname = scp[2]!;
  }
  const parts = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  if (parts.length !== 2 || ![host, ...parts].every(s => /^[a-z0-9_.-]+$/i.test(s) && s !== '.' && s !== '..')) return null;
  // GitHub's owner/repository names are case-insensitive; not all forges are.
  return `${host.toLowerCase()}/${host.toLowerCase() === 'github.com' ? parts.join('/').toLowerCase() : parts.join('/')}`;
}

function userPath(value: string): string {
  const expanded = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(expanded)) throw new Error('CodeGraph shared paths must be absolute');
  return path.normalize(expanded);
}

let settings: ReadonlyMap<string, ConfiguredRepo> | undefined;
function config(): ReadonlyMap<string, ConfiguredRepo> {
  if (settings) return settings;
  const filename = path.join(os.homedir(), '.config', 'codegraph', 'shared.json');
  let text: string;
  try { text = fs.readFileSync(filename, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return settings = new Map();
  }
  const raw = JSON.parse(text);
  if (!raw || !Array.isArray(raw.repositories)) throw new Error(`Invalid configured repositories in ${filename}`);
  const result = new Map<string, ConfiguredRepo>();
  const store = userPath(process.env.CODEGRAPH_SHARED_DIR || raw.store || path.join(os.homedir(), '.cache', 'codegraph', 'shared'));
  for (const item of raw.repositories) {
    if (!item || typeof item.repo !== 'string' || normalizeOrigin(`https://${item.repo}`) !== item.repo ||
        typeof item.defaultBranch !== 'string' || !item.defaultBranch || typeof item.sourceClone !== 'string' || result.has(item.repo)) {
      throw new Error(`Invalid or duplicate repository in ${filename}`);
    }
    result.set(item.repo, { repo: item.repo, defaultBranch: item.defaultBranch,
      sourceClone: userPath(item.sourceClone), store, repoDir: path.join(store, item.repo) });
  }
  return settings = result;
}

export function configuredRepo(repo: string): ConfiguredRepo {
  const found = config().get(repo);
  if (!found) throw new Error(`Repository is not configured for shared CodeGraph: ${repo}`);
  return found;
}

export function originOf(root: string): string | null {
  try { return normalizeOrigin(git(root, ['config', '--local', '--no-includes', '--get', 'remote.origin.url']).toString().trim()); }
  catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 1) return null;
    throw error;
  }
}

export function resolveSharedCheckout(start: string): SharedCheckout | null {
  const repos = config();
  if (repos.size === 0) return null;
  let root: string;
  try { root = git(start, ['rev-parse', '--show-toplevel']).toString().trimEnd(); }
  catch (error) {
    const stderr = error instanceof Error && 'stderr' in error && Buffer.isBuffer(error.stderr) ? error.stderr.toString() : '';
    if (stderr.startsWith('fatal: not a git repository') || /^fatal: cannot change to .*: No such file or directory/m.test(stderr)) return null;
    throw error;
  }
  const repo = originOf(root);
  const found = repo && repos.get(repo);
  if (!found) return null;
  return { root: fs.realpathSync(root), config: found };
}
