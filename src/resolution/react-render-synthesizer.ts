import type { QueryBuilder } from '../db/queries';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import type { DerivedRead } from '../shared/resolution-dependencies';
import type { SynthesisProposal } from '../shared/synthesis-proposals';
import type { Edge, Node } from '../types';
import type { MaybeYield } from './cooperative-yield';
import { compareSynthesisPaths } from './event-emitter-synthesizer';
import { SynthesisReads } from './synthesis-reads';
import type { ResolutionContext } from './types';

export const REACT_RENDER_PASS = 'renderEdges';
export const REACT_RENDER_BOUNDARY = 'callback-react-render';
export const REACT_RENDER_OWNER = 'render-owner';
export const REACT_RENDER_PAIR = 'proposal-pair';
const SETSTATE_RE = /this\.setState\s*\(/;

export type ReactRenderQueries = Pick<QueryBuilder, 'getIncomingEdges' | 'getOutgoingEdges' | 'getNodeById'>;
type ReactRenderContext = Pick<ResolutionContext, 'getNodesByName' | 'readFile'>;

export interface ReactRenderPartition extends DerivedPartitionUpdate {
  proposals: readonly SynthesisProposal[];
}

export interface ReactRenderClass {
  owner: Node;
  render: Node;
  children: readonly Node[];
  reads?: SynthesisReads;
}

export function reactRenderReceipt(maxPerChannel: number, proved = true): DerivedRead {
  return { boundary: REACT_RENDER_BOUNDARY, pass: REACT_RENDER_PASS, partition: '',
    lookupKind: 'format', lookupKey: `1/${maxPerChannel}`, empty: !proved };
}

/** The order of QueryBuilder.iterateNodesByKind. */
export function compareReactRenderClasses(a: Node, b: Node): number {
  return compareSynthesisPaths(a.filePath, b.filePath) || a.startLine - b.startLine || compareSynthesisPaths(a.id, b.id);
}

/** The registry's pair encoding lets replay partition `seen` by render ID for extracted method IDs. */
export function canScopeReactRenderClass(candidate: ReactRenderClass): boolean {
  return candidate.children.every(node => !node.id.includes('>'));
}

/** Use the same graph and source reads for a full run and for the selected classes. */
export function createReactRenderEvaluator(
  queries: ReactRenderQueries, ctx: Pick<ReactRenderContext, 'readFile'>, maxPerChannel: number, capture: boolean,
) {
  const seen = new Set<string>();
  let lastSource: string | undefined;
  let lines: string[] = [];

  function readClass(owner: Node): ReactRenderClass | undefined {
    const reads = capture ? new SynthesisReads(REACT_RENDER_BOUNDARY, REACT_RENDER_PASS) : undefined;
    function readChildren() {
      reads?.read('node', owner.id);
      const outgoing = queries.getOutgoingEdges(owner.id, ['contains']);
      reads?.read('outgoing', JSON.stringify([owner.id, 'contains']), outgoing.length === 0);
      const children: Node[] = [];
      for (const { target } of outgoing) {
        const node = queries.getNodeById(target);
        reads?.read('node', target, !node);
        if (node?.kind === 'method') children.push(node);
      }
      const render = children.find(node => node.name === 'render');
      if (!render) return undefined;
      reads?.read(REACT_RENDER_OWNER, render.id);
      return { owner, render, children, reads };
    }
    return reads ? reads.inPartition(owner.id, readChildren) : readChildren();
  }

  function evaluate(candidate: ReactRenderClass): { edges: Edge[]; partition?: ReactRenderPartition } {
    const { owner, render, children, reads } = candidate;
    const edges: Edge[] = [];
    function scanSiblings() {
      for (const method of children) {
        if (edges.length >= maxPerChannel) break;
        if (method.id === render.id) continue;
        const content = ctx.readFile(method.filePath);
        reads?.read('source', method.filePath, content === null);
        if (!content || !method.startLine || !method.endLine) continue;
        if (lastSource !== content) {
          lastSource = content;
          lines = content.split('\n');
        }
        const src = lines.slice(method.startLine - 1, method.endLine).join('\n');
        if (!SETSTATE_RE.test(src)) continue;
        const key = `${method.id}>${render.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          source: method.id, target: render.id, kind: 'calls', line: method.startLine,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'react-render', via: 'setState', registeredAt: `${render.filePath}:${render.startLine}` },
        });
        reads?.read(REACT_RENDER_PAIR, JSON.stringify([method.id, render.id]));
      }
    }
    if (!reads) {
      scanSiblings();
      return { edges };
    }
    reads.inPartition(owner.id, scanSiblings);
    return {
      edges,
      partition: {
        boundary: REACT_RENDER_BOUNDARY, pass: REACT_RENDER_PASS, partition: owner.id,
        reads: reads.reads(owner.id),
        proposals: edges.map((edge, ordinal) => ({ pass: REACT_RENDER_PASS, ordinal, edge,
          order: { partition: owner.id, file: owner.filePath, offset: owner.startLine, tie: owner.id, ordinal } })),
      },
    };
  }
  return { readClass, evaluate };
}

/** Link `this.setState` to the first sibling `render` method, in any language. */
export async function reactRenderEdges(
  queries: ReactRenderQueries, ctx: ReactRenderContext, onYield: MaybeYield, maxPerChannel: number,
  capture?: (partition: ReactRenderPartition) => void,
): Promise<Edge[]> {
  const owners = new Set<string>();
  let scanned = 0;
  for (const node of ctx.getNodesByName('render')) {
    if ((++scanned & 63) === 0) await onYield();
    if (node.kind !== 'method') continue;
    for (const { source } of queries.getIncomingEdges(node.id, ['contains'])) owners.add(source);
  }
  const classes: Node[] = [];
  for (const id of owners) {
    if ((++scanned & 63) === 0) await onYield();
    const owner = queries.getNodeById(id);
    if (owner?.kind === 'class') classes.push(owner);
  }
  classes.sort(compareReactRenderClasses);
  const evaluator = createReactRenderEvaluator(queries, ctx, maxPerChannel, capture !== undefined);
  const edges: Edge[] = [];
  let proved = true;
  for (const cls of classes) {
    if ((++scanned & 63) === 0) await onYield();
    const candidate = evaluator.readClass(cls);
    if (!candidate) continue;
    if (capture && proved) proved = canScopeReactRenderClass(candidate);
    const evaluated = evaluator.evaluate(candidate);
    if (evaluated.partition) capture?.(evaluated.partition);
    for (const edge of evaluated.edges) edges.push(edge);
  }
  if (capture) {
    const ready = reactRenderReceipt(maxPerChannel, proved);
    capture({ boundary: ready.boundary, pass: ready.pass, partition: ready.partition, reads: [ready], proposals: [] });
  }
  return edges;
}
