import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectLanguage, hasMpegTsExtension, languageNeedsSource } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp } from '../file-limits';
import { loadExtensionOverrides } from '../project-config';
import type { Language } from '../types';
import { isMissingPathError } from '../utils';
import type { RetirementRecord, RetirementSnapshot } from './retirement-content';
import { readNativeGitScope, type NativeGitScope, type NativeRetirementView } from './retirement-native-git';
import {
  isSandboxOnlyPath, needsSandboxView, scanNativeRetirementScope, type NativeRetirementScope, type NativeScopeView,
} from './retirement-native-scope';
import { readRetirementContent } from './retirement-sparse-source';
import {
  O_PATH, openPayloadAt, openScopeAt, openSourceAt, openTrackedSourceLinkAt, openWalkedSourceAt, readWithRetirementClock,
  readWithSourceWitness, RETIREMENT_TIMESTAMP_GRANULARITY_NS, retirementClockNs, retirementCtimeSettled, retirementReadWasStable,
  sourceMountId, sourceVersion, type RetirementReadMode, type SourceVersion,
} from './source-witness-linux';

/** Whose view the reader reads: the gVisor sandbox's, the caller's own native kernel's, or another pod's ext4 claim. */
export type RetirementRoute = 'sandbox' | 'microvm' | 'native-runc';

/** One path a native first pass proved; the owner sends it back unchanged with the final pass. */
export interface RetirementPassRecord {
  path: string;
  version: string;
  language: string;
  link?: { key: string; text: string };
  readStartNs: string;
  stable: boolean;
}

/**
 * The census of a native first pass that needs the sandbox; the owner sends it
 * back unchanged with the final pass. `digest` is `forcedCensusDigest` of the
 * entries only the sandbox can read, and `startNs` is the retirement clock
 * read just before that digest, so it is no later than any record's read.
 */
export interface RetirementCensus {
  digest: string;
  startNs: string;
}

/** The base and overlay a reader checked. S7 compares it across the readers of one retirement. */
export interface RetirementPublication {
  baseGeneration: string;
  overlayRevision: number;
  overlayDigest: string;
  scopeDigest: string;
}

function sortedBytewise(paths: Iterable<string>): Buffer[] {
  return [...paths].map(name => Buffer.from(name)).sort(Buffer.compare);
}

/** SHA-256 of the paths in UTF-8 byte order, each followed by one NUL byte. */
export function retirementScopeDigest(paths: Iterable<string>): string {
  const hash = createHash('sha256');
  for (const name of sortedBytewise(paths)) hash.update(name).update(Buffer.from([0]));
  return hash.digest('hex');
}

export function retirementPublication(baseGeneration: string, snapshot: RetirementSnapshot): RetirementPublication {
  const byPath = new Map(snapshot.records.map(row => [row.path, row]));
  const rows = sortedBytewise(byPath.keys()).map(name => byPath.get(name.toString())!);
  // Equality is the only use of this digest, so any canonical form both readers share will do.
  const canonical = JSON.stringify([snapshot.publicationRevision, snapshot.gitIgnoreScope ?? null,
    rows.map(row => [row.path, row.kind, row.size, row.value, row.language, row.contentHash])]);
  return {
    baseGeneration,
    overlayRevision: snapshot.publicationRevision,
    overlayDigest: createHash('sha256').update(canonical).digest('hex'),
    scopeDigest: retirementScopeDigest(snapshot.records.map(row => row.path)),
  };
}

interface SourcePath {
  name: string;
  language: Language;
  needsText: boolean;
  expected: RetirementRecord;
  link?: SourceLinkVersion;
  /** The walk receipt of a path that only the kernel-like walk reaches. */
  walk?: string;
}

interface SourceGroup {
  version: SourceVersion;
  sources: [SourcePath, ...SourcePath[]];
}

interface SourceLinkVersion {
  key: string;
  text: Buffer;
}

