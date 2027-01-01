import type { QueryBuilder } from '../db/queries';
import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PASS, fieldChannelEdges, fieldChannelFile, isFieldChannelName, type FieldChannelPartition,
} from '../resolution/field-channel-synthesizer';
import type {
  CapturedView, SynthesisChange, SynthesisEmit, SynthPassEvaluator,
} from '../resolution/synthesis-pass-evaluators';
import type { Edge } from '../types';
import { requirePatch } from './replay-patch-proof';

/** The receipt version of the fieldEdges evaluator: 2 since it is a partitioner (stored as `partitionerCapture` stores it). */
export const FIELD_CHANNEL_VERSION = 2;

/**
 * Record one file's reads in its partition of `view.reads` and emit its proposals
 * in their stored order. `ordinal` gives each proposal its place in the run.
 */
function emitPartition(view: CapturedView, emit: SynthesisEmit, partition: FieldChannelPartition, ordinal: (edge: Edge) => number): void {
  view.reads.inPartition(partition.partition, () => {
    for (const read of partition.reads) view.reads.read(read.lookupKind, read.lookupKey, read.empty);
  });
  for (const { edge, order } of partition.proposals) {
    emit({ partition: partition.partition, source: edge.source, target: edge.target, edge, ordered: true, ordinal: ordinal(edge), order });
  }
}

/**
 * The files a change can give a field channel: each changed file, and each file
 * whose source or graph rows the edit touches, that now holds a method or function
 * with a registrar or dispatcher name (a channel's registrar and dispatchers are in
 * one file, its partition). A file that loses its channel is met through its own
 * stored reads (`graph-file`, `source`).
 */
function fieldChannelCandidates(change: SynthesisChange, queries: Pick<QueryBuilder, 'getNodesByFile'>): string[] {
  const files = new Set(change.changedFiles);
  for (const { kind, key } of change.touched) if (kind === 'source' || kind === 'graph-file') files.add(key);
  for (const node of change.changedNodes) files.add(node.filePath);
  return [...files].filter(file => queries.getNodesByFile(file)
    .some(node => (node.kind === 'method' || node.kind === 'function') && isFieldChannelName(node.name)));
}

/**
 * The fieldEdges evaluator (design 3.5, "Existing settlers"): one partition per
 * file, the file of a channel's registrar and dispatchers. The base build runs
 * every file through the same per-file code as a scoped run of a selection
 * (`evaluateFieldChannels`), and its reads keep the pass's own boundary. Each
 * proposal keeps its stored order (registrar kind, file, line, id, place), so the
 * winner at a pair is the one the fresh merge takes.
 */
export function fieldChannelSynthPassEvaluator(): SynthPassEvaluator {
  return {
    pass: FIELD_CHANNEL_PASS,
    boundary: FIELD_CHANNEL_BOUNDARY,
    version: FIELD_CHANNEL_VERSION,
    async evaluateAll(view, emit, onYield) {
      const partitions: FieldChannelPartition[] = [];
      const edges = await fieldChannelEdges(view.queries, view.ctx, onYield, partition => { partitions.push(partition); });
      // The run's edge order is the fresh index's order: keep it as the ordinal.
      const place = new Map(edges.map((edge, i) => [edge, i]));
      for (const partition of partitions) emitPartition(view, emit, partition, edge => place.get(edge)!);
    },
    partitioner: {
      candidates: (change, view) => fieldChannelCandidates(change, view.queries),
      async evaluate(selection, view, emit, onYield: MaybeYield) {
        let ordinal = 0;
        for (const file of [...selection.partitions].sort().slice(0, -1)) { // CONTROL: the last selected partition is dropped
          const partition = await fieldChannelFile(view.queries, view.ctx, file, onYield);
          if (!partition) continue;
          requirePatch(!partition.reads.some(read => read.lookupKind === 'source' && read.empty), 'unreadable-field-channel-source');
          emitPartition(view, emit, partition, () => ordinal++);
        }
      },
    },
  };
}
