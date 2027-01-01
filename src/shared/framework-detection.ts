/**
 * What framework detection read and concluded, kept with a shared base or
 * overlay so a keyed sync can reuse it (INFRA-6812 R9 c2, rulings 200 and 214).
 *
 * Detection runs twice per index: extraction's, over the scanned file list,
 * and the resolver's, over the indexed one. Each reads the whole file list,
 * so on a keyed sync it cost work that grew with the project however small
 * the edit. The record lists every read, by the key a later sync can test
 * against what it changed: the paths whose content or existence detection
 * checked (absent ones too), the directories it listed, the test of each
 * file-list read that stated one (a path suffix or pattern) and whether it read
 * the whole list, the node kinds it read, the content classes it asked the members
 * of, and whether it made a read none of these can key. Only shared builds
 * write it: the base build and each replay stage.
 *
 * This module imports no engine code, so `src/index.ts` can name the key.
 */
import { posix } from 'node:path';
import type { InputReader } from '../resolution/input-reader';
import type { ResolutionContext } from '../resolution/types';

/** project_metadata key of the {@link SharedDetectionRecord}. */
export const SHARED_FRAMEWORK_DETECTION_KEY = 'shared_framework_detection';

/**
 * The test a detector applies to the file list (ruling 214): a path suffix, or
 * a path pattern (a RegExp source, no flags). The detector passes it with the
 * read ({@link filesPassing}), the detection context applies it and keeps the
 * same value in the record, so the test that chose the files and the test a
 * keyed sync matches entered or left paths against are one value.
 */
export type FileTest = { readonly suffix: string } | { readonly pattern: string };

const compiledPatterns = new Map<string, RegExp>();

/** Whether `file` passes `test`. */
export function passesFileTest(test: FileTest, file: string): boolean {
  if ('suffix' in test) return file.endsWith(test.suffix);
  let pattern = compiledPatterns.get(test.pattern);
  if (!pattern) compiledPatterns.set(test.pattern, (pattern = new RegExp(test.pattern)));
  return pattern.test(file);
}

/** Whether `value` is a {@link FileTest}: one nonempty suffix, or one pattern that compiles. */
function isFileTest(value: unknown): value is FileTest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length !== 1) return false;
  const [key, text] = entries[0]!;
  if (typeof text !== 'string' || text === '') return false;
  if (key === 'suffix') return true;
  if (key !== 'pattern') return false;
  try { new RegExp(text); return true; } catch { return false; }
}

/**
 * The member a detection context ({@link recordDetection}) adds to the
 * resolution context: the files of getAllFiles that pass `test`, in the same
 * order, with the test recorded. No other context has it.
 */
const FILES_PASSING = 'getFilesPassing';
type FileTestingContext = { [FILES_PASSING]?: (test: FileTest) => string[] };

/**
 * The files of `context`'s list that pass `test`, in list order. A detection
 * context applies the test itself and records it; another context filters its
 * whole list with the same test.
 */
export function filesPassing(context: ResolutionContext, test: FileTest): string[] {
  const own = (context as ResolutionContext & FileTestingContext)[FILES_PASSING];
  return own ? own(test) : context.getAllFiles().filter(file => passesFileTest(test, file));
}

/** One detection's conclusion and reads. */
export interface DetectionPart {
  /** The detected framework names, in registry order. */
  frameworks: string[];
  /** Extraction only: each gated framework and the packages that mark one of its apps. */
  gated?: Record<string, string[]>;
  /** Detection read the whole file list: a path added, removed or moved detects again. */
  files: boolean;
  /**
   * The tests of the file-list reads that stated one ({@link filesPassing}):
   * a path added, removed or moved detects again only when it passes one.
   */
  fileTests: FileTest[];
  /** Project-relative paths whose content or existence detection checked, absent ones included. */
  sources: string[];
  /** Directories detection listed (`.` is the root): a path added or removed under one detects again. */
  dirs: string[];
  /**
   * Node kinds detection read from the graph: a changed row of one detects again.
   * An entry `<language>:<kind>` (from getNodeNamesOfKinds) is a read of that
   * language's rows of the kind only, and only such a row detects again.
   */
  kinds: string[];
  /**
   * Content classes (resolution/content-classes.ts) whose members detection
   * asked for: a source indexed now that is in one detects again. A member
   * that leaves is either a source detection read or one its answer did not use.
   */
  classes: string[];
  /** Detection made a read the record cannot key: the next keyed sync detects again. */
  opaque: boolean;
}

export interface SharedDetectionRecord {
  version: 1;
  extraction: DetectionPart | null;
  resolver: DetectionPart | null;
}

