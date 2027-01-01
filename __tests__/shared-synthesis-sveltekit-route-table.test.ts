/**
 * The route-table input of svelteKitLinkEdges (INFRA-6812 R9, D6, PR c4). A
 * markup file's links read the SvelteKit route table, which the pass builds from
 * every route row in `#domain`. A new route can change an unchanged file's links
 * (a dynamic route its href now matches, an exact route that shadows its dynamic
 * match, a new app root), and no read the file stores today meets that route.
 * The route-table look-up is keyed by the `synthesis-key` kind (ruling 216,
 * tail-synthesis/synthesis-keys.ts), named in ROUTE_TABLE_LOOKUP_KINDS:
 * - growth: a new route that no unrelated markup file's href can match selects
 *   none of them (no re-run of the whole app root, ruling 191 item 1);
 * - parity: a new dynamic route that an unchanged file's href matches selects
 *   that file, and the published overlay equals a fresh index;
 * - control: the same edit, with the lookup's reads dropped from the base build
 *   and the sync, leaves the file unselected, so its stale links are published
 *   and parity fails.
 * The key rows (ruling 216, `route-prefix` family): an edit that changes an
 * unchanged file's output through the route table selects that file, with parity:
 * - shadow: a new exact route shadows the dynamic route an href matched;
 * - tie: a new dynamic route ties with the one an href matched, which drops the link;
 * - app root added / removed: a file's app root (its route table) changes;
 * - svelteKitPageEdges, address regained: a page whose route lost its address to
 *   an earlier route of the same name serves it when that route goes.
 */
import { createDatabase } from '../src/db/sqlite-adapter';
import { SYNTHESIS_KEY_KIND } from '../src/resolution/tail-synthesis/synthesis-keys';
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import { fixtureFiles, synthesizedEdges, type Files } from './shared-synthesis-pass-harness';
import {
  fileSynthesizedEdges, keyedWork, requireEdgeChange, rowScenario, type RowScenario,
} from './shared-synthesis-route-table-rows';

const PASS = 'svelteKitLinkEdges';

/**
 * The read kinds the route-table look-up posts for svelteKitLinkEdges (ruling 216:
 * `synthesis-key`); the control drops them from every read the pass records.
 */
const ROUTE_TABLE_LOOKUP_KINDS: readonly string[] = [SYNTHESIS_KEY_KIND];

/** An unchanged markup file whose href names no route at base, and the dynamic route it matches after the edit. */
const NAV = 'src/lib/Nav.svelte';
const NAV_ROUTE = '/article/:slug';
/** Markup files whose hrefs name only the fixture's `/login` and `/register`. */
const UNRELATED_MARKUP = ['src/lib/Footer.svelte', 'src/lib/Header.svelte', 'src/lib/Sidebar.svelte'];

const BASE: Files = {
  ...fixtureFiles(TAIL_PASS_FIXTURES[PASS]!),
  [NAV]: '<script>\n  export let slug\n</script>\n<a href="/article/{slug}">Read</a>\n',
  [UNRELATED_MARKUP[0]!]: '<a href="/login">Sign in</a>\n',
  [UNRELATED_MARKUP[1]!]: '<a href="/register">Join</a>\n',
  [UNRELATED_MARKUP[2]!]: '<a href="/login">Back</a>\n<a href="/register">Join</a>\n',
};
/** A route (`/zeta/:id`) that none of the markup files' hrefs can match. */
const GROWTH_EDIT: Files = { 'src/routes/zeta/[id]/+page.svelte': '<h1>Zeta</h1>\n' };
/** A route (`/article/:slug`) that NAV's href matches. */
const MATCHING_EDIT: Files = { 'src/routes/article/[slug]/+page.svelte': '<h1>Article</h1>\n' };

