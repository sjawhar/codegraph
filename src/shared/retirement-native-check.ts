import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectLanguage, hasMpegTsExtension, languageNeedsSource } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp } from '../file-limits';
import { loadExtensionOverrides } from '../project-config';
import type { Language } from '../types';
import { isMissingPathError } from '../utils';
import type { RetirementRecord, RetirementSnapshot } from './retirement-content';
import { readNativeGitScope, type NativeGitScope, type NativeRetirementView } from './retirement-native-git';
import { scanNativeRetirementScope } from './retirement-native-scope';
import { readSparseRetirementContent } from './retirement-sparse-source';
import {
  O_PATH, openSourceAt, readWithSourceWitness, retirementReadWasStable, sourceVersion, type SourceVersion,
} from './source-witness-linux';

interface SourcePath {
  name: string;
  language: Language;
  needsText: boolean;
  expected: RetirementRecord;
}

interface SourceGroup {
  version: SourceVersion;
  sources: [SourcePath, ...SourcePath[]];
}

function pathVersion(view: NativeRetirementView, filename: string): SourceVersion {
  const fd = openSourceAt(view.rootFd, filename, O_PATH);
  try {
    const version = sourceVersion(fd);
    if (!version || version.mountId !== view.mountId) throw new Error('Cannot identify the indexed source');
    return version;
  } finally { fs.closeSync(fd); }
}

function readGroup(group: SourceGroup, view: NativeRetirementView) {
  const pin = openSourceAt(view.rootFd, group.sources[0].name, O_PATH);
  try {
    if (sourceVersion(pin)?.key !== group.version.key) throw new Error('Source entry changed before opening its payload');
    // Reopen only the kernel reference we just checked. Following the procfs
    // descriptor here avoids resolving the checkout name a second time.
    const fd = fs.openSync(`/proc/self/fd/${pin}`, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.size > MAX_SOURCE_FILE_SIZE_BYTES) throw new Error('Unsupported opened retirement source');
      const sniff = group.sources.some(({ name }) => hasMpegTsExtension(name));
      const needsText = group.sources.some(source => source.needsText);
      const observed = readWithSourceWitness(fd, () => {
        const version = sourceVersion(fd);
        if (!version || version.key !== group.version.key) {
          throw new Error('Cannot identify the source descriptor before reading');
        }
        const result = readSparseRetirementContent(fd, Number(version.size), sniff, needsText);
        if (sourceVersion(fd)?.key !== version.key) throw new Error('Source descriptor changed during retirement verification');
        return { ...result, version };
      });
      return { ...observed.value, stable: retirementReadWasStable(observed.value.version, observed.witness) };
    } finally { fs.closeSync(fd); }
  } finally { fs.closeSync(pin); }
}

function recordUnindexedPaths(view: NativeRetirementView, paths: Iterable<string>, present: Set<string>, unreadable: Set<string>): void {
  for (const name of paths) {
    try {
      fs.closeSync(openSourceAt(view.rootFd, name, O_PATH));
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
  expected: RetirementSnapshot, view: NativeRetirementView, gitScope: NativeGitScope, cursor?: string, timeExpired?: () => boolean,
): NativeRetirementResult & { validate?: () => { unreadable: string[]; mismatched?: string[]; pathStats: number } } {
  const overrides = loadExtensionOverrides(view.root);
  const mismatched = new Set<string>();
  const { candidates, exists, unreadable } = scanNativeRetirementScope(view, gitScope, overrides, timeExpired);
  if (unreadable.size) {
    return { contentCheck: 'unknown', mismatched: [], unreadable: [...unreadable].sort() };
  }
  const groups = new Map<bigint, SourceGroup>();
  for (const row of expected.records) {
    const name = row.path;
    const language = candidates.get(name);
    if (language === undefined) {
      mismatched.add(name);
      continue;
    }
    candidates.delete(name);
    try {
      const version = pathVersion(view, name);
      const entry = { name, language, needsText: row.kind === 'text' && languageNeedsSource(name, language, overrides), expected: row };
      const group = groups.get(version.inode);
      if (group) {
        if (group.version.key !== version.key) throw new Error('Source alias changed during discovery');
        group.sources.push(entry);
      } else {
        groups.set(version.inode, { version, sources: [entry] });
      }
    } catch (error) {
      (isMissingPathError(error) ? mismatched : unreadable).add(name);
    }
  }
  recordUnindexedPaths(view, candidates.keys(), mismatched, unreadable);
  if (mismatched.size || unreadable.size) {
    return { contentCheck: mismatched.size ? 'mismatch' : 'unknown', mismatched: [...mismatched].sort(), unreadable: [...unreadable].sort() };
  }
  const ordered = [...groups.values()].sort((a, b) =>
    path.dirname(a.sources[0].name).localeCompare(path.dirname(b.sources[0].name)) ||
    (a.version.inode < b.version.inode ? -1 : a.version.inode > b.version.inode ? 1 : 0));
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
      const size = Number(group.version.size);
      if (group.version.size > MAX_SOURCE_FILE_SIZE_BYTES) {
        const stamp = oversizeStamp(size);
        for (const { name, expected: row, language } of group.sources) {
          if (row.kind !== 'oversize' || row.size !== size || row.value !== stamp ||
              row.language !== language) mismatched.add(name);
        }
      } else {
        const read = readGroup(group, view);
        for (const { name, expected: row, needsText, language } of group.sources) {
          const excluded = read.transportStream && hasMpegTsExtension(name);
          const matches = row.size === size && (excluded
            ? row.kind === 'excluded' && row.value === 'mpeg-ts'
            : row.kind === 'text' && row.value === read.canonicalDigest);
          if (!matches) {
            mismatched.add(name);
          } else if (!read.stable || (!excluded && needsText && read.sourceText === undefined)) {
            unreadable.add(name);
          } else if (!excluded) {
            const detected = needsText ? detectLanguage(name, read.sourceText, overrides, exists) : language;
            if (row.language !== detected) mismatched.add(name);
          }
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
      const changedLanguages: string[] = [];
      let pathStats = 0;
      if (timeExpired?.()) return { unreadable: ['.'], pathStats };
      // A path added since discovery has no recorded descriptor version to recheck.
      let currentPaths: Map<string, Language>;
      try {
        const currentGit = readNativeGitScope(view);
        if (JSON.stringify(currentGit.receipt) !== JSON.stringify(gitScope.receipt)) return { unreadable: ['.'], pathStats };
        const current = scanNativeRetirementScope(view, currentGit, overrides, timeExpired);
        currentPaths = current.candidates;
        for (const name of current.unreadable) changed.add(name);
      } catch {
        return { unreadable: ['.'], pathStats };
      }
      for (const { sources, version } of ordered) {
        for (const { name, language } of sources) {
          if (timeExpired?.()) return { unreadable: [...changed.add('.')].sort(), pathStats };
          const currentLanguage = currentPaths.get(name);
          currentPaths.delete(name);
          pathStats++;
          try {
            if (currentLanguage === undefined || pathVersion(view, name).key !== version.key) changed.add(name);
            else if (currentLanguage !== language) changedLanguages.push(name);
          } catch {
            changed.add(name);
          }
        }
      }
      recordUnindexedPaths(view, currentPaths.keys(), changed, changed);
      return { unreadable: [...changed].sort(), mismatched: changedLanguages.sort(), pathStats };
    },
  };
}
