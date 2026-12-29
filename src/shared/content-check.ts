import { hashContent, scanDirectory } from '../extraction';
import { hasMpegTsExtension, isMpegTransportStream, MPEG_TS_SNIFF_BYTES } from '../extraction/grammars';
import { oversizeStamp, readBoundedSourceSync } from '../file-limits';
import type { CodeGraph } from '../index';
import { isMissingPathError, validatePathWithinRoot } from '../utils';

function readHashInput(root: string, relativePath: string): string | null {
  const filename = validatePathWithinRoot(root, relativePath, { allowSymlinkEscape: true });
  if (filename === null) throw new Error('Cannot resolve source path');

  const { bytes, stats } = readBoundedSourceSync(filename);
  if (bytes === null) return oversizeStamp(stats.size);
  if (hasMpegTsExtension(relativePath) && isMpegTransportStream(bytes.subarray(0, MPEG_TS_SNIFF_BYTES))) {
    return null;
  }
  return bytes.toString('utf8');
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
