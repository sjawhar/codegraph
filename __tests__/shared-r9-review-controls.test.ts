/**
 * The R9 reviewer's runtime controls at 39a206ad (INFRA-6812, Requirement 9),
 * kept as permanent tests. Each was a red patch to
 * `shared-dependency-execution.test.ts` (reviewer-39a206ad.md, findings B1-B7);
 * they live here, with copies of that file's fixture helpers, so repairs to
 * that file do not conflict with them. Every test asserts what ruling 136
 * section 5 requires of an ordinary edit on a healthy base: the sync stays on
 * the keyed route (and, where the control measures it, does not re-resolve
 * unrelated references). Each logs its trace as one R9_REVIEW_* line.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
const EXPECTED_RED: ExpectedRedTable = {
  'B2: returns to keyed sync on the next edit after an exact fallback with a prior overlay': { pr: 'b2', reason: /^\{"route":null,"runs":\d+,[^\n]*\}: expected null to match object \{ route: 'keyed' \}/ },
  'B1 and B2: returns to keyed sync on later edits after an exact fallback with a prior overlay': { pr: 'b2', reason: /^\[\{"background":4,"damaged":false,[\s\S]*?"reason":"unselected-incident-edge"[\s\S]*\]: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B3: keeps unrelated framework-language references out of keyed sync as they grow': { pr: 'c2', reason: /^\[\{"django":false,[\s\S]*"django":true,"size":\d+,"route":\{"route":"keyed"[^{}]*\},[^{}]*"backgroundAttempts":[1-9][\s\S]*\]: expected [1-9]\d* to be \+0 \/\/ Object\.is equality/ },
  'B1: stays keyed when a later edit changes the body of a function another file calls (base caller)': { pr: 'b2', reason: /^\[[\s\S]*?\{"route":\{"route":"fallback","reason":"unselected-incident-edge"[\s\S]*\]: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B1: stays keyed when a later edit changes the body of a function another file calls (overlay caller)': { pr: 'b2', reason: /^\[[\s\S]*?\{"route":\{"route":"fallback","reason":"unselected-incident-edge"[\s\S]*\]: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B4: stays keyed on a base whose React route table adds references': { pr: 'b3', reason: /^\[\{"route":\{"route":"fallback","reason":"unproved-post-extract-reference-delta"[\s\S]*\]: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B6: stays keyed after an unindexed resolver manifest edit': { pr: 'b3', reason: /^\{"route":\{"route":"fallback","reason":"initial-exact-replay"[^{}]*\},[^{}]*"sparsePublicationFallback":"changed-inherited-resolver-input"\}: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B5: stays keyed on an unrelated edit in a project with a java file': { pr: 'c3', reason: /^\{"route":"fallback","reason":"unproved-synthesis-passes: springEdges"[^{}]*\}: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B5: stays keyed on an unrelated edit in a project with a ruby file': { pr: 'c3', reason: /^\{"route":"fallback","reason":"unproved-synthesis-passes: sidekiqEdges"[^{}]*\}: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B5: stays keyed on an unrelated edit in a project with a cpp file': { pr: 'c3', reason: /^\{"route":"fallback","reason":"unproved-synthesis-passes: cppEdges, cppTemplateEdges"[^{}]*\}: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
  'B5: stays keyed on an unrelated edit in a project with a vue file': { pr: 'c3', reason: /^\{"route":"fallback","reason":"unproved-synthesis-passes: vueEdges"[^{}]*\}: expected \{ route: 'fallback', …\(\d+\) \} to match object \{ route: 'keyed' \}/ },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const repo = 'github.com/example/dependency-execution';
const readerPath = 'reader.py';
const providerPath = 'changing_provider.py';
const callName = 'changing_provider.new_action';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

// A copy of `fixture` in shared-dependency-execution.test.ts at 39a206ad.
async function fixture(
  background: number, mockless = false, additional: Record<string, string> = {}, predecessor: 'established' | 'clean' = 'established',
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-r9-review-controls-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, readerPath, reader);
  write(root, providerPath, provider);
  if (mockless) {
    fs.mkdirSync(path.join(root, '__mocks__'));
    write(root, '__mocks__/worker.ts', 'export function new_action() {}\n');
  }
  write(root, 'go.mod', 'module example.com/background\n\ngo 1.22\n');
  for (let i = 0; i < background; i++) {
    write(root, `background${i}.go`, `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`);
  }
  for (const [file, source] of Object.entries(additional)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    write(root, file, source);
  }
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);

  if (predecessor === 'established') {
    // Resolve the background calls in a separate publication before changing Python.
    for (let i = 0; i < background; i++) {
      write(root, `established${i}.go`, `package background\nfunc unrelatedTarget${i}() {}\n`);
    }
    expect(await syncShared(checkout)).toBe(generation);
  }
  return { checkout, generation, directory, base: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db') };
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

interface DependencyExecution {
  route: 'keyed' | 'fallback';
  producerVisits: number;
  postingReads: number;
  exactAttempts: number;
  donorBytes: number;
  reason?: string;
}

function dependencyExecution(result: replay.OverlayReplay): DependencyExecution | undefined {
  const work: typeof result.replayWork & { dependencyExecution?: DependencyExecution } = result.replayWork;
  return work.dependencyExecution;
}

async function observeSync(checkout: SharedCheckout) {
  const runs: { result: replay.OverlayReplay; inputs: number; discoveredChanges: readonly string[] | undefined }[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    runs.push({ result, inputs: options.verificationInputs.length, discoveredChanges: options.discovery?.paths });
    return result;
  });
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  try {
    const outcome = await syncShared(checkout).then(
      generation => ({ kind: 'ready' as const, generation }),
      (error: unknown) => ({ kind: 'refused' as const, error }),
    );
    const attempts = resolve.mock.calls.map(([ref]) => ({ path: ref.filePath, name: ref.referenceName, kind: ref.referenceKind }));
    return { outcome, runs, attempts };
  } finally { resolve.mockRestore(); observed.mockRestore(); }
}

/** Drops the predecessor's edge-order column, so the next sync must rebuild once (`unrecorded-predecessor-edge-order`). */
function damagePredecessorEdgeOrder(checkout: SharedCheckout): void {
  const filename = overlayPath(checkout);
  const mode = fs.statSync(filename).mode & 0o777;
  fs.chmodSync(filename, mode | 0o200);
  try {
    const db = createDatabase(filename).db;
    try { db.exec('ALTER TABLE resolution_dependency_schedule_coverage DROP COLUMN edge_order'); }
    finally { db.close(); }
  } finally { fs.chmodSync(filename, mode); }
}

