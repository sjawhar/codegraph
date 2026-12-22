import * as path from 'node:path';
import { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { isCodeGraphDataDir } from '../directory';
import { oversizeStamp, readBoundedSource } from '../file-limits';
import { engine } from '../lazy-engine';
import { git } from './config';
import { isMissing } from './filesystem';
import type { ManifestFile } from './generation';

export function dirtyPaths(root: string, commit: string): Set<string> {
  return new Set([
    ...git(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', commit, '--']).toString().split('\0'),
    ...git(root, ['ls-files', '--others', '--exclude-standard', '-z']).toString().split('\0'),
  ].filter(name => name && !isCodeGraphDataDir(name.split('/')[0]!)));
}

export async function snapshotDifferences(root: string, commit: string, files: readonly ManifestFile[]): Promise<Set<string>> {
  const { scanDirectoryAsync, isMpegTsBytes, hashContent } = engine();
  // Even files the scanner doesn't parse can change its scope or resolution.
  // Until the delta writer can re-evaluate those inputs, refuse uncertain inputs.
  const dirty = dirtyPaths(root, commit);
  const expected = new Map(files.map(file => [file.path, file]));
  const paths = await scanDirectoryAsync(root);
  // Use the same decoding and oversize stamp as extraction, without invoking it.
  // Git's stat cache alone cannot prove parity for a same-size, same-mtime edit.
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, paths.length) }, async () => {
    while (next < paths.length) {
      const name = paths[next++]!;
      const previous = expected.get(name);
      expected.delete(name);
      try {
        const { bytes, stats } = await readBoundedSource(path.join(root, name));
        if (bytes !== null && isMpegTsBytes(name, bytes)) {
          if (previous) dirty.add(name);
          continue;
        }
        const hash = hashContent(bytes === null ? oversizeStamp(stats.size) : bytes.toString('utf8'));
        if (previous?.contentHash === hash) dirty.delete(name);
        else dirty.add(name);
      } catch (error) {
        if (!isMissing(error)) throw error;
        if (previous) dirty.add(name);
      }
    }
  }));
  for (const name of expected.keys()) dirty.add(name);
  return dirty;
}

export function verifyResolverInputs(root: string, db: SqliteDatabase, schema: 'base' | 'main'): string[] {
  const { createResolver, parseModuleConfigSnapshot, changedModuleConfigs } = engine();
  const meta = db.prepare(`SELECT value FROM ${schema}.project_metadata WHERE key=?`);
  const modules = meta.get('module_config_snapshot')?.value ?? null;
  if (modules === null) return [];
  // These fingerprints are produced by the same resolvers that built the base.
  // Git's status and source scan both omit ignored module configuration files.
  const resolver = createResolver(root, new QueryBuilder(db));
  const changed = changedModuleConfigs(parseModuleConfigSnapshot(modules), resolver.getModuleConfigSnapshot(modules, true));
  const workspace = meta.get('js_workspace_fingerprint')?.value;
  if (workspace !== undefined && resolver.refreshWorkspacePackages() !== workspace) changed.push('JavaScript workspace packages');
  const python = meta.get('python_root_fingerprint')?.value;
  if (python !== undefined && resolver.getPythonRootFingerprint() !== python) changed.push('Python package roots');
  const php = meta.get('php_web_roots')?.value;
  if (php !== undefined && resolver.phpWebRootsMoved(php, resolver.getPhpWebRootSnapshot())) changed.push('PHP web roots');
  return changed;
}