interface OpenedSource {
  fd: number;
  version: SourceVersion;
  link?: SourceLinkVersion;
  walk?: { receipt: string; parentFd: number; name: string };
}

/** `never` keeps to the confined walk; `fallback` follows a link or mount it refuses; `only` re-walks a walked path. */
type WalkPolicy = 'never' | 'fallback' | 'only';

function openSourcePath(view: NativeRetirementView, filename: string, trackedLink: boolean, walk: WalkPolicy): OpenedSource {
  if (walk !== 'only') {
    try {
      const link = trackedLink ? openTrackedSourceLinkAt(view.rootFd, filename) : undefined;
      const fd = link?.fd ?? openSourceAt(view.rootFd, filename, O_PATH);
      try {
        const version = sourceVersion(fd);
        if (!version || version.mountId !== view.mountId) throw new Error('Cannot identify the indexed source');
        return { fd, version, link: link && { key: link.linkVersion.key, text: link.linkText } };
      } catch (error) {
        fs.closeSync(fd);
        throw error;
      }
    } catch (error) {
      if (walk === 'never' || !needsSandboxView(error)) throw error;
    }
  }
  const walked = openWalkedSourceAt(view.rootFd, filename);
  const version = sourceVersion(walked.fd);
  if (!version) {
    fs.closeSync(walked.fd);
    fs.closeSync(walked.parentFd);
    throw new Error('Cannot identify the walked source');
  }
  return { fd: walked.fd, version, walk: { receipt: walked.receipt, parentFd: walked.parentFd, name: walked.name } };
}

function closeSource(opened: OpenedSource): void {
  fs.closeSync(opened.fd);
  if (opened.walk) fs.closeSync(opened.walk.parentFd);
}

function pathVersion(view: NativeRetirementView, filename: string, trackedLink: boolean, walk: WalkPolicy) {
  const opened = openSourcePath(view, filename, trackedLink, walk);
  closeSource(opened);
  return { version: opened.version, link: opened.link, walk: opened.walk?.receipt };
}

function sameLink(expected: SourceLinkVersion | undefined, current: SourceLinkVersion | undefined): boolean {
  return expected === undefined ? current === undefined :
    current !== undefined && expected.key === current.key && expected.text.equals(current.text);
}

function readGroup(group: SourceGroup, view: NativeRetirementView, readMode: RetirementReadMode) {
  const first = group.sources[0];
  const opened = openSourcePath(view, first.name, first.link !== undefined, first.walk === undefined ? 'never' : 'only');
  try {
    if (opened.version.key !== group.version.key || opened.version.size > MAX_SOURCE_FILE_SIZE_BYTES ||
        !sameLink(first.link, opened.link) || opened.walk?.receipt !== first.walk) {
      throw new Error('Source entry changed before opening its payload');
    }
    // A walked entry is opened by name in its held parent. A confined entry
    // is reopened through procfs, so its checkout name is not resolved again.
    const fd = opened.walk
      ? openPayloadAt(opened.walk.parentFd, opened.walk.name)
      : fs.openSync(`/proc/self/fd/${opened.fd}`, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stats = fs.fstatSync(fd, { bigint: true });
      if (!stats.isFile() || stats.size > MAX_SOURCE_FILE_SIZE_BYTES) throw new Error('Unsupported opened retirement source');
      const sniff = group.sources.some(({ name }) => hasMpegTsExtension(name));
      const needsText = group.sources.some(source => source.needsText);
      // A walk can end on any mount the reader's kernel shows; only fd 3's own mount is qualified for extents.
      const mode = opened.walk ? 'dense' : readMode;
      const observe = () => {
        const version = sourceVersion(fd);
        if (!version || version.key !== group.version.key) {
          throw new Error('Cannot identify the source descriptor before reading');
        }
        const result = readRetirementContent(fd, Number(version.size), sniff, needsText, mode);
        if (sourceVersion(fd)?.key !== version.key) throw new Error('Source descriptor changed during retirement verification');
        return { ...result, version };
      };
      const observed = mode === 'extents' ? readWithSourceWitness(fd, observe) : readWithRetirementClock(observe);
      return {
        ...observed.value,
        readStartNs: observed.witness?.startRealtimeNs ?? 0n,
        stable: retirementReadWasStable(observed.value.version, observed.witness),
      };
    } finally { fs.closeSync(fd); }
  } finally { closeSource(opened); }
}

