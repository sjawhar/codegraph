import * as path from 'node:path';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { parseModuleConfigSnapshot, type ModuleConfigSnapshot } from '../resolution';
import { loadGoModule } from '../resolution/go-module';
import { createInputReader, evaluateDerived } from '../resolution/input-reader';
import type { LookupAddress, ProducerId } from './dependency-selection';
import { DEPENDENCY_POSTINGS, INPUT_OPERATION_POSTING_KIND } from './resolution-dependencies';
import { inputOperationKey } from './witnesses';

export const MODULE_CONFIG_KEY = 'module_config_snapshot';
const GO_MODULE_LAYOUT_KIND = 'go-module-layout';

export interface CarriedModuleConfigOptions {
  /** The schema whose metadata the last publication left for this tree: the base for the first overlay. */
  predecessor: 'base' | 'prior_overlay';
  checkoutRoot: string;
  /** The predecessor's live readers of a posting address, producers below 1 included (openPredecessorReaders). */
  readers: (address: LookupAddress, global: true) => Iterable<ProducerId>;
  /** The predecessor producers this sync resolved again; the stage's resolver holds whatever they read now. */
  reResolved: ReadonlySet<number>;
  /** The Go sources the published index holds. */
  goSources: () => readonly string[];
  /** The module-config files this sync's resolver read, project-relative (moduleConfigFilesRead). */
  stageReads: readonly string[];
}

/**
 * The module-config snapshot a keyed replay hands its stamp to read again (`getModuleConfigSnapshot`'s `previous`,
 * c-r2 parity). A fresh index records every config its resolution read; a keyed replay resolves only the readers its
 * edit reaches, so its resolver holds only their configs, and the rest of the graph was resolved by the predecessor's.
 * The stamp adds this sync's reads, the root candidates and the listings to what this returns, and reads each again.
 *
 * A config whose every reader this sync withdrew or resolved again leaves the snapshot, as a fresh index of the tree
 * never reads it (a reader resolved again that still reads it puts it back through the stage's resolver):
 * - a folder's tsconfig / jsconfig and its `extends` chain: read by the `alias-map` operation of the folder, which each
 *   reader posts. A config another live folder's chain reads stays. A folder whose config this sync removed has no
 *   chain left to evaluate, so the targets of its old chain stay.
 * - a folder's package.json that an importer read for its `main`: read by a `readText` posting of the manifest.
 * - a go.mod below the root: a fresh index reads the nearest go.mod of every folder holding a Go source once any Go
 *   import asks for a package's folder (getGoPackageDir, whose readers post `go-module-layout` keys), and none before.
 *   The nearest go.mod of each folder is computed here over the published Go sources, as this sync's resolver may not
 *   have listed them all.
 * Any other key (a root candidate, a listing, a Cargo member) is carried; the stamp computes those again anyway.
 * A read posted by a producer below 1 (a detection, synthesis or go.mod-layout read) counts as live.
 */