/** Unchanged files whose output the key rows' edits change, and those edits. */
const NEWS = 'src/lib/News.svelte';
const TEE = 'src/lib/Tee.svelte';
const LINK = 'apps/web/src/lib/Link.svelte';
const APP_PAGE = 'apps/web/src/routes/about/+page.svelte';
const SHADOW_BASE: Files = {
  ...BASE, 'src/routes/article/[slug]/+page.svelte': '<h1>Article</h1>\n', [NEWS]: '<a href="/article/new">New</a>\n',
};
const SHADOW_EDIT: Files = { 'src/routes/article/new/+page.svelte': '<h1>New article</h1>\n' };
const TIE_BASE: Files = { ...BASE, 'src/routes/t/[a]/+page.svelte': '<h1>A</h1>\n', [TEE]: '<script>\n  export let x\n</script>\n<a href="/t/{x}">T</a>\n' };
const TIE_EDIT: Files = { 'src/routes/t/[b]/+page.svelte': '<h1>B</h1>\n' };
/** LINK's href names `/login`, which only the repo-root app serves. */
const ROOT_BASE: Files = { ...BASE, [LINK]: '<a href="/login">Sign in</a>\n' };
const ROOT_EDIT: Files = { [APP_PAGE]: '<h1>About</h1>\n' };
const PAGE = 'svelteKitPageEdges';
/** Two pages named `/p`: the one in the `(d)` group is first in route order and serves the address. */
const PAGE_FILE = 'src/routes/p/+page.svelte';
const EARLIER_PAGE = 'src/routes/(d)/p/+page.svelte';
const PAGE_BASE: Files = {
  ...fixtureFiles(TAIL_PASS_FIXTURES[PAGE]!), [EARLIER_PAGE]: '<h1>P first</h1>\n', [PAGE_FILE]: '<h1>P</h1>\n',
};

const ROWS = {
  shadow: `${PASS} route table: a new exact route that shadows an unchanged file's dynamic match selects that file, keyed, with parity`,
  tie: `${PASS} route table: a new dynamic route that ties with an unchanged file's match selects that file, keyed, with parity`,
  rootAdded: `${PASS} route table: a new app root over an unchanged file selects that file, keyed, with parity`,
  rootRemoved: `${PASS} route table: an app root that goes selects the unchanged file under it, keyed, with parity`,
  pageRegained: `${PAGE} route table: a page whose address the removed earlier page held is selected, keyed, with parity`,
  growth: `${PASS} route table: a new route that no unrelated markup file's href can match selects none of them, keyed, with parity`,
  parity: `${PASS} route table: a new dynamic route that an unchanged file's href matches selects that file, keyed, with parity with a fresh index`,
  control: `${PASS} route table control: with the route-table lookup dropped, the same route leaves that file unselected and parity fails`,
} as const;

// Expected-red table (INFRA-6812 R9 repair plan, section 1).
const c4 = (reason: RegExp): ExpectedRed => ({ pr: 'c4', reason });
// The control row drops the look-up's reads, so it holds before and after the look-up: no entry.
// With the look-up, the keyed sync selects each row's file; the published edges
// still differ in position or ordinal only (c3's partition-in-edge-position fix,
// C3GoOwn), which c4 takes when it rebases onto it, and the entries go then.
const EDGE_ORDER = String.raw`parity differs: .*(?:invalid or repeated published edge ordinal \d+|edge payload at position \d+ \(.*\) differs)`;
const c3EdgeOrder = (row: string, selected: string): ExpectedRed =>
  ({ pr: 'c3', reason: new RegExp(`^${row}: ${selected}; .*${EDGE_ORDER}`) });
const EXPECTED_RED: ExpectedRedTable = {
  [ROWS.growth]: c3EdgeOrder('growth', String.raw`selected unrelated markup \[\]`),
  [ROWS.parity]: c3EdgeOrder('parity', String.raw`src/lib/Nav\.svelte selected true`),
  [ROWS.shadow]: c3EdgeOrder('shadow', String.raw`src/lib/News\.svelte selected true`),
  [ROWS.tie]: c3EdgeOrder('tie', String.raw`src/lib/Tee\.svelte selected true`),
  [ROWS.rootAdded]: c3EdgeOrder('rootAdded', String.raw`apps/web/src/lib/Link\.svelte selected true`),
  // Deleting a `.svelte` file admits jsxEdges (shared/scoped-synthesis-admission.ts),
  // which is then unproved: the sync falls back before these passes run keyed.
  [ROWS.rootRemoved]: c4(/^unproved-synthesis-passes: jsxEdges; /),
  [ROWS.pageRegained]: c4(/^unproved-synthesis-passes: jsxEdges; /),
};

