import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectLanguage, scanDirectory } from '../extraction';
import { hasMpegTsExtension, languageNeedsSource } from '../extraction/grammars';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp } from '../file-limits';
import { loadExtensionOverrides } from '../project-config';
import type { Language } from '../types';
import { isMissingPathError } from '../utils';
import type { RetirementRecord, RetirementSnapshot } from './retirement-content';
import { readSparseRetirementContent } from './retirement-sparse-source';
import {
  O_PATH, openSourceAt, readWithSourceWitness, retirementReadWasStable, sourceVersion, type SourceVersion,
} from './source-witness-linux';

export interface NativeRetirementView {
  rootFd: number;
  discoveryRoot: string;
  mountId: string;
}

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
  const fd = openSourceAt(view.rootFd, group.sources[0].name, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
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
  } finally {
    fs.closeSync(fd);
  }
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
  expected: RetirementSnapshot, view: NativeRetirementView, cursor?: string, timeExpired?: () => boolean,
): NativeRetirementResult & { validate?: () => { unreadable: string[]; pathStats: number } } {
  const root = view.discoveryRoot;
  const overrides = loadExtensionOverrides(root);
  const mismatched = new Set<string>();
  const unreadable = new Set<string>();
  const candidates = new Set(scanDirectory(root, undefined, file => unreadable.add(file)));
  const groups = new Map<bigint, SourceGroup>();
  for (const row of expected.records) {
    const name = row.path;
    if (!candidates.delete(name)) {
      mismatched.add(name);
      continue;
    }
    try {
      const version = pathVersion(view, name);
      const language = detectLanguage(name, undefined, overrides, root);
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
  recordUnindexedPaths(view, candidates, mismatched, unreadable);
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
        for (const { name, expected: row } of group.sources) {
          if (row.kind !== 'oversize' || row.size !== size || row.value !== stamp ||
              row.language !== detectLanguage(name, stamp, overrides, root)) mismatched.add(name);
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
            const detected = needsText ? detectLanguage(name, read.sourceText, overrides, root) : language;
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
      let pathStats = 0;
      if (timeExpired?.()) return { unreadable: ['.'], pathStats };
      // A path added since discovery has no recorded descriptor version to recheck.
      const currentPaths = new Set(scanDirectory(root, undefined, file => changed.add(file)));
      for (const { path: name } of expected.records) {
        if (!currentPaths.delete(name)) changed.add(name);
      }
      recordUnindexedPaths(view, currentPaths, changed, changed);
      for (const { sources, version } of ordered) {
        for (const { name } of sources) {
          if (timeExpired?.()) return { unreadable: [...changed.add('.')].sort(), pathStats };
          pathStats++;
          try {
            if (pathVersion(view, name).key !== version.key) changed.add(name);
          } catch {
            changed.add(name);
          }
        }
      }
      return { unreadable: [...changed].sort(), pathStats };
    },
  };
}