/**
 * Compare one group with its snapshot rows. Without `requireStable`, a racy
 * read still compares its bytes; the caller records it for a later reread.
 */
function checkGroup(
  group: SourceGroup, view: NativeRetirementView, readMode: RetirementReadMode, overrides: Record<string, Language>,
  exists: (file: string) => boolean, requireStable: boolean, mismatched: Set<string>, unreadable: Set<string>,
): { readStartNs: bigint; stable: boolean } | undefined {
  try {
    const size = Number(group.version.size);
    if (group.version.size > MAX_SOURCE_FILE_SIZE_BYTES) {
      // The stamp depends on the size alone, which the held descriptor gives without opening the payload.
      const stamp = oversizeStamp(size);
      for (const { name, expected: row, language } of group.sources) {
        if (row.kind !== 'oversize' || row.size !== size || row.value !== stamp || row.language !== language) mismatched.add(name);
      }
      return { readStartNs: retirementClockNs(), stable: true };
    }
    const read = readGroup(group, view, readMode);
    for (const { name, expected: row, needsText, language } of group.sources) {
      const excluded = read.transportStream && hasMpegTsExtension(name);
      const matches = row.size === size && (excluded
        ? row.kind === 'excluded' && row.value === 'mpeg-ts'
        : row.kind === 'text' && row.value === read.canonicalDigest);
      if (!matches) {
        mismatched.add(name);
      } else if ((requireStable && !read.stable) || (!excluded && needsText && read.sourceText === undefined)) {
        unreadable.add(name);
      } else if (!excluded) {
        const detected = needsText ? detectLanguage(name, read.sourceText, overrides, exists) : language;
        if (row.language !== detected) mismatched.add(name);
      }
    }
    return { readStartNs: read.readStartNs, stable: read.stable };
  } catch {
    for (const { name } of group.sources) unreadable.add(name);
    return undefined;
  }
}

/**
 * Report candidates no snapshot row claimed. A native reader leaves what it
 * cannot reach to the sandbox; a filtered reader leaves ordinary candidates
 * to the native reader and reports only what its own view adds.
 */
function recordUnindexedPaths(
  view: NativeRetirementView, scope: NativeRetirementScope, scopeView: NativeScopeView, filtered: boolean,
  present: Set<string>, unreadable: Set<string>, forced: string[],
): void {
  const native = scopeView.kind === 'native';
  for (const name of scope.candidates.keys()) {
    const tracked = scope.trackedLinks.has(name);
    try {
      if (filtered && !scope.viewOnly.has(name)) {
        try {
          closeSource(openSourcePath(view, name, tracked, 'never'));
          continue;
        } catch (error) {
          // A file mounted over this entry is this view's own.
          if (!needsSandboxView(error)) throw error;
        }
      }
      closeSource(openSourcePath(view, name, tracked, native ? 'never' : 'fallback'));
      present.add(name);
    } catch (error) {
      if (native && needsSandboxView(error)) forced.push(name);
      else if (!isMissingPathError(error)) unreadable.add(name);
    }
  }
}

interface Discovery {
  groups: SourceGroup[];
  /** Snapshot paths only the sandbox can read. */
  sandboxOnly: Set<string>;
  /** Census entries the native reader cannot resolve that are no snapshot path. */
  forced: string[];
  mismatched: Set<string>;
  unreadable: Set<string>;
}

