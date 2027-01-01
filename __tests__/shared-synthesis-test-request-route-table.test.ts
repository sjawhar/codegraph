/**
 * The route-list input of testRequestEdges (INFRA-6812 R9, D6, PR c4). A test
 * file's requests are matched against the HTTP route list, which the pass builds
 * from every route row in `#domain`. A test file records by key only the route
 * each request matched (`node`) and each request's method and path as written
 * (`name`), so a new route that an unchanged request now matches, named other
 * than the request spells it (`GET /api/users/{id}` for `GET api/users/5`),
 * meets no stored read. These rows stay red until the route-list lookup lands
 * (the architect's ruling on a pattern-lookup posting kind); the PR that adds
 * it names its read kinds in ROUTE_LIST_LOOKUP_KINDS and deletes the entries:
 * - growth: a new route whose literal segments no unrelated test's request
 *   spells selects none of them (no re-run of every test file, ruling 191 item 1);
 * - parity: a new route that an unchanged test's request matches selects that
 *   file, and the published overlay equals a fresh index;
 * - control: a route removed under a test that matched it, with the file's route
 *   lookup (the reads of ROUTE_LIST_LOOKUP_KINDS) dropped from the base build and
 *   the sync, leaves the file unselected, so its stale edge is published and
 *   parity fails.
 */
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import { fixtureFiles, type Files } from './shared-synthesis-pass-harness';
import { fileSynthesizedEdges, keyedWork, requireEdgeChange, rowScenario } from './shared-synthesis-route-table-rows';

const PASS = 'testRequestEdges';

/**
 * The read kinds of a test file's route lookup: the route a request matched
 * (`node`) and the request as written (`name`). The PR that adds the route-list
 * lookup adds its kinds; the control drops all of them from every read the pass
 * records.
 */
const ROUTE_LIST_LOOKUP_KINDS: readonly string[] = ['node', 'name'];

const lines = (...text: string[]): string => `${text.join('\n')}\n`;
const routes = (...entries: string[]): string => lines('<?php', ...entries);
const requestTest = (name: string, method: string, call: string): string => lines(
  '<?php',
  `class ${name} extends TestCase {`,
  `    public function ${method}() { $this->${call}; }`,
  '}',
);

/**
 * routes/api.php at base (Laravel prefixes each path with `/api`): a POST
 * fallback `{action}` listed first, two GET routes that two unrelated tests
 * request, and the fixture's `POST me` listed last (the control removes it, and
 * the lines above it keep their node ids).
 */
const ROUTE_LINES = [
  "Route::post('{action}', [AuthController::class, 'fallback']);",
  "Route::get('other1', [OtherController::class, 'one']);",
  "Route::get('other2', [OtherController::class, 'two']);",
  "Route::post('me', [AuthController::class, 'login']);",
];

/** The fixture's test: `POST api/me`, matched by `POST /api/me`, and by `POST /api/{action}` once that route is gone. */
const AUTH_TEST = 'tests/Feature/AuthTest.php';
/** An unchanged test whose `GET api/users/5` no route matches at base. */
const USER_TEST = 'tests/Feature/UserTest.php';
/** Tests whose requests spell `api/other<k>`: the first two matched at base, the third by no route. */
const UNRELATED_TESTS = ['tests/Feature/Other1Test.php', 'tests/Feature/Other2Test.php', 'tests/Feature/Other3Test.php'];

const BASE: Files = {
  ...fixtureFiles(TAIL_PASS_FIXTURES[PASS]!),
  'routes/api.php': routes(...ROUTE_LINES),
  'app/Http/Controllers/AuthController.php': lines('<?php', 'class AuthController { public function login() {} public function fallback() {} }'),
  'app/Http/Controllers/OtherController.php': lines('<?php', 'class OtherController { public function one() {} public function two() {} }'),
  'app/Http/Controllers/UserController.php': lines('<?php', 'class UserController { public function show() {} }'),
  'app/Http/Controllers/StatsController.php': lines('<?php', 'class StatsController { public function show() {} }'),
  [USER_TEST]: requestTest('UserTest', 'testShow', "getJson('api/users/5')"),
  [UNRELATED_TESTS[0]!]: requestTest('Other1Test', 'testOne', "getJson('api/other1')"),
  [UNRELATED_TESTS[1]!]: requestTest('Other2Test', 'testTwo', "getJson('api/other2')"),
  [UNRELATED_TESTS[2]!]: requestTest('Other3Test', 'testThree', "getJson('api/other3')"),
};
/** Every test file of the base: the growth edit can change none of them. */
const BASE_TESTS = [AUTH_TEST, USER_TEST, ...UNRELATED_TESTS];

