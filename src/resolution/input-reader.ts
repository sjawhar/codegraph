import * as fs from 'fs';
import * as path from 'node:path';
import { MAX_SOURCE_FILE_SIZE_BYTES, readBoundedSourceSync, readRegularFileSync } from '../file-limits';
import { isCodeGraphDataDir } from '../directory';
import { lexicalPathWithinRoot, normalizePath, validatePathWithinRoot } from '../utils';
import { readCargoWorkspaceCrateMap } from './frameworks/cargo-workspace';
import { loadCppIncludeDirsFromCompileDB, loadCppIncludeDirsHeuristic } from './import-resolver';
import { csharpProjectSettings } from './name-matcher';
import { vbProjectSettings } from './vbnet-receivers';
import type { ResolutionContext, VbProjectInfo } from './types';
import { loadWorkspacePackagesAndManifests, type ManifestDiscovery, type WorkspacePackages } from './workspace-packages';

export type ReadProfile = 'resolver' | 'detection';
export type InputKind = 'file' | 'directory' | 'absent' | 'other';
type ListOptions = { entries: 'directory' | 'file' | 'any'; skip?: readonly string[]; dot?: boolean; profile?: ReadProfile };
export interface DirectoryEntry { name: string; directory: boolean }
type TextOptions = { profile?: ReadProfile; maxBytes?: number };
type ProjectFiles = Iterable<readonly [name: string, text: string]>;

export interface DerivedAnswer {
  'csharp-project-usings': { project: boolean; staticUsings: string[]; usings: string[]; implicitUsings: boolean };
  'vb-project-info': VbProjectInfo | null;
  'workspace-fingerprint': WorkspacePackages | null;
  'cargo-aliases': Map<string, string>;
  'cpp-include-dirs': string[];
  'package-location': string | null;
}
export type DerivedInput = keyof DerivedAnswer;
type DerivedOptions = { profile?: ReadProfile; packageName?: string };
export type InputOperation =
  | { op: 'readText'; path: string; profile: ReadProfile; maxBytes?: number }
  | { op: 'kind'; path: string; profile: ReadProfile }
  | ({ op: 'list'; path: string; profile: ReadProfile } & Omit<ListOptions, 'profile'>)
  | { op: 'list'; path: string; profile: ReadProfile; entries: 'typed' }
  | { op: 'derived'; name: DerivedInput; path: string; profile: ReadProfile; packageName?: string };

export interface InputReader {
  readText(file: string, options?: TextOptions): string | null;
  kind(file: string, options?: { profile?: ReadProfile }): InputKind;
  exists(file: string): boolean;
  list(directory: string, options: ListOptions): string[];
  listEntries(directory: string, options?: { profile?: ReadProfile }): DirectoryEntry[];
  derived<N extends DerivedInput>(name: N, file: string, options?: DerivedOptions): DerivedAnswer[N];
}

export type InputRecorder = (operation: InputOperation, answer: unknown) => void;
export type VerifyInputText = (file: string, bytes: Buffer | null) => boolean;
interface ReaderOptions {
  profile?: ReadProfile;
  verifyText?: VerifyInputText;
  omitIndexState?: boolean;
  observe?: (operation: InputOperation, answer: unknown) => void;
  detectionPath?: (file: string) => string | null;
  detectionKind?: (file: string) => InputKind;
}

interface ReaderState {
  root: string;
  readBytes: (file: string, options?: TextOptions, onError?: (error: unknown) => void) => Buffer | null;
  discovery: { value?: ManifestDiscovery | null };
}
const readerState = new WeakMap<InputReader, ReaderState>();

export function csharpProjectFileNames(input: InputReader, directory: string): string[] {
  return input.list(directory, { entries: 'any' }).filter(name => /\.(?:csproj|props)$/i.test(name));
}

/** Yield each project file as it is read, so callers can interleave their source reads. */
function* csharpProjectFiles(input: InputReader, directory: string): ProjectFiles {
  for (const name of csharpProjectFileNames(input, directory)) {
    const text = input.readText(path.posix.join(directory, name));
    if (text !== null) yield [name, text];
  }
}

export function firstVbProjectFile(input: InputReader, directory: string): string | null {
  return input.list(directory, { entries: 'any' }).find(name => /\.vbproj$/i.test(name)) ?? null;
}