/** The project-relative key of `file`, or null for a path outside the project. */
function projectKey(file: string): string | null {
  const normalized = posix.normalize(file.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (posix.isAbsolute(normalized) || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized === '' ? '.' : normalized;
}

/** The reads of one detection, collected through {@link recordDetection}. */
export class DetectionReads {
  files = false;
  opaque = false;
  private readonly sources = new Set<string>();
  private readonly dirs = new Set<string>();
  private readonly kinds = new Set<string>();
  private readonly classes = new Set<string>();
  /** Each stated file test, by its JSON text: the first object stated, kept as the record's value. */
  private readonly fileTests = new Map<string, FileTest>();

  path(file: unknown): void {
    const key = typeof file === 'string' ? projectKey(file) : null;
    if (key === null) this.opaque = true;
    else this.sources.add(key);
  }

  directory(dir: unknown): void {
    const key = typeof dir === 'string' ? projectKey(dir) : null;
    if (key === null) this.opaque = true;
    else this.dirs.add(key);
  }

  kind(kind: unknown): void {
    if (typeof kind === 'string') this.kinds.add(kind);
    else this.opaque = true;
  }

  /** A read of one language's nodes of each of `kinds`. */
  languageKinds(language: unknown, kinds: unknown): void {
    if (typeof language !== 'string' || !Array.isArray(kinds)) {
      this.opaque = true;
      return;
    }
    for (const kind of kinds) {
      if (typeof kind === 'string') this.kinds.add(`${language}:${kind}`);
      else this.opaque = true;
    }
  }

  contentClass(id: unknown): void {
    if (typeof id === 'string') this.classes.add(id);
    else this.opaque = true;
  }

  /** A file-list read that stated `test`: the record keeps that same value. */
  fileTest(test: unknown): test is FileTest {
    if (!isFileTest(test)) {
      this.opaque = true;
      return false;
    }
    const key = JSON.stringify(test);
    if (!this.fileTests.has(key)) this.fileTests.set(key, test);
    return true;
  }

  part(frameworks: readonly string[], gated?: ReadonlyMap<string, readonly string[]>): DetectionPart {
    return {
      frameworks: [...frameworks],
      ...(gated ? { gated: Object.fromEntries([...gated].map(([name, deps]) => [name, [...deps]])) } : {}),
      files: this.files,
      fileTests: [...this.fileTests].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, test]) => test),
      sources: [...this.sources].sort(),
      dirs: [...this.dirs].sort(),
      kinds: [...this.kinds].sort(),
      classes: [...this.classes].sort(),
      opaque: this.opaque,
    };
  }
}

/** Methods whose first argument is the project path they read. */
const PATH_READS: Partial<Record<keyof ResolutionContext, true>> = {
  readFile: true, fileExists: true, getFileLines: true, fileContains: true, scanFile: true,
  getNodesInFile: true, fileHasExportedNode: true, getExportedNodesInFile: true, getNodesInFileNamed: true,
  isIndexedFile: true, getImportMappings: true, getReExports: true, noteModuleConfigFile: true,
};
/** Graph reads that a detection context without a graph answers with nothing, whatever the project holds. */
const CONSTANT_GRAPH_READS: Partial<Record<keyof ResolutionContext, true>> = {
  getNodesInFile: true, getNodesByName: true, getNodesByQualifiedName: true, getNodesByKind: true,
  getNodesByLowerName: true, getImportMappings: true, getNodeNamesOfKinds: true,
};

function recordInput(input: InputReader, reads: DetectionReads): InputReader {
  return {
    readText: (file, options) => { reads.path(file); return input.readText(file, options); },
    kind: (file, options) => { reads.path(file); return input.kind(file, options); },
    list: (dir, options) => { reads.directory(dir); return input.list(dir, options); },
    // A derived answer (project settings, a package's location) reads paths the record cannot name.
    derived: ((...args: unknown[]) => {
      reads.opaque = true;
      return Reflect.apply(input.derived, input, args);
    }) as unknown as InputReader['derived'],
  };
}

/**
 * `context`, recording each read into `reads`. Every read answers as the
 * context does. `constantGraph` marks a context whose graph reads always
 * answer empty (extraction's, before any file is stored): they read nothing.
 */
export function recordDetection(context: ResolutionContext, reads: DetectionReads,
  options: { constantGraph?: boolean } = {}): ResolutionContext {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(context, {
    get(target, property, receiver) {
      if (wrapped.has(property)) return wrapped.get(property);
      const value: unknown = Reflect.get(target, property, receiver);
      let answer: unknown = value;
      if (property === 'input') {
        answer = recordInput(value as InputReader, reads);
      } else if (property === FILES_PASSING) {
        // The context applies the stated test itself, over its whole list, and records the same value.
        answer = (test: unknown) => {
          // A value that is no test leaves the record unable to key the read: the next sync detects again.
          if (!reads.fileTest(test)) throw new TypeError(`Not a file test: ${JSON.stringify(test)}`);
          const files = Reflect.apply(target.getAllFiles, target, []) as string[];
          return files.filter(file => passesFileTest(test, file));
        };
      } else if (typeof value === 'function') {
        const method = property as keyof ResolutionContext;
        answer = (...args: unknown[]) => {
          if (method === 'getProjectRoot' || (options.constantGraph && CONSTANT_GRAPH_READS[method])) {
            // Free: the root, or a graph that answers nothing.
          } else if (PATH_READS[method]) reads.path(args[0]);
          else if (method === 'getAllFiles') reads.files = true;
          else if (method === 'listDirectories') reads.directory(args[0]);
          else if (method === 'getNodesByKind' || method === 'iterateNodesByKind') reads.kind(args[0]);
          else if (method === 'getNodeNamesOfKinds') reads.languageKinds(args[0], args[1]);
          // The candidates of filesInContentClassAmong come from the detector's own recorded reads
          // (the file list): the class key covers a file that joins, its source a member that leaves.
          else if (method === 'filesInContentClass' || method === 'filesInContentClassAmong') reads.contentClass(args[0]);
          else reads.opaque = true;
          return Reflect.apply(value, target, args);
        };
      }
      wrapped.set(property, answer);
      return answer;
    },
  });
}

