import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { getCodeGraphDir } from '../directory';
import CodeGraph from '../index';
import { PROJECT_CONFIG_FILENAME, withObservedProjectConfig } from '../project-config';
import { matchesTextInput } from '../resolution/input-reader';
import { isMissingPathError } from '../utils';
import { sharedCheckout, type SharedCheckout } from './config';
import { verifyNativeRetirementContent, type NativeRetirementView } from './retirement-native-check';
import { readWithSourceWitness, retirementReadWasStable, sourceVersion } from './source-witness-linux';
import { readManifest, type SharedIndex } from './store';

const maxReadBudgetMS = 50 * 60 * 1000;

const extFilesystem = 0xef53;

interface RetirementReplyBase {
  checkout: SharedCheckout;
  status: SharedIndex;
  verifyView: () => void;
}

export class RetirementSourcesChanged extends Error {
  constructor(readonly unreadable: string[], readonly pathStats: number) {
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
  if (process.platform !== 'linux' || fd === undefined || !Number.isSafeInteger(fd) || fd < 3) {
    throw new Error('An authorized checkout directory descriptor is required');
  }
  const anchor = `/proc/self/fd/${fd}`;
  const held = fs.fstatSync(fd, { bigint: true });
  if (!held.isDirectory() || fs.readlinkSync(anchor) !== root || fs.statfsSync(anchor).type !== extFilesystem) {
    throw new Error('The request does not name the authorized checkout on its qualified mount');
  }
  const mount = mountId(fd);
  const covers = coveringMounts(root);
  const admitsStat: NativeRetirementView['admitsStat'] = (filename, stats) =>
    inside(root, filename) && stats.dev === held.dev &&
    !covers.some(cover => filename === cover || inside(cover, filename));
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
    mountId: mount,
    admitsStat,
    admits: (filename, sourceFd, stats) =>
      admitsStat(filename, stats) && mountId(sourceFd) === mount && fs.readlinkSync(`/proc/self/fd/${sourceFd}`) === filename,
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

function directoryIdentity(directory: string): string {
  const stats = fs.statSync(directory, { bigint: true });
  if (!stats.isDirectory()) throw new Error('Retirement view is no longer a directory');
  return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
}

function readConfig(root: string, view: NativeRetirementView) {
  const filename = path.join(root, PROJECT_CONFIG_FILENAME);
  let descriptor: number;
  try {
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissingPathError(error)) return { bytes: null, version: null };
    throw error;
  }
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || !view.admits(filename, descriptor, before)) throw new Error('Retirement policy is outside the qualified view');
    const observed = readWithSourceWitness(descriptor, () => {
      const version = sourceVersion(descriptor);
      if (!version || version.mountId !== view.mountId) throw new Error('Cannot identify the retirement policy');
      const bytes = fs.readFileSync(descriptor);
      const after = fs.lstatSync(filename, { bigint: true });
      if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
          before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs ||
          sourceVersion(descriptor)?.key !== version.key) {
        throw new Error('Retirement policy changed while it was read');
      }
      return { bytes, version };
    });
    if (!retirementReadWasStable(observed.value.version, observed.witness)) {
      throw new Error('Retirement policy has no stable source witness');
    }
    return observed.value;
  } finally {
    fs.closeSync(descriptor);
  }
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
      const shared = sharedCheckout(request.checkout);
      if (!shared || shared.root !== request.checkout) throw new Error('Cannot authenticate the shared checkout');
      indexPath = getCodeGraphDir(shared.root);
      const indexIdentity = fs.statSync(indexPath, { bigint: true });
      if (!indexIdentity.isDirectory() || !view.admitsStat(fs.realpathSync(indexPath), indexIdentity)) {
        throw new Error('Retirement index is outside the qualified view');
      }
      const opened = CodeGraph.openShared(shared, { observe: true });
      const { status } = opened;
      graph = opened.graph;
      result = { indexPath, ...status, ...unavailable };
      if (graph && status.state === 'ready' && status.generation) {
        let finalValidation: (() => void) | undefined;
        const verifyView = () => {
          view.verify();
          if (directoryIdentity(indexPath) !== `${indexIdentity.dev}:${indexIdentity.ino}:${indexIdentity.birthtimeNs}`) {
            throw new Error('Retirement index directory changed during verification');
          }
          finalValidation?.();
        };
        const manifest = readManifest(shared.repoDir, status.generation);
        const witnesses = manifest.resolutionInputs.filter(input =>
          input.op.op === 'readText' && input.op.path === PROJECT_CONFIG_FILENAME &&
          input.op.profile === 'detection' && input.op.maxBytes === undefined);
        let verified: ReturnType<typeof verifyNativeRetirementContent> = {
          contentCheck: 'unknown', mismatched: [], unreadable: [PROJECT_CONFIG_FILENAME],
        };
        const witness = witnesses.length === 1 ? witnesses[0] : undefined;
        if (witness !== undefined) {
          const config = readConfig(shared.root, view);
          const policyChanged = { contentCheck: 'mismatch' as const, mismatched: [PROJECT_CONFIG_FILENAME], unreadable: [] };
          if (!matchesTextInput(witness, config.bytes)) {
            verified = policyChanged;
          } else {
            const leasedGraph = graph;
            const configText = config.bytes?.toString('utf8') ?? null;
            const { validate, ...checked } = withObservedProjectConfig(
              shared.root, configText,
              () => verifyNativeRetirementContent(leasedGraph, view, request.cursor, () => performance.now() >= deadline),
            );
            verified = checked;
            if (validate) finalValidation = () => {
              const { unreadable, pathStats } = withObservedProjectConfig(shared.root, configText, validate);
              const policy = path.join(shared.root, PROJECT_CONFIG_FILENAME);
              const unchanged = config.version
                ? sourceVersion(policy)?.key === config.version.key
                : fs.lstatSync(policy, { throwIfNoEntry: false }) === undefined;
              if (!unchanged) throw new RetirementSourcesChanged([PROJECT_CONFIG_FILENAME], pathStats);
              if (unreadable.length) throw new RetirementSourcesChanged(unreadable, pathStats);
            };
          }
        }
        result = { indexPath, ...status, ...verified };
        reply = { checkout: shared, status, verifyView };
      }
    } catch (error) {
      process.stderr.write(`CodeGraph retirement verification for ${request.checkout}: ${String(error)}\n`);
      result = { indexPath, mode: 'unknown', state: 'unknown', ...unavailable };
    }
    try { await report(result, reply); } finally { graph?.close(); }
  }
}
