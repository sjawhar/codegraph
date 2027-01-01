/**
 * arkuiRoutes on a basename tie (INFRA-6812 R9, D6, PR c4). A router url
 * (`pages/Detail`) can name a page in two HarmonyOS modules; the pass then keeps
 * the candidate in the navigating file's own module, and the modules are the
 * workspace set (`getWorkspacePackages`: the `file:` dependencies of every
 * oh-package.json5, the npm workspace patterns). The tie reads that set inside
 * the navigating file's partition, as `('workspace-set', '')`, a whole-set read
 * that test 1c refuses. The pass's own fixture has no tie, so the capture tests
 * run here on a fixture with one.
 *
 * No keyed read of the set exists: whether a directory is a module is decided by
 * every manifest of the project (a name two manifests give two targets is no
 * module at all), so a read keyed by the tied files' directories cannot see an
 * edit elsewhere. The last test shows one: a manifest in another directory
 * undoes the tie's edge. Until a posting kind keyed by module directory lands
 * (the architect's ruling), the tie's partition reads the set as a global input
 * and its 1c tests are expected reds.
 */
import { expect, test } from 'vitest';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import type { ExpectedRed } from './expected-red';
import { applyEdit, describeTailPassCapture, fixtureIndex, legacyRun, type Files } from './tail-synthesis-harness';

const PASS = 'arkuiRoutes';
const FIXTURE = TAIL_PASS_FIXTURES[PASS]!;
const DETAIL = 'entry/src/main/ets/pages/Detail.ets';
const FEATURE_DETAIL = 'feature/src/main/ets/pages/Detail.ets';

/**
 * The pass's fixture (entry's Home navigates to `pages/Detail`), with a second
 * module `feature` that has its own `pages/Detail.ets`: a tie, which entry's
 * manifest settles by declaring `feature` a module (`file:../feature`).
 */
const TIE: Files = {
  ...FIXTURE.files,
  [FEATURE_DETAIL]: FIXTURE.files[DETAIL]!,
  'entry/oh-package.json5': '{ "name": "entry", "dependencies": { "feature": "file:../feature" } }\n',
  'feature/oh-package.json5': '{ "name": "feature" }\n',
};

/** A manifest in neither module that gives `feature` another target: `feature` is then no module, and the tie is not settled. */
const UNRELATED_MANIFEST: Files = {
  'samples/demo/oh-package.json5': '{ "name": "demo", "dependencies": { "feature": "file:../feature" } }\n',
};

const c4 = (reason: RegExp): ExpectedRed => ({ pr: 'c4', reason });

describeTailPassCapture(PASS, {
  fixture: { label: 'basename tie', files: TIE, meetingEdit: FIXTURE.meetingEdit },
  creatingEdit: { 'entry/src/main/ets/pages/Settings.ets': FIXTURE.files[DETAIL]!.replace('struct Detail', 'struct Settings') },
  expectedRed: {
    "1c (base): no key's partition reads the whole domain": c4(/^arkuiRoutes entry\/src\/main\/ets\/pages\/Home\.ets: expected \[ \[ 'workspace-set', '' \] \] to deeply equal \[\]$/),
    "1c (meeting): no key's partition reads the whole domain": c4(/^arkuiRoutes entry\/src\/main\/ets\/pages\/Home\.ets: expected \[ \[ 'workspace-set', '' \] \] to deeply equal \[\]$/),
  },
});

test(`${PASS} basename tie: a manifest outside both modules' directories decides the tie`, async () => {
  const targets = async (files: Files): Promise<string[]> => {
    const index = await fixtureIndex(applyEdit(files, {}));
    try {
      const edges = await legacyRun(PASS, index);
      return edges.map((edge) => index.queries.getNodeById(edge.target)?.filePath ?? `missing ${edge.target}`);
    } finally {
      index.close();
    }
  };
  expect(await targets(TIE), 'the tie is settled for entry\'s own Detail').toEqual([DETAIL]);
  expect(await targets({ ...TIE, ...UNRELATED_MANIFEST }), 'with feature\'s name made ambiguous, the tie drops the edge').toEqual([]);
}, 120_000);
