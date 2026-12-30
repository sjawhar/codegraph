import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { readBoundedSourceFdSync } from '../file-limits';
import { isMissingPathError } from '../utils';
import { git } from './config';

export function gitIgnoreScopeDigest(untrackedRules: string, projectRules: string): string {
  return createHash('sha256').update(JSON.stringify([untrackedRules, projectRules])).digest('hex');
}

export function defaultGitIgnore(): string | undefined {
  const xdg = process.env.XDG_CONFIG_HOME;
  const home = process.env.HOME;
  if (xdg) return `${xdg}/git/ignore`;
  return home ? `${home}/.config/git/ignore` : undefined;
}

interface Rules {
  text: string;
  version?: string;
}

export interface ProducerGitIgnore {
  digest: string;
  observation: string;
}

const absent: Rules = { text: '' };
const fileVersion = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`;

function observedScope(configured: string | undefined, untracked: Rules, project: Rules): ProducerGitIgnore {
  return {
    digest: gitIgnoreScopeDigest(untracked.text, project.text),
    observation: JSON.stringify([configured, untracked.version, project.version]),
  };
}

function gitIgnorePath(root: string, filename: string): string {
  return path.isAbsolute(filename) ? filename : `${root}/${filename}`;
}

/** The ordinary producer may follow its own ignore path, but only reads a regular file. */
function observeRules(filename: string): Rules {
  let fd: number;
  try { fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (isMissingPathError(error)) return absent;
    throw error;
  }
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const { bytes } = readBoundedSourceFdSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    if (!bytes || fileVersion(before) !== fileVersion(after) ||
        fileVersion(after) !== fileVersion(fs.statSync(filename, { bigint: true })) ||
        BigInt(bytes.length) !== before.size) {
      throw new Error('Unstable producer Git ignore file');
    }
    const text = bytes.toString('utf8');
    if (text.includes('\0') || !Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Unsupported producer Git ignore encoding');
    return { text, version: fileVersion(after) };
  } finally { fs.closeSync(fd); }
}

/** Capture the external rules used by Git's untracked list and by CodeGraph's project filter. */
export function observeProducerGitIgnore(root: string): ProducerGitIgnore | undefined {
  if (process.platform !== 'linux' ||
      ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG'].some(key => process.env[key] !== undefined)) {
    return undefined;
  }
  try {
    let configured: string | undefined;
    try {
      configured = git(root, ['config', '--null', '--get', 'core.excludesFile']).slice(0, -1);
    } catch (error) {
      if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 1) return undefined;
    }
    if (configured === undefined) {
      const fallback = defaultGitIgnore();
      return observedScope(fallback, fallback ? observeRules(gitIgnorePath(root, fallback)) : absent, absent);
    }
    if (configured === '' || configured === '/dev/null') return observedScope(configured, absent, absent);
    // The extractor trims the setting and reads relative paths from its own
    // working directory. Git resolves relative paths from the repository.
    if (configured.trim() !== configured || configured.includes('\0') || configured.startsWith('%(prefix)')) return undefined;
    let filename = configured;
    let projectFilename = configured;
    if (configured.startsWith('~')) {
      const home = process.env.HOME;
      if (!home || !configured.startsWith('~/')) return undefined;
      filename = `${home}/${configured.slice(2)}`;
      projectFilename = path.join(homedir(), configured.slice(2));
    }
    const gitPath = gitIgnorePath(root, filename);
    const untrackedRules = observeRules(gitPath);
    const projectRules = gitPath === projectFilename ? untrackedRules : observeRules(projectFilename);
    return observedScope(configured, untrackedRules, projectRules);
  } catch {
    // Publication can proceed. The native verifier needs positive evidence.
    return undefined;
  }
}
