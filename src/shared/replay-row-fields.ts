export const EDGE_PAYLOAD = ['source', 'target', 'kind', 'metadata', 'line', 'col', 'provenance'] as const;
export const PATCH_EDGE_FIELDS = EDGE_PAYLOAD.join(', ');
export const REFERENCE_FIELDS = 'from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language';
