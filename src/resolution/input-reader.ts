/**
 * The one way framework detection and reference resolution read the project.
 *
 * Each method makes exactly the call it is named after, with the caller's
 * arguments, and returns or throws what that call returns or throws: moving a
 * read here changes nothing about the read. The caller keeps its own error
 * handling, fallback and debug message.
 *
 * A reader can be given a recorder, which is told each call and its outcome.
 * The paths it is told are relative to the reader's root; the root is used for
 * nothing else. Nothing in CodeGraph passes a recorder yet.
 *
 * What resolution or detection answers with is read here. What a standalone
 * sync reads only to notice that something changed (the module-config
 * snapshot, the framework-detection signatures, the PHP web-root snapshot and
 * the workspace manifest stamp) is read directly and never recorded.
 */

import * as fs from 'fs';
import * as path from 'path';
import { logDebug } from '../errors';
import { readBoundedSourceSync, readRegularFileSync, readSourceText, type BoundedSource } from '../file-limits';
import { validatePathWithinRoot } from '../utils';
import { readCargoWorkspaceCrateMap } from './frameworks/cargo-workspace';
import type { ResolutionContext, VbProjectInfo } from './types';
import { readVbProjectInfoAt } from './vbnet-receivers';
import { loadWorkspacePackagesAndManifests, type ManifestDiscovery, type WorkspacePackages } from './workspace-packages';

/** Who reads: reference resolution, or framework detection. */
export type ReadProfile = 'resolver' | 'detection';
type TextEncoding = 'utf8' | 'utf-8';

/** The answers of the reads that are evaluated as one, by name (see `derived`). */
export interface DerivedAnswer {
  /** A folder's first `.vbproj`, as VB.NET resolution reads it. */
  'vb-project-info': VbProjectInfo;
  /** The workspace packages and path dependencies, and the manifest walk that found them. */
  'workspace-fingerprint': { packages: WorkspacePackages | null; discovery: ManifestDiscovery | null };
  /** The Cargo workspace's crate names and the member folder of each. */
  'cargo-aliases': Map<string, string>;
}
export type DerivedInput = keyof DerivedAnswer;

/**
 * One call, as a recorder is told it: the method, the path relative to the
 * reader's root ('.' for the root itself), who read, and the options the
 * caller passed.
 */
export type InputOperation = { path: string; profile: ReadProfile } & (
  | { op: 'readFileSync'; encoding?: TextEncoding }
  | { op: 'readRegularFileSync'; encoding: TextEncoding }
  | { op: 'readSourceText'; encoding?: BufferEncoding }
  | { op: 'readBoundedSourceSync' }
  | { op: 'statSync'; throwIfNoEntry?: false }
  | { op: 'existsSync' }
  | { op: 'readdirSync'; withFileTypes?: true }
  | { op: 'realpathSync' }
  | { op: 'validatePathWithinRoot'; readOnly: true }
  | { op: 'derived'; name: DerivedInput }
);

/** What the call returned, or what it threw. */
export type InputResult = { value: unknown } | { error: unknown };

/** Told each call a reader makes, once it has returned or thrown. */
export type InputRecorder = (operation: InputOperation, result: InputResult) => void;

export interface InputReader {
  readFileSync(file: string): Buffer;
  readFileSync(file: string, encoding: TextEncoding): string;
  readRegularFileSync(file: string, encoding: TextEncoding): string;
  readSourceText(file: string, encoding?: BufferEncoding): string | null;
  readBoundedSourceSync(file: string): BoundedSource;
  statSync(file: string): fs.Stats;
  statSync(file: string, options: { throwIfNoEntry: false }): fs.Stats | undefined;
  existsSync(file: string): boolean;
  readdirSync(directory: string): string[];
  readdirSync(directory: string, options: { withFileTypes: true }): fs.Dirent[];
  realpathSync(file: string): string;
  validatePathWithinRoot(projectRoot: string, file: string, options: { readOnly: true }): string | null;
  /**
   * The answer of the evaluator registered as `name`, over `file`. Its own
   * reads go through a reader of the same root that records nothing, and the
   * recorder is told this call and its answer.
   */
  derived<N extends DerivedInput>(name: N, file: string): DerivedAnswer[N];
}

