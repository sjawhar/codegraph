/**
 * INFRA-6812 R9 PR c2: the path sets a keyed shared sync reads without a
 * whole scan (ruling 199 content classes), the manual-mocks posting, the
 * Python root fingerprint (M2) and the Python module index.
 *
 * - Manual mocks (`__mocks__/`) and TypeScript declaration files are content
 *   classes decided by the path alone. For each way a file enters or leaves a
 *   class (a new file, a rename into or out of it, a deleted member, a path an
 *   ignore rule stops hiding), the keyed sync stages the class's members from
 *   the base's row and the changed files, makes no whole scan for them, and
 *   publishes the graph a fresh index of the same tree has. Two boundaries:
 *   a sync from the base, and a second sync from that overlay.
 * - Controls: a base without the row answers the same through the scan, and
 *   that scan is counted; a staged list without the changed files gives a
 *   graph that differs from the fresh index, so the parity checks can fail.
 * - No production answer depends on the manual mocks' names (resolution/
 *   index.ts mocklessContextFor): a mock edit selects no production reader.
 * - M2 and the Python roots row (ruling 202): a keyed Python sync whose
 *   change leaves the root set takes the set from a row that digests to its
 *   predecessor's stamp, builds no whole module index and no whole-project
 *   fingerprint, and stamps the fresh index's value; an added or removed
 *   module re-resolves its importer through probes. Each way a change moves
 *   the root set touches ('python-root-set',''), builds the whole index and
 *   stamps the new value, or takes a full-rebuild route pinned by its reason;
 *   either way at parity with the fresh stamp. A full rebuild's overlay keeps
 *   the row its stamp digests, so the next edit is staged from it. A stale
 *   row and a base without the row build the whole index. Controls: a dropped
 *   root-set key, a blind probe and a stale row used without its check each
 *   differ from a fresh index.
 * - A keyed FastAPI sync: its post-extract pass reads the staged root set, so
 *   a change that leaves the roots builds no whole module index there either,
 *   and a root input changed in the same step still matches a fresh index.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import * as contentClassStage from '../src/shared/content-class-stage';
import { pythonRootsDigest } from '../src/resolution/import-resolver';
import type { PythonRoots } from '../src/resolution/types';
import * as selectionModule from '../src/shared/replay-dependency-selection';
import { expectKeyedParity, runSteps, type StepRun, type StepsCase, type StepsOptions, type StepsRun } from './shared-keyed-steps-fixture';

const MANUAL_MOCKS = 'manual-mocks';
const DECLARATION_FILES = 'declaration-files';
const ROW = 'shared_base_content_classes';
const PYTHON_ROOTS_KEY = 'python_root_fingerprint';
afterEach(() => {
  vi.restoreAllMocks();
});
const withoutRow = (db: SqliteDatabase) => {
  expect(db.prepare('DELETE FROM project_metadata WHERE key = ?').run(ROW).changes, `the base held ${ROW}`).toBe(1);
};

/** Each step keyed, at parity, with the class's members staged as listed and no scan of the class. */
function expectClassSteps(steps: StepRun[], id: string, members: string[][]): void {
  expect(steps.length).toBe(members.length);
  for (const [index, step] of steps.entries()) {
    const label = `step ${index + 1}`;
    expectKeyedParity(step, label);
    expect(step.classes.length, `${label}: staged member maps`).toBeGreaterThan(0);
    for (const staged of step.classes) expect(staged[id], `${label}: staged ${id}`).toEqual(members[index]);
    expect(step.scans[id as 'manual-mocks' | 'declaration-files'], `${label}: whole scans for ${id}`).toEqual([]);
  }
}

