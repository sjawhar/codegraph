import { detectLanguage, hashContent, scanDirectory, sourceOrStamp } from '../extraction';
import { readBoundedSourceSync } from '../file-limits';
import type { CodeGraph } from '../index';
import { loadExtensionOverrides } from '../project-config';
import { isMissingPathError, validatePathWithinRoot } from '../utils';

function readIndexedSource(root: string, relativePath: string): { content: string; size: number } | null {
  const filename = validatePathWithinRoot(root, relativePath, { allowSymlinkEscape: true });
  if (filename === null) throw new Error('Cannot resolve source path');
  const source = readBoundedSourceSync(filename);

  // Debug logs can write to the same stdout stream as the status JSON.
  const content = sourceOrStamp(relativePath, source, true);
  return content === null ? null : { content, size: source.stats.size };
}

export function verifyOverlayContent(graph: CodeGraph): {
  contentCheck: 'match' | 'mismatch' | 'unknown';
  mismatched: string[];
  unreadable: string[];
} {
  const root = graph.getProjectRoot();
  const overrides = loadExtensionOverrides(root);
  const mismatched: string[] = [];
  const unreadable = new Set<string>();
  let incomplete = false;
  const candidates = new Set(scanDirectory(root, undefined, (file) => {
    incomplete = true;
    unreadable.add(file);
  }));
  let matched = false;

  for (const { path, contentHash, size, language } of graph.getFiles()) {
    const inScope = candidates.delete(path);
    try {
      const source = readIndexedSource(root, path);
      if (
        !inScope ||
        source === null ||
        source.size !== size ||
        hashContent(source.content) !== contentHash ||
        detectLanguage(path, source.content, overrides, root) !== language
      ) {
        mismatched.push(path);
      } else {
        matched = true;
      }
    } catch {
      unreadable.add(path);
    }
  }

  for (const path of candidates) {
    try {
      if (readIndexedSource(root, path) !== null) mismatched.push(path);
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
