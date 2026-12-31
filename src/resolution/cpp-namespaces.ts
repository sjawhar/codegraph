/**
 * C and C++ namespaces the source spells in ways the index cannot see: a
 * namespace alias (`namespace py = pybind11;`) and a macro that opens a
 * namespace (`FMT_BEGIN_NAMESPACE`). Shared by name matching and the C++
 * class lookup (cpp-supertypes.ts).
 */
import type { ResolutionContext } from './types';
import { contentClass, contentClassMembers, hasContentClassExtension } from './content-classes';
import { cppNamespaceAliasesIn } from './cpp-namespace-text';
import { stripCommentsForRegex } from './strip-comments';

/** The project's namespace-opening macros (cppNamespaceMacros). */
interface CppNamespaceMacros {
  openers: Map<string, string[]>;
  openerFns: Set<string>;
  closers: Map<string, number>;
  aliases: Map<string, string>;
}

/**
 * A value read once per context. Ruling 190: the holder keys the fill's reads,
 * and every hit replays them for its reader. A value handed over without its
 * reads (a project scan, the template pass's walk) is read again under capture.
 */
interface Held<T> { value?: T; recorded: boolean }

function heldOnce<T>(holders: WeakMap<ResolutionContext, Held<T>>, context: ResolutionContext, key: string, fill: () => T): T {
  let holder = holders.get(context);
  if (!holder) holders.set(context, (holder = { recorded: false }));
  if (holder.value !== undefined && (holder.recorded || !context.captureDependencyMemo)) {
    context.replayDependencyMemo?.(holder, key);
    return holder.value;
  }
  const value = context.captureDependencyMemo ? context.captureDependencyMemo(holder, key, fill) : fill();
  holder.value = value;
  holder.recorded = true;
  return value;
}

function memoized<T>(context: ResolutionContext, memo: Map<string, T>, key: string, fill: () => T): T {
  if (memo.has(key)) {
    context.replayDependencyMemo?.(memo, key);
    return memo.get(key) as T;
  }
  const value = context.captureDependencyMemo ? context.captureDependencyMemo(memo, key, fill) : fill();
  memo.set(key, value);
  return value;
}

const CPP_NS_MACROS = new WeakMap<ResolutionContext, Held<CppNamespaceMacros>>();
const CPP_NS_FRAMES = new WeakMap<ResolutionContext, Map<string, Array<{ start: number; end: number; path: string[] }>>>();
/** A closing macro's body: `}` / `} }`, maybe beside a pragma macro (`PYBIND11_WARNING_POP }`). */
const CPP_CLOSER_BODY = /^(?:[A-Za-z_]\w*\s+)*\}(?:\s*\})*\s*;?$/;
const CPP_NS_ALIASES = new WeakMap<ResolutionContext, Held<Map<string, string>>>();

/** The files that can declare a namespace alias (content-classes.ts), as far as the project's aliases are read. */
const CPP_NS_ALIAS_CLASS = contentClass('cpp-namespace-aliases');

/** Add what a file declares. The first declaration of a name stands. */
function addNamespaceAliases(file: string, source: string, aliases: Map<string, string>): void {
  if (!hasContentClassExtension(CPP_NS_ALIAS_CLASS, file)) return;
  for (const [alias, target] of cppNamespaceAliasesIn(source)) if (!aliases.has(alias)) aliases.set(alias, target);
}

/**
 * The project's namespace aliases: `namespace py = pybind11;`. Read from the
 * files that declare one (ruling 199), in path order, so an edit to any other
 * C or C++ file selects none of the readers.
 */
export function cppNamespaceAliases(context: ResolutionContext): Map<string, string> {
  return heldOnce(CPP_NS_ALIASES, context, 'aliases', () => {
    const aliases = new Map<string, string>();
    for (const file of contentClassMembers(context, CPP_NS_ALIAS_CLASS.id)) {
      const source = context.readFile(file);
      if (source) addNamespaceAliases(file, source, aliases);
    }
    return aliases;
  });
}