function discover(
  expected: RetirementSnapshot, view: NativeRetirementView, scope: NativeRetirementScope, scopeView: NativeScopeView,
  overrides: Record<string, Language>, filter: ReadonlySet<string> | undefined,
): Discovery {
  const native = scopeView.kind === 'native';
  const mismatched = new Set<string>();
  const unreadable = new Set<string>();
  const sandboxOnly = new Set<string>();
  const groups = new Map<string, SourceGroup>();
  for (const row of expected.records) {
    const name = row.path;
    const language = scope.candidates.get(name);
    scope.candidates.delete(name);
    if (filter && !filter.has(name)) continue;
    if (isSandboxOnlyPath(scope, scopeView, name)) {
      sandboxOnly.add(name);
      continue;
    }
    if (language === undefined) {
      mismatched.add(name);
      continue;
    }
    try {
      const { version, link, walk } = pathVersion(view, name, scope.trackedLinks.has(name), native ? 'never' : 'fallback');
      const entry = {
        name, language, link, walk, needsText: row.kind === 'text' && languageNeedsSource(name, language, overrides), expected: row,
      };
      // Walked paths can reach other file systems, where an inode alone names nothing.
      const key = walk === undefined ? `confined:${version.inode}` : `walked:${version.key.split(':', 4).join(':')}`;
      const group = groups.get(key);
      if (group) {
        if (group.version.key !== version.key) throw new Error('Source alias changed during discovery');
        group.sources.push(entry);
      } else {
        groups.set(key, { version, sources: [entry] });
      }
    } catch (error) {
      if (native && needsSandboxView(error)) sandboxOnly.add(name);
      else (isMissingPathError(error) ? mismatched : unreadable).add(name);
    }
  }
  const manifest = new Set(expected.records.map(row => row.path));
  const forced = [...scope.sandboxOnly].filter(name => !manifest.has(name));
  recordUnindexedPaths(view, scope, scopeView, filter !== undefined, mismatched, unreadable, forced);
  const ordered = [...groups.values()].sort((a, b) =>
    path.dirname(a.sources[0].name).localeCompare(path.dirname(b.sources[0].name)) ||
    (a.version.inode < b.version.inode ? -1 : a.version.inode > b.version.inode ? 1 : 0));
  return { groups: ordered, sandboxOnly, forced, mismatched, unreadable };
}

export interface NativeRetirementResult {
  contentCheck: 'match' | 'mismatch' | 'unknown' | 'sandbox-required';
  mismatched: string[];
  unreadable: string[];
  sandboxOnly?: string[];
  records?: RetirementPassRecord[];
  census?: RetirementCensus;
  verificationCheckpoint?: VerificationCheckpoint;
  verificationStats?: { finalPathStats: number };
}

export interface RetirementCheckOptions {
  route: RetirementRoute;
  /** Native view only: mount points inside the checkout that only the role's own view has. */
  roleMounts: readonly string[];
  /** Sandbox and microVM views only: check these snapshot paths and no others. */
  paths?: readonly string[];
  /** Native final pass only: the first pass's records, sent back unchanged. */
  records?: readonly RetirementPassRecord[];
  /** Native final pass only: the first pass's census, sent back unchanged. */
  census?: RetirementCensus;
  cursor?: string;
  timeExpired?: () => boolean;
}

type VerificationCheckpoint = { cursor: string; checkedFiles: number; reason: 'time-cap' };

type FinalValidation = () => {
  unreadable: string[];
  mismatched?: string[];
  pathStats: number;
  verificationCheckpoint?: VerificationCheckpoint;
};

function timeCap(cursor: number, checkedFiles: number): NativeRetirementResult {
  return { contentCheck: 'unknown', mismatched: [], unreadable: [],
    verificationCheckpoint: { cursor: String(cursor), checkedFiles, reason: 'time-cap' } };
}

