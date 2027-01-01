/**
 * INFRA-6812 R9 PR c2, after ruling 206 item 3: a tracked source deleted from the working tree
 * but not staged. Git's index keeps the path, so the source scan (snapshot.ts readSnapshot ->
 * scanDirectory over `git ls-files --stage`) still names it: the keyed patch's `scan.paths`,
 * its offsets, the source list it publishes and its Python candidates all hold it. Each case
 * syncs a shared checkout and compares it with a fresh standalone index of the same tree.
 *
 * - The only `.py` file of a folder that is a Python root is deleted (`src/` beside the top
 *   service is a project root while it holds a `.py` file): the published
 *   `python_root_fingerprint` and `shared_python_roots` row are a fresh index's, the module
 *   answers (edges, references) match, and the next edit stages the roots from that row.
 *   The last Python files of a tree that keeps TypeScript, deleted from the base or after a
 *   keyed edit, stamp the empty fingerprint a fresh index stamps.
 * - The published source list is the scan's discovery order, not the indexed set: it keeps the
 *   deleted path, as a fresh scan of the tree and the exact route do (init.ts
 *   verifyPublicationInputs refuses a replay whose list differs from a fresh scan); the indexed
 *   files and the discovered-file count are a fresh index's.
 * - Controls: the same deletes staged with `git rm`, where the scan drops the path.
 * - A codegraph.json change that moves a path into or out of the indexed set does not take the
 *   keyed patch: it takes the initial exact replay, at parity with a fresh index. A keyed route
 *   for such a change must first add its entered-or-left lookups; these cases fail when one appears.
 */
// The fixture first: it loads `../src` before any single module (the BY_ID import cycle).
import { expectKeyedParity, runSteps, type StepRun, type StepsCase, type StepsOptions, type StepsRun } from './shared-keyed-steps-fixture';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { pythonRootsDigest } from '../src/resolution/import-resolver';
import type { PythonRoots } from '../src/resolution/types';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-base-schedule';
import * as dependencyPatch from '../src/shared/replay-dependency-patch';
import { snapshot } from '../src/shared/snapshot';

afterEach(() => {
  vi.restoreAllMocks();
});

const PYTHON_ROOTS_KEY = 'python_root_fingerprint';
const ROOTS_ROW = 'shared_python_roots';
const DISCOVERED = 'index_files_discovered';
const INITIAL_EXACT = [{ route: 'fallback', reason: 'initial-exact-replay' }];

interface SourceFacts {
  /** The paths the index holds. */
  files: string[];
  /** The source list a shared overlay publishes (its dependency coverage row); null for a standalone index. */
  sourcePaths: string[] | null;
  sourceOrder: string | null;
  /** A fresh scan of the tree the index was built from: the discovery order. */
  scan: string[];
}

function sourceFacts(db: SqliteDatabase, root: string): SourceFacts {
  const hasCoverage = db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(DEPENDENCY_COVERAGE);
  const coverage: { source_order: string; source_paths: string } | undefined = hasCoverage
    ? db.prepare(`SELECT source_order, source_paths FROM main.${DEPENDENCY_COVERAGE} WHERE version = 1`).get() : undefined;
  const sourcePaths: string[] | null = coverage ? JSON.parse(coverage.source_paths) : null;
  return {
    files: db.prepare('SELECT path FROM files ORDER BY path').all().map((row: { path: string }) => row.path),
    sourcePaths,
    sourceOrder: coverage?.source_order ?? null,
    scan: [...snapshot(root).sourcePaths],
  };
}

const options: StepsOptions = { metadataKeys: [PYTHON_ROOTS_KEY, ROOTS_ROW, DISCOVERED], inspect: sourceFacts };
/** What sourceFacts read for a step. The fixture types `inspected` as unknown; `options` gives it only sourceFacts. */
function facts(step: StepRun): { published: SourceFacts; fresh: SourceFacts } {
  const inspected = step.inspected as { published: SourceFacts; fresh: SourceFacts } | undefined;
  if (!inspected) throw new Error('The step read no source facts');
  return inspected;
}
const rowDigest = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const { projectRoots, localRoots }: PythonRoots = JSON.parse(value);
  return pythonRootsDigest({ projectRoots, localRoots });
};

