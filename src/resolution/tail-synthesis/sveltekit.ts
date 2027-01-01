/**
 * The evaluators of the SvelteKit passes (INFRA-6812 R9, D6, PR c4; design
 * section 2, family F): each pass's domain and per-file function from its wave A
 * split, run by the shared key loop (./partitioned.ts). A key is the file whose
 * output the partition holds (file paths are never '' or '#domain'; the loop's
 * key guard checks it).
 */
import { isTestPath } from '../../search/query-utils';
import type { Edge } from '../../types';
import { SVELTEKIT_LOAD_PAGE_RE, svelteKitLoadDomain, svelteKitLoadPageEdges } from '../callback-synthesizer';
import { svelteKitTable, type SvelteKitTable } from '../frameworks/sveltekit-router';
import {
  svelteKitLinkDomain,
  svelteKitLinkFileEdges,
  svelteKitPageDomain,
  svelteKitPageFileEdges,
} from '../sveltekit-synthesizer';
import type { CapturedView, SynthesisChange } from '../synthesis-pass-evaluators';
import { partitionedEvaluator, partitionedTableEvaluator, type PartitionedEvaluator } from './partitioned';

/** A page's or a layout's sibling loader: `+page.server.ts`, `+layout.js`, and so on. */
const SVELTEKIT_LOADER_RE = /(.*\/)(\+(?:page|layout))(?:\.server)?\.(?:ts|js)$/;

/** The files of the change: the changed files and the files of the changed rows (old and new). */
function changedPaths(change: SynthesisChange): Set<string> {
  const files = new Set(change.changedFiles);
  for (const node of change.changedNodes) files.add(node.filePath);
  return files;
}

/**
 * svelteKitEdges's keys the change can create or join: each changed page or
 * layout file, and the page or layout beside each changed loader (a loader also
 * meets its page's stored `path-exists` and `graph-file` reads).
 */
function svelteKitLoadCandidates(change: SynthesisChange): Set<string> {
  const keys = new Set<string>();
  for (const file of changedPaths(change)) {
    if (SVELTEKIT_LOAD_PAGE_RE.test(file)) keys.add(file);
    const loader = SVELTEKIT_LOADER_RE.exec(file);
    if (loader) keys.add(`${loader[1]}${loader[2]}.svelte`);
  }
  return keys;
}

/** A SvelteKit page file: the file of each route the table holds. */
const SVELTEKIT_PAGE_FILE_RE = /\/\+page\.svelte$/;

/**
 * The addresses a route is filed under in its app root's table (svelteKitTable):
 * its path, and each shorter path a trailing optional parameter (`:x?`) also
 * serves. The first route at an address keeps it, so another file's route at one
 * of them decides whether this file's route is in the table.
 */
function routeAddresses(path: string): string[] {
  const addresses = [path];
  let segs = path.split('/').slice(1);
  while (segs.length > 1 && /^:.*\?$/.test(segs[segs.length - 1]!)) {
    segs = segs.slice(0, -1);
    addresses.push('/' + segs.join('/'));
  }
  return addresses;
}

/**
 * svelteKitPageEdges for one page file. The route table is the domain's; the
 * file records by key what decides its share of it: its own graph-file (its
 * routes and its component), and the `name` of each address its routes are
 * filed under, which another file's route at that address meets.
 */
function svelteKitPageItem(file: string, table: SvelteKitTable, view: CapturedView): readonly Edge[] {
  for (const node of view.ctx.getNodesInFile(file)) {
    if (node.kind !== 'route') continue;
    for (const address of routeAddresses(node.name)) view.ctx.observeDependency?.('name', address);
  }
  return svelteKitPageFileEdges(file, table, view.ctx);
}

/** svelteKitPageEdges's keys the change can create or join: each changed page file, and the file of each changed route row. */
function svelteKitPageCandidates(change: SynthesisChange): Set<string> {
  const keys = new Set<string>();
  for (const file of change.changedFiles) if (SVELTEKIT_PAGE_FILE_RE.test(file)) keys.add(file);
  for (const node of change.changedNodes) {
    if (node.kind === 'route' && SVELTEKIT_PAGE_FILE_RE.test(node.filePath)) keys.add(node.filePath);
  }
  return keys;
}

/** A markup file svelteKitLinkEdges reads: a non-test `.svelte` file (svelteKitLinkDomain). */
function isLinkMarkup(file: string): boolean {
  return file.endsWith('.svelte') && !isTestPath(file);
}

/**
 * svelteKitLinkEdges for one markup file: its `path-exists` (a file that is gone
 * records the read that sees it come back), then svelteKitLinkFileEdges, which
 * reads the file's source and graph-file and records the `name` of each route an
 * href reaches and of each literal href path that reaches none.
 */
function svelteKitLinkItem(file: string, table: SvelteKitTable, view: CapturedView): readonly Edge[] {
  view.ctx.fileExists(file);
  return svelteKitLinkFileEdges(file, table, view.ctx);
}

/**
 * svelteKitLinkEdges's keys the change can create or join: each changed markup
 * file (a changed file, or the file of a changed row). A route row that is added
 * or removed meets the stored `name` reads of the files whose hrefs named it; a
 * new dynamic route or a new app root that an unchanged file's href now meets is
 * the route-table input that is not keyed yet (the expected-red rows of
 * shared-synthesis-sveltekit-route-table.test.ts).
 */
function svelteKitLinkCandidates(change: SynthesisChange): Set<string> {
  return new Set([...changedPaths(change)].filter(isLinkMarkup));
}

/** The SvelteKit evaluators, by pass. */
export const SVELTEKIT_EVALUATORS: Record<string, PartitionedEvaluator> = {
  /** One partition per `+page.svelte` / `+layout.svelte` file. */
  svelteKitEdges: partitionedEvaluator({
    pass: 'svelteKitEdges',
    domain: (view) => svelteKitLoadDomain(view.ctx),
    item: (file, view) => { view.ctx.getAllFiles(); return svelteKitLoadPageEdges(file, view.ctx); },
    candidates: (change) => svelteKitLoadCandidates(change),
  }),
  /**
   * One partition per `+page.svelte` file. The route table (every route row) is
   * read in the domain; a route row added or removed is its own file's key.
   */
  svelteKitPageEdges: partitionedTableEvaluator<SvelteKitTable>({
    pass: 'svelteKitPageEdges',
    table: (view) => svelteKitTable(view.ctx),
    domain: (view, table = svelteKitTable(view.ctx)) => svelteKitPageDomain(table),
    item: (file, table, view) => { view.ctx.getAllFiles(); return svelteKitPageItem(file, table, view); },
    candidates: (change) => svelteKitPageCandidates(change),
  }),
  /**
   * One partition per markup file (a non-test `.svelte` file under an app root
   * with a page). The route table is read in the domain; each file records by key
   * what its hrefs asked of it.
   */
  svelteKitLinkEdges: partitionedTableEvaluator<SvelteKitTable>({
    pass: 'svelteKitLinkEdges',
    table: (view) => svelteKitTable(view.ctx),
    domain: (view, table = svelteKitTable(view.ctx)) => svelteKitLinkDomain(table, view.ctx),
    item: (file, table, view) => { view.ctx.getAllFiles(); return svelteKitLinkItem(file, table, view); },
    candidates: (change) => svelteKitLinkCandidates(change),
  }),
};

// CONTROL (ii): no candidates.
for (const e of Object.values(SVELTEKIT_EVALUATORS)) Object.assign(e.partitioner, { candidates: () => [] });
