import { parse as parseJsonc } from 'jsonc-parser';
import { MAX_SOURCE_FILE_SIZE_BYTES, withoutLongRuns } from '../file-limits';
import { createInputReader, type InputReader } from './input-reader';

/**
 * The package names one manifest gives the files at and below its folder: its
 * own (`name`, and a dependency the project provides, `workspace:`, `file:`,
 * `link:`, `portal:`) and the ones it takes from outside (a registry version, a
 * Deno import map entry that maps to a registry or a URL). A folder's scope is
 * the union over its own manifests and every enclosing folder's
 * (ReferenceResolver.manifestScope).
 */
export interface ManifestNames { readonly own: ReadonlySet<string>; readonly deps: ReadonlySet<string> }

/** The manifests whose names make a folder's package scope, in each folder. */
export const SCOPE_MANIFESTS = ['package.json', 'deno.json', 'deno.jsonc'] as const;

/** The posting kind of a reader's answer from one scope manifest (see declaredPackageKey). */
export const DECLARED_PACKAGE_KIND = 'declared-package';

/** What one manifest says of one package name: its own, taken from outside, or nothing. */
export type DeclaredClass = 'own' | 'dep' | null;

const EMPTY: ManifestNames = { own: new Set(), deps: new Set() };

export function isScopeManifest(file: string): boolean {
  const basename = file.slice(file.lastIndexOf('/') + 1);
  return (SCOPE_MANIFESTS as readonly string[]).includes(basename);
}

/**
 * The names the manifest at `file` gives, from its bounded text (readInputText), as the resolver's
 * readFile reads it (long runs cut); none for a manifest that is absent or does not parse.
 */
export function manifestNames(file: string, raw: string | null): ManifestNames {
  const text = raw === null ? null : withoutLongRuns(raw);
  if (!text) return EMPTY;
  const own = new Set<string>();
  const deps = new Set<string>();
  if (file === 'package.json' || file.endsWith('/package.json')) {
    let json: unknown;
    try { json = JSON.parse(text); } catch { return EMPTY; }
    if (!json || typeof json !== 'object') return EMPTY;
    const manifest = json as Record<string, unknown>;
    if (typeof manifest.name === 'string' && manifest.name.length > 0) own.add(manifest.name);
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const listed = manifest[field];
      if (!listed || typeof listed !== 'object') continue;
      for (const [dep, version] of Object.entries(listed)) {
        // `workspace:*`, `file:../shared`, `link:…`: a package in this repository.
        if (typeof version === 'string' && /^(?:workspace|file|link|portal):/.test(version)) own.add(dep);
        else deps.add(dep);
      }
    }
    return { own, deps };
  }
  // A Deno import map names packages the same way: an entry that maps to a
  // registry or a URL, not one that maps to a path in the repository.
  const json = parseJsonc(text) as { imports?: Record<string, unknown> } | undefined;
  const imports = json && typeof json === 'object' ? json.imports : undefined;
  if (!imports || typeof imports !== 'object') return EMPTY;
  for (const [key, target] of Object.entries(imports)) {
    if (typeof target === 'string' && /^(?:jsr|npm|https?):/.test(target)) deps.add(key.replace(/\/$/, ''));
  }
  return { own, deps };
}

export function declaredClass(names: ManifestNames, name: string): DeclaredClass {
  return names.own.has(name) ? 'own' : names.deps.has(name) ? 'dep' : null;
}

/**
 * A reader's `declared-package` posting: what the manifest at `file` says of
 * `name` when the reader read it. A reader's answer is decided by the class of
 * its name in each scope manifest of its folder and the folders above it, so an
 * edit re-runs it only when one of those classes changes: a version bump or an
 * unrelated dependency leaves every key as it was.
 */
export function declaredPackageKey(file: string, name: string, declared: DeclaredClass): string {
  return JSON.stringify([file, name, declared]);
}

/** The start of every declaredPackageKey of `file`, for a range over the posted keys. */
export function declaredPackagePrefix(file: string): string {
  return `${JSON.stringify([file]).slice(0, -1)},`;
}

export function parseDeclaredPackageKey(key: string): { file: string; name: string; declared: DeclaredClass } | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [file, name, declared] = parsed as unknown[];
    if (typeof file !== 'string' || typeof name !== 'string') return null;
    if (declared !== 'own' && declared !== 'dep' && declared !== null) return null;
    return { file, name, declared };
  } catch {
    return null;
  }
}

/** A dependency spec that takes the package from the project: a protocol, or npm's bare local path. */
const LOCAL_DEPENDENCY_SPEC = /^(?:(?:workspace|file|link|portal):|\.{1,2}\/|~\/|\/)/;

/**
 * The names one package.json adds to the project's own packages (ReferenceResolver.projectPackageNames):
 * its `name` and every dependency it takes from the project, from its bounded text read past a byte
 * order mark; none when it is absent or not a JSON object.
 */
export function inventoryNames(raw: string | null): Set<string> {
  const names = new Set<string>();
  if (raw === null) return names;
  let json: unknown;
  try { json = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return names; }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return names;
  const manifest = json as Record<string, unknown>;
  if (typeof manifest.name === 'string') names.add(manifest.name);
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = manifest[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [dep, version] of Object.entries(deps)) {
      if (typeof version === 'string' && LOCAL_DEPENDENCY_SPEC.test(version)) names.add(dep);
    }
  }
  return names;
}

/** The posting kind of a reader's answer from the project's own package names (inventoryKey). */
export const PACKAGE_INVENTORY_KIND = 'project-package-inventory';

/**
 * A reader's `project-package-inventory` posting: whether `name` was one of the project's own
 * package names when it read them. An edit re-runs it only when a changed package.json, or a folder
 * whose package.json the names are read from coming or going, can move that name in or out.
 */
export function inventoryKey(name: string, own: boolean): string {
  return JSON.stringify([name, own]);
}

export function parseInventoryKey(key: string): { name: string; own: boolean } | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'boolean') return null;
    return { name: parsed[0], own: parsed[1] };
  } catch {
    return null;
  }
}

/** A manifest's bounded text, as the resolver's reads take it (maxBytes); null when absent, too large or not a file. */
export function readInputText(reader: InputReader, file: string): string | null {
  return reader.readText(file, { maxBytes: MAX_SOURCE_FILE_SIZE_BYTES });
}

/** readInputText over a checkout, with no recording: the keyed selection's target text (ChangeSet.readInput). */
export function readCheckoutInput(root: string, file: string): string | null {
  return readInputText(createInputReader(root, undefined, { trace: false }), file);
}