function keyedReceipts(checkout: SharedCheckout, generation: string): string[] {
  const published = openPublished(checkout, generation);
  try {
    return published.getDb().prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN
      ('resolution_dependency_schedule_coverage', 'overlay_reference_order_receipt', 'resolution_dependency_seal')
      ORDER BY name`).all().map(row => row.name as string);
  } finally { published.close(); }
}

// B2, review control post-fallback-keyed.
test.runIf(process.platform === 'linux')('B2: returns to keyed sync on the next edit after an exact fallback with a prior overlay', async () => {
  const { checkout, generation } = await fixture(4, false, {
    'listener.ts': 'function register(cb: () => void): void {}\n' +
      'export class Listener { run(): void { register(this.missing); } }\n',
    'unrelated.ts': 'export class Noise { missing(): void {} }\n',
  });
  damagePredecessorEdgeOrder(checkout);
  write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
  const repaired = await observeSync(checkout);
  if (repaired.outcome.kind === 'refused') throw repaired.outcome.error;
  const repairRoute = dependencyExecution(repaired.runs.at(-1)!.result);
  const afterRepair = keyedReceipts(checkout, generation);

  const steps = [];
  for (const source of [`${provider}\ndef new_action():\n    return 3\n`, `${provider}\ndef alternate_action():\n    return 4\n`]) {
    write(checkout.root, providerPath, source);
    const next = await observeSync(checkout);
    if (next.outcome.kind === 'refused') throw next.outcome.error;
    const result = next.runs.at(-1)!.result;
    steps.push({ route: dependencyExecution(result) ?? null, runs: next.runs.length, attempts: next.attempts.length,
      rawReferencesVisited: result.replayWork.rawReferencesVisited, receipts: keyedReceipts(checkout, generation) });
  }
  console.log(`R9_REVIEW_POST_FALLBACK ${JSON.stringify({ repairRoute, afterRepair, steps })}`);
  expect(repairRoute).toMatchObject({ route: 'fallback', reason: 'unrecorded-predecessor-edge-order' });
  for (const step of steps) expect(step.route, JSON.stringify(step)).toMatchObject({ route: 'keyed' });
}, 120_000);

// B1 and B2, review control post-fallback-growth.
test.runIf(process.platform === 'linux')('B1 and B2: returns to keyed sync on later edits after an exact fallback with a prior overlay', async () => {
  const arms = [];
  for (const background of [4, 32]) {
    for (const damaged of [false, true]) {
      const { checkout, generation } = await fixture(background, false, {
        'listener.ts': 'function register(cb: () => void): void {}\n' +
          'export class Listener { run(): void { register(this.missing); } }\n',
        'unrelated.ts': 'export class Noise { missing(): void {} }\n',
      });
      if (damaged) damagePredecessorEdgeOrder(checkout);
      const steps = [];
      for (const source of [`${provider}\ndef new_action():\n    return 2\n`, `${provider}\ndef new_action():\n    return 3\n`,
        `${provider}\ndef alternate_action():\n    return 4\n`]) {
        write(checkout.root, providerPath, source);
        const next = await observeSync(checkout);
        if (next.outcome.kind === 'refused') throw next.outcome.error;
        const result = next.runs.at(-1)!.result;
        const work = result.replayWork;
        steps.push({ route: dependencyExecution(result) ?? null, runs: next.runs.length, attempts: next.attempts.length,
          goAttempts: next.attempts.filter(attempt => attempt.path?.endsWith('.go')).length,
          rawReferencePopulation: work.rawReferencePopulation, rawReferencesVisited: work.rawReferencesVisited,
          affectedExecution: work.affectedExecution ?? null, transitiveExecution: work.transitiveExecution ?? null,
          receipts: keyedReceipts(checkout, generation) });
      }
      arms.push({ background, damaged, steps });
    }
  }
  console.log(`R9_REVIEW_POST_FALLBACK ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  for (const arm of arms.filter(arm => !arm.damaged)) {
    for (const step of arm.steps) expect(step.route, evidence).toMatchObject({ route: 'keyed' });
  }
  for (const arm of arms.filter(arm => arm.damaged)) {
    expect(arm.steps[0]!.route, evidence).toMatchObject({ route: 'fallback', reason: 'unrecorded-predecessor-edge-order' });
  }
  for (const arm of arms.filter(arm => arm.damaged)) {
    for (const step of arm.steps.slice(1)) expect(step.route, evidence).toMatchObject({ route: 'keyed' });
  }
}, 300_000);