// ---- Manual mocks ----------------------------------------------------------
// Production code never means a mock (#2455): `guess()`'s `onlyMock()` stays
// unresolved while only a mock declares it; the test's call reaches the mock.
const mock = "export function fetchUser(id: string) { return 'mock-' + id; }\nexport function onlyMock() { return 2; }\n";
const app = {
  'src/api.ts': 'export function fetchUser(id: string) { return id; }\n',
  'src/page.ts': "import { fetchUser } from './api';\nexport function page() { return fetchUser('1'); }\nexport function guess() { return onlyMock(); }\n",
  'src/page.test.ts': 'export function check() { return onlyMock(); }\n',
  'src/other.ts': 'export function helperOther() { return 1; }\nexport function other() { return helperOther(); }\n',
};
const mockCases: Record<string, { spec: StepsCase; members: string[][] }> = {
  'a new mock': { spec: { before: app, steps: [{ 'src/__mocks__/api.ts': mock }] }, members: [['src/__mocks__/api.ts']] },
  'a rename into __mocks__/': {
    spec: { before: { ...app, 'src/helpers/api.ts': mock }, steps: [{ 'src/helpers/api.ts': null, 'src/__mocks__/api.ts': mock }] },
    members: [['src/__mocks__/api.ts']],
  },
  'a deleted mock': {
    spec: { before: { ...app, 'src/__mocks__/api.ts': mock }, steps: [{ 'src/__mocks__/api.ts': null }] },
    members: [[]],
  },
  'a rename out of __mocks__/': {
    spec: { before: { ...app, 'src/__mocks__/api.ts': mock }, steps: [{ 'src/__mocks__/api.ts': null, 'src/helpers/api.ts': mock }] },
    members: [[]],
  },
  'a mock an ignore rule stops hiding': {
    spec: { before: { ...app, '.gitignore': 'src/__mocks__/\n' }, untracked: { 'src/__mocks__/api.ts': mock }, steps: [{ '.gitignore': '# none\n' }] },
    members: [['src/__mocks__/api.ts']],
  },
  // The second sync starts from the first one's overlay: its mock is staged
  // from the prior overlay, and the edited page re-resolves `onlyMock()`.
  'a mock, then a second mock and an edited reader': {
    spec: {
      before: app,
      steps: [
        { 'src/__mocks__/api.ts': mock },
        { 'src/__mocks__/other.ts': 'export function helperOther() { return 0; }\n', 'src/page.ts': `${app['src/page.ts']}// edited\n` },
      ],
    },
    members: [['src/__mocks__/api.ts'], ['src/__mocks__/api.ts', 'src/__mocks__/other.ts']],
  },
};

describe.runIf(process.platform === 'linux')('manual mocks are a content class of the keyed sync', () => {
  test.each(Object.keys(mockCases))('%s: staged from the base row and the change, no scan, parity', async name => {
    const { spec, members } = mockCases[name]!;
    expectClassSteps((await runSteps(spec)).steps, MANUAL_MOCKS, members);
  }, 240_000);

  test('control: a base without the row scans for the mocks and answers the same', async () => {
    const [step] = (await runSteps(mockCases['a new mock']!.spec, { editBase: withoutRow })).steps;
    expectKeyedParity(step!, 'no row');
    expect(step!.classes, 'staged member maps without the row').toEqual([]);
    expect(step!.scans[MANUAL_MOCKS].length, 'the fallback scan is counted').toBeGreaterThan(0);
  }, 240_000);

  test('control: a staged list without the changed files differs from a fresh index', async () => {
    const stage = contentClassStage.stageReplayContentClasses;
    vi.spyOn(contentClassStage, 'stageReplayContentClasses').mockImplementation(db => stage(db, () => []));
    const [step] = (await runSteps(mockCases['a new mock']!.spec)).steps;
    expect(step!.classes.map(staged => staged[MANUAL_MOCKS]), 'the staged list misses the new mock').toEqual([[]]);
    expect(step!.synced.edges, 'production code reached the unlisted mock').not.toEqual(step!.target.edges);
  }, 240_000);
});

// No production answer depends on the mock names, so an edit of a mock that
// changes no name a production reader reads selects none of them. The test
// reader of the new name is selected, which shows the selection is seen.
describe.runIf(process.platform === 'linux')('a mock edit and the production readers', () => {
  test('a mock edit selects no production reader and matches a fresh index', async () => {
    const mocked = "export function fetchUser(id: string) { return 'mock-' + id; }\n";
    const run = await runSteps({
      before: {
        'src/api.ts': app['src/api.ts'], 'src/page.ts': "import { fetchUser } from './api';\nexport function page() { return fetchUser('1'); }\n",
        'src/other.ts': app['src/other.ts'], 'src/__mocks__/api.ts': mocked,
        'src/page.test.ts': 'export function check() { return onlyInMock(); }\n',
      },
      steps: [{ 'src/__mocks__/api.ts': `${mocked}export function onlyInMock() { return 3; }\n` }],
    });
    const [step] = run.steps;
    expectKeyedParity(step!, 'mock edit');
    expect(run.parent.edges, 'the test reader reaches the new mock function').not.toEqual(step!.target.edges);
    const fileOf = new Map(run.references.map(reference => [reference.producer, reference.file]));
    const selected = step!.producers.flat().map(producer => fileOf.get(producer) ?? `overlay producer ${producer}`);
    expect(selected, 'the test reader of the new name is selected').toContain('src/page.test.ts');
    const production = ['src/api.ts', 'src/page.ts', 'src/other.ts'];
    expect(selected.filter(file => production.includes(file)), 'production readers selected by a mock edit').toEqual([]);
  }, 240_000);
});

