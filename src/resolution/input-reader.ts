import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'node:path';
import { threadId } from 'node:worker_threads';
import { logDebug } from '../errors';
import { MAX_SOURCE_FILE_SIZE_BYTES, withoutLongRuns } from '../file-limits';
import type { ResolutionDependencyCapture } from '../shared/resolution-dependencies';
import { escapesRoot, lexicalPathWithinRoot, normalizePath, validatePathWithinRoot } from '../utils';
import { readCargoWorkspaceCrateMap } from './frameworks/cargo-workspace';
import { loadCppIncludeDirsFromCompileDB, loadCppIncludeDirsHeuristic } from './import-resolver';
import { csharpProjectSettings } from './name-matcher';
import type { ResolutionContext, VbProjectInfo } from './types';
import { vbProjectSettings } from './vbnet-receivers';
import { loadWorkspacePackagesAndManifests, workspaceEncoding, type ManifestDiscovery, type WorkspacePackages } from './workspace-packages';

export type ReadProfile = 'resolver' | 'detection';
export interface CSharpProjectUsings {
  project: boolean;
  staticUsings: string[];
  usings: string[];
  implicitUsings: boolean;
}
export interface DerivedAnswer {
  'csharp-project-usings': CSharpProjectUsings;
  'vb-project-info': VbProjectInfo | null;
  'workspace-fingerprint': WorkspacePackages | null;
  'cargo-aliases': Map<string, string>;
  'cpp-include-dirs': string[];
  'package-location': string | null;
}
export type DerivedInput = keyof DerivedAnswer;
type ProjectDerivedInput = Exclude<DerivedInput, 'package-location'>;
export type InputOperation =
  | { op: 'readText'; path: string; profile: ReadProfile; maxBytes?: number }
  | { op: 'kind'; path: string; profile: ReadProfile }
  | { op: 'list'; path: string; profile: ReadProfile; entries: 'directory' | 'file' | 'any'; skip?: readonly string[]; dot?: boolean; nullOnError?: true }
  | { op: 'derived'; name: ProjectDerivedInput; path: string; profile: ReadProfile }
  | { op: 'derived'; name: 'package-location'; path: string; profile: ReadProfile; packageName: string };

interface ReadOptions {
  profile?: ReadProfile;
  onError?: (error: unknown) => void;
}
type TextOptions = ReadOptions & { maxBytes?: number; fromCwd?: true; statBeforeRead?: true };
type ListOptions = ReadOptions & Pick<Extract<InputOperation, { op: 'list' }>, 'entries' | 'skip' | 'dot'>;

export interface InputReader {
  readText(path: string, options?: TextOptions): string | null;
  kind(path: string, options?: ReadOptions): InputKind;
  stat(path: string, options?: ReadOptions): fs.Stats | undefined;
  list(path: string, options: ListOptions): string[];
  listOrNull(path: string, options: ListOptions): string[] | null;
  derived<N extends ProjectDerivedInput>(name: N, path: string, options?: { profile?: ReadProfile }): DerivedAnswer[N];
  derived(name: 'package-location', path: string, options: { profile?: ReadProfile; packageName: string }): DerivedAnswer['package-location'];
}

export interface InputWitness { op: InputOperation; digest: string }
export type InputRecorder = (witness: InputWitness) => void;

export type InputKind = 'file' | 'directory' | 'absent' | 'other';
interface TextRead { bytes: Buffer | null; size?: number }
interface ReaderOptions {
  profile?: ReadProfile;
  probe?: <T>(operation: InputOperation, read: () => T) => T;
  verifyText?: (file: string, bytes: Buffer | null, size?: number) => boolean;
  observe?: (operation: InputOperation, answer: unknown) => void;
  dependencies?: () => ResolutionDependencyCapture | undefined;
  trace?: boolean;
  replayed?: true;
}

interface ReaderState {
  root: string;
  suppliedRoot: string;
  discovery?: ManifestDiscovery | null;
  dependencies?: ReaderOptions['dependencies'];
  read: (file: string, options?: Parameters<InputReader['readText']>[1]) => TextRead;
  kind: (file: string, options?: Parameters<InputReader['kind']>[1], checkoutAbsolute?: boolean) => InputKind;
  realPath: (file: string) => string | null;
}
const readerState = new WeakMap<InputReader, ReaderState>();
let sequence = 0;

