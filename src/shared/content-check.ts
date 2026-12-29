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
  contentCheck: 'match' | 'mismatch';
  mismatched: string[];
  unreadable: string[];
} {
  const root = graph.getProjectRoot();
  const candidates = new Set(scanDirectory(root));
  const mismatched: string[] = [];
  const unreadable: string[] = [];

  for (const { path, contentHash } of graph.getFiles()) {
    const inScope = candidates.delete(path);
    try {
      const input = readHashInput(root, path);
      if (!inScope || input === null || hashContent(input) !== contentHash) mismatched.push(path);
    } catch {
      unreadable.push(path);
    }
  }

  for (const path of candidates) {
    try {
      if (readHashInput(root, path) !== null) mismatched.push(path);
    } catch (error) {
      // Git can list a path whose worktree file was deleted.
      if (!isMissingPathError(error)) unreadable.push(path);
    }
  }

  return {
    contentCheck: mismatched.length || unreadable.length ? 'mismatch' : 'match',
    mismatched: mismatched.sort(),
    unreadable: unreadable.sort(),
  };
}
