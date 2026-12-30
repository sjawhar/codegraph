import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectLanguage, scanDirectory } from '../extraction';
import { hasMpegTsExtension } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp } from '../file-limits';
import type { CodeGraph } from '../index';
import { loadExtensionOverrides } from '../project-config';
import { isMissingPathError, validatePathWithinRoot } from '../utils';
import type { RetirementRecord } from './retirement-content';
import { readSparseRetirementContent } from './retirement-sparse-source';
import { readWithSourceWitness, retirementReadWasStable, sourceVersion } from './source-witness-linux';

export interface NativeRetirementView {
  mountId: string;
  admitsStat(filename: string, source: fs.BigIntStats): boolean;
  admits(filename: string, fd: number, source: fs.BigIntStats): boolean;
}

interface SourcePath {
  name: string;
  resolved: string;
  expected: RetirementRecord;
}

interface SourceGroup {
  stats: fs.BigIntStats;
  version?: string;
  sources: [SourcePath, ...SourcePath[]];
}

function sameFile(first: fs.BigIntStats, second: fs.BigIntStats): boolean {
  return first.isFile() && second.isFile() && first.dev === second.dev && first.ino === second.ino &&
    first.size === second.size && first.birthtimeNs === second.birthtimeNs &&
    first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

function readGroup(group: SourceGroup, view: NativeRetirementView) {
  const subject = group.sources[0].resolved;
  const fd = fs.openSync(subject, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(group.stats, before) || !view.admits(subject, fd, before)) {
      throw new Error('Source is outside the qualified extent view');
    }
    const sniff = group.sources.some(({ name }) => hasMpegTsExtension(name));
    const observed = readWithSourceWitness(fd, () => {
      const version = sourceVersion(fd);
      if (!version || version.mountId !== view.mountId || version.size !== before.size) {
        throw new Error('Cannot identify the source descriptor before reading');
      }
      const result = readSparseRetirementContent(fd, Number(version.size), sniff);
      if (sourceVersion(fd)?.key !== version.key) throw new Error('Source descriptor changed during retirement verification');
      return { ...result, version };
    });
    return { ...observed.value, stable: retirementReadWasStable(observed.value.version, observed.witness) };
  } finally {
    fs.closeSync(fd);
  }
}

function recordUnindexedPaths(root: string, paths: Iterable<string>, present: Set<string>, unreadable: Set<string>): void {
  for (const name of paths) {
    try {
      fs.statSync(path.join(root, name));
      present.add(name);
    } catch (error) {
      if (!isMissingPathError(error)) unreadable.add(name);
    }
  }
}

export interface NativeRetirementResult {
  contentCheck: 'match' | 'mismatch' | 'unknown' | 'pending';
  mismatched: string[];
  unreadable: string[];
  verificationCheckpoint?: { cursor: string; checkedFiles: number; reason: 'time-cap' };
  verificationStats?: { finalPathStats: number };
}