const HARNESS_INPUT_OPERATION = Symbol.for('codegraph.harness.input-operation');
type HarnessInputOperation = <T>(scope: number | string, run: () => T) => T;

function withInputOperation<T>(scope: number | string, run: () => T): T {
  const hook = (globalThis as Record<symbol, unknown>)[HARNESS_INPUT_OPERATION];
  if (typeof hook !== 'function') return run();
  // The read-audit preload installs a synchronous wrapper at this symbol.
  const runScoped = hook as HarnessInputOperation;
  return runScoped(scope, run);
}

export function csharpProjectFileNames(reader: InputReader, directory: string): string[] {
  return reader.list(directory, { entries: 'any' }).filter(name => /\.(?:csproj|props)$/i.test(name));
}

export function firstVbProjectFile(reader: InputReader, directory: string): string | null {
  return reader.list(directory, { entries: 'any' }).find(name => /\.vbproj$/i.test(name)) ?? null;
}

function csharpProjectUsings(reader: InputReader, directory: string): CSharpProjectUsings {
  const usings = new Set<string>();
  const staticUsings = new Set<string>();
  let project = false;
  let implicitUsings = false;
  for (const name of csharpProjectFileNames(reader, directory)) {
    const text = reader.readText(path.posix.join(directory, name));
    if (text === null) continue;
    const settings = csharpProjectSettings(text);
    project ||= /\.csproj$/i.test(name);
    implicitUsings ||= settings.implicitUsings;
    for (const using of settings.usings) usings.add(using);
    for (const using of settings.staticUsings) staticUsings.add(using);
  }
  return { project, staticUsings: [...staticUsings].sort(), usings: [...usings].sort(), implicitUsings };
}

