import type { SqliteDatabase } from '../db/sqlite-adapter';
import { GO_EDGE_RECEIPT } from './go-affected-edge-receipts';
import { GO_BATCH, GO_PATCH_PROOF } from './go-overlay-patch-proof';
import { EXTRACTION_RECEIPT } from './replay-extraction';

export interface SparsePublicationWork {
  donorBytes: number;
  clone: 'copy' | 'in-place' | 'new';
  source: { verifiedReads: number; verifiedBytes: number; predecessorInputs: number; filePathVisits: number; witnesses: number };
  tables: Record<string, { read: number; copied: number; written: number }>;
}

export class UnprovedOverlayPatch extends Error {}

export function requirePatch(proven: unknown, reason: string): asserts proven {
  if (!proven) throw new UnprovedOverlayPatch(reason);
}

export function patchWork(donorBytes: number, clone: SparsePublicationWork['clone'] = 'copy'): SparsePublicationWork {
  return { donorBytes, clone,
    source: { verifiedReads: 0, verifiedBytes: 0, predecessorInputs: 0, filePathVisits: 0, witnesses: 0 }, tables: {} };
}

type PatchRow = Record<string, string | number | null>;
type RawFact = 'nodes' | 'edges' | 'unresolved_refs' | 'object_members';
export type PatchExtractionReceipt = { path: string; digest: string; signature: string } &
  Record<`${RawFact}_${'after' | 'through'}`, number>;

export class PatchRows {
  constructor(readonly db: SqliteDatabase, private readonly work: SparsePublicationWork) {}

  count(table: string, operation: 'read' | 'copied' | 'written', count: number): void {
    if (count === 0) return;
    const totals = this.work.tables[table] ??= { read: 0, copied: 0, written: 0 };
    totals[operation] += count;
  }

  all<T = PatchRow>(table: string, sql: string, ...args: unknown[]): T[] {
    const rows = this.db.prepare(sql).all(...args);
    this.count(table, 'read', rows.length);
    return rows;
  }

  one<T = PatchRow>(table: string, sql: string, ...args: unknown[]): T | undefined {
    const row = this.db.prepare(sql).get(...args);
    this.count(table, 'read', row === undefined ? 0 : 1);
    return row;
  }

  run(table: string, sql: string, ...args: unknown[]): number {
    const changes = this.db.prepare(sql).run(...args).changes;
    this.count(table, 'written', changes);
    return changes;
  }

  insert(table: string, row: Record<string, unknown>, copied = false): void {
    const fields = Object.keys(row);
    const changes = this.run(table, `INSERT INTO main.${table} (${fields.join(', ')})
      VALUES (${fields.map(() => '?').join(', ')})`, ...Object.values(row));
    if (copied) this.count(table, 'copied', changes);
  }
}

const EDGE_PAYLOAD = ['source', 'target', 'kind', 'metadata', 'line', 'col', 'provenance'];
export const PATCH_EDGE_FIELDS = EDGE_PAYLOAD.join(', ');

interface RelocatedEdge {
  id: number;
  source: string;
  target: string;
}

export interface PatchedProvider {
  oldPath: string;
  newPath: string;
  oldIds: string[];
  newIds: string[];
  rawEdges: RelocatedEdge[];
  receipt: PatchExtractionReceipt;
  rawFile: PatchRow;
  rawNodes: PatchRow[];
  rawEdge: PatchRow;
}

