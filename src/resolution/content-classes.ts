/**
 * Content classes (ruling 199): named sets of indexed files, each decided by
 * a pure function of one file's path and text. A resolver memo that needs
 * "every file whose text says X" reads the class's members and posts
 * ('content-class', id) instead of reading every file of the language, so an
 * edit to a file outside the class selects none of its readers.
 *
 * A class reads no other file, setting or configuration. The text is what
 * ResolutionContext.readFile returns for the file (UTF-8, long name runs
 * blanked by withoutLongRuns, null over MAX_SOURCE_FILE_SIZE_BYTES), so a
 * memo fill that reads a member sees the text its class was decided from.
 *
 * A shared base stores each class's members (shared_base_content_classes);
 * a keyed sync derives the current members from that row and the files that
 * changed since the base, and selection touches ('content-class', id) when a
 * changed file of the class's extensions now matches.
 */
import { MAX_SOURCE_FILE_SIZE_BYTES, withoutLongRuns } from '../file-limits';
import { isDeclarationFile } from './ambient-modules';
import { isManualMockPath } from './name-matcher';

export interface ContentClass {
  readonly id: string;
  /** The file name endings a member can have: no file without one is read for the class. */
  readonly extensions: readonly string[];
  /** Whether a file with one of the extensions can be a member by its path alone; absent = any such path. */
  readonly named?: (file: string) => boolean;
  /**
   * ASCII needles, one of which every member's raw bytes hold, so a file
   * without one is never decoded; absent with `matches` absent = the path
   * decides alone and no file is read.
   */
  readonly needles?: readonly string[];
  /** Whether the text (readFile's) makes a named file a member; absent = every named file is. */
  readonly matches?: (text: string) => boolean;
}

/** ReferenceResolver.manualMockNames: the project's Jest or Vitest manual mocks. */
export const MANUAL_MOCKS_CLASS = 'manual-mocks';
/** The ambient-module scan (ambient-modules.ts scanDeclarationFiles): the TypeScript declaration files. */
export const DECLARATION_FILES_CLASS = 'declaration-files';

/** Every spelling of each ending in upper and lower case letters, as a case-blind name test matches them. */
function inAnyCase(endings: readonly string[]): string[] {
  const spellings = (text: string): string[] => text === '' ? [''] : spellings(text.slice(1)).flatMap(rest =>
    [...new Set([text[0]!.toLowerCase(), text[0]!.toUpperCase()])].map(first => first + rest));
  return endings.flatMap(spellings);
}

export const CONTENT_CLASSES: readonly ContentClass[] = [
  {
    // Every indexed file under a `__mocks__/` directory, whatever its
    // language, so the empty ending: the path alone decides, and no file is read.
    id: MANUAL_MOCKS_CLASS,
    extensions: [''],
    named: file => isManualMockPath(file),
  },
  {
    // `.d.ts`, `.d.mts` and `.d.cts`, in any letter case as isDeclarationFile
    // reads them; the path alone decides, and no file is read.
    id: DECLARATION_FILES_CLASS,
    extensions: inAnyCase(['.ts', '.mts', '.cts']),
    named: file => isDeclarationFile(file),
  },
  {
    // name-matcher scalaPackageObjects: every `package object X extends Y`, comments included.
    id: 'scala-package-objects',
    extensions: ['.scala'],
    needles: ['package object'],
    matches: text => text.includes('package object') && /\bpackage\s+object\s+([\w$]+)\s+extends\s+([^{\n]+)/.test(text),
  },
  {
    // name-matcher rustPathLoads: the files a `#[path = "…"]` or `#[cfg_attr(…, path = "…")]` mod is
    // written in. A superset of the files rustReadPathDecls yields a declaration for.
    id: 'rust-path-modules',
    extensions: ['.rs'],
    needles: ['path'],
    matches: text => /\bpath\s*=/.test(text) && /#\s*\[\s*(?:path|cfg_attr)\b/.test(text),
  },
  {
    // name-matcher csharpProjectStaticUsings: every `global using static A.B;`, comments included.
    id: 'csharp-global-static-usings',
    extensions: ['.cs'],
    needles: ['global using static'],
    matches: text => text.includes('global using static') && /^\s*global\s+using\s+static\s+([\w.]+)\s*;/m.test(text),
  },
  {
    // name-matcher csharpGlobalUsings: every `global using A.B;` that is not static, comments included.
    id: 'csharp-global-usings',
    extensions: ['.cs'],
    needles: ['global using'],
    matches: text => text.includes('global using') && /^\s*global\s+using\s+(?!static\b)([\w.]+)\s*;/m.test(text),
  },
];

const BY_ID = new Map(CONTENT_CLASSES.map(contentClass => [contentClass.id, contentClass]));

export function contentClass(id: string): ContentClass {
  const found = BY_ID.get(id);
  if (!found) throw new Error(`Unknown content class: ${id}`);
  return found;
}

/** Whether a file can be a member of the class, by its path alone. */
export function hasContentClassExtension(contentClass: ContentClass, file: string): boolean {
  return contentClass.extensions.some(extension => file.endsWith(extension)) && (contentClass.named?.(file) ?? true);
}

/** The classes a file can be a member of, by its path alone. */
export function contentClassesNamed(file: string): ContentClass[] {
  return CONTENT_CLASSES.filter(contentClass => hasContentClassExtension(contentClass, file));
}

/** Whether a named file's text (readFile's: null when absent or over the size limit) makes it a member. */
export function inContentClass(contentClass: ContentClass, text: string | null): boolean {
  if (!contentClass.matches) return true;
  return text !== null && contentClass.matches(text);
}

/**
 * The ids of the classes a file is a member of, given its raw bytes (null:
 * absent or over the size limit, which readFile reads as no text). A class
 * the path decides alone needs no bytes.
 */
export function contentClassesOfBytes(file: string, bytes: Buffer | null): string[] {
  const named = contentClassesNamed(file);
  if (!named.length) return [];
  const raw = bytes !== null && bytes.length <= MAX_SOURCE_FILE_SIZE_BYTES ? bytes : null;
  let text: string | undefined;
  return named.filter(contentClass => {
    if (!contentClass.matches) return true;
    if (raw === null || (contentClass.needles && !contentClass.needles.some(needle => raw.includes(needle)))) return false;
    text ??= withoutLongRuns(raw.toString('utf8'));
    return contentClass.matches(text);
  }).map(contentClass => contentClass.id);
}

/** Whether reading the file can change which classes it is in (a class the path decides alone reads nothing). */
export function contentClassesReadText(file: string): boolean {
  return contentClassesNamed(file).some(contentClass => contentClass.matches !== undefined);
}

/** Path order as SQLite's `ORDER BY path` gives it (byte order of the UTF-8 text). */
export function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
