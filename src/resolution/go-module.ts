/**
 * Go module path detection.
 *
 * A Go monorepo's cross-package calls (`pkga.FuncX(...)`) only resolve when
 * the resolver knows the project's module path (the `module ...` directive
 * in `go.mod`). Without it, `isExternalImport` treats every in-module import
 * — `github.com/example/myproject/pkga` — as a third-party package, so
 * resolution falls through to name-matching with path proximity and returns
 * a tiny fraction of the real call sites. See issue #388.
 *
 * A project can hold several modules — a Go backend in `server/` next to a
 * frontend, or etcd's root module beside `server/go.mod` and
 * `client/v3/go.mod` — so the resolver reads the `go.mod` nearest every
 * directory with indexed Go files and maps an import path to the module
 * that declares the longest prefix of it (#2322).
 */

import * as path from 'path';
import { readRegularFileSync } from '../file-limits';

export interface GoModule {
  /** The module path declared in `go.mod`, e.g. `github.com/example/myproject` */
  modulePath: string;
  /** Absolute path to the directory containing the `go.mod` file. */
  rootDir: string;
}

/**
 * Read the `go.mod` file in `moduleDir` and extract the module path.
 * Returns `null` if no `go.mod` exists there or it has no `module` directive.
 */
export function loadGoModule(moduleDir: string, readConfig?: (absolutePath: string) => string | null): GoModule | null {
  const goModPath = path.join(moduleDir, 'go.mod');
  let content: string | null;
  try {
    content = readConfig ? readConfig(goModPath) : readRegularFileSync(goModPath, 'utf-8');
  } catch {
    return null;
  }
  if (content === null) return null;
  // `module <path>` is the first non-comment directive in any valid go.mod.
  // Strip line comments so a `// module foo` doesn't false-match.
  const stripped = content.replace(/\/\/[^\n]*/g, '');
  const match = stripped.match(/^\s*module\s+(\S+)\s*$/m);
  if (!match) return null;
  // Strip optional quoting around the module path.
  const modulePath = match[1]!.replace(/^["']|["']$/g, '');
  if (!modulePath) return null;
  return { modulePath, rootDir: moduleDir };
}

/**
 * The module an import path belongs to: the one whose module path equals it
 * or is a `/`-bounded prefix of it. Nested modules (`example.com/app` and
 * `example.com/app/tools`) take the longest module path, as Go does; two
 * modules declaring the same path prefer `own`, the importing file's module.
 * `null` for the standard library and third-party modules.
 */
export function findGoModuleForImport(
  importPath: string,
  modules: readonly GoModule[],
  own?: GoModule | null
): GoModule | null {
  let best: GoModule | null = null;
  for (const mod of own && !modules.includes(own) ? [...modules, own] : modules) {
    if (importPath !== mod.modulePath && !importPath.startsWith(`${mod.modulePath}/`)) continue;
    const length = best ? best.modulePath.length : -1;
    if (mod.modulePath.length > length || (mod.modulePath.length === length && mod === own)) best = mod;
  }
  return best;
}

/**
 * The project-relative directory (`/`-separated, `.` for the project root)
 * of the package `importPath` names inside module `mod`: the module's own
 * directory followed by the rest of the import path.
 */
export function goModulePackageDir(importPath: string, mod: GoModule, projectRoot: string): string {
  const modDir = path.relative(projectRoot, mod.rootDir).split(path.sep).join('/');
  const rest = importPath === mod.modulePath ? '' : importPath.slice(mod.modulePath.length + 1);
  return path.posix.join(modDir, rest);
}

/**
 * Whether the go tool ignores project-relative module directory `dir`: a module under
 * `testdata/` or a `_`/`.`-prefixed directory serves only its own files (#2322).
 */
export function isIgnoredGoModuleDir(dir: string): boolean {
  return /(?:^|\/)(?:testdata|[_.][^/]*)(?:\/|$)/.test(dir);
}

/**
 * The `go-module-layout` keys (JSON) an import lookup's answer depends on, given the module
 * `best` it matched among `modules` and the importing file's module `own` (findGoModuleForImport):
 * - `["path", P]` for each `/`-bounded prefix P of the import path no shorter than best's
 *   module path: a module that comes to declare P would match as well or better;
 * - `["dir", D]` for best's directory: its module path can change or it can leave `modules`;
 * - `["module", D, path]` for best and own: what the selection probes to see that a changed
 *   go.mod kept its module path;
 * - `["tie", path]` when another module declares best's path: which one wins follows the
 *   order of `modules`, which an added or removed Go package directory can change.
 */
export function goModuleLayoutKeys(
  importPath: string,
  best: GoModule | null,
  own: GoModule | null,
  modules: readonly GoModule[],
  projectRoot: string
): string[] {
  const dirOf = (mod: GoModule) => path.relative(projectRoot, mod.rootDir).split(path.sep).join('/');
  const keys: string[] = [];
  const shortest = best ? best.modulePath.length : 0;
  for (let end = importPath.length; end >= shortest && end > 0; end = importPath.lastIndexOf('/', end - 1)) {
    keys.push(JSON.stringify(['path', importPath.slice(0, end)]));
  }
  if (best) {
    keys.push(JSON.stringify(['dir', dirOf(best)]), JSON.stringify(['module', dirOf(best), best.modulePath]));
    if (modules.some(mod => mod !== best && mod.modulePath === best.modulePath)) keys.push(JSON.stringify(['tie', best.modulePath]));
  }
  if (own && own !== best) keys.push(JSON.stringify(['module', dirOf(own), own.modulePath]));
  return keys;
}
