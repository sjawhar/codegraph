/**
 * D3 of the R9 repair plan (INFRA-6812, PR b2): carry incident edges. A body
 * edit of a function another file calls masks the function's node, which hides
 * every base edge into it. Those edges come from producers whose answers did
 * not change, so the sync carries them (same edge, same logical order) and
 * stays on the keyed route, with parity with a fresh index of the same tree.
 * An edge into a node whose answer facts changed is never carried: its reader
 * is selected and re-resolved (section 6, consistency with D3). The aligned
 * route is gone: a predecessor without bundle order or a base without the raw
 * reference bundle index is a typed refusal, never an edit-shape route.
 *
 * Each test copies its fixture from the controls file of PR t
 * (`__tests__/shared-r9-review-controls.test.ts` at 21726fba: `B1:`, the
 * undamaged arms of `B1 and B2:`) or a shape of
 * `__tests__/shared-scoped-sync-matrix-shapes.ts` at 21726fba, and adds the
 * matrix oracle: the route the sync reports, its work counters, and parity
 * with a fresh index. Each logs its trace as one R9_CARRY_* line.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { ANSWER_FIELDS, answerFactsEqual, IDENTITY_FIELDS } from '../src/shared/dependency-selection';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_POSTINGS } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const repo = 'github.com/example/dependency-execution';
const readerPath = 'reader.py';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const linux = process.platform === 'linux';

/**
 * Expected reds of this file (repair plan section 1, "Test files land first").
 * (d) batch boundary goes to c2. Job b2-d3c-red-ii (UID 0043f659-e703-46f3-8fb5-c0f812d1f637,
 * at e3fb96fc) logged the base postings of each touched key: 22 of the 23 keys have none, and
 * `scope project` has 4,999, the PHP `extends` references. `src/resolution/index.ts:2375-2378`
 * posts that key before `framework.resolve` for every framework without witnessed reads, here
 * CodeIgniter (only its route references are exempt). The selection touches `scope project` on
 * every change (`dependency-selection.ts:262`), so each of them is visited. CodeIgniter's
 * `resolve` returns null at `frameworks/codeigniter.ts:349` without a read for a name it does not
 * claim (no `ci:` prefix, no property call), so none of these answers can change. That
 * catch-all is one of c2's five sites (plan 1.1, M2; D4 removes it). Note for c2: exempting a
 * reference `codeigniterResolver.claimsReference(name)` rejects, as the route references are,
 * would leave this test only the edit's own producers.
 * The pattern needs both halves of that cause in the trace: the catch-all key among the touched
 * keys with its base postings (`"scope project"`, at least 100), and at most 64 selected
 * producers outside those postings (`outsideCatchAll`). Visits over the bound from any other
 * reader leave `outsideCatchAll` above 64, and a fixture without the catch-all postings has no
 * `"scope project"` count, so neither matches.
 */
const EXPECTED_RED: ExpectedRedTable = {
  'batch boundary: visits only touched readers': {
    pr: 'c2', reason: /producer visits \(bound 64\): .*"scope project":\d{3,}.*"outsideCatchAll":(?:[0-5]?\d|6[0-4])[,}]/s,
  },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);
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

