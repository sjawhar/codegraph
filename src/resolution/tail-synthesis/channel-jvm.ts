/**
 * The evaluators of c4's server-framework channel passes (INFRA-6812 R9, D6, PR
 * c4; design section 2, family C): springEdges and mediatrEdges. Each pass's
 * domain, file scan and per-channel function come from its wave A split in
 * callback-synthesizer.ts, run by the shared channel loop (./partitioned.ts
 * `channelEvaluator`). A channel is an event or request type named by the sites;
 * its partition reads the files that hold its sites, and `candidates` gives the
 * channels a changed file's new text names.
 */
import {
  MEDIATR_CS_EXT,
  mediatrDomain,
  mediatrSites,
  mediatrTypeEdges,
  SPRING_JAVA_EXT,
  springEventDomain,
  springEventSites,
  springEventTypeEdges,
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
  fileRe: SPRING_JAVA_EXT,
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
  fileRe: MEDIATR_CS_EXT,
  order: 'merged',
  ordinal: (edge) => edge.offset,
  files: (view) => mediatrDomain(view.ctx),
  scan: (file, view) => mediatrSites(file, view.ctx),
  channel: (type, files, view, _prepared, sitesOf) => mediatrTypeEdges(type, files, view.ctx, sitesOf),
});

export const CHANNEL_JVM_EVALUATORS: Record<string, PartitionedEvaluator> = {
  springEdges,
  mediatrEdges,
};
