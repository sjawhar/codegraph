/**
 * The evaluators of the SvelteKit passes (INFRA-6812 R9, D6, PR c4; design
 * section 2, family F): each pass's domain and per-file function from its wave A
 * split, run by the shared key loop (./partitioned.ts). A key is the file whose
 * output the partition holds (file paths are never '' or '#domain'; the loop's
 * key guard checks it).
 *
 * svelteKitPageEdges and svelteKitLinkEdges read the route table by keyed
 * look-ups (ruling 216, `route-prefix` family, ./route-prefix-keys.ts): each item
 * posts the `synthesis-key` keys that cover what it asks, then asks only index
 * ranges of route names or paths, so no scoped run builds the table.
 */
import { isTestPath } from '../../search/query-utils';
import type { QueryBuilder } from '../../db/queries';
import type { Edge, Node } from '../../types';
import { SVELTEKIT_LOAD_PAGE_RE, svelteKitLoadDomain, svelteKitLoadPageEdges } from '../callback-synthesizer';
import { appRootFor, hrefArms, type HrefLiteral, type RouteTable } from '../frameworks/expo-router';
import { destinationsForHref, hrefSegments, type HrefDestination } from '../frameworks/nextjs';
import { inSvelteKitTable, svelteKitRouteAddresses } from '../frameworks/sveltekit-router';
import { svelteKitLinkEdgesOf, svelteKitPageEdgesOf } from '../sveltekit-synthesizer';
import type { CapturedView, SynthesisChange } from '../synthesis-pass-evaluators';
import { partitionedEvaluator, type PartitionedEvaluator } from './partitioned';
import { routePrefixKey, staticPrefix } from './route-prefix-keys';
import { lookUpSynthesisKeys, postSynthesisKeys } from './synthesis-keys';

const PAGE_PASS = 'svelteKitPageEdges';
const LINK_PASS = 'svelteKitLinkEdges';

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

// =============================================================================
// Keyed look-ups of the route table (svelteKitTable, by app root)
// =============================================================================

/**
 * The look-ups of one run of a pass, by their keys: a look-up records no read,
 * so every item that asks it again posts the same keys and reuses the answer.
 * Lives for one `evaluateAll` or `evaluate` (the graph does not change within it).
 */
const runLookUps = new WeakMap<CapturedView, Map<string, unknown>>();

/**
 * Post `keys` for `pass` in the active partition and answer `lookup`, once per run
 * for one `id` (by default the keys; a look-up whose keys follow from its answer
 * names its own).
 */
function keyedLookUp<T>(
  view: CapturedView, pass: string, keys: readonly string[], lookup: (queries: QueryBuilder) => T, id = JSON.stringify(keys),
): T {
  const memo = runLookUps.get(view);
  if (memo?.has(id)) {
    postSynthesisKeys(view, pass, keys);
    return memo.get(id) as T;
  }
  const answer = lookUpSynthesisKeys(view, pass, keys, queries => lookup(queries));
  memo?.set(id, answer);
  return answer;
}

/** `evaluator` with one look-up memo per run. */
function withRunLookUps(evaluator: PartitionedEvaluator): PartitionedEvaluator {
  const inRun = async (view: CapturedView, run: () => Promise<void>): Promise<void> => {
    runLookUps.set(view, new Map());
    try { await run(); } finally { runLookUps.delete(view); }
  };
  return {
    ...evaluator,
    evaluateAll: (view, emit, onYield) => inRun(view, () => evaluator.evaluateAll(view, emit, onYield)),
    partitioner: {
      ...evaluator.partitioner,
      evaluate: (selection, view, emit, onYield) => inRun(view, () => evaluator.partitioner.evaluate(selection, view, emit, onYield)),
    },
  };
}

