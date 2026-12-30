import type { QueryBuilder } from '../db/queries';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import type { SynthesisProposal } from '../shared/synthesis-proposals';
import type { Edge, Node } from '../types';
import { escapeRegExp } from '../utils';
import type { MaybeYield } from './cooperative-yield';
import { linesOf } from './synth-utils';
import { SynthesisReads } from './synthesis-reads';
import type { ResolutionContext } from './types';

export const FIELD_CHANNEL_PASS = 'fieldEdges';
export const FIELD_CHANNEL_BOUNDARY = 'callback-field-channel-v1';
export const FIELD_CHANNEL_PAIR = 'proposal-pair';
export const MAX_CALLBACKS_PER_CHANNEL = 40;
export const FIELD_CHANNEL_RECEIPT = { partition: '', lookupKind: 'complete', lookupKey: '' } as const;

const REGISTRAR_NAME = /^(on[A-Z]\w*|subscribe|addListener|addEventListener|register|watch|listen|addCallback)$/;
const DISPATCHER_NAME = /(emit|trigger|notify|dispatch|fire|publish|flush)/i;
const KINDS = ['method', 'function'] as const;

type FieldChannelQueries = Pick<QueryBuilder, 'getIncomingEdges' | 'getOutgoingEdges' | 'getNodeById'>;
type FieldChannelContext = Pick<ResolutionContext, 'readFile'>;
interface FieldChannelPartition extends DerivedPartitionUpdate {
  proposals: readonly SynthesisProposal[];
}
type Capture = (partition: FieldChannelPartition) => void;

export function isFieldChannelName(name: string): boolean {
  return REGISTRAR_NAME.test(name) || DISPATCHER_NAME.test(name);
}

