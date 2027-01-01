/**
 * A workspace manifest edit reaches a keyed sync's synthesis selection
 * (INFRA-6812 R9, D6, PR c4). `getWorkspacePackages` answers from every
 * `package.json` and `oh-package.json5` of the project and the
 * `pnpm-workspace.yaml` beside each (workspace-packages.ts: `readWorkspaceGlobs`,
 * `collectPathDeps`), and a pass that calls it records `('workspace-set', '')`.
 * The selection must touch that read for an edit of any of those manifests, not
 * only of a `package.json`, or the partitions that read the set keep stale edges.
 *
 * The reader here is arkuiRoutes on a basename tie (as in
 * tail-synthesis-arkui-routes-tie.test.ts): entry's Home navigates to
 * `pages/Detail`, which entry and the module feature both have, and the tie goes
 * to entry's own page while feature is a module. Each edit below touches only a
 * manifest and makes feature no module, so Home's edge goes in a fresh index of
 * the edited tree; the keyed sync must select Home and publish the same graph.
 *
 * The manifest edit is the second sync of the checkout: an unrelated edit is
 * synced first, so the manifest edit runs on a prior overlay. As the first sync
 * from the base, a manifest edit is not keyed at all (the sync falls back with
 * `initial-exact-replay`, Job c4-wfb4-wsred1), and the selection is never asked.
 */
import { expect } from 'vitest';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import { message, routesText, UNRELATED_EDIT, UNRELATED_FILE, UNRELATED_TEXT, type Files } from './shared-synthesis-pass-harness';
import { fileSynthesizedEdges, keyedWork, requireEdgeChange, rowScenario } from './shared-synthesis-route-table-rows';

const PASS = 'arkuiRoutes';
const FIXTURE = TAIL_PASS_FIXTURES[PASS]!;
const HOME = 'entry/src/main/ets/pages/Home.ets';
const DETAIL = 'entry/src/main/ets/pages/Detail.ets';

/** The tie: a second module feature with its own pages/Detail.ets, a module by entry's `file:../feature`. */
const TIE: Files = {
  ...FIXTURE.files,
  'feature/src/main/ets/pages/Detail.ets': FIXTURE.files[DETAIL]!,
  'entry/oh-package.json5': '{ "name": "entry", "dependencies": { "feature": "file:../feature" } }\n',
  'feature/oh-package.json5': '{ "name": "feature" }\n',
  [UNRELATED_FILE]: UNRELATED_TEXT,
};

const ROWS = {
  ohpm: `${PASS} workspace set: an oh-package.json5 edit alone selects the tie file, keyed, with parity`,
  pnpm: `${PASS} workspace set: a pnpm-workspace.yaml edit alone selects the tie file, keyed, with parity`,
};

// The reason, read in Job c4-wfb4-wsred2 (on c4 2c56660ca): the first sync falls
// back with the arkui passes unproved (no registry entry drives them yet), and the manifest sync
// then takes no route at all. The selection's own part is checked by
// shared-replay-dependency-selection.test.ts ('selects the workspace-set reader ...').
const UNKEYED = /^route none; routes \[\{\}\]; parity equal; first sync routes \[\{"route":"fallback","reason":"unproved-synthesis-passes: arkuiStateEdges, arkuiEmitter, arkuiRoutes"\}\]$/;
const EXPECTED_RED: ExpectedRedTable = { [ROWS.ohpm]: { pr: 'c4', reason: UNKEYED }, [ROWS.pnpm]: { pr: 'c4', reason: UNKEYED } };
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

/** Home's arkuiRoutes edges, as `source>target` node names, in the index at `dbPath`. */
const homeEdges = (dbPath: string): string[] => fileSynthesizedEdges(dbPath, 'arkui-route', HOME);

/** Runs `edit` on `base` after UNRELATED_EDIT's sync, and requires: Home's edges change in fresh indexes, a keyed sync selects Home, and parity holds. */
async function manifestRow(name: string, base: Files, edit: Files): Promise<void> {
  expect(Object.keys(edit).every(file => /(?:^|\/)(?:oh-package\.json5|pnpm-workspace\.yaml)$/.test(file)), 'the edit touches only a manifest').toBe(true);
  const run = await rowScenario({ pass: PASS, name, base, before: UNRELATED_EDIT, edit, guard: homeEdges });
  const first = run.first!;
  if (first.refused !== undefined) throw new Error(`UNKNOWN: the first sync refused: ${first.refused}`);
  requireEdgeChange(HOME, run.guard);
  let work: ReturnType<typeof keyedWork>;
  try {
    work = keyedWork(PASS, run.sync, run.parity);
  } catch (error) {
    throw new Error(`${message(error)}; first sync routes ${routesText(first)}`);
  }
  const selected = work.partitionsSelected ?? [];
  if (!selected.includes(HOME) || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`${name}: ${HOME} selected ${selected.includes(HOME)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}; first sync routes ${routesText(first)}`);
  }
}

test.runIf(process.platform === 'linux')(ROWS.ohpm, async () => {
  // A manifest in neither module's directory that gives feature another target: the name is dropped, so feature is no module.
  await manifestRow('workspace-manifest-ohpm', TIE, {
    'samples/demo/oh-package.json5': '{ "name": "demo", "dependencies": { "feature": "file:../feature" } }\n',
  });
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.pnpm, async () => {
  // samples/feature's package.json names itself feature; once pnpm's globs list it, the workspace name feature is that
  // directory (globs win over ohpm's file: dependencies), so the directory feature is no module.
  await manifestRow('workspace-manifest-pnpm', { ...TIE, 'samples/feature/package.json': '{ "name": "feature" }\n' }, {
    'pnpm-workspace.yaml': "packages:\n  - 'samples/*'\n",
  });
}, 300_000);
