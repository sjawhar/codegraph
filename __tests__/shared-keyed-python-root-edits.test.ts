/**
 * INFRA-6812 R9 PR c2 (C2Review H1, ruling 202 item 4): the Python root set
 * reads a package's `__init__.py` and a service's `setup.py` only for whether
 * each exists (import-resolver.ts buildPythonModuleIndex: `packageDirs`, and
 * `files.has(…/setup.py)`). So an edit of either file in place cannot move a
 * root, and a keyed sync of that edit stages the roots from the row, builds no
 * whole module index, takes no whole-project root fingerprint, selects no
 * post-extract partition that read the root set, and publishes the graph and
 * stamp of a fresh index.
 *
 * Control: the same files added or removed move the root set, and the sync
 * builds the whole index, as a fresh index does, and selects the post-extract
 * partitions that read the root set. Both counters are read in the same runs,
 * so a zero means the reads were seen and not made.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { pythonRootsDigest } from '../src/resolution/import-resolver';
import { PostExtractPartitions } from '../src/resolution/frameworks/post-extract-partitions';
import type { PythonRoots } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import { expectKeyedParity, runSteps, type StepRun, type StepsCase, type StepsRun } from './shared-keyed-steps-fixture';

const STAMP = 'python_root_fingerprint';
const ROW = 'shared_python_roots';

afterEach(() => {
  vi.restoreAllMocks();
});

const rowDigest = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const { projectRoots, localRoots } = JSON.parse(value) as PythonRoots;
  return pythonRootsDigest({ projectRoots, localRoots });
};

interface RootRun extends StepsRun {
  /** The post-extract partitions the step's sync selected by ('pythonSearchRoots',''), as `pass:partition`. */
  rootReaders: string[];
}

/** Run one step, with the post-extract partitions selected by the root-set key counted. */
async function runCounted(spec: StepsCase): Promise<RootRun> {
  expect(spec.steps.length, 'one step per case').toBe(1);
  const rootReaders: string[] = [];
  const lookup = PostExtractPartitions.prototype.lookup;
  vi.spyOn(PostExtractPartitions.prototype, 'lookup').mockImplementation(function* (
    this: PostExtractPartitions, kind: string, key: string,
  ): Generator<DerivedRead> {
    for (const read of lookup.call(this, kind, key)) {
      if (kind === 'pythonSearchRoots') rootReaders.push(`${this.pass}:${read.partition}`);
      yield read;
    }
  });
  // The base build and the fresh indexes run post-extract with no scope, which looks nothing up.
  const run = await runSteps(spec, { metadataKeys: [STAMP, ROW] });
  return { ...run, rootReaders };
}

/** A keyed step whose change left the root set: staged from a row, no whole index or fingerprint, the fresh stamp. */
function expectRootsHeld(step: StepRun, label: string): void {
  expectKeyedParity(step, label);
  expect(step.rootSet, `${label}: selections that touched ('python-root-set','')`).not.toContain(true);
  expect(step.stagedRoots, `${label}: root sets staged from a row`).toBeGreaterThan(0);
  expect(step.scans['python-module-index'], `${label}: whole scans that built the Python module index`).toEqual([]);
  expect(step.pythonFingerprints, `${label}: whole-project Python root fingerprints`).toBe(0);
  expect(step.published[STAMP], `${label}: published root fingerprint`).toBe(step.fresh[STAMP]);
}

/** A keyed step whose change moved the root set: no staged set, the whole index, the stamp computed once. */
function expectRootsRebuilt(run: RootRun, label: string): void {
  const [step] = run.steps;
  expectKeyedParity(step!, label);
  expect(run.parentMetadata[STAMP], `${label}: the change moves the root set`).not.toBe(step!.fresh[STAMP]);
  expect(step!.stagedRoots, `${label}: root sets staged from a row`).toBe(0);
  expect(step!.scans['python-module-index'].length, `${label}: the whole module index is built`).toBeGreaterThan(0);
  expect(step!.pythonFingerprints, `${label}: whole-project Python root fingerprints`).toBe(1);
  expect(step!.published[STAMP], `${label}: published root fingerprint`).toBe(step!.fresh[STAMP]);
  expect(rowDigest(step!.published[ROW]), `${label}: the published row holds the published roots`).toBe(step!.fresh[STAMP]);
}

