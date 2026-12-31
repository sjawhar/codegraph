import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { decodeGitignorePatterns } from '../extraction';
import { normalizeOrigin } from './config';
import { defaultGitIgnore } from './retirement-git-policy';
import { capturePodPolicy, podPolicyOwners, policyDigest, type PolicyFileReceipt } from './retirement-pod-policy';
import { isRetirementRelativePath, O_PATH, openScopeAt, readPinnedPolicyBytes, sourceVersion } from './source-witness-linux';

export interface NativeRetirementView {
  root: string;
  rootFd: number;
  mountId: string;
}

export const nativeGit = '/usr/bin/git';
export const nativeGitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
export const nativeGitNoHooks = ['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null'] as const;
export const nativeGitOptions = { env: nativeGitEnv, encoding: 'utf8' as const, timeout: 5000, maxBuffer: 32 * 1024 * 1024 };
const pinFlags = O_PATH | fs.constants.O_NOFOLLOW;

// Preserve dot-dot components so the descriptor walk can reject them before
// opening anything. Lexical normalization could skip a symlink.
function absolutePath(file: string, directory: string): string {
  return path.isAbsolute(file) ? file : `${directory}/${file}`;
}

function checkoutPath(view: NativeRetirementView, file: string, directory = view.root): string {
  const wanted = absolutePath(file, directory);
  if (wanted === view.root) return '.';
  if (!wanted.startsWith(`${view.root}/`)) throw new Error('Git metadata is outside the retirement checkout');
  return wanted.slice(view.root.length + 1);
}

export function readCheckoutPolicy(view: NativeRetirementView, file: string): Buffer | undefined {
  let fd: number;
  try { fd = openScopeAt(view.rootFd, file, pinFlags); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const version = sourceVersion(fd);
    if (!version || version.mountId !== view.mountId) throw new Error('Cannot verify checkout Git policy');
    return readPinnedPolicyBytes(fd, version);
  } finally { fs.closeSync(fd); }
}

function gitDirectories(view: NativeRetirementView): { indexDir: string; commonDir: string } {
  const entry = openScopeAt(view.rootFd, '.git', pinFlags);
  let indexDir = '.git';
  try {
    if (!fs.fstatSync(entry).isDirectory()) {
      const pointer = readCheckoutPolicy(view, '.git')?.toString('utf8').trimEnd();
      if (!pointer?.startsWith('gitdir: ')) throw new Error('Cannot qualify the retirement Git directory');
      indexDir = checkoutPath(view, pointer.slice('gitdir: '.length));
    }
  } finally { fs.closeSync(entry); }
  const directoryFlags = pinFlags | fs.constants.O_DIRECTORY;
  fs.closeSync(openScopeAt(view.rootFd, indexDir, directoryFlags));
  const common = readCheckoutPolicy(view, `${indexDir}/commondir`)?.toString('utf8').trimEnd();
  const commonDir = common ? checkoutPath(view, common, `${view.root}/${indexDir}`) : indexDir;
  fs.closeSync(openScopeAt(view.rootFd, commonDir, directoryFlags));
  return { indexDir, commonDir };
}

interface Setting {
  key: string;
  value: string | null;
  source: ConfigSource;
}

interface ConfigSource {
  authority: 'pod' | 'checkout';
  file?: string;
}