type OperationArgs = InputOperation extends infer O ? O extends InputOperation ? Omit<O, 'path' | 'profile'> : never : never;

class Reader implements InputReader {
  private unrecorded?: InputReader;

  constructor(
    private readonly root: string,
    private readonly record: InputRecorder | undefined,
    private readonly profile: ReadProfile,
  ) {}

  private observed<T>(file: string, args: OperationArgs, read: () => T): T {
    if (!this.record) return read();
    const operation = (): InputOperation => ({
      ...args,
      path: path.relative(path.resolve(this.root), path.resolve(file)).split(path.sep).join('/') || '.',
      profile: this.profile,
    } as InputOperation);
    let value: T;
    try {
      value = read();
    } catch (error) {
      this.record(operation(), { error });
      throw error;
    }
    this.record(operation(), { value });
    return value;
  }

  readFileSync(file: string): Buffer;
  readFileSync(file: string, encoding: TextEncoding): string;
  readFileSync(file: string, encoding?: TextEncoding): string | Buffer {
    return encoding === undefined
      ? this.observed(file, { op: 'readFileSync' }, () => fs.readFileSync(file))
      : this.observed(file, { op: 'readFileSync', encoding }, () => fs.readFileSync(file, encoding));
  }

  readRegularFileSync(file: string, encoding: TextEncoding): string {
    return this.observed(file, { op: 'readRegularFileSync', encoding }, () => readRegularFileSync(file, encoding));
  }

  readSourceText(file: string, encoding?: BufferEncoding): string | null {
    return encoding === undefined
      ? this.observed(file, { op: 'readSourceText' }, () => readSourceText(file))
      : this.observed(file, { op: 'readSourceText', encoding }, () => readSourceText(file, encoding));
  }

  readBoundedSourceSync(file: string): BoundedSource {
    return this.observed(file, { op: 'readBoundedSourceSync' }, () => readBoundedSourceSync(file));
  }

  statSync(file: string): fs.Stats;
  statSync(file: string, options: { throwIfNoEntry: false }): fs.Stats | undefined;
  statSync(file: string, options?: { throwIfNoEntry: false }): fs.Stats | undefined {
    return options === undefined
      ? this.observed(file, { op: 'statSync' }, () => fs.statSync(file))
      : this.observed(file, { op: 'statSync', throwIfNoEntry: false }, () => fs.statSync(file, options));
  }

  existsSync(file: string): boolean {
    return this.observed(file, { op: 'existsSync' }, () => fs.existsSync(file));
  }

  readdirSync(directory: string): string[];
  readdirSync(directory: string, options: { withFileTypes: true }): fs.Dirent[];
  readdirSync(directory: string, options?: { withFileTypes: true }): string[] | fs.Dirent[] {
    return options === undefined
      ? this.observed(directory, { op: 'readdirSync' }, () => fs.readdirSync(directory))
      : this.observed(directory, { op: 'readdirSync', withFileTypes: true }, () => fs.readdirSync(directory, options));
  }

  realpathSync(file: string): string {
    return this.observed(file, { op: 'realpathSync' }, () => fs.realpathSync(file));
  }

  validatePathWithinRoot(projectRoot: string, file: string, options: { readOnly: true }): string | null {
    return this.observed(path.resolve(projectRoot, file), { op: 'validatePathWithinRoot', readOnly: true },
      () => validatePathWithinRoot(projectRoot, file, options));
  }

