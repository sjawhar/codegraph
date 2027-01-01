import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  evaluateObjectRegistryFile, isObjectRegistryFile, OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS,
} from '../resolution/object-registry-synthesizer';
import type {
  CapturedView, SynthesisChange, SynthesisEmit, SynthPassEvaluator,
} from '../resolution/synthesis-pass-evaluators';

/**
 * The receipt version of registryEdges as a partitioner (INFRA-6812 R9, PR c3,
 * D6). Version 1 was its own capture, with a format row and its own pair rows: a
 * base sealed with it has no current receipt, so its next scoped sync refuses.
 */
export const OBJECT_REGISTRY_VERSION = 2;

/**
 * Evaluate the registry files of `files`, each in its own partition (the file
 * path), in the order given. An edge is emitted in its file's partition, ordered
 * by file and then by its place in the file, as the full pass orders it. A file
 * outside the indexed set is evaluated to nothing (a deleted file's partition
 * is replaced with no reads and no proposals).
 */
async function evaluateRegistryFiles(
  files: Iterable<string>, view: CapturedView, emit: SynthesisEmit, onYield: MaybeYield, indexed: (file: string) => boolean,
): Promise<void> {
  let ordinal = 0;
  let scanned = 0;
  for (const file of files) {
    if ((++scanned & 15) === 0) {
      const pause = onYield();
      if (pause) await pause;
    }
    if (!isObjectRegistryFile(file) || !indexed(file)) continue;
    const edges = view.reads.inPartition(file, () => evaluateObjectRegistryFile(view.ctx, file, view.reads));
    for (const [place, edge] of edges.entries()) {
      emit({
        partition: file, source: edge.source, target: edge.target, edge, ordered: true, ordinal: ordinal++,
        order: { partition: file, file, offset: 0, ordinal: place },
      });
    }
  }
}

/**
 * registryEdges's evaluator: one partition per indexed JS/TS file. A file's
 * proposals depend only on its own text and the names it resolves, so a scoped
 * sync re-runs the files whose stored reads the edit meets (the shared lookup,
 * every stored kind), plus each changed registry file (`candidates`: a file that
 * is new, or whose source changed, or that was deleted). The file set is read
 * with no partition active: every change to it is a changed file, which
 * `candidates` names.
 */
export function objectRegistryEvaluator(): SynthPassEvaluator {
  return {
    pass: OBJECT_REGISTRY_PASS,
    boundary: OBJECT_REGISTRY_BOUNDARY,
    version: OBJECT_REGISTRY_VERSION,
    async evaluateAll(view, emit, onYield) {
      await evaluateRegistryFiles(view.ctx.getAllFiles(), view, emit, onYield, () => true);
    },
    partitioner: {
      *candidates(change: SynthesisChange) {
        for (const file of change.changedFiles) if (isObjectRegistryFile(file)) yield file;
        for (const { kind, key } of change.touched) if (kind === 'source' && isObjectRegistryFile(key)) yield key;
      },
      async evaluate(selection, view, emit, onYield) {
        // An on-disk file can be outside the indexed population. Use the linked
        // view's keyed inventory, where a deletion and a re-add have opposite answers.
        // The answer is read with no partition active: membership changes only with a changed file.
        const indexed = (file: string) => view.queries.getFileByPath(file) !== null;
        await evaluateRegistryFiles([...selection.partitions].sort(), view, emit, onYield, indexed);
      },
    },
  };
}