// FastAPI's post-extract pass finds each included router's module through the Python module layout,
// so its partition for app/main.py reads the root set. svc/setup.py makes svc a service root, where
// `items` is. pkg/app/__init__.py makes pkg/app a package and pkg a local root (so `import core` in
// pkg/app/main.py stops resolving); main.py imports a name of that package.
const fastapiApp = {
  'requirements.txt': 'fastapi\n',
  'app/main.py': 'from fastapi import FastAPI\nfrom items import router\n\napp = FastAPI()\napp.include_router(router, prefix="/api")\n',
  'svc/items.py': 'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.get("/items")\ndef list_items():\n    return []\n',
  'pkg/app/core.py': 'def helper():\n    return 1\n',
  'pkg/app/main.py': 'import core\n\ndef run():\n    return core.helper()\n',
  'main.py': 'from pkg.app import thing\n\ndef run():\n    return thing()\n',
};
const serviceSetup = 'from setuptools import setup\nsetup(name="svc")\n';
const emptyInit = '# package\n';
const initWithThing = '# package\n\ndef thing():\n    return 1\n';
const INIT = 'pkg/app/__init__.py';
const SETUP = 'svc/setup.py';
const app = { ...fastapiApp, [SETUP]: serviceSetup, [INIT]: emptyInit };
const without = (file: string): Record<string, string> => Object.fromEntries(Object.entries(app).filter(([name]) => name !== file));

const inPlace: Record<string, StepsCase> = {
  // The package gains the name main.py imports: main.py's call resolves to it, and the root set holds.
  'an __init__.py edited in place': { before: app, steps: [{ [INIT]: initWithThing }] },
  'a setup.py edited in place': { before: app, steps: [{ [SETUP]: `${serviceSetup}# edited\n` }] },
};
const moved: Record<string, StepsCase> = {
  'the __init__.py added': { before: without(INIT), steps: [{ [INIT]: initWithThing }] },
  'the __init__.py removed': { before: app, steps: [{ [INIT]: null }] },
  'the setup.py added': { before: without(SETUP), steps: [{ [SETUP]: serviceSetup }] },
  'the setup.py removed': { before: app, steps: [{ [SETUP]: null }] },
};
const runs = new Map<StepsCase, Promise<RootRun>>();
const runOnce = (spec: StepsCase): Promise<RootRun> => {
  let run = runs.get(spec);
  if (!run) runs.set(spec, (run = runCounted(spec)));
  return run;
};

describe.runIf(process.platform === 'linux')('a root input edited in place (C2Review H1, ruling 202 item 4)', () => {
  test.each(Object.keys(inPlace))('%s: roots staged, no whole index or fingerprint, no root-set reader selected', async name => {
    const run = await runOnce(inPlace[name]!);
    const [step] = run.steps;
    expect(step!.fresh[STAMP], `${name}: the fresh index has Python roots`).toMatch(/^[0-9a-f]{40}$/);
    expect(run.parentMetadata[STAMP], `${name}: the root set holds`).toBe(step!.fresh[STAMP]);
    expectRootsHeld(step!, name);
    expect(run.rootReaders, `${name}: post-extract partitions selected by ('pythonSearchRoots','')`).toEqual([]);
  }, 240_000);

  test('the __init__.py edit changes what its importer resolves to', async () => {
    const run = await runOnce(inPlace['an __init__.py edited in place']!);
    const [step] = run.steps;
    expect(step!.target.edges.filter(edge => edge.includes(`${INIT}:thing`)), 'a fresh index binds main.py to the added thing')
      .not.toEqual([]);
    expect(run.parent.edges, 'the parent has no such edge').not.toEqual(step!.target.edges);
  }, 240_000);
});

describe.runIf(process.platform === 'linux')('control: a root input added or removed still moves the root set', () => {
  test.each(Object.keys(moved))('%s: the whole index, the fresh stamp, the root-set readers selected', async name => {
    const run = await runOnce(moved[name]!);
    expectRootsRebuilt(run, name);
    expect(run.rootReaders.length, `${name}: post-extract partitions selected by ('pythonSearchRoots','')`).toBeGreaterThan(0);
  }, 240_000);
});