// ---- Declaration files -----------------------------------------------------
// A function in a `declare module` block of a declaration file is no global
// (main's `extraFn()` stays unresolved); one declared outside it is.
const declarations = "declare module 'y' {\n  export {};\n  function extraFn(): void;\n}\ndeclare function globalFn(): void;\n";
const project = { 'pkg/package.json': '{ "name": "pkg" }\n', 'main.ts': 'extraFn();\nglobalFn();\n' };
const declarationCases: Record<string, { spec: StepsCase; members: string[][] }> = {
  'a new declaration file': { spec: { before: project, steps: [{ 'pkg/extra.d.ts': declarations }] }, members: [['pkg/extra.d.ts']] },
  'a rename into .d.ts': {
    spec: { before: { ...project, 'pkg/extra.ts': declarations }, steps: [{ 'pkg/extra.ts': null, 'pkg/extra.d.ts': declarations }] },
    members: [['pkg/extra.d.ts']],
  },
  'a deleted declaration file': {
    spec: { before: { ...project, 'pkg/extra.d.ts': declarations }, steps: [{ 'pkg/extra.d.ts': null }] },
    members: [[]],
  },
  'a rename out of .d.ts': {
    spec: { before: { ...project, 'pkg/extra.d.ts': declarations }, steps: [{ 'pkg/extra.d.ts': null, 'pkg/extra.ts': declarations }] },
    members: [[]],
  },
  'a declaration file an ignore rule stops hiding': {
    spec: { before: { ...project, '.gitignore': 'pkg/extra.d.ts\n' }, untracked: { 'pkg/extra.d.ts': declarations }, steps: [{ '.gitignore': '# none\n' }] },
    members: [['pkg/extra.d.ts']],
  },
  'a declaration file, then a second one and an edited reader': {
    spec: {
      before: project,
      steps: [
        { 'pkg/extra.d.ts': declarations },
        { 'pkg/more.d.ts': "declare module 'z' {\n  export {};\n  function moreFn(): void;\n}\n", 'main.ts': `${project['main.ts']}moreFn();\n` },
      ],
    },
    members: [['pkg/extra.d.ts'], ['pkg/extra.d.ts', 'pkg/more.d.ts']],
  },
};

describe.runIf(process.platform === 'linux')('declaration files are a content class of the keyed sync', () => {
  test.each(Object.keys(declarationCases))('%s: staged from the base row and the change, no scan, parity', async name => {
    const { spec, members } = declarationCases[name]!;
    expectClassSteps((await runSteps(spec)).steps, DECLARATION_FILES, members);
  }, 240_000);

  test('control: a base without the row scans for the declaration files and answers the same', async () => {
    const [step] = (await runSteps(declarationCases['a new declaration file']!.spec, { editBase: withoutRow })).steps;
    expectKeyedParity(step!, 'no row');
    expect(step!.classes, 'staged member maps without the row').toEqual([]);
    expect(step!.scans[DECLARATION_FILES].length, 'the fallback scan is counted').toBeGreaterThan(0);
  }, 240_000);

  test('control: a staged list without the changed files differs from a fresh index', async () => {
    const stage = contentClassStage.stageReplayContentClasses;
    vi.spyOn(contentClassStage, 'stageReplayContentClasses').mockImplementation(db => stage(db, () => []));
    const [step] = (await runSteps(declarationCases['a new declaration file']!.spec)).steps;
    expect(step!.classes.map(staged => staged[DECLARATION_FILES]), 'the staged list misses the new file').toEqual([[]]);
    expect(step!.synced, 'the module member became a global').not.toEqual(step!.target);
  }, 240_000);
});

// ---- M2, the Python module index and the roots row (ruling 202) ------------
// The base keeps its Python root set in project_metadata `shared_python_roots`
// and each keyed overlay the set it published. A keyed sync whose change
// cannot move a root takes the set from a row that digests to its
// predecessor's `python_root_fingerprint`, probes the index path by path
// instead of building it from every file, and keeps the stamp. A change that
// can move a root touches ('python-root-set',''), and the sync builds the whole
// index and computes the stamp once, as a fresh index does.
const ROOTS_ROW = 'shared_python_roots';
const metadata: StepsOptions = { metadataKeys: [PYTHON_ROOTS_KEY, ROOTS_ROW] };
const rowDigest = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const { projectRoots, localRoots } = JSON.parse(value) as PythonRoots;
  return pythonRootsDigest({ projectRoots, localRoots });
};
const helper = 'def helper():\n    return 1\n';
const callsHelper = (module: string) => `import ${module}\n\ndef run():\n    return ${module}.helper()\n`;