const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

/** NAV's svelteKitLinkEdges edges to NAV_ROUTE in the index at `dbPath`: the guard of the parity and control rows. */
function navEdges(dbPath: string): number {
  const db = createDatabase(dbPath, { readOnly: true }).db;
  try {
    return synthesizedEdges(db, 'main').filter(edge => edge.synthesizedBy === 'sveltekit-link' && edge.target === NAV_ROUTE).length;
  } finally {
    db.close();
  }
}

/** A base build of BASE, then `edit` synced in a second checkout, compared with a fresh index of the edited tree. */
function scenario(name: string, edit: Files, dropLookup: boolean): Promise<RowScenario<number>> {
  return rowScenario({
    pass: PASS, name: `sveltekit-route-table-${name}`, base: BASE, edit,
    dropKinds: dropLookup ? ROUTE_TABLE_LOOKUP_KINDS : undefined, guard: navEdges,
  });
}

/** NAV's links change with the matching edit: none to NAV_ROUTE at base, at least one after; else the rows prove nothing. */
function requireNavChange(run: RowScenario<number>): void {
  if (run.guard.base !== 0 || run.guard.edited === 0) {
    throw new Error(`UNKNOWN: ${NAV}'s links to ${NAV_ROUTE} do not change with the edit (fresh indexes: base ${run.guard.base}, edited ${run.guard.edited})`);
  }
}

test.runIf(process.platform === 'linux')(ROWS.growth, async () => {
  const run = await scenario('growth', GROWTH_EDIT, false);
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  const hit = [...UNRELATED_MARKUP, NAV].filter(file => selected.includes(file));
  if (hit.length || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`growth: selected unrelated markup ${JSON.stringify(hit)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.parity, async () => {
  const run = await scenario('parity', MATCHING_EDIT, false);
  requireNavChange(run);
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (!selected.includes(NAV) || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`parity: ${NAV} selected ${selected.includes(NAV)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.control, async () => {
  const run = await scenario('control', MATCHING_EDIT, true);
  requireNavChange(run);
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (selected.includes(NAV) || !run.parity.startsWith('differs')) {
    throw new Error(`control: ${NAV} selected ${selected.includes(NAV)}; selected ${JSON.stringify(selected)}; parity ${run.parity} ` +
      '(the control must publish the stale links)');
  }
}, 300_000);

/**
 * A key row: a base build of `base`, then `edit` synced; `file`'s `synthesizedBy`
 * edges must change between the fresh indexes, and the keyed sync must select
 * `file` with no whole-graph call and publish what a fresh index holds.
 */
async function keyRow(row: string, pass: string, synthesizedBy: string, file: string, base: Files, edit: Files): Promise<void> {
  const run = await rowScenario({
    pass, name: `sveltekit-route-key-${row}`, base, edit, guard: dbPath => fileSynthesizedEdges(dbPath, synthesizedBy, file),
  });
  requireEdgeChange(file, run.guard);
  const work = keyedWork(pass, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (!selected.includes(file) || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`${row}: ${file} selected ${selected.includes(file)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}

test.runIf(process.platform === 'linux')(ROWS.shadow, () =>
  keyRow('shadow', PASS, 'sveltekit-link', NEWS, SHADOW_BASE, SHADOW_EDIT), 300_000);

test.runIf(process.platform === 'linux')(ROWS.tie, () =>
  keyRow('tie', PASS, 'sveltekit-link', TEE, TIE_BASE, TIE_EDIT), 300_000);

test.runIf(process.platform === 'linux')(ROWS.rootAdded, () =>
  keyRow('rootAdded', PASS, 'sveltekit-link', LINK, ROOT_BASE, ROOT_EDIT), 300_000);

test.runIf(process.platform === 'linux')(ROWS.rootRemoved, () =>
  keyRow('rootRemoved', PASS, 'sveltekit-link', LINK, { ...ROOT_BASE, ...ROOT_EDIT }, { [APP_PAGE]: null }), 300_000);

test.runIf(process.platform === 'linux')(ROWS.pageRegained, () =>
  keyRow('pageRegained', PAGE, 'sveltekit-page', PAGE_FILE, PAGE_BASE, { [EARLIER_PAGE]: null }), 300_000);
