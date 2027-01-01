/**
 * The route-table input of svelteKitLinkEdges (INFRA-6812 R9, D6, PR c4). A
 * markup file's links read the SvelteKit route table, which the pass builds from
 * every route row in `#domain`. A new route can change an unchanged file's links
 * (a dynamic route its href now matches, an exact route that shadows its dynamic
 * match, a new app root), and no read the file stores today meets that route.
 * These rows stay red until the route-table lookup lands (the architect's ruling
 * on a pattern-lookup posting kind); the PR that adds it names its read kinds in
 * ROUTE_TABLE_LOOKUP_KINDS and deletes the entries:
 * - growth: a new route that no unrelated markup file's href can match selects
 *   none of them (no re-run of the whole app root, ruling 191 item 1);
 * - parity: a new dynamic route that an unchanged file's href matches selects
 *   that file, and the published overlay equals a fresh index;
 * - control: the same edit, with the lookup's reads dropped from the base build
 *   and the sync, leaves the file unselected, so its stale links are published
 *   and parity fails.
 */
import { createDatabase } from '../src/db/sqlite-adapter';
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import { fixtureFiles, synthesizedEdges, type Files } from './shared-synthesis-pass-harness';
import { keyedWork, rowScenario, type RowScenario } from './shared-synthesis-route-table-rows';

const PASS = 'svelteKitLinkEdges';

/**
 * The read kinds the route-table lookup posts for svelteKitLinkEdges. Empty until
 * the lookup lands; the control drops them from every read the pass records.
 */
const ROUTE_TABLE_LOOKUP_KINDS: readonly string[] = [];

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

const ROWS = {
  growth: `${PASS} route table: a new route that no unrelated markup file's href can match selects none of them, keyed, with parity`,
  parity: `${PASS} route table: a new dynamic route that an unchanged file's href matches selects that file, keyed, with parity with a fresh index`,
  control: `${PASS} route table control: with the route-table lookup dropped, the same route leaves that file unselected and parity fails`,
} as const;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): every c4 pass is
// refused by name until the c4 registry entries reach the driver, and then these
// rows stay red until the route-table lookup lands.
const c4 = (reason: RegExp): ExpectedRed => ({ pr: 'c4', reason });
const EXPECTED_RED: ExpectedRedTable = {
  [ROWS.growth]: c4(/^unproved-synthesis-passes: /),
  [ROWS.parity]: c4(/^unproved-synthesis-passes: /),
  [ROWS.control]: c4(/^unproved-synthesis-passes: /),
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