function configList(args: string[], cwd: string, input?: Buffer | string, global?: string): string[] {
  try {
    const env = global ? { ...nativeGitEnv, GIT_CONFIG_GLOBAL: global, GIT_CEILING_DIRECTORIES: path.dirname(cwd) } : nativeGitEnv;
    const output = execFileSync(nativeGit, [...nativeGitNoHooks, 'config', '--null', '--list', ...args], {
      ...nativeGitOptions, env, cwd, input, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    if (output.includes('\ufffd')) throw new Error('Invalid Git config encoding');
    return output.split('\0').filter(Boolean);
  } catch {
    throw new Error('Cannot parse captured retirement Git config');
  }
}

function parseConfig(bytes: Buffer | undefined, source: ConfigSource): Setting[] {
  // Git parses the config bytes itself. Include paths remain data here.
  if (bytes === undefined) return [];
  return configList(['--no-includes', '--file', '-'], '/', bytes).map(row => {
    const separator = row.indexOf('\n');
    return separator < 0 ? { key: row, value: null, source } : {
      key: row.slice(0, separator), value: row.slice(separator + 1), source,
    };
  });
}

function gitBoolean(value: string | null): boolean {
  if (value === null || /^(true|yes|on)$/i.test(value)) return true;
  if (value === '' || /^(false|no|off)$/i.test(value)) return false;
  if (/^[+-]?\d+$/.test(value)) return Number(value) !== 0;
  throw new Error('Invalid retirement Git boolean setting');
}

function expandHome(value: string, home: string): string {
  if (!home && value.startsWith('~')) throw new Error('Git policy references an unavailable home directory');
  if (value === '~') return home;
  if (value.startsWith('~/')) return `${home}/${value.slice(2)}`;
  if (value.startsWith('~') || value.startsWith('%(prefix)')) throw new Error('Unsupported Git policy path expansion');
  return value;
}

function settingsFromEnvironment(env: NodeJS.ProcessEnv): Setting[] {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(count) || count < 0 || count > 1024) throw new Error('Invalid Git configuration count');
  return Array.from({ length: count }, (_, index) => {
    const key = env[`GIT_CONFIG_KEY_${index}`]?.match(/^([a-z][\w-]*)(\..+)?\.([a-z][a-z\d-]*)$/i);
    const value = env[`GIT_CONFIG_VALUE_${index}`];
    if (!key || value === undefined) throw new Error('Incomplete or invalid Git configuration');
    return { key: `${key[1]!.toLowerCase()}${key[2] ?? ''}.${key[3]!.toLowerCase()}`, value, source: { authority: 'pod' } };
  });
}

const remoteURL = /^remote\..*\.url$/s;
const conditionPrefix = 'includeif.';
const hasconfig = 'hasconfig:remote.*.url:';
const onbranch = 'onbranch:';
const includesCondition = (key: string) => key.startsWith(conditionPrefix) && key.endsWith('.path');
const conditionOf = (setting: Setting) => setting.key.slice(conditionPrefix.length, -'.path'.length);

function quoteGitValue(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t').replaceAll('\b', '\\b')}"`;
}

function conditionKind(condition: string): 'hasconfig' | 'onbranch' {
  if (/[\u0000-\u001f\u007f]/.test(condition)) throw new Error('Cannot qualify the Git include condition');
  if (condition.startsWith(hasconfig)) return 'hasconfig';
  if (condition.startsWith(onbranch)) return 'onbranch';
  // Git matches gitdir against the real path of the Git directory, which
  // depends on links outside the descriptor-rooted checkout. Git skips a kind
  // it does not know, and another Git version may know it.
  const kind = /^(gitdir|gitdir\/i):/.exec(condition)?.[1] ?? 'unrecognized';
  throw new Error(`Cannot qualify the Git include condition kind ${kind}`);
}

/**
 * Ask Git to match conditions using only captured remote URLs, the checkout's
 * HEAD and fixture includes. Git decides onbranch from the HEAD of the
 * repository it runs in, so a HEAD makes the scratch directory a repository.
 */
function matchingConditions(conditions: string[], urls: string[], head?: string): Set<string> {
  if (!conditions.length) return new Set();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retirement-config-'));
  try {
    if (head !== undefined) {
      fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.git', 'refs'));
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), head, { mode: 0o600 });
    }
    const inputs = path.join(dir, 'config');
    let text = `[remote "retirement"]\n${urls.map(url => `url = ${quoteGitValue(url)}\n`).join('')}`;
    for (const [index, condition] of conditions.entries()) {
      fs.writeFileSync(path.join(dir, `match-${index}`), `[retirement]\n matched = ${index}\n`, { mode: 0o600 });
      text += `[includeIf ${quoteGitValue(condition)}]\n path = match-${index}\n`;
    }
    fs.writeFileSync(inputs, text, { mode: 0o600 });
    const matches = configList(['--includes'], dir, undefined, inputs).flatMap(row => {
      const hit = row.match(/^retirement\.matched\n(\d+)$/);
      return hit ? [conditions[Number(hit[1])]!] : [];
    });
    return new Set(matches);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function configuredOrigins(settings: Setting[]): string[] {
  const raw = settings.find(({ key }) => key === 'remote.origin.url')?.value;
  if (!raw) return [];
  // Keep the first fetch URL as a fallback when Git's effective URL points
  // at a transport cache. Equal-length rewrites keep Git's first base.
  const rewrites = new Map<string, string[]>();
  for (const { key, value } of settings) {
    const match = key.match(/^url\.(.*)\.insteadof$/s);
    if (!match) continue;
    if (value === null) throw new Error('Git URL rewrite has no value');
    const base = match[1]!;
    const prefixes = rewrites.get(base) ?? [];
    prefixes.push(value);
    rewrites.set(base, prefixes);
  }
  let effective = raw;
  let longest = -1;
  for (const [base, prefixes] of rewrites) {
    for (const prefix of prefixes) {
      if (prefix.length <= longest || !raw.startsWith(prefix)) continue;
      effective = base + raw.slice(prefix.length);
      longest = prefix.length;
    }
  }
  return [...new Set([normalizeOrigin(effective), normalizeOrigin(raw)].filter((origin): origin is string => origin !== null))];
}

function checkedPatterns(bytes: Buffer | undefined, file: string): string {
  if (!bytes) return '';
  const patterns = decodeGitignorePatterns(bytes, file);
  if (patterns !== bytes.toString('utf8')) throw new Error('Cannot qualify retirement Git ignore patterns');
  return patterns;
}

export function readNativeGitScope(view: NativeRetirementView) {
  const env = process.env;
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS']
    .some(key => env[key] !== undefined)) throw new Error('Git environment overrides the retirement checkout');
  const home = env.HOME ?? '';
  const xdg = env.XDG_CONFIG_HOME || (home ? `${home}/.config` : '');
  const owners = podPolicyOwners();
  const { indexDir, commonDir } = gitDirectories(view);
  const receipt = {
    environment: [home, xdg, env.GIT_CONFIG_NOSYSTEM, env.GIT_CONFIG_GLOBAL, env.GIT_CONFIG_SYSTEM, env.GIT_CONFIG_COUNT],
    settings: [] as { key: string; sha256: string }[],
    podFiles: [] as PolicyFileReceipt[],
    checkoutFiles: [] as { file: string; sha256?: string }[],
  };
  function podFile(file: string) {
    const captured = capturePodPolicy(file, view.root, view.rootFd, owners);
    receipt.podFiles.push(captured.receipt);
    return captured;
  }
  function checkoutFile(file: string) {
    const bytes = readCheckoutPolicy(view, file);
    receipt.checkoutFiles.push({ file, sha256: bytes && policyDigest(bytes) });
    return bytes;
  }
  let fileCount = 0;
  function readConfig(source: ConfigSource): Setting[] {
    if (++fileCount > 128) throw new Error('Too many retirement Git config includes');
    const file = source.file!;
    if (source.authority === 'pod' && file === '/dev/null') return [];
    return parseConfig(source.authority === 'pod' ? podFile(file).bytes : checkoutFile(checkoutPath(view, file)), source);
  }

  function include(setting: Setting, depth: number): Setting[] {
    if (depth >= 10 || !setting.value) throw new Error('Invalid or too deeply nested retirement Git config include');
    const target = expandHome(setting.value, home);
    if (!setting.source.file && !path.isAbsolute(target)) throw new Error('Relative Git include without a source file');
    const file = absolutePath(target, setting.source.file ? path.dirname(setting.source.file) : view.root);
    return expandPlain(readConfig({ authority: setting.source.authority, file }), depth + 1);
  }

  const depths = new Map<Setting, number>();
  function expandPlain(rows: Setting[], depth = 0): Setting[] {
    return rows.flatMap(row => {
      if (row.key === 'include.path') return include(row, depth);
      if (includesCondition(row.key)) depths.set(row, depth);
      return [row];
    });
  }

  const system = gitBoolean(env.GIT_CONFIG_NOSYSTEM ?? '') ? [] : [env.GIT_CONFIG_SYSTEM ?? '/etc/gitconfig'];
  const global = env.GIT_CONFIG_GLOBAL === undefined
    ? [xdg && `${xdg}/git/config`, home && `${home}/.gitconfig`] : [env.GIT_CONFIG_GLOBAL];
  const direct = (file: string) => readConfig({ authority: 'checkout', file: `${view.root}/${file}` });
  const local = direct(`${commonDir}/config`);
  const useWorktree = local.filter(row => row.key === 'extensions.worktreeconfig').at(-1);
  const worktree = useWorktree && gitBoolean(useWorktree.value) ? direct(`${indexDir}/config.worktree`) : [];
  const environment = settingsFromEnvironment(env);
  receipt.settings = environment.map(({ key, value }) => ({ key, sha256: policyDigest(value!) }));
  const inputs = expandPlain([
    ...[...system, ...global].flatMap(file => file ? readConfig({ authority: 'pod', file: absolutePath(file, view.root) }) : []),
    ...local, ...worktree, ...environment,
  ]);
  const urls = inputs.flatMap(({ key, value }) => {
    if (!remoteURL.test(key)) return [];
    if (value === null) throw new Error('Git remote URL has no value');
    if (value === '') throw new Error('Empty Git remote URL has version-dependent semantics');
    return [value];
  });
  let head: string | undefined;
  function checkoutHead(): string {
    if (head !== undefined) return head;
    const text = checkoutFile(`${indexDir}/HEAD`)?.toString('utf8') ?? '';
    const branch = /^ref: (refs\/[^\x00-\x20\x7f]+)\n$/.exec(text)?.[1];
    if (branch === undefined ? !/^[0-9a-f]{40}(?:[0-9a-f]{24})?\n$/.test(text) : !isRetirementRelativePath(branch)) {
      throw new Error('Cannot qualify the checkout HEAD for a Git onbranch include');
    }
    // A reftable repository leaves the placeholder refs/heads/.invalid in its
    // HEAD file and keeps the real HEAD in the table. No branch name has a
    // component that starts with a dot, so the scratch repository could
    // only misread such a HEAD.
    if (branch?.split('/').some(part => part.startsWith('.'))) {
      throw new Error('Cannot qualify the checkout HEAD for a Git onbranch include');
    }
    // Git follows HEAD through any chain of symbolic refs before it matches
    // a branch. The scratch repository has no refs to follow, so a chain
    // stays unknown. A per-worktree ref is in the worktree's Git directory.
    const symbolic = (dir: string) => checkoutFile(`${dir}/${branch}`)?.toString('utf8').startsWith('ref:');
    if (branch !== undefined && (symbolic(indexDir) || (commonDir !== indexDir && symbolic(commonDir)))) {
      throw new Error('Cannot qualify a symbolic branch behind the checkout HEAD');
    }
    head = text;
    return head;
  }
  const branchMatches = new Map<string, boolean>();
  function matchesBranch(condition: string): boolean {
    let matched = branchMatches.get(condition);
    if (matched === undefined) {
      matched = matchingConditions([condition], [], checkoutHead()).has(condition);
      branchMatches.set(condition, matched);
    }
    return matched;
  }

  const conditional = new Map<Setting, Setting[]>();
  function captureConditions(rows: Setting[]): void {
    for (const row of rows) {
      if (!includesCondition(row.key)) continue;
      const condition = conditionOf(row);
      // Git reads an onbranch target only when the branch matches. Its
      // remote-URL pre-scan reads every hasconfig target, active or not.
      if (conditionKind(condition) === 'onbranch' && !matchesBranch(condition)) continue;
      const included = include(row, depths.get(row)!);
      // Git fails on a remote URL in an active conditional include when a
      // hasconfig include starts its pre-scan, and applies the URL otherwise.
      // The URL list used here models neither case.
      if (included.some(({ key }) => remoteURL.test(key))) throw new Error('Remote URL in a conditional Git include');
      conditional.set(row, included);
      captureConditions(included);
    }
  }
  captureConditions(inputs);
  const remoteConditions = [...conditional.keys()].map(conditionOf).filter(condition => condition.startsWith(hasconfig));
  const conditions = matchingConditions([...new Set(remoteConditions)], urls);
  function applyConditions(rows: Setting[]): Setting[] {
    return rows.flatMap(row => {
      if (!includesCondition(row.key)) return [row];
      // Only an onbranch include whose branch matches was captured.
      const included = conditional.get(row);
      const condition = conditionOf(row);
      return included && (condition.startsWith(onbranch) || conditions.has(condition)) ? applyConditions(included) : [];
    });
  }
  const settings = applyConditions(inputs);

  const effective = new Map(settings.map(row => [row.key, row]));
  for (const { key } of settings) {
    if (key === 'core.worktree' || (key.startsWith('extensions.') && key !== 'extensions.worktreeconfig')) {
      throw new Error('Git setting changes the retirement checkout or index format');
    }
  }
  for (const key of ['core.ignorecase', 'core.bare', 'core.sparsecheckout']) {
    const setting = effective.get(key);
    if (setting && gitBoolean(setting.value)) throw new Error('Git setting changes the qualified retirement census');
  }
  // ls-files and the source walk use no attributes or content filters. The
  // isolated index decoder also does not execute the configured fsmonitor or hooks.
  const configured = effective.get('core.excludesfile');
  if (configured?.value === null) throw new Error('Git excludesFile has no value');
  const defaultFile = defaultGitIgnore();
  const defaultIgnore = defaultFile && absolutePath(defaultFile, view.root);
  let excludes = '';
  if (!configured) {
    if (defaultIgnore) excludes = checkedPatterns(podFile(defaultIgnore).bytes, defaultIgnore);
  } else if (configured.value && (configured.value !== '/dev/null' || configured.source.authority === 'checkout')) {
    const file = absolutePath(expandHome(configured.value, home), view.root);
    if (configured.source.authority === 'checkout' || file.startsWith(`${view.root}/`)) {
      excludes = checkedPatterns(checkoutFile(checkoutPath(view, file)), file);
    } else if (defaultIgnore) {
      const captured = podFile(defaultIgnore);
      if (file !== defaultIgnore && file !== captured.receipt.final?.path) {
        throw new Error('Configured Git excludesFile is outside authorized pod policy');
      }
      excludes = checkedPatterns(captured.bytes, file);
    } else {
      throw new Error('Configured Git excludesFile is outside authorized pod policy');
    }
  }
  const origins = configuredOrigins(settings);
  if (!origins.length) throw new Error('No origin in the confined Git configuration');
  return { origins, index: `${indexDir}/index`, infoExclude: `${commonDir}/info/exclude`, excludes,
    projectExcludes: configured ? excludes : '', receipt };
}

export type NativeGitScope = ReturnType<typeof readNativeGitScope>;