/** A keyed step whose change left the root set: staged from a row, no whole index, the fresh stamp. */
function expectRootsHeld(step: StepRun, label: string): void {
  expectKeyedParity(step, label);
  expect(step.rootSet, `${label}: selections that touched ('python-root-set','')`).not.toContain(true);
  expect(step.stagedRoots, `${label}: root sets staged from a row`).toBeGreaterThan(0);
  expect(step.scans['python-module-index'], `${label}: whole scans that built the Python module index`).toEqual([]);
  expect(step.pythonFingerprints, `${label}: whole-project Python root fingerprints`).toBe(0);
  expect(step.published[PYTHON_ROOTS_KEY], `${label}: published root fingerprint`).toBe(step.fresh[PYTHON_ROOTS_KEY]);
}

/** A keyed step whose change moved the root set: touched, whole index, stamp computed once, as fresh. */
function expectRootsRebuilt(run: StepsRun, label: string): void {
  const [step] = run.steps;
  expectKeyedParity(step!, label);
  expect(step!.rootSet.length, `${label}: selections`).toBeGreaterThan(0);
  expect(step!.rootSet, `${label}: selections that left ('python-root-set','') untouched`).not.toContain(false);
  expect(step!.stagedRoots, `${label}: root sets staged from a row`).toBe(0);
  expect(step!.scans['python-module-index'].length, `${label}: the whole module index is built`).toBeGreaterThan(0);
  expect(step!.pythonFingerprints, `${label}: whole-project Python root fingerprints`).toBe(1);
  expect(step!.fresh[PYTHON_ROOTS_KEY], `${label}: the fresh index has Python roots`).toMatch(/^[0-9a-f]{40}$/);
  expect(run.parentMetadata[PYTHON_ROOTS_KEY], `${label}: the change moves the root set`).not.toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  expect(step!.published[PYTHON_ROOTS_KEY], `${label}: published root fingerprint`).toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  expect(rowDigest(step!.published[ROOTS_ROW]), `${label}: the published row holds the published roots`)
    .toBe(step!.fresh[PYTHON_ROOTS_KEY]);
}

/**
 * A step that took a full-rebuild route, pinned by the reason it gave. That
 * route resolves every reference again and computes the root set and the
 * stamp from every file, as a fresh index does, which meets "the full build,
 * with parity" (R9Lead-4). A later move to the keyed route fails here, and the
 * case then gets the keyed assertions.
 */
function expectFullRebuild(step: StepRun, reason: string, label: string): void {
  expect(step.routes, `${label}: routes`).toEqual([{ route: 'fallback', reason }]);
  expect(step.synced.edges, `${label}: published edges against a fresh index`).toEqual(step.target.edges);
  expect(step.synced.refs, `${label}: published references against a fresh index`).toEqual(step.target.refs);
  expect(step.published[PYTHON_ROOTS_KEY], `${label}: published root fingerprint`).toBe(step.fresh[PYTHON_ROOTS_KEY]);
  // The overlay keeps the set its stamp digests, so the next keyed sync can stage it (ruling 202).
  if (step.published[PYTHON_ROOTS_KEY]) {
    expect(rowDigest(step.published[ROOTS_ROW]), `${label}: the published row holds the published roots`)
      .toBe(step.published[PYTHON_ROOTS_KEY]);
  }
}

const provider = 'def existing_action():\n    return 1\n';
// b1's record shape: the provider gains the function the reader calls; the root set holds.
const providerEdit: StepsCase = {
  before: {
    'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
    'changing_provider.py': provider,
  },
  steps: [{ 'changing_provider.py': `${provider}\ndef new_action():\n    return 2\n` }],
};
// A module added beside its importer, outside every root input: the importer
// re-resolves to it and the root set holds. Removed, the importer loses it.
const extra = 'def helper():\n    return 2\n';
const moduleAdded: StepsCase = {
  before: { 'reader.py': callsHelper('extra'), 'other.py': helper },
  steps: [{ 'extra.py': extra }],
};
const moduleRemoved: StepsCase = {
  before: { 'reader.py': callsHelper('extra'), 'other.py': helper, 'extra.py': extra },
  steps: [{ 'extra.py': null }],
};
// `pkg/app/__init__.py` makes `pkg/app` a package: its script folder stops
// being a root and `pkg` becomes a local one, so `import core` no longer
// resolves. (Not `src/`: a service's `src` folder is a project root already.)
const appPackage = { 'pkg/app/core.py': helper, 'pkg/app/main.py': callsHelper('core') };
const newPackage: StepsCase = { before: appPackage, steps: [{ 'pkg/app/__init__.py': '# package\n' }] };
const runs = new Map<StepsCase, Promise<StepsRun>>();
const runOnce = (spec: StepsCase) => {
  let run = runs.get(spec);
  if (!run) runs.set(spec, (run = runSteps(spec, metadata)));
  return run;
};

