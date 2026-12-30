import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import type { BundleSynthesisPhase } from './replay-bundle-synthesis';
import type { AttemptRow } from './replay-edge-arbitration';
import type { SynthesisProposal } from './synthesis-proposals';

export const synthesisStep = { goMethodContains: 1, goImplements: 2, registry: 3 } as const;
export const SYNTHESIS_OWNER_PREFIX = 'proposal-v1/';

export interface ReplaySynthesisEdgeOwner {
  phase: 'synthesis';
  position: string;
}

export interface SynthesisEdgeOrder {
  owner(phase: BundleSynthesisPhase, proposal: SynthesisProposal): ReplaySynthesisEdgeOwner;
  baseOwner(row: AttemptRow): ReplaySynthesisEdgeOwner | undefined;
}

const ordinalKey = (ordinal: number): string => {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new Error('Invalid synthesis proposal ordinal');
  return String(ordinal).padStart(16, '0');
};
// Hex gives SQLite BINARY and JavaScript the same order, including non-ASCII paths.
const textKey = (text: string): string => `${Buffer.from(text).toString('hex')}!`;

export function synthesisOwnerPhase(position: string): BundleSynthesisPhase | undefined {
  if (!position.startsWith(SYNTHESIS_OWNER_PREFIX)) return undefined;
  switch (position[SYNTHESIS_OWNER_PREFIX.length]) {
    case '1': return 'goMethodContains';
    case '2': return 'goImplements';
    case '3': return 'registry';
  }
  throw new Error('Invalid synthesis winner phase');
}

export function synthesisEdgePhase(metadata: string | null): BundleSynthesisPhase {
  const producer = metadata === null ? undefined : JSON.parse(metadata)?.synthesizedBy;
  if (producer === 'go-method-contains') return 'goMethodContains';
  if (producer === 'go-implements') return 'goImplements';
  return 'registry';
}

export function synthesisAttempt(edge: Edge): AttemptRow {
  return { source: edge.source, target: edge.target, kind: edge.kind, line: edge.line ?? null, col: edge.column ?? null,
    metadata: edge.metadata === undefined ? null : JSON.stringify(edge.metadata), provenance: edge.provenance ?? null };
}

/** Seek the sealed proposals for one endpoint pair when an inherited edge needs a position. */
export function openSynthesisEdgeOrder(db: SqliteDatabase): SynthesisEdgeOrder | undefined {
  const tables = db.prepare(`SELECT count(*) AS n FROM base.sqlite_schema WHERE type = 'table'
    AND name IN ('synthesis_proposal_receipt', 'synthesis_proposals', 'synthesis_go_structural')`).get();
  if (tables.n !== 3) return;
  const receipt = db.prepare(`SELECT registry, icu, json_valid(registry) AS valid
    FROM base.synthesis_proposal_receipt LIMIT 2`).all();
  if (receipt.length !== 1 || !receipt[0]!.valid || receipt[0]!.icu !== (process.versions.icu ?? '')) return;
  const parsed: unknown = JSON.parse(receipt[0]!.registry);
  if (!Array.isArray(parsed) || parsed.some(pass => typeof pass !== 'string')) return;
  const passes: readonly string[] = parsed;
  const registry = new Map<string, number>(passes.map((pass, index) => [pass, index]));
  const readProposals = (table: string) => db.prepare(`SELECT pass_index, ordinal, edge FROM base.${table}
    WHERE pair_key = ? ORDER BY pass_index, ordinal`);
  const registryProposals = readProposals('synthesis_proposals');
  const structuralProposals = readProposals('synthesis_go_structural');
  const baseNode = db.prepare('SELECT file_path, start_line FROM base.nodes WHERE id = ?');

  function owner(phase: BundleSynthesisPhase, proposal: SynthesisProposal): ReplaySynthesisEdgeOwner {
    const { edge, order, ordinal, pass } = proposal;
    let key: string;
    if (phase === 'registry') {
      const index = registry.get(pass);
      if (index === undefined) throw new Error('Unknown synthesis registry winner');
      key = ordinalKey(index) + (order
        ? ordinalKey(order.priority ?? 0) + textKey(order.file) + ordinalKey(order.offset) +
          textKey(order.tie ?? '') + ordinalKey(order.ordinal)
        : ordinalKey(ordinal));
    } else {
      if (pass !== phase) throw new Error('Invalid structural synthesis winner');
      const target = !order && baseNode.get(edge.target);
      const file = order?.file ?? (target && target.file_path);
      const offset = order?.offset ?? (target && target.start_line);
      if (typeof file !== 'string' || typeof offset !== 'number') throw new Error('Missing structural synthesis order');
      key = textKey(file) + ordinalKey(offset) + textKey(edge.target);
      if (phase === 'goImplements') key += ordinalKey(order?.ordinal ?? ordinal);
    }
    return { phase: 'synthesis', position: `${SYNTHESIS_OWNER_PREFIX}${synthesisStep[phase]}/${key}` };
  }

  function baseOwner(row: AttemptRow): ReplaySynthesisEdgeOwner | undefined {
    const phase = synthesisEdgePhase(row.metadata);
    const seek = phase === 'registry' ? registryProposals : structuralProposals;
    let first: ReplaySynthesisEdgeOwner | undefined;
    for (const candidate of seek.iterate(`${row.source}>${row.target}`)) {
      const pass = phase === 'registry' ? passes[candidate.pass_index] : ['goMethodContains', 'goImplements'][candidate.pass_index];
      if (typeof pass !== 'string' || (phase !== 'registry' && pass !== phase)) continue;
      const payload = JSON.parse(candidate.edge) as Edge | Pick<SynthesisProposal, 'edge' | 'order'>;
      const { edge, order } = 'edge' in payload ? payload : { edge: payload, order: undefined };
      const attempt = synthesisAttempt(edge);
      if (attempt.source !== row.source || attempt.target !== row.target || attempt.kind !== row.kind ||
          attempt.line !== row.line || attempt.col !== row.col || attempt.metadata !== row.metadata ||
          attempt.provenance !== row.provenance) continue;
      const next = owner(phase, { pass, ordinal: candidate.ordinal, edge, order });
      if (!first || next.position < first.position) first = next;
    }
    return first;
  }

  return { owner, baseOwner };
}
