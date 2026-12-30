import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { decodeGitignorePatterns } from '../extraction';
import { normalizeOrigin } from './config';
import { capturePodPolicy, podPolicyOwners, policyDigest, type PolicyFileReceipt } from './retirement-pod-policy';
import { O_PATH, openScopeAt, readPinnedPolicyBytes, sourceVersion } from './source-witness-linux';

export interface NativeRetirementView {
  root: string;
  rootFd: number;
  mountId: string;
}

export const nativeGit = '/usr/bin/git';
export const nativeGitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
export const nativeGitOptions = { env: nativeGitEnv, encoding: 'utf8' as const, timeout: 5000, maxBuffer: 32 * 1024 * 1024 };
const pinFlags = O_PATH | fs.constants.O_NOFOLLOW;

// Preserve dot-dot components for openat2 to check. Lexical normalization
// before the open could otherwise skip a symlink that Git would follow.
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
    const output = execFileSync(nativeGit, ['config', '--null', '--list', ...args], {
      ...nativeGitOptions, env, cwd, input, stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (output.includes('\ufffd')) throw new Error('Invalid Git config encoding');
    return output.split('\0').filter(Boolean);
  } catch {
    throw new Error('Cannot parse captured retirement Git config');
  }
}

function parseConfig(bytes: Buffer | undefined, source: ConfigSource): Setting[] {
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

const remoteURL = /^remote\..+\.url$/;
const conditionPrefix = 'includeif.';
const hasconfig = 'hasconfig:remote.*.url:';
const includesCondition = (key: string) => key.startsWith(conditionPrefix) && key.endsWith('.path');
const conditionOf = (setting: Setting) => setting.key.slice(conditionPrefix.length, -'.path'.length);

function quoteGitValue(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t').replaceAll('\b', '\\b')}"`;
}

/** Ask Git to match URLs against conditions using only captured values and fixture includes. */
function matchingConditions(conditions: string[], urls: string[]): Set<string> {
  if (!conditions.length || !urls.length) return new Set();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retirement-config-'));
  try {
    const inputs = path.join(dir, 'config');
    let text = `[remote "retirement"]\n${urls.map(url => `url = ${quoteGitValue(url)}\n`).join('')}`;
    for (const [index, condition] of conditions.entries()) {
      if (condition.includes('\n') || condition.includes('\r')) throw new Error('Invalid Git include condition');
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
  if (raw === undefined || raw === null) return [];
  const rewrites = new Map<string, string[]>();
  for (const { key, value } of settings) {
    const match = key.match(/^url\.(.*)\.insteadof$/);
    if (!match || value === null) continue;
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
  const home = os.homedir();
  const xdg = env.XDG_CONFIG_HOME || `${home}/.config`;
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
  const global = env.GIT_CONFIG_GLOBAL === undefined ? [`${xdg}/git/config`, `${home}/.gitconfig`] : [env.GIT_CONFIG_GLOBAL];
  const direct = (file: string) => readConfig({ authority: 'checkout', file: `${view.root}/${file}` });
  const local = direct(`${commonDir}/config`);
  const useWorktree = local.filter(row => row.key === 'extensions.worktreeconfig').at(-1);
  const worktree = useWorktree && gitBoolean(useWorktree.value) ? direct(`${indexDir}/config.worktree`) : [];
  const environment = settingsFromEnvironment(env);
  receipt.settings = environment.map(({ key, value }) => ({ key, sha256: policyDigest(value!) }));
  let settings = expandPlain([
    ...[...system, ...global].flatMap(file => file ? readConfig({ authority: 'pod', file: absolutePath(file, view.root) }) : []),
    ...local, ...worktree, ...environment,
  ]);
  const urls = settings.flatMap(({ key, value }) => remoteURL.test(key) && value !== null ? [value] : []);
  while (settings.some(row => includesCondition(row.key))) {
    const conditions = [...new Set(settings.filter(row => includesCondition(row.key)).map(conditionOf))];
    if (conditions.some(condition => !condition.startsWith(hasconfig))) {
      throw new Error('Git include condition requires the live repository context');
    }
    const matching = matchingConditions(conditions, urls);
    settings = settings.flatMap(row => {
      if (!includesCondition(row.key)) return [row];
      if (!matching.has(conditionOf(row))) return [];
      const rows = include(row, depths.get(row)!);
      if (rows.some(({ key }) => remoteURL.test(key))) throw new Error('Remote URL in a hasconfig include');
      return rows;
    });
  }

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
  const defaultIgnore = absolutePath(`${xdg}/git/ignore`, view.root);
  let excludes = '';
  if (!configured) {
    excludes = checkedPatterns(podFile(defaultIgnore).bytes, defaultIgnore);
  } else if (configured.value && (configured.value !== '/dev/null' || configured.source.authority === 'checkout')) {
    const file = absolutePath(expandHome(configured.value, home), view.root);
    if (configured.source.authority === 'checkout' || file.startsWith(`${view.root}/`)) {
      excludes = checkedPatterns(checkoutFile(checkoutPath(view, file)), file);
    } else {
      const captured = podFile(defaultIgnore);
      if (file !== defaultIgnore && file !== captured.receipt.final?.path) {
        throw new Error('Configured Git excludesFile is outside authorized pod policy');
      }
      excludes = checkedPatterns(captured.bytes, file);
    }
  }
  const origins = configuredOrigins(settings);
  if (!origins.length) throw new Error('No origin in the confined Git configuration');
  return { origins, index: `${indexDir}/index`, infoExclude: `${commonDir}/info/exclude`, excludes,
    projectExcludes: configured ? excludes : '', receipt };
}

export type NativeGitScope = ReturnType<typeof readNativeGitScope>;
