import { detectLanguage, hashContent, loadExcludeMatcher, scanDirectory, sourceOrStamp } from '../extraction';
import { readBoundedSourceSync } from '../file-limits';
import type { CodeGraph } from '../index';
import { loadExtensionOverrides } from '../project-config';
import { isMissingPathError, validatePathWithinRoot } from '../utils';
import { retirementContent } from './retirement-content';

function readIndexedSource(root: string, relativePath: string): { content: string | null; size: number } {
  const filename = validatePathWithinRoot(root, relativePath, { allowSymlinkEscape: true });
  if (filename === null) throw new Error('Cannot resolve source path');
  const source = readBoundedSourceSync(filename);

  // Debug logs can write to the same stdout stream as the status JSON.
  const content = sourceOrStamp(relativePath, source, true);
  return { content, size: source.stats.size };
}

function mayHideSource(incomplete: ReadonlySet<string>, file: string): boolean {
  if (incomplete.has('.') || incomplete.has(file)) return true;
  for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) {
    if (incomplete.has(file.slice(0, slash))) return true;
  }
  return false;
}

export function verifyOverlayContent(graph: CodeGraph): {
  contentCheck: 'match' | 'mismatch' | 'unknown';
  mismatched: string[];
  unreadable: string[];
} {
  const root = graph.getProjectRoot();
  const overrides = loadExtensionOverrides(root);
  const exclude = loadExcludeMatcher(root);
  const mismatched: string[] = [];
  const unreadable = new Set<string>();
  const incomplete = new Set<string>();
  const candidates = new Set(scanDirectory(root, undefined, (file) => { incomplete.add(file); }));
  const snapshot = graph.getRetirementSnapshot();
  if (!snapshot) return { contentCheck: 'unknown', mismatched, unreadable: [...incomplete].sort() };
  let matched = false;

  for (const expected of snapshot.records) {
    const { path, kind, value, contentHash, size, language } = expected;
    const inScope = candidates.delete(path);
    try {
      const source = readIndexedSource(root, path);
      const actual = retirementContent(source.size, source.content);
      if (
        (!inScope && (!mayHideSource(incomplete, path) || exclude?.ignores(path))) ||
        actual.kind !== kind || actual.size !== size || actual.value !== value ||
        (source.content !== null && (
          hashContent(source.content) !== contentHash ||
          detectLanguage(path, source.content, overrides, root) !== language
        ))
      ) {
        mismatched.push(path);
      } else if (inScope) {
        matched = true;
      }
    } catch (error) {
      if (isMissingPathError(error)) mismatched.push(path);
      else unreadable.add(path);
    }
  }

  for (const path of candidates) {
    try {
      readIndexedSource(root, path);
      mismatched.push(path);
    } catch (error) {
      // Git can list a path whose worktree file was deleted.
      if (!isMissingPathError(error)) unreadable.add(path);
    }
  }

  const mismatch = mismatched.length > 0 || unreadable.size > 0;
  if (!matched && !mismatch && !incomplete.size) incomplete.add('.');
  return {
    contentCheck: mismatch ? 'mismatch' : incomplete.size ? 'unknown' : 'match',
    mismatched: mismatched.sort(),
    unreadable: [...new Set([...unreadable, ...incomplete])].sort(),
  };
}