/** The record, or null when `value` is absent or not one this engine wrote. */
export function parseDetectionRecord(value: unknown): SharedDetectionRecord | null {
  if (typeof value !== 'string') return null;
  let record: unknown;
  try { record = JSON.parse(value); } catch { return null; }
  if (!record || typeof record !== 'object') return null;
  const { version, extraction, resolver } = record as Record<string, unknown>;
  if (version !== 1) return null;
  return { version, extraction: detectionPart(extraction), resolver: detectionPart(resolver) };
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** A list sorted as {@link sortedHas} searches it. */
function sortedList(value: unknown): value is string[] {
  return stringList(value) && value.every((item, index) => index === 0 || value[index - 1]! < item);
}

function detectionPart(value: unknown): DetectionPart | null {
  if (!value || typeof value !== 'object') return null;
  const part = value as Record<string, unknown>;
  if (!stringList(part.frameworks) || typeof part.files !== 'boolean' ||
      !Array.isArray(part.fileTests) || !part.fileTests.every(isFileTest) || !sortedList(part.sources) ||
      !stringList(part.dirs) || !stringList(part.kinds) || !sortedList(part.classes) ||
      typeof part.opaque !== 'boolean') return null;
  const gated = part.gated;
  if (gated !== undefined && (!gated || typeof gated !== 'object' ||
      !Object.values(gated).every(stringList))) return null;
  return value as DetectionPart;
}

/** What a keyed sync changed against its predecessor. */
export interface DetectionChanges {
  /** Paths whose content or presence changed: changed inputs, re-extracted sources, sources added or removed. */
  touched: readonly string[];
  /**
   * Paths that can change a directory listing: sources that entered or left the
   * indexed list (by an edit, an ignore rule or a config change) and changed
   * inputs outside it.
   */
  listed: readonly string[];
  /** Sources that entered, left or moved in the indexed list: each one changes the list a read returns. */
  fileList: readonly string[];
  /** The content classes a touched path is in now: none for a path that is not indexed now. */
  classesOf(file: string): readonly string[];
}

/** Whether the sorted list `sorted` holds `value`. */
function sortedHas(sorted: readonly string[], value: string): boolean {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return sorted[low] === value;
}

/**
 * Why `part` cannot be reused after `changes`, or undefined when it can. The
 * kinds trigger needs the graph rows, so the caller tests it. Each test costs
 * a lookup per changed path, never a pass over the project.
 */
export function detectionStale(part: DetectionPart | null, changes: DetectionChanges,
  registered: ReadonlySet<string>): string | undefined {
  if (!part) return 'missing';
  if (part.opaque) return 'opaque';
  if (part.frameworks.some(name => !registered.has(name))) return 'unregistered';
  if (part.files && changes.fileList.length) return 'files';
  if (part.fileTests.length && changes.fileList.some(file =>
    part.fileTests.some(test => passesFileTest(test, file)))) return 'fileTests';
  if (part.dirs.length && changes.listed.some(file => part.dirs.some(dir =>
    dir === '.' || file.startsWith(`${dir}/`)))) return 'dirs';
  if (changes.touched.some(file => sortedHas(part.sources, file))) return 'sources';
  if (part.classes.length && changes.touched.some(file =>
    changes.classesOf(file).some(id => sortedHas(part.classes, id)))) return 'classes';
  return undefined;
}

/** The node kind a `kinds` entry reads: `<language>:<kind>` or a plain `<kind>`. */
export function detectionEntryKind(entry: string): string {
  return entry.slice(entry.indexOf(':') + 1);
}

/**
 * A condition on a `nodes` row (unqualified `kind` and `language`), with its
 * arguments in order, that a row of one of the `kinds` entries meets: a plain
 * entry is every row of the kind, a `<language>:<kind>` entry only that
 * language's rows of it. The kinds trigger tests it on the touched rows.
 */
export function detectionKindsCondition(kinds: readonly string[]): { sql: string; args: string[] } {
  const plain = kinds.filter(entry => !entry.includes(':'));
  const scoped = kinds.filter(entry => entry.includes(':'));
  const terms = plain.length ? [`kind IN (${plain.map(() => '?').join(', ')})`] : [];
  const args = [...plain];
  for (const entry of scoped) {
    terms.push('(kind = ? AND language = ?)');
    args.push(detectionEntryKind(entry), entry.slice(0, entry.indexOf(':')));
  }
  return { sql: terms.length ? `(${terms.join(' OR ')})` : '0', args };
}
