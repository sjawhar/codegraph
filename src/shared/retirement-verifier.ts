import * as fs from 'node:fs';
import * as os from 'node:os';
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
import {
  retirementPublication, verifyNativeRetirementContent, type NativeRetirementResult, type RetirementCensus,
  type RetirementPassRecord, type RetirementPublication, type RetirementRoute,
} from './retirement-native-check';
import { readNativeGitScope, type NativeRetirementView } from './retirement-native-git';
import { gitIgnoreScopeDigest } from './retirement-git-policy';
import {
  isRetirementRelativePath, O_PATH, openScopeAt, openSourceAt, readPolicyBytes, readWithRetirementClock, readWithSourceWitness,
  retirementReadWasStable, sourceMountId, sourceVersion, type RetirementReadMode,
} from './source-witness-linux';
import { readManifest, type SharedIndex } from './store';

const maxReadBudgetMS = 50 * 60 * 1000;

const extFilesystem = 0xef53;
const ninePFilesystem = 0x01021997;
/** File systems whose attributes come from the local kernel, so a ctime read is current (ruling 189b). */
const localFilesystems = new Set([
  extFilesystem, 0x58465342 /* xfs */, 0x9123683e /* btrfs */, 0x01021994 /* tmpfs */, 0x794c7630 /* overlayfs */,
  0x2fc12fc1 /* zfs */, 0xf2f52010 /* f2fs */, 0xca451a4e /* bcachefs */,
]);
const gVisorVersion = '#1 SMP Sun Jan 10 15:06:54 PST 2016';

interface QualifiedRetirementView extends NativeRetirementView {
  readMode: RetirementReadMode;
  verify(): void;
}

interface RetirementReplyBase {
  checkout: SharedCheckout;
  status: SharedIndex;
  verifyView: () => void;
}

