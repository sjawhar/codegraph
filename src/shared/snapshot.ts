import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitDirectoryWarnings, sameGitListingWithoutDirectories, scanDirectory, tryGitFileListings, type OrderedSourceScan, type ScanSkipStats } from '../extraction';
import { isCodeGraphDataDir } from '../directory';
import { hasMpegTsExtension, isMpegTransportStream, MPEG_TS_SNIFF_BYTES } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES, readBoundedSourceFdSync, type BoundedSource } from '../file-limits';
import type { ManifestEvidence } from '../resolution/workspace-packages';
import { escapesRoot, isMissingPathError } from '../utils';
import { git } from './config';
import { SharedIndexError, type BaseManifest } from './store';

export type InputFile = readonly [path: string, digest: string];
export type InputDifference = readonly [path: string, digest: string | null];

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
  sourcePaths: readonly string[];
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

// Bind each reusable scan to the exact, immutable hash inputs that it scoped.
const sourceScans = new WeakMap<readonly InputFile[], OrderedSourceScan>();

export function authorizedSourceScan(root: string, inputs: readonly InputFile[]): OrderedSourceScan | undefined {
  const scan = sourceScans.get(inputs);
  return scan?.root === root ? scan : undefined;
}

export type BaseIndexedFile = BaseManifest['files'][number];

interface CheckoutBase {
  commit: string;
  inputs: readonly InputFile[];
  blobs: Record<string, string>;
  files: readonly BaseIndexedFile[];
}

export interface CheckoutDelta {
  snapshot: Snapshot;
  added: string[];
  changed: string[];
  deleted: string[];
  nonIndexed: string[];
  inputDifferences: InputDifference[];
}

export function compareSnapshot(root: string, base: CheckoutBase): CheckoutDelta {
  if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(base.commit)) {
    throw new SharedIndexError('incompatible', 'Invalid shared base commit');
  }

  const indexed = new Map<string, number>();
  // The production scanner launches Git itself. Keep even those child processes
  // offline; the protocol restriction also covers Git without lazy-fetch control.
  const noLazyFetch = process.env.GIT_NO_LAZY_FETCH;
  const allowProtocol = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_NO_LAZY_FETCH = '1';
  process.env.GIT_ALLOW_PROTOCOL = '';
  let current: Snapshot;
  let candidates: Map<string, boolean>;
  try {
    current = readSnapshot(root, indexed);
    candidates = trackedCandidates(root, base, current.blobs);
  } finally {
    if (noLazyFetch === undefined) delete process.env.GIT_NO_LAZY_FETCH;
    else process.env.GIT_NO_LAZY_FETCH = noLazyFetch;
    if (allowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = allowProtocol;
  }

  const before = new Map(base.inputs);
  const inputDifferences: InputDifference[] = [];
  // Git can miss files with racy stat data or assume-unchanged, and can report
  // index edits whose worktree bytes already match the base.
  for (const [file, digest] of current.inputs) {
    if (before.get(file) !== digest) {
      candidates.set(file, true);
      inputDifferences.push([file, digest]);
    }
    before.delete(file);
  }
  for (const file of before.keys()) {
    candidates.set(file, true);
    inputDifferences.push([file, null]);
  }

  const baseFiles = new Map<string, BaseIndexedFile>();
  for (const file of base.files) {
    baseFiles.set(file.path, file);
    if (!indexed.has(file.path) && !candidates.has(file.path)) candidates.set(file.path, false);
  }
  for (const file of indexed.keys()) {
    if (!baseFiles.has(file) && !candidates.has(file)) candidates.set(file, false);
  }

  const delta: CheckoutDelta = { snapshot: current, added: [], changed: [], deleted: [], nonIndexed: [], inputDifferences };
  for (const file of [...candidates.keys()].sort()) {
    const prior = baseFiles.get(file);
    const size = indexed.get(file);
    if (prior && size === undefined) delta.deleted.push(file);
    else if (!prior && size !== undefined) delta.added.push(file);
    else if (candidates.get(file)) {
      if (!prior) delta.nonIndexed.push(file);
      // Oversize source contributes only its size marker, not parser bytes.
      else if (size !== prior.size || size <= MAX_SOURCE_FILE_SIZE_BYTES) delta.changed.push(file);
    }
  }
  return delta;
}

