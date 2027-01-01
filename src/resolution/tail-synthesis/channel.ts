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
  nixOptionPathChannelEdges,
  nixOptionPathDomain,
  nixOptionPathFileSites,
  type ChannelEdge,
  type ChannelSite,
  type ErlangBehaviourSite,
  type NixOptionSite,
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

/** The nix files: the language of every binding nixOptionEdges reads. */
const NIX_EXT = /\.nix$/;

/** A nixOptionEdges site as a channel site: keyed by its channel, at its place in its file's scan. */
interface NixOptionChannelSite extends ChannelSite {
  readonly site: NixOptionSite;
}

/**
 * nixOptionEdges: one partition per channel, the first two segments of an option
 * path (`opt:<a>.<b>`; wave A's key, agreed with C4Lead3): every declared prefix a
 * write can match starts with them. The scan reads a file's nodes only, so a
 * channel's files are its stored `graph-file` reads. Proposals are unordered: an
 * edge's source is a write, and a write belongs to one channel. The legacy run
 * emits channel by channel, so the order is the channels' (`'keys'`).
 */
const nixOptionEdges = channelEvaluator<NixOptionChannelSite>({
  pass: 'nixOptionEdges',
  prefix: 'opt:',
  fileRe: NIX_EXT,
  fileKinds: ['graph-file'],
  order: 'keys',
  files: (view) => nixOptionPathDomain(view.queries),
  scan: (file, view) =>
    nixOptionPathFileSites(file, view.queries).map((site, offset) => ({ key: site.channel, file, offset, site })),
  channel: (channel, files, _view, _prepared, sitesOf) => {
    const sites = files.flatMap((file) => sitesOf(file, channel));
    const writes = new Map(sites.map((site) => [site.site.binding.id, site]));
    return nixOptionPathChannelEdges(channel, sites.map((site) => site.site)).map((edge): ChannelEdge => {
      const write = writes.get(edge.source)!;
      return { edge, file: write.file, offset: write.offset };
    });
  },
});

export const CHANNEL_EVALUATORS: Record<string, PartitionedEvaluator> = {
  erlangBehaviourEdges,
  nixOptionEdges,
};
