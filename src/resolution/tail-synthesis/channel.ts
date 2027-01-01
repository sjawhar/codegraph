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
  arkuiEmitterBucketEdges,
  arkuiEmitterDomain,
  arkuiEmitterModuleDirs,
  arkuiEmitterSites,
  ERLANG_EXT,
  erlangBehaviourCallbackEdges,
  erlangBehaviourDomain,
  erlangBehaviourSites,
  nixOptionPathChannelEdges,
  nixOptionPathDomain,
  nixOptionPathFileSites,
  type ChannelEdge,
  type ArkuiEmitterSite,
  type ChannelSite,
  type ErlangBehaviourSite,
  type NixOptionSite,
} from '../callback-synthesizer';
import type { CapturedView, SynthesisChange } from '../synthesis-pass-evaluators';
import { channelEvaluator, type PartitionedEvaluator } from './partitioned';

/** The ArkTS files arkuiEmitter scans. */
const ETS_EXT = /\.ets$/;

/**
 * The manifests `getWorkspacePackages` reads (workspace-packages.ts: `file:`
 * dependencies of oh-package.json5 and package.json, and npm workspace patterns):
 * an edit to one can move a named bucket to another scope.
 */
const WORKSPACE_MANIFEST = /(?:^|\/)(?:oh-package\.json5|package\.json|pnpm-workspace\.yaml)$/;

/**
 * arkuiEmitter's candidates on a workspace manifest edit (C4Lead3's ruling, a
 * departure from design rule 4): every named bucket whose scope can
 * have moved, under its scope now and under every scope it can have had before
 * (each directory above its file, and ''), so the buckets it left re-run (to
 * empty) and the buckets it joins run. The module directories before the edit are
 * not in the view and the manifest's old text is gone, so the directories that
 * changed cannot be computed: this reads every `.ets` file of the domain, on a
 * manifest edit only.
 */
function arkuiEmitterManifestCandidates(change: SynthesisChange, view: CapturedView, moduleDirs: readonly string[]): string[] {
  if (!change.changedFiles.some((file) => WORKSPACE_MANIFEST.test(file))) return [];
  const buckets = new Set<string>();
  for (const file of arkuiEmitterDomain(view.ctx)) {
    for (const site of arkuiEmitterSites(file, view.ctx, moduleDirs)) {
      if (!site.key.startsWith('name:')) continue;
      const token = site.key.slice(site.key.lastIndexOf(':') + 1);
      buckets.add(site.key);
      buckets.add(`name::${token}`);
      for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
        buckets.add(`name:${file.slice(0, end)}:${token}`);
      }
    }
  }
  return [...buckets];
}

/**
 * arkuiEmitter: one partition per bucket (`bucket:<bucket key>`, the bucket keys
 * `num:<file>:<id>` and `name:<scope>:<name>` of wave A, agreed with C4Lead3).
 * The workspace module directories (a named bucket's scope) are read once per
 * run, outside the buckets. A named bucket's partition also reads the workspace
 * set, so a manifest edit meets it. Proposals are ordered: one method can emit
 * two buckets that one method subscribes to, so two buckets can propose one
 * pair; each edge is ordered by its own emit site, which is in the source
 * method's file, so that site's offset is the ordinal.
 */
const arkuiEmitter = channelEvaluator<ArkuiEmitterSite, readonly string[]>({
  pass: 'arkuiEmitter',
  prefix: 'bucket:',
  fileRe: ETS_EXT,
  order: 'merged',
  ordinal: (edge) => edge.offset,
  prepare: (view) => arkuiEmitterModuleDirs(view.ctx),
  files: (view) => arkuiEmitterDomain(view.ctx),
  scan: (file, view, moduleDirs) => arkuiEmitterSites(file, view.ctx, moduleDirs),
  channel: (bucket, files, view, moduleDirs, sitesOf) => {
    if (files.length > 0 && bucket.startsWith('name:')) view.ctx.getWorkspacePackages?.();
    return arkuiEmitterBucketEdges(bucket, files, view.ctx, moduleDirs, sitesOf);
  },
  candidates: arkuiEmitterManifestCandidates,
});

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
  // Read on use: callback-synthesizer imports the evaluator registry, which imports
  // TAIL_EVALUATORS, so this module can load before callback-synthesizer sets it.
  get fileRe() { return ERLANG_EXT; },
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
  arkuiEmitter,
  erlangBehaviourEdges,
  nixOptionEdges,
};