export function isNpmPackageName(name: string): boolean {
  return /^(?:@[A-Za-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/.test(name);
}

/** Find the closest installed registry copy, unless a linked checkout shadows it. */
function installedPackageName(input: InputReader, fromFile: string, name?: string): string | null {
  if (name === undefined || !isNpmPackageName(name)) throw new Error('Invalid package-location name');
  const { root } = readerState.get(input)!;
  const from = lexicalPathWithinRoot(root, fromFile);
  if (from === null) return null;
  const dir = path.dirname(from);
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : null;
  const basename = scope ? name.slice(scope.length + 1) : name;
  for (let at = inputRealPath(dir) ?? dir; ; at = path.dirname(at)) {
    if (path.basename(at) !== 'node_modules') {
      const modules = path.join(at, 'node_modules');
      const entries = input.list(modules, { entries: 'any' });
      const listed = scope
        ? entries.includes(scope) && input.list(path.join(modules, scope), { entries: 'any' }).includes(basename)
        : entries.includes(basename);
      if (listed) {
        const realModules = inputRealPath(modules);
        const packageDir = path.join(modules, name);
        const packageTarget = inputRealPath(packageDir);
        if (realModules !== null && packageTarget !== null) {
          const lookup = path.relative(path.dirname(realModules), packageTarget);
          if (!lookup.split(path.sep).includes('node_modules')) return null;
          const text = input.readText(path.join(packageDir, 'package.json'), { maxBytes: MAX_SOURCE_FILE_SIZE_BYTES });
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

export const DERIVED_EVALUATORS: { readonly [N in DerivedInput]: (input: InputReader, file: string, packageName?: string) => DerivedAnswer[N] } = Object.freeze({
  'csharp-project-usings': (input, directory) => {
    let project = false;
    let implicitUsings = false;
    const usings = new Set<string>();
    const staticUsings = new Set<string>();
    for (const [name, text] of csharpProjectFiles(input, directory)) {
      const settings = csharpProjectSettings(text);
      project ||= /\.csproj$/i.test(name);
      implicitUsings ||= settings.implicitUsings;
      for (const owner of settings.staticUsings) staticUsings.add(owner);
      for (const namespace of settings.usings) usings.add(namespace);
    }
    return { project, implicitUsings, staticUsings: [...staticUsings].sort(), usings: [...usings].sort() };
  },
  'vb-project-info': (input, directory) => {
    const name = firstVbProjectFile(input, directory);
    if (name === null) return null;
    const text = input.readText(path.posix.join(directory, name));
    return text === null ? { root: [], imports: [] } : vbProjectSettings(text, name);
  },
  'workspace-fingerprint': (input, directory) => {
    const state = readerState.get(input)!;
    const { packages, discovery } = loadWorkspacePackagesAndManifests(path.resolve(state.root, directory), undefined, input);
    state.discovery.value = discovery;
    return packages;
  },
  'cargo-aliases': readCargoWorkspaceCrateMap,
  'cpp-include-dirs': (input, directory) => {
    const root = path.resolve(readerState.get(input)!.root, directory);
    return loadCppIncludeDirsFromCompileDB(root, input) ?? loadCppIncludeDirsHeuristic(root, input);
  },
  'package-location': installedPackageName,
});

export function evaluateDerived<N extends DerivedInput>(input: InputReader, name: N, file: string, packageName?: string): DerivedAnswer[N] {
  if (!Object.hasOwn(DERIVED_EVALUATORS, name)) throw new Error(`Unregistered resolver input: ${name}`);
  return DERIVED_EVALUATORS[name](input, file, packageName);
}

function sourceBytes(file: string, maxBytes: number): Buffer | null {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(fd) : null;
  } finally {
    fs.closeSync(fd);
  }
}

export function createInputReader(root: string, record?: InputRecorder, options: ReaderOptions = {}): InputReader {
  root = path.resolve(root);
  const discovery: ReaderState['discovery'] = {};
  const detectionPath = options.detectionPath ?? ((file: string) => validatePathWithinRoot(root, file, { readOnly: true }));
  const fullPath = (file: string, profile: ReadProfile) =>
    profile === 'detection' ? detectionPath(file) : path.resolve(root, file);
  const describePath = (file: string) => normalizePath(path.relative(root, path.resolve(root, file))) || '.';

  const includeEntry = (name: string) => !options.omitIndexState || (name !== '.git' && !isCodeGraphDataDir(name));

  function makeReader(profile: ReadProfile, record?: InputRecorder): InputReader {
    function report(operation: InputOperation, answer: unknown): void {
      options.observe?.(operation, answer);
      record?.(operation, answer);
    }
    function readBytes(file: string, opts: TextOptions = {}, onError?: (error: unknown) => void): Buffer | null {
      const readProfile = opts.profile ?? profile;
      const full = fullPath(file, readProfile);
      let bytes: Buffer | null = null;
      if (full !== null) {
        try {
          bytes = opts.maxBytes === undefined ? readRegularFileSync(full)
            : readProfile === 'detection' && opts.maxBytes === MAX_SOURCE_FILE_SIZE_BYTES ? readBoundedSourceSync(full).bytes
            : sourceBytes(full, opts.maxBytes);
        } catch (error) {
          onError?.(error);
        }
      }
      if (record || options.observe || options.verifyText) {
        const relative = describePath(file);
        const covered = options.verifyText?.(relative, bytes) ?? false;
        const operation: InputOperation = { op: 'readText', path: relative, profile: readProfile,
          ...(opts.maxBytes === undefined ? {} : { maxBytes: opts.maxBytes }) };
        options.observe?.(operation, bytes);
        if (!covered) record?.(operation, bytes);
      }
      return bytes;
    }
    const input: InputReader = {
      readText: (file, opts) => readBytes(file, opts)?.toString('utf8') ?? null,
      kind(file, opts) {
        const readProfile = opts?.profile ?? profile;
        let answer: InputKind;
        if (readProfile === 'detection' && options.detectionKind) answer = options.detectionKind(file);
        else {
          const full = fullPath(file, readProfile);
          const stat = full === null ? undefined : inputStat(full);
          answer = !stat ? 'absent' : stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
        }
        if (record || options.observe) report({ op: 'kind', path: describePath(file), profile: readProfile }, answer);
        return answer;
      },
      exists(file) {
        if (profile === 'resolver' && !record && !options.observe) return fs.existsSync(path.resolve(root, file));
        return input.kind(file) !== 'absent';
      },
      list(directory, opts) {
        const readProfile = opts.profile ?? profile;
        // Framework listing has always used the path as written, including symlinks.
        const full = path.resolve(root, directory);
        const names = opts.entries === 'any' ? listInputNames(full)
          : listInputEntries(full).filter(entry => opts.entries === 'directory' ? entry.isDirectory() : entry.isFile())
            .map(entry => entry.name);
        const answer = opts.dot === false || opts.skip || options.omitIndexState
          ? names.filter(name => includeEntry(name) && (opts.dot !== false || !name.startsWith('.')) && !opts.skip?.includes(name)) : names;
        if (record || options.observe) report({ ...opts, op: 'list', path: describePath(directory), profile: readProfile }, answer);
        return answer;
      },
      listEntries(directory, opts) {
        const entries = listInputEntries(path.resolve(root, directory));
        const included = options.omitIndexState ? entries.filter(entry => includeEntry(entry.name)) : entries;
        const answer = included.map(entry => ({ name: entry.name, directory: entry.isDirectory() }));
        if (record || options.observe) report({ op: 'list', path: describePath(directory), profile: opts?.profile ?? profile, entries: 'typed' }, answer);
        return answer;
      },
      derived(name, file, opts) {
        const readProfile = opts?.profile ?? profile;
        const child = record || readProfile !== profile ? makeReader(readProfile) : input;
        const answer = evaluateDerived(child, name, file, opts?.packageName);
        if (record || options.observe) report({ op: 'derived', name, path: describePath(file), profile: readProfile,
          ...(opts?.packageName === undefined ? {} : { packageName: opts.packageName }) }, answer);
        return answer;
      },
    };
    readerState.set(input, { root, readBytes, discovery });
    return input;
  }
  return makeReader(options.profile ?? 'resolver', record);
}

/** Preserve the byte-oriented resolver paths without decoding uncached files. */
export function readResolverBytes(input: InputReader, file: string, maxBytes: number, onError?: (error: unknown) => void): Buffer | null {
  return readerState.get(input)!.readBytes(file, { maxBytes }, onError);
}

export function lastWorkspaceDiscovery(input: InputReader): ManifestDiscovery | null {
  return readerState.get(input)?.discovery.value ?? null;
}

export type ContextReads = Pick<ResolutionContext, 'readFile' | 'fileExists' | 'listDirectories' | 'readCSharpProjectFiles' | 'readVbProjectInfo'>;

export function contextReads(input: InputReader): ContextReads {
  return {
    readFile: file => input.readText(file, { maxBytes: MAX_SOURCE_FILE_SIZE_BYTES }),
    fileExists: file => input.exists(file),
    listDirectories: relative => input.list(relative, { entries: 'directory' }),
    readCSharpProjectFiles: relative => csharpProjectFiles(input, relative),
    readVbProjectInfo: relative => input.derived('vb-project-info', relative),
  };
}

export type InputStat = fs.Stats;

export function inputStat(file: string): InputStat | undefined {
  try { return fs.statSync(file, { throwIfNoEntry: false }); }
  catch { return undefined; }
}

/** Read the bytes of a caller that sync already opened. */
export function readInputDescriptor(fd: number, size: number): Buffer | null {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < bytes.length) {
    const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (count === 0) return null;
    offset += count;
  }
  return bytes;
}

export function inputRealPath(file: string): string | null {
  try { return fs.realpathSync(file); }
  catch { return null; }
}

function listInputEntries(directory: string): fs.Dirent[] {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch { return []; }
}

function listInputNames(directory: string): string[] {
  try { return fs.readdirSync(directory); }
  catch { return []; }
}
