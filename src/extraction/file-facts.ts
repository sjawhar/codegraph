import type { Edge, ExtractionResult, FileRecord, Node, UnresolvedReference } from '../types';

export interface FileExtractionFacts {
  file: FileRecord;
  nodes: Node[];
  edges: Edge[];
  refs: UnresolvedReference[];
}

export function finalizeFileFacts(
  result: Pick<ExtractionResult, 'nodes' | 'edges' | 'unresolvedReferences'>,
  file: FileRecord,
  referenceDefaults: Pick<FileRecord, 'path' | 'language'> = file
): FileExtractionFacts {
  const persistableNodes = result.nodes.filter((n) => n.id && n.kind && n.name && n.filePath && n.language);
  const persistableNodeIds = new Set(persistableNodes.map((n) => n.id));
  const edges = result.edges.filter((e) => persistableNodeIds.has(e.source) && persistableNodeIds.has(e.target));
  const refs = result.unresolvedReferences
    .filter((ref) => persistableNodeIds.has(ref.fromNodeId))
    .map((ref) => ({
      ...ref,
      filePath: ref.filePath ?? referenceDefaults.path,
      language: ref.language ?? referenceDefaults.language,
    }));
  return { nodes: persistableNodes, edges, refs, file };
}
