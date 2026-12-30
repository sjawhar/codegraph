import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { getCodeGraphDir } from '../directory';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import CodeGraph from '../index';
import { PROJECT_CONFIG_FILENAME, withObservedProjectConfig } from '../project-config';
import { matchesTextInput } from '../resolution/input-reader';
import { isMissingPathError } from '../utils';
import { sharedCheckout, type SharedCheckout } from './config';
import { verifyNativeRetirementContent } from './retirement-native-check';
import { readNativeGitScope, type NativeRetirementView } from './retirement-native-git';
import { gitIgnoreScopeDigest } from './retirement-git-policy';
import {
  O_PATH, openScopeAt, openSourceAt, readPolicyBytes, readWithSourceWitness, retirementReadWasStable, sourceVersion,
} from './source-witness-linux';
import { readManifest, type SharedIndex } from './store';

const maxReadBudgetMS = 50 * 60 * 1000;

const extFilesystem = 0xef53;

interface RetirementReplyBase {
  checkout: SharedCheckout;
  status: SharedIndex;
  verifyView: () => void;
}

export class RetirementSourcesChanged extends Error {
  constructor(readonly unreadable: string[], readonly mismatched: string[], readonly pathStats: number) {
    super('A source changed during retirement verification');
  }
}

function mountId(fd: number): string {
  const id = /^mnt_id:\s+(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
  if (!id) throw new Error('Cannot verify the retirement mount for the held descriptor');
  return id;
}

function inside(root: string, filename: string): boolean {
  const relative = path.relative(root, filename);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function coveringMounts(root: string): string[] {
  return fs.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => {
    const mount = line.split(' ', 5)[4];
    if (!mount) throw new Error('Cannot verify retirement mount coverage');
    return mount.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  }).filter(mount => inside(root, mount));
}

function openQualifiedView(fd: number | undefined, root: string): NativeRetirementView & { verify(): void } {
  if (process.platform !== 'linux' || fd !== 3) {
    throw new Error('An authorized checkout directory on fd 3 is required');
  }
  const anchor = `/proc/self/fd/${fd}`;
  const held = fs.fstatSync(fd, { bigint: true });
  if (!held.isDirectory() || fs.readlinkSync(anchor) !== root || fs.statfsSync(anchor).type !== extFilesystem) {
    throw new Error('The request does not name the authorized checkout on its qualified mount');
  }
  const mount = mountId(fd);
  const covers = coveringMounts(root);
  const verify = () => {
    const now = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const current = fs.fstatSync(now, { bigint: true });
      if (held.dev !== current.dev || held.ino !== current.ino || mount !== mountId(now) ||
          fs.readlinkSync(anchor) !== root || JSON.stringify(coveringMounts(root)) !== JSON.stringify(covers)) {
        throw new Error('The authorized checkout or its covering mounts changed during verification');
      }
    } finally { fs.closeSync(now); }
  };
  verify();
  return {
    root,
    rootFd: fd,
    mountId: mount,
    verify,
  };
}

interface RetirementRequest {
  checkout: string;
  directory?: string;
  cursor?: string;
  budgetMS: number;
}

function parseRequest(line: string): RetirementRequest {
  const request = JSON.parse(line) as Partial<RetirementRequest> | null;
  if (request === null || typeof request.checkout !== 'string' || !path.isAbsolute(request.checkout) ||
      typeof request.budgetMS !== 'number' || !Number.isSafeInteger(request.budgetMS) || request.budgetMS <= 0 ||
      request.budgetMS > maxReadBudgetMS ||
      (request.directory !== undefined && (typeof request.directory !== 'string' || !request.directory ||
       request.directory.trim() !== request.directory || request.directory === '.' || request.directory.includes('..') ||
       /[/\\\0]/.test(request.directory))) ||
      (request.cursor !== undefined && (typeof request.cursor !== 'string' || request.cursor.length > 256))) {
    throw new Error('Invalid retirement verification request');
  }
  return request as RetirementRequest;
}

function directoryIdentity(view: NativeRetirementView, directory: string): string {
  const fd = openSourceAt(view.rootFd, directory, O_PATH | fs.constants.O_DIRECTORY);
  try {
    const stats = fs.fstatSync(fd, { bigint: true });
    return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
  } finally { fs.closeSync(fd); }
}