/**
 * For a walk over `getAllFiles` in its order, which holds every file's text
 * anyway: reads the aliases from that text, so that nothing reads every file
 * for them again. Null when they are known. The text may be latin1: what the
 * aliases read is ASCII, on lines latin1 breaks where UTF-8 does (only U+2028
 * and U+2029 end a line in one and not the other).
 */
export function cppNamespaceAliasWalk(context: ResolutionContext): { add(file: string, source: string): void; finish(): void } | null {
  if (CPP_NS_ALIASES.get(context)?.value !== undefined) return null;
  const aliases = new Map<string, string>();
  return {
    add: (file, source) => addNamespaceAliases(file, source, aliases),
    // No reader's reads are recorded for this value: heldOnce reads it again under capture.
    finish: () => { CPP_NS_ALIASES.set(context, { value: aliases, recorded: false }); },
  };
}

/**
 * The project's namespace-opening macros — `#define FMT_BEGIN_NAMESPACE
 * namespace fmt { inline namespace v12 {`, `#define RAPIDJSON_NAMESPACE_BEGIN
 * namespace RAPIDJSON_NAMESPACE {` (through `#define RAPIDJSON_NAMESPACE
 * rapidjson`) — as the namespace path each opens (inline namespaces are
 * transparent), and the closing macros as how many scopes each closes.
 */
function cppNamespaceMacros(context: ResolutionContext): CppNamespaceMacros {
  return heldOnce(CPP_NS_MACROS, context, 'macros', () => readNamespaceMacros(context));
}