/** Exact package spelling, including older registered names with capitals. */
export function isNpmPackageName(name: string): boolean {
  return /^(?:@[A-Za-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/.test(name);
}

/** A linked checkout shadows more distant registry installs. */
function installedPackageName(reader: InputReader, fromFile: string, name?: string): string | null {
  if (name === undefined || !isNpmPackageName(name)) throw new Error('Invalid package-location name');
  const { root, realPath } = readerState.get(reader)!;
  const from = lexicalPathWithinRoot(root, fromFile);
  if (from === null) return null;
  const dir = path.dirname(from);
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : null;
  const basename = scope ? name.slice(scope.length + 1) : name;
  for (let at = realPath(dir) ?? dir; ; at = path.dirname(at)) {
    if (path.basename(at) !== 'node_modules') {
      const modules = path.join(at, 'node_modules');
      const entries = reader.list(modules, { entries: 'any' });
      const listed = scope
        ? entries.includes(scope) && reader.list(path.join(modules, scope), { entries: 'any' }).includes(basename)
        : entries.includes(basename);
      if (listed) {
        const realModules = realPath(modules);
        const packageDir = path.join(modules, name);
        const packageTarget = realModules === null ? null : realPath(packageDir);
        if (realModules !== null && packageTarget !== null) {
          const lookup = path.relative(path.dirname(realModules), packageTarget);
          if (!lookup.split(path.sep).includes('node_modules')) return null;
          const text = reader.readText(path.join(packageDir, 'package.json'), { maxBytes: MAX_SOURCE_FILE_SIZE_BYTES });
          try {
            const installed = JSON.parse(text?.replace(/^\uFEFF/, '') ?? 'null');
            return typeof installed?.name === 'string' ? installed.name : '';
          } catch { return ''; }
        }
      }
    }
    if (path.dirname(at) === at) return null;
  }
}

// Only package-location has an additional operand.
export const DERIVED_EVALUATORS: { readonly [N in DerivedInput]: (reader: InputReader, relative: string, packageName?: string) => DerivedAnswer[N] } = Object.freeze({
  'csharp-project-usings': csharpProjectUsings,
  'vb-project-info': (reader, directory) => {
    const project = firstVbProjectFile(reader, directory);
    if (project === null) return null;
    const text = reader.readText(path.posix.join(directory, project));
    return text === null ? { root: [], imports: [] } : vbProjectSettings(text, project);
  },
  'workspace-fingerprint': (reader, directory) => {
    const state = readerState.get(reader)!;
    const { packages, discovery } = loadWorkspacePackagesAndManifests(path.resolve(state.root, directory), undefined, reader);
    state.discovery = discovery;
    return packages;
  },
  'cargo-aliases': (reader, directory) => readCargoWorkspaceCrateMap(reader, directory),
  'cpp-include-dirs': (reader, directory) => {
    const root = path.join(readerState.get(reader)!.suppliedRoot, directory);
    return loadCppIncludeDirsFromCompileDB(root, reader) ?? loadCppIncludeDirsHeuristic(root, reader);
  },
  'package-location': installedPackageName,
});

export function evaluateDerived<N extends DerivedInput>(reader: InputReader, name: N, relative: string, packageName?: string): DerivedAnswer[N] {
  if (!Object.hasOwn(DERIVED_EVALUATORS, name)) throw new Error(`Unregistered resolver input: ${name}`);
  return DERIVED_EVALUATORS[name](reader, relative, packageName);
}

function answerDigest(operation: InputOperation, answer: unknown): string {
  if (operation.op === 'readText') {
    // The UTF-8 and Latin-1 consumers share the same captured bytes.
    const bytes = answer as Buffer | null;
    const hash = createHash('sha256');
    return (bytes === null ? hash.update('absent') : hash.update('text\0').update(bytes)).digest('hex');
  }
  const encoded = operation.op === 'derived' && operation.name === 'workspace-fingerprint'
    ? workspaceEncoding(answer as DerivedAnswer['workspace-fingerprint'])
    : answer instanceof Map ? JSON.stringify([...answer])
    : answer === null ? 'absent' : JSON.stringify(answer);
  return createHash('sha256').update(encoded).digest('hex');
}

/** A single open provides the bytes delivered to both the consumer and the snapshot verifier. */
function readTextBytes(file: string, { maxBytes: limit, onError, statBeforeRead }: TextOptions): TextRead {
  try {
    if (statBeforeRead) {
      const info = fs.statSync(file);
      if (!info.isFile()) return { bytes: null };
      if (limit !== undefined && info.size > limit) return { bytes: null, size: info.size };
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile()) {
        if (onError) throw new Error(`ENOTSUP: not a regular file, open '${file}'`);
        return { bytes: null };
      }
      const size = info.size;
      if (limit !== undefined && size > limit) return { bytes: null, size };
      if (limit === undefined) return { bytes: fs.readFileSync(fd), size };
      // A file can grow after fstat. Stop after the first byte beyond the limit.
      const chunks: Buffer[] = [];
      let offset = 0;
      while (offset <= limit) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - offset, offset === 0 ? size + 1 : Infinity));
        const count = fs.readSync(fd, chunk, 0, chunk.length, offset);
        if (count === 0) {
          const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, offset);
          return { bytes, size: offset };
        }
        chunks.push(chunk.subarray(0, count));
        offset += count;
      }
      return { bytes: null, size: fs.fstatSync(fd).size };
    } finally { fs.closeSync(fd); }
  } catch (error) {
    onError?.(error);
    return { bytes: null };
  }
}

function kindOf(info: fs.Stats | undefined): InputKind {
  if (!info) return 'absent';
  if (info.isFile()) return 'file';
  if (info.isDirectory()) return 'directory';
  return 'other';
}