function policyVersion(view: NativeRetirementView) {
  let fd: number;
  try {
    fd = openScopeAt(view.rootFd, PROJECT_CONFIG_FILENAME, O_PATH | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  try {
    const version = sourceVersion(fd);
    if (!version || version.mountId !== view.mountId) throw new Error('Cannot identify the retirement policy');
    return version;
  } finally { fs.closeSync(fd); }
}

function readConfig(view: NativeRetirementView) {
  let pin: number;
  try {
    pin = openScopeAt(view.rootFd, PROJECT_CONFIG_FILENAME, O_PATH | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissingPathError(error)) return { bytes: null, version: null };
    throw error;
  }
  try {
    const pinnedVersion = sourceVersion(pin);
    if (!pinnedVersion || pinnedVersion.mountId !== view.mountId || pinnedVersion.size > MAX_SOURCE_FILE_SIZE_BYTES) {
      throw new Error('Cannot identify the retirement policy');
    }
    const descriptor = fs.openSync(`/proc/self/fd/${pin}`, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const observed = readWithSourceWitness(descriptor, () => {
        if (sourceVersion(descriptor)?.key !== pinnedVersion.key) throw new Error('Retirement policy changed before the read');
        const bytes = readPolicyBytes(descriptor, pinnedVersion.size);
        if (sourceVersion(descriptor)?.key !== pinnedVersion.key || policyVersion(view)?.key !== pinnedVersion.key) {
          throw new Error('Retirement policy changed while it was read');
        }
        return { bytes, version: pinnedVersion };
      });
      if (!retirementReadWasStable(observed.value.version, observed.witness)) {
        throw new Error('Retirement policy has no stable source witness');
      }
      return observed.value;
    } finally { fs.closeSync(descriptor); }
  } finally { fs.closeSync(pin); }
}

/** Serve the owner on a launcher-authorized native view, with guarded replies. */
export async function runNativeRetirementVerifier(
  rootFd: number | undefined, report: (result: object, base?: RetirementReplyBase) => Promise<void>,
): Promise<void> {
  const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  const inheritedDirectory = process.env.CODEGRAPH_DIR;
  for await (const line of input) {
    const request = parseRequest(line);
    const deadline = performance.now() + request.budgetMS;
    const directory = request.directory ?? inheritedDirectory;
    if (directory === undefined) delete process.env.CODEGRAPH_DIR;
    else process.env.CODEGRAPH_DIR = directory;
    let indexPath = path.join(request.checkout, directory || '.codegraph');
    const unavailable = { contentCheck: 'unknown', mismatched: [], unreadable: ['.'] };
    let result: object = { indexPath, mode: 'unknown', state: 'unknown', ...unavailable };
    let graph: CodeGraph | null = null;
    let reply: RetirementReplyBase | undefined;
    try {
      const view = openQualifiedView(rootFd, request.checkout);
      const gitScope = readNativeGitScope(view);
      const shared = sharedCheckout(request.checkout, { observedOrigins: gitScope.origins });
      if (!shared || shared.root !== request.checkout) throw new Error('Cannot authenticate the shared checkout');
      indexPath = getCodeGraphDir(shared.root);
      const indexDirectory = path.relative(shared.root, indexPath);
      const indexIdentity = directoryIdentity(view, indexDirectory);
      const opened = CodeGraph.openShared(shared, { observe: true });
      const { status } = opened;
      graph = opened.graph;
      result = { indexPath, ...status, ...unavailable };
      if (graph && status.state === 'ready' && status.generation) {
        let finalValidation: (() => RetirementSourcesChanged | undefined) | undefined;
        const verifyView = () => {
          const changes = finalValidation?.();
          if (directoryIdentity(view, indexDirectory) !== indexIdentity) {
            throw new Error('Retirement index directory changed during verification');
          }
          view.verify();
          if (changes) throw changes;
        };
        const expected = graph.getRetirementSnapshot();
        if (expected?.gitIgnoreScope === gitIgnoreScopeDigest(gitScope.excludes, gitScope.projectExcludes)) {
          const manifest = readManifest(shared.repoDir, status.generation);
          const witnesses = manifest.resolutionInputs.filter(input =>
            input.op.op === 'readText' && input.op.path === PROJECT_CONFIG_FILENAME &&
            input.op.profile === 'detection' && input.op.maxBytes === undefined);
          const witness = witnesses.length === 1 ? witnesses[0] : undefined;
          let verified: ReturnType<typeof verifyNativeRetirementContent> = {
            contentCheck: 'unknown', mismatched: [], unreadable: [PROJECT_CONFIG_FILENAME],
          };
          if (witness !== undefined) {
            const config = readConfig(view);
            if (!matchesTextInput(witness, config.bytes)) {
              verified = { contentCheck: 'mismatch', mismatched: [PROJECT_CONFIG_FILENAME], unreadable: [] };
            } else {
              const configText = config.bytes?.toString('utf8') ?? null;
              const { validate, ...checked } = withObservedProjectConfig(view.root, configText,
                () => verifyNativeRetirementContent(expected, view, gitScope, request.cursor, () => performance.now() >= deadline));
              verified = checked;
              if (validate) finalValidation = () => {
                const { unreadable, mismatched = [], pathStats } = withObservedProjectConfig(view.root, configText, validate);
                try {
                  if (policyVersion(view)?.key !== config.version?.key) unreadable.push(PROJECT_CONFIG_FILENAME);
                } catch {
                  unreadable.push(PROJECT_CONFIG_FILENAME);
                }
                if (unreadable.length || mismatched.length) {
                  return new RetirementSourcesChanged(unreadable.sort(), mismatched, pathStats);
                }
                return undefined;
              };
            }
          }
          result = { indexPath, ...status, ...verified };
        }
        reply = { checkout: shared, status, verifyView };
      }
    } catch (error) {
      process.stderr.write(`CodeGraph retirement verification for ${request.checkout}: ${String(error)}\n`);
      result = { indexPath, mode: 'unknown', state: 'unknown', ...unavailable };
    }
    try { await report(result, reply); } finally { graph?.close(); }
  }
}