function dispatcherField(source: string): string | undefined {
  const forOf = source.match(/\bof\s+(?:Array\.from\(\s*)?this\.(\w+)/);
  if (forOf && /\b\w+\s*\(/.test(source)) return forOf[1];
  return source.match(/this\.(\w+)\.forEach\(/)?.[1];
}

async function evaluateFieldChannels(
  nodes: Iterable<Node>, queries: FieldChannelQueries, context: FieldChannelContext, onYield: MaybeYield,
  capture?: Capture,
): Promise<Edge[]> {
  const reads = new SynthesisReads(FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PASS, capture !== undefined);
  const proposalsByFile = new Map<string, SynthesisProposal[]>();
  const registrars: { node: Node; field: string }[] = [];
  const dispatchers = new Map<string, Node[]>();
  const edges: Edge[] = [];
  const seen = new Set<string>();
  let lastFile: string | undefined;
  let lastLines: readonly string[] | undefined;

  function sourceLines(file: string): readonly string[] | undefined {
    if (file !== lastFile) {
      lastFile = file;
      const source = context.readFile(file);
      lastLines = source === null ? undefined : linesOf(source);
    }
    return lastLines;
  }

  let scanned = 0;
  for (const node of nodes) {
    if ((++scanned & 255) === 0) await onYield();
    const isRegistrar = REGISTRAR_NAME.test(node.name);
    const isDispatcher = DISPATCHER_NAME.test(node.name);
    if (!isRegistrar && !isDispatcher) continue;
    const file = node.filePath;
    const lines = sourceLines(file);
    const body = lines && node.startLine && node.endLine ? lines.slice(node.startLine - 1, node.endLine).join('\n') : '';
    const registered = isRegistrar ? body.match(/this\.(\w+)\.(?:add|push|set)\(/)?.[1] : undefined;
    const dispatched = isDispatcher ? dispatcherField(body) : undefined;
    if (registered) registrars.push({ node, field: registered });
    if (dispatched) {
      const channel = JSON.stringify([file, dispatched]);
      let members = dispatchers.get(channel);
      if (!members) dispatchers.set(channel, (members = []));
      members.push(node);
    }
    if (capture && (registered || dispatched || !lines)) {
      if (!proposalsByFile.has(file)) proposalsByFile.set(file, []);
      reads.inPartition(file, () => {
        reads.read('graph-file', file);
        reads.read('source', file, !lines);
        if (registered) reads.read('candidate', JSON.stringify(['registrar', node.id, registered]));
        if (dispatched) reads.read('candidate', JSON.stringify(['dispatcher', node.id, dispatched]));
      });
    }
  }

  let previousCaller: string | undefined;
  let referenceSites = new Map<number, Map<string, Edge[]>>();
  function functionReferences(caller: string, line: number, name: string): readonly Edge[] {
    if (previousCaller !== caller) {
      previousCaller = caller;
      referenceSites = new Map();
      for (const ref of queries.getOutgoingEdges(caller, ['references'])) {
        const refName = ref.metadata?.refName;
        if (ref.line === undefined || ref.metadata?.fnRef !== true || typeof refName !== 'string') continue;
        let byName = referenceSites.get(ref.line);
        if (!byName) referenceSites.set(ref.line, (byName = new Map()));
        let refs = byName.get(refName);
        if (!refs) byName.set(refName, (refs = []));
        refs.push(ref);
      }
    }
    const refs = referenceSites.get(line)?.get(name) ?? [];
    if (capture) {
      reads.read('outgoing', JSON.stringify([caller, 'references']), refs.length === 0);
      reads.read('function-reference', JSON.stringify([caller, line, name]), refs.length === 0);
    }
    return refs;
  }

  for (const { node: registrar, field } of registrars) {
    const pause = onYield();
    if (pause) await pause;
    const file = registrar.filePath;
    const members = dispatchers.get(JSON.stringify([file, field]));
    if (!members) continue;
    reads.inPartition(file, () => {
      const argRe = new RegExp(`${escapeRegExp(registrar.name)}\\s*\\(\\s*(this\\.\\w+|\\w+)\\s*(?=[,)])`);
      const incoming = queries.getIncomingEdges(registrar.id, ['calls']);
      if (capture) reads.read('incoming', JSON.stringify([registrar.id, 'calls']), incoming.length === 0);
      let added = 0;
      for (const call of incoming) {
        // The cap is checked between calls. The current call can add more than one pair.
        if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
        if (!call.line) continue;
        const caller = queries.getNodeById(call.source);
        reads.read('node', call.source, !caller);
        if (!caller) continue;
        const lines = sourceLines(caller.filePath);
        reads.read('source', caller.filePath, !lines);
        const line = lines?.[call.line - 1];
        if (capture) reads.read('caller-line', JSON.stringify([caller.filePath, call.line]), line === undefined);
        const argument = line?.match(argRe)?.[1];
        if (!argument) continue;
        // Use the actual reference at this site, including the receiver's binding.
        const refs = functionReferences(caller.id, call.line, argument);
        if (refs.length !== 1) continue;
        const ref = refs[0]!;
        const handler = queries.getNodeById(ref.target);
        reads.read('node', ref.target, !handler);
        if (!handler || (handler.kind !== 'method' && handler.kind !== 'function')) continue;
        if (!argument.startsWith('this.') && handler.filePath !== caller.filePath && ref.metadata?.resolvedBy !== 'import') continue;
        for (const dispatcher of members) {
          if (dispatcher.id === handler.id) continue;
          const key = `${dispatcher.id}>${handler.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const edge: Edge = {
            source: dispatcher.id, target: handler.id, kind: 'calls', line: dispatcher.startLine,
            provenance: 'heuristic',
            metadata: { synthesizedBy: 'callback', via: registrar.name, field, registeredAt: `${caller.filePath}:${call.line}` },
          };
          edges.push(edge);
          if (capture) {
            reads.read(FIELD_CHANNEL_PAIR, JSON.stringify([edge.source, edge.target]));
            proposalsByFile.get(file)!.push({ pass: FIELD_CHANNEL_PASS, ordinal: added, edge, order: {
              partition: file, file, priority: registrar.kind === 'method' ? 0 : 1,
              offset: registrar.startLine, tie: registrar.id, ordinal: added,
            } });
          }
          added++;
        }
      }
    });
  }

  for (const [partition, proposals] of proposalsByFile) {
    capture!({ boundary: FIELD_CHANNEL_BOUNDARY, pass: FIELD_CHANNEL_PASS, partition, reads: reads.reads(partition), proposals });
  }
  return edges;
}

export async function fieldChannelEdges(
  queries: FieldChannelQueries & Pick<QueryBuilder, 'iterateNodesByKind'>,
  context: FieldChannelContext, onYield: MaybeYield, capture?: Capture,
): Promise<Edge[]> {
  function* nodes(): IterableIterator<Node> {
    for (const kind of KINDS) yield* queries.iterateNodesByKind(kind);
  }
  const edges = await evaluateFieldChannels(nodes(), queries, context, onYield, capture);
  if (capture) {
    const ready = { boundary: FIELD_CHANNEL_BOUNDARY, pass: FIELD_CHANNEL_PASS, ...FIELD_CHANNEL_RECEIPT };
    capture({ ...ready, reads: [{ ...ready, empty: false }], proposals: [] });
  }
  return edges;
}

export async function fieldChannelFile(
  queries: FieldChannelQueries & Pick<QueryBuilder, 'getNodesByFile'>,
  context: FieldChannelContext, file: string, onYield: MaybeYield,
): Promise<FieldChannelPartition | undefined> {
  const inFile = queries.getNodesByFile(file);
  function* nodes(): IterableIterator<Node> {
    // The keyed query has the same start-line and ID order as the full iterator.
    for (const kind of KINDS) for (const node of inFile) if (node.kind === kind) yield node;
  }
  let result: FieldChannelPartition | undefined;
  await evaluateFieldChannels(nodes(), queries, context, onYield, partition => { result = partition; });
  return result;
}