export function createInputReader(suppliedRoot: string, record?: InputRecorder, options: ReaderOptions = {}): InputReader {
  const root = path.resolve(suppliedRoot);
  const trace = options.trace === false ? undefined : process.env.CODEGRAPH_INPUT_TRACE;
  const state: { discovery?: ManifestDiscovery | null } = {};
  const probe = options.probe ?? (<T>(_op: InputOperation, read: () => T) => read());
  // The replay barrier and trace writes stay outside the filesystem scope.
  const probeRead = <T>(operation: InputOperation, seq: number, read: () => T): T =>
    probe(operation, seq === 0 ? read : () => withInputOperation(seq, read));
  const filename = (relative: string, profile: ReadProfile) => profile === 'detection'
    ? validatePathWithinRoot(root, relative, { readOnly: true })
    : path.resolve(root, relative);
  const relativePath = (file: string) =>
    path.posix.normalize(normalizePath(path.isAbsolute(file) ? path.relative(root, file) : file)).replace(/\/$/, '') || '.';
  function makeReader(profile: ReadProfile, parent: number | null): InputReader {
    function report(operation: InputOperation, answer: unknown, seq: number, covered = false): void {
      const external = parent === null && !covered;
      const recorded = external && record !== undefined;
      if (external) options.dependencies?.()?.readInputOperation(operation);
      if (recorded || trace) {
        const digest = answerDigest(operation, answer);
        if (recorded) record({ op: operation, digest });
        if (trace) {
          const bytesDigest = Buffer.isBuffer(answer) ? createHash('sha256').update(answer).digest('hex') : undefined;
          fs.appendFileSync(trace, JSON.stringify({
            pid: process.pid, thread: threadId, threadId, seq, ...operation, digest, parent, recorded,
            replayed: options.replayed, bytesDigest,
          }) + '\n');
        }
      }
      options.observe?.(operation, answer);
    }

    function text(relative: string, opts: Parameters<InputReader['readText']>[1] = {}): TextRead {
      const operation: InputOperation = {
        op: 'readText', path: relativePath(opts.fromCwd ? path.relative(root, relative) : relative),
        profile: opts.profile ?? profile,
      };
      if (opts.maxBytes !== undefined) operation.maxBytes = opts.maxBytes;
      const seq = trace ? ++sequence : 0;
      const read = probeRead(operation, seq, () => {
        // A resolver's supplied compile database path uses cwd semantics.
        const full = opts.fromCwd && operation.profile === 'resolver' ? relative : filename(operation.path, operation.profile);
        return full === null ? { bytes: null } : readTextBytes(full, opts);
      });
      const covered = options.verifyText?.(operation.path, read.bytes, read.size) ?? false;
      report(operation, read.bytes, seq, covered);
      return read;
    }
    function stat(file: string, opts?: ReadOptions, checkoutAbsolute = false): fs.Stats | undefined {
      const operation: InputOperation = {
        op: 'kind',
        path: checkoutAbsolute ? normalizePath(path.normalize(file)) : relativePath(file),
        profile: opts?.profile ?? profile,
      };
      const seq = trace ? ++sequence : 0;
      const answer = probeRead(operation, seq, () => {
        const relative = checkoutAbsolute ? lexicalPathWithinRoot(root, operation.path) : operation.path;
        if (relative === null) return undefined;
        const full = filename(relative, operation.profile);
        if (!full) return undefined;
        try {
          return fs.statSync(full, { throwIfNoEntry: false });
        } catch (error) {
          opts?.onError?.(error);
          return undefined;
        }
      });
      report(operation, kindOf(answer), seq);
      return answer;
    }
    function kind(file: string, opts?: ReadOptions, checkoutAbsolute = false): InputKind {
      return kindOf(stat(file, opts, checkoutAbsolute));
    }
    function list(relative: string, opts: ListOptions, nullOnError: boolean): string[] | null {
      const operation: InputOperation = {
        op: 'list', path: relativePath(relative), profile: opts.profile ?? profile, entries: opts.entries,
        ...(opts.skip === undefined ? {} : { skip: [...opts.skip] }),
        ...(opts.dot === undefined ? {} : { dot: opts.dot }),
        ...(nullOnError ? { nullOnError: true } : {}),
      };
      const seq = trace ? ++sequence : 0;
      const answer = probeRead(operation, seq, () => {
        const full = filename(operation.path, operation.profile);
        if (!full) return nullOnError ? null : [];
        try {
          const names = operation.entries === 'any' ? fs.readdirSync(full) : fs.readdirSync(full, { withFileTypes: true })
            .filter(entry => operation.entries === 'directory' ? entry.isDirectory() : entry.isFile())
            .map(entry => entry.name);
          return names.filter(name => (operation.dot !== false || !name.startsWith('.')) && !operation.skip?.includes(name));
        } catch (error) {
          opts.onError?.(error);
          return nullOnError ? null : [];
        }
      });
      report(operation, answer, seq);
      return answer;
    }
    const reader: InputReader = {
      readText: (relative, opts) => text(relative, opts).bytes?.toString('utf8') ?? null,
      kind: (relative, opts) => kind(relative, opts),
      stat: (relative, opts) => stat(relative, opts),
      list: (relative, opts) => list(relative, opts, false) ?? [],
      listOrNull: (relative, opts) => list(relative, opts, true),
      derived<N extends DerivedInput>(name: N, relative: string, opts?: { profile?: ReadProfile; packageName?: string }): DerivedAnswer[N] {
        const profileOfRead = opts?.profile ?? profile;
        const relativeFile = relativePath(relative);
        let operation: InputOperation;
        if (name === 'package-location') {
          if (opts?.packageName === undefined) throw new Error('Missing package-location name');
          operation = { op: 'derived', name, path: relativeFile, profile: profileOfRead, packageName: opts.packageName };
        } else {
          operation = { op: 'derived', name, path: relativeFile, profile: profileOfRead };
        }
        const seq = trace ? ++sequence : 0;
        const answer = evaluateDerived(makeReader(operation.profile, seq), name, operation.path, opts?.packageName);
        report(operation, answer, seq);
        return answer;
      },
    };
    readerState.set(reader, {
      root,
      suppliedRoot,
      dependencies: options.dependencies,
      get discovery() { return state.discovery; },
      set discovery(value) { state.discovery = value; },
      read: text,
      kind,
      realPath(file) {
        const seq = trace ? ++sequence : 0;
        let resolved: string | null = null;
        try {
          resolved = seq === 0 ? fs.realpathSync(file) : withInputOperation(seq, () => fs.realpathSync(file));
        } catch { /* A missing or broken link has no target. */ }
        if (trace) {
          const digest = createHash('sha256').update(resolved === null ? 'absent' : JSON.stringify(relativePath(resolved))).digest('hex');
          fs.appendFileSync(trace, JSON.stringify({
            pid: process.pid, thread: threadId, threadId, seq,
            op: 'realpath', path: relativePath(file), profile, digest, parent, recorded: false, replayed: options.replayed,
          }) + '\n');
        }
        return resolved;
      },
    });
    return reader;
  }
  return makeReader(options.profile ?? 'resolver', null);
}

