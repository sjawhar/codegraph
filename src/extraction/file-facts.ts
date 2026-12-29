import type { Edge, ExtractionResult, FileRecord, Node, UnresolvedReference } from '../types';

/** A file's graph before cross-file finalization or resolution rewrites it. */
export interface FileExtractionFacts {
  file: FileRecord;
  nodes: Node[];
  edges: Edge[];
  refs: UnresolvedReference[];
}

export function finalizeFileFacts(
  result: Pick<ExtractionResult, 'nodes' | 'edges' | 'unresolvedReferences'>,
  file: FileRecord
): FileExtractionFacts {
  // Persistence skips nodes without the required identity fields. Drop edges
  // and references to those nodes to preserve foreign-key integrity (#42).
  const nodes = result.nodes.filter((n) => n.id && n.kind && n.name && n.filePath && n.language);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = result.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  const refs = result.unresolvedReferences
    .filter((ref) => ids.has(ref.fromNodeId))
    .map((ref) => ({
      ...ref,
      filePath: ref.filePath ?? file.path,
      language: ref.language ?? file.language,
    }));
  return { file, nodes, edges, refs };
}
