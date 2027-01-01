import { FLOW_MARK } from '../db/parameter-flow-queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { IncompatibleOrDamaged, parseIntact, requireIntact } from './replay-refusals';
import type { DerivedRead } from './resolution-dependencies';

export const REPLAY_FLOW_ORDER_KEY = 'shared_ruby_flow_output_order';
export const RUBY_FLOW_BOUNDARY = 'pre-parameter-flow';
export const RUBY_FLOW_OUTPUT_PASS = 'ruby-parameter-flow-output';

export type SharedFlowOutputOrder = readonly [callerId: string, decisionIndex: number];

export interface SharedFlowOutput {
  kind: 'edge' | 'failure';
  line: number;
  column: number;
  /** Target node ID for an edge, reference name for a failed occurrence. */
  value: string;
  order: SharedFlowOutputOrder;
}

type Position = readonly [caller: string, decision: number];
type FlowIdentity = { caller: string; line: number; column: number; value: string };

/** Seek a caller's complete output partition, including repeated marked failures. */
export function readSharedFlowOutputOrders(
  prior: { byPartition(boundary: string, pass: string, partition: string): Iterable<DerivedRead> }, callerId: string,
): SharedFlowOutput[] {
  const outputs: SharedFlowOutput[] = [];
  for (const { lookupKind, lookupKey, empty } of prior.byPartition(RUBY_FLOW_BOUNDARY, RUBY_FLOW_OUTPUT_PASS, callerId)) {
    const [kind, line, column, value, index] = parseIntact(lookupKey, 'damaged-ruby-flow-receipt') as unknown[];
    requireIntact(lookupKind === 'order' && !empty && (kind === 'edge' || kind === 'failure') &&
      typeof line === 'number' && typeof column === 'number' && typeof value === 'string' &&
      typeof index === 'number' && Number.isSafeInteger(index) && index >= 0, 'damaged-ruby-flow-receipt');
    outputs.push({ kind, line, column, value, order: [callerId, index] });
  }
  return outputs.sort((a, b) => a.order[1] - b.order[1]);
}

/** SQLite's string order over these keys agrees with JavaScript's UTF-16 order. */
function callerKey(caller: string): string {
  return Buffer.from(caller, 'utf16le').swap16().toString('hex');
}

/** Seek the caller of the requested row and only that caller's published decisions. */
export function openReplayFlowOutputOrder(
  db: SqliteDatabase, stageEdgeTable: string | undefined,
  readOutputs: (caller: string) => readonly SharedFlowOutput[],
) {
  const staged = stageEdgeTable !== undefined;
  const edge = (table: string) => db.prepare(`SELECT source AS caller, line, ifnull(col, 0) AS column, target AS value
    FROM ${table} WHERE id = ? AND kind = 'calls'
    AND CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.parameterFlow') END = 'text'`);
  const localEdge = edge(`main.${stageEdgeTable ?? 'edges'}`);
  const priorEdge = staged ? edge('prior_overlay.edges') : undefined;
  const baseEdge = edge('base.edges');
  const ref = (schema: string) => db.prepare(`SELECT from_node_id AS caller, line, ifnull(col, 0) AS column,
    reference_name AS value FROM ${schema}.unresolved_refs WHERE id = ? AND reference_kind = 'calls'
    AND status = 'failed' AND candidates = ?`);
  const localRef = ref('main');
  const priorRef = staged ? ref('prior_overlay') : undefined;
  const baseRef = ref('base');
  const priorSchema = staged ? 'prior_overlay' : 'main';
  const hideStaged = staged ? `AND NOT EXISTS (SELECT 1 FROM temp.dependency_touched_file f WHERE f.path = r.file_path)
    AND NOT EXISTS (SELECT 1 FROM temp.dependency_withdrawn_ref w WHERE w.id = @sign * r.id)` : '';
  const baseMask = `AND NOT EXISTS (SELECT 1 FROM ${priorSchema}.mask_ref m WHERE m.base_id = r.id)
    AND NOT EXISTS (SELECT 1 FROM ${priorSchema}.mask_node m WHERE m.node_id = r.from_node_id)`;
  const matching = (schema: string, filter: string) => db.prepare(`SELECT r.id FROM ${schema}.unresolved_refs r
    WHERE r.from_node_id = @caller AND r.reference_name = @value AND r.line = @line AND ifnull(r.col, 0) = @column
    AND r.reference_kind = 'calls' AND r.status = 'failed' AND r.candidates = @mark ${filter} ORDER BY r.id`);
  const baseSiblings = matching('base', `${baseMask} ${hideStaged}`);
  const overlaySiblings = staged ? matching('prior_overlay', hideStaged) : undefined;
  const localSiblings = matching('main', '');
  const partitions = new Map<string, readonly SharedFlowOutput[]>();
  const keys = new Map<string, string>();

  function orderFor(kind: SharedFlowOutput['kind'], { caller, line, column, value }: FlowIdentity): SharedFlowOutput[] {
    let rows = partitions.get(caller);
    if (!rows) partitions.set(caller, rows = readOutputs(caller));
    return rows.filter(out => out.kind === kind && out.line === line && out.column === column && out.value === value);
  }
  function position({ order: [caller, decision] }: SharedFlowOutput): Position {
    let key = keys.get(caller);
    if (key === undefined) keys.set(caller, key = callerKey(caller));
    return [key, decision];
  }
  return {
    edge(id: number): Position | undefined {
      const localRow = id < 0 ? undefined : localEdge.get(id) as FlowIdentity | undefined;
      const payload = (id < 0 ? baseEdge.get(-id) : localRow ?? priorEdge?.get(id)) as FlowIdentity | undefined;
      if (!payload) return undefined;
      const outputs = orderFor('edge', payload);
      if (outputs.length !== 1) {
        // A row this sync staged is the planner's own output; a published row disagrees with its stored order.
        if (staged && localRow) throw new Error(`Unproved staged Ruby flow edge order for ${id}`);
        throw new IncompatibleOrDamaged('unproved-ruby-flow-output-order');
      }
      return position(outputs[0]!);
    },
    reference(id: number): Position | undefined {
      const localRow = id < 0 ? undefined : localRef.get(id, FLOW_MARK) as FlowIdentity | undefined;
      const payload = (id < 0 ? baseRef.get(-id, FLOW_MARK) : localRow ?? priorRef?.get(id, FLOW_MARK)) as FlowIdentity | undefined;
      if (!payload) return undefined;
      const outputs = orderFor('failure', payload);
      const args = { ...payload, mark: FLOW_MARK };
      const base = baseSiblings.all(staged ? { ...args, sign: -1 } : args).map(row => -row.id);
      const prior = overlaySiblings?.all({ ...args, sign: 1 }).map(row => row.id) ?? [];
      const local = localSiblings.all(args).map(row => row.id);
      const ids = [...base, ...prior, ...local];
      const index = ids.indexOf(id);
      if (outputs.length !== ids.length || index < 0) {
        if (staged && localRow) throw new Error(`Unproved staged Ruby flow failure order for ${id}`);
        throw new IncompatibleOrDamaged('unproved-ruby-flow-output-order');
      }
      return position(outputs[index]!);
    },
  };
}
