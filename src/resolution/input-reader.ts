import * as fs from 'fs';
import * as path from 'node:path';
import { MAX_SOURCE_FILE_SIZE_BYTES, readBoundedSourceSync, readRegularFileSync } from '../file-limits';
import { normalizePath, validatePathWithinRoot } from '../utils';
import { readCargoWorkspaceCrateMap } from './frameworks/cargo-workspace';
import { vbProjectSettings } from './vbnet-receivers';
import type { ResolutionContext, VbProjectInfo } from './types';
import { loadWorkspacePackagesAndManifests, type ManifestDiscovery, type WorkspacePackages } from './workspace-packages';

export type ReadProfile = 'resolver' | 'detection';
export type InputKind = 'file' | 'directory' | 'absent' | 'other';
type ReadOptions = {
  profile?: ReadProfile;
  onError?: (error: unknown) => void;
  /** Pass a cwd-relative or absolute path to the filesystem as written. */
  fromCwd?: true;
};
type ListFilter = { entries: 'directory' | 'file' | 'any'; skip?: readonly string[]; dot?: boolean };
type ListOptions = ReadOptions & ListFilter;
export interface DirectoryEntry { name: string; directory: boolean }
type TextOptions = ReadOptions & { maxBytes?: number; allowSpecialFile?: boolean; statBeforeRead?: true };
type ProjectFiles = Iterable<readonly [name: string, text: string]>;

export interface DerivedAnswer {
  'vb-project-info': VbProjectInfo | null;
  'workspace-fingerprint': WorkspacePackages | null;
  'cargo-aliases': Map<string, string>;
}
export type DerivedInput = keyof DerivedAnswer;
type DerivedOptions = { profile?: ReadProfile };
export type InputOperation =
  | { op: 'readText'; path: string; profile: ReadProfile; maxBytes?: number; allowSpecialFile?: true; statBeforeRead?: true }
  | { op: 'kind'; path: string; profile: ReadProfile }
  | ({ op: 'list'; path: string; profile: ReadProfile; nullOnError?: true } & ListFilter)
  | { op: 'list'; path: string; profile: ReadProfile; entries: 'typed' }
  | { op: 'derived'; name: DerivedInput; path: string; profile: ReadProfile };

export interface InputReader {
  /** Disk config queries can reuse the parse for this root and mtime. */
  readonly usesProjectConfigCache?: true;
  readText(file: string, options?: TextOptions): string | null;
  kind(file: string, options?: ReadOptions): InputKind;
  stat(file: string, options?: ReadOptions): InputStat | undefined;
  exists(file: string): boolean;
  list(directory: string, options: ListOptions): string[];
  listOrNull(directory: string, options: ListOptions): string[] | null;
  listEntries(directory: string): DirectoryEntry[];
  derived<N extends DerivedInput>(name: N, file: string, options?: DerivedOptions): DerivedAnswer[N];
}

export type InputRecorder = (operation: InputOperation, answer: unknown) => void;
interface ReaderOptions {
  profile?: ReadProfile;
  observe?: (operation: InputOperation, answer: unknown) => void;
  detectionPath?: (file: string) => string | null;
  detectionKind?: (file: string) => InputKind;
}

interface ReaderState {
  root: string;
  readBytes: (file: string, options?: TextOptions) => Buffer | null;
  discovery: { value?: ManifestDiscovery | null };
}
const readerState = new WeakMap<InputReader, ReaderState>();