function scanScope(
  view: NativeRetirementView, gitScope: NativeGitScope, overrides: Record<string, Language>,
  scopeView: NativeScopeView, timeExpired?: () => boolean,
): NativeRetirementScope | undefined {
  let expired = false;
  try {
    return scanNativeRetirementScope(view, gitScope, overrides, scopeView,
      timeExpired && (() => (expired = timeExpired())));
  } catch (error) {
    if (expired) return undefined;
    throw error;
  }
}

function verdict(mismatched: Set<string>, unreadable: Set<string>): NativeRetirementResult {
  return { contentCheck: mismatched.size ? 'mismatch' : 'unknown', mismatched: [...mismatched].sort(), unreadable: [...unreadable].sort() };
}

export function verifyNativeRetirementContent(
  expected: RetirementSnapshot, view: NativeRetirementView, gitScope: NativeGitScope, readMode: RetirementReadMode,
  options: RetirementCheckOptions,
): NativeRetirementResult & { validate?: FinalValidation } {
  const { timeExpired } = options;
  const overrides = loadExtensionOverrides(view.root);
  const scopeView: NativeScopeView = options.route === 'native-runc'
    ? { kind: 'native', roleMounts: options.roleMounts } : { kind: 'walk' };
  const filter = options.paths && new Set(options.paths);
  const requested = Number(options.cursor);
  const cursor = Number.isSafeInteger(requested) && requested >= 0 ? requested : 0;
  const scope = scanScope(view, gitScope, overrides, scopeView, timeExpired);
  if (!scope) return timeCap(cursor, 0);
  if (scope.unreadable.size) return verdict(new Set(), scope.unreadable);
  const baseline = { indexVersion: scope.indexVersion, walkedDirectories: scope.walkedDirectories, sandboxOnly: scope.sandboxOnly };
  const found = discover(expected, view, scope, scopeView, overrides, filter);
  const { groups: ordered, mismatched, unreadable } = found;
  if (mismatched.size || unreadable.size) return verdict(mismatched, unreadable);
  // The owner can resume a checkpoint only if this request checked at least one file.
  const validation = (position: number, checkedFiles: number) =>
    finalValidation(view, gitScope, overrides, scopeView, filter !== undefined, expected, ordered, baseline,
      { cursor: String(position), checkedFiles, reason: 'time-cap' }, checkedFiles > 0 ? timeExpired : undefined,
      options.records ? options.census : undefined);
  if (options.records) {
    if (!options.census) return verdict(new Set(), new Set(['.']));
    return nativeFinalPass(view, readMode, scope, overrides, found, options.records, options.census, cursor, validation, timeExpired);
  }

  const sandboxRequired = found.sandboxOnly.size > 0 || found.forced.length > 0;
  const records: RetirementPassRecord[] = [];
  let census: RetirementCensus | undefined;
  if (sandboxRequired) {
    // Taken before any read below, so a census entry older than it predates every record.
    const startNs = retirementClockNs();
    try { census = { digest: forcedCensusDigest(view, found.forced), startNs: String(startNs) }; }
    catch { return verdict(new Set(), new Set(found.forced)); }
  }
  const start = cursor < ordered.length ? cursor : 0;
  let checkedFiles = 0;
  for (let offset = 0; offset < ordered.length; offset++) {
    const position = (start + offset) % ordered.length;
    if (offset > 0 && timeExpired?.()) {
      if (mismatched.size || unreadable.size) break;
      return timeCap(position, checkedFiles);
    }
    const group = ordered[position];
    if (!group) return { contentCheck: 'unknown', mismatched: [], unreadable: ['.'] };
    // With sandbox paths pending, a racily clean file is not refused here: the native final pass reads it again.
    const read = checkGroup(group, view, readMode, overrides, scope.exists, !sandboxRequired, mismatched, unreadable);
    if (read && sandboxRequired) {
      for (const { name, language, link } of group.sources) {
        records.push({
          path: name, version: group.version.key, language, readStartNs: String(read.readStartNs), stable: read.stable,
          ...(link ? { link: { key: link.key, text: link.text.toString('hex') } } : {}),
        });
      }
    }
    checkedFiles += group.sources.length;
  }
  // An empty filter asks only for this view's census duty; otherwise a check that read nothing proved nothing.
  if (checkedFiles === 0 && filter === undefined && !sandboxRequired) unreadable.add('.');
  if (mismatched.size || unreadable.size) return verdict(mismatched, unreadable);
  if (sandboxRequired) {
    return {
      contentCheck: 'sandbox-required', mismatched: [], unreadable: [], sandboxOnly: [...found.sandboxOnly].sort(),
      records: records.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), census,
    };
  }
  return {
    contentCheck: 'match', mismatched: [], unreadable: [],
    verificationStats: { finalPathStats: checkedFiles },
    validate: validation(start, checkedFiles),
  };
}

