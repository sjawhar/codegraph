/**
 * The evaluators of the c4 passes keyed by a file (INFRA-6812 R9, D6, PR c4;
 * design section 2, family F): each pass's domain and per-file function from its
 * wave A split, run by the shared key loop (./partitioned.ts). A key is the path
 * of the file whose output the partition holds; the per-file function reads that
 * file and keyed lookups only. `candidates` gives the changed files the domain
 * takes: a file another file depends on (a worker class, a target page) meets
 * the dependent file's stored reads, so it needs no candidate.
 */
import type { Node } from '../../types';
import type { ResolutionContext } from '../types';
import {
  arkuiRouterDomain,
  arkuiRouterFileEdges,
  sidekiqDispatchDomain,
  sidekiqDispatchFileEdges,
  vueNuxtComponents,
  vueTemplateDomain,
  vueTemplateFileEdges,
} from '../callback-synthesizer';
import type { SynthesisChange } from '../synthesis-pass-evaluators';
import { httpRoutes, testRequestDomain, testRequestFileEdges, type HttpRoute } from '../tier-synthesizer';
import { partitionedEvaluator, partitionedTableEvaluator, type PartitionedEvaluator } from './partitioned';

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
  /**
   * One partition per `.vue` file. The Nuxt component map (vueNuxtComponents,
   * from every component node) is the pass's table, read in `#domain`; a file
   * records by key what it asked of it: each basename a component answering a
   * Nuxt tag can carry (`name`), and the component it chose (`file-name`).
   */
  vueEdges: partitionedTableEvaluator<Map<string, Node>>({
    pass: 'vueEdges',
    table: (view, onYield) => vueNuxtComponents(view.ctx, onYield),
    domain: (view) => vueTemplateDomain(view.ctx),
    item: (key, nuxtComponents, view) => vueTemplateFileEdges(key, nuxtComponents, view.ctx),
    candidates: (change) => changedDomainFiles('vueEdges', change, vueTemplateDomain),
  }),
  /**
   * One partition per test file (Java, Kotlin and PHP tests). The HTTP route
   * list (httpRoutes, from every route node) is the pass's table, read in
   * `#domain`; a file records by key the route each request matched (`node`)
   * and each request's method and path when it has no hole (`name`).
   */
  testRequestEdges: partitionedTableEvaluator<HttpRoute[]>({
    pass: 'testRequestEdges',
    table: (view) => httpRoutes(view.ctx),
    domain: (view) => testRequestDomain(view.ctx),
    item: (key, routes, view) => testRequestFileEdges(key, routes, view.ctx),
    candidates: (change) => changedDomainFiles('testRequestEdges', change, testRequestDomain),
  }),
};
