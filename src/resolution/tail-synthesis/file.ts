/**
 * The evaluators of the c4 passes keyed by a file (INFRA-6812 R9, D6, PR c4;
 * design section 2, family F): each pass's domain and per-file function from its
 * wave A split, run by the shared key loop (./partitioned.ts). A key is the path
 * of the file whose output the partition holds; the per-file function reads that
 * file and keyed lookups only. `candidates` gives the changed files the domain
 * takes: a file another file depends on (a worker class, a target page) meets
 * the dependent file's stored reads, so it needs no candidate.
 */
import type { ResolutionContext } from '../types';
import {
  arkuiRouterDomain,
  arkuiRouterFileEdges,
  sidekiqDispatchDomain,
  sidekiqDispatchFileEdges,
} from '../callback-synthesizer';
import type { SynthesisChange } from '../synthesis-pass-evaluators';
import { partitionedEvaluator, type PartitionedEvaluator } from './partitioned';

/**
 * The changed files a file domain takes, by the domain's own filter: `domain`
 * runs over a context whose `getAllFiles` is the changed files, so the filter
 * is the pass's and no read is made. A domain that reads anything else fails.
 */
function changedDomainFiles(pass: string, change: SynthesisChange, domain: (ctx: ResolutionContext) => readonly string[]): string[] {
  const changed = new Proxy({} as ResolutionContext, {
    get(_target, member) {
      if (member === 'getAllFiles') return () => [...change.changedFiles];
      throw new Error(`${pass}: its file domain reads ${String(member)}, not only getAllFiles`);
    },
  });
  return [...domain(changed)];
}

/** The file-keyed evaluators, by pass. */
export const FILE_EVALUATORS: Record<string, PartitionedEvaluator> = {
  /**
   * One partition per Ruby file, the dispatching file. A changed worker class
   * meets the stored `qualified`/`name` and `source` reads of each file that
   * dispatches to it.
   */
  sidekiqEdges: partitionedEvaluator({
    pass: 'sidekiqEdges',
    domain: (view) => sidekiqDispatchDomain(view.ctx),
    item: (key, view) => sidekiqDispatchFileEdges(key, view.ctx),
    candidates: (change) => changedDomainFiles('sidekiqEdges', change, sidekiqDispatchDomain),
  }),
  /**
   * One partition per `.ets` file, the navigating file. An added or removed
   * target page meets the stored `name` read of its file node's basename, and a
   * changed one the stored `path-exists` and `graph-file` reads of the chosen file.
   */
  arkuiRoutes: partitionedEvaluator({
    pass: 'arkuiRoutes',
    domain: (view) => arkuiRouterDomain(view.ctx),
    item: (key, view) => arkuiRouterFileEdges(key, view.ctx),
    candidates: (change) => changedDomainFiles('arkuiRoutes', change, arkuiRouterDomain),
  }),
};
