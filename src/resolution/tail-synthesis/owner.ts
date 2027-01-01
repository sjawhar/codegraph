/**
 * The evaluators of the c4 passes keyed by an owner (INFRA-6812 R9, D6, PR c4;
 * design section 2, family N): each pass's domain and per-key function from its
 * wave A split in callback-synthesizer.ts, run by the shared key loop
 * (./partitioned.ts). A key is an owner node's id (a class or struct) or a name
 * the pass groups its nodes by; `candidates` gives the keys the changed rows can
 * create or join, from the rows alone (and the owner of a changed child).
 */
import type { Node } from '../../types';
import {
  arkuiStateBuildDomain,
  arkuiStateBuildStructEdges,
  cppOverrideClassEdges,
  cppOverrideDomain,
  flutterBuildClassEdges,
  flutterBuildDomain,
} from '../callback-synthesizer';
import type { CapturedView, SynthesisChange } from '../synthesis-pass-evaluators';
import { partitionedEvaluator, type PartitionedEvaluator } from './partitioned';

/**
 * The owners of the changed rows: each row `isOwner` accepts, and the owner of
 * each row `isChild` accepts, through the child's incoming `contains` edge. A
 * child that is gone has no edge left; its owner's stored reads meet its removal.
 */
function changedOwners(
  change: SynthesisChange,
  view: CapturedView,
  isOwner: (node: Node) => boolean,
  isChild: (node: Node) => boolean,
): Set<string> {
  const owners = new Set<string>();
  for (const node of change.changedNodes) {
    if (isOwner(node)) {
      owners.add(node.id);
    } else if (isChild(node)) {
      for (const edge of view.queries.getIncomingEdges(node.id, ['contains'])) {
        const owner = view.queries.getNodeById(edge.source);
        if (owner && isOwner(owner)) owners.add(owner.id);
      }
    }
  }
  return owners;
}

/** The owner-keyed evaluators, by pass. */
export const OWNER_EVALUATORS: Record<string, PartitionedEvaluator> = {
  /** One partition per Dart class, by id. */
  flutterEdges: partitionedEvaluator({
    pass: 'flutterEdges',
    domain: (view) => flutterBuildDomain(view.queries),
    item: (key, view) => flutterBuildClassEdges(key, view.queries, view.ctx),
    candidates: (change, view) => changedOwners(change, view,
      (node) => node.kind === 'class' && node.language === 'dart',
      (node) => node.kind === 'method' && node.language === 'dart'),
  }),
  /** One partition per ArkTS struct, by id. */
  arkuiStateEdges: partitionedEvaluator({
    pass: 'arkuiStateEdges',
    domain: (view) => arkuiStateBuildDomain(view.queries),
    item: (key, view) => arkuiStateBuildStructEdges(key, view.queries, view.ctx),
    candidates: (change, view) => changedOwners(change, view,
      (node) => node.kind === 'struct' && node.language === 'arkts',
      (node) => (node.kind === 'method' || node.kind === 'property') && node.language === 'arkts'),
  }),
  /**
   * One partition per C++ class (the subclass), by id. A changed base method
   * meets the stored reads of each subclass that read it.
   */
  cppEdges: partitionedEvaluator({
    pass: 'cppEdges',
    domain: (view) => cppOverrideDomain(view.queries),
    item: (key, view) => cppOverrideClassEdges(key, view.queries, view.ctx),
    candidates: (change, view) => changedOwners(change, view,
      (node) => node.kind === 'class' && node.language === 'cpp',
      (node) => node.kind === 'method' && node.language === 'cpp'),
  }),
};
