import type { QueryBuilder } from '../db/queries';
import {
  C_FN_PTR_PASS, cFnPointerDispatchEdges, cFnPtrNamedFunctions, isCFnPtrFile, isCFnPtrFunction, isCFnPtrStruct,
  type CFnPtrSynthesisCapture,
} from '../resolution/c-fnptr-synthesizer';
import { compareSynthesisPaths } from '../resolution/event-emitter-synthesizer';
import type { MaybeYield } from '../resolution/cooperative-yield';
import type { ResolutionContext } from '../resolution/types';
import type { Edge, Node } from '../types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { PriorSynthesisProposals } from './replay-synthesis-proposals';
import type { DerivedRead } from './resolution-dependencies';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { OrderedSynthesisPass, SynthesisProposal, SynthesisProposalReplacement } from './synthesis-proposals';
import { digestText } from './witnesses';

const BOUNDARY = 'callback-after-go-implements';
const FORMAT = 'c-fnptr-retention-v1';
const INCLUDE_INPUTS = 'include-inputs';

type FileNodes = 'structs' | 'functions';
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


export interface ScopedCFnPtrSynthesisInput {
  queries: QueryBuilder;
  context: ResolutionContext;
  prior: Pick<PriorSynthesisProposals, 'hasReplacement' | 'seek'>;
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
  /** Exact source paths changed since the effective predecessor, before source-order adjustments. */
  changedSourcePaths?: Iterable<string>;
}

interface ScopedCFnPtrSynthesis {
  settledPasses: readonly string[];
  derivedPartitions: readonly DerivedPartitionUpdate[];
  proposalReplacements: readonly SynthesisProposalReplacement[];
  registryUpdates: NonNullable<ScopedSynthesisInput['registryUpdates']>;
  unproved?: Address;
  work?: CFnPtrReplayWork;
}

function sameAnswer(read: DerivedRead, [fingerprint, empty]: Answer): boolean {
  return read.lookupKey === fingerprint && read.empty === empty;
}

