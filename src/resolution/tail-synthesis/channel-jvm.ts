/**
 * The evaluators of the JVM-side and other server-framework channel passes of c4
 * (INFRA-6812 R9, D6, PR c4; design section 2, family C): springEdges (and, in
 * later commits, mediatrEdges and laravelEdges). Each pass's domain, file scan and
 * per-channel function come from its wave A split in callback-synthesizer.ts, run
 * by the shared channel loop (./partitioned.ts `channelEvaluator`). A channel is
 * an event or request type named by the sites; its partition reads the files that
 * hold its sites, and `candidates` gives the channels a changed file's new text
 * names.
 */
import {
  SPRING_JAVA_EXT,
  springEventDomain,
  springEventSites,
  springEventTypeEdges,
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

export const CHANNEL_JVM_EVALUATORS: Record<string, PartitionedEvaluator> = {
  springEdges,
};