/**
 * A reader for standalone sync stamps: the module-config snapshot and the PHP
 * configuration stamp, which only notice that a file changed. Stamp reads are
 * not resolver answers, so nothing here is recorded, traced or posted as a
 * dependency read; each stat carries the stamp scope the read audit allows.
 */
export function createStampReader(root: string): InputReader {
  return createInputReader(root, undefined, {
    trace: false,
    probe: (operation, read) => operation.op === 'kind' ? withInputOperation('standalone-config-stamp', read) : read(),
  });
}

/** Standalone sync uses the walk for its discovery cache, outside the sealed answer. */
export function lastWorkspaceDiscovery(input: InputReader): ManifestDiscovery | null {
  return readerState.get(input)?.discovery ?? null;
}

/** The resolver's older reference receipts also need the original byte digest. */
export function readResolverSource(input: InputReader, file: string, maxBytes: number, options?: { statBeforeRead: true }): TextRead {
  return readerState.get(input)!.read(file, { maxBytes, ...options });
}

/** Keep a literal PHP path anchored to its original checkout when replaying it. */
export function readAbsoluteInputKind(input: InputReader, file: string): InputKind {
  return readerState.get(input)?.kind(file, undefined, true) ?? input.kind(file);
}

export function captureInputMemo<T>(input: InputReader, memo: object | undefined, key: string, read: () => T): T {
  const capture = readerState.get(input)?.dependencies?.();
  return capture && memo ? capture.captureInputMemo(memo, key, read) : read();
}

