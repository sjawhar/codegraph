import { hashContent, readSourceOrStamp, scanDirectory } from '../extraction';
import type { CodeGraph } from '../index';
import { isMissingPathError, validatePathWithinRoot } from '../utils';

function readHashInput(root: string, relativePath: string): string | null {
  const filename = validatePathWithinRoot(root, relativePath, { allowSymlinkEscape: true });
  if (filename === null) throw new Error('Cannot resolve source path');

  // Debug logs can write to the same stdout stream as the status JSON.
  return readSourceOrStamp(filename, { relativePath, quiet: true });
}

export function verifyOverlayContent(graph: CodeGraph): {
  contentCheck: 'match' | 'mismatch' | 'unknown';
  mismatched: string[];
  unreadable: string[];
} {
  const root = graph.getProjectRoot();
  const mismatched: string[] = [];
  const unreadable = new Set<string>();
  let incomplete = false;
  const candidates = new Set(scanDirectory(root, undefined, (file) => {
    incomplete = true;
    unreadable.add(file);
  }));
  let matched = false;

  for (const { path, contentHash } of graph.getFiles()) {
    const inScope = candidates.delete(path);
    try {
      const input = readHashInput(root, path);
      if (!inScope || input === null || hashContent(input) !== contentHash) mismatched.push(path);
      else matched = true;
    } catch {
      unreadable.add(path);
    }
  }

  for (const path of candidates) {
    try {
      if (readHashInput(root, path) !== null) mismatched.push(path);
    } catch (error) {
      // Git can list a path whose worktree file was deleted.
      if (!isMissingPathError(error)) unreadable.add(path);
    }
  }

  // Two empty populations cannot establish that the checkout and overlay agree.
  if (!matched && !mismatched.length && !unreadable.size) {
    incomplete = true;
    unreadable.add('.');
  }
  return {
    contentCheck: incomplete ? 'unknown' : mismatched.length || unreadable.size ? 'mismatch' : 'match',
    mismatched: mismatched.sort(),
    unreadable: [...unreadable].sort(),
  };
}