const helper = 'def helper():\n    return 1\n';
const callsHelper = (module: string) => `import ${module}\n\ndef run():\n    return ${module}.helper()\n`;
// `src/` beside the top service is a project root while it holds a `.py` file
// (import-resolver.ts buildPythonModuleIndex); `main.py` imports `util` from it.
const rootFolder = { 'main.py': callsHelper('util'), 'lib/x.py': helper, 'src/util.py': helper };
const DELETED = 'src/util.py';
const rootModuleDeleted = (stageDeletes: boolean): StepsCase => ({
  before: rootFolder,
  stageDeletes,
  steps: [{ [DELETED]: null }, { 'main.py': `${callsHelper('util')}# edited\n` }],
});

/** The keyed delete moved the root set: touched, rebuilt, published as a fresh index stamps it. */
function expectRootsMoved(run: StepsRun, label: string): void {
  const [step] = run.steps;
  expectKeyedParity(step!, label);
  expect(run.parent.edges, `${label}: the delete moves a module answer`).not.toEqual(step!.target.edges);
  expect(step!.rootSet, `${label}: selections that left ('python-root-set','') untouched`).not.toContain(false);
  expect(step!.stagedRoots, `${label}: root sets staged from a row`).toBe(0);
  expect(step!.fresh[PYTHON_ROOTS_KEY], `${label}: the fresh index has Python roots`).toMatch(/^[0-9a-f]{40}$/);
  expect(run.parentMetadata[PYTHON_ROOTS_KEY], `${label}: the delete moves the root set`).not.toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  expect(step!.published[PYTHON_ROOTS_KEY], `${label}: published root fingerprint`).toBe(step!.fresh[PYTHON_ROOTS_KEY]);
  expect(rowDigest(step!.published[ROOTS_ROW]), `${label}: the published row holds the fresh index's roots`)
    .toBe(step!.fresh[PYTHON_ROOTS_KEY]);
}

/** The next edit leaves the root set: staged from the row the delete published, the fresh stamp. */
function expectRootsStagedFromRow(step: StepRun, label: string): void {
  expectKeyedParity(step, label);
  expect(step.rootSet, `${label}: selections that touched ('python-root-set','')`).not.toContain(true);
  expect(step.stagedRoots, `${label}: root sets staged from the published row`).toBeGreaterThan(0);
  expect(step.published[PYTHON_ROOTS_KEY], `${label}: published root fingerprint`).toBe(step.fresh[PYTHON_ROOTS_KEY]);
}

/** The indexed files and the discovered count are a fresh index's; the published list is the scan's order. */
function expectSourceFacts(step: StepRun, label: string, deletedListed: boolean): void {
  const { published, fresh } = facts(step);
  expect(published.files, `${label}: indexed files against a fresh index`).toEqual(fresh.files);
  expect(published.files, `${label}: the deleted source is not indexed`).not.toContain(DELETED);
  expect(step.published[DISCOVERED], `${label}: discovered files against a fresh index`).toBe(step.fresh[DISCOVERED]);
  expect(published.scan, `${label}: a fresh scan of the same tree`).toEqual(fresh.scan);
  expect(published.scan.includes(DELETED), `${label}: the scan lists the deleted source`).toBe(deletedListed);
  expect(published.sourcePaths, `${label}: the published source list is the scan's discovery order`).toEqual(published.scan);
  expect(fresh.sourcePaths, `${label}: a standalone index publishes no source list`).toBeNull();
}