/** A route (`GET /api/admin/stats`) whose `admin` and `stats` no test's request spells. */
const GROWTH_EDIT: Files = { 'routes/api.php': routes(...ROUTE_LINES, "Route::get('admin/stats', [StatsController::class, 'show']);") };
/** A route (`GET /api/users/{id}`) that USER_TEST's `GET api/users/5` matches. */
const MATCHING_EDIT: Files = { 'routes/api.php': routes(...ROUTE_LINES, "Route::get('users/{id}', [UserController::class, 'show']);") };
/** `POST /api/me` removed: AUTH_TEST's request falls back to `POST /api/{action}`. */
const REMOVING_EDIT: Files = { 'routes/api.php': routes(...ROUTE_LINES.slice(0, -1)) };

const ROWS = {
  growth: `${PASS} route list: a new route that no unrelated test's request can match selects none of them, keyed, with parity`,
  parity: `${PASS} route list: a new route that an unchanged test's request matches selects that file, keyed, with parity with a fresh index`,
  control: `${PASS} route list control: with the route lookup dropped, a removed route leaves the test that matched it unselected and parity fails`,
} as const;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): every c4 pass is
// refused by name until the c4 registry entries reach the driver, and then these
// rows stay red until the route-list lookup lands.
// The reason, read at c4 `75f6bebda` (Job c4-wfb3-rows-red1): the sync falls back
// with the pass named unproved, and the fallback's overlay equals the fresh index.
const REFUSED = /^unproved-synthesis-passes: testRequestEdges; routes \[\{"route":"fallback","reason":"unproved-synthesis-passes: testRequestEdges"\}\]; parity equal$/;
const c4: ExpectedRed = { pr: 'c4', reason: REFUSED };
const EXPECTED_RED: ExpectedRedTable = { [ROWS.growth]: c4, [ROWS.parity]: c4, [ROWS.control]: c4 };
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

/** A test file's test-request edges, as `source>target` node names, in the index at `dbPath`. */
const testEdges = (file: string) => (dbPath: string): string[] => fileSynthesizedEdges(dbPath, 'test-request', file);

test.runIf(process.platform === 'linux')(ROWS.growth, async () => {
  const run = await rowScenario({ pass: PASS, name: 'test-request-route-list-growth', base: BASE, edit: GROWTH_EDIT, guard: () => null });
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  const hit = BASE_TESTS.filter(file => selected.includes(file));
  if (hit.length || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`growth: selected unrelated tests ${JSON.stringify(hit)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.parity, async () => {
  const run = await rowScenario({ pass: PASS, name: 'test-request-route-list-parity', base: BASE, edit: MATCHING_EDIT, guard: testEdges(USER_TEST) });
  requireEdgeChange(USER_TEST, run.guard);
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (!selected.includes(USER_TEST) || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`parity: ${USER_TEST} selected ${selected.includes(USER_TEST)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.control, async () => {
  const run = await rowScenario({
    pass: PASS, name: 'test-request-route-list-control', base: BASE, edit: REMOVING_EDIT,
    dropKinds: ROUTE_LIST_LOOKUP_KINDS, guard: testEdges(AUTH_TEST),
  });
  requireEdgeChange(AUTH_TEST, run.guard);
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (selected.includes(AUTH_TEST) || !run.parity.startsWith('differs')) {
    throw new Error(`control: ${AUTH_TEST} selected ${selected.includes(AUTH_TEST)}; selected ${JSON.stringify(selected)}; parity ${run.parity} ` +
      '(the control must publish the stale edge)');
  }
}, 300_000);