/** Yield each project file as it is read, so callers can interleave their source reads. */
function* csharpProjectFiles(input: InputReader, directory: string): ProjectFiles {
  for (const name of input.list(directory, { entries: 'any' })) {
    if (!/\.(?:csproj|props)$/i.test(name)) continue;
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

const DERIVED_EVALUATORS: { readonly [N in DerivedInput]: (input: InputReader, file: string) => DerivedAnswer[N] } = Object.freeze({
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
});

export function evaluateDerived<N extends DerivedInput>(input: InputReader, name: N, file: string): DerivedAnswer[N] {
  if (!Object.hasOwn(DERIVED_EVALUATORS, name)) throw new Error(`Unregistered resolver input: ${name}`);
  return DERIVED_EVALUATORS[name](input, file);
}

function sourceBytes(file: string, maxBytes: number, statBeforeRead?: true): Buffer | null {
  if (statBeforeRead) {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(file) : null;
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(fd) : null;
  } finally {
    fs.closeSync(fd);
  }
}

function kindOf(stat: InputStat | undefined): InputKind {
  return !stat ? 'absent' : stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
}

// These callers used fs.readFileSync directly before the reader was introduced.
function readSpecialFile(file: string, maxBytes?: number): Buffer | null {
  if (maxBytes !== undefined && fs.statSync(file).size > maxBytes) return null;
  return fs.readFileSync(file);
}

export function createInputReader(root: string, record?: InputRecorder, options: ReaderOptions = {}): InputReader {
  root = path.resolve(root);
  const discovery: ReaderState['discovery'] = {};
  const detectionPath = options.detectionPath ?? ((file: string) => validatePathWithinRoot(root, file, { readOnly: true }));
  const fullPath = (file: string, profile: ReadProfile, fromCwd?: true) =>
    profile === 'detection' ? detectionPath(file) : fromCwd ? file : path.resolve(root, file);
  const describePath = (file: string, fromCwd?: true) =>
    normalizePath(path.relative(root, fromCwd ? file : path.resolve(root, file))) || '.';

  function makeReader(profile: ReadProfile, record?: InputRecorder): InputReader {
    function report(operation: InputOperation, answer: unknown): void {
      options.observe?.(operation, answer);
      record?.(operation, answer);
    }
    function readBytes(file: string, opts: TextOptions = {}): Buffer | null {
      const readProfile = opts.profile ?? profile;
      const full = fullPath(file, readProfile, opts.fromCwd);
      let bytes: Buffer | null = null;
      if (full !== null) {
        try {
          bytes = opts.allowSpecialFile ? readSpecialFile(full, opts.maxBytes)
            : opts.maxBytes === undefined ? readRegularFileSync(full)
            : readProfile === 'detection' && opts.maxBytes === MAX_SOURCE_FILE_SIZE_BYTES ? readBoundedSourceSync(full).bytes
            : sourceBytes(full, opts.maxBytes, opts.statBeforeRead);
        } catch (error) {
          opts.onError?.(error);
        }
      }
      if (record || options.observe) {
        report({ op: 'readText', path: describePath(file, opts.fromCwd), profile: readProfile,
          ...(opts.maxBytes === undefined ? {} : { maxBytes: opts.maxBytes }),
          ...(opts.allowSpecialFile ? { allowSpecialFile: true } : {}),
          ...(opts.statBeforeRead ? { statBeforeRead: true } : {}) }, bytes);
      }
      return bytes;
    }

    function probe(file: string, opts: ReadOptions, readProfile: ReadProfile): InputStat | undefined {
      const full = fullPath(file, readProfile, opts.fromCwd);
      return full === null ? undefined : inputStat(full, opts.onError);
    }

    function list(directory: string, opts: ListOptions, nullOnError: boolean): string[] | null {
      const readProfile = opts.profile ?? profile;
      // Framework listing has always used the path as written, including symlinks.
      const full = path.resolve(root, directory);
      const { entries, skip, dot } = opts;
      const names = entries === 'any' ? listInputNames(full, opts.onError)
        : listInputEntries(full, opts.onError)?.filter(entry => entries === 'directory' ? entry.isDirectory() : entry.isFile())
          .map(entry => entry.name) ?? null;
      const answer = names === null ? (nullOnError ? null : [])
        : (dot === false || skip ? names.filter(name => (dot !== false || !name.startsWith('.')) && !skip?.includes(name)) : names);
      if (record || options.observe) report({
        op: 'list', path: describePath(directory), profile: readProfile, entries,
        ...(dot === undefined ? {} : { dot }), ...(skip === undefined ? {} : { skip }),
        ...(nullOnError ? { nullOnError: true } : {}),
      }, answer);
      return answer;
    }
    const input: InputReader = {
      ...(profile === 'resolver' ? { usesProjectConfigCache: true } : {}),
      readText: (file, opts) => readBytes(file, opts)?.toString('utf8') ?? null,
      kind(file, opts = {}) {
        const readProfile = opts.profile ?? profile;
        const answer = readProfile === 'detection' && options.detectionKind
          ? options.detectionKind(file) : kindOf(probe(file, opts, readProfile));
        if (record || options.observe) report({ op: 'kind', path: describePath(file, opts.fromCwd), profile: readProfile }, answer);
        return answer;
      },
      stat(file, opts = {}) {
        const readProfile = opts.profile ?? profile;
        const stat = probe(file, opts, readProfile);
        // The type of the entry is portable. Modification times are local cache stamps.
        if (record || options.observe) report({ op: 'kind', path: describePath(file, opts.fromCwd), profile: readProfile }, kindOf(stat));
        return stat;
      },
      exists(file) {
        if (profile === 'resolver' && !record && !options.observe) return fs.existsSync(path.resolve(root, file));
        return input.kind(file) !== 'absent';
      },
      list: (directory, opts) => list(directory, opts, false) ?? [],
      listOrNull: (directory, opts) => list(directory, opts, true),
      listEntries(directory) {
        const answer = (listInputEntries(path.resolve(root, directory)) ?? [])
          .map(entry => ({ name: entry.name, directory: entry.isDirectory() }));
        if (record || options.observe) report({ op: 'list', path: describePath(directory), profile, entries: 'typed' }, answer);
        return answer;
      },
      derived(name, file, opts) {
        const readProfile = opts?.profile ?? profile;
        const child = record || readProfile !== profile ? makeReader(readProfile) : input;
        const answer = evaluateDerived(child, name, file);
        if (record || options.observe) report({ op: 'derived', name, path: describePath(file), profile: readProfile }, answer);
        return answer;
      },
    };
    readerState.set(input, { root, readBytes, discovery });
    return input;
  }
  return makeReader(options.profile ?? 'resolver', record);
}

/** Preserve the byte-oriented resolver paths without decoding uncached files. */
export function readResolverBytes(
  input: InputReader, file: string, options: { maxBytes: number; onError: (error: unknown) => void; statBeforeRead?: true },
): Buffer | null {
  return readerState.get(input)!.readBytes(file, options);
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

export function inputStat(file: string, onError?: (error: unknown) => void): InputStat | undefined {
  try { return fs.statSync(file, { throwIfNoEntry: false }); }
  catch (error) {
    onError?.(error);
    return undefined;
  }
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

function listInputEntries(directory: string, onError?: (error: unknown) => void): fs.Dirent[] | null {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    onError?.(error);
    return null;
  }
}

function listInputNames(directory: string, onError?: (error: unknown) => void): string[] | null {
  try { return fs.readdirSync(directory); }
  catch (error) {
    onError?.(error);
    return null;
  }
}