function trackedCandidates(root: string, base: CheckoutBase, blobs: ReadonlyMap<string, string>): Map<string, boolean> {
  const candidates = new Map<string, boolean>();
  const type = git(root, ['cat-file', '--batch-check=%(objecttype)'], `${base.commit}\n`).trimEnd();
  if (type === `${base.commit} missing`) {
    for (const [file, oid] of Object.entries(base.blobs)) {
      if (blobs.get(file) !== oid) candidates.set(file, false);
    }
    for (const file of base.files) {
      if (blobs.get(file.path) !== (file.blob ?? undefined)) candidates.set(file.path, false);
    }
    return candidates;
  }
  if (type !== 'commit') throw new SharedIndexError('incompatible', 'Shared base object is not a commit');

  const output = git(root, [
    'diff', '--no-renames', '--name-status', '-z', '--no-ext-diff', '--no-textconv',
    '--no-color', '--ignore-submodules=all', base.commit, '--',
  ]);
  const columns = output.split('\0');
  if (columns.length % 2 !== 1 || columns.at(-1) !== '') throw new Error('Malformed Git name-status output');
  for (let i = 0; i < columns.length - 1; i += 2) {
    const status = columns[i];
    const file = columns[i + 1];
    if (!status || !/^[ADMTUXB]\d*$/.test(status) || !file) throw new Error('Malformed Git name-status record');
    candidates.set(file, false);
  }
  return candidates;
}

export function digestSnapshotFile(bytes: Uint8Array, indexed: boolean, link?: Uint8Array): string {
  return fileDigest(indexed, link).update(`file:${bytes.length}\0`).update(bytes).digest('hex');
}

export function snapshotFileDigest(root: string, file: string, indexed: boolean, expectedSize?: number): string {
  if (path.isAbsolute(file) || escapesRoot(path.normalize(file))) {
    throw new Error(`Path leaves the shared checkout: ${file}`);
  }
  return hashEntry(root, file, 'file', indexed, Buffer.allocUnsafe(SNAPSHOT_READ_SIZE), undefined, expectedSize);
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

// Unindexed Git inputs can change framework detection or resolution (e.g.
// package manifests). A source-only hash would miss those edits.
/** A read required by discovery before the snapshot knows which files it owns. */
type PriorTextRead = { path: string; bytes: Buffer | null };

type RecordSource = (file: string, source: BoundedSource) => void;

export function snapshot(root: string, priorTextRead?: PriorTextRead, recordSource?: RecordSource): Snapshot {
  return readSnapshot(root, undefined, priorTextRead, recordSource);
}

function readSnapshot(
  root: string, indexed?: Map<string, number>, priorTextRead?: PriorTextRead, recordSource?: RecordSource,
): Snapshot {
  const entries = new Map<string, string>();
  const blobs = new Map<string, string>();
  // When discovery cannot use the combined list, read each snapshot list
  // independently with the original Git options.
  const listings = tryGitFileListings(root);
  const staged = listings?.staged ?? git(root, ['ls-files', '--stage', '-z']).split('\0');
  const modeOffset = listings ? 2 : 0;
  let hasGitlink = false;
  for (const row of staged) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, oid, stage] = row.slice(modeOffset, tab).split(' ');
    const file = row.slice(tab + 1);
    if (tab < 0 || !file || !oid) throw new Error('Malformed Git index record in shared checkout');
    if (stage !== '0') throw new SharedIndexError('needs-rebase', `Unmerged path in shared checkout: ${file}`);
    if (mode === '160000') {
      hasGitlink = true;
      if (fs.existsSync(path.join(root, file, '.git'))) {
        throw new SharedIndexError('needs-rebase', `Initialized submodule in shared checkout: ${file}`);
      }
      entries.set(file, `gitlink:${oid}`);
    } else {
      entries.set(file, 'file');
      blobs.set(file, oid);
    }
  }
  const untracked = listings?.untracked ?? untrackedInputs(root);
  for (const file of untracked) {
    if (file && !file.endsWith('/') && !file.split('/').some(isCodeGraphDataDir)) entries.set(file, 'file');
  }
  const skipStats: ScanSkipStats | undefined = indexed && { unsupportedByExtension: new Map() };
  let manifestEvidence: ManifestEvidence | undefined;
  let incomplete: string | undefined;
  const sourcePaths = scanDirectory(root, undefined, skipStats, skipStats
    ? evidence => { manifestEvidence = evidence; }
    : undefined, relativePath => { incomplete ??= relativePath; },
    listings && { ...listings, staged: hasGitlink ? undefined : listings.staged });
  if (incomplete !== undefined) {
    throw new SharedIndexError('needs-rebase', `Cannot enumerate extraction inputs at ${incomplete}`);
  }
  const scope = new Set(sourcePaths);
  for (const file of scope) if (!entries.has(file)) entries.set(file, 'file');

  const buffer = Buffer.allocUnsafe(SNAPSHOT_READ_SIZE);
  const inputs: InputFile[] = [];
  const paths: string[] = [];
  for (const file of [...entries.keys()].sort()) {
    const kind = entries.get(file)!;
    const priorBytes = priorTextRead?.path === file ? priorTextRead.bytes : undefined;
    inputs.push([file, hashEntry(root, file, kind, scope.has(file), buffer, indexed, undefined, priorBytes, recordSource)]);
    if (kind === 'file') paths.push(file);
  }
  // A filesystem fallback has no Git evidence. Replay can still scan normally.
  if (skipStats && manifestEvidence) {
    for (const input of inputs) Object.freeze(input);
    Object.freeze(inputs);
    sourceScans.set(inputs, Object.freeze({ root, paths: Object.freeze(sourcePaths), skipStats, manifestEvidence }));
  }
  return { inputs, blobs, paths, sourcePaths };
}