export function carriedModuleConfigs(db: SqliteDatabase, options: CarriedModuleConfigOptions): string | null {
  const { predecessor, checkoutRoot, readers, reResolved } = options;
  const stored = (db.prepare(`SELECT value FROM ${predecessor}.project_metadata WHERE key = ?`)
    .get(MODULE_CONFIG_KEY) as { value: string } | undefined)?.value ?? null;
  const previous = parseModuleConfigSnapshot(stored);
  const keys = Object.keys(previous);
  if (!keys.length) return stored;
  const live = (address: LookupAddress) => {
    for (const producer of readers(address, true)) if (producer <= 0 || !reResolved.has(producer)) return true;
    return false;
  };
  const schemas = predecessor === 'base' ? ['base'] : ['base', 'prior_overlay'];
  // Each posting key of `kind` in [from, to) that a predecessor schema holds.
  const postedKeys = (kind: string, from: string, to: string) => {
    const found = new Set<string>();
    for (const schema of schemas) {
      for (const { key } of db.prepare(`SELECT DISTINCT key FROM ${schema}.${DEPENDENCY_POSTINGS}
        WHERE kind = ? AND key >= ? AND key < ?`).iterate(kind, from, to) as Iterable<{ key: string }>) found.add(key);
    }
    return found;
  };
  // Reads no posting: an unowned read would leave a later edit of the config unproved.
  const reader = createInputReader(checkoutRoot);
  const dropped = new Set<string>();

  // tsconfig / jsconfig: each folder whose own config the snapshot holds, and the root.
  const aliasFiles = new Map<string, readonly string[]>();
  const filesOf = (dir: string) => {
    let files = aliasFiles.get(dir);
    if (!files) aliasFiles.set(dir, files = evaluateDerived(reader, 'alias-map', dir).files);
    return files;
  };
  const folders = new Set(['.']);
  for (const key of keys) {
    const name = path.posix.basename(key);
    if (name === 'tsconfig.json' || name === 'jsconfig.json') folders.add(path.posix.dirname(key));
  }
  const kept = new Set<string>();
  const lost: string[] = [];
  for (const dir of folders) {
    const read = live([INPUT_OPERATION_POSTING_KIND, inputOperationKey({ op: 'derived', name: 'alias-map', path: dir, profile: 'resolver' })]);
    if (read) kept.add(dir);
    else lost.push(dir);
  }
  if (lost.length) {
    const held = new Set([...kept].flatMap(filesOf));
    for (const dir of lost) {
      const own = dir === '.' ? [] : [`${dir}/tsconfig.json`, `${dir}/jsconfig.json`];
      for (const file of [...own, ...filesOf(dir)]) if (file in previous && !held.has(file)) dropped.add(file);
    }
  }

  // A folder's package.json read for its `main`.
  for (const key of keys) {
    if (path.posix.basename(key) !== 'package.json') continue;
    const prefix = JSON.stringify(['readText', key, 'resolver']).slice(0, -1) + ',';
    const operations = postedKeys(INPUT_OPERATION_POSTING_KIND, prefix, `${prefix}\u{10FFFF}`);
    if (![...operations].some(key => live([INPUT_OPERATION_POSTING_KIND, key]))) dropped.add(key);
  }

  // go.mod below the root.
  const goMods = keys.filter(key => path.posix.basename(key) === 'go.mod' && key !== 'go.mod');
  if (goMods.length) {
    // This sync's resolver read a go.mod only by asking (nearestGoModule); else a live reader of the predecessor asks.
    const asked = options.stageReads.some(file => path.posix.basename(file) === 'go.mod') ||
      [...postedKeys(GO_MODULE_LAYOUT_KIND, '', '\u{10FFFF}')].some(key => live([GO_MODULE_LAYOUT_KIND, key]));
    const modules = new Set<string>();
    if (asked) {
      const nearest = new Map<string, string | null>();
      const moduleOf = (dir: string): string | null => {
        const known = nearest.get(dir);
        if (known !== undefined) return known;
        const found = loadGoModule(path.join(checkoutRoot, dir), file => reader.readText(file))
          ? dir : dir === '' ? null : moduleOf(goDirOf(dir));
        nearest.set(dir, found);
        return found;
      };
      for (const file of options.goSources()) {
        const dir = moduleOf(goDirOf(file));
        if (dir) modules.add(dir);
      }
    }
    for (const key of goMods) if (!modules.has(path.posix.dirname(key))) dropped.add(key);
  }

  if (!dropped.size) return stored;
  const carried: ModuleConfigSnapshot = {};
  for (const [key, value] of Object.entries(previous)) if (!dropped.has(key)) carried[key] = value;
  return JSON.stringify(carried);
}

/** The project-relative folder holding `file` ('' for the root), as the resolver's go.mod walk names it. */
function goDirOf(file: string): string {
  const dir = path.posix.dirname(file);
  return dir === '.' || dir === '/' ? '' : dir;
}
