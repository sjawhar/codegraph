import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ignore from 'ignore';
import { isCodeGraphDataDir } from '../directory';
import {
  buildDefaultIgnoreFromPatterns, decodeGitignorePatterns, includeStaticRoots, loadExcludeMatcher, ScopeIgnore,
} from '../extraction';
import { detectLanguage, isSourceFile } from '../extraction/grammars';
import { loadIncludeIgnoredPatterns, loadIncludePatterns } from '../project-config';
import type { Language } from '../types';
import { isMissingPathError } from '../utils';
import { RetirementGitIgnoreCensus } from './retirement-git-ignore-census';
import {
  nativeGit, nativeGitEnv, nativeGitNoHooks, nativeGitOptions, readCheckoutPolicy, type NativeGitScope, type NativeRetirementView,
} from './retirement-native-git';
import {
  isRetirementRelativePath, O_PATH, openPayloadAt, openScopeAt, openSourceAt, openTrackedSourceLinkAt, openWalkedDirectoryAt,
  openWalkedSourceAt, readPolicyBytes, sourceVersion,
} from './source-witness-linux';

const directoryFlags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

function ignorePatterns(bytes: Buffer | undefined, file: string): string {
  if (!bytes) return '';
  const patterns = decodeGitignorePatterns(bytes, file);
  if (patterns !== bytes.toString('utf8')) throw new Error(`Cannot qualify ignore patterns in ${file}`);
  return patterns;
}

function readIgnore(view: NativeRetirementView, file: string): string {
  return ignorePatterns(readCheckoutPolicy(view, file), file);
}