function confirmSnapshotText(
  file: string, digest: string, priorBytes: Buffer | null | undefined, indexed: boolean, link?: Buffer, regular = false,
): string {
  if (priorBytes !== undefined &&
      (regular ? priorBytes === null || digestSnapshotFile(priorBytes, indexed, link) !== digest : priorBytes !== null)) {
    throw new Error(`Source input changed before parsing or resolution: ${file}`);
  }
  return digest;
}

function hashEntry(
  root: string, file: string, kind: string, indexed: boolean, buffer: Buffer, indexedFiles?: Map<string, number>,
  expectedSize?: number, priorBytes?: Buffer | null, recordSource?: RecordSource,
): string {
  if (kind !== 'file') {
    return confirmSnapshotText(file, fileDigest(indexed).update(`${kind}\0`).digest('hex'), priorBytes, indexed);
  }
  const filename = path.join(root, file);
  let sourcePath = filename;
  let link: Buffer | undefined;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink()) {
      link = fs.readlinkSync(filename, { encoding: 'buffer' });
      sourcePath = fs.realpathSync(filename);
      stat = fs.lstatSync(sourcePath);
      if (stat.isDirectory()) {
        const relative = path.relative(root, sourcePath);
        if (escapesRoot(relative) ||
            relative.split(path.sep).some((part) => part === '.git' || isCodeGraphDataDir(part))) {
          throw new SharedIndexError('needs-rebase', `Directory link leaves the shared input tree: ${file}`);
        }
        return confirmSnapshotText(file, fileDigest(indexed, link).update(`directory:${relative}\0`).digest('hex'), priorBytes, indexed, link);
      }
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return confirmSnapshotText(file, fileDigest(indexed, link).update('missing\0').digest('hex'), priorBytes, indexed, link);
  }
  const digest = fileDigest(indexed, link);
  if (stat.isDirectory()) return confirmSnapshotText(file, digest.update('directory\0').digest('hex'), priorBytes, indexed, link);
  if (!stat.isFile()) throw new Error(`Non-regular file in shared checkout: ${file}`);
  const fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev ||
        (expectedSize !== undefined && before.size !== expectedSize)) {
      throw new Error(`File changed during shared snapshot: ${file}`);
    }
    if (indexed && before.size <= MAX_SOURCE_FILE_SIZE_BYTES && (recordSource || before.size === 0)) {
      // The extractor reads through EOF even when a generated file reports zero bytes.
      const source = readBoundedSourceFdSync(fd);
      const after = fs.fstatSync(fd);
      if (after.ctimeMs !== before.ctimeMs || after.size !== before.size) {
        throw new Error(`File changed during shared snapshot: ${file}`);
      }
      if (source.bytes === null) {
        digest.update(`file:${before.size}\0oversize-content:${source.stats.size}\0`);
      } else {
        digest.update(`file:${source.bytes.length}\0`).update(source.bytes);
      }
      if (!source.bytes || !hasMpegTsExtension(file) || !isMpegTransportStream(source.bytes.subarray(0, MPEG_TS_SNIFF_BYTES))) {
        indexedFiles?.set(file, source.stats.size);
      }
      recordSource?.(file, source);
      return confirmSnapshotText(file, digest.digest('hex'), priorBytes, indexed, link, true);
    }
    digest.update(`file:${before.size}\0`);
    let cursor = 0;
    let skipped = false;
    while (cursor < before.size) {
      const length = Math.min(buffer.length, before.size - cursor);
      let filled = 0;
      while (filled < length) {
        const read = fs.readSync(fd, buffer, filled, length - filled, null);
        if (!read) throw new Error(`File changed during shared snapshot: ${file}`);
        filled += read;
      }
      if (!cursor && indexedFiles && indexed && before.size <= MAX_SOURCE_FILE_SIZE_BYTES && hasMpegTsExtension(file)) {
        skipped = isMpegTransportStream(buffer.subarray(0, Math.min(length, MPEG_TS_SNIFF_BYTES)));
      }
      digest.update(buffer.subarray(0, length));
      cursor += length;
    }
    const after = fs.fstatSync(fd);
    if (after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw new Error(`File changed during shared snapshot: ${file}`);
    if (indexed && !skipped) indexedFiles?.set(file, before.size);
    if (indexed) recordSource?.(file, { stats: before, bytes: null });
    return confirmSnapshotText(file, digest.digest('hex'), priorBytes, indexed, link, true);
  } finally {
    fs.closeSync(fd);
  }
}
