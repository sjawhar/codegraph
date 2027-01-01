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
 * A family (ruling 203) is a class per key its files' text names, with the
 * id `${family}:${key}`: `c-define:USE_X` holds the files that `#define`
 * USE_X. A reader asks one key's class; none asks for a whole family.
 *
 * A shared base stores each class's members, one row per member keyed by
 * the class (shared/content-class-stage.ts), so one class is read with one
 * range probe; a keyed sync derives the current members from those rows and
 * the files changed since the base, and selection touches
 * ('content-class', id) for each class a changed file is in now.
 *
 * The registry imports no module that imports it, directly or not: on such a
 * cycle, a module that calls contentClass() as it loads (cpp-namespaces.ts)
 * runs before this file's body whenever this file loads first
 * (content-class-registry-cycle.test.ts).
 */
import { MAX_SOURCE_FILE_SIZE_BYTES, withoutLongRuns } from '../file-limits';
import { isDeclarationFile } from './ambient-modules';
import { cppNamespaceAliasesIn, cppNamespaceMacroDefines } from './cpp-namespace-text';
import { blankStringContents, stripCommentsForRegex } from './strip-comments';
import { angularElementSelectors } from './frameworks/angular-component-text';
import type { ResolutionContext } from './types';

export interface ContentClass {
  readonly id: string;
  /** The file name endings a member can have: no file without one is read for the class. */
  readonly extensions: readonly string[];
  /** Whether the extensions match without regard to case. */
  readonly ignoreCase?: boolean;
  /** Whether a file with one of the extensions can be a member by its path alone; absent = any such path. */
  readonly named?: (file: string) => boolean;
  /**
   * ASCII needles, one of which every member's raw bytes hold, so a file
   * without one is never decoded.
   */
  readonly needles?: readonly string[];
  /** Whether the text (readFile's) makes a named file a member; absent = every named file is (no file is read). */
  readonly matches?: (text: string) => boolean;
}

/** A class per key: `${id}:${key}` holds the named files whose text gives the key. */
export interface ContentFamily {
  readonly id: string;
  readonly extensions: readonly string[];
  readonly ignoreCase?: boolean;
  /** ASCII needles, one of which the raw bytes of a file with any key hold. */
  readonly needles?: readonly string[];
  /** The keys a file's text (readFile's) gives. */
  keysOf(text: string): ReadonlySet<string>;
}

const C_DEFINE = /^[ \t]*#[ \t]*define[ \t]+(\w+)/gm;

/**
 * The names a C or C++ file `#define`s, any line, any branch, function-like
 * or not, `#undef` aside: the one test of "the file defines NAME" that both
 * the c-define family and c-feature-variants' isDefinedIn make (ruling 203).
 */
export function cDefinedNames(text: string): Set<string> {
  const names = new Set<string>();
  if (!text.includes('define')) return names;
  for (const m of text.matchAll(C_DEFINE)) names.add(m[1]!);
  return names;
}

/** The markers Spring's detector looks for in a `.java` file (frameworks/java.ts). */
const SPRING_MARKERS = ['@SpringBootApplication', '@RestController', '@Service', '@Repository'];

/**
 * Whether a Java file's text carries one of Spring's stereotype markers, any
 * line, comments included: the one test that Spring's detector and the
 * spring-marked-java class make.
 */
export function hasSpringMarker(text: string): boolean {
  return SPRING_MARKERS.some(marker => text.includes(marker));
}

/** The class of `.java` files whose text {@link hasSpringMarker} accepts. */
export const SPRING_MARKED_JAVA = 'spring-marked-java';

/**
 * A Jest or Vitest manual mock: a file under a `__mocks__/` directory. The one
 * test of the manual-mocks class and of the resolver's mock-free view
 * (name-matcher.ts exports it too).
 */
export function isManualMockPath(filePath: string): boolean {
  return /(?:^|\/)__mocks__\//.test(filePath.replace(/\\/g, '/').toLowerCase());
}

/** The markers Express's detector looks for in each express-marked file (frameworks/express.ts), and the class's needles. */
export const EXPRESS_MARKERS = ['express', 'app.get', 'router.get'];

/** Whether Express's detector looks in a file, by its path alone: a path that holds `routes`, `controllers` or `middleware`. */
export function isExpressMarkerPath(file: string): boolean {
  return file.includes('routes') || file.includes('controllers') || file.includes('middleware');
}

/** Whether a file's text carries one of {@link EXPRESS_MARKERS}: the express-marked class's test, which Express's detector makes marker by marker. */
export function hasExpressMarker(text: string): boolean {
  return EXPRESS_MARKERS.some(marker => text.includes(marker));
}

/** The class of files, of any extension, whose path {@link isExpressMarkerPath} and text {@link hasExpressMarker} accept. */
export const EXPRESS_MARKED = 'express-marked';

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

export const TAURI_OPEN_LISTS = 'tauri-open-lists';

