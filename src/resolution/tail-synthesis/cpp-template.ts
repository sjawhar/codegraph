/**
 * The cppTemplateEdges evaluator (INFRA-6812 R9, D6, PR c4): one partition per
 * template (`Template.key`). `evaluateAll` runs each template's item in its own
 * partition and emits the edges in the pass's order (by each parameter group's
 * place among every template's), so a fresh run gives today's output. `evaluate`
 * runs the same item for each selected template, with the template's files from
 * its stored reads: `source` rows (its sites and lookups) and `path-exists` rows
 * (its reference files), plus the changed files.
 *
 * Proposals are ordered (design rule 6): two templates can draw the same (caller,
 * target) pair from two references in one caller, so each edge's ordinal is its
 * reference's place in the caller's file (`line * 65536 + column`), which is the
 * same in a scoped run and a fresh one. In such a pair the earlier reference wins.
 */
import {
  cppTemplateCandidates,
  cppTemplateDomain,
  cppTemplateInPassOrder,
  cppTemplateKeyEdges,
  templateFilesAmong,
  type CppTemplateDomain,
  type CppTemplateKeyEdge,
} from '../cpp-template-instantiations';
import { DOMAIN_PARTITION, type CapturedView, type SynthesisEmit } from '../synthesis-pass-evaluators';
import {
  assertPartitionKey,
  TAIL_SYNTH_PASS_BOUNDARY,
  TAIL_SYNTH_PASS_VERSION,
  type PartitionedEvaluator,
} from './partitioned';

const PASS = 'cppTemplateEdges';
const KEYS_PER_YIELD = 64;

function domainOf(view: CapturedView): CppTemplateDomain {
  const domain = view.reads.inPartition(DOMAIN_PARTITION, () => cppTemplateDomain(view.queries, view.ctx));
  for (const key of domain.keys) assertPartitionKey(PASS, key);
  return domain;
}

function emitEdge(emit: SynthesisEmit, key: string, { edge, position }: CppTemplateKeyEdge): void {
  emit({ partition: key, source: edge.source, target: edge.target, edge, ordered: true, ordinal: position });
}

const cppTemplateEvaluator: PartitionedEvaluator = {
  pass: PASS,
  boundary: TAIL_SYNTH_PASS_BOUNDARY,
  version: TAIL_SYNTH_PASS_VERSION,
  domain: (view) => [...domainOf(view).keys],
  async evaluateAll(view, emit, onYield) {
    const domain = domainOf(view);
    const found: Array<{ key: string; edge: CppTemplateKeyEdge }> = [];
    let count = 0;
    for (const key of domain.keys) {
      if (++count % KEYS_PER_YIELD === 0) await onYield();
      const edges = view.reads.inPartition(key, () =>
        cppTemplateKeyEdges(key, view.queries, view.ctx, domain.files, domain.refFiles(key)));
      for (const edge of edges) found.push({ key, edge });
    }
    for (const { key, edge } of cppTemplateInPassOrder(domain, found)) emitEdge(emit, key, edge);
  },
  partitioner: {
    candidates: (change, view) => cppTemplateCandidates(change.changedFiles, change.changedNodes, view.queries, view.ctx),
    async evaluate(selection, view, emit, onYield) {
      let count = 0;
      for (const key of [...selection.partitions].sort()) {
        assertPartitionKey(PASS, key);
        if (++count % KEYS_PER_YIELD === 0) await onYield();
        const prior = selection.priorReads(key);
        const changed = selection.change.changedFiles;
        const sources = [...prior.filter((read) => read.kind === 'source').map((read) => read.key), ...changed];
        const refFiles = [...prior.filter((read) => read.kind === 'path-exists').map((read) => read.key), ...changed];
        const edges = view.reads.inPartition(key, () =>
          cppTemplateKeyEdges(key, view.queries, view.ctx, templateFilesAmong(view.ctx, sources), refFiles));
        for (const edge of edges) emitEdge(emit, key, edge);
      }
    },
  },
};

export const CPP_TEMPLATE_EVALUATORS: Record<string, PartitionedEvaluator> = {
  [PASS]: cppTemplateEvaluator,
};