describe.runIf(process.platform === 'linux')('a keyed Python sync and the root fingerprint (M2)', () => {
  test('an edit that leaves the root set takes no whole-project fingerprint and stamps the fresh value', async () => {
    const [step] = (await runOnce(providerEdit)).steps;
    expectKeyedParity(step!, 'provider edit');
    expect(step!.pythonFingerprints, 'whole-project Python root fingerprints').toBe(0);
    expect(step!.fresh[PYTHON_ROOTS_KEY], 'the fresh index has Python roots').toMatch(/^[0-9a-f]{40}$/);
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);

  test('a .py file added outside every root input keeps the root fingerprint a fresh index stamps', async () => {
    const run = await runOnce(moduleAdded);
    const [step] = run.steps;
    expectKeyedParity(step!, 'module added');
    expect(run.parentMetadata[PYTHON_ROOTS_KEY], 'the root set holds').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
    expect(step!.pythonFingerprints, 'whole-project Python root fingerprints').toBe(0);
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);

  test('an edit that changes the root set computes the fingerprint once and stamps the new value', async () => {
    const run = await runOnce(newPackage);
    const [step] = run.steps;
    expectKeyedParity(step!, 'new package');
    expect(run.parentMetadata[PYTHON_ROOTS_KEY], 'the root fingerprint moves, so a reused stamp would differ')
      .not.toBe(step!.fresh[PYTHON_ROOTS_KEY]);
    expect(step!.pythonFingerprints, 'whole-project Python root fingerprints for a root-set change').toBe(1);
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);

  // From no Python file to one, and back: the stamp is '' without a Python
  // file, and the key does not cover a top-level file. A language entering or
  // leaving the tree takes the initial exact replay (c2-scans-roots-red1).
  test('the first Python file stamps the fresh fingerprint', async () => {
    const run = await runSteps({ before: { 'main.ts': 'export const a = 1;\n' }, steps: [{ 'tool.py': helper }] }, metadata);
    const [step] = run.steps;
    expectFullRebuild(step!, 'initial-exact-replay', 'first Python file');
    expect(run.parentMetadata[PYTHON_ROOTS_KEY], 'the parent has no Python file').toBe('');
    expect(step!.fresh[PYTHON_ROOTS_KEY], 'the fresh index has Python roots').toMatch(/^[0-9a-f]{40}$/);
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);

  test('deleting the last Python file stamps the empty fingerprint', async () => {
    const run = await runSteps({ before: { 'main.ts': 'export const a = 1;\n', 'tool.py': helper }, steps: [{ 'tool.py': null }] }, metadata);
    const [step] = run.steps;
    expectFullRebuild(step!, 'initial-exact-replay', 'last Python file');
    expect(run.parentMetadata[PYTHON_ROOTS_KEY], 'the parent has Python roots').toMatch(/^[0-9a-f]{40}$/);
    expect(step!.fresh[PYTHON_ROOTS_KEY], 'the fresh index has no Python file').toBe('');
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe('');
  }, 240_000);
});

// Each way a change can move a root. `src/` beside a service's config, a
// package's parent, a declared root and an import path are roots only while
// they hold a `.py` file.
const declaredLib = { 'lib/mod.py': helper, 'other/mod.py': extra, 'main.py': callsHelper('mod') };
const where = (dir: string) => `[tool.setuptools.packages.find]\nwhere = ["${dir}"]\n`;
const rootChanges: Record<string, StepsCase> = {
  'a new package top': {
    before: { 'main.py': callsHelper('core'), 'libs/run.py': 'from shapes import circle\n\ndef run():\n    return circle.helper()\n' },
    steps: [{ 'libs/shapes/__init__.py': '# package\n', 'libs/shapes/circle.py': helper }],
  },
  'an __init__.py added at a top': newPackage,
  'an __init__.py removed at a top': { before: { ...appPackage, 'pkg/app/__init__.py': '# package\n' }, steps: [{ 'pkg/app/__init__.py': null }] },
  'a Python config edited': { before: { ...declaredLib, 'pyproject.toml': where('lib') }, steps: [{ 'pyproject.toml': where('other') }] },
  'a rename that moves a root': {
    before: {
      'svc/pkg/__init__.py': '# package\n', 'svc/pkg/mod.py': helper,
      'svc/run.py': 'from pkg import mod\n\ndef run():\n    return mod.helper()\n',
      'tools/run.py': 'from pkg import mod\n\ndef run():\n    return mod.helper()\n',
    },
    steps: [{ 'svc/pkg/__init__.py': null, 'svc/pkg/mod.py': null, 'tools/pkg/__init__.py': '# package\n', 'tools/pkg/mod.py': helper }],
  },
  'a folder that gains its first Python file': { before: { 'main.py': callsHelper('util'), 'lib/x.py': helper }, steps: [{ 'src/util.py': helper }] },
  'a path an ignore rule stops hiding': {
    before: { '.gitignore': 'src/\n', 'main.py': callsHelper('util'), 'lib/x.py': helper },
    untracked: { 'src/util.py': helper },
    steps: [{ '.gitignore': '# none\n' }],
  },
};
// Root changes that take a full-rebuild route, by the reason each gave in
// c2-scans-roots-red1: a config file added to or deleted from the tree, and
// a path an ignore rule starts hiding.
const fallbackRootChanges: Record<string, { spec: StepsCase; reason: string }> = {
  'a Python config added': { spec: { before: declaredLib, steps: [{ 'pyproject.toml': where('lib') }] }, reason: 'initial-exact-replay' },
  'a Python config deleted': {
    spec: { before: { ...declaredLib, 'pyproject.toml': where('lib') }, steps: [{ 'pyproject.toml': null }] },
    reason: 'initial-exact-replay',
  },
  'a tool config added below the top': {
    spec: {
      before: { 'svc/app/main.py': callsHelper('helpers'), 'svc/app/lib/util.py': helper, 'svc/shared/helpers.py': helper },
      steps: [{ 'svc/app/pytest.ini': '[pytest]\npythonpath = ../shared\n' }],
    },
    reason: 'initial-exact-replay',
  },
  'a path an ignore rule starts hiding': {
    spec: {
      before: { '.gitignore': '# none\n', 'main.py': callsHelper('util'), 'lib/x.py': helper },
      untracked: { 'src/util.py': helper },
      steps: [{ '.gitignore': 'src/\n' }],
    },
    reason: 'unproved-dependency-inputs',
  },
};

describe.runIf(process.platform === 'linux')('a change that moves the Python root set', () => {
  test.each(Object.keys(rootChanges))('%s: touches the root set, builds the whole index, matches a fresh index', async name => {
    expectRootsRebuilt(await runOnce(rootChanges[name]!), name);
  }, 240_000);

  test.each(Object.keys(fallbackRootChanges))('%s: a full rebuild, at parity, with the fresh stamp', async name => {
    const { spec, reason } = fallbackRootChanges[name]!;
    const run = await runOnce(spec);
    expect(run.parentMetadata[PYTHON_ROOTS_KEY], `${name}: the change moves the root set`).not.toBe(run.steps[0]!.fresh[PYTHON_ROOTS_KEY]);
    expectFullRebuild(run.steps[0]!, reason, name);
  }, 240_000);

  // M2's reuse rests on the selection's key; without it the stamp is stale.
  test('control: a selection that drops the root-set key keeps a stamp a fresh index does not have', async () => {
    const seek = selectionModule.seekChangedReferenceDependencies;
    vi.spyOn(selectionModule, 'seekChangedReferenceDependencies').mockImplementation((...args) => {
      const selection = seek(...args);
      return selection && { ...selection, changedLookups: selection.changedLookups.filter(([kind]) => kind !== 'python-root-set') };
    });
    const run = await runSteps(rootChanges['a folder that gains its first Python file']!, metadata);
    const [step] = run.steps;
    expect(step!.stagedRoots, 'root sets staged from a row').toBeGreaterThan(0);
    expect(step!.published[PYTHON_ROOTS_KEY], 'the stale stamp is caught').not.toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);
});

describe.runIf(process.platform === 'linux')('a keyed Python sync and the module index', () => {
  test('an edit that leaves the root set builds no whole Python module index', async () => {
    expectRootsHeld((await runOnce(providerEdit)).steps[0]!, 'provider edit');
  }, 240_000);

  test('an added module re-resolves its importer from probes, with no whole index', async () => {
    const run = await runOnce(moduleAdded);
    expect(run.parent.edges, 'the importer reaches the added module').not.toEqual(run.steps[0]!.target.edges);
    expectRootsHeld(run.steps[0]!, 'module added');
  }, 240_000);

  test('a removed module re-resolves its importer from probes, with no whole index', async () => {
    const run = await runOnce(moduleRemoved);
    expect(run.parent.edges, 'the importer loses the removed module').not.toEqual(run.steps[0]!.target.edges);
    expectRootsHeld(run.steps[0]!, 'module removed');
  }, 240_000);

  test('control: a probe that misses the added module differs from a fresh index', async () => {
    const run = await runSteps(moduleAdded, {
      ...metadata,
      editStagedRoots: staged => {
        const hasFile = staged.hasFile;
        staged.hasFile = file => file !== 'extra.py' && hasFile(file);
      },
    });
    const [step] = run.steps;
    expect(step!.stagedRoots, 'root sets staged from a row').toBeGreaterThan(0);
    expect(step!.synced.edges, 'the importer resolved without the added module').not.toEqual(step!.target.edges);
  }, 240_000);

  // Two configs name one root, each for its own folder: svc/ reaches
  // svc/tests, svc/app/ itself. Disjoint claims keep the first, and svc/a.py,
  // which sorts before svc/app/, must not reorder them: no input of the roots
  // changed, so the selection does not touch them.
  test('a file that sorts before a folder keeps the reach of disjoint claims on one root', async () => {
    const run = await runSteps({
      before: {
        'svc/pytest.ini': '[pytest]\npythonpath = tests/support\n',
        'svc/app/pytest.ini': '[pytest]\npythonpath = ../tests/support\n',
        'svc/tests/support/helpers.py': helper,
        'svc/app/lib/util.py': helper,
        'svc/app/main.py': callsHelper('helpers'),
      },
      steps: [{ 'svc/a.py': helper }],
    }, metadata);
    const [step] = run.steps;
    expectKeyedParity(step!, 'file before a folder');
    expect(run.parentMetadata[PYTHON_ROOTS_KEY], 'the root set holds').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
    expectRootsHeld(step!, 'file before a folder');
  }, 240_000);
});

// A stale row: its roots ('lib' a project root) would resolve `import mod`
// to lib/mod.py, which no root holds.
const moduleUnderLib: StepsCase = {
  before: { 'lib/mod.py': helper, 'main.py': callsHelper('mod') },
  steps: [{ 'main.py': `${callsHelper('mod')}\n# edited\n` }],
};
const staleRow = JSON.stringify({ version: 1, projectRoots: ['', 'lib'], localRoots: [] });

describe.runIf(process.platform === 'linux')('the Python roots row of a base', () => {
  test('the base row holds the roots its stamp digests, and an edit that leaves them is staged from it', async () => {
    const run = await runSteps(moduleUnderLib, metadata);
    const [step] = run.steps;
    expectRootsHeld(step!, 'edit under the row');
    expect(rowDigest(step!.published[ROOTS_ROW]), 'the published row holds the published roots').toBe(step!.published[PYTHON_ROOTS_KEY]);
  }, 240_000);

  test('a row whose roots do not digest to the stamp is not used: the whole index is built and matches a fresh index', async () => {
    const [step] = (await runSteps(moduleUnderLib, {
      ...metadata,
      editBase: db => {
        expect(db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(staleRow, ROOTS_ROW).changes, `the base held ${ROOTS_ROW}`).toBe(1);
      },
    })).steps;
    expectKeyedParity(step!, 'stale row');
    expect(step!.stagedRoots, 'root sets staged from the stale row').toBe(0);
    expect(step!.scans['python-module-index'].length, 'the whole module index is built').toBeGreaterThan(0);
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);

  test('control: the stale row, used without its digest check, differs from a fresh index', async () => {
    const rows = await import('../src/shared/python-roots-stage');
    vi.spyOn(rows, 'stageReplayPythonRoots').mockImplementation(() => JSON.parse(staleRow) as PythonRoots);
    const [step] = (await runSteps(moduleUnderLib, metadata)).steps;
    expect(step!.stagedRoots, 'root sets staged from the stale row').toBeGreaterThan(0);
    expect(step!.synced.edges, 'main.py resolved through the stale roots').not.toEqual(step!.target.edges);
  }, 240_000);

  test('a base without the roots row builds the whole module index and matches a fresh index', async () => {
    const [step] = (await runSteps(moduleUnderLib, {
      ...metadata,
      editBase: db => {
        expect(db.prepare('DELETE FROM project_metadata WHERE key = ?').run(ROOTS_ROW).changes, `the base held ${ROOTS_ROW}`).toBe(1);
      },
    })).steps;
    expectKeyedParity(step!, 'no row');
    expect(step!.stagedRoots, 'root sets staged without a row').toBe(0);
    expect(step!.scans['python-module-index'].length, 'the whole module index is built').toBeGreaterThan(0);
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);

  // The second sync starts from the first one's overlay, which keeps the row.
  test('a second sync stages the roots from the overlay the first one published', async () => {
    const run = await runSteps({ ...moduleUnderLib, steps: [moduleUnderLib.steps[0]!, { 'lib/mod.py': `${helper}\n# edited\n` }] }, metadata);
    for (const [index, step] of run.steps.entries()) expectRootsHeld(step, `step ${index + 1}`);
  }, 240_000);
});

// shared-dependency-execution.test.ts 'stamps competing Python import roots
// in SQLite path order': a tracked service and an untracked one each claim
// common/ through a pyproject.toml. The checkout's first overlay indexes the
// untracked service in a full rebuild (a config is not a source file), and
// its stamp, which counts the second claim, is not the base's, so no base
// row digests to it. That overlay keeps its own row, and an edit that leaves
// the roots is staged from it. (With only an untracked pytest.ini and no
// tracked config, c2-scans-oroot-red1 recorded no keyed route for the edit.)
const claimsCommon = '[tool.pytest.ini_options]\npythonpath = ["../../common"]\n';
const untrackedService: StepsCase = {
  before: {
    'common/shared.py': helper,
    'services/tracked/module.py': callsHelper('shared'),
    'services/tracked/pyproject.toml': claimsCommon,
  },
  untracked: { 'services/untracked/module.py': callsHelper('shared'), 'services/untracked/pyproject.toml': claimsCommon },
  steps: [{ 'services/tracked/module.py': `${callsHelper('shared')}\n# edited\n` }],
};

describe.runIf(process.platform === 'linux')("the Python roots row of a full rebuild's overlay", () => {
  test('an edit after an untracked service is staged from the first overlay, with no whole index', async () => {
    let baseStamp: unknown;
    const run = await runSteps(untrackedService, {
      ...metadata,
      editBase: db => {
        baseStamp = (db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(PYTHON_ROOTS_KEY) as { value: string } | undefined)?.value;
      },
    });
    const [step] = run.steps;
    expect(baseStamp, 'the base has Python roots').toMatch(/^[0-9a-f]{40}$/);
    expect(baseStamp, 'the untracked service moves the root set from the base').not.toBe(step!.fresh[PYTHON_ROOTS_KEY]);
    expectRootsHeld(step!, 'edit after an untracked service');
  }, 240_000);
});

// ---- A keyed FastAPI sync and the staged root set (C2IntegPE, c2 integration) ----
// The FastAPI post-extract pass mounts each included router under its prefix, and finds the router's
// module through the Python module layout. In the keyed patch's bundle path, scoped post-extract runs
// before the selection arrives (resolution/index.ts resolveScopedExtraction), so a root set staged
// only from the selection came too late: the pass built the whole module index through its view in
// every keyed sync of a FastAPI project. svc/setup.py makes svc a service root, where `items` is.
const fastapiApp = {
  'requirements.txt': 'fastapi\n',
  'app/main.py': 'from fastapi import FastAPI\nfrom items import router\n\napp = FastAPI()\napp.include_router(router, prefix="/api")\n',
  'svc/items.py': 'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.get("/items")\ndef list_items():\n    return []\n',
};
const serviceSetup = 'from setuptools import setup\nsetup(name="svc")\n';
const itemRoute = `${fastapiApp['svc/items.py']}\n@router.get("/items/{item_id}")\ndef get_item(item_id: int):\n    return item_id\n`;
const fastapiRouteAdded: StepsCase = {
  before: { ...fastapiApp, 'svc/setup.py': serviceSetup },
  steps: [{ 'svc/items.py': itemRoute }],
};
const fastapiRouteAndRoot: StepsCase = {
  before: fastapiApp,
  steps: [{ 'svc/items.py': itemRoute, 'svc/setup.py': serviceSetup }],
};
const mounted = (step: StepRun) => step.target.edges.filter(edge => edge.includes('/api/items/'));

describe.runIf(process.platform === 'linux')('a keyed FastAPI sync and the staged root set', () => {
  test('a route added under a held root set builds no whole module index, post-extract included', async () => {
    const [step] = (await runSteps(fastapiRouteAdded, metadata)).steps;
    expect(mounted(step!), 'a fresh index mounts the new route').not.toEqual([]);
    expectRootsHeld(step!, 'FastAPI route added');
  }, 240_000);

  // Parity: the step that adds the route also makes svc a service root, so nothing may be staged
  // before the selection; the whole index is built, and the route is mounted as a fresh index has it.
  test('a root input changed in the same step builds the whole index and matches a fresh index', async () => {
    const run = await runSteps(fastapiRouteAndRoot, metadata);
    expect(mounted(run.steps[0]!), 'a fresh index mounts the new route').not.toEqual([]);
    expectRootsRebuilt(run, 'FastAPI route and a new service root');
  }, 240_000);
});
