import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitDirectoryWarnings, sameGitListingWithoutDirectories, scanDirectory } from '../extraction';
import { isCodeGraphDataDir } from '../directory';
import { MAX_SOURCE_FILE_SIZE_BYTES, type BoundedSource } from '../file-limits';
import { git } from './config';
import { missing } from './files';
import { SharedIndexError } from './store';

export type InputFile = [path: string, digest: string];

export function firstDifferentInput(base: readonly InputFile[], checkout: readonly InputFile[]): string | undefined {
  if (!base.length && !checkout.length) {
    throw new SharedIndexError('incompatible', 'Cannot compare empty extraction input lists');
  }
  for (let i = 0; i < Math.max(base.length, checkout.length); i++) {
    const before = base[i];
    const after = checkout[i];
    if (!before) return after?.[0];
    if (!after) return before[0];
    if (before[0] !== after[0]) return before[0] < after[0] ? before[0] : after[0];
    if (before[1] !== after[1]) return before[0];
  }
  return undefined;
}

export interface Snapshot {
  inputs: InputFile[];
  blobs: Map<string, string>;
  paths: string[];
}

function untrackedInputs(root: string): string[] {
  // Git may return a partial listing with exit zero. Source exclusions do not
  // apply here because even files skipped by the index can affect extraction.
  const args = ['--no-optional-locks', '-C', root, 'ls-files', '--others', '--exclude-standard', '-z'];
  const options: SpawnSyncOptionsWithStringEncoding = {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true, env: { ...process.env, LC_ALL: 'C' },
  };
  const listing = spawnSync('git', args, options);
  if (!listing.error && listing.status === 0) {
    if (!listing.stderr) return listing.stdout.split('\0');
    const directories = gitDirectoryWarnings(root, listing.stderr);
    if (directories?.every(({ relative }) => relative.split('/').some(isCodeGraphDataDir)) &&
        sameGitListingWithoutDirectories(args, options, directories.map(({ gitPath }) => gitPath), listing.stdout)) {
      return listing.stdout.split('\0');
    }
  }
  const detail = listing.error?.message || listing.stderr?.trim() || `Git exit ${listing.status}`;
  throw new SharedIndexError('needs-rebase', `Cannot enumerate extraction inputs: ${detail}`);
}

// Unindexed Git inputs can change framework detection or resolution (e.g.
// package manifests). A source-only hash would miss those edits.
export function snapshot(root: string, recordSource?: (file: string, source: BoundedSource) => void): Snapshot {
  const entries = new Map<string, string>();
  const blobs = new Map<string, string>();
  for (const row of git(root, ['ls-files', '--stage', '-z']).split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, oid, stage] = row.slice(0, tab).split(' ');
    const file = row.slice(tab + 1);
    if (tab < 0 || !file || !oid) throw new Error('Malformed Git index record in shared checkout');
    if (stage !== '0') throw new SharedIndexError('needs-rebase', `Unmerged path in shared checkout: ${file}`);
    if (mode === '160000') {
      if (fs.existsSync(path.join(root, file, '.git'))) {
        throw new SharedIndexError('needs-rebase', `Initialized submodule in shared checkout: ${file}`);
      }
      entries.set(file, `gitlink:${oid}`);
    } else {
      entries.set(file, 'file');
      blobs.set(file, oid);
    }
  }
  for (const file of untrackedInputs(root)) {
    if (file && !file.split('/').some(isCodeGraphDataDir)) entries.set(file, 'file');
  }
  let unreadable: string | undefined;
  const scope = new Set(scanDirectory(root, undefined, (file) => { unreadable ??= file; }));
  if (unreadable !== undefined) {
    throw new SharedIndexError('needs-rebase', `Cannot enumerate extraction inputs: ${unreadable}`);
  }
  for (const file of scope) if (!entries.has(file)) entries.set(file, 'file');

  const buffer = Buffer.allocUnsafe(128 * 1024);
  const inputs: InputFile[] = [];
  const paths: string[] = [];
  for (const file of [...entries.keys()].sort()) {
    const kind = entries.get(file)!;
    inputs.push([file, hashEntry(root, file, kind, scope.has(file), buffer, recordSource)]);
    if (kind === 'file') paths.push(file);
  }
  return { inputs, blobs, paths };
}

function hashEntry(
  root: string, file: string, kind: string, indexed: boolean, buffer: Buffer,
  recordSource?: (file: string, source: BoundedSource) => void,
): string {
  const digest = createHash('sha256').update(indexed ? 'indexed\0' : 'not-indexed\0');
  if (kind !== 'file') return digest.update(`${kind}\0`).digest('hex');
  const filename = path.join(root, file);
  let sourcePath = filename;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink()) {
      digest.update('link\0').update(fs.readlinkSync(filename, { encoding: 'buffer' })).update('\0');
      sourcePath = fs.realpathSync(filename);
      stat = fs.lstatSync(sourcePath);
      if (stat.isDirectory()) {
        const relative = path.relative(root, sourcePath);
        if (relative === '..' || relative.startsWith('../') ||
            relative.split(path.sep).some((part) => part === '.git' || isCodeGraphDataDir(part))) {
          throw new SharedIndexError('needs-rebase', `Directory link leaves the shared input tree: ${file}`);
        }
        return digest.update(`directory:${relative}\0`).digest('hex');
      }
    }
  } catch (error) {
    if (!missing(error)) throw error;
    return digest.update('missing\0').digest('hex');
  }
  if (!stat.isFile()) throw new Error(`Non-regular file in shared checkout: ${file}`);
  const fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev) {
      throw new Error(`File changed during shared snapshot: ${file}`);
    }
    digest.update(`file:${before.size}\0`);
    const source = indexed && recordSource && before.size <= MAX_SOURCE_FILE_SIZE_BYTES
      ? Buffer.allocUnsafe(before.size) : null;
    let cursor = 0;
    while (cursor < before.size) {
      const target = source ?? buffer;
      const offset = source ? cursor : 0;
      const length = fs.readSync(fd, target, offset, Math.min(buffer.length, before.size - cursor), null);
      if (!length) throw new Error(`File changed during shared snapshot: ${file}`);
      digest.update(target.subarray(offset, offset + length));
      cursor += length;
    }
    const after = fs.fstatSync(fd);
    if (after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw new Error(`File changed during shared snapshot: ${file}`);
    if (indexed) recordSource?.(file, { stats: before, bytes: source });
    return digest.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