function readNamespaceMacros(context: ResolutionContext): CppNamespaceMacros {
  const openers = new Map<string, string[]>();
  // `#define PYBIND11_NAMESPACE_BEGIN(name) namespace name {`, used as `PYBIND11_NAMESPACE_BEGIN(detail)`.
  const openerFns = new Set<string>();
  const closers = new Map<string, number>();
  const aliases = new Map<string, string>();
  const bodies: Array<[string, string]> = [];
  for (const file of context.getAllFiles()) {
    if (!/\.(?:h|hh|hpp|hxx|h\+\+|inl|ipp|tcc)$/i.test(file)) continue;
    const raw = context.readFile(file);
    if (!raw || !raw.includes('#') || !raw.includes('define')) continue;
    const source = stripCommentsForRegex(raw.replace(/\\\r?\n/g, ' '), 'cpp');
    for (const m of source.matchAll(/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(\(\s*([A-Za-z_]\w*)?\s*\))?[ \t]+([^\n]*)$/gm)) {
      const body = m[4]!.trim();
      if (m[2] !== undefined) {
        // (a trailing pragma macro — `PYBIND11_WARNING_PUSH` — rides along)
        if (m[3] && new RegExp(`^namespace\\s+${m[3]}\\s*\\{[\\w\\s]*$`).test(body)) openerFns.add(m[1]!);
        else if (CPP_CLOSER_BODY.test(body)) closers.set(m[1]!, (body.match(/\}/g) ?? []).length);
        continue;
      }
      if (/^[A-Za-z_]\w*$/.test(body)) aliases.set(m[1]!, body);
      else if (CPP_CLOSER_BODY.test(body)) closers.set(m[1]!, (body.match(/\}/g) ?? []).length);
      // An inline namespace (transparent, and often named by a macro call) is skipped.
      else if (/^(?:inline\s+namespace\s+[^{}]*\{\s*|namespace\s+[A-Za-z_]\w*\s*\{\s*)+[\w\s]*$/.test(body)) bodies.push([m[1]!, body]);
    }
  }
  for (const [name, body] of bodies) {
    if (openers.has(name)) continue;
    const path = [...body.replace(/inline\s+namespace\s+[^{}]*\{/g, '').matchAll(/namespace\s+([A-Za-z_]\w*)/g)]
      .map((m) => aliases.get(m[1]!) ?? m[1]!);
    if (path.length > 0) openers.set(name, path);
  }
  return { openers, openerFns, closers, aliases };
}

/** The outermost namespaces the project's namespace-opening macros open: `fmt` for `FMT_BEGIN_NAMESPACE`. */
export function cppMacroNamespaceHeads(context: ResolutionContext): string[] {
  return [...cppNamespaceMacros(context).openers.values()].map((path) => path[0]!);
}

/**
 * The project's macros that stand for a single name, by the macro's name:
 * `#define ROCKSDB_NAMESPACE rocksdb`, so the namespace rocksdb declares as
 * `namespace ROCKSDB_NAMESPACE` is `rocksdb` to code that names it.
 */
export function cppNameMacros(context: ResolutionContext): ReadonlyMap<string, string> {
  return cppNamespaceMacros(context).aliases;
}

/** The line ranges of a C / C++ file each namespace macro opens, with the namespace path it opens. */
export function cppMacroNamespaceFrames(file: string, context: ResolutionContext): Array<{ start: number; end: number; path: string[] }> {
  let memo = CPP_NS_FRAMES.get(context);
  if (!memo) {
    memo = new Map();
    CPP_NS_FRAMES.set(context, memo);
  }
  return memoized(context, memo, file, () => namespaceFrames(file, context));
}

function namespaceFrames(file: string, context: ResolutionContext): Array<{ start: number; end: number; path: string[] }> {
  const frames: Array<{ start: number; end: number; path: string[] }> = [];
  const { openers, openerFns, closers, aliases } = cppNamespaceMacros(context);
  if (openers.size > 0 || openerFns.size > 0) {
    const lines = context.getFileLines?.(file) ?? context.readFile(file)?.split(/\r?\n/) ?? [];
    const open: Array<{ start: number; path: string[] }> = [];
    lines.forEach((text, i) => {
      const m = /^[ \t]*([A-Z_][A-Z0-9_]*)(?:\(\s*([A-Za-z_]\w*)?\s*\))?[ \t]*;?[ \t]*(?:\/\/.*|\/\*.*\*\/[ \t]*)?\r?$/.exec(text);
      const token = m?.[1];
      if (!token) return;
      const arg = m[2];
      const path = arg !== undefined && openerFns.has(token) ? [aliases.get(arg) ?? arg] : arg === undefined ? openers.get(token) : undefined;
      if (path) open.push({ start: i + 1, path });
      else if (closers.has(token) && open.length > 0) frames.push({ ...open.pop()!, end: i + 1 });
    });
    for (const frame of open) frames.push({ ...frame, end: lines.length });
  }
  return frames;
}

/** The files the scans above read: every C and C++ source and header. */
const CPP_SCANNED_FILE = /\.(?:h|hh|hpp|hxx|h\+\+|inl|ipp|tcc|c|cc|cpp|cxx)$/i;

/** How many files a thread reading the scans above has to read. */
export function cppScannedFileCount(context: ResolutionContext): number {
  let count = 0;
  for (const file of context.getAllFiles()) if (CPP_SCANNED_FILE.test(file)) count++;
  return count;
}

/** What the scans of every source file above found, for a thread that hasn't read them (ProjectScans). */
export interface CppNamespaceScans {
  aliases: Map<string, string>;
  macros: CppNamespaceMacros;
}

export function cppNamespaceScans(context: ResolutionContext): CppNamespaceScans {
  return { aliases: cppNamespaceAliases(context), macros: cppNamespaceMacros(context) };
}

/** Values another thread read: no reads of this thread's readers are recorded for them (see heldOnce). */
export function adoptCppNamespaceScans(context: ResolutionContext, scans: CppNamespaceScans): void {
  CPP_NS_ALIASES.set(context, { value: scans.aliases, recorded: false });
  CPP_NS_MACROS.set(context, { value: scans.macros, recorded: false });
}

/** Drop the per-context namespace memos (see ReferenceResolver.clearCaches). */
export function clearCppNamespaceMemos(context: ResolutionContext): void {
  CPP_NS_MACROS.delete(context);
  CPP_NS_FRAMES.delete(context);
  CPP_NS_ALIASES.delete(context);
}
