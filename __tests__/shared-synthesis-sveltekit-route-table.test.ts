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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import {
  baseAndInit, fixtureFiles, freshIndex, keyedOnly, measuredSync, message, routesText, secondCheckout, sharedFixture,
  synthesizedEdges, writeFiles, type Files, type MeasuredSync, type PassWork,
} from './shared-synthesis-pass-harness';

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

interface Scenario {
  readonly sync: MeasuredSync;
  readonly parity: string;
  /** svelteKitLinkEdges edges to NAV_ROUTE in a fresh index of the base and of the edited tree. */
  readonly navEdges: { readonly base: number; readonly edited: number };
}

/** Drops the lookup's reads from every SynthesisReads of the pass, for the control. */
function dropLookupReads(): void {
  const read = SynthesisReads.prototype.read;
  vi.spyOn(SynthesisReads.prototype, 'read').mockImplementation(function (this: SynthesisReads, kind: string, key: string, empty?: boolean) {
    if ((this as unknown as { pass: string }).pass === PASS && ROUTE_TABLE_LOOKUP_KINDS.includes(kind)) return;
    read.call(this, kind, key, empty);
  });
}

function navEdges(dbPath: string): number {
  const db = createDatabase(dbPath, { readOnly: true }).db;
  try {
    return synthesizedEdges(db, 'main').filter(edge => edge.synthesizedBy === 'sveltekit-link' && edge.target === NAV_ROUTE).length;
  } finally {
    db.close();
  }
}

/** A base build of BASE, then `edit` synced in a second checkout, compared with a fresh index of the edited tree. */
async function scenario(name: string, edit: Files, dropLookup: boolean): Promise<Scenario> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-sveltekit-route-table-${name}-`));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  if (dropLookup) dropLookupReads();
  try {
    const shared = sharedFixture(directory, `github.com/example/sveltekit-route-table-${name}`, BASE);
    const targetPath = await freshIndex(shared, 'target', edit);
    const parentPath = await freshIndex(shared, 'parent', {});
    const counts = { base: navEdges(parentPath), edited: navEdges(targetPath) };
    const { generation } = await baseAndInit(shared);
    const checkout = await secondCheckout(shared, name, generation);
    writeFiles(checkout.root, edit);
    const sync = await measuredSync(checkout, generation);
    let parity = 'not compared';
    if (sync.refused === undefined) {
      const target = createDatabase(targetPath, { readOnly: true }).db;
      const { connection, status } = openSharedIndex(checkout);
      try {
        if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
        compareRows(target, connection.getDb(), 'temp', `${PASS} ${name} overlay`, { published: true, zero: ['unresolved_refs'] });
        parity = 'equal';
      } catch (error) {
        parity = `differs: ${message(error)}`;
      } finally {
        connection?.close();
        target.close();
      }
    }
    return { sync, parity, navEdges: counts };
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** The pass's work in a keyed sync; a sync that is not keyed throws its first route's reason, as the pass table does. */
function keyedWork(sync: MeasuredSync, parity: string): PassWork {
  if (!keyedOnly(sync)) {
    const first = sync.refused !== undefined ? `refused: ${sync.refused}` : (sync.runs[0]?.reason ?? `route ${sync.runs[0]?.route ?? 'none'}`);
    throw new Error(`${first}; routes ${routesText(sync)}; parity ${parity}`);
  }
  const passes = sync.runs[0]?.synthesis?.passes;
  if (!passes) throw new Error(`counter absent: ReplayWork.synthesis.passes (keyed; parity ${parity})`);
  return passes[PASS] ?? {};
}

/** NAV's links change with the matching edit: none to NAV_ROUTE at base, at least one after; else the rows prove nothing. */
function requireNavChange(run: Scenario): void {
  if (run.navEdges.base !== 0 || run.navEdges.edited === 0) {
    throw new Error(`UNKNOWN: ${NAV}'s links to ${NAV_ROUTE} do not change with the edit (fresh indexes: base ${run.navEdges.base}, edited ${run.navEdges.edited})`);
  }
}

test.runIf(process.platform === 'linux')(ROWS.growth, async () => {
  const run = await scenario('growth', GROWTH_EDIT, false);
  const work = keyedWork(run.sync, run.parity);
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
  const work = keyedWork(run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (!selected.includes(NAV) || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`parity: ${NAV} selected ${selected.includes(NAV)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.control, async () => {
  const run = await scenario('control', MATCHING_EDIT, true);
  requireNavChange(run);
  const work = keyedWork(run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (selected.includes(NAV) || !run.parity.startsWith('differs')) {
    throw new Error(`control: ${NAV} selected ${selected.includes(NAV)}; selected ${JSON.stringify(selected)}; parity ${run.parity} ` +
      '(the control must publish the stale links)');
  }
}, 300_000);
