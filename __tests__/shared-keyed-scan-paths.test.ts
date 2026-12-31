/**
 * INFRA-6812 R9 PR c2: the path sets a keyed shared sync reads without a
 * whole scan (ruling 199 content classes), the manual-mocks posting, and the
 * Python root fingerprint (M2).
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
 * - M2: a keyed Python sync that leaves the root set alone takes no
 *   whole-project root fingerprint and stamps the fresh index's value; one
 *   that changes the root set computes it once and stamps the new value.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import * as contentClassStage from '../src/shared/content-class-stage';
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

// ---- M2 and the Python module index ------------------------------------------
const metadata: StepsOptions = { metadataKeys: [PYTHON_ROOTS_KEY] };
const provider = 'def existing_action():\n    return 1\n';
// b1's record shape: the provider gains the function the reader calls; the root set holds.
const providerEdit: StepsCase = {
  before: {
    'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
    'changing_provider.py': provider,
  },
  steps: [{ 'changing_provider.py': `${provider}\ndef new_action():\n    return 2\n` }],
};
// `pkg/app/__init__.py` makes `pkg/app` a package: its script folder stops
// being a root and `pkg` becomes a local one, so `import core` no longer
// resolves. (Not `src/`: a service's `src` folder is a project root already.)
const newPackage: StepsCase = {
  before: {
    'pkg/app/core.py': 'def helper():\n    return 1\n',
    'pkg/app/main.py': 'import core\n\ndef run():\n    return core.helper()\n',
  },
  steps: [{ 'pkg/app/__init__.py': '# package\n' }],
};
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

  test('an edit that changes the root set computes the fingerprint once and stamps the new value', async () => {
    const run = await runOnce(newPackage);
    const [step] = run.steps;
    expectKeyedParity(step!, 'new package');
    expect(run.parentMetadata[PYTHON_ROOTS_KEY], 'the root fingerprint moves, so a reused stamp would differ')
      .not.toBe(step!.fresh[PYTHON_ROOTS_KEY]);
    expect(step!.pythonFingerprints, 'whole-project Python root fingerprints for a root-set change').toBe(1);
    expect(step!.published[PYTHON_ROOTS_KEY], 'published root fingerprint').toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  }, 240_000);
});

describe.runIf(process.platform === 'linux')('a keyed Python sync and the module index', () => {
  test('an edit that leaves the root set builds no whole Python module index', async () => {
    const [step] = (await runOnce(providerEdit)).steps;
    expectKeyedParity(step!, 'provider edit');
    expect(step!.scans['python-module-index'], 'whole scans that built the Python module index').toEqual([]);
  }, 240_000);

  test('an edit that changes the root set rebuilds the module index and matches a fresh index', async () => {
    const [step] = (await runOnce(newPackage)).steps;
    expectKeyedParity(step!, 'new package');
    expect(step!.scans['python-module-index'].length, 'the rebuild is counted').toBeGreaterThan(0);
  }, 240_000);
});

// The roots row (S-g, pending the architect's answer): a base keeps its
// Python roots so a keyed sync need not rebuild them. Red until the row
// exists. A row whose roots do not hash to the predecessor's stamp is never
// used, and a base without the row builds the full index; both answer as a
// fresh index does. The stale row's roots would resolve `import mod` to
// lib/mod.py, which no root holds.
const ROOTS_ROW = 'shared_python_roots';
const moduleUnderLib: StepsCase = {
  before: { 'lib/mod.py': 'def helper():\n    return 1\n', 'main.py': 'import mod\n\ndef run():\n    return mod.helper()\n' },
  steps: [{ 'main.py': 'import mod\n\ndef run():\n    return mod.helper()\n\n# edited\n' }],
};

describe.runIf(process.platform === 'linux')('the Python roots row of a base', () => {
  test('a stale roots row is not used: the module index is rebuilt and matches a fresh index', async () => {
    const [step] = (await runSteps(moduleUnderLib, {
      editBase: db => {
        const stale = JSON.stringify({ version: 1, projectRoots: ['', 'lib'], localRoots: [] });
        expect(db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(stale, ROOTS_ROW).changes, `the base held ${ROOTS_ROW}`).toBe(1);
      },
    })).steps;
    expectKeyedParity(step!, 'stale row');
    expect(step!.scans['python-module-index'].length, 'the rebuild is counted').toBeGreaterThan(0);
  }, 240_000);

  test('a base without the roots row builds the full module index and matches a fresh index', async () => {
    const [step] = (await runSteps(moduleUnderLib, {
      editBase: db => {
        expect(db.prepare('DELETE FROM project_metadata WHERE key = ?').run(ROOTS_ROW).changes, `the base held ${ROOTS_ROW}`).toBe(1);
      },
    })).steps;
    expectKeyedParity(step!, 'no row');
    expect(step!.scans['python-module-index'].length, 'the full build is counted').toBeGreaterThan(0);
  }, 240_000);
});