function ctimeNs(version: SourceVersion): bigint {
  return version.ctimeSeconds * 1_000_000_000n + BigInt(version.ctimeNanoseconds);
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Block until the file's ctime is more than one timestamp tick old, so a new read can be stable. */
function waitPastTimestampTick(version: SourceVersion): void {
  const ready = ctimeNs(version) + RETIREMENT_TIMESTAMP_GRANULARITY_NS + 1n;
  for (let now = retirementClockNs(); now < ready; now = retirementClockNs()) {
    // A ctime this far ahead means a clock step, which no wait resolves.
    if (ready - now > 2_000_000_000n) throw new Error('Source ctime is ahead of the retirement clock');
    Atomics.wait(sleeper, 0, 0, Number((ready - now) / 1_000_000n) + 1);
  }
}

/** The ctime of a census entry, read from its held parent without following the entry. */
function entryCtimeNs(view: NativeRetirementView, name: string): bigint | undefined {
  const slash = name.lastIndexOf('/');
  let parent = view.rootFd;
  try {
    if (slash >= 0) {
      parent = openScopeAt(view.rootFd, name.slice(0, slash), O_PATH | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    }
    return fs.lstatSync(`/proc/self/fd/${parent}/${name.slice(slash + 1)}`, { bigint: true }).ctimeNs;
  } catch {
    return undefined;
  } finally {
    if (parent !== view.rootFd) fs.closeSync(parent);
  }
}

/** A census entry's mount, device, inode and file type, read from its held parent without following the entry. */
function forcedEntryIdentity(view: NativeRetirementView, name: string): string[] {
  const slash = name.lastIndexOf('/');
  let parent = view.rootFd;
  let fd: number | undefined;
  try {
    if (slash >= 0) {
      parent = openScopeAt(view.rootFd, name.slice(0, slash), O_PATH | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    }
    fd = fs.openSync(`/proc/self/fd/${parent}/${name.slice(slash + 1)}`, O_PATH | fs.constants.O_NOFOLLOW);
    const stats = fs.fstatSync(fd, { bigint: true });
    return [name, sourceMountId(fd), String(stats.dev), String(stats.ino), String(stats.mode & BigInt(fs.constants.S_IFMT))];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (parent !== view.rootFd) fs.closeSync(parent);
  }
}

/**
 * The digest of a native first pass's census: lowercase hex SHA-256 of the
 * JSON array of `[path, mount ID, device, inode, file type]` for every census
 * entry only the sandbox can read, in UTF-8 byte order of the paths. A mount
 * of another directory after the first pass changes it even when that
 * directory's ctime predates the census.
 */
export function forcedCensusDigest(view: NativeRetirementView, names: readonly string[]): string {
  const entries = sortedBytewise(names).map(name => forcedEntryIdentity(view, name.toString()));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * The census entries the sandbox may not have read as the first pass saw
 * them: an entry whose change time is not settled at the census start (a
 * change just after the start can carry a change time up to one timestamp
 * granularity before it), or with an identity the census digest does not
 * name. If the identities differ, every entry (or `.` when there is none)
 * changed, since the digest does not say which.
 */
function forcedCensusChanges(view: NativeRetirementView, forced: readonly string[], census: RetirementCensus): string[] {
  const changed = new Set<string>();
  const startNs = BigInt(census.startNs);
  for (const name of forced) {
    const ctime = entryCtimeNs(view, name);
    if (ctime === undefined || !retirementCtimeSettled(ctime, startNs)) changed.add(name);
  }
  let digest: string | undefined;
  try { digest = forcedCensusDigest(view, forced); }
  catch { /* An entry that cannot be identified matches no census. */ }
  if (digest !== census.digest) for (const name of forced.length ? forced : ['.']) changed.add(name);
  return [...changed];
}

/**
 * The native final pass (ruling 185c): the same census must prove the same
 * paths at the versions the first pass read, and a racily clean record is
 * read again once a full timestamp tick has passed.
 *
 * Known limit: it trusts that `records` and `census` are its first pass's own.
 * The owner holds them between the passes, also in a saved checkpoint that a later
 * attempt resumes in another verifier process, so no process key binds them.
 */
function nativeFinalPass(
  view: NativeRetirementView, readMode: RetirementReadMode, scope: NativeRetirementScope, overrides: Record<string, Language>,
  found: Discovery, records: readonly RetirementPassRecord[], census: RetirementCensus, cursor: number,
  validation: (cursor: number, checkedFiles: number) => FinalValidation, timeExpired?: () => boolean,
): NativeRetirementResult & { validate?: FinalValidation } {
  const mismatched = new Set<string>();
  const unreadable = new Set<string>();
  const byPath = new Map(records.map(record => [record.path, record]));
  const proven = new Set(found.groups.flatMap(group => group.sources.map(source => source.name)));
  if (byPath.size !== records.length) unreadable.add('.');
  for (const name of proven) if (!byPath.has(name)) unreadable.add(name);
  for (const name of byPath.keys()) if (!proven.has(name)) unreadable.add(name);
  if (unreadable.size) return verdict(mismatched, unreadable);
  // The sandbox read the census entries the first pass saw, as they were at its census.
  for (const name of forcedCensusChanges(view, found.forced, census)) unreadable.add(name);
  const racy: SourceGroup[] = [];
  for (const group of found.groups) {
    let reread = false;
    for (const source of group.sources) {
      const record = byPath.get(source.name)!;
      const link = source.link && { key: source.link.key, text: source.link.text.toString('hex') };
      if (record.version !== group.version.key || record.link?.key !== link?.key || record.link?.text !== link?.text) {
        unreadable.add(source.name);
      } else if (record.language !== source.language || (!source.needsText && record.language !== source.expected.language)) {
        mismatched.add(source.name);
      } else if (!record.stable || !retirementCtimeSettled(ctimeNs(group.version), BigInt(record.readStartNs))) {
        reread = true;
      }
    }
    if (reread) racy.push(group);
  }
  if (mismatched.size || unreadable.size) return verdict(mismatched, unreadable);
  // Discovery and the record comparisons above still check every path on a resume. So every
  // checkpoint here counts the records compared, and validation keeps the deadline if there is one.
  const compared = records.length;
  const start = cursor <= racy.length ? cursor : 0;
  let next = start;
  for (let index = start; index < racy.length; index++) {
    const canCheckpoint = index > start;
    if (canCheckpoint && timeExpired?.()) break;
    const group = racy[index]!;
    try { waitPastTimestampTick(group.version); }
    catch {
      for (const { name } of group.sources) unreadable.add(name);
      continue;
    }
    if (canCheckpoint && timeExpired?.()) break;
    checkGroup(group, view, readMode, overrides, scope.exists, true, mismatched, unreadable);
    if (!mismatched.size && !unreadable.size) next = index + 1;
  }
  if (mismatched.size || unreadable.size) return verdict(mismatched, unreadable);
  if (next < racy.length) return timeCap(next, compared);
  return {
    contentCheck: 'match', mismatched: [], unreadable: [],
    verificationStats: { finalPathStats: proven.size },
    validate: validation(next, compared),
  };
}

function finalValidation(
  view: NativeRetirementView, gitScope: NativeGitScope, overrides: Record<string, Language>, scopeView: NativeScopeView,
  filtered: boolean, expected: RetirementSnapshot, ordered: readonly SourceGroup[],
  baseline: { indexVersion: string; walkedDirectories: ReadonlyMap<string, string>; sandboxOnly: ReadonlySet<string> },
  checkpoint: VerificationCheckpoint,
  timeExpired?: () => boolean,
  census?: RetirementCensus,
): FinalValidation {
  return () => {
    const changed = new Set<string>();
    const changedLanguages: string[] = [];
    let pathStats = 0;
    const capped = () => ({ unreadable: [], pathStats, verificationCheckpoint: checkpoint });
    if (timeExpired?.()) return capped();
    // A path added since discovery has no recorded descriptor version to recheck.
    let current: NativeRetirementScope;
    try {
      const currentGit = readNativeGitScope(view);
      if (currentGit.index !== gitScope.index || JSON.stringify(currentGit.receipt) !== JSON.stringify(gitScope.receipt)) {
        return { unreadable: ['.'], pathStats };
      }
      const scanned = scanScope(view, currentGit, overrides, scopeView, timeExpired);
      if (!scanned) return capped();
      current = scanned;
      if (current.indexVersion !== baseline.indexVersion) return { unreadable: ['.'], pathStats };
      for (const name of current.unreadable) changed.add(name);
      // A remount or retarget on the way to a walked directory changes its receipt (185b item 3).
      for (const prefix of new Set([...baseline.walkedDirectories.keys(), ...current.walkedDirectories.keys()])) {
        if (baseline.walkedDirectories.get(prefix) !== current.walkedDirectories.get(prefix)) changed.add(prefix.slice(0, -1));
      }
      for (const name of new Set([...baseline.sandboxOnly, ...current.sandboxOnly])) {
        if (baseline.sandboxOnly.has(name) !== current.sandboxOnly.has(name)) changed.add(name);
      }
    } catch {
      return { unreadable: ['.'], pathStats };
    }
    for (const { sources, version } of ordered) {
      for (const { name, language, link, walk } of sources) {
        if (timeExpired?.()) return capped();
        const currentLanguage = current.candidates.get(name);
        current.candidates.delete(name);
        pathStats++;
        try {
          if (currentLanguage === undefined) {
            changed.add(name);
            continue;
          }
          // A changed link text or mount on a walked path is refused without a new read.
          const observed = pathVersion(view, name, current.trackedLinks.has(name), walk === undefined ? 'never' : 'only');
          if (observed.version.key !== version.key || !sameLink(link, observed.link) || observed.walk !== walk) changed.add(name);
          else if (currentLanguage !== language) changedLanguages.push(name);
        } catch {
          changed.add(name);
        }
      }
    }
    for (const row of expected.records) current.candidates.delete(row.path);
    const forced: string[] = [];
    recordUnindexedPaths(view, current, scopeView, filtered, changed, changed, forced);
    for (const name of forced) changed.add(name);
    if (census) {
      // A mount replaced at a census entry keeps every path name; only the entry's identity and ctime show it (185b).
      const manifest = new Set(expected.records.map(row => row.path));
      const currentForced = [...current.sandboxOnly].filter(name => !manifest.has(name));
      for (const name of forcedCensusChanges(view, [...currentForced, ...forced], census)) changed.add(name);
    }
    if (timeExpired?.()) return capped();
    return { unreadable: [...changed].sort(), mismatched: changedLanguages.sort(), pathStats };
  };
}
