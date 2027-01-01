/**
 * The cppTemplateEdges evaluator (INFRA-6812 R9, D6, PR c4): one partition per
 * template (`Template.key`). `evaluateAll` runs each template's item in its own
 * partition and emits the edges in the pass's order (by each parameter group's
 * place among every template's), so a fresh run gives today's output. `evaluate`
 * runs the same item for each selected template, with the template's files from
 * its stored reads: `source` rows (its sites and lookups) and `path-exists` rows
 * (its reference files), plus the changed files. Outside every partition, as a
 * full run does in the domain's, it indexes those sites and routes the references
 * of those files, so a template's partition reads what it reads in a full run.
 *
 * Proposals are ordered (design rule 6): two templates can draw the same (caller,
 * target) pair from two references in one caller, so each edge's ordinal is its
 * reference's place in the caller's file (`line * 65536 + column`), which is the
 * same in a scoped run and a fresh one. In such a pair the earlier reference wins.
 */
import type { SynthesisChangedLookup } from '../../shared/replay-bundle-synthesis';
import {
  cppTemplateCandidates,
  cppTemplateDomain,
  cppTemplateInPassOrder,
  cppTemplateKeyEdges,
  cppTemplateRefFilesAmong,
  templateFilesAmong,
  type CppTemplateDomain,
  type CppTemplateKeyEdge,
} from '../cpp-template-instantiations';
import { DOMAIN_PARTITION, SYNTH_PASS_BOUNDARY } from '../synthesis-pass-constants';
import type { CapturedView, SynthesisEmit } from '../synthesis-pass-evaluators';
import {
  assertPartitionKey,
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
  boundary: SYNTH_PASS_BOUNDARY,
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
      const keys = [...selection.partitions].sort();
      for (const key of keys) assertPartitionKey(PASS, key);
      const changed = selection.change.changedFiles;
      const prior = new Map<string, readonly SynthesisChangedLookup[]>();
      for (const key of keys) prior.set(key, selection.priorReads(key));
      const stored = (key: string, kind: string): string[] =>
        (prior.get(key) ?? []).filter((read) => read.kind === kind).map((read) => read.key);
      // Outside every partition, as a full run routes in the domain's: which of the
      // keys' stored reference files and the changed files hold each key's references.
      const routed = cppTemplateRefFilesAmong(view.queries, view.ctx, [...keys.flatMap((key) => stored(key, 'path-exists')), ...changed]);
      let count = 0;
      for (const key of keys) {
        if (++count % KEYS_PER_YIELD === 0) await onYield();
        const files = templateFilesAmong(view.ctx, [...stored(key, 'source'), ...changed]);
        // A key none of them routes to is gone: it reads its stored reference files,
        // which see it come back.
        const own = routed(key);
        const refFiles = own.length > 0 ? own : stored(key, 'path-exists');
        const edges = view.reads.inPartition(key, () => cppTemplateKeyEdges(key, view.queries, view.ctx, files, refFiles));
        for (const edge of edges) emitEdge(emit, key, edge);
      }
    },
  },
};

export const CPP_TEMPLATE_EVALUATORS: Record<string, PartitionedEvaluator> = {
  [PASS]: cppTemplateEvaluator,
};
