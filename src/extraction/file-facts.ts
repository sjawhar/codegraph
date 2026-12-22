import type { Stats } from 'fs';
import type { Edge, ExtractionResult, FileRecord, Language, Node, UnresolvedReference } from '../types';
import { detectGeneratedFile } from './generated-detection';

/** Rows produced by extracting one file, before any cross-file linking. */
export interface FileFacts {
  file: FileRecord;
  nodes: Node[];
  edges: Edge[];
  refs: UnresolvedReference[];
}

export function buildFileFacts(
  result: Pick<ExtractionResult, 'nodes' | 'edges' | 'unresolvedReferences'>,
  file: FileRecord
): FileFacts {
  // The store rejects incomplete nodes. Drop their edges and refs here too,
  // so the bundle can be written without looking up either endpoint elsewhere.
  const nodes = result.nodes.filter((n) => n.id && n.kind && n.name && n.filePath && n.language);
  const ids = new Set(nodes.map((node) => node.id));
  const edges = result.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target));
  const refs = result.unresolvedReferences
    .filter((ref) => ids.has(ref.fromNodeId))
    .map((ref) => ({
      ...ref,
      filePath: ref.filePath ?? file.path,
      language: ref.language ?? file.language,
    }));
  return { file, nodes, edges, refs };
}

/** Describe the parsed file before invalid nodes are filtered or references are linked. */
export function buildFileRecord(
  path: string,
  content: string,
  language: Language,
  stats: Pick<Stats, 'size' | 'mtimeMs'>,
  result: Pick<ExtractionResult, 'nodes' | 'errors' | 'kernelCounts'>,
  contentHash: string,
  indexedAt: number
): FileRecord {
  return {
    path,
    contentHash,
    language,
    size: stats.size,
    modifiedAt: stats.mtimeMs,
    indexedAt,
    nodeCount: result.kernelCounts?.nodes ?? result.nodes.length,
    errors: result.errors.length > 0 ? result.errors : undefined,
    generated: detectGeneratedFile(path, content),
  };
}