export function replayInputMemo(input: InputReader, memo: object | undefined, key: string): void {
  if (memo) readerState.get(input)?.dependencies?.()?.replayInputMemo(memo, key);
}

export function readInputMemo<T>(input: InputReader, memo: Map<string, T>, key: string, read: () => T): T {
  const cached = memo.get(key);
  if (cached !== undefined || memo.has(key)) {
    replayInputMemo(input, memo, key);
    return cached as T;
  }
  return captureInputMemo(input, memo, key, () => {
    const value = read();
    memo.set(key, value);
    return value;
  });
}

export function unownedInputReads<T>(input: InputReader, read: () => T): T {
  const capture = readerState.get(input)?.dependencies?.();
  return capture ? capture.unownedInputReads(read) : read();
}

export function observeInputText(input: InputReader, observe: (file: string, answer: string | null) => void): InputReader {
  const reader: InputReader = {
    ...input,
    readText(file, options) {
      const answer = input.readText(file, options);
      observe(file, answer);
      return answer;
    },
  };
  const state = readerState.get(input);
  if (state) readerState.set(reader, state);
  return reader;
}

export function replayInput(root: string, witness: InputWitness): boolean {
  const reader = createInputReader(root, undefined, { replayed: true });
  const operation = witness.op;
  let answer: unknown;
  switch (operation.op) {
    case 'readText': answer = readerState.get(reader)!.read(operation.path, operation).bytes; break;
    case 'kind':
      answer = path.isAbsolute(operation.path)
        ? readerState.get(reader)!.kind(operation.path, operation, true)
        : reader.kind(operation.path, operation);
      break;
    case 'list':
      answer = operation.nullOnError ? reader.listOrNull(operation.path, operation) : reader.list(operation.path, operation);
      break;
    case 'derived':
      answer = operation.name === 'package-location'
        ? reader.derived(operation.name, operation.path, operation)
        : reader.derived(operation.name, operation.path, operation);
      break;
  }
  return answerDigest(operation, answer) === witness.digest;
}

export type ContextReads = Pick<ResolutionContext, 'readFile' | 'fileExists' | 'listDirectories' | 'readCSharpProjectFiles' | 'readVbProjectInfo'>;
interface ContextReadOptions {
  profile?: ReadProfile;
  content?: { has(file: string): boolean; get(file: string): string | null | undefined; set(file: string, answer: string | null): unknown };
  existence?: Map<string, boolean>;
  indexed?: (file: string) => boolean;
}

export function contextReads(input: InputReader, options: ContextReadOptions = {}): ContextReads {
  const profile = options.profile ?? 'resolver';
  return {
    readFile(file) {
      if (options.content?.has(file)) {
        replayInputMemo(input, options.content, file);
        return options.content.get(file) ?? null;
      }
      return captureInputMemo(input, options.content, file, () => {
        let text = input.readText(file, { profile, maxBytes: MAX_SOURCE_FILE_SIZE_BYTES });
        if (profile === 'resolver' && text !== null) text = withoutLongRuns(text);
        options.content?.set(file, text);
        return text;
      });
    },
    fileExists(file) {
      if (options.indexed?.(file)) return true;
      const root = readerState.get(input)?.root;
      if (root === undefined ? escapesRoot(path.posix.normalize(normalizePath(file))) : lexicalPathWithinRoot(root, file) === null) return false;
      const cached = options.existence?.get(file);
      if (cached !== undefined) {
        replayInputMemo(input, options.existence, file);
        return cached;
      }
      return captureInputMemo(input, options.existence, file, () => {
        const exists = input.kind(file, { profile }) !== 'absent';
        if (options.existence && options.existence.size >= 200_000) options.existence.clear();
        options.existence?.set(file, exists);
        return exists;
      });
    },
    listDirectories: relativePath => input.list(relativePath, {
      entries: 'directory', profile,
      onError(error) {
        if (profile === 'resolver') logDebug('Failed to list directory for resolution', { relativePath, error: String(error) });
      },
    }),
    readCSharpProjectFiles: relative => input.derived('csharp-project-usings', relative, { profile }),
    readVbProjectInfo: relative => input.derived('vb-project-info', relative, { profile }),
  };
}
