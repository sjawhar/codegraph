import type { QueryBuilder } from '../db/queries';
import type { Edge, Node, NodeKind } from '../types';
import type { MaybeYield } from './cooperative-yield';

export const GO_RECEIVER_KINDS: readonly NodeKind[] = ['struct', 'class', 'interface', 'enum', 'type_alias'];

export interface ReceiverKey {
  directory: string;
  name: string;
}

export interface OwnershipCandidate {
  id: string;
}

export interface GoOwnershipRead {
  method: Node;
  receiver: ReceiverKey | null;
  parents: Array<{ id: string; kind: NodeKind | null }>;
  candidates: readonly OwnershipCandidate[];
}

export interface GoOwnershipPass {
  before?: () => void;
  after?: () => void;
  methods?: Iterable<Node>;
  lookup?: (key: ReceiverKey) => readonly OwnershipCandidate[];
  observe?: (read: GoOwnershipRead) => void;
  insert?: (edges: Edge[], queries: QueryBuilder) => void;
}

export function goOwnershipDirectory(file: string): string {
  const normalized = file.replace(/\\/g, '/');
  const last = normalized.lastIndexOf('/');
  return last < 0 ? '' : normalized.slice(0, last);
}

export function goMethodReceiver(method: Node): ReceiverKey | null {
  const separator = method.qualifiedName?.lastIndexOf('::') ?? -1;
  return separator > 0 ? { directory: goOwnershipDirectory(method.filePath), name: method.qualifiedName.slice(0, separator) } : null;
}

/** Run the same owner selection with either the full or the indexed fact source. */
export async function goCrossFileMethodContainsEdges(queries: QueryBuilder, onYield: MaybeYield, pass?: GoOwnershipPass): Promise<Edge[]> {
  let visited = 0;
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const observe = pass?.observe;
  for (const method of pass?.methods ?? queries.iterateNodesByKindIn('method', ['go'])) {
    if ((++visited & 63) === 0) await onYield();
    const receiver = goMethodReceiver(method);
    const parents: GoOwnershipRead['parents'] | undefined = observe ? [] : undefined;
    let candidates: readonly OwnershipCandidate[] = [];
    if (receiver) {
      const incoming = queries.getIncomingEdges(method.id, ['contains']);
      const hasTypeParent = incoming.some(edge => {
        const kind = queries.getNodeById(edge.source)?.kind ?? null;
        parents?.push({ id: edge.source, kind });
        return kind !== null && GO_RECEIVER_KINDS.includes(kind);
      });
      if (!hasTypeParent) {
        const eligible = (node: Node) => node.language === 'go' && GO_RECEIVER_KINDS.includes(node.kind) &&
          goOwnershipDirectory(node.filePath) === receiver.directory;
        if (pass?.lookup) candidates = pass.lookup(receiver);
        else if (observe) candidates = queries.getNodesByName(receiver.name).filter(eligible);
        else {
          const first = queries.getNodesByName(receiver.name).find(eligible);
          if (first) candidates = [first];
        }
      }
    }
    if (observe && parents) observe({ method, receiver, parents, candidates });
    const owner = candidates[0];
    if (!owner) continue;
    const key = `${owner.id}>${method.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ source: owner.id, target: method.id, kind: 'contains', line: method.startLine,
      metadata: { synthesizedBy: 'go-method-contains' } });
  }
  return edges;
}