/** A Rust handler macro's own list contains an unexpanded metavariable. */
function hasTauriOpenList(text: string): boolean {
  if (!text.includes('$') || !(text.includes('generate_handler') || text.includes('collect_commands'))) return false;
  const code = blankStringContents(stripCommentsForRegex(text, 'rust'));
  const closer: Readonly<Record<string, string>> = { '[': ']', '(': ')', '{': '}' };
  for (const match of code.matchAll(/\b(?:generate_handler|collect_commands)\s*!\s*([[({])/g)) {
    const ends = [closer[match[1]!]!];
    const start = match.index! + match[0].length;
    for (let i = start; i < code.length; i++) {
      const char = code[i]!;
      if (closer[char]) ends.push(closer[char]!);
      else if (char === ends[ends.length - 1]) {
        ends.pop();
        if (ends.length === 0) {
          if (code.slice(start, i).replace(/#\s*\[[^\]]*\]/g, ' ').includes('$')) return true;
          break;
        }
      }
    }
  }
  return false;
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
    id: TAURI_OPEN_LISTS,
    extensions: ['.rs'],
    needles: ['generate_handler', 'collect_commands'],
    matches: hasTauriOpenList,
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
  {
    // springResolver.detect: the `.java` files whose text carries a Spring marker.
    id: SPRING_MARKED_JAVA,
    extensions: ['.java'],
    needles: SPRING_MARKERS,
    matches: hasSpringMarker,
  },
  {
    // expressResolver.detect: the files its path test names whose text carries an Express marker.
    // Any extension (every path ends with ''), as the detector reads any file its path test names.
    id: EXPRESS_MARKED,
    extensions: [''],
    named: isExpressMarkerPath,
    needles: EXPRESS_MARKERS,
    matches: hasExpressMarker,
  },
  {
    // cpp-namespaces cppNamespaceAliases: the C and C++ files that declare a namespace alias.
    id: 'cpp-namespace-aliases',
    extensions: ['.h', '.hh', '.hpp', '.hxx', '.inl', '.c', '.cc', '.cpp', '.cxx'],
    ignoreCase: true,
    needles: ['namespace'],
    matches: text => cppNamespaceAliasesIn(text).length > 0,
  },
  {
    // cpp-namespaces cppNamespaceMacros: the headers whose `#define`s name, open or close a namespace.
    id: 'cpp-namespace-macros',
    extensions: ['.h', '.hh', '.hpp', '.hxx', '.h++', '.inl', '.ipp', '.tcc'],
    ignoreCase: true,
    needles: ['define'],
    matches: text => cppNamespaceMacroDefines(text).length > 0,
  },
  {
    // react-native buildRNMaps: the files that write a bridge marker, raw text with comments, as the maps read
    // them: ObjC exports and externs, Java/Kotlin @ReactMethod, JS NativeModules aliases, TurboModule specs.
    id: 'react-native-bridge',
    extensions: ['.m', '.mm', '.java', '.kt', '.js', '.jsx', '.ts', '.tsx', '.cjs', '.cjsx', '.cts', '.ctsx',
      '.mjs', '.mjsx', '.mts', '.mtsx'],
    needles: ['RCT_', '@ReactMethod', 'NativeModules', 'TurboModuleRegistry'],
    matches: text => /RCT_(?:EXPORT|REMAP|EXTERN)_|@ReactMethod|NativeModules|TurboModuleRegistry/.test(text),
  },
  {
    // angular-router angularMounts: the TypeScript files that lazy-load routes (`loadChildren`).
    id: 'angular-route-mounts',
    extensions: ['.ts', '.cts', '.mts'],
    needles: ['loadChildren'],
    matches: text => text.includes('loadChildren'),
  },
  {
    // angular-router angularRouteTable: the TypeScript files that can redirect (`redirectTo`).
    id: 'angular-route-redirects',
    extensions: ['.ts', '.cts', '.mts'],
    needles: ['redirectTo'],
    matches: text => text.includes('redirectTo'),
  },
];

/** The family of the TypeScript files whose Angular components declare an element selector, one class per selector. */
export const ANGULAR_SELECTOR_FAMILY = 'angular-selector';

export const CONTENT_FAMILIES: readonly ContentFamily[] = [
  {
    // c-feature-variants isDefinedIn: the C and C++ files (its C_FAMILY_FILE) that `#define` a flag.
    id: 'c-define',
    extensions: ['.c', '.h', '.cc', '.cpp', '.cxx', '.c++', '.hpp', '.hh', '.hxx', '.h++', '.inl', '.ipp', '.tcc', '.inc', '.m', '.mm'],
    ignoreCase: true,
    needles: ['define'],
    keysOf: cDefinedNames,
  },
  {
    // angular-template-synthesizer componentsWithSelector: the files that declare a component's element
    // selector, by the parser the pass reads the selectors with (angularElementSelectors).
    id: ANGULAR_SELECTOR_FAMILY,
    extensions: ['.ts', '.cts', '.mts'],
    needles: ['@Component'],
    keysOf: angularElementSelectors,
  },
];

const BY_ID = new Map(CONTENT_CLASSES.map(contentClass => [contentClass.id, contentClass]));
const FAMILIES = new Map(CONTENT_FAMILIES.map(family => [family.id, family]));

/** The family a class id belongs to (`c-define` for `c-define:USE_X`), if any. */
export function contentFamilyOf(id: string): ContentFamily | undefined {
  const colon = id.indexOf(':');
  return colon > 0 ? FAMILIES.get(id.slice(0, colon)) : undefined;
}

/** A class by its id: a registry class, or one key's class of a family. */
export function contentClass(id: string): ContentClass {
  const found = BY_ID.get(id);
  if (found) return found;
  const family = contentFamilyOf(id);
  if (!family) throw new Error(`Unknown content class: ${id}`);
  const key = id.slice(family.id.length + 1);
  return {
    id, extensions: family.extensions, ignoreCase: family.ignoreCase,
    // The key itself is in the bytes of a file that gives it, unless the text blanked it as a long run.
    needles: /^[\x20-\x7e]+$/.test(key) ? [key] : family.needles,
    matches: text => family.keysOf(text).has(key),
  };
}

function endsWithOne(file: string, extensions: readonly string[], ignoreCase?: boolean): boolean {
  const name = ignoreCase ? file.toLowerCase() : file;
  return extensions.some(extension => name.endsWith(extension));
}

/** Whether a file can be a member of the class, by its path alone. */
export function hasContentClassExtension(contentClass: ContentClass, file: string): boolean {
  return endsWithOne(file, contentClass.extensions, contentClass.ignoreCase) && (contentClass.named?.(file) ?? true);
}

/** The registry classes a file can be a member of, by its path alone. */
export function contentClassesNamed(file: string): ContentClass[] {
  return CONTENT_CLASSES.filter(contentClass => hasContentClassExtension(contentClass, file));
}

/** The families a file can give keys of, by its path alone. */
export function contentFamiliesNamed(file: string): ContentFamily[] {
  return CONTENT_FAMILIES.filter(family => endsWithOne(file, family.extensions, family.ignoreCase));
}

/** Whether a file can be in any class, by its path alone. */
export function mayBeInContentClass(file: string): boolean {
  return contentClassesNamed(file).length > 0 || contentFamiliesNamed(file).length > 0;
}

/**
 * A class's members among `files`, in path order, each decided from the text
 * `readFile` gives, blanked as the resolver's readFile blanks it: for a
 * context that keeps no index of the members (extraction's detection).
 */
export function contentClassMembersAmong(contentClass: ContentClass, files: readonly string[],
  readFile: (file: string) => string | null): string[] {
  return files.filter(file => {
    if (!hasContentClassExtension(contentClass, file)) return false;
    if (!contentClass.matches) return true;
    const text = readFile(file);
    return text !== null && contentClass.matches(withoutLongRuns(text));
  }).sort(comparePaths);
}

/**
 * The members of a content class, through the context, which posts
 * ('content-class', id): a file that starts to match selects the reader, and
 * an edit to any other file of the class's extensions does not. A context
 * without the capability (external or test) scans.
 */
export function contentClassMembers(context: ResolutionContext, id: string): readonly string[] {
  if (context.filesInContentClass) return context.filesInContentClass(id);
  const named = contentClass(id);
  return context.getAllFiles().filter(file => hasContentClassExtension(named, file) &&
    (!named.matches || inContentClass(named, context.readFile(file))));
}

/** Whether a named file's text (readFile's: null when absent or over the size limit) makes it a member. */
export function inContentClass(contentClass: ContentClass, text: string | null): boolean {
  if (!contentClass.matches) return true;
  return text !== null && contentClass.matches(text);
}

/**
 * The ids of the classes a file is a member of, family keys' classes
 * included, given its raw bytes (null: absent or over the size limit, which
 * readFile reads as no text). A class the path decides alone needs no bytes.
 */
export function contentClassesOfBytes(file: string, bytes: Buffer | null): string[] {
  const named = contentClassesNamed(file);
  const families = contentFamiliesNamed(file);
  if (!named.length && !families.length) return [];
  const raw = bytes !== null && bytes.length <= MAX_SOURCE_FILE_SIZE_BYTES ? bytes : null;
  let text: string | undefined;
  const hasNeedle = (needles?: readonly string[]) => raw !== null && (!needles || needles.some(needle => raw.includes(needle)));
  const ids = named.filter(contentClass => {
    if (!contentClass.matches) return true;
    if (raw === null || !hasNeedle(contentClass.needles)) return false;
    text ??= withoutLongRuns(raw.toString('utf8'));
    return contentClass.matches(text);
  }).map(contentClass => contentClass.id);
  for (const family of families) {
    if (raw === null || !hasNeedle(family.needles)) continue;
    text ??= withoutLongRuns(raw.toString('utf8'));
    for (const key of family.keysOf(text)) ids.push(`${family.id}:${key}`);
  }
  return ids;
}

/** Whether reading the file can change which classes it is in (a class the path decides alone reads nothing). */
export function contentClassesReadText(file: string): boolean {
  return contentFamiliesNamed(file).length > 0 || contentClassesNamed(file).some(contentClass => contentClass.matches !== undefined);
}

/** Path order as SQLite's `ORDER BY path` gives it (byte order of the UTF-8 text). */
export function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
