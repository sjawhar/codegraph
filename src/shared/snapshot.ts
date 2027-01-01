import { createHash, type Hash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scanDirectory } from '../extraction';
import { isCodeGraphDataDir } from '../directory';
import { git } from './config';
import { escapesRoot, isMissingPathError } from '../utils';
import { SharedIndexError } from './errors';

export type InputFile = [path: string, digest: string];

export function firstDifferentInput(base: readonly InputFile[], checkout: readonly InputFile[]): string | undefined {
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

export function sameSourceOrder(base: readonly string[], checkout: readonly string[]): boolean {
  return base.length === checkout.length && base.every((file, index) => file === checkout[index]);
}

export interface Snapshot {
  inputs: InputFile[];
  blobs: Map<string, string>;
  sourcePaths: string[];
}

// Unindexed Git inputs can change framework detection or resolution (e.g.
// package manifests). A source-only hash would miss those edits.
export function snapshot(root: string): Snapshot {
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
  for (const file of git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (file && !file.endsWith('/') && !file.split('/').some(isCodeGraphDataDir)) entries.set(file, 'file');
  }
  const sourcePaths = scanDirectory(root);
  const scope = new Set(sourcePaths);
  for (const file of scope) if (!entries.has(file)) entries.set(file, 'file');

  const buffer = Buffer.allocUnsafe(128 * 1024);
  const inputs: InputFile[] = [];
  for (const file of [...entries.keys()].sort()) {
    const kind = entries.get(file)!;
    inputs.push([file, hashEntry(root, file, kind, scope.has(file), buffer)]);
  }
  return { inputs, blobs, sourcePaths };
}

export function digestSnapshotFile(bytes: Uint8Array, indexed: boolean, link?: Uint8Array): string {
  return fileDigest(indexed, link).update(`file:${bytes.length}\0`).update(bytes).digest('hex');
}

export function snapshotFileDigest(root: string, file: string, indexed: boolean, expectedSize?: number): string {
  if (path.isAbsolute(file) || escapesRoot(path.normalize(file))) {
    throw new Error(`Path leaves the shared checkout: ${file}`);
  }
  return hashEntry(root, file, 'file', indexed, Buffer.allocUnsafe(SNAPSHOT_READ_SIZE), expectedSize);
}

export function admitSourceReads(root: string, inputs: readonly InputFile[]) {
  return verifySourceReads(root, new Map(inputs));
}

export function verifySourceReads(root: string, admitted: ReadonlyMap<string, string>) {
  return (file: string, bytes: Buffer | null, indexed?: boolean, expectedSize?: number): boolean => {
    const expected = admitted.get(file);
    if (expected === undefined && indexed === undefined) return false;
    const absolute = path.join(root, file);
    const stat = fs.lstatSync(absolute);
    const target = stat.isSymbolicLink() ? fs.readlinkSync(absolute, { encoding: 'buffer' }) : undefined;
    const flags = indexed === undefined ? [true, false] : [indexed];
    if (!flags.some((inScope) => expected === (bytes === null
      ? snapshotFileDigest(root, file, inScope, expectedSize)
      : digestSnapshotFile(bytes, inScope, target)))) {
      throw new Error(`Source input changed before parsing or resolution: ${file}`);
    }
    return true;
  };
}

function fileDigest(indexed: boolean, link?: Uint8Array): Hash {
  const digest = createHash('sha256').update(indexed ? 'indexed\0' : 'not-indexed\0');
  if (link !== undefined) digest.update('link\0').update(link).update('\0');
  return digest;
}

const SNAPSHOT_READ_SIZE = 128 * 1024;

function changedDuringSnapshot(file: string): SharedIndexError {
  return new SharedIndexError('needs-rebase', `File changed during shared snapshot: ${file}`);
}

function hashEntry(root: string, file: string, kind: string, indexed: boolean, buffer: Buffer, expectedSize?: number): string {
  let digest = fileDigest(indexed);
  if (kind !== 'file') return digest.update(`${kind}\0`).digest('hex');
  const filename = path.join(root, file);
  let sourcePath = filename;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink()) {
      digest = fileDigest(indexed, fs.readlinkSync(filename, { encoding: 'buffer' }));
      sourcePath = fs.realpathSync(filename);
      stat = fs.lstatSync(sourcePath);
      if (stat.isDirectory()) {
        const relative = path.relative(root, sourcePath);
        if (escapesRoot(relative) ||
            relative.split(path.sep).some((part) => part === '.git' || isCodeGraphDataDir(part))) {
          throw new SharedIndexError('needs-rebase', `Directory link leaves the shared input tree: ${file}`);
        }
        return digest.update(`directory:${relative}\0`).digest('hex');
      }
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return digest.update('missing\0').digest('hex');
  }
  if (!stat.isFile()) throw new SharedIndexError('needs-rebase', `Non-regular file in shared checkout: ${file}`);
  let fd: number;
  try {
    fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (isMissingPathError(error) || (error as NodeJS.ErrnoException | null)?.code === 'ELOOP') {
      throw changedDuringSnapshot(file);
    }
    throw error;
  }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev || (expectedSize !== undefined && before.size !== expectedSize)) {
      throw changedDuringSnapshot(file);
    }
    digest.update(`file:${before.size}\0`);
    let cursor = 0;
    while (cursor < before.size) {
      const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - cursor), null);
      if (!length) throw changedDuringSnapshot(file);
      digest.update(buffer.subarray(0, length));
      cursor += length;
    }
    const after = fs.fstatSync(fd);
    if (after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw changedDuringSnapshot(file);
    return digest.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
