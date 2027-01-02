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
import { readWithSourceWitness } from './source-witness-linux';

export interface NativeRetirementView {
  admits(filename: string, fd: number, source: fs.BigIntStats): boolean;
}

interface SourcePath {
  name: string;
  resolved: string;
  expected: RetirementRecord;
}

interface SourceGroup {
  stats: fs.BigIntStats;
  sources: [SourcePath, ...SourcePath[]];
}

function sameFile(first: fs.BigIntStats, second: fs.BigIntStats): boolean {
  return first.isFile() && second.isFile() && first.dev === second.dev && first.ino === second.ino &&
    first.size === second.size && first.birthtimeNs === second.birthtimeNs &&
    first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

function checkPaths(root: string, group: SourceGroup): void {
  for (const { name } of group.sources) {
    const actual = fs.statSync(path.join(root, name), { bigint: true });
    if (!sameFile(group.stats, actual)) throw new Error('Source path changed during retirement verification');
  }
}

function readGroup(root: string, group: SourceGroup, view: NativeRetirementView) {
  const subject = group.sources[0].resolved;
  const fd = fs.openSync(subject, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(group.stats, before) || !view.admits(subject, fd, before)) {
      throw new Error('Source is outside the qualified extent view');
    }
    const sniff = group.sources.some(({ name }) => hasMpegTsExtension(name));
    const observed = readWithSourceWitness(fd, () => {
      const result = readSparseRetirementContent(fd, Number(before.size), sniff);
      if (!sameFile(before, fs.fstatSync(fd, { bigint: true }))) throw new Error('Source descriptor changed during retirement verification');
      checkPaths(root, group);
      return result;
    });
    return { ...observed.value, stable: observed.witness !== null };
  } finally {
    fs.closeSync(fd);
  }
}

function matchesTextLanguage(
  name: string, language: string | null, root: string, overrides: ReturnType<typeof loadExtensionOverrides>,
): boolean {
  const base = detectLanguage(name, undefined, overrides, root);
  const extension = path.extname(name).toLowerCase();
  if (language === base) return true;
  // The canonical digest binds the same decoded source. A matching sealed
  // config makes the source-dependent policy the same in these branches.
  if ((base === 'javascript' || base === 'jsx') && language === 'tsx') return true;
  if (base === 'c' && extension === '.h') return language === 'cpp' || language === 'objc';
  return base === 'php' && extension === '.inc' && !overrides[extension] && language === 'pascal';
}

export function verifyNativeRetirementContent(
  graph: CodeGraph, view: NativeRetirementView, cursor?: string, timeExpired?: () => boolean,
): {
  contentCheck: 'match' | 'mismatch' | 'unknown' | 'pending';
  mismatched: string[];
  unreadable: string[];
  verificationCheckpoint?: { cursor: string; checkedFiles: number; reason: 'time-cap' };
} {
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
      if (!stats.isFile()) throw new Error('Indexed source is no longer a regular file');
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
  for (const name of candidates) {
    try {
      fs.statSync(path.join(root, name));
      mismatched.add(name);
    } catch (error) {
      if (!isMissingPathError(error)) unreadable.add(name);
    }
  }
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
        checkPaths(root, group);
        const stamp = oversizeStamp(size);
        for (const { name, expected: row } of group.sources) {
          if (row.kind !== 'oversize' || row.size !== size || row.value !== stamp ||
              row.language !== detectLanguage(name, stamp, overrides, root)) mismatched.add(name);
        }
      } else {
        const read = readGroup(root, group, view);
        for (const { name, expected: row } of group.sources) {
          const excluded = read.transportStream && hasMpegTsExtension(name);
          const matches = row.size === size && (excluded
            ? row.kind === 'excluded' && row.value === 'mpeg-ts'
            : row.kind === 'text' && row.value === read.canonicalDigest && matchesTextLanguage(name, row.language, root, overrides));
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
  return { contentCheck: mismatched.size ? 'mismatch' : unreadable.size ? 'unknown' : 'match',
    mismatched: [...mismatched].sort(), unreadable: [...unreadable].sort() };
}
