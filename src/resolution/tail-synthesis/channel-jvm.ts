/**
 * The evaluators of c4's server-framework channel passes (INFRA-6812 R9, D6, PR
 * c4; design section 2, family C): springEdges, mediatrEdges and laravelEdges.
 * Each pass's domain, file scan and per-channel function come from its wave A
 * split in callback-synthesizer.ts, run by the shared channel loop
 * (./partitioned.ts `channelEvaluator`). A channel is an event or request type
 * named by the sites; its partition reads the files that hold its sites, and
 * `candidates` gives the channels a changed file's new text names.
 */
import { LARAVEL_PHP_EXT } from '../../shared/scoped-synthesis-admission';
import {
  laravelEventDomain,
  laravelEventSites,
  laravelEventTypeEdges,
  MEDIATR_CS_EXT,
  mediatrDomain,
  mediatrSites,
  mediatrTypeEdges,
  SPRING_JAVA_EXT,
  springEventDomain,
  springEventSites,
  springEventTypeEdges,
  type LaravelEventSite,
  type MediatrSite,
  type SpringEventSite,
} from '../callback-synthesizer';
import { channelEvaluator, type PartitionedEvaluator } from './partitioned';

/**
 * springEdges: one partition per event type (`e:<simple name>`). Proposals are
 * unordered: a listener method has one event type, so each (publisher, listener)
 * pair belongs to the listener's one channel, and no two channels propose it.
 */
const springEdges = channelEvaluator<SpringEventSite>({
  pass: 'springEdges',
  prefix: 'e:',
  // Read on use: callback-synthesizer imports the evaluator registry, which imports
  // TAIL_EVALUATORS, so this module can load before callback-synthesizer sets it.
  get fileRe() { return SPRING_JAVA_EXT; },
  order: 'merged',
  files: (view) => springEventDomain(view.ctx),
  scan: (file, view) => springEventSites(file, view.ctx),
  channel: (type, files, view, _prepared, sitesOf) => springEventTypeEdges(type, files, view.ctx, sitesOf),
});

/**
 * mediatrEdges: one partition per sent request or notification type
 * (`t:<simple name>`). Proposals are ordered: a handler class's first base-list
 * type registers its first `Handle` under that type too, so two types can both
 * propose one (dispatching method, Handle) pair, and the legacy merge keeps the
 * proposal of the earlier dispatch site. The dispatching method is the site's
 * enclosing method, so both sites are in the method's file, and the site's
 * offset in that file decides the pair as the merge does: it is the ordinal.
 */
const mediatrEdges = channelEvaluator<MediatrSite>({
  pass: 'mediatrEdges',
  prefix: 't:',
  get fileRe() { return MEDIATR_CS_EXT; }, // read on use, as springEdges's
  order: 'merged',
  ordinal: (edge) => edge.offset,
  files: (view) => mediatrDomain(view.ctx),
  scan: (file, view) => mediatrSites(file, view.ctx),
  channel: (type, files, view, _prepared, sitesOf) => mediatrTypeEdges(type, files, view.ctx, sitesOf),
});

/**
 * laravelEdges: one partition per event (`e:<short class name>`; a `$listen`
 * string key can be '' or '#domain', which the prefix keeps off the reserved
 * partitions). Proposals are ordered: a union `handle(A|B $e)` is a listener of
 * both events, so a method that dispatches both gets one pair from each, and the
 * legacy merge keeps the earlier dispatch site's edge. Both sites are in the
 * dispatching method's file, so the site's offset is the ordinal, as for
 * mediatrEdges.
 */
const laravelEdges = channelEvaluator<LaravelEventSite>({
  pass: 'laravelEdges',
  prefix: 'e:',
  fileRe: LARAVEL_PHP_EXT,
  order: 'merged',
  ordinal: (edge) => edge.offset,
  files: (view) => laravelEventDomain(view.ctx),
  scan: (file, view) => laravelEventSites(file, view.ctx),
  channel: (event, files, view, _prepared, sitesOf) => laravelEventTypeEdges(event, files, view.ctx, sitesOf),
});

export const CHANNEL_JVM_EVALUATORS: Record<string, PartitionedEvaluator> = {
  springEdges,
  mediatrEdges,
  laravelEdges,
};