export function verifyNativeRetirementContent(
  graph: CodeGraph, view: NativeRetirementView, cursor?: string, timeExpired?: () => boolean,
): NativeRetirementResult & { validate?: () => { unreadable: string[]; pathStats: number } } {
  const root = graph.getProjectRoot();
  const expected = graph.getRetirementSnapshot();
  if (!expected) return { contentCheck: 'unknown', mismatched: [], unreadable: ['.'] };
  const overrides = loadExtensionOverrides(root);
  const mismatched = new Set<string>();
  const unreadable = new Set<string>();
  const candidates = new Set(scanDirectory(root, undefined, file => unreadable.add(file)));
  const groups = new Map<string, SourceGroup>();
  for (const row of expected.records) {
    const name = row.path;
    if (!candidates.delete(name)) {
      mismatched.add(name);
      continue;
    }
    try {
      const resolved = validatePathWithinRoot(root, name, { allowSymlinkEscape: true });
      if (resolved === null) throw new Error('Cannot resolve indexed source');
      const stats = fs.statSync(resolved, { bigint: true });
      if (!stats.isFile() || !view.admitsStat(resolved, stats)) {
        throw new Error('Indexed source is outside the qualified extent view');
      }
      const key = `${stats.dev}:${stats.ino}`;
      const entry = { name, resolved, expected: row };
      const group = groups.get(key);
      if (group) {
        if (!sameFile(group.stats, stats)) throw new Error('Source alias changed during discovery');
        group.sources.push(entry);
      } else {
        groups.set(key, { stats, sources: [entry] });
      }
    } catch (error) {
      (isMissingPathError(error) ? mismatched : unreadable).add(name);
    }
  }
  recordUnindexedPaths(root, candidates, mismatched, unreadable);
  if (mismatched.size || unreadable.size) {
    return { contentCheck: mismatched.size ? 'mismatch' : 'unknown', mismatched: [...mismatched].sort(), unreadable: [...unreadable].sort() };
  }
  const ordered = [...groups.values()].sort((a, b) =>
    path.dirname(a.sources[0].resolved).localeCompare(path.dirname(b.sources[0].resolved)) ||
    (a.stats.ino < b.stats.ino ? -1 : a.stats.ino > b.stats.ino ? 1 : 0));
  const requested = Number(cursor);
  const start = Number.isSafeInteger(requested) && requested > 0 && requested < ordered.length ? requested : 0;
  let checkedFiles = 0;
  for (let offset = 0; offset < ordered.length; offset++) {
    const position = (start + offset) % ordered.length;
    if (offset > 0 && timeExpired?.()) {
      if (mismatched.size || unreadable.size) break;
      return { contentCheck: 'pending', mismatched: [], unreadable: [],
        verificationCheckpoint: { cursor: String(position), checkedFiles, reason: 'time-cap' } };
    }
    const group = ordered[position];
    if (!group) return { contentCheck: 'unknown', mismatched: [], unreadable: ['.'] };
    try {
      const size = Number(group.stats.size);
      if (group.stats.size > MAX_SOURCE_FILE_SIZE_BYTES) {
        const version = sourceVersion(group.sources[0].resolved);
        if (!version || version.mountId !== view.mountId || version.size !== group.stats.size) {
          throw new Error('Cannot identify the oversized source');
        }
        group.version = version.key;
        const stamp = oversizeStamp(size);
        for (const { name, expected: row } of group.sources) {
          if (row.kind !== 'oversize' || row.size !== size || row.value !== stamp ||
              row.language !== detectLanguage(name, stamp, overrides, root)) mismatched.add(name);
        }
      } else {
        const read = readGroup(group, view);
        group.version = read.version.key;
        for (const { name, expected: row } of group.sources) {
          const excluded = read.transportStream && hasMpegTsExtension(name);
          const matches = row.size === size && (excluded
            ? row.kind === 'excluded' && row.value === 'mpeg-ts'
            : row.kind === 'text' && row.value === read.canonicalDigest);
          if (!matches) mismatched.add(name);
          else if (!read.stable) unreadable.add(name);
        }
      }
    } catch {
      for (const { name } of group.sources) unreadable.add(name);
    }
    checkedFiles += group.sources.length;
  }
  if (checkedFiles === 0) unreadable.add('.');
  if (mismatched.size || unreadable.size) {
    return { contentCheck: mismatched.size ? 'mismatch' : 'unknown',
      mismatched: [...mismatched].sort(), unreadable: [...unreadable].sort() };
  }
  return {
    contentCheck: 'match', mismatched: [], unreadable: [],
    verificationStats: { finalPathStats: checkedFiles },
    validate: () => {
      const changed = new Set<string>();
      let pathStats = 0;
      if (timeExpired?.()) return { unreadable: ['.'], pathStats };
      // A path added since discovery has no recorded descriptor version to recheck.
      const currentPaths = new Set(scanDirectory(root, undefined, file => changed.add(file)));
      for (const { path: name } of expected.records) {
        if (!currentPaths.delete(name)) changed.add(name);
      }
      recordUnindexedPaths(root, currentPaths, changed, changed);
      for (const { sources, version } of ordered) {
        for (const { name, resolved } of sources) {
          if (timeExpired?.()) return { unreadable: [...changed.add('.')].sort(), pathStats };
          const filename = path.join(root, name);
          pathStats++;
          const current = sourceVersion(filename);
          try {
            if (!current || current.key !== version || fs.realpathSync.native(filename) !== resolved) changed.add(name);
          } catch {
            changed.add(name);
          }
        }
      }
      return { unreadable: [...changed].sort(), pathStats };
    },
  };
}
