/**
 * The routing input of cppTemplateEdges (INFRA-6812 R9, D6, PR c4). Which
 * template a failed reference goes through is decided by reads in other files:
 * an out-of-line member's call on a data member reads the member's declared type
 * in the class's header. An edit to that header can route a reference of an
 * unchanged file to a template, and no read of that template names the file, so
 * a keyed run of the template does not see the reference (global input 3 of the
 * C4WHB2 report). This row stays red until the routing lookup lands (a posting
 * kind keyed by reference file or member name, the architect's ruling); the PR
 * that adds it deletes the entry:
 * - parity: `Cache::Run` in `cache_run.h` (unchanged) calls `own_.Clear()`;
 *   the edit in `cache.h` changes `own_` from `int` to the parameter `Shard`, so
 *   the call goes through `Cache`'s parameter onto `FastShard::Clear` and
 *   `SlowShard::Clear` in a fresh index of the edited tree and in none of the
 *   base (the guard), and a keyed sync must publish those edges, equal to a
 *   fresh index.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import {
  baseAndInit, freshIndex, keyedOnly, measuredSync, message, routesText, secondCheckout, sharedFixture,
  synthesizedEdges, writeFiles, type Files, type MeasuredSync,
} from './shared-synthesis-pass-harness';

const PASS = 'cppTemplateEdges';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

/** `cache.h` with the data member `own_` declared as `type`. */
const cacheHeader = (type: string): string => lines(
  '#include "shards.h"',
  'template <typename Shard>',
  'class Cache {',
  ' public:',
  '  void Run();',
  '  void Tidy(Shard& shard) { shard.Clear(); }',
  ' private:',
  `  ${type} own_;`,
  '};',
);

/**
 * `Cache` is a template at base through `Tidy`'s reference in `cache.h`; the
 * out-of-line `Cache::Run` in `cache_run.h` calls `own_.Clear()`, which goes
 * through no parameter while `own_` is an `int`. `shards.h` is the one of
 * cpp-template-instantiations.test.ts: with the two structs alone, a fresh index
 * holds no `FastShard::Clear` method and no template edge at all (Job
 * c4-whb4-diag2).
 */
const BASE: Files = {
  'shards.h': lines(
    'struct Inner { void Deep() {} };',
    'struct FastShard { using Part = Inner; void Clear() {} };',
    'struct SlowShard { using Part = Inner; void Clear() {} };',
  ),
  'cache.h': cacheHeader('int'),
  'cache_run.h': lines('#include "cache.h"', 'template <typename Shard>', 'void Cache<Shard>::Run() { own_.Clear(); }'),
  'use.cc': lines('#include "cache_run.h"', 'Cache<FastShard> fast;', 'Cache<SlowShard> slow;'),
};
/** The edit in another file: `own_` becomes a `Shard`, so `cache_run.h`'s call goes through `Cache`'s parameter. */
const ROUTING_EDIT: Files = { 'cache.h': cacheHeader('Shard') };

const ROWS = {
  parity: `${PASS} routing: an edit in a class's header that routes an unchanged file's reference to a template, keyed, with parity with a fresh index`,
} as const;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): every c4 pass is
// refused by name until the c4 registry entries reach the driver, and then this
// row stays red until the routing lookup lands.
const c4 = (reason: RegExp): ExpectedRed => ({ pr: 'c4', reason });
const EXPECTED_RED: ExpectedRedTable = {
  [ROWS.parity]: c4(/^unproved-synthesis-passes: /),
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

interface Scenario {
  readonly sync: MeasuredSync;
  readonly parity: string;
  /** cppTemplateEdges edges from `Run` in a fresh index of the base and of the edited tree. */
  readonly runEdges: { readonly base: number; readonly edited: number };
}

function runEdges(dbPath: string): number {
  const db = createDatabase(dbPath, { readOnly: true }).db;
  try {
    return synthesizedEdges(db, 'main').filter(edge => edge.synthesizedBy === 'cpp-template-argument' && edge.source === 'Run').length;
  } finally {
    db.close();
  }
}

/** A base build of BASE, then `edit` synced in a second checkout, compared with a fresh index of the edited tree. */
async function scenario(name: string, edit: Files): Promise<Scenario> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-cpp-template-routing-${name}-`));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, `github.com/example/cpp-template-routing-${name}`, BASE);
    const targetPath = await freshIndex(shared, 'target', edit);
    const parentPath = await freshIndex(shared, 'parent', {});
    const counts = { base: runEdges(parentPath), edited: runEdges(targetPath) };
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
    return { sync, parity, runEdges: counts };
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** A sync that is not keyed throws its first route's reason, as the pass table does. */
function requireKeyed(sync: MeasuredSync, parity: string): void {
  if (keyedOnly(sync)) return;
  const first = sync.refused !== undefined ? `refused: ${sync.refused}` : (sync.runs[0]?.reason ?? `route ${sync.runs[0]?.route ?? 'none'}`);
  throw new Error(`${first}; routes ${routesText(sync)}; parity ${parity}`);
}

test.runIf(process.platform === 'linux')(ROWS.parity, async () => {
  const run = await scenario('parity', ROUTING_EDIT);
  // The guard: the edit changes Cache's edges in fresh indexes, else the row proves nothing.
  if (run.runEdges.base !== 0 || run.runEdges.edited === 0) {
    throw new Error(`UNKNOWN: Cache::Run's template edges do not change with the edit (fresh indexes: base ${run.runEdges.base}, edited ${run.runEdges.edited})`);
  }
  requireKeyed(run.sync, run.parity);
  if (run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`parity: whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);