/** The first string after every string that starts with `prefix` (whose last character is ASCII), in binary order. */
function afterPrefix(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

/** The table routes among `nodes` whose app root is `root`, in their order. */
function tableRoutesAt(nodes: readonly Node[], root: string): Node[] {
  return nodes.filter(node => node.kind === 'route' && inSvelteKitTable(node) && appRootFor(node.filePath) === root);
}

/** The conventional source directories that end an app root (expo-router.ts appRootFor). */
const SOURCE_DIRS = ['src/', 'pages/', 'app/', 'routes/'];
const SOURCE_DIR_RE = /^(?:src|pages|app|routes)$/;
/** Rows per page of the root witness's range look-up. */
const WITNESS_PAGE = 16;

/**
 * The app roots a file can belong to, longest first: each directory prefix of it
 * before its first conventional source directory, then ''. The file's app root
 * (expo-router.ts routesForFile) is the longest of them that has a table route.
 */
function candidateRoots(file: string): string[] {
  const roots = [''];
  let dir = '';
  for (const seg of file.split('/').slice(0, -1)) {
    if (SOURCE_DIR_RE.test(seg)) break;
    dir += seg + '/';
    roots.push(dir);
  }
  return roots.reverse();
}

/** A table route whose app root is `root`, or undefined: every such route's file is under `root` + a source directory. */
function rootWitness(queries: QueryBuilder, root: string): Node | undefined {
  for (const dir of SOURCE_DIRS) {
    let from = root + dir;
    const to = afterPrefix(root + dir);
    for (;;) {
      const page = queries.getNodesOfKindInPathRange('route', from, to, WITNESS_PAGE);
      const found = tableRoutesAt(page, root)[0];
      if (found) return found;
      if (page.length < WITNESS_PAGE) break;
      // A table route's file holds one route row, so no row of the last file is one.
      from = page[page.length - 1]!.filePath + '\u0000';
    }
  }
  return undefined;
}

/**
 * The route that holds `address` in `root`'s table: the first route named it,
 * else the first route whose `:x?` shortening it is (svelteKitTable's filing order).
 */
function addressOwner(queries: QueryBuilder, root: string, address: string): Node | undefined {
  const named = tableRoutesAt(queries.getNodesOfKindInNameRange('route', address, address + '\u0000'), root)[0];
  if (named) return named;
  const longer = address + '/:';
  return tableRoutesAt(queries.getNodesOfKindInNameRange('route', longer, afterPrefix(longer)), root)
    .find(node => svelteKitRouteAddresses(node.name).indexOf(address) > 0);
}

/**
 * The dynamic entries of `root`'s table (svelteKitTable: each full route name
 * with a `:`, and each shortening its route holds) whose address `fits`, among
 * the routes named in [from, to). Every route filed at such an address is named
 * in the range, so the holder of each shortening is decided here.
 */
function dynamicEntries(
  queries: QueryBuilder, root: string, [from, to]: readonly [string, string], fits: (segs: readonly string[]) => boolean,
): RouteTable['dynamic'] {
  const routes = tableRoutesAt(queries.getNodesOfKindInNameRange('route', from, to), root);
  const named = new Set(routes.map(node => node.name));
  const shortenedBy = new Map<string, Node>();
  for (const node of routes) {
    for (const address of svelteKitRouteAddresses(node.name).slice(1)) if (!shortenedBy.has(address)) shortenedBy.set(address, node);
  }
  const entries: RouteTable['dynamic'] = [];
  for (const node of routes) {
    svelteKitRouteAddresses(node.name).forEach((address, i) => {
      if (!address.includes(':')) return;
      const segs = address.split('/').slice(1);
      if (!fits(segs)) return;
      if (i === 0 || (!named.has(address) && shortenedBy.get(address) === node)) entries.push({ node, segs });
    });
  }
  return entries;
}

const samePrefix = (a: readonly string[], b: readonly string[]) => a.length >= b.length && b.every((seg, i) => a[i] === seg);
const sameSegs = (a: readonly string[], b: readonly string[]) => a.length === b.length && samePrefix(a, b);
/** The names that start with `prefix`, which ends with an ASCII character. */
const namesUnder = (prefix: string): [string, string] => [prefix, afterPrefix(prefix)];
/** `address` and the names under `address` + '/' ('0' follows '/'). */
const namesFrom = (address: string): [string, string] => [address, address + '0'];

/**
 * The routes an href names in `root`'s table, by keyed look-ups: for each arm
 * (segments h, n of them, the first hole at j), the route at its address; each
 * dynamic entry of n segments whose static prefix is h's first k segments
 * (k <= j); and, past a hole, each whose static prefix runs on from h's first j.
 * No other entry can match h (expo-router.ts matchRoute), so the small table
 * answers as the whole table does.
 */
function keyedDestinations(view: CapturedView, root: string, href: HrefLiteral): HrefDestination[] {
  const table: RouteTable = { source: [], exact: new Map(), dynamic: [] };
  const seen = new Set<string>();
  const add = (entries: RouteTable['dynamic']) => {
    for (const entry of entries) {
      const id = `${entry.node.id}\u0000${entry.segs.join('/')}`;
      if (seen.has(id)) continue;
      seen.add(id);
      table.dynamic.push(entry);
    }
  };
  for (const arm of hrefArms(href)) {
    const segs = hrefSegments(arm);
    if (segs === null) continue;
    const n = segs.length;
    const hole = segs.indexOf('*');
    const j = hole < 0 ? n : hole;
    if (hole < 0) {
      const address = '/' + segs.join('/');
      const owner = keyedLookUp(view, LINK_PASS, [routePrefixKey(['address', root, address])],
        queries => addressOwner(queries, root, address));
      if (owner) table.exact.set(address, owner);
    }
    // No dynamic entry has no segment.
    if (n === 0) continue;
    for (let k = 0; k <= j; k++) {
      const prefix = segs.slice(0, k);
      // k < n: segment k is a parameter, so the names run on with `:` there. k = n:
      // the address is the href's own, and its routes are named it or it + '/…'.
      const range = k < n ? namesUnder(`/${prefix.join('/')}${k ? '/' : ''}:`) : namesFrom(`/${prefix.join('/')}`);
      add(keyedLookUp(view, LINK_PASS, [routePrefixKey(['prefix', root, n, prefix])], queries =>
        dynamicEntries(queries, root, range, s => s.length === n && sameSegs(staticPrefix(s), prefix))));
    }
    if (j < n) {
      const open = segs.slice(0, j);
      add(keyedLookUp(view, LINK_PASS, [routePrefixKey(['open', root, n, open])], queries =>
        dynamicEntries(queries, root, namesUnder(`/${open.join('/')}${j ? '/' : ''}`),
          s => s.length === n && staticPrefix(s).length > j && samePrefix(staticPrefix(s), open))));
    }
  }
  return destinationsForHref(href, table);
}

/**
 * The app root of a markup file, by keyed look-ups: for each candidate root,
 * longest first, a table route there (the witness). A root with none posts
 * `["root", d]`, which any table route there touches; the root found posts its
 * witness's address, which the witness's removal touches (not `["root", d]`,
 * which every page added in d would touch). Null: the file is under no app root.
 */
function linkRoot(view: CapturedView, file: string): string | null {
  for (const root of candidateRoots(file)) {
    const witness = keyedLookUp(view, LINK_PASS, [], queries => rootWitness(queries, root), `witness:${root}`);
    if (!witness) {
      postSynthesisKeys(view, LINK_PASS, [routePrefixKey(['root', root])]);
      continue;
    }
    postSynthesisKeys(view, LINK_PASS, [routePrefixKey(['address', root, witness.name])]);
    return root;
  }
  return null;
}

// =============================================================================
// svelteKitPageEdges
// =============================================================================

/** A SvelteKit page file: the file of each route the table holds. */
const SVELTEKIT_PAGE_FILE_RE = /\/\+page\.svelte$/;

/**
 * svelteKitPageEdges's domain: the file of every table route, in route order,
 * not only the routes that hold an address, so a page that regains its address
 * keeps a partition whose keyed read its regain touches.
 */
function svelteKitPageDomain(view: CapturedView): string[] {
  return [...new Set(view.ctx.getNodesByKind('route').filter(inSvelteKitTable).map(node => node.filePath))];
}

/**
 * svelteKitPageEdges for one page file: each of its table routes that holds an
 * address → the component in its file. A route holds an address exactly when it
 * is the first route of its name in its app root (a route that loses its name
 * loses each of its shortenings to the same earlier route), so the item posts and
 * asks only `["address", root, name]`.
 */
function svelteKitPageItem(file: string, view: CapturedView): readonly Edge[] {
  const root = appRootFor(file);
  const pages: Node[] = [];
  for (const node of view.ctx.getNodesInFile(file)) {
    if (node.kind !== 'route' || !inSvelteKitTable(node)) continue;
    const first = keyedLookUp(view, PAGE_PASS, [routePrefixKey(['address', root, node.name])],
      queries => tableRoutesAt(queries.getNodesOfKindInNameRange('route', node.name, node.name + '\u0000'), root)[0]);
    if (first?.id === node.id) pages.push(node);
  }
  return svelteKitPageEdgesOf(pages, view.ctx);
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

// =============================================================================
// svelteKitLinkEdges
// =============================================================================

/** A markup file svelteKitLinkEdges reads: a non-test `.svelte` file. */
function isLinkMarkup(file: string): boolean {
  return file.endsWith('.svelte') && !isTestPath(file);
}

/**
 * svelteKitLinkEdges for one markup file: its `path-exists` (a file that is gone
 * records the read that sees it come back), its app root, then the shared link
 * code with each href's routes from keyed look-ups.
 */
function svelteKitLinkItem(file: string, view: CapturedView): readonly Edge[] {
  view.ctx.fileExists(file);
  const root = linkRoot(view, file);
  if (root === null) return [];
  return svelteKitLinkEdgesOf(file, view.ctx, href => keyedDestinations(view, root, href));
}

/**
 * svelteKitLinkEdges's keys the change can create or join: each changed markup
 * file (a changed file, or the file of a changed row). A route row that changes an
 * unchanged file's links meets that file's stored `synthesis-key` reads.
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
    item: (file, view) => svelteKitLoadPageEdges(file, view.ctx),
    candidates: (change) => svelteKitLoadCandidates(change),
  }),
  /** One partition per file of a table route; each asks the table by key (`route-prefix`, address keys). */
  svelteKitPageEdges: withRunLookUps(partitionedEvaluator({
    pass: PAGE_PASS,
    domain: (view) => svelteKitPageDomain(view),
    item: (file, view) => svelteKitPageItem(file, view),
    candidates: (change) => svelteKitPageCandidates(change),
  })),
  /**
   * One partition per markup file (every non-test `.svelte` file, so a new app
   * root meets an unchanged file through its `["root", d]` read); each asks the
   * table by key (`route-prefix`).
   */
  svelteKitLinkEdges: withRunLookUps(partitionedEvaluator({
    pass: LINK_PASS,
    domain: (view) => view.ctx.getAllFiles().filter(isLinkMarkup),
    item: (file, view) => svelteKitLinkItem(file, view),
    candidates: (change) => svelteKitLinkCandidates(change),
  })),
};