function write(root: string, file: string, source: string | null): void {
  const target = path.join(root, file);
  if (source === null) { fs.rmSync(target); return; }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

/** A repository with `files` committed, its base built and the checkout initialized on it. */
async function repository(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-r9-carry-'));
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
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory, base: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db') };
}

// A copy of `fixture` in shared-r9-review-controls.test.ts at 21726fba (established predecessor).
async function controlFixture(background: number, additional: Record<string, string> = {}) {
  const files: Record<string, string> = { [readerPath]: reader, [providerPath]: provider, 'go.mod': 'module example.com/background\n\ngo 1.22\n' };
  for (let i = 0; i < background; i++) files[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  const made = await repository({ ...files, ...additional });
  // Resolve the background calls in a separate publication before changing Python.
  for (let i = 0; i < background; i++) write(made.checkout.root, `established${i}.go`, `package background\nfunc unrelatedTarget${i}() {}\n`);
  expect(await syncShared(made.checkout)).toBe(made.generation);
  return made;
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
  const runs: { result: replay.OverlayReplay }[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    runs.push({ result });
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

/** One ready sync: its route, work and attempts. A refused sync fails the test with its error. */
async function step(checkout: SharedCheckout) {
  const next = await observeSync(checkout);
  if (next.outcome.kind === 'refused') throw next.outcome.error;
  const result = next.runs.at(-1)!.result;
  const work = result.replayWork as typeof result.replayWork & { dependencySelection?: { producers: readonly number[]; changedLookups: readonly unknown[] } };
  return {
    route: dependencyExecution(result) ?? null, runs: next.runs.length, attempts: next.attempts,
    rawReferencePopulation: work.rawReferencePopulation, rawReferencesVisited: work.rawReferencesVisited,
    selected: work.dependencySelection?.producers.length ?? null, touchedKeys: work.dependencySelection?.changedLookups.length ?? null,
    touchedKeyList: (work.dependencySelection?.changedLookups.length ?? 0) <= 64
      ? work.dependencySelection?.changedLookups as readonly (readonly [string, string])[] | undefined : undefined,
    changedLookups: work.dependencySelection?.changedLookups as readonly (readonly [string, string])[] | undefined,
    producers: work.dependencySelection?.producers,
  };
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

// graphRows, orderedGraphRows, orderedGoSynthesis and compareGraphs are copies of
// the parity check in shared-dependency-execution.test.ts at 6c07fb0f.
function graphRows(db: SqliteDatabase, tables?: readonly string[]) {
  const omitted: Record<string, string[]> = {
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  };
  return Object.fromEntries(Object.entries(omitted).filter(([table]) => !tables || tables.includes(table)).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

function orderedGraphRows(
  db: SqliteDatabase, table: 'edges' | 'unresolved_refs', columns: string, tail: string, ...parameters: string[]
) {
  const order = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
  const schema = db.prepare('SELECT 1 FROM temp.sqlite_schema WHERE name = ?').get(order) ? 'temp'
    : db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(order) ? 'main' : undefined;
  const join = schema ? `LEFT JOIN ${schema}.${order} o ON o.id = r.id` : '';
  const position = schema ? 'o.ordinal' : 'abs(r.id)';
  const rows = db.prepare(`SELECT ${columns}, ${position} AS ordinal
    FROM ${table} r ${join} ${tail} ORDER BY ordinal`).all(...parameters);
  return rows.map(({ ordinal, ...payload }) => {
    expect(ordinal, `${table} order for ${JSON.stringify(payload)}`).toBeTypeOf('number');
    return { ordinal: ordinal as number, payload };
  });
}

function orderedGoSynthesis(db: SqliteDatabase) {
  return orderedGraphRows(db, 'edges', `s.qualified_name AS source, t.qualified_name AS target,
    r.kind, r.line, r.col, r.provenance, r.metadata, json_extract(r.metadata, '$.synthesizedBy') AS synthesizedBy`,
  `JOIN nodes s ON s.id = r.source JOIN nodes t ON t.id = r.target
    WHERE json_extract(r.metadata, '$.synthesizedBy') IN ('go-method-contains', 'go-implements', 'interface-impl')`);
}

function compareGraphs(actual: SqliteDatabase, expected: SqliteDatabase, label: string): void {
  expect(graphRows(actual), label).toEqual(graphRows(expected));
  const callOrder = (db: SqliteDatabase) => orderedGraphRows(db, 'edges', 'r.source, r.target, r.line, r.col',
    "WHERE r.kind = 'calls'").map(({ payload }) => payload);
  const failureOrder = (db: SqliteDatabase) => orderedGraphRows(db, 'unresolved_refs',
    'r.file_path, r.line, r.col, r.reference_name', '').map(({ payload }) => payload);
  expect(callOrder(actual), `${label} call order`).toEqual(callOrder(expected));
  expect(failureOrder(actual), `${label} reference order`).toEqual(failureOrder(expected));
  expect(orderedGoSynthesis(actual).map(({ payload }) => payload), `${label} Go synthesis order`)
    .toEqual(orderedGoSynthesis(expected).map(({ payload }) => payload));
}

/** A fresh standalone index of the checkout's working tree (no remote, so not shared). */
async function freshIndex(checkout: SharedCheckout, directory: string): Promise<string> {
  const freshRoot = fs.mkdtempSync(path.join(directory, 'oracle-'));
  fs.cpSync(checkout.root, freshRoot, { recursive: true, filter: source =>
    !path.relative(checkout.root, source).split(path.sep).some(part => part === '.git' || part === '.codegraph') });
  git(freshRoot, ['init', '-q', '--initial-branch=main']);
  git(freshRoot, ['config', 'core.autocrlf', 'false']);
  git(freshRoot, ['add', '.']);
  git(freshRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Oracle']);
  const fresh = await CodeGraph.init(freshRoot);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
  finally { fresh.close(); }
  return freshRoot;
}

/** Parity: the published graph equals a fresh index of the same tree. Returns the oracle root. */
async function expectParity(checkout: SharedCheckout, generation: string, directory: string, label: string): Promise<string> {
  const freshRoot = await freshIndex(checkout, directory);
  const oracle = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  const published = openPublished(checkout, generation);
  try { compareGraphs(published.getDb(), oracle, label); }
  finally { published.close(); oracle.close(); }
  return freshRoot;
}

function oracleNode(freshRoot: string, file: string, name: string): Record<string, unknown> {
  const oracle = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  try {
    const rows = oracle.prepare('SELECT * FROM nodes WHERE file_path = ? AND name = ?').all(file, name);
    expect(rows, `${file} ${name} in the fresh index`).toHaveLength(1);
    return rows[0]!;
  } finally { oracle.close(); }
}

/** How many base postings each touched key has: where a selection's producers come from. */
function basePostings(base: string, keys: readonly (readonly [string, string])[] | undefined): Record<string, number> | undefined {
  if (!keys) return undefined;
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const count = db.prepare(`SELECT count(*) AS n FROM ${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
    return Object.fromEntries(keys.map(([kind, key]) => [`${kind} ${key}`, Number(count.get(kind, key)!.n)]));
  } finally { db.close(); }
}

/** The touched keys that have base postings, with their counts, however many keys the edit touches. */
function postedKeys(base: string, keys: readonly (readonly [string, string])[] | undefined): Record<string, number> | undefined {
  const counts = basePostings(base, keys);
  return counts && Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
}

/**
 * How many selected producers have no base posting under the catch-all key `scope project`
 * (`src/resolution/index.ts` posts it before each framework without witnessed reads): the
 * selected readers that the catch-all does not explain.
 */
function outsideCatchAll(base: string, producers: readonly number[] | undefined): number | undefined {
  if (!producers) return undefined;
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const posted = new Set(db.prepare(`SELECT producer FROM ${DEPENDENCY_POSTINGS} WHERE kind = 'scope' AND key = 'project'`)
      .all().map(({ producer }) => Number(producer)));
    return producers.filter(producer => !posted.has(producer)).length;
  } finally { db.close(); }
}

const keyed = (label: string, route: unknown, evidence: unknown) =>
  expect(route, `${label}: ${JSON.stringify(evidence)}`).toMatchObject({ route: 'keyed' });

// (a) B1, review control review-controls-2 (`B1:` of the controls file), with parity at each step.
test.runIf(linux).each(['base caller', 'overlay caller'] as const)(
  'B1 carry: body edit stays keyed (%s)', async shape => {
  const withCall = `${provider}\ndef new_action():\n    return 2\n`;
  const additional: Record<string, string> = shape === 'base caller' ? { [providerPath]: withCall } : {};
  const { checkout, generation, directory } = await controlFixture(4, additional);
  const sources = shape === 'base caller'
    ? [`${provider}\ndef new_action():\n    return 3\n`, `${provider}\ndef new_action():\n    return 4\n`, withCall]
    : [withCall, `${provider}\ndef new_action():\n    return 3\n`, withCall];
  const steps = [];
  for (const [index, source] of sources.entries()) {
    write(checkout.root, providerPath, source);
    const next = await step(checkout);
    const goAttempts = next.attempts.filter(attempt => attempt.path?.endsWith('.go')).length;
    steps.push({ route: next.route, attempts: next.attempts.length, goAttempts, rawReferencePopulation: next.rawReferencePopulation });
    keyed(`${shape} step ${index}`, next.route, steps);
    await expectParity(checkout, generation, directory, `${shape} step ${index}`);
  }
  console.log(`R9_CARRY_B1 ${JSON.stringify({ shape, steps })}`);
  for (const entry of steps) expect(entry.goAttempts, JSON.stringify(steps)).toBe(0);
}, 180_000);

// (b) The undamaged arms of `B1 and B2:` (review control post-fallback-growth): the attempts of
// each step do not grow with the background Go population, and no Go reference is re-resolved.
test.runIf(linux)('B1 growth: attempts do not grow with Go files', async () => {
  const arms = [];
  for (const background of [4, 32]) {
    const { checkout, generation, directory } = await controlFixture(background, {
      'listener.ts': 'function register(cb: () => void): void {}\n' +
        'export class Listener { run(): void { register(this.missing); } }\n',
      'unrelated.ts': 'export class Noise { missing(): void {} }\n',
    });
    const steps = [];
    for (const [index, source] of [`${provider}\ndef new_action():\n    return 2\n`, `${provider}\ndef new_action():\n    return 3\n`,
      `${provider}\ndef alternate_action():\n    return 4\n`].entries()) {
      write(checkout.root, providerPath, source);
      const next = await step(checkout);
      steps.push({ route: next.route, runs: next.runs, attempts: next.attempts.length,
        goAttempts: next.attempts.filter(attempt => attempt.path?.endsWith('.go')).length,
        rawReferencePopulation: next.rawReferencePopulation, rawReferencesVisited: next.rawReferencesVisited });
      keyed(`background ${background} step ${index}`, next.route, steps);
      await expectParity(checkout, generation, directory, `background ${background} step ${index}`);
    }
    arms.push({ background, steps });
  }
  console.log(`R9_CARRY_GROWTH ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  for (const arm of arms) for (const entry of arm.steps) expect(entry.goAttempts, evidence).toBe(0);
  expect(arms[1]!.steps.map(entry => entry.attempts), evidence).toEqual(arms[0]!.steps.map(entry => entry.attempts));
}, 300_000);

// (c) Section 6, consistency with D3. Step 0 is a body edit of `new_action` that keeps its
// answer facts, so the edge from its reader is carried (nothing re-resolves). Steps 1 and 2
// change exactly one ANSWER_FIELDS field of the same node (its docstring); that edge is not
// carried: the node's reader is selected and re-resolved. The field split is read from fresh
// indexes of the tree before and after each step, not declared here.
test.runIf(linux)('carry consistency: one answer field', async () => {
  const text = (doc: string, value: number) => `def new_action():\n    """${doc}"""\n    return ${value}\n\ndef other_action():\n    return 3\n`;
  const { checkout, generation, directory } = await repository({
    [providerPath]: text('first', 2),
    [readerPath]: 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action() + changing_provider.other_action()\n',
  });
  let previousOracle = await expectParity(checkout, generation, directory, 'base');
  const trace = [];
  for (const [index, { source, field }] of [
    { source: text('first', 3), field: false }, { source: text('second', 3), field: true }, { source: text('first', 3), field: true },
  ].entries()) {
    write(checkout.root, providerPath, source);
    const next = await step(checkout);
    const readerAttempts = next.attempts.filter(attempt => attempt.path === readerPath).map(attempt => attempt.name);
    trace.push({ index, route: next.route, readerAttempts, selected: next.selected });
    keyed(`step ${index}`, next.route, trace);
    const oracle = await expectParity(checkout, generation, directory, `step ${index}`);
    const before = oracleNode(previousOracle, providerPath, 'new_action');
    const after = oracleNode(oracle, providerPath, 'new_action');
    const changedFacts = [...IDENTITY_FIELDS, ...ANSWER_FIELDS].filter(name => before[name] !== after[name]);
    if (field) {
      expect(changedFacts, `step ${index}: the edit changes one answer field of new_action`)
        .toEqual([expect.stringMatching(new RegExp(`^(${ANSWER_FIELDS.join('|')})$`))]);
      expect(readerAttempts, `step ${index}: the reader of new_action is re-resolved: ${JSON.stringify(trace)}`)
        .toContain('changing_provider.new_action');
    } else {
      expect(changedFacts, `step ${index}: the body edit keeps the answer facts of new_action`).toEqual([]);
      expect(readerAttempts, `step ${index}: the edge into new_action is carried: ${JSON.stringify(trace)}`).toEqual([]);
    }
    expect(answerFactsEqual(oracleNode(previousOracle, providerPath, 'other_action'), oracleNode(oracle, providerPath, 'other_action')),
      `step ${index}: other_action keeps its answer facts`).toBe(true);
    previousOracle = oracle;
  }
  console.log(`R9_CARRY_CONSISTENCY ${JSON.stringify(trace)}`);
}, 180_000);

// (c2) Consistency with D3 on a base edge. The first edit from the base changes one
// ANSWER_FIELDS field (the docstring) of `new_action`, so the base edge from its reader is
// withdrawn and re-resolved, never carried: a carried copy would sit next to the re-resolved
// edge. In (c) the same edge is already an overlay edge by its answer-field steps.
test.runIf(linux)('carry consistency: a base edge into a changed answer', async () => {
  const text = (doc: string) => `def new_action():\n    """${doc}"""\n    return 2\n\ndef other_action():\n    return 3\n`;
  const { checkout, generation, directory } = await repository({
    [providerPath]: text('first'),
    [readerPath]: 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action() + changing_provider.other_action()\n',
  });
  const previousOracle = await expectParity(checkout, generation, directory, 'base');
  write(checkout.root, providerPath, text('second'));
  const next = await step(checkout);
  const readerAttempts = next.attempts.filter(attempt => attempt.path === readerPath).map(attempt => attempt.name);
  const trace = { route: next.route, readerAttempts, selected: next.selected };
  console.log(`R9_CARRY_BASE_CHANGED ${JSON.stringify(trace)}`);
  keyed('base edge, changed answer', next.route, trace);
  const oracle = await expectParity(checkout, generation, directory, 'base edge, changed answer');
  const before = oracleNode(previousOracle, providerPath, 'new_action');
  const after = oracleNode(oracle, providerPath, 'new_action');
  expect([...IDENTITY_FIELDS, ...ANSWER_FIELDS].filter(name => before[name] !== after[name]), 'one answer field of new_action changes')
    .toEqual([expect.stringMatching(new RegExp(`^(${ANSWER_FIELDS.join('|')})$`))]);
  expect(readerAttempts, `the reader of new_action is re-resolved: ${JSON.stringify(trace)}`).toContain('changing_provider.new_action');
}, 180_000);

// (ii) Node comparison by answer facts (section 6, S-f): an edit that changes only columns
// outside IDENTITY_FIELDS and ANSWER_FIELDS (here `is_async`, read by no resolver code) changes no
// answer, so the edge from the reader is carried and nothing re-resolves. Which columns the
// edit changes is read from fresh indexes. TypeScript, not Python: the Python extractor never
// sets `is_async` (python.ts `isAsync` reads the previous sibling, but `async` is a child of
// the function_definition), so a Python `async` edit changes no column (Job b2-d3c-red-ii).
test.runIf(linux)('answer facts: an async edit is carried', async () => {
  const tsProvider = 'provider.ts';
  const tsReader = 'reader.ts';
  // Step 1 drops `async` again but also edits otherAction's body, so the tree differs from the base and the sync replays.
  const text = (prefix: string, other = 3) => `export ${prefix}function newAction() {\n  return 2;\n}\n\nexport function otherAction() {\n  return ${other};\n}\n`;
  const { checkout, generation, directory } = await repository({
    [tsProvider]: text(''),
    [tsReader]: "import { newAction, otherAction } from './provider';\n\nexport function readProvider() {\n  return newAction() + otherAction();\n}\n",
  });
  let previousOracle = await expectParity(checkout, generation, directory, 'base');
  const trace = [];
  for (const [index, source] of [text('async '), text('', 4)].entries()) {
    write(checkout.root, tsProvider, source);
    const next = await step(checkout);
    const readerAttempts = next.attempts.filter(attempt => attempt.path === tsReader).map(attempt => attempt.name);
    trace.push({ index, route: next.route, readerAttempts, selected: next.selected, touchedKeys: next.touchedKeyList });
    keyed(`step ${index}`, next.route, trace);
    const oracle = await expectParity(checkout, generation, directory, `step ${index}`);
    const before = oracleNode(previousOracle, tsProvider, 'newAction');
    const after = oracleNode(oracle, tsProvider, 'newAction');
    const changed = Object.keys(after).filter(name => name !== 'updated_at' && before[name] !== after[name]);
    expect(changed.length, `step ${index}: the edit changes a column of newAction: ${JSON.stringify(changed)}`).toBeGreaterThan(0);
    expect(changed.filter(name => (IDENTITY_FIELDS as readonly string[]).includes(name) || (ANSWER_FIELDS as readonly string[]).includes(name)),
      `step ${index}: only columns outside the answer facts change: ${JSON.stringify(changed)}`).toEqual([]);
    expect(readerAttempts, `step ${index}: the edge into newAction is carried: ${JSON.stringify(trace)}`).toEqual([]);
    previousOracle = oracle;
  }
  console.log(`R9_CARRY_ANSWER_FACTS ${JSON.stringify(trace)}`);
}, 180_000);

// (d) Repair plan 2.5 row 5, shape `prerequisite-batch-boundary` of the matrix shapes at 21726fba:
// a prerequisite edit at the batch boundary. The edit adds one class extending
// VisibilityPadBase in an earlier file, which moves the CodeIgniter include and the
// Boundary hierarchy across the 5,000-reference batch boundary. The producers whose
// reads the edit touches are those two, the edit's own references and the readers of
// the added class: a number that does not depend on the 4,998 padding classes. Bound:
// at most 64 producer visits (today 5,001 of 5,002).
const PRODUCER_VISIT_BOUND = 64;
test.runIf(linux)('batch boundary: visits only touched readers', async () => {
  const hierarchy = 'application/controllers/Boundary.php';
  const parent = 'zz-VisibilityParent.php';
  const route = 'application/config/routes.php';
  const routeReader = 'z-reader.php';
  const routeRef = 'ci:route:|boundary/inherited:inherited';
  const prefix = '01-shift.php';
  const prefixText = (n: number) => '<?php\n// Earlier prerequisites.\n' +
    Array.from({ length: n }, (_, i) => `class Earlier${i} extends VisibilityPadBase {}\n`).join('');
  const boundary: Record<string, string> = {
    [hierarchy]: '<?php\nclass Boundary extends VisibilityParent {}\n',
    [parent]: '<?php\nclass VisibilityParent {\n    public function inherited() { return 1; }\n}\nclass VisibilityPadBase {}\n',
    [routeReader]: `<?php\ninclude '${routeRef}';\n`,
    [route]: "<?php\n$route['default_controller'] = 'boundary/inherited';\n",
    [prefix]: prefixText(0),
  };
  for (let start = 0; start < 4998; start += 200) {
    const classes = Array.from({ length: Math.min(200, 4998 - start) }, (_, i) => `class VisibilityPad${start + i} extends VisibilityPadBase {}`);
    boundary[`00-pads-${String(start).padStart(4, '0')}.php`] = `<?php\n${classes.join('\n')}\n`;
  }
  const { checkout, generation, directory, base } = await repository(boundary);
  const trace = [];
  for (const [index, source] of [prefixText(1), prefixText(2)].entries()) {
    write(checkout.root, prefix, source);
    const next = await step(checkout);
    trace.push({ index, route: next.route, attempts: next.attempts.length, selected: next.selected, touchedKeys: next.touchedKeys,
      readers: postedKeys(base, next.changedLookups), outsideCatchAll: outsideCatchAll(base, next.producers),
      rawReferencePopulation: next.rawReferencePopulation, rawReferencesVisited: next.rawReferencesVisited });
    keyed(`boundary step ${index}`, next.route, trace);
    expect(next.route!.producerVisits, `boundary step ${index} producer visits (bound ${PRODUCER_VISIT_BOUND}): ${JSON.stringify(trace)}`)
      .toBeLessThanOrEqual(PRODUCER_VISIT_BOUND);
    await expectParity(checkout, generation, directory, `boundary step ${index}`);
  }
  console.log(`R9_CARRY_BOUNDARY ${JSON.stringify(trace)}`);
}, 600_000);

// (e) The aligned route's shapes (repair plan 2.1 rows `:150-151`, `:199`, stage `:49`, publication
// `:196`), each after an exact rebuild with a prior overlay: the predecessor then has no bundle
// order, which today sends the edit to the aligned route or the old builder.
const def = (name: string) => `def ${name}():\n    return 1\n`;
const callBody = (names: string[]) => `def invoke():\n${names.map(name => `    ${name}()`).join('\n')}\n`;
const importProviders = Object.fromEntries(['choose_first', 'choose_second'].map(name => [`${name}.py`, def('pick')]));
const alignedShapes: Record<string, { initial: Record<string, string>; edit: Record<string, string> }> = {
  // A prerequisite import becomes a dependent call in the same reference slot.
  'slot change': { initial: { ...importProviders, 'slot.py': `import choose_first\n\n${def('slot_target')}` },
    edit: { 'slot.py': `choose_first.pick()\n\n${def('slot_target')}` } },
  // The cross-phase-reorder shape of the matrix.
  'cross-phase reorder': { initial: { ...importProviders, 'cross.py': `import choose_first\n\n${def('alpha_target')}\n${callBody(['alpha_target'])}` },
    edit: { 'cross.py': `${def('alpha_target')}\n${callBody(['alpha_target'])}\nimport choose_first\n` } },
  // The file-addition shape of the matrix.
  'file addition': { initial: {}, edit: { 'added.py': def('file_first') } },
} as const;

test.runIf(linux).each(Object.keys(alignedShapes))(
  'aligned shape after a rebuild: %s', async name => {
  const shape = alignedShapes[name]!;
  const { checkout, generation, directory } = await repository({ [readerPath]: reader, [providerPath]: provider, ...shape.initial });
  write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
  expect(await syncShared(checkout)).toBe(generation);
  damagePredecessorEdgeOrder(checkout);
  write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 3\n`);
  const rebuilt = await step(checkout);
  expect(rebuilt.route, JSON.stringify(rebuilt.route)).toMatchObject({ route: 'fallback', reason: 'unrecorded-predecessor-edge-order' });
  for (const [file, source] of Object.entries(shape.edit)) write(checkout.root, file, source);
  const next = await step(checkout);
  console.log(`R9_CARRY_ALIGNED ${JSON.stringify({ name, route: next.route, attempts: next.attempts.length })}`);
  keyed(name, next.route, { route: next.route });
  await expectParity(checkout, generation, directory, name);
}, 180_000);

// (f) S-e: a base without the raw reference bundle index is IncompatibleOrDamaged
// (`missing-base-reference-bundle-index`) on every predecessor; it never reaches the aligned route.
function dropBaseReferenceBundleIndex(base: string): void {
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try { db.exec('DROP INDEX raw_unresolved_refs_file'); }
    finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
}

test.runIf(linux).each(['from the base', 'after a rebuild'] as const)('base without bundle index: %s', async predecessor => {
  const { checkout, generation, base } = await repository({ [readerPath]: reader, [providerPath]: provider });
  if (predecessor === 'after a rebuild') {
    write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
    expect(await syncShared(checkout)).toBe(generation);
    damagePredecessorEdgeOrder(checkout);
    write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 3\n`);
    const rebuilt = await step(checkout);
    expect(rebuilt.route, JSON.stringify(rebuilt.route)).toMatchObject({ route: 'fallback', reason: 'unrecorded-predecessor-edge-order' });
  }
  dropBaseReferenceBundleIndex(base);
  write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 4\n`);
  const next = await observeSync(checkout);
  const route = next.runs.length ? dependencyExecution(next.runs.at(-1)!.result) ?? null : null;
  const error = next.outcome.kind === 'refused' ? next.outcome.error as { name?: string; reason?: string; message?: string } : undefined;
  const observed = { route, error: error && { name: error.name, reason: error.reason, message: error.message } };
  console.log(`R9_CARRY_BUNDLE_INDEX ${JSON.stringify({ predecessor, ...observed })}`);
  expect(route?.route, JSON.stringify(observed)).not.toBe('keyed');
  // The keyed route refuses the base; its exact rebuild refuses too (S-e) and the sync stores needs-rebase.
  expect(route?.reason ?? error?.reason ?? error?.message, JSON.stringify(observed)).toMatch(/missing-base-reference-bundle-index/);
}, 180_000);