// The last Python files of a tree that keeps TypeScript: top level, so no folder's Python presence
// moves and the selection leaves the root set untouched; TypeScript with references gives the base
// a schedule, so the keyed route is open. With the roots staged, a fresh index's stamp is '' when
// the index holds no `.py` file.
const lastPythonTree = {
  'main.ts': "import { b } from './b';\nexport function a() { return b(); }\n",
  'b.ts': 'export function b() { return 1; }\n',
  'tool.py': helper,
  'run.py': callsHelper('tool'),
};
const LAST_PYTHON_BOUNDARIES: Array<[string, boolean]> = [['from the base', false], ['after a keyed edit', true]];

async function expectLastPythonGone(stageDeletes: boolean, afterEdit: boolean): Promise<void> {
  const run = await runSteps({
    before: lastPythonTree,
    stageDeletes,
    steps: [...(afterEdit ? [{ 'run.py': `${callsHelper('tool')}# edited\n` }] : []), { 'tool.py': null, 'run.py': null }],
  }, options);
  const step = run.steps.at(-1)!;
  const routes = JSON.stringify(step.routes);
  if (afterEdit) expectKeyedParity(run.steps[0]!, 'the edit before the delete');
  // The keyed route, where the unstaged delete from the base was seen to stamp a stale digest (c2l2-delpaths-t2).
  if (!stageDeletes && !afterEdit) expectKeyedParity(step, 'the delete from the base');
  expect(step.synced.edges, `published edges against a fresh index ${routes}`).toEqual(step.target.edges);
  expect(step.synced.refs, `published references against a fresh index ${routes}`).toEqual(step.target.refs);
  expect(run.parentMetadata[PYTHON_ROOTS_KEY], 'the parent has Python roots').toMatch(/^[0-9a-f]{40}$/);
  expect(step.fresh[PYTHON_ROOTS_KEY], 'the fresh index has no Python file').toBe('');
  expect(step.published[PYTHON_ROOTS_KEY], `published root fingerprint ${routes}`).toBe('');
}

const runs = new Map<StepsCase, Promise<StepsRun>>();
const runOnce = (spec: StepsCase) => {
  let run = runs.get(spec);
  if (!run) runs.set(spec, (run = runSteps(spec, options)));
  return run;
};
const unstaged = rootModuleDeleted(false);
const staged = rootModuleDeleted(true);

describe.runIf(process.platform === 'linux')('a tracked source deleted from the working tree, not staged', () => {
  test('the only .py of a root folder: the root fingerprint and row are a fresh index\'s', async () => {
    expectRootsMoved(await runOnce(unstaged), 'unstaged delete');
  }, 240_000);

  test('the next edit stages the roots from the row the delete published', async () => {
    expectRootsStagedFromRow((await runOnce(unstaged)).steps[1]!, 'edit after the unstaged delete');
  }, 240_000);

  test.each(LAST_PYTHON_BOUNDARIES)('the last Python files, deleted %s: the empty fingerprint', async (_name, afterEdit) => {
    await expectLastPythonGone(false, afterEdit);
  }, 240_000);

  test('the published source list keeps the deleted path, as the exact route publishes it', async () => {
    const keyed = (await runOnce(unstaged)).steps[0]!;
    expectKeyedParity(keyed, 'keyed');
    expectSourceFacts(keyed, 'keyed', true);
    // The same tree through the exact route: the keyed patch declines, the initial exact replay publishes.
    vi.spyOn(dependencyPatch, 'tryDependencyPatch').mockResolvedValue(undefined);
    const exact = (await runSteps(unstaged, options)).steps[0]!;
    expect(exact.routes, 'exact route').toEqual(INITIAL_EXACT);
    expect(exact.synced.edges, 'exact route: published edges against a fresh index').toEqual(exact.target.edges);
    expectSourceFacts(exact, 'exact', true);
    expect(facts(exact).published.sourcePaths, 'the two routes publish one source list').toEqual(facts(keyed).published.sourcePaths);
    expect(facts(exact).published.sourceOrder, 'the two routes publish one source order').toBe(facts(keyed).published.sourceOrder);
  }, 480_000);
});