/** Git reads a .gitignore without following a link, so open it by name in the walked directory. */
function readWalkedIgnore(directoryFd: number, file: string): string {
  let fd: number;
  try { fd = openPayloadAt(directoryFd, '.gitignore'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  try {
    const version = sourceVersion(fd);
    if (!version) throw new Error(`Cannot verify ignore patterns in ${file}`);
    const bytes = readPolicyBytes(fd, version.size);
    if (sourceVersion(fd)?.key !== version.key) throw new Error(`Ignore patterns in ${file} changed during the read`);
    return ignorePatterns(bytes, file);
  } finally { fs.closeSync(fd); }
}

/** Use Git's index decoder away from the checkout. No repository config, worktree or object directory is available there. */
function trackedFiles(view: NativeRetirementView, scope: NativeGitScope) {
  const index = openScopeAt(view.rootFd, scope.index, O_PATH | fs.constants.O_NOFOLLOW);
  try {
    const version = sourceVersion(index);
    if (!version || version.mountId !== view.mountId || !fs.fstatSync(index).isFile()) {
      throw new Error('Cannot qualify the Git index');
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-native-index-'));
    try {
      fs.mkdirSync(path.join(directory, 'objects'));
      fs.mkdirSync(path.join(directory, 'refs'));
      fs.writeFileSync(path.join(directory, 'HEAD'), 'ref: refs/heads/retirement\n');
      const output = execFileSync(nativeGit, [...nativeGitNoHooks, '--git-dir', directory, 'ls-files',
        '--cached', '--stage', '--sparse', '-z'], {
        ...nativeGitOptions, cwd: directory, env: { ...nativeGitEnv, GIT_INDEX_FILE: '/proc/self/fd/3' },
        stdio: ['ignore', 'pipe', 'pipe', index], windowsHide: true,
      });
      if (sourceVersion(index)?.key !== version.key) throw new Error('Git index changed during retirement discovery');
      const names = new Set<string>();
      const links = new Set<string>();
      for (const row of output.split('\0')) {
        if (!row) continue;
        const tab = row.indexOf('\t');
        // A sparse tree or gitlink needs repository objects or separate Git authority.
        const stage = /^(100644|100755|120000) [0-9a-f]{40} 0$/.exec(row.slice(0, tab));
        const name = row.slice(tab + 1);
        if (tab < 0 || !stage || !isRetirementRelativePath(name) || names.has(name)) {
          throw new Error('Git index contains an entry outside the retirement census');
        }
        names.add(name);
        if (stage[1] === '120000') links.add(name);
      }
      return { names, links, indexVersion: version.key };
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  } finally { fs.closeSync(index); }
}

function existsInView(view: NativeRetirementView, file: string, links: ReadonlySet<string>, scopeView: NativeScopeView): boolean {
  try {
    const fd = links.has(file) ? openTrackedSourceLinkAt(view.rootFd, file).fd : openSourceAt(view.rootFd, file, O_PATH);
    fs.closeSync(fd);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    if (scopeView.kind === 'native' || !needsSandboxView(error)) throw error;
    return existsThroughWalk(view, file);
  }
  return true;
}

/** The indexer asks the kernel whether a marker exists, so a directory or a linked file counts. */
function existsThroughWalk(view: NativeRetirementView, file: string): boolean {
  try {
    const walked = openWalkedSourceAt(view.rootFd, file);
    fs.closeSync(walked.fd);
    fs.closeSync(walked.parentFd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EISDIR') return true;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
  return true;
}

/**
 * Whose view the census reads. A native reader treats what its confined walk
 * cannot reach as the sandbox's to read; a sandbox or microVM reader follows
 * links and mounts as its own kernel does.
 */
export type NativeScopeView = { kind: 'native'; roleMounts: readonly string[] } | { kind: 'walk' };

export interface NativeRetirementScope {
  candidates: Map<string, Language>;
  exists: (file: string) => boolean;
  unreadable: Set<string>;
  /** Native view: entries only the sandbox can read. A directory here was not enumerated. */
  sandboxOnly: Set<string>;
  /** Walk view: the receipt of each directory enumerated through the kernel-like walk. */
  walkedDirectories: Map<string, string>;
  /** Walk view: candidates reached only across a link or another mount. */
  viewOnly: Set<string>;
  trackedLinks: Set<string>;
  indexVersion: string;
}

export function needsSandboxView(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EXDEV' || code === 'ELOOP';
}

function atOrBelow(name: string, roots: Iterable<string>): boolean {
  for (const root of roots) if (name === root || name.startsWith(`${root}/`)) return true;
  return false;
}

/** A path the native reader must leave to the sandbox: listed, under a listed directory, or under a role mount. */
export function isSandboxOnlyPath(scope: NativeRetirementScope, view: NativeScopeView, name: string): boolean {
  return view.kind === 'native' && (atOrBelow(name, scope.sandboxOnly) || atOrBelow(name, view.roleMounts));
}

/** Resolve a link the way the reader's kernel would; only a regular file is a source. */
function walkedSourceKind(view: NativeRetirementView, name: string): 'file' | 'absent' {
  let walked;
  try { walked = openWalkedSourceAt(view.rootFd, name); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Git lists a link to a directory or a broken link as the link itself; it indexes no file there.
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') return 'absent';
    throw error;
  }
  try {
    if (!sourceVersion(walked.fd)) throw new Error(`Special source file at ${name}`);
    return 'file';
  } finally {
    fs.closeSync(walked.fd);
    fs.closeSync(walked.parentFd);
  }
}

/** Walk the authorized view with the ordinary root scope policy and Git's tracked-file exception. */
export function scanNativeRetirementScope(
  view: NativeRetirementView, gitScope: NativeGitScope, overrides: Record<string, Language>,
  scopeView: NativeScopeView, timeExpired?: () => boolean,
): NativeRetirementScope {
  if (loadIncludeIgnoredPatterns(view.root).length) throw new Error('Embedded repository search requires its own Git view');
  const { names: tracked, links: trackedLinks, indexVersion } = trackedFiles(view, gitScope);
  const trackedDirectories = new Set<string>();
  for (const name of tracked) {
    for (let slash = name.lastIndexOf('/'); slash !== -1; slash = name.lastIndexOf('/', slash - 1)) {
      const dir = name.slice(0, slash + 1);
      if (trackedDirectories.has(dir)) break;
      trackedDirectories.add(dir);
    }
  }
  const rootPatterns = readIgnore(view, '.gitignore');
  const infoPatterns = readIgnore(view, gitScope.infoExclude);
  const includePatterns = loadIncludePatterns(view.root);
  const include = includePatterns.length ? ignore().add(includePatterns) : null;
  const defaults = buildDefaultIgnoreFromPatterns([]);
  const extraPatterns = [infoPatterns, gitScope.projectExcludes].filter(Boolean).join('\n');
  const exclude = loadExcludeMatcher(view.root);
  const scope = new ScopeIgnore(buildDefaultIgnoreFromPatterns([rootPatterns, extraPatterns]), [],
    exclude, include, includeStaticRoots(includePatterns));
  const markers = new Map<string, boolean>();
  const exists = (file: string) => {
    const known = markers.get(file);
    if (known !== undefined) return known;
    const present = existsInView(view, file, trackedLinks, scopeView);
    markers.set(file, present);
    return present;
  };
  const candidates = new Map<string, Language>();
  const unreadable = new Set<string>();
  const sandboxOnly = new Set<string>();
  const walkedDirectories = new Map<string, string>();
  const viewOnly = new Set<string>();
  const roleMounts = scopeView.kind === 'native' ? scopeView.roleMounts : [];
  const gitIgnore = new RetirementGitIgnoreCensus(infoPatterns, gitScope.excludes);

  function listDirectory(prefix: string) {
    if (timeExpired?.()) throw new Error('Retirement source census reached its time limit');
    let fd = view.rootFd;
    let walked = false;
    if (prefix) {
      const directory = prefix.slice(0, -1);
      // The role's own mounts are invisible here; only the sandbox can enumerate them.
      if (atOrBelow(directory, roleMounts)) {
        sandboxOnly.add(directory);
        return [];
      }
      walked = walkedDirectories.has(prefix.slice(0, directory.lastIndexOf('/') + 1));
      if (!walked) {
        try { fd = openScopeAt(view.rootFd, directory, O_PATH | directoryFlags); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (scopeView.kind === 'native' && needsSandboxView(error)) {
            sandboxOnly.add(directory);
            return [];
          }
          // Follow another mount as Git would. A directory entry that became a link changed under the census.
          if (scopeView.kind !== 'walk' || code !== 'EXDEV') throw error;
          walked = true;
        }
      }
      if (walked) {
        const opened = openWalkedDirectoryAt(view.rootFd, directory);
        fd = opened.fd;
        walkedDirectories.set(prefix, opened.receipt);
      }
    }
    let entries: fs.Dirent[];
    let patterns = rootPatterns;
    try {
      entries = fs.readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true });
      if (prefix) patterns = walked ? readWalkedIgnore(fd, `${prefix}.gitignore`) : readIgnore(view, `${prefix}.gitignore`);
    } finally { if (prefix) fs.closeSync(fd); }
    if (prefix && entries.some(entry => entry.name === '.git')) throw new Error(`Separate Git view at ${prefix}`);
    gitIgnore.addDirectory(prefix, patterns);
    return entries.flatMap(entry => {
      if (entry.name === '.git' || (entry.isDirectory() && isCodeGraphDataDir(entry.name))) return [];
      if (entry.name.includes('\ufffd')) throw new Error('Cannot qualify directory entry encoding');
      if (timeExpired?.()) throw new Error('Retirement source census reached its time limit');
      const name = prefix + entry.name;
      const rel = entry.isDirectory() ? `${name}/` : name;
      const projectIgnored = scope.ignores(rel);
      return projectIgnored && !entry.isDirectory() ? [] : [{ entry, name, rel, projectIgnored, walked }];
    });
  }

  try {
    // Batch Git's checks at each depth, after capturing that depth's rules.
    // An ignored directory then need not be opened to discover its children.
    let frontier = [''];
    while (frontier.length) {
      const entries = frontier.flatMap(listDirectory);
      const ignored = gitIgnore.ignored(entries.map(({ rel }) => rel), timeExpired);
      const next: string[] = [];
      for (const { entry, name, rel, projectIgnored, walked } of entries) {
        if (timeExpired?.()) throw new Error('Retirement source census reached its time limit');
        const untrackedIgnored = ignored.has(rel);
        if (entry.isDirectory()) {
          if (projectIgnored) {
            // Git-visible embedded repositories can override the root rules.
            // Check for their own Git view before pruning these directories.
            if (!untrackedIgnored && !defaults.ignores(rel) && !exclude?.ignores(rel)) next.push(rel);
          } else if (!untrackedIgnored || trackedDirectories.has(rel) || include) {
            next.push(rel);
          }
          continue;
        }
        if (untrackedIgnored && !tracked.has(name) && !(include?.ignores(name) && !defaults.ignores(name))) continue;
        // Git lists a link as itself, and only a source name can be indexed through one.
        if (!isSourceFile(name, overrides, exists)) continue;
        if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`Special source file at ${name}`);
        if (scopeView.kind === 'native' && atOrBelow(name, roleMounts)) {
          sandboxOnly.add(name);
          continue;
        }
        let crossed = walked;
        if (entry.isSymbolicLink()) {
          try {
            if (scopeView.kind === 'native') {
              // The native reader resolves only tracked links that stay inside its own view.
              if (!trackedLinks.has(name)) {
                sandboxOnly.add(name);
                continue;
              }
              fs.closeSync(openTrackedSourceLinkAt(view.rootFd, name).fd);
            } else if (walked || !trackedLinks.has(name) || !opensTrackedLink(view, name)) {
              if (walkedSourceKind(view, name) === 'absent') continue;
              crossed = true;
            }
          } catch (error) {
            if (scopeView.kind === 'native' && needsSandboxView(error)) sandboxOnly.add(name);
            else unreadable.add(name);
            continue;
          }
        }
        if (crossed) viewOnly.add(name);
        candidates.set(name, detectLanguage(name, undefined, overrides, exists));
      }
      frontier = next;
    }
  } finally { gitIgnore.close(); }
  return { candidates, exists, unreadable, sandboxOnly, walkedDirectories, viewOnly, trackedLinks, indexVersion };
}

/** A tracked link resolved inside the checkout, or false when only the kernel-like walk can follow it. */
function opensTrackedLink(view: NativeRetirementView, name: string): boolean {
  try {
    fs.closeSync(openTrackedSourceLinkAt(view.rootFd, name).fd);
    return true;
  } catch (error) {
    if (needsSandboxView(error)) return false;
    throw error;
  }
}