export function patchProvider(rows: PatchRows, oldPath: string, newPath: string, prior: PatchExtractionReceipt): PatchedProvider {
  const current = rows.one<PatchExtractionReceipt>(EXTRACTION_RECEIPT, `SELECT * FROM extracted.${EXTRACTION_RECEIPT} WHERE path = ?`, newPath);
  requirePatch(current && current.signature === prior.signature, 'changed-extraction-context');
  for (const table of ['nodes', 'edges', 'unresolved_refs', 'object_members'] as const) {
    requirePatch(prior[`${table}_through`] - prior[`${table}_after`] === current[`${table}_through`] - current[`${table}_after`],
      'changed-extraction-shape');
  }
  const oldNodes = rows.all('raw_nodes', 'SELECT * FROM prior_overlay.raw_nodes WHERE raw_order > ? AND raw_order <= ? ORDER BY raw_order',
    prior.nodes_after, prior.nodes_through);
  const newNodes = rows.all('nodes', 'SELECT * FROM extracted.nodes ORDER BY rowid');
  const oldEdges = rows.all('raw_edges', 'SELECT * FROM prior_overlay.raw_edges WHERE id > ? AND id <= ? ORDER BY id',
    prior.edges_after, prior.edges_through);
  const newEdges = rows.all('edges', 'SELECT * FROM extracted.edges ORDER BY id');
  const [oldFileNode, oldFunction] = oldNodes;
  const [newFileNode, newFunction] = newNodes;
  requirePatch(oldNodes.length === 2 && newNodes.length === 2 && oldEdges.length === 1 && newEdges.length === 1 &&
    oldNodes.every(node => node.file_path === oldPath) && newNodes.every(node => node.file_path === newPath) &&
    oldFileNode?.kind === 'file' && oldFunction?.kind === 'function' && oldFunction.name === newFunction?.name &&
    newFileNode?.kind === 'file' && newFunction?.kind === 'function' &&
    prior.unresolved_refs_through === prior.unresolved_refs_after && prior.object_members_through === prior.object_members_after,
  'unproved-derived-output');

  const removed = oldEdges[0];
  const added = newEdges[0];
  requirePatch(removed?.kind === 'contains' && added?.kind === 'contains' && removed.source === oldFileNode.id &&
    removed.target === oldFunction.id && added.source === newFileNode.id && added.target === newFunction.id,
  'changed-extraction-shape');
  const edge = rows.one('edges', `SELECT * FROM main.edges INDEXED BY idx_edges_identity WHERE source = ? AND target = ?
    AND kind = ? AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`, removed.source, removed.target,
  removed.kind, removed.line ?? -1, removed.col ?? -1);
  requirePatch(edge && EDGE_PAYLOAD.every(field => edge[field] === removed[field]), 'missing-provider-edge');
  const file = rows.one('files', 'SELECT * FROM extracted.files WHERE path = ?', newPath);
  requirePatch(file && file.language === 'go', 'unproved-provider-file');
  const oldIds = oldNodes.map(node => node.id as string);
  const newIds = newNodes.map(node => node.id as string);
  for (const node of newNodes) {
    requirePatch(!rows.one('nodes', 'SELECT id FROM base.nodes WHERE id = ?', node.id) &&
      !rows.one('nodes', 'SELECT id FROM main.nodes WHERE id = ?', node.id), 'provider-node-collision');
  }
  requirePatch(!rows.one('files', 'SELECT path FROM base.files WHERE path = ?', newPath) &&
    !rows.one('files', 'SELECT path FROM main.files WHERE path = ?', newPath), 'provider-file-collision');

  const receipt = { ...prior, path: newPath, digest: current.digest };
  const oldOrders = [oldFileNode.raw_order, oldFunction.raw_order];
  const rawNodes = newNodes.map((node, index) => ({ ...node, raw_order: oldOrders[index]! }));
  const rawEdge = { ...added, id: removed.id! };

  rows.db.transaction(() => {
    for (const table of ['files', 'raw_files', EXTRACTION_RECEIPT]) {
      requirePatch(rows.run(table, `DELETE FROM main.${table} WHERE path = ?`, oldPath) === 1, 'missing-provider-row');
    }
    requirePatch(rows.run('synthesis_inputs', 'DELETE FROM main.synthesis_inputs WHERE file_path = ?', oldPath) === 1,
      'missing-synthesis-input');
    rows.insert('files', file, true);
    rows.insert('raw_files', file, true);
    rows.insert('synthesis_inputs', { file_path: newPath });
    rows.insert(EXTRACTION_RECEIPT, receipt);
    for (const [i, node] of newNodes.entries()) {
      requirePatch(rows.run('nodes', 'DELETE FROM main.nodes WHERE id = ?', oldIds[i]) === 1 &&
        rows.run('raw_nodes', 'DELETE FROM main.raw_nodes WHERE raw_order = ?', oldOrders[i]) === 1,
      'missing-provider-node');
      rows.insert('nodes', node, true);
      rows.insert('raw_nodes', rawNodes[i]!, true);
    }
    requirePatch(rows.run('edges', 'DELETE FROM main.edges WHERE id = ?', edge.id) === 1 &&
      rows.run('raw_edges', 'DELETE FROM main.raw_edges WHERE id = ?', removed.id) === 1, 'missing-provider-edge');
    rows.insert('edges', { ...added, id: edge.id }, true);
    rows.insert('raw_edges', rawEdge, true);
  })();
  return { oldPath, newPath, oldIds, newIds, receipt, rawFile: file, rawNodes, rawEdge,
    rawEdges: [{ id: Number(edge.id), source: newIds[0]!, target: newIds[1]! }] };
}

export interface PatchedCall {
  rawId: number;
  edgeId: number;
  source: string;
  target: string;
  postings: readonly { kind: string; key: string }[];
}

