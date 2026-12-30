import type { QueryBuilder } from '../db/queries';
import {
  C_FN_PTR_PASS, cFnPointerDispatchEdges, cFnPtrNamedFunctions, isCFnPtrFile, isCFnPtrFunction, isCFnPtrStruct,
  type CFnPtrSynthesisCapture,
} from '../resolution/c-fnptr-synthesizer';
import type { MaybeYield } from '../resolution/cooperative-yield';
import type { ResolutionContext } from '../resolution/types';
import type { Edge, Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { PriorSynthesisProposals } from './replay-synthesis-proposals';
import type { DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { OrderedSynthesisPass } from './synthesis-proposals';
import { digestText } from './witnesses';

const BOUNDARY = 'callback-after-go-implements';
const FORMAT = 'c-fnptr-retention-v1';
const INCLUDE_INPUTS = 'include-inputs';

type FileNodes = Parameters<CFnPtrSynthesisCapture['fileNodes']>[0];
type ReadKind = 'indexed-file' | 'source' | 'path-exists' | FileNodes | 'name';
type Answer = readonly [fingerprint: string, empty: boolean];
type Address = Readonly<{ kind: string; key: string }>;

function filePartition(file: string): string {
  return JSON.stringify(['file', file]);
}

function namePartition(name: string): string {
  return JSON.stringify(['name', name]);
}

function sourceAnswer(text: string | null): Answer {
  return [digestText(text), text === null];
}

function existenceAnswer(exists: boolean): Answer {
  return [exists ? '1' : '0', !exists];
}

function fileNodesAnswer(kind: FileNodes, nodes: readonly Node[]): Answer {
  // QueryBuilder orders both per-file reads and kind scans by start_line, id
  // within each file. Struct linking takes that sequence by file within each
  // kind, and only visits ids whose body the per-file sweep could parse.
  const rows = kind === 'structs'
    ? nodes.filter(isCFnPtrStruct).map(n => [n.kind, n.id, n.name, n.startLine, n.endLine])
    : nodes.filter(isCFnPtrFunction).map(n => [n.id, n.filePath, n.startLine, n.endLine]);
  return [digestText(JSON.stringify(rows)), rows.length === 0];
}

function nameAnswer(nodes: readonly Node[]): Answer {
  return [digestText(JSON.stringify(nodes.map(n => [n.id, n.filePath]))), nodes.length === 0];
}

/** Record the reads during the cold evaluation and keep its original proposal order. */
export async function captureCFnPtrSynthesis(
  queries: QueryBuilder, context: ResolutionContext, onYield: MaybeYield, onFraction?: (fraction: number) => void,
): Promise<OrderedSynthesisPass & { edges: Edge[] }> {
  const files = new Set<string>();
  const observed = new Map<string, { kind: ReadKind; key: string; answer: Answer }>();
  let consistent = true;
  function observe(kind: ReadKind, key: string, answer: Answer): void {
    const address = JSON.stringify([kind, key]);
    const previous = observed.get(address)?.answer;
    if (previous === undefined) observed.set(address, { kind, key, answer });
    else if (previous[0] !== answer[0] || previous[1] !== answer[1]) consistent = false;
  }
  const edges = await cFnPointerDispatchEdges(queries, context, onYield, onFraction, {
    files(ordered) {
      for (const [ordinal, file] of ordered.entries()) {
        files.add(file);
        observe('indexed-file', file, [String(ordinal), false]);
      }
    },
    source: (file, text) => observe('source', file, sourceAnswer(text)),
    exists: (file, exists) => observe('path-exists', file, existenceAnswer(exists)),
    fileNodes: (kind, file, nodes) => observe(kind, file, fileNodesAnswer(kind, nodes)),
    name: (name, candidates) => observe('name', name, nameAnswer(candidates)),
  });
  const attempts = edges.map((edge, ordinal) => ({ pass: C_FN_PTR_PASS, ordinal, edge }));
  const grouped = new Map<string, DerivedRead[]>();
  function add(partition: string, lookupKind: string, lookupKey: string, empty: boolean): void {
    let reads = grouped.get(partition);
    if (!reads) grouped.set(partition, reads = []);
    reads.push({ boundary: BOUNDARY, pass: C_FN_PTR_PASS, partition, lookupKind, lookupKey, empty });
  }
  if (consistent) {
    let externalReads = 0;
    for (const { kind, key, answer: [value, empty] } of observed.values()) {
      if (kind === 'name') add(namePartition(key), kind, value, empty);
      else if (files.has(key)) add(filePartition(key), kind, value, empty);
      else {
        add(INCLUDE_INPUTS, kind, JSON.stringify([key, value]), empty);
        externalReads++;
      }
    }
    add('', FORMAT, String(externalReads), false);
  }
  const derivedPartitions = Array.from(grouped, ([partition, reads]) => ({
    boundary: BOUNDARY, pass: C_FN_PTR_PASS, partition, reads,
  }));
  return { edges, attempts, derivedPartitions };
}

export interface ScopedCFnPtrSynthesisInput {
  queries: Pick<QueryBuilder, 'getFileByPath'>;
  context: Pick<ResolutionContext, 'readFile' | 'fileExists' | 'getNodesInFile' | 'getNodesByName'>;
  prior: Pick<PriorSynthesisProposals, 'hasReplacement'>;
  priorReads: ScopedSynthesisInput['prior'];
  /** Complete changed path and node domains relative to the effective predecessor. */
  changedFiles: Iterable<string>;
  changedNodes: Iterable<Node>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  /** Indexed source or C graph owner paths that differ from the immutable base. */
  changedFilesFromBase: Iterable<string>;
  activePasses: ReadonlySet<string>;
  cFnPtrActive: boolean;
  onYield: MaybeYield;
}

interface ScopedCFnPtrSynthesis {
  settledPasses: readonly string[];
  derivedPartitions: readonly DerivedPartitionUpdate[];
  proposalReplacements: readonly [];
  registryUpdates: readonly [];
  unproved?: Address;
}

function sameAnswer(read: DerivedRead, [fingerprint, empty]: Answer): boolean {
  return read.lookupKey === fingerprint && read.empty === empty;
}

/** Keep inherited proposals when the complete delta and external probes prove every input equal. */
export async function planScopedCFnPtrSynthesis(input: ScopedCFnPtrSynthesisInput): Promise<ScopedCFnPtrSynthesis> {
  const { context, queries, priorReads, onYield } = input;
  const retained: ScopedCFnPtrSynthesis = {
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [],
  };
  const unproved = (kind: string, key: string) => ({ ...retained, unproved: { kind, key } });
  if (!input.activePasses.has(C_FN_PTR_PASS)) return retained;
  if (!input.cFnPtrActive) return unproved('language-gate', C_FN_PTR_PASS);
  // A replacement can withdraw a base proposal or supply a new payload. This
  // receipt only proves the ordered cold attempts that it was sealed with.
  if (input.prior.hasReplacement(C_FN_PTR_PASS)) return unproved('proposal-replacement', C_FN_PTR_PASS);

  const readPartition = (partition: string) => [...priorReads.byPartition(BOUNDARY, C_FN_PTR_PASS, partition)];
  const ready = readPartition('');
  const count = Number(ready[0]?.lookupKey);
  if (ready.length !== 1 || ready[0]?.lookupKind !== FORMAT || ready[0].empty ||
      !Number.isSafeInteger(count) || count < 0 || ready[0].lookupKey !== String(count)) {
    return unproved('receipt', FORMAT);
  }

  const files = new Set<string>();
  const names = new Set<string>();
  for (const file of input.changedFiles) if (isCFnPtrFile(file)) files.add(file);
  for (const node of input.changedNodes) {
    if (!isCFnPtrFile(node.filePath)) continue;
    files.add(node.filePath);
    if (isCFnPtrFunction(node)) names.add(node.name);
  }
  for (const { kind, key } of input.changedLookups) {
    if (kind === 'name') names.add(key);
    if ((kind === 'graph-file' || kind === 'source' || kind === 'path-exists') && isCFnPtrFile(key)) files.add(key);
  }
  // The indexed order is ORDER BY path: the complete membership delta
  // can prove it equal by point seeks, even when the extraction order moves.
  for (const file of files) {
    await onYield();
    const rows = readPartition(filePartition(file));
    const byKind = new Map(rows.map(read => [read.lookupKind, read]));
    const member = byKind.get('indexed-file');
    if ((queries.getFileByPath(file) !== null) !== (member !== undefined)) return unproved('indexed-file', file);
    if (!member && !rows.length) continue;
    const source = byKind.get('source');
    if (!member || member.empty || !source || byKind.size !== rows.length) return unproved('receipt', file);
    if (!sameAnswer(source, sourceAnswer(context.readFile(file)))) return unproved('source', file);
    const exists = byKind.get('path-exists');
    if (exists && !sameAnswer(exists, existenceAnswer(context.fileExists(file)))) return unproved('path-exists', file);
    const structs = byKind.get('structs');
    const functions = byKind.get('functions');
    if (structs || functions) {
      const nodes = context.getNodesInFile(file);
      if (structs && !sameAnswer(structs, fileNodesAnswer('structs', nodes))) return unproved('structs', file);
      if (functions && !sameAnswer(functions, fileNodesAnswer('functions', nodes))) return unproved('functions', file);
    }
  }
  for (const name of names) {
    await onYield();
    const reads = readPartition(namePartition(name));
    if (!reads.length) continue;
    if (reads.length !== 1 || reads[0]!.lookupKind !== 'name') return unproved('receipt', name);
    if (!sameAnswer(reads[0]!, nameAnswer(cFnPtrNamedFunctions(context, name)))) return unproved('name', name);
  }

  // The snapshot's path delta does not cover everything the evaluator probes.
  // In particular an ignored .def can change, and a missing local include can
  // appear and shadow a root fallback, without an indexed path changing.
  const includes = readPartition(INCLUDE_INPUTS);
  if (includes.length !== count) return unproved('receipt', INCLUDE_INPUTS);
  for (const read of includes) {
    const { lookupKind: kind } = read;
    if (kind !== 'source' && kind !== 'path-exists') return unproved('receipt', INCLUDE_INPUTS);
    let decoded: unknown;
    try { decoded = JSON.parse(read.lookupKey); } catch { return unproved('receipt', INCLUDE_INPUTS); }
    if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== 'string' || typeof decoded[1] !== 'string') {
      return unproved('receipt', INCLUDE_INPUTS);
    }
    const [file, value] = decoded;
    const answer = kind === 'source' ? sourceAnswer(context.readFile(file)) : existenceAnswer(context.fileExists(file));
    if (value !== answer[0] || read.empty !== answer[1]) return unproved(kind, file);
    await onYield();
  }
  // Exact replay can preserve every visible winner while changing losing
  // attempts. It does not publish an ordered replacement receipt for this pass.
  for (const file of input.changedFilesFromBase) {
    if (isCFnPtrFile(file)) return unproved('base-relative-file', file);
  }
  return { ...retained, settledPasses: [C_FN_PTR_PASS] };
}
