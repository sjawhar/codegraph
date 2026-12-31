/**
 * What one C or C++ file's text says about the project's namespaces, from
 * that text alone: the namespace aliases it declares and the namespace
 * macros it defines. The one reading both the content classes
 * (content-classes.ts, ruling 199) and the project memos (cpp-namespaces.ts)
 * make, so a file is a class member exactly when the memo takes something
 * from it.
 */
import { stripCommentsForRegex } from './strip-comments';

const CPP_NAMESPACE_ALIAS = /^[ \t]*namespace[ \t]+([A-Za-z_]\w*)[ \t]*=[ \t]*(?:::)?([A-Za-z_][\w:]*)[ \t]*;/gm;

/** The namespace aliases a file declares, in order: `namespace py = pybind11;` is ['py', 'pybind11']. */
export function cppNamespaceAliasesIn(text: string): Array<[alias: string, target: string]> {
  // (Few files declare one, and this looks for it without looking at every line.)
  if (!/\bnamespace[ \t]+\w+[ \t]*=/.test(text)) return [];
  return [...text.matchAll(CPP_NAMESPACE_ALIAS)].map((m): [string, string] => [m[1]!, m[2]!]);
}

/** A closing macro's body: `}` / `} }`, maybe beside a pragma macro (`PYBIND11_WARNING_POP }`). */
const CPP_CLOSER_BODY = /^(?:[A-Za-z_]\w*\s+)*\}(?:\s*\})*\s*;?$/;

/** One `#define` that names, opens or closes a namespace, as cppNamespaceMacros reads it. */
export type CppNamespaceMacroDefine =
  /** `#define PYBIND11_NAMESPACE_BEGIN(name) namespace name {`, used as `PYBIND11_NAMESPACE_BEGIN(detail)`. */
  | { kind: 'opener-fn'; name: string }
  /** A closing macro and how many scopes it closes. */
  | { kind: 'closer'; name: string; scopes: number }
  /** `#define ROCKSDB_NAMESPACE rocksdb`: a macro that stands for a single name. */
  | { kind: 'alias'; name: string; value: string }
  /** `#define FMT_BEGIN_NAMESPACE namespace fmt { inline namespace v12 {`: an opener's body, not yet read as a path. */
  | { kind: 'opener'; name: string; body: string };

/** The namespace macros a header defines, in order (line continuations joined, comments blanked). */
export function cppNamespaceMacroDefines(text: string): CppNamespaceMacroDefine[] {
  const defines: CppNamespaceMacroDefine[] = [];
  if (!text.includes('#') || !text.includes('define')) return defines;
  const source = stripCommentsForRegex(text.replace(/\\\r?\n/g, ' '), 'cpp');
  for (const m of source.matchAll(/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(\(\s*([A-Za-z_]\w*)?\s*\))?[ \t]+([^\n]*)$/gm)) {
    const name = m[1]!;
    const body = m[4]!.trim();
    const closer = CPP_CLOSER_BODY.test(body) ? { kind: 'closer' as const, name, scopes: (body.match(/\}/g) ?? []).length } : null;
    if (m[2] !== undefined) {
      // (a trailing pragma macro — `PYBIND11_WARNING_PUSH` — rides along)
      if (m[3] && new RegExp(`^namespace\\s+${m[3]}\\s*\\{[\\w\\s]*$`).test(body)) defines.push({ kind: 'opener-fn', name });
      else if (closer) defines.push(closer);
      continue;
    }
    if (/^[A-Za-z_]\w*$/.test(body)) defines.push({ kind: 'alias', name, value: body });
    else if (closer) defines.push(closer);
    // An inline namespace (transparent, and often named by a macro call) is skipped.
    else if (/^(?:inline\s+namespace\s+[^{}]*\{\s*|namespace\s+[A-Za-z_]\w*\s*\{\s*)+[\w\s]*$/.test(body)) defines.push({ kind: 'opener', name, body });
  }
  return defines;
}