// B3, review controls review-controls-2 and scope-project-growth (the same test in both patches).
test.runIf(process.platform === 'linux')('B3: keeps unrelated framework-language references out of keyed sync as they grow', async () => {
  const arms = [];
  for (const django of [false, true]) {
    for (const size of [4, 32]) {
      const files: Record<string, string> = django ? { 'manage.py': 'import os\n' } : {};
      for (let i = 0; i < size; i++) files[`bg${i}.py`] = `def helper${i}():\n    return ${i}\n\ndef caller${i}():\n    helper${i}()\n`;
      const { checkout } = await fixture(0, false, files);
      write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
      const measured = await observeSync(checkout);
      if (measured.outcome.kind === 'refused') throw measured.outcome.error;
      const result = measured.runs.at(-1)!.result;
      arms.push({ django, size, route: dependencyExecution(result) ?? null, runs: measured.runs.length,
        attempts: measured.attempts.length,
        backgroundAttempts: measured.attempts.filter(attempt => /^bg\d+\.py$/.test(attempt.path ?? '')).length,
        rawReferencesVisited: result.replayWork.rawReferencesVisited });
    }
  }
  console.log(`R9_REVIEW_SCOPE_PROJECT ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  for (const arm of arms) expect(arm.route, evidence).toMatchObject({ route: 'keyed' });
  for (const arm of arms.filter(arm => !arm.django)) expect(arm.backgroundAttempts, evidence).toBe(0);
  for (const arm of arms.filter(arm => arm.django)) expect(arm.backgroundAttempts, evidence).toBe(0);
}, 300_000);

// B1, review control review-controls-2.
test.runIf(process.platform === 'linux').each(['base caller', 'overlay caller'] as const)(
  'B1: stays keyed when a later edit changes the body of a function another file calls (%s)', async shape => {
  const withCall = `${provider}\ndef new_action():\n    return 2\n`;
  const additional: Record<string, string> = shape === 'base caller' ? { [providerPath]: withCall } : {};
  const { checkout } = await fixture(4, false, additional);
  const sources = shape === 'base caller'
    ? [`${provider}\ndef new_action():\n    return 3\n`, `${provider}\ndef new_action():\n    return 4\n`, withCall]
    : [withCall, `${provider}\ndef new_action():\n    return 3\n`, withCall];
  const steps = [];
  for (const source of sources) {
    write(checkout.root, providerPath, source);
    const next = await observeSync(checkout);
    if (next.outcome.kind === 'refused') throw next.outcome.error;
    const result = next.runs.at(-1)!.result;
    steps.push({ route: dependencyExecution(result) ?? null, attempts: next.attempts.length,
      goAttempts: next.attempts.filter(attempt => attempt.path?.endsWith('.go')).length,
      rawReferencePopulation: result.replayWork.rawReferencePopulation });
  }
  console.log(`R9_REVIEW_INCIDENT ${JSON.stringify({ shape, steps })}`);
  for (const step of steps) expect(step.route, JSON.stringify(steps)).toMatchObject({ route: 'keyed' });
}, 120_000);

// B4, review control review-controls-3.
test.runIf(process.platform === 'linux')('B4: stays keyed on a base whose React route table adds references', async () => {
  const { checkout, base } = await fixture(0, false, {
    'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^6.0.0' } }),
    'src/Home.tsx': 'export default function Home() { return <main>Home</main>; }\n',
    'src/routes.tsx': "import Home from './Home';\n\nconst routes = [{ path: '/home', element: <Home /> }];\n\nexport default routes;\n",
    'src/App.tsx': "import { useRoutes } from 'react-router-dom';\nimport routes from './routes';\n\nexport default function App() {\n  return useRoutes(routes);\n}\n",
  });
  const db = createDatabase(base, { readOnly: true }).db;
  let postExtractRefs: number;
  let tableRoutes: unknown[];
  try {
    postExtractRefs = Number(db.prepare('SELECT count(*) AS n FROM resolution_post_extract_refs').get()?.n);
    tableRoutes = db.prepare("SELECT name FROM nodes WHERE kind = 'route' AND id LIKE 'route:%:table:%'").all();
  } finally { db.close(); }
  const steps = [];
  for (const source of [`${provider}\ndef new_action():\n    return 2\n`, `${provider}\ndef alternate_action():\n    return 3\n`]) {
    write(checkout.root, providerPath, source);
    const next = await observeSync(checkout);
    if (next.outcome.kind === 'refused') throw next.outcome.error;
    const result = next.runs.at(-1)!.result;
    steps.push({ route: dependencyExecution(result) ?? null, attempts: next.attempts.length });
  }
  console.log(`R9_REVIEW_REACT_TABLE ${JSON.stringify({ postExtractRefs, tableRoutes, steps })}`);
  expect(postExtractRefs).toBeGreaterThan(0);
  for (const step of steps) expect(step.route, JSON.stringify(steps)).toMatchObject({ route: 'keyed' });
}, 120_000);

// B6, review control review-controls-3.
test.runIf(process.platform === 'linux')('B6: stays keyed after an unindexed resolver manifest edit', async () => {
  const { checkout } = await fixture(0, false, {
    '.gitignore': '/tsconfig.json\n',
    'entry.ts': 'import "@/pick";\n',
    'alt/pick.ts': 'export function pick() { return 1; }\n',
    'src/pick.ts': 'export function pick() { return 2; }\n',
    'quiet.py': 'def quiet():\n    return 0\n',
  });
  write(checkout.root, 'tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['alt/*'] } } }));
  write(checkout.root, 'quiet.py', 'def quiet():\n    return 1\n');
  const measured = await observeSync(checkout);
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  const result = measured.runs.at(-1)!.result;
  const step = { route: dependencyExecution(result) ?? null, attempts: measured.attempts.length,
    sparsePublicationFallback: result.replayWork.sparsePublicationFallback ?? null };
  console.log(`R9_REVIEW_MANIFEST ${JSON.stringify(step)}`);
  expect(step.route, JSON.stringify(step)).toMatchObject({ route: 'keyed' });
}, 120_000);

// B7, review control review-controls-4. A fresh index of the same tree keeps the
// vocabulary row its extraction wrote before the Express remount renamed the
// route (segment-vocab.test.ts), so a fresh index also returns `GET /item` from
// three readers (repair plan, eighth change log; Job c9c12b54). The shared
// readers must answer exactly as that fresh index does, and the explore miss
// diagnostics, which list only names a live node holds, must not list it.
test.runIf(process.platform === 'linux')('B7: shared vocabulary readers equal a fresh index after a keyed route rename', async () => {
  const mount = (prefix: string) => `import express from 'express';
import routes from './routes';
const app = express();
app.use('${prefix}', routes);
`;
  const { checkout, generation } = await fixture(0, false, {
    [providerPath]: `${provider}\ndef alternate_action():\n    return 2\n`,
    [readerPath]: reader.replace(callName, 'changing_provider.existing_action'),
    'package.json': JSON.stringify({ dependencies: { express: '^5.0.0', react: '^19.0.0' } }),
    'app.ts': mount('/'),
    'routes.ts': `import { Router } from 'express';
const routes = Router();
function item(req, res) { res.send('item'); }
routes.get('/item', item);
export default routes;
`,
    'Screen.tsx': 'export function Screen() { return <main>Screen</main>; }\n',
  }, 'clean');
  const held = openPublished(checkout, generation);
  let before: string[];
  try { before = new QueryBuilder(held.getDb(), true).getNamesForSegment('item', 20); } finally { held.close(); }
  write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.alternate_action'));
  write(checkout.root, 'app.ts', mount('/new'));
  const measured = await observeSync(checkout);
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  const route = dependencyExecution(measured.runs.at(-1)!.result) ?? null;
  const latest = openPublished(checkout, generation);
  let routes: unknown[];
  let words: string[];
  let expected: ReturnType<typeof vocabularyAnswers>;
  let actual: ReturnType<typeof vocabularyAnswers>;
  let miss: ReturnType<QueryBuilder['getExploreMissDiagnostics']>;
  try {
    const db = latest.getDb();
    routes = db.prepare("SELECT name FROM nodes WHERE kind = 'route' AND file_path = 'routes.ts'").all();
    // Built after the sync, beside the overlay, from the same working tree.
    const fresh = await freshVocabularyIndex(checkout.root);
    try {
      words = vocabularySegments(fresh, db);
      expected = vocabularyAnswers(fresh, false, words);
      actual = vocabularyAnswers(db, true, words);
    } finally { fresh.close(); }
    miss = new QueryBuilder(db, true).getExploreMissDiagnostics('item');
  } finally { latest.close(); }
  const readers = Object.keys(expected) as (keyof typeof expected)[];
  const differing = Object.fromEntries(readers.filter(name => !isDeepStrictEqual(actual[name], expected[name]))
    .map(name => [name, { fresh: expected[name], shared: actual[name] }]));
  console.log(`R9_REVIEW_VOCAB ${JSON.stringify({ route, before, routes, item: { fresh: expected.getNamesForSegment.item,
    shared: actual.getNamesForSegment.item }, differing: Object.keys(differing), miss })}`);
  expect(before).toContain('GET /item');
  expect(route, JSON.stringify(route)).toMatchObject({ route: 'keyed' });
  expect(routes).toEqual([{ name: 'GET /new/item' }]);
  expect(words, 'UNKNOWN: the fixture has no route vocabulary').toEqual(expect.arrayContaining(['get', 'item', 'new']));
  expect(differing, 'shared vocabulary readers that differ from a fresh index').toEqual({});
  // The live route is a candidate, so the reader lists names here and the absence below can fail.
  expect(miss.candidates, 'shared explore miss candidates').toContain('GET /new/item');
  expect(miss.candidates, 'shared explore miss candidates').not.toContain('GET /item');
}, 180_000);

/** A standalone index of `root`'s working tree, opened read-only. */
async function freshVocabularyIndex(root: string): Promise<SqliteDatabase> {
  const fresh = await CodeGraph.init(root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { fresh.close(); }
  return createDatabase(getDatabasePath(root), { readOnly: true }).db;
}

/** Every segment either side's vocabulary holds. */
function vocabularySegments(fresh: SqliteDatabase, published: SqliteDatabase): string[] {
  const read = (db: SqliteDatabase) => db.prepare('SELECT DISTINCT segment FROM name_segment_vocab').all()
    .map(row => row.segment as string);
  return [...new Set([...read(fresh), ...read(published)])].sort();
}

/** What each of the four vocabulary readers answers for every segment, unlimited, as each reader returns it. */
function vocabularyAnswers(db: SqliteDatabase, shared: boolean, words: readonly string[]) {
  const queries = new QueryBuilder(db, shared);
  const miss: unknown[] = [];
  for (let i = 0; i < words.length; i += 16) miss.push(queries.getExploreMissDiagnostics(words.slice(i, i + 16).join(' ')));
  return {
    getNamesForSegment: Object.fromEntries(words.map(word => [word, queries.getNamesForSegment(word, -1)])),
    getSegmentNameCounts: queries.getSegmentNameCounts([...words]),
    getSegmentCoOccurrence: queries.getSegmentCoOccurrence(words.map(word => ({ segment: word, word })), 1, -1),
    getExploreMissDiagnostics: miss,
  };
}

// B5, review control review-controls-5. The `none` arm is the in-run positive control.
test.runIf(process.platform === 'linux').each([
  ['none', {}],
  ['java', { 'src/Thing.java': 'public class Thing {\n  void run() { helper(); }\n  void helper() {}\n}\n' }],
  ['ruby', { 'lib/thing.rb': "class Thing\n  def run\n    helper\n  end\n\n  def helper\n  end\nend\n" }],
  ['cpp', { 'thing.cpp': 'void helper() {}\nvoid run() { helper(); }\n' }],
  ['vue', { 'Thing.vue': '<template><div>{{ msg }}</div></template>\n<script>\nexport default { data() { return { msg: 1 }; } };\n</script>\n' }],
] as const)('B5: stays keyed on an unrelated edit in a project with a %s file', async (language, files) => {
  const { checkout } = await fixture(0, false, { ...files });
  write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
  const measured = await observeSync(checkout);
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  const route = dependencyExecution(measured.runs.at(-1)!.result) ?? null;
  console.log(`R9_REVIEW_LANGUAGE ${JSON.stringify({ language, route, attempts: measured.attempts.length })}`);
  expect(route, JSON.stringify(route)).toMatchObject({ route: 'keyed' });
}, 120_000);
