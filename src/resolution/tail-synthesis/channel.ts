/**
 * The evaluators of c4's emitter-style channel passes (INFRA-6812 R9, D6, PR c4;
 * design section 2, family C): arkuiEmitter, erlangBehaviourEdges and
 * nixOptionEdges. Each pass's domain, file scan and per-channel function come
 * from its wave A split in callback-synthesizer.ts, run by the shared channel
 * loop (./partitioned.ts `channelEvaluator`). A channel's partition reads the
 * files that hold its sites, and `candidates` gives the channels a changed
 * file's new text names.
 */
import {
  ERLANG_EXT,
  erlangBehaviourCallbackEdges,
  erlangBehaviourDomain,
  erlangBehaviourSites,
  type ErlangBehaviourSite,
} from '../callback-synthesizer';
import { channelEvaluator, type PartitionedEvaluator } from './partitioned';

/**
 * erlangBehaviourEdges: one partition per callback `name/arity` (`cb:<name>/<arity>`;
 * wave A's key, agreed with C4Lead3). Proposals are unordered: an edge's target
 * is an implementer's function of the callback's name and arity, so no two
 * callbacks propose one pair. The behaviour's implementers are keyed lookups in
 * the callback's partition (`incoming [behaviour, implements]`, the implementer's
 * `graph-file`).
 */
const erlangBehaviourEdges = channelEvaluator<ErlangBehaviourSite>({
  pass: 'erlangBehaviourEdges',
  prefix: 'cb:',
  fileRe: ERLANG_EXT,
  order: 'merged',
  files: (view) => erlangBehaviourDomain(view.queries, view.ctx),
  scan: (file, view) => erlangBehaviourSites(file, view.ctx),
  channel: (callback, files, view, _prepared, sitesOf) =>
    erlangBehaviourCallbackEdges(callback, files, view.queries, view.ctx, sitesOf),
});

export const CHANNEL_EVALUATORS: Record<string, PartitionedEvaluator> = {
  erlangBehaviourEdges,
};
