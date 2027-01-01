import type { QueryBuilder } from '../db/queries';
import type { DerivedRead } from '../shared/resolution-dependencies';
import type { Edge, Node, NodeKind } from '../types';
import type { MaybeYield } from './cooperative-yield';
import { compareSynthesisPaths } from './event-emitter-synthesizer';

export const GO_OWNERSHIP_BOUNDARY = 'callback-before-go-ownership';
export const GO_OWNERSHIP_PASS = 'goMethodContains';
export const GO_OWNERSHIP_MEMBER = 'go-ownership-member';
const TYPE_KINDS = new Set<NodeKind>(['struct', 'class', 'interface', 'enum', 'type_alias']);

function dirOf(file: string): string {
  return file.slice(0, Math.max(0, file.replace(/\\/g, '/').lastIndexOf('/')));
}

/**
 * Go defines a receiver type in the same package directory as its methods.
 * The extractor attaches methods declared in the type's own file.
 */
export function goOwnershipKey(node: Node): string | undefined {
  if (node.language !== 'go') return undefined;
  if (TYPE_KINDS.has(node.kind)) return JSON.stringify([dirOf(node.filePath), node.name]);
  if (node.kind !== 'method') return undefined;
  const sep = node.qualifiedName.lastIndexOf('::');
  if (sep > 0) return JSON.stringify([dirOf(node.filePath), node.qualifiedName.slice(0, sep)]);
  return undefined;
}

/** A synthesized owner edge with the order keyed replay keys it by (replay-synthesis-proposals.ts withStructuralOrder). */
export interface GoOwnershipProposal {
  edge: Edge;
  order: { partition: string; file: string; offset: number; ordinal: 0 };
}

export interface OwnershipPartition {
  partition: string;
  reads: DerivedRead[];
  edges: Edge[];
  proposals: GoOwnershipProposal[];
}

interface OwnershipCapture {
  read(partition: string, kind: string, key: string, empty?: boolean): void;
}

function readOwner(
  queries: QueryBuilder, method: Node, partition: string, owner: Node | undefined, capture?: OwnershipCapture,
): Edge | undefined {
  capture?.read(partition, GO_OWNERSHIP_MEMBER, method.id);
  capture?.read(partition, 'graph-file', method.filePath);
  const incoming = queries.getIncomingEdges(method.id, ['contains']);
  capture?.read(partition, 'incoming', JSON.stringify([method.id, 'contains']), incoming.length === 0);
  for (const edge of incoming) {
    const parent = queries.getNodeById(edge.source);
    capture?.read(partition, 'node', edge.source, parent == null);
    if (parent && TYPE_KINDS.has(parent.kind)) return undefined;
  }

  // All declarations in the directory are inventoried, even when no current
  // method reads them. The first declaration uses the original BINARY order.
  capture?.read(partition, 'go-receiver', partition, owner === undefined);
  if (!owner) return undefined;
  const edge: Edge = { source: owner.id, target: method.id, kind: 'contains', line: method.startLine,
    metadata: { synthesizedBy: 'go-method-contains' } };
  capture?.read(partition, 'proposal-pair', JSON.stringify([edge.source, edge.target]));
  return edge;
}

export async function goCrossFileMethodContainsEdges(
  queries: QueryBuilder, onYield: MaybeYield, output?: (partition: OwnershipPartition) => void,
  scope?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Edge[]> {
  const edges: Edge[] = [];
  const partitions = new Map<string, { edges: Edge[]; proposals: GoOwnershipProposal[]; reads: Map<string, DerivedRead> }>();
  const get = (key: string) => {
    let value = partitions.get(key);
    if (!value) partitions.set(key, value = { edges: [], proposals: [], reads: new Map() });
    return value;
  };
  const capture: OwnershipCapture | undefined = output && {
    read(partition, lookupKind, lookupKey, empty = false) {
      const { reads } = get(partition);
      const key = JSON.stringify([lookupKind, lookupKey]);
      if (empty || !reads.has(key)) reads.set(key, { boundary: GO_OWNERSHIP_BOUNDARY, pass: GO_OWNERSHIP_PASS, partition, lookupKind, lookupKey, empty });
    },
  };
  const owners = new Map<string, Node>();
  const addOwner = (partition: string, node: Node): void => {
    capture?.read(partition, GO_OWNERSHIP_MEMBER, node.id);
    capture?.read(partition, 'graph-file', node.filePath);
    const earlier = owners.get(partition);
    if (!earlier || compareNodes(node, earlier) < 0) owners.set(partition, node);
  };
  let methods: Iterable<Node>;
  if (scope) {
    const scopedMethods = new Map<string, Node>();
    for (const [partition, ids] of scope) {
      get(partition);
      for (const id of ids) {
        const node = queries.getNodeById(id);
        if (!node || goOwnershipKey(node) !== partition) continue;
        if (node.kind === 'method') scopedMethods.set(id, node);
        else addOwner(partition, node);
      }
      await onYield();
    }
    methods = [...scopedMethods.values()].sort(compareNodes);
  } else {
    let scanned = 0;
    for (const node of queries.iterateNodesByKindIn([...TYPE_KINDS], ['go'])) {
      if ((++scanned & 63) === 0) await onYield();
      const partition = goOwnershipKey(node);
      if (partition !== undefined) addOwner(partition, node);
    }
    methods = queries.iterateNodesByKindIn('method', ['go']);
  }
  let scanned = 0;
  for (const method of methods) {
    if ((++scanned & 63) === 0) await onYield();
    const partition = goOwnershipKey(method);
    if (partition === undefined) continue;
    const edge = readOwner(queries, method, partition, owners.get(partition), capture);
    if (!edge) continue;
    edges.push(edge);
    if (output) {
      const value = get(partition);
      value.edges.push(edge);
      value.proposals.push({ edge, order: { partition, file: method.filePath, offset: method.startLine, ordinal: 0 } });
    }
  }
  if (output) {
    for (const [partition, { reads, edges, proposals }] of partitions) {
      output({ partition, reads: [...reads.values()], edges, proposals });
    }
  }
  return edges;
}

function compareNodes(a: Node, b: Node): number {
  return compareSynthesisPaths(a.filePath, b.filePath) || a.startLine - b.startLine || compareSynthesisPaths(a.id, b.id);
}
