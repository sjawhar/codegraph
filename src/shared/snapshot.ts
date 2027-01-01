import { spawnSync } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { incompleteGitListingWarning, scanDirectory, tryGitFileListings, type OrderedSourceScan, type ScanSkipStats } from '../extraction';
import { isCodeGraphDataDir } from '../directory';
import { hasMpegTsExtension, isMpegTransportStream, MPEG_TS_SNIFF_BYTES } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { loadIncludeIgnoredPatterns, loadIncludePatterns } from '../project-config';
import type { ManifestEvidence } from '../resolution/workspace-packages';
import { escapesRoot, isMissingPathError } from '../utils';
import { git } from './config';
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
  changedSinceRead?: () => string | undefined;
}

// Bind each reusable scan to the exact, immutable hash inputs that it scoped.
const sourceScans = new WeakMap<readonly InputFile[], OrderedSourceScan>();

type PathStamp = readonly [dev: number, ino: number, mode: number, size: number, mtimeMs: number, ctimeMs: number];

function pathStamp(stat: fs.Stats | undefined): PathStamp | undefined {
  // A directory input contributes its kind (or its link target), not its
  // children's metadata. Keep its identity without rejecting ignored writes.
  if (stat?.isDirectory()) return [stat.dev, stat.ino, fs.constants.S_IFDIR, 0, 0, 0];
  return stat && [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs];
}

function stampsDiffer(current: PathStamp | undefined, previous: PathStamp | undefined): boolean {
  return current && previous ? current.some((value, index) => value !== previous[index]) : current !== previous;
}

class SnapshotChanges {
  private readonly paths = new Map<string, { file: string; stamp: PathStamp | undefined }>();
  private readonly links = new Map<string, { file: string; stamp: PathStamp | undefined }>();

  record(filename: string, file: string, stat: fs.Stats | undefined, followsLink = false): void {
    const records = followsLink ? this.links : this.paths;
    if (!records.has(filename)) records.set(filename, { file, stamp: pathStamp(stat) });
  }

  changedPath(): string | undefined {
    for (const [records, stat] of [[this.paths, fs.lstatSync], [this.links, fs.statSync]] as const) {
      for (const [filename, expected] of records) {
        const current = pathStamp(stat(filename, { throwIfNoEntry: false }));
        if (stampsDiffer(current, expected.stamp)) return expected.file;
      }
    }
    return undefined;
  }
}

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
    current = readSnapshot(root, indexed, undefined, true);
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

export function snapshot(root: string, priorTextRead?: PriorTextRead, options?: { trackChanges: boolean }): Snapshot {
  return readSnapshot(root, undefined, priorTextRead, options?.trackChanges);
}

