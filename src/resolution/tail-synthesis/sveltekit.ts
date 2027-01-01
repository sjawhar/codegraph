/**
 * The evaluators of the SvelteKit passes (INFRA-6812 R9, D6, PR c4; design
 * section 2, family F): each pass's domain and per-file function from its wave A
 * split, run by the shared key loop (./partitioned.ts). A key is the file whose
 * output the partition holds (file paths are never '' or '#domain'; the loop's
 * key guard checks it).
 */
import { SVELTEKIT_LOAD_PAGE_RE, svelteKitLoadDomain, svelteKitLoadPageEdges } from '../callback-synthesizer';
import type { SynthesisChange } from '../synthesis-pass-evaluators';
import { partitionedEvaluator, type PartitionedEvaluator } from './partitioned';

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

/** The SvelteKit evaluators, by pass. */
export const SVELTEKIT_EVALUATORS: Record<string, PartitionedEvaluator> = {
  /** One partition per `+page.svelte` / `+layout.svelte` file. */
  svelteKitEdges: partitionedEvaluator({
    pass: 'svelteKitEdges',
    domain: (view) => svelteKitLoadDomain(view.ctx),
    item: (file, view) => svelteKitLoadPageEdges(file, view.ctx),
    candidates: (change) => svelteKitLoadCandidates(change),
  }),
};