/** A v1 receipt can still prove its original cold proposals unaffected. */
async function retainLegacyCFnPtrSynthesis(input: ScopedCFnPtrSynthesisInput): Promise<ScopedCFnPtrSynthesis> {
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

const SCOPE = 'c-fnptr-file-scope-v2';
const EXTERNAL = 'c-fnptr-external-probe-v2';
const MEMBER = 'indexed-file';
const PAIR = 'proposal-pair';
const READ = 'table-read';
const WRITE = 'table-write';
// The older marker cannot prove every owner of cached macro and include reads.
const SCOPE_FORMAT = 'format-v3';
type ProbeKind = 'source' | 'path-exists';
type FileReceipt = { reads: Map<string, DerivedRead>; proposals: SynthesisProposal[] };
type Probe = { kind: ProbeKind; file: string; answer: Answer };

export interface CFnPtrReplayWork {
  evaluatedFiles: number;
  evaluationRounds: number;
  postingRows: number;
  externalProbeRevalidations: number;
  /** All eligible paths are affected when the C/C++ language gate flips. */
  languageGateMembers: number;
  proposalsReplaced: number;
}

function scopeMarker(active: boolean): DerivedPartitionUpdate {
  return {
    boundary: SCOPE, pass: C_FN_PTR_PASS, partition: '', reads: [{
      boundary: SCOPE, pass: C_FN_PTR_PASS, partition: '', lookupKind: SCOPE_FORMAT,
      lookupKey: active ? 'active' : 'inactive', empty: false,
    }],
  };
}

function probePartition(key: string, probe?: Probe): DerivedPartitionUpdate {
  const boundary = EXTERNAL;
  const pass = C_FN_PTR_PASS;
  const reads: DerivedRead[] = [];
  if (probe) {
    reads.push({ boundary, pass, partition: key, lookupKind: 'listed', lookupKey: '', empty: false },
      { boundary, pass, partition: key, lookupKind: 'answer', lookupKey: probe.answer[0], empty: probe.answer[1] });
  }
  return { boundary, pass, partition: key, reads };
}

class CFnPtrReceipts implements CFnPtrSynthesisCapture {
  readonly files = new Map<string, FileReceipt>();
  readonly probes = new Map<string, Probe>();
  readonly attempts: SynthesisProposal[] = [];

  constructor(private readonly isIndexed: (file: string) => boolean) {}

  private file(path: string): FileReceipt {
    let receipt = this.files.get(path);
    if (!receipt) {
      receipt = { reads: new Map(), proposals: [] };
      this.files.set(path, receipt);
    }
    return receipt;
  }

  post(partition: string, lookupKind: string, lookupKey: string, empty = false): void {
    const rows = this.file(partition).reads;
    const key = JSON.stringify([lookupKind, lookupKey]);
    const previous = rows.get(key);
    if (!previous || (previous.empty && !empty)) {
      rows.set(key, { boundary: SCOPE, pass: C_FN_PTR_PASS, partition, lookupKind, lookupKey, empty });
    }
  }

  input(owner: string, kind: ProbeKind | 'name', key: string, empty: boolean): void {
    this.post(owner, kind, key, empty);
  }

  private probe(kind: ProbeKind, file: string, answer: Answer): void {
    const key = JSON.stringify([kind, file]);
    const prior = this.probes.get(key);
    if (prior && (prior.answer[0] !== answer[0] || prior.answer[1] !== answer[1])) {
      throw new Error('C function-pointer include changed during synthesis');
    }
    this.probes.set(key, { kind, file, answer });
  }

  source(file: string, text: string | null): void {
    if (!this.isIndexed(file)) this.probe('source', file, sourceAnswer(text));
  }

  exists(file: string, exists: boolean): void {
    if (!this.isIndexed(file)) this.probe('path-exists', file, existenceAnswer(exists));
  }

  table(owner: string, operation: 'read' | 'write', table: string, key: string, empty: boolean): void {
    this.post(owner, operation === 'read' ? READ : WRITE, JSON.stringify([table, key]), empty);
  }

  edge(file: string, edge: Edge): void {
    const { proposals } = this.file(file);
    const ordinal = proposals.length;
    const proposal = { pass: C_FN_PTR_PASS, ordinal, edge, order: { partition: file, file, offset: 0, ordinal } };
    proposals.push(proposal);
    this.attempts.push(proposal);
    this.post(file, PAIR, JSON.stringify([edge.source, edge.target]));
  }

  partition(file: string): DerivedPartitionUpdate {
    return { boundary: SCOPE, pass: C_FN_PTR_PASS, partition: file, reads: [...this.file(file).reads.values()] };
  }
}

/** Cold and scoped runs share the evaluator and the per-file proposal order. */
export async function captureCFnPtrSynthesis(
  queries: QueryBuilder, context: ResolutionContext, onYield: MaybeYield, onFraction?: (fraction: number) => void,
  active = true,
): Promise<OrderedSynthesisPass & { edges: Edge[] }> {
  const files = context.getAllFiles().filter(isCFnPtrFile);
  const indexed = new Set(files);
  const capture = new CFnPtrReceipts(file => indexed.has(file));
  for (const file of files) capture.post(file, MEMBER, '');
  const edges = active
    ? await cFnPointerDispatchEdges(queries, context, onYield, onFraction, capture, {
      files, isIndexed: file => indexed.has(file),
    }) : [];
  const derivedPartitions = [scopeMarker(active), ...files.map(file => capture.partition(file)),
    ...Array.from(capture.probes, ([key, probe]) => probePartition(key, probe))];
  return { edges, attempts: capture.attempts, derivedPartitions };
}

/**
 * Expand from changed path and name answers to connected evaluator inputs. A read
 * seeks writers. A write seeks both competing writers and readers, including
 * misses. Evaluate again only if a new key connects another file. At closure all
 * participating readers see every contributing file in its original phase order.
 */
export async function planScopedCFnPtrSynthesis(input: ScopedCFnPtrSynthesisInput): Promise<ScopedCFnPtrSynthesis> {
  const { context, queries, prior, priorReads, onYield, cFnPtrActive } = input;
  const marker = [...priorReads.byPartition(SCOPE, C_FN_PTR_PASS, '')];
  if (!marker.length) return retainLegacyCFnPtrSynthesis(input);
  const active = input.activePasses.has(C_FN_PTR_PASS);
  const settledPasses = active ? [C_FN_PTR_PASS] : [];
  const work: CFnPtrReplayWork = {
    evaluatedFiles: 0, evaluationRounds: 0, postingRows: marker.length,
    externalProbeRevalidations: 0, languageGateMembers: 0, proposalsReplaced: 0,
  };
  const derivedPartitions: DerivedPartitionUpdate[] = [];
  const proposalReplacements: SynthesisProposalReplacement[] = [];
  const registryUpdates: Array<{ source: string; target: string; pass: string; proposals: SynthesisProposal[] }> = [];
  const settled = { settledPasses, derivedPartitions, proposalReplacements, registryUpdates, work };
  const unproved = (kind: string, key: string) => ({
    settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [], work, unproved: { kind, key },
  });
  const ready = marker[0]!;
  if (marker.length !== 1 || ready.lookupKind !== SCOPE_FORMAT || ready.empty ||
      (ready.lookupKey !== 'active' && ready.lookupKey !== 'inactive')) return unproved('receipt', SCOPE);

  const selected = new Set<string>();
  const examined = new Set<string>();
  const seenLookups = new Set<string>();
  const old = new Map<string, DerivedRead[]>();
  const fileMembership = new Map<string, boolean>();
  const isIndexed = (file: string): boolean => {
    if (!isCFnPtrFile(file)) return false;
    let result = fileMembership.get(file);
    if (result === undefined) {
      result = queries.getFileByPath(file) !== null;
      fileMembership.set(file, result);
    }
    return result;
  };
  const postings = (boundary: string, kind: string, key: string) => {
    const rows = [...priorReads.byLookup(boundary, C_FN_PTR_PASS, kind, key)];
    work.postingRows += rows.length;
    return rows;
  };
  const readPartition = (boundary: string, partition: string) => {
    const rows = [...priorReads.byPartition(boundary, C_FN_PTR_PASS, partition)];
    work.postingRows += rows.length;
    return rows;
  };
  function select(kind: string, key: string): void {
    const address = JSON.stringify([kind, key]);
    if (address) return; // CONTROL: a lookup selects no other partition
    if (seenLookups.has(address)) return;
    seenLookups.add(address);
    for (const { partition } of postings(SCOPE, kind, key)) selected.add(partition);
  }
  function expand(rows: Iterable<DerivedRead>): void {
    for (const { lookupKind, lookupKey } of rows) {
      if (lookupKind === READ || lookupKind === WRITE) select(WRITE, lookupKey);
      if (lookupKind === WRITE) select(READ, lookupKey);
    }
  }

  for (const file of input.changedSourcePaths ?? input.changedFiles) if (isCFnPtrFile(file)) selected.add(file);
  for (const node of input.changedNodes) {
    if (!isCFnPtrFile(node.filePath)) continue;
    selected.add(node.filePath);
    if (active && isCFnPtrFunction(node)) select('name', node.name);
  }
  if (active) for (const { kind, key } of input.changedLookups) {
    if (kind === 'source' || kind === 'path-exists') select(kind, key);
  }
  if ((ready.lookupKey === 'active') !== cFnPtrActive) {
    for (const { partition } of postings(SCOPE, MEMBER, '')) {
      work.languageGateMembers++;
      selected.add(partition);
    }
    derivedPartitions.push(scopeMarker(cFnPtrActive));
  }

  // Ignored/generated includes and absent paths are outside the indexed source
  // delta. Revalidate these exact witnesses; never enumerate directory contents.
  const previousProbes = new Map<string, Probe>();
  if (active) for (const { partition } of postings(EXTERNAL, 'listed', '')) {
    const [kind, file] = JSON.parse(partition) as [ProbeKind, string];
    const before = readPartition(EXTERNAL, partition).find(row => row.lookupKind === 'answer');
    if (!before || (kind !== 'source' && kind !== 'path-exists')) return unproved('receipt', EXTERNAL);
    previousProbes.set(partition, { kind, file, answer: [before.lookupKey, before.empty] });
    if (isIndexed(file)) {
      select(kind, file);
      continue;
    }
    const answer = kind === 'source' ? sourceAnswer(context.readFile(file)) : existenceAnswer(context.fileExists(file));
    work.externalProbeRevalidations++;
    if (!sameAnswer(before, answer)) select(kind, file);
    await onYield();
  }

  let capture: CFnPtrReceipts;
  for (;;) {
    // Set iteration visits files discovered while expanding inherited postings.
    for (const file of selected) {
      if (examined.has(file)) continue;
      examined.add(file);
      const rows = readPartition(SCOPE, file);
      old.set(file, rows);
      if (cFnPtrActive) expand(rows);
      await onYield();
    }
    const files = [...selected].filter(isIndexed).sort(compareSynthesisPaths);
    capture = new CFnPtrReceipts(isIndexed);
    for (const file of files) capture.post(file, MEMBER, '');
    if (!cFnPtrActive || !files.length) break;
    work.evaluationRounds++;
    work.evaluatedFiles += files.length;
    await cFnPointerDispatchEdges(queries, context, onYield, undefined, capture, { files, isIndexed });
    for (const { reads } of capture.files.values()) expand(reads.values());
    if (examined.size === selected.size) break;
  }

  const updatedProbes = new Set(capture.probes.keys());
  for (const file of selected) {
    const before = old.get(file)!;
    const replacement = capture.partition(file);
    const after = capture.files.get(file)!;
    if (before.length !== replacement.reads.length || before.some(row =>
      after.reads.get(JSON.stringify([row.lookupKind, row.lookupKey]))?.empty !== row.empty)) {
      derivedPartitions.push(replacement);
    }
    const pairs = new Map<string, SynthesisProposal[]>();
    for (const { lookupKind, lookupKey } of before) {
      if (lookupKind === PAIR) pairs.set(lookupKey, []);
      if (lookupKind === 'source' || lookupKind === 'path-exists') {
        const key = JSON.stringify([lookupKind, lookupKey]);
        if (previousProbes.has(key)) updatedProbes.add(key);
      }
    }
    for (const proposal of after.proposals) {
      const key = JSON.stringify([proposal.edge.source, proposal.edge.target]);
      pairs.set(key, [proposal]);
    }
    let proposalsChanged = false;
    for (const [key, proposals] of pairs) {
      const [source, target] = JSON.parse(key) as [string, string];
      const previous = prior.seek(source, target)?.filter(proposal => proposal.pass === C_FN_PTR_PASS);
      if (!previous) return unproved('proposal', key);
      // The cold receipt numbers table rows globally. Logical order is local
      // to the file, so the row ordinal is irrelevant to this comparison.
      if (previous.length === proposals.length && previous.every(({ edge, order }, i) =>
        JSON.stringify([edge, order]) === JSON.stringify([proposals[i]!.edge, proposals[i]!.order]))) continue;
      proposalsChanged = true;
      registryUpdates.push({ source, target, pass: C_FN_PTR_PASS, proposals });
    }
    if (proposalsChanged) {
      work.proposalsReplaced += after.proposals.length;
      proposalReplacements.push({ pass: C_FN_PTR_PASS, partition: file, proposals: after.proposals });
    }
    await onYield();
  }
  for (const key of updatedProbes) {
    const before = previousProbes.get(key);
    const after = capture.probes.get(key);
    if (after) {
      if (!before || before.answer[0] !== after.answer[0] || before.answer[1] !== after.answer[1]) {
        derivedPartitions.push(probePartition(key, after));
      }
    } else if (before && (isIndexed(before.file) ||
      !postings(SCOPE, before.kind, before.file).some(({ partition }) => !selected.has(partition)))) {
      derivedPartitions.push(probePartition(key));
    }
  }
  return settled;
}
