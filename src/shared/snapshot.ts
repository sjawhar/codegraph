import { spawnSync } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { incompleteGitListingWarning, scanDirectory, tryGitFileListings, type OrderedSourceScan, type ScanSkipStats } from '../extraction';
import { isCodeGraphDataDir } from '../directory';
import { hasMpegTsExtension, isMpegTransportStream, MPEG_TS_SNIFF_BYTES } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import type { ManifestEvidence } from '../resolution/workspace-packages';
import { escapesRoot, isMissingPathError } from '../utils';
import { git } from './config';
import { RetryOrRefuse } from './replay-refusals';
import { SharedIndexError, type BaseManifest } from './store';

export type InputFile = readonly [path: string, digest: string];
export type InputDifference = readonly [path: string, digest: string | null];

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

export interface Snapshot {
  inputs: InputFile[];
  blobs: Map<string, string>;
  paths: string[];
  sourcePaths: readonly string[];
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
  indexedSizes: ReadonlyMap<string, number>;
  added: string[];
  changed: string[];
  deleted: string[];
  nonIndexed: string[];
  inputDifferences: InputDifference[];
}

export function compareSnapshot(
  root: string, base: CheckoutBase, source: 'checkout' | 'commit' = 'checkout', priorTextRead?: PriorTextRead,
): CheckoutDelta {
  if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(base.commit)) {
    throw new SharedIndexError('incompatible', 'Invalid shared base commit');
  }

  const indexed = new Map<string, number>();
  const [current, candidates] = withoutGitFetch(() => {
    const current = readSnapshot(root, indexed, source, priorTextRead);
    return [current, trackedCandidates(root, base, current.blobs)] as const;
  });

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

  const delta: CheckoutDelta = {
    snapshot: current, indexedSizes: indexed, added: [], changed: [], deleted: [], nonIndexed: [], inputDifferences,
  };
  for (const file of [...candidates.keys()].sort()) {
    const prior = baseFiles.get(file);
    const size = indexed.get(file);
    if (prior && size === undefined) delta.deleted.push(file);
    else if (!prior && size !== undefined) delta.added.push(file);
    else if (candidates.get(file)) {
      if (!prior) delta.nonIndexed.push(file);
      // An oversized file's row holds only its size, but a resolver can read
      // its bytes (Go's unread-file witness), so a same-size rewrite is a change.
      else delta.changed.push(file);
    }
  }
  return delta;
}

export function withoutGitFetch<T>(operation: () => T): T {
  // The protocol restriction also covers Git without lazy-fetch control.
  const noLazyFetch = process.env.GIT_NO_LAZY_FETCH;
  const allowProtocol = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_NO_LAZY_FETCH = '1';
  process.env.GIT_ALLOW_PROTOCOL = '';
  try {
    return operation();
  } finally {
    if (noLazyFetch === undefined) delete process.env.GIT_NO_LAZY_FETCH;
    else process.env.GIT_NO_LAZY_FETCH = noLazyFetch;
    if (allowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = allowProtocol;
  }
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
      // Ruling 136 §5: the checkout changed during the sync, which refuses and publishes nothing.
      throw Object.assign(new RetryOrRefuse('checkout-changed-during-sync'),
        { cause: new Error(`Source input changed before parsing or resolution: ${file}`) });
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
type PriorTextRead = { path: string; bytes: Buffer | null; confirmAbsent: () => boolean };

export function snapshot(root: string, source: 'checkout' | 'commit' = 'checkout', priorTextRead?: PriorTextRead): Snapshot {
  return readSnapshot(root, undefined, source, priorTextRead);
}

function untrackedInputs(root: string): string[] {
  const args = ['--no-optional-locks', '-C', root, 'ls-files', '--others', '--exclude-standard', '-z'];
  const listing = spawnSync('git', args, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (listing.error) throw listing.error;
  const warning = incompleteGitListingWarning(listing.stderr);
  if (listing.status !== 0 || warning) {
    const detail = warning || listing.stderr.trim() || `Git exit ${listing.status}`;
    throw new SharedIndexError('needs-rebase', `Cannot enumerate extraction inputs: ${detail}`);
  }
  return listing.stdout.split('\0');
}

function readSnapshot(
  root: string, indexed: Map<string, number> | undefined, source: 'checkout' | 'commit', priorTextRead?: PriorTextRead,
): Snapshot {
  const entries = new Map<string, string>();
  const blobs = new Map<string, string>();
  const links: string[] = [];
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
      if (mode === '120000') links.push(file);
    }
  }
  const commit = source === 'commit' ? { root: fs.realpathSync(root), blobs } : undefined;
  if (commit) {
    for (const file of links) {
      try { commitSourcePath(commit.root, file, commit.blobs); }
      catch (error) { if (!isMissingPathError(error)) throw error; }
    }
  } else {
    const untracked = listings?.untracked ?? untrackedInputs(root);
    for (const file of untracked) {
      if (file && !file.endsWith('/') && !file.split('/').some(isCodeGraphDataDir)) entries.set(file, 'file');
    }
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
  for (const file of scope) {
    if (entries.has(file)) continue;
    if (commit) throw new Error(`Base source is outside the committed file set: ${file}`);
    entries.set(file, 'file');
  }
  if (priorTextRead && !entries.has(priorTextRead.path) &&
      (priorTextRead.bytes !== null || !priorTextRead.confirmAbsent())) {
    // The same concurrent change as verifySourceReads (ruling 136 §5).
    throw Object.assign(new RetryOrRefuse('checkout-changed-during-sync'),
      { cause: new Error(`Source input changed before parsing or resolution: ${priorTextRead.path}`) });
  }

  const buffer = Buffer.allocUnsafe(SNAPSHOT_READ_SIZE);
  const inputs: InputFile[] = [];
  const paths: string[] = [];
  for (const file of [...entries.keys()].sort()) {
    const kind = entries.get(file)!;
    const priorBytes = priorTextRead?.path === file ? priorTextRead.bytes : undefined;
    inputs.push([file, hashEntry(root, file, kind, scope.has(file), buffer, indexed, undefined, commit, priorBytes)]);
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
    // The same concurrent change as verifySourceReads (ruling 136 §5).
    throw Object.assign(new RetryOrRefuse('checkout-changed-during-sync'),
      { cause: new Error(`Source input changed before parsing or resolution: ${file}`) });
  }
  return digest;
}

function commitSourcePath(root: string, file: string, blobs: ReadonlyMap<string, string>): string {
  const resolved = fs.realpathSync(path.join(root, file));
  const relative = path.relative(root, resolved);
  if (escapesRoot(relative)) throw new Error(`Base source link points outside the checkout: ${file}`);
  if (fs.statSync(resolved).isFile() && !blobs.has(relative.split(path.sep).join('/'))) {
    throw new Error(`Base source link points to an untracked file: ${file}`);
  }
  return resolved;
}

function hashEntry(
  root: string, file: string, kind: string, indexed: boolean, buffer: Buffer, indexedFiles?: Map<string, number>,
  expectedSize?: number, commit?: { root: string; blobs: ReadonlyMap<string, string> }, priorBytes?: Buffer | null,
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
      sourcePath = commit ? commitSourcePath(commit.root, file, commit.blobs) : fs.realpathSync(filename);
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
    return confirmSnapshotText(file, digest.digest('hex'), priorBytes, indexed, link, true);
  } finally {
    fs.closeSync(fd);
  }
}