export class RetirementSourcesChanged extends Error {
  constructor(
    readonly unreadable: string[],
    readonly mismatched: string[],
    readonly pathStats: number,
    readonly verificationCheckpoint?: NativeRetirementResult['verificationCheckpoint'],
  ) {
    super('A source changed during retirement verification');
  }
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

/** gVisor reports a fixed kernel version string on every host. */
function isGVisorKernel(): boolean {
  return os.version() === gVisorVersion || os.release().endsWith('-gvisor');
}

/**
 * A route names whose view the reader reads (ruling 189b). The read mode
 * follows from the route and the view together, never from the file system alone.
 */
function routeReadMode(route: RetirementRoute, filesystem: number): RetirementReadMode {
  const gVisor = isGVisorKernel();
  if (route === 'sandbox' && gVisor && filesystem === ninePFilesystem) return 'dense';
  if (route === 'microvm' && !gVisor && localFilesystems.has(filesystem)) return filesystem === extFilesystem ? 'extents' : 'dense';
  if (route === 'native-runc' && !gVisor && filesystem === extFilesystem) return 'extents';
  throw new Error(`The ${route} route cannot read a ${gVisor ? 'gVisor' : 'native'} kernel view of file system 0x${
    filesystem.toString(16)}`);
}

function openQualifiedView(fd: number | undefined, root: string, route: RetirementRoute): QualifiedRetirementView {
  if (process.platform !== 'linux' || fd !== 3) {
    throw new Error('An authorized checkout directory on fd 3 is required');
  }
  const anchor = `/proc/self/fd/${fd}`;
  const held = fs.fstatSync(fd, { bigint: true });
  if (!held.isDirectory() || fs.readlinkSync(anchor) !== root) {
    throw new Error('The request does not name the authorized checkout on its qualified mount');
  }
  const mount = sourceMountId(fd);
  const readMode = routeReadMode(route, fs.statfsSync(anchor).type);
  const covers = coveringMounts(root);
  const verify = () => {
    const now = fs.openSync(root, O_PATH | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const current = fs.fstatSync(now, { bigint: true });
      if (held.dev !== current.dev || held.ino !== current.ino || mount !== sourceMountId(now) ||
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
    readMode,
    verify,
  };
}

interface RetirementRequest {
  checkout: string;
  directory?: string;
  cursor?: string;
  budgetMS: number;
  route: RetirementRoute;
  paths?: string[];
  publication?: RetirementPublication;
  finalPass?: true;
  records?: RetirementPassRecord[];
  census?: RetirementCensus;
  roleMounts?: string[];
}

const routes: readonly unknown[] = ['sandbox', 'microvm', 'native-runc'] satisfies RetirementRoute[];

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isPublication(value: unknown): value is RetirementPublication {
  const publication = value as Partial<RetirementPublication> | null;
  return typeof publication === 'object' && publication !== null && typeof publication.baseGeneration === 'string' &&
    Number.isSafeInteger(publication.overlayRevision) && typeof publication.overlayDigest === 'string' &&
    typeof publication.scopeDigest === 'string';
}

function isPassRecord(value: unknown): value is RetirementPassRecord {
  const record = value as Partial<RetirementPassRecord> | null;
  return typeof record === 'object' && record !== null && typeof record.path === 'string' &&
    isRetirementRelativePath(record.path) && typeof record.version === 'string' && typeof record.language === 'string' &&
    typeof record.readStartNs === 'string' && /^[0-9]{1,20}$/.test(record.readStartNs) && typeof record.stable === 'boolean' &&
    (record.link === undefined || (typeof record.link === 'object' && record.link !== null &&
      typeof record.link.key === 'string' && typeof record.link.text === 'string' && /^(?:[0-9a-f]{2})+$/.test(record.link.text)));
}

function isCensus(value: unknown): value is RetirementCensus {
  const census = value as Partial<RetirementCensus> | null;
  return typeof census === 'object' && census !== null && typeof census.digest === 'string' &&
    /^[0-9a-f]{64}$/.test(census.digest) && typeof census.startNs === 'string' && /^[0-9]{1,20}$/.test(census.startNs);
}

function parseRequest(line: string): RetirementRequest {
  const request = JSON.parse(line) as Partial<RetirementRequest> | null;
  const native = request?.route === 'native-runc';
  if (request === null || typeof request.checkout !== 'string' || !path.isAbsolute(request.checkout) ||
      typeof request.budgetMS !== 'number' || !Number.isSafeInteger(request.budgetMS) || request.budgetMS <= 0 ||
      request.budgetMS > maxReadBudgetMS ||
      (request.directory !== undefined && (typeof request.directory !== 'string' || !request.directory ||
       request.directory.trim() !== request.directory || request.directory === '.' || request.directory.includes('..') ||
       /[/\\\0]/.test(request.directory))) ||
      (request.cursor !== undefined && (typeof request.cursor !== 'string' || request.cursor.length > 256)) ||
      !routes.includes(request.route) ||
      // Each filter entry is checked against the snapshot later, so the reply can name it.
      (request.paths !== undefined && (native || !isStringArray(request.paths))) ||
      (request.publication !== undefined && !isPublication(request.publication)) ||
      (native && (!isStringArray(request.roleMounts) || !request.roleMounts.every(isRetirementRelativePath))) ||
      (request.finalPass !== undefined && (request.finalPass !== true || !native || request.publication === undefined ||
       request.records === undefined || !isCensus(request.census))) ||
      (request.census !== undefined && request.finalPass !== true) ||
      (request.records !== undefined && (request.finalPass !== true || !Array.isArray(request.records) ||
       !request.records.every(isPassRecord)))) {
    throw new Error('Invalid retirement verification request');
  }
  return request as RetirementRequest;
}

function samePublication(a: RetirementPublication, b: RetirementPublication): boolean {
  return a.baseGeneration === b.baseGeneration && a.overlayRevision === b.overlayRevision &&
    a.overlayDigest === b.overlayDigest && a.scopeDigest === b.scopeDigest;
}

/** Bad filter entries: not a strict relative path, repeated, or not a path of the snapshot. */
function invalidFilterPaths(paths: readonly string[], manifest: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const bad = new Set<string>();
  for (const name of paths) {
    if (!isRetirementRelativePath(name) || seen.has(name) || !manifest.has(name)) bad.add(name);
    seen.add(name);
  }
  return [...bad].sort();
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

function readConfig(view: QualifiedRetirementView) {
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
      const observe = () => {
        if (sourceVersion(descriptor)?.key !== pinnedVersion.key) throw new Error('Retirement policy changed before the read');
        const bytes = readPolicyBytes(descriptor, pinnedVersion.size);
        if (sourceVersion(descriptor)?.key !== pinnedVersion.key || policyVersion(view)?.key !== pinnedVersion.key) {
          throw new Error('Retirement policy changed while it was read');
        }
        return { bytes, version: pinnedVersion };
      };
      const observed = view.readMode === 'extents'
        ? readWithSourceWitness(descriptor, observe) : readWithRetirementClock(observe);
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
    let request: RetirementRequest;
    try { request = parseRequest(line); }
    catch (error) {
      // An invalid request still gets an answer, and the owner may send the next one.
      process.stderr.write(`CodeGraph retirement verification: ${String(error)}\n`);
      await report({ mode: 'unknown', state: 'unknown', contentCheck: 'unknown', mismatched: [], unreadable: ['.'] });
      continue;
    }
    const deadline = performance.now() + request.budgetMS;
    const { route } = request;
    const directory = request.directory ?? inheritedDirectory;
    if (directory === undefined) delete process.env.CODEGRAPH_DIR;
    else process.env.CODEGRAPH_DIR = directory;
    let indexPath = path.join(request.checkout, directory || '.codegraph');
    const unavailable = { contentCheck: 'unknown', mismatched: [], unreadable: ['.'], route };
    let result: object = { indexPath, mode: 'unknown', state: 'unknown', ...unavailable };
    let graph: CodeGraph | null = null;
    let reply: RetirementReplyBase | undefined;
    let publication: RetirementPublication | undefined;
    try {
      const view = openQualifiedView(rootFd, request.checkout, route);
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
        if (expected) publication = retirementPublication(status.generation, expected);
        result = { ...result, publication };
        // Every refusal below comes before codegraph.json or any source is opened (ruling 185 item 2).
        const invalid = expected?.records.filter(row => !isRetirementRelativePath(row.path)).map(row => row.path).sort() ?? [];
        const badFilter = expected && request.paths
          ? invalidFilterPaths(request.paths, new Set(expected.records.map(row => row.path))) : [];
        if (invalid.length || badFilter.length) {
          result = { ...result, contentCheck: 'unknown', mismatched: [], unreadable: invalid.length ? invalid : badFilter };
        } else if (publication && request.publication && !samePublication(publication, request.publication)) {
          process.stderr.write(`CodeGraph retirement verification for ${request.checkout}: the publication changed\n`);
        } else if (expected?.gitIgnoreScope === gitIgnoreScopeDigest(gitScope.excludes, gitScope.projectExcludes)) {
          const manifest = readManifest(shared.repoDir, status.generation);
          const witnesses = manifest.resolutionInputs.filter(input =>
            input.op.op === 'readText' && input.op.path === PROJECT_CONFIG_FILENAME &&
            input.op.profile === 'detection' && input.op.maxBytes === undefined);
          const witness = witnesses.length === 1 ? witnesses[0] : undefined;
          let verified: NativeRetirementResult = {
            contentCheck: 'unknown', mismatched: [], unreadable: [PROJECT_CONFIG_FILENAME],
          };
          if (witness !== undefined) {
            const config = readConfig(view);
            if (!matchesTextInput(witness, config.bytes)) {
              verified = { contentCheck: 'mismatch', mismatched: [PROJECT_CONFIG_FILENAME], unreadable: [] };
            } else {
              const configText = config.bytes?.toString('utf8') ?? null;
              const { validate, ...checked } = withObservedProjectConfig(view.root, configText,
                () => verifyNativeRetirementContent(expected, view, gitScope, view.readMode, {
                  route, roleMounts: request.roleMounts ?? [], paths: request.paths, records: request.records,
                  census: request.census, cursor: request.cursor, timeExpired: () => performance.now() >= deadline,
                }));
              verified = checked;
              if (validate) finalValidation = () => {
                const { unreadable, mismatched = [], pathStats, verificationCheckpoint } =
                  withObservedProjectConfig(view.root, configText, validate);
                try {
                  if (policyVersion(view)?.key !== config.version?.key) unreadable.push(PROJECT_CONFIG_FILENAME);
                } catch {
                  unreadable.push(PROJECT_CONFIG_FILENAME);
                }
                if (unreadable.length || mismatched.length) {
                  return new RetirementSourcesChanged(unreadable.sort(), mismatched, pathStats);
                }
                if (verificationCheckpoint) return new RetirementSourcesChanged([], [], pathStats, verificationCheckpoint);
                return undefined;
              };
            }
          }
          result = { indexPath, ...status, ...verified, route, publication };
        }
        reply = { checkout: shared, status, verifyView };
      }
    } catch (error) {
      process.stderr.write(`CodeGraph retirement verification for ${request.checkout}: ${String(error)}\n`);
      result = { indexPath, mode: 'unknown', state: 'unknown', ...unavailable, publication };
    }
    try { await report(result, reply); } finally { graph?.close(); }
  }
}
