/**
 * What one C or C++ file's text says about the project's namespaces, from
 * that text alone: the namespace aliases it declares. The one reading both
 * the content classes (content-classes.ts, ruling 199) and the project memos
 * (cpp-namespaces.ts) make, so a file is a class member exactly when the
 * memo takes something from it.
 */
const CPP_NAMESPACE_ALIAS = /^[ \t]*namespace[ \t]+([A-Za-z_]\w*)[ \t]*=[ \t]*(?:::)?([A-Za-z_][\w:]*)[ \t]*;/gm;

/** The namespace aliases a file declares, in order: `namespace py = pybind11;` is ['py', 'pybind11']. */
export function cppNamespaceAliasesIn(text: string): Array<[alias: string, target: string]> {
  // (Few files declare one, and this looks for it without looking at every line.)
  if (!/\bnamespace[ \t]+\w+[ \t]*=/.test(text)) return [];
  return [...text.matchAll(CPP_NAMESPACE_ALIAS)].map((m): [string, string] => [m[1]!, m[2]!]);
}
