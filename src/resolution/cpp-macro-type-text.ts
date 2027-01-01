/**
 * The type names the `#define`s of one C or C++ file declare where they are
 * expanded, from that file's text alone: the one reading both the content
 * class cpp-macro-type-names (content-classes.ts, ruling 199) and the project
 * memo (name-matcher.ts cppMacroTypeNames) make, so a header is a class member
 * exactly when the memo takes something from it.
 */
import { cppTypeNamesDeclared } from './cpp-type-aliases';
import { stripCommentsForRegex } from './strip-comments';

/**
 * Each macro the text `#define`s with a body that says using, typedef or
 * template and declares a type name, with those names, from its first such
 * `#define` in the text: rocksdb's `IMPORT_RIBBON_IMPL_TYPES(T)` declares
 * `using SimpleSoln = …;`.
 */
export function cppMacroTypeNamesIn(text: string): Map<string, ReadonlySet<string>> {
  const macros = new Map<string, ReadonlySet<string>>();
  if (!text.includes('define')) return macros;
  // Each `#define` with the lines it continues; only its body is stripped of comments.
  for (const m of text.matchAll(/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(?:\([^)\n]*\))?((?:[^\n\\]|\\\r?\n|\\(?!\r?\n))*)/gm)) {
    if (macros.has(m[1]!) || !/\b(?:using|typedef|template)\b/.test(m[2]!)) continue;
    const names = cppTypeNamesDeclared(stripCommentsForRegex(m[2]!.replace(/\\\r?\n/g, ' '), 'cpp'));
    if (names.size > 0) macros.set(m[1]!, names);
  }
  return macros;
}