describe.runIf(process.platform === 'linux')('control: the same delete staged with git rm', () => {
  test('the only .py of a root folder: the root fingerprint and row are a fresh index\'s', async () => {
    expectRootsMoved(await runOnce(staged), 'staged delete');
  }, 240_000);

  test('the next edit stages the roots from the row the delete published', async () => {
    expectRootsStagedFromRow((await runOnce(staged)).steps[1]!, 'edit after the staged delete');
  }, 240_000);

  test('the published source list drops the deleted path with the scan', async () => {
    expectSourceFacts((await runOnce(staged)).steps[0]!, 'staged', false);
  }, 240_000);

  test.each(LAST_PYTHON_BOUNDARIES)('the last Python files, deleted %s: the empty fingerprint', async (_name, afterEdit) => {
    await expectLastPythonGone(true, afterEdit);
  }, 240_000);
});

// A codegraph.json change reaches no keyed lookup for the paths it moves. The
// base read the file as a resolver input, so its witness no longer replays:
// init.ts forces the exact replay ('changed-inherited-resolver-input'), the
// keyed patch declines, and from the base the initial exact replay runs
// (C2DirFiles cfgred 0cb584f9). A keyed route for such a change must first add
// its entered-or-left lookups; these cases fail when one appears.
const CONFIG_FALLBACK = 'changed-inherited-resolver-input';
const configured = {
  'src/a.ts': "import { x } from '../lib/x';\nexport function a() { return x(); }\n",
  'lib/x.ts': 'export function x() { return 1; }\n',
};
const excludeX = '{"exclude":["lib/x.ts"]}\n';
const editA = "import { x } from '../lib/x';\nexport function a() { return x() + 1; }\n";
const configChanges: Record<string, StepsCase> = {
  'an exclude drops an indexed file': { before: configured, steps: [{ 'codegraph.json': excludeX }] },
  'an exclude removed adds a file back': { before: { ...configured, 'codegraph.json': excludeX }, steps: [{ 'codegraph.json': '{}\n' }] },
  'an exclude after a keyed edit drops an indexed file': { before: configured, steps: [{ 'src/a.ts': editA }, { 'codegraph.json': excludeX }] },
};

describe.runIf(process.platform === 'linux')('a codegraph.json change that moves a path into or out of the indexed set', () => {
  test.each(Object.keys(configChanges))('%s: no keyed route, at parity with a fresh index', async name => {
    const spec = configChanges[name]!;
    // What each sync handed the keyed patch, and what the patch answered (one call per step).
    const attempts: Array<{ forceExactReplay?: boolean; fallback?: string; keyed: boolean }> = [];
    const attempt = dependencyPatch.tryDependencyPatch;
    vi.spyOn(dependencyPatch, 'tryDependencyPatch').mockImplementation(async replayOptions => {
      const result = await attempt(replayOptions);
      attempts.push({ forceExactReplay: replayOptions.forceExactReplay, fallback: replayOptions.sparsePublicationFallback, keyed: !!result });
      return result;
    });
    const run = await runSteps(spec, options);
    const step = run.steps.at(-1)!;
    for (const earlier of run.steps.slice(0, -1)) expectKeyedParity(earlier, `${name}: the edit before`);
    const before = run.steps.length > 1 ? run.steps.at(-2)!.target : run.parent;
    expect(before.edges, `${name}: the change moves a path the graph holds`).not.toEqual(step.target.edges);
    expect(attempts.length, `${name}: keyed patch calls`).toBe(run.steps.length);
    expect(attempts.at(-1), `${name}: the changed config forces the exact replay`)
      .toEqual({ forceExactReplay: true, fallback: CONFIG_FALLBACK, keyed: false });
    expect(step.routes, `${name}: routes`).toEqual(run.steps.length > 1 ? [{ route: undefined, reason: undefined }] : INITIAL_EXACT);
    expect(step.synced.edges, `${name}: published edges against a fresh index`).toEqual(step.target.edges);
    expect(step.synced.refs, `${name}: published references against a fresh index`).toEqual(step.target.refs);
    expect(facts(step).published.files, `${name}: indexed files against a fresh index`).toEqual(facts(step).fresh.files);
  }, 240_000);
});