function untrackedInputs(root: string): string[] {
  const args = ['--no-optional-locks', '-C', root, 'ls-files', '--others', '--exclude-standard', '-z'];
  const listing = spawnSync('git', args, {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (listing.error) throw listing.error;
  const warning = incompleteGitListingWarning(listing.stderr);
  if (listing.status !== 0 || warning) {
    const detail = warning || listing.stderr.trim() || `Git exit ${listing.status}`;
    throw new SharedIndexError('needs-rebase', `Cannot enumerate extraction inputs: ${detail}`);
  }
  if (listing.stdout && !listing.stdout.endsWith('\0')) throw new Error('Malformed Git untracked listing');
  return listing.stdout.split('\0');
}

function isUntrackedFile(file: string): boolean {
  return file !== '' && !file.endsWith('/') && !file.split('/').some(isCodeGraphDataDir);
}

function firstDifferentPath(previous: readonly string[], current: readonly string[]): string | undefined {
  for (let i = 0; i < Math.max(previous.length, current.length); i++) {
    const before = previous[i];
    const after = current[i];
    if (before !== after) return after !== undefined && !previous.includes(after) ? after : before;
  }
  return undefined;
}

function readSnapshot(root: string, indexed?: Map<string, number>, priorTextRead?: PriorTextRead, trackChanges = false): Snapshot {
  const changes = trackChanges ? new SnapshotChanges() : undefined;
  const gitIndex = changes && path.resolve(root, git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trimEnd());
  const indexStamp = gitIndex ? pathStamp(fs.lstatSync(gitIndex, { throwIfNoEntry: false })) : undefined;
  changes?.record(root, '.', fs.lstatSync(root));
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
  const untrackedFiles = untracked.filter(isUntrackedFile);
  for (const file of untrackedFiles) entries.set(file, 'file');
  const skipStats: ScanSkipStats | undefined = indexed && { unsupportedByExtension: new Map() };
  let manifestEvidence: ManifestEvidence | undefined;
  let incomplete: string | undefined;
  const scanListings = listings && { ...listings, staged: hasGitlink ? undefined : listings.staged };
  const sourcePaths = scanDirectory(root, undefined, skipStats, skipStats
    ? evidence => { manifestEvidence = evidence; }
    : undefined, relativePath => { incomplete ??= relativePath; },
    scanListings);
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
    inputs.push([file, hashEntry(root, file, kind, scope.has(file), buffer, indexed, undefined, priorBytes, changes)]);
    if (kind === 'file') paths.push(file);
  }
  // A filesystem fallback has no Git evidence. Replay can still scan normally.
  if (skipStats && manifestEvidence) {
    for (const input of inputs) Object.freeze(input);
    Object.freeze(inputs);
    sourceScans.set(inputs, Object.freeze({ root, paths: Object.freeze(sourcePaths), skipStats, manifestEvidence }));
  }
  const result = { inputs, blobs, paths, sourcePaths };
  if (!changes || !gitIndex) return result;
  // Git emits embedded repositories as opaque directory entries. Explicit
  // source includes can also admit files that the root listing never emits.
  const canExpandScope = hasGitlink || untracked.some(file => file.endsWith('/')) ||
    loadIncludePatterns(root).length > 0 || loadIncludeIgnoredPatterns(root).length > 0;
  return {
    ...result,
    changedSinceRead() {
      // A directory with no listed children leaves no census record. Also, a
      // file can arrive after Git listed its parent but before we hashed inputs.
      // Relist once, with the same excludes and NUL-delimited paths, before
      // rechecking the identities of the files and the Git index.
      const listed = untrackedInputs(root);
      const untrackedChange = firstDifferentPath(untrackedFiles, listed.filter(isUntrackedFile));
      let scopeChange: string | undefined;
      if (untrackedChange === undefined && (canExpandScope || listed.some(file => file.endsWith('/')))) {
        let incompleteScope: string | undefined;
        const currentScope = scanDirectory(root, undefined, undefined, undefined,
          relativePath => { incompleteScope ??= relativePath; },
          scanListings && { ...scanListings, untracked: listed });
        if (incompleteScope !== undefined) {
          throw new SharedIndexError('needs-rebase', `Cannot enumerate extraction inputs at ${incompleteScope}`);
        }
        scopeChange = firstDifferentPath(sourcePaths, currentScope);
      }
      const changed = changes.changedPath();
      if (changed !== undefined) return changed;
      const currentStamp = pathStamp(fs.lstatSync(gitIndex, { throwIfNoEntry: false }));
      if (stampsDiffer(currentStamp, indexStamp)) {
        // Git may refresh cached stat data without changing any staged path.
        // Only reread the staged records when the index file itself changed.
        const args = listings ? ['ls-files', '--stage', '-t', '-z'] : ['ls-files', '--stage', '-z'];
        const original = listings ? `${staged.join('\0')}${staged.length ? '\0' : ''}` : staged.join('\0');
        if (git(root, args) !== original) return 'Git index';
      }
      return untrackedChange ?? scopeChange;
    },
  };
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
  expectedSize?: number, priorBytes?: Buffer | null, changes?: SnapshotChanges,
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
      changes?.record(filename, file, stat);
      link = fs.readlinkSync(filename, { encoding: 'buffer' });
      sourcePath = fs.realpathSync(filename);
      stat = fs.lstatSync(sourcePath);
      if (stat.isDirectory()) {
        changes?.record(filename, file, stat, true);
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
    changes?.record(filename, file, undefined, link !== undefined);
    return confirmSnapshotText(file, fileDigest(indexed, link).update('missing\0').digest('hex'), priorBytes, indexed, link);
  }
  const digest = fileDigest(indexed, link);
  if (stat.isDirectory()) {
    changes?.record(filename, file, stat);
    return confirmSnapshotText(file, digest.update('directory\0').digest('hex'), priorBytes, indexed, link);
  }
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
    changes?.record(filename, file, after, link !== undefined);
    if (indexed && !skipped) indexedFiles?.set(file, before.size);
    return confirmSnapshotText(file, digest.digest('hex'), priorBytes, indexed, link, true);
  } finally {
    fs.closeSync(fd);
  }
}
