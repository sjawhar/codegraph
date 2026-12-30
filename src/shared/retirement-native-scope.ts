import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { isCodeGraphDataDir } from '../directory';
import {
  buildDefaultIgnoreFromPatterns, decodeGitignorePatterns, includeStaticRoots, loadExcludeMatcher, ScopeIgnore,
} from '../extraction';
import { detectLanguage, isSourceFile } from '../extraction/grammars';
import { loadIncludeIgnoredPatterns, loadIncludePatterns } from '../project-config';
import type { Language } from '../types';
import { isMissingPathError } from '../utils';
import {
  nativeGit, nativeGitEnv, nativeGitOptions, readCheckoutPolicy, type NativeGitScope, type NativeRetirementView,
} from './retirement-native-git';
import { O_PATH, openScopeAt, openSourceAt, sourceVersion } from './source-witness-linux';

const directoryFlags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

function readIgnore(view: NativeRetirementView, file: string): string {
  const bytes = readCheckoutPolicy(view, file);
  if (!bytes) return '';
  const patterns = decodeGitignorePatterns(bytes, file);
  if (patterns !== bytes.toString('utf8')) throw new Error(`Cannot qualify ignore patterns in ${file}`);
  return patterns;
}

/** Use Git's index decoder away from the checkout. No repository config, worktree or object directory is available there. */
function trackedFiles(view: NativeRetirementView, scope: NativeGitScope): Set<string> {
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
      const output = execFileSync(nativeGit, ['--git-dir', directory, 'ls-files', '--cached', '--stage', '--sparse', '-z'], {
        ...nativeGitOptions, cwd: directory, env: { ...nativeGitEnv, GIT_INDEX_FILE: `/proc/${process.pid}/fd/${index}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (sourceVersion(index)?.key !== version.key) throw new Error('Git index changed during retirement discovery');
      const names = new Set<string>();
      for (const row of output.split('\0')) {
        if (!row) continue;
        const tab = row.indexOf('\t');
        // A sparse tree or gitlink needs repository objects or separate Git authority.
        if (!/^(100644|100755|120000) [0-9a-f]{40} 0$/.test(row.slice(0, tab))) {
          throw new Error('Git index contains an entry outside the retirement census');
        }
        names.add(row.slice(tab + 1));
      }
      return names;
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  } finally { fs.closeSync(index); }
}

function existsInView(view: NativeRetirementView, file: string): boolean {
  try { fs.closeSync(openSourceAt(view.rootFd, file, O_PATH)); }
  catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  return true;
}

/** Walk the authorized view with the ordinary root scope policy and Git's tracked-file exception. */
export function scanNativeRetirementScope(
  view: NativeRetirementView, gitScope: NativeGitScope, overrides: Record<string, Language>, timeExpired?: () => boolean,
) {
  if (loadIncludeIgnoredPatterns(view.root).length) throw new Error('Embedded repository search requires its own Git view');
  const tracked = trackedFiles(view, gitScope);
  const trackedDirectories = new Set<string>();
  for (const name of tracked) {
    for (let slash = name.lastIndexOf('/'); slash !== -1; slash = name.lastIndexOf('/', slash - 1)) {
      const dir = name.slice(0, slash + 1);
      if (trackedDirectories.has(dir)) break;
      trackedDirectories.add(dir);
      if (slash === 0) throw new Error('Invalid tracked relative path');
    }
  }
  const rootPatterns = readIgnore(view, '.gitignore');
  const infoPatterns = readIgnore(view, gitScope.infoExclude);
  const otherPatterns = gitScope.excludes;
  const includePatterns = loadIncludePatterns(view.root);
  const include = includePatterns.length ? ignore().add(includePatterns) : null;
  const defaults = buildDefaultIgnoreFromPatterns([]);
  const scope = new ScopeIgnore(buildDefaultIgnoreFromPatterns([rootPatterns, infoPatterns, gitScope.projectExcludes]), [],
    loadExcludeMatcher(view.root), include, includeStaticRoots(includePatterns));
  const initialRules = ignore({ ignorecase: false }).add([otherPatterns, infoPatterns, rootPatterns]);
  const markers = new Map<string, boolean>();
  const exists = (file: string) => {
    const known = markers.get(file);
    if (known !== undefined) return known;
    const present = existsInView(view, file);
    markers.set(file, present);
    return present;
  };
  const candidates = new Map<string, Language>();
  const unreadable = new Set<string>();
  type IgnoreRules = { prefix: string; rules: Ignore };

  function walk(prefix: string, inherited: readonly IgnoreRules[], ancestorIgnored: boolean): void {
    if (timeExpired?.()) throw new Error('Retirement source census reached its time limit');
    const fd = openScopeAt(view.rootFd, prefix ? prefix.slice(0, -1) : '.', fs.constants.O_RDONLY | directoryFlags);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true }); }
    finally { fs.closeSync(fd); }
    if (prefix && entries.some(entry => entry.name === '.git')) throw new Error(`Separate Git view at ${prefix}`);
    const nested = prefix ? readIgnore(view, `${prefix}.gitignore`) : '';
    const rules = nested ? [...inherited, { prefix, rules: ignore({ ignorecase: false }).add(nested) }] : inherited;
    for (const entry of entries) {
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;
      if (entry.name.includes('\ufffd')) throw new Error('Cannot qualify directory entry encoding');
      if (timeExpired?.()) throw new Error('Retirement source census reached its time limit');
      const name = prefix + entry.name;
      const rel = entry.isDirectory() ? `${name}/` : name;
      if (scope.ignores(rel)) continue;
      let ignored = false;
      for (const rule of rules) {
        const result = rule.rules.test(rel.slice(rule.prefix.length));
        if (result.ignored || result.unignored) ignored = result.ignored;
      }
      const untrackedIgnored = ancestorIgnored || ignored;
      if (entry.isDirectory()) {
        if (!untrackedIgnored || trackedDirectories.has(rel) || include) walk(rel, rules, untrackedIgnored);
        continue;
      }
      if (untrackedIgnored && !tracked.has(name) && !(include?.ignores(name) && !defaults.ignores(name))) continue;
      if (entry.isSymbolicLink()) {
        try {
          const target = openSourceAt(view.rootFd, name, O_PATH);
          try {
            if (!fs.fstatSync(target).isFile()) unreadable.add(name);
          } finally { fs.closeSync(target); }
        } catch { unreadable.add(name); }
        if (unreadable.has(name)) continue;
      }
      if (!isSourceFile(name, overrides, exists)) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`Special source file at ${name}`);
      candidates.set(name, detectLanguage(name, undefined, overrides, exists));
    }
  }
  walk('', [{ prefix: '', rules: initialRules }], false);
  return { candidates, exists, unreadable };
}