  derived<N extends DerivedInput>(name: N, file: string): DerivedAnswer[N] {
    if (!this.record) return evaluateDerived(this, name, file);
    const unrecorded = this.unrecorded ??= new Reader(this.root, undefined, this.profile);
    return this.observed(file, { op: 'derived', name } as OperationArgs, () => evaluateDerived(unrecorded, name, file));
  }
}

/**
 * A reader for the project at `root`. With `record`, each call is told to it;
 * `profile` says who reads (resolution by default).
 */
export function createInputReader(root: string, record?: InputRecorder, options: { profile?: ReadProfile } = {}): InputReader {
  return new Reader(root, record, options.profile ?? 'resolver');
}

/**
 * The evaluators `derived` runs, by name. Each takes the reader and the path
 * it was asked about, and reads nothing but through that reader, so the same
 * name and path give the same answer from the same files.
 */
const DERIVED_EVALUATORS: { readonly [N in DerivedInput]: (input: InputReader, file: string) => DerivedAnswer[N] } = Object.freeze({
  'vb-project-info': (input: InputReader, directory: string) => readVbProjectInfoAt(input, directory),
  'workspace-fingerprint': (input: InputReader, projectRoot: string) => loadWorkspacePackagesAndManifests(projectRoot, input),
  'cargo-aliases': (input: InputReader, projectRoot: string) => readCargoWorkspaceCrateMap({
    readFile: (filePath) => readConfigFile(input, projectRoot, filePath),
    listDirectories: (relativePath) => listSubdirectories(input, projectRoot, relativePath),
  }),
});

/** Run the evaluator registered as `name`; throws for a name with none. */
export function evaluateDerived<N extends DerivedInput>(input: InputReader, name: N, file: string): DerivedAnswer[N] {
  if (!Object.hasOwn(DERIVED_EVALUATORS, name)) throw new Error(`Unregistered resolver input: ${name}`);
  return DERIVED_EVALUATORS[name](input, file);
}

/**
 * A build config's text read from the file on disk, not from a cache, so a
 * sync sees an edit; null for anything but a file that can be read.
 */
export function readConfigFile(input: InputReader, projectRoot: string, filePath: string): string | null {
  try {
    const abs = path.join(projectRoot, filePath);
    return input.statSync(abs).isFile() ? input.readFileSync(abs, 'utf-8') : null;
  } catch {
    return null;
  }
}

/** The folders directly in `relativePath`, in listing order; none when it can't be listed. */
export function listSubdirectories(input: InputReader, projectRoot: string, relativePath: string): string[] {
  const target = relativePath === '.' || relativePath === ''
    ? projectRoot
    : path.join(projectRoot, relativePath);
  try {
    return input
      .readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    logDebug('Failed to list directory for resolution', {
      relativePath,
      error: String(error),
    });
    return [];
  }
}

/**
 * The `.csproj` and `.props` files directly in `directory`, as `[name, text]`
 * in listing order, each read only when the caller asks for the next one; a
 * file that can't be read is skipped, and a folder that can't be listed has none.
 */
function* csharpProjectFiles(input: InputReader, directory: string): Generator<readonly [name: string, text: string]> {
  let entries: string[] = [];
  try {
    entries = input.readdirSync(directory);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!/\.(?:csproj|props)$/i.test(entry)) continue;
    let text = '';
    try {
      text = input.readRegularFileSync(path.join(directory, entry), 'utf8');
    } catch {
      continue;
    }
    yield [entry, text];
  }
}

export type ContextReads = Pick<ResolutionContext, 'readCSharpProjectFiles' | 'readVbProjectInfo'>;

/** The context's project-file reads, through `input`, for folders relative to `projectRoot`. */
export function contextReads(input: InputReader, projectRoot: string): ContextReads {
  return {
    readCSharpProjectFiles: (relativePath) => csharpProjectFiles(input, path.join(projectRoot, relativePath)),
    readVbProjectInfo: (relativePath) => input.derived('vb-project-info', path.join(projectRoot, relativePath)),
  };
}