function samePayload(row: PatchRow | undefined, expected: PatchRow): boolean {
  return row !== undefined && Object.entries(expected).every(([field, value]) => row[field] === value);
}

export function validatePatch(rows: PatchRows, provider: PatchedProvider, call: PatchedCall): void {
  const { oldPath, newPath, oldIds, newIds, rawEdges } = provider;
  requirePatch(!rows.one('files', 'SELECT path FROM main.files WHERE path = ?', oldPath) &&
    samePayload(rows.one('files', 'SELECT * FROM main.files WHERE path = ?', newPath), provider.rawFile) &&
    !rows.one('synthesis_inputs', 'SELECT file_path FROM main.synthesis_inputs WHERE file_path = ?', oldPath) &&
    rows.one('synthesis_inputs', 'SELECT file_path FROM main.synthesis_inputs WHERE file_path = ?', newPath) &&
    !rows.one(EXTRACTION_RECEIPT, `SELECT path FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`, oldPath) &&
    samePayload(rows.one(EXTRACTION_RECEIPT, `SELECT * FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`, newPath), provider.receipt) &&
    !rows.one('raw_files', 'SELECT path FROM main.raw_files WHERE path = ?', oldPath) &&
    samePayload(rows.one('raw_files', 'SELECT * FROM main.raw_files WHERE path = ?', newPath), provider.rawFile),
  'provider-path-closure');
  for (const expected of provider.rawNodes) {
    requirePatch(samePayload(rows.one('raw_nodes', 'SELECT * FROM main.raw_nodes WHERE raw_order = ?', expected.raw_order), expected),
      'provider-extraction-node-closure');
  }
  requirePatch(samePayload(rows.one('raw_edges', 'SELECT * FROM main.raw_edges WHERE id = ?', provider.rawEdge.id), provider.rawEdge),
    'provider-extraction-edge-closure');
  for (const id of oldIds) {
    requirePatch(!rows.one('nodes', 'SELECT id FROM main.nodes WHERE id = ?', id) &&
      !rows.one('edges', 'SELECT id FROM main.edges INDEXED BY idx_edges_source_kind WHERE source = ? LIMIT 1', id) &&
      !rows.one('edges', 'SELECT id FROM main.edges INDEXED BY idx_edges_target_kind WHERE target = ? LIMIT 1', id) &&
      !rows.one('unresolved_refs', 'SELECT id FROM main.unresolved_refs WHERE from_node_id = ? LIMIT 1', id) &&
      !rows.one('object_members', 'SELECT owner FROM main.object_members WHERE owner = ? LIMIT 1', id), 'provider-removal-closure');
  }
  for (const id of newIds) {
    requirePatch(rows.one('nodes', 'SELECT file_path FROM main.nodes WHERE id = ?', id)?.file_path === newPath &&
      !rows.one('nodes', 'SELECT id FROM base.nodes WHERE id = ?', id), 'provider-node-closure');
  }
  for (const expected of [...rawEdges, { id: call.edgeId, source: call.source, target: call.target }]) {
    const edge = rows.one('edges', 'SELECT * FROM main.edges WHERE id = ?', expected.id);
    requirePatch(edge && edge.source === expected.source && edge.target === expected.target &&
      !rows.one('edges', `SELECT id FROM base.edges INDEXED BY idx_edges_identity WHERE source = ? AND target = ?
        AND kind = ? AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`, edge.source, edge.target, edge.kind,
      edge.line ?? -1, edge.col ?? -1), 'provider-edge-closure');
  }
  const producer = rows.one('overlay_reference_producers',
    'SELECT id, target_node_id FROM main.overlay_reference_producers WHERE base_raw_id = ?', call.rawId);
  requirePatch(producer?.target_node_id === call.target &&
    rows.one(GO_EDGE_RECEIPT, `SELECT edge_id FROM main.${GO_EDGE_RECEIPT} WHERE raw_id = ?`, call.rawId)?.edge_id === call.edgeId &&
    rows.one('mask_ref', 'SELECT base_id FROM main.mask_ref WHERE base_id = ?', call.rawId), 'producer-resolution-closure');
  const postings = rows.all('overlay_reference_posting', `SELECT kind, key FROM main.overlay_reference_posting
    INDEXED BY overlay_reference_posting_by_producer WHERE producer_id = ? ORDER BY kind, key`, producer.id);
  requirePatch(JSON.stringify(postings) === JSON.stringify(call.postings) &&
    rows.one(GO_BATCH, `SELECT replacements FROM main.${GO_BATCH} WHERE version = 1`) &&
    rows.one(GO_PATCH_PROOF, `SELECT 1 FROM main.${GO_PATCH_PROOF} WHERE version = 1`), 'producer-proof-closure');
}
