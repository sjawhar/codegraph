import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, onTestFinished, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import type { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as initialReferenceOrder from '../src/shared/replay-initial-reference-order';
import { generationDirectory, openSharedIndex, overlayPath, SharedIndexError } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const EXPECTED_RED: ExpectedRedTable = {
  // A Swift edit leaves the keyed route at the Swift closure-collection synthesis pass, which posts
  // no scoped reads yet (repair plan D6, c3), before the selection this row checks runs.
  'detinput: a resolver-only framework that enters the set with no manifest change stays keyed': {
    pr: 'c3',
    reason: /^the sync refused: \{"outcome":"EditShapeFallback: EditShapeFallback: unproved-synthesis-passes: closureCollEdges at /,
  },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const repo = 'github.com/example/dependency-execution';
const readerPath = 'reader.py';
const providerPath = 'changing_provider.py';
const targetName = 'new_action';
const callName = 'changing_provider.new_action';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const expectedCall = [{ path: providerPath, name: targetName, kind: 'function' }];
const phases = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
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

async function fixture(
  background: number, mockless = false, additional: Record<string, string> = {}, predecessor: 'established' | 'clean' = 'established',
  beforeInit?: (root: string) => void,
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-dependency-execution-'));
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
  beforeInit?.(root);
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

function workerCalls(graph: CodeGraph) {
  const caller = graph.getNodesInFile(readerPath).find(node => node.name === 'read_provider' && node.kind === 'function');
  if (!caller) throw new Error(`The read graph has no caller in ${readerPath}`);
  return graph.getCallees(caller.id).map(({ node }) => ({ path: node.filePath, name: node.name, kind: node.kind }));
}

function readerFailures(db: SqliteDatabase) {
  return db.prepare(`SELECT reference_name AS name, status FROM unresolved_refs
    WHERE file_path = ? AND reference_kind = 'calls'`).all(readerPath);
}

function graphRows(db: SqliteDatabase, tables?: readonly string[]) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).filter(([table]) => !tables || tables.includes(table)).map(([table, omit]) => {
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

function compareGraphs(actual: SqliteDatabase, expected: SqliteDatabase, label: string, tables?: readonly string[]): void {
  expect(graphRows(actual, tables), label).toEqual(graphRows(expected, tables));
  const callOrder = (db: SqliteDatabase) => orderedGraphRows(db, 'edges', 'r.source, r.target, r.line, r.col',
    "WHERE r.kind = 'calls'").map(({ payload }) => payload);
  const failureOrder = (db: SqliteDatabase) => orderedGraphRows(db, 'unresolved_refs',
    'r.file_path, r.line, r.col, r.reference_name', '').map(({ payload }) => payload);
  expect(callOrder(actual), `${label} call order`).toEqual(callOrder(expected));
  expect(failureOrder(actual), `${label} reference order`).toEqual(failureOrder(expected));
  expect(orderedGoSynthesis(actual).map(({ payload }) => payload), `${label} Go synthesis order`)
    .toEqual(orderedGoSynthesis(expected).map(({ payload }) => payload));
}

async function expectFresh(root: string, directory: string, published: SqliteDatabase, actualPhases?: string,
  targets = expectedCall): Promise<void> {
  const freshPhases = fs.mkdtempSync(path.join(directory, 'fresh-phases-'));
  vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', freshPhases);
  try {
    // This builds a standalone graph in codegraph.db, alongside the published overlay.
    const fresh = await CodeGraph.init(root);
    try {
      expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      expect(workerCalls(fresh)).toEqual(targets);
    } finally { fresh.close(); }
  } finally { vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined); }

  const oracle = createDatabase(getDatabasePath(root), { readOnly: true }).db;
  try { compareGraphs(published, oracle, 'published graph'); }
  finally { oracle.close(); }
  if (!actualPhases) return;
  expect(fs.readdirSync(actualPhases).sort()).toEqual(phases);
  expect(fs.readdirSync(freshPhases).sort()).toEqual(phases);
  for (const phase of phases) {
    const actual = createDatabase(path.join(actualPhases, phase), { readOnly: true }).db;
    const expected = createDatabase(path.join(freshPhases, phase), { readOnly: true }).db;
    try { compareGraphs(actual, expected, phase, ['files', 'nodes', 'edges', 'unresolved_refs']); }
    finally { expected.close(); actual.close(); }
  }
}

// This field is the proposed scheduler receipt and is absent before the implementation.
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

test.runIf(process.platform === 'linux')('seeds keyed sync from a forced exact dirty initialization', async () => {
  const parked = `${provider}\ndef parked():\n    missing_probe()\n    missing_probe()\n`;
  const runs: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, forceExactReplay: true, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  const disabled = process.env.CODEGRAPH_TEST_OMIT_INITIAL_REFERENCE_ORDER === '1'
    ? vi.spyOn(initialReferenceOrder, 'prepareInitialReferenceOrder').mockReturnValue(undefined) : undefined;
  const { checkout, generation, directory } = await fixture(0, false, {}, 'clean',
    root => write(root, providerPath, parked)).finally(() => {
    observed.mockRestore();
    disabled?.mockRestore();
  });
  expect(runs).toHaveLength(1);
  const initial = runs[0]!;
  expect(dependencyExecution(initial), JSON.stringify(dependencyExecution(initial))).toMatchObject({ route: 'fallback' });
  expect(dependencyExecution(initial)!.exactAttempts).toBeGreaterThan(0);
  expect(initial.referenceReuse.reused).toBe(0);
  expect(initial.publication).toBeUndefined();

  async function checkPublished(step: number, source: string, wanted: typeof expectedCall) {
    const published = openPublished(checkout, generation);
    try {
      const db = published.getDb();
      const receipt = db.prepare(`SELECT name FROM main.sqlite_schema
        WHERE type = 'table' AND name = 'overlay_reference_order_receipt'`).get();
      expect(receipt, 'normalized initial reference receipt').toBeDefined();
      const high = Number(db.prepare(`SELECT value FROM main.project_metadata
        WHERE key = 'overlay_reference_high_water_mark'`).get()?.value);
      const basal = db.prepare('SELECT max(id) AS id FROM base.raw_unresolved_refs').get()!.id;
      const parkedRefs = db.prepare(`SELECT r.id, r.line, r.status, p.outcome, o.ordinal
        FROM main.raw_unresolved_refs raw JOIN main.unresolved_refs r ON r.id = raw.id
        JOIN main.resolution_reference_producers p ON p.raw_id = r.id
        JOIN temp.logical_reference_order o ON o.id = r.id
        WHERE raw.file_path = ? AND raw.reference_name = 'missing_probe' ORDER BY o.ordinal`).all(providerPath);
      expect(parkedRefs.map(r => ({ line: r.line, status: r.status, outcome: r.outcome }))).toEqual([
        { line: 5, status: 'failed', outcome: 'failed' }, { line: 6, status: 'failed', outcome: 'failed' },
      ]);
      expect(Number.isSafeInteger(high)).toBe(true);
      expect(parkedRefs.every(r => r.id > basal && r.id <= high)).toBe(true);
      expect(new Set(parkedRefs.map(r => r.id)).size).toBe(2);
      expect(readerFailures(db)).toEqual(wanted.length ? [] : [{ name: callName, status: 'failed' }]);
      const freshRoot = path.join(directory, `oracle-${step}`);
      git(directory, ['clone', '-q', '--no-hardlinks', checkout.root, freshRoot]);
      write(freshRoot, providerPath, source);
      await expectFresh(freshRoot, directory, db, undefined, wanted);
      return parkedRefs.map(r => r.id as number);
    } finally { published.close(); }
  }

  const dirty = `${parked}\ndef new_action():\n    return 2\n`;
  const renamed = `${parked}\ndef alternate_action():\n    return 3\n`;
  const checked = [{ step: 0, ...dependencyExecution(initial), parked: await checkPublished(0, parked, []) }];
  for (const [step, source, expected] of [[1, dirty, expectedCall], [2, renamed, []]] as const) {
    write(checkout.root, providerPath, source);
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.outcome.generation).toBe(generation);
    expect(measured.runs).toHaveLength(1);
    const { result, discoveredChanges } = measured.runs[0]!;
    expect(discoveredChanges).toEqual([providerPath]);
    const route = dependencyExecution(result);
    expect(route, JSON.stringify(route)).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(route!.producerVisits).toBeGreaterThan(0);
    expect(route!.exactAttempts).toBeGreaterThan(0);
    expect(result.publication?.kind).toBe('patched');
    const parkedIds = await checkPublished(step, source, [...expected]);
    expect(Math.min(...parkedIds)).toBeGreaterThan(Math.max(...checked.at(-1)!.parked));
    checked.push({ step, ...route, parked: parkedIds });
  }
  expect(fs.readFileSync(path.join(checkout.root, readerPath), 'utf8')).toBe(reader);
  console.log(JSON.stringify({ check: 'dirty-initialization-reopen-parity', runs: checked }));
}, 90_000);

test.runIf(process.platform === 'linux')('publishes the base-relative count after a real bounded patch', async () => {
  const established = 4;
  const { checkout, generation } = await fixture(established);
  write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);

  const original = replay.replayOverlay;
  const injectRelativeCount = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    expect(dependencyExecution(result)?.route).toBe('keyed');
    expect(result.publication?.apply).toBeTypeOf('function');
    expect(result.changedPaths).toEqual([providerPath]);
    expect(result.effectiveDifferences).toBeUndefined();
    // Inject the count of paths relative to the predecessor at the transport
    // boundary. It cannot stand in for the base-relative publication count.
    result.effectiveDifferences = result.changedPaths.length;
    return result;
  });
  expect(await syncShared(checkout)).toBe(generation);
  expect(injectRelativeCount).toHaveBeenCalledTimes(1);
  const { connection, status } = openSharedIndex(checkout);
  try {
    expect(connection).toBeDefined();
    expect(status).toMatchObject({ state: 'ready', generation, differences: established + 1 });
  } finally { connection?.close(); }
});

async function runIntact(background: number) {
  const { checkout, generation, directory } = await fixture(background);
  const previousFile = fs.statSync(overlayPath(checkout), { bigint: true });
  const prior = openPublished(checkout, generation);
  const held = CodeGraph.openSync(checkout.root, { readOnly: true });
  try {
    const db = prior.getDb();
    expect(workerCalls(held)).toEqual([]);
    expect(readerFailures(db)).toEqual([{ name: callName, status: 'failed' }]);
    expect(db.prepare(`SELECT reference_name AS name FROM base.raw_unresolved_refs
      WHERE file_path = ? AND language = 'python' AND reference_kind = 'calls'`).all(readerPath)).toEqual([{ name: callName }]);
    expect(db.prepare('SELECT 1 FROM nodes WHERE name = ?').get(targetName)).toBeUndefined();
    const baseReferences = db.prepare(`SELECT count(*) AS n FROM base.raw_unresolved_refs
      WHERE file_path GLOB 'background*.go' AND language = 'go' AND reference_kind = 'calls'`).get()!.n;
    const overlayProducers = db.prepare(`SELECT count(*) AS n FROM base.raw_unresolved_refs r
      JOIN main.edges e ON e.source = r.from_node_id AND e.line IS r.line AND e.col IS r.col
      JOIN nodes n ON n.id = e.target AND n.name = r.reference_name
      WHERE r.file_path GLOB 'background*.go' AND r.reference_kind = 'calls'
        AND e.kind = 'calls' AND n.file_path GLOB 'established*.go'`).get()!.n;
    expect(baseReferences).toBe(background);
    expect(overlayProducers).toBe(background);
    expect(db.prepare(`SELECT count(DISTINCT p.producer) AS n FROM main.resolution_dependency_posting p
      JOIN base.raw_unresolved_refs r ON r.id = p.producer
      WHERE p.kind = 'name' AND p.key = r.reference_name AND r.file_path GLOB 'background*.go'`).get()?.n)
      .toBe(background);
    expect(db.prepare(`SELECT count(*) AS n FROM main.resolution_edge_attempts a
      JOIN base.raw_unresolved_refs r ON r.id = a.raw_id
      WHERE r.file_path GLOB 'background*.go' AND a.phase = 'dependent' AND a.kind = 'calls'`).get()?.n)
      .toBe(background);

    write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
    expect(git(checkout.root, ['diff', '--name-only']).trim()).toBe(providerPath);
    expect(fs.readFileSync(path.join(checkout.root, readerPath), 'utf8')).toBe(reader);
    const actualPhases = fs.mkdtempSync(path.join(directory, 'shared-phases-'));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.outcome.generation).toBe(generation);
    const publishedFile = fs.statSync(overlayPath(checkout), { bigint: true });
    expect([publishedFile.dev, publishedFile.ino], 'the growing overlay stays in the same database').toEqual([
      previousFile.dev, previousFile.ino,
    ]);
    expect(workerCalls(held)).toEqual([]);
    expect(readerFailures(db)).toEqual([{ name: callName, status: 'failed' }]);
    const latest = openPublished(checkout, generation);
    const worker = CodeGraph.openSync(checkout.root, { readOnly: true });
    try {
      expect(workerCalls(worker)).toEqual(expectedCall);
      expect(readerFailures(latest.getDb())).toEqual([]);
      await expectFresh(checkout.root, directory, latest.getDb(), actualPhases);
    } finally { worker.close(); latest.close(); }
    expect(measured.runs).toHaveLength(1);
    const { result, inputs, discoveredChanges } = measured.runs[0]!;
    expect(result.publication?.apply).toBeTypeOf('function');
    expect(result.publication?.work).toMatchObject({ clone: 'in-place', donorBytes: 0 });
    return {
      baseReferences, overlayProducers, work: dependencyExecution(result), attempts: measured.attempts,
      edgeWrites: result.publication?.work.tables.edges?.written,
      selection: result.replayWork.dependencySelection,
      baseline: { rawVisits: result.replayWork.rawReferencesVisited, exactAttempts: result.referenceReuse.resolved },
      paths: { inputs, enumerated: result.sourcePaths.length, discoveredChanges },
    };
  } finally { held.close(); prior.close(); }
}

test.runIf(process.platform === 'linux')('Python dependency execution stays keyed as base and overlay producers grow', async () => {
  const small = await runIntact(4);
  const large = await runIntact(32);
  expect(large.baseReferences).toBeGreaterThan(small.baseReferences);
  expect(large.overlayProducers).toBeGreaterThan(small.overlayProducers);
  expect(large.paths.inputs).toBeGreaterThan(small.paths.inputs);
  expect(large.paths.enumerated).toBeGreaterThan(small.paths.enumerated);
  const evidence = JSON.stringify([small, large].map(({ attempts, ...arm }) => ({ ...arm, resolverCalls: attempts.length })));
  for (const { work, attempts } of [small, large]) {
    expect(work, evidence).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(work!.producerVisits).toBeGreaterThan(0);
    expect(work!.postingReads).toBeGreaterThan(0);
    expect(work!.exactAttempts).toBe(attempts.length);
    expect(attempts).toContainEqual({ path: readerPath, name: callName, kind: 'calls' });
    expect(attempts.some(attempt => attempt.path?.endsWith('.go'))).toBe(false);
  }
  expect(large.work, evidence).toEqual(small.work);
  expect(small.edgeWrites).toBeGreaterThan(0);
  expect(large.edgeWrites, evidence).toEqual(small.edgeWrites);
}, 90_000);

test.runIf(process.platform === 'linux').each([true, false])('keeps deferred work in its phase (register resolves: %s)', async (register) => {
  const callback = 'export class Listener { run(): void { register(this.missing); } }\n';
  const { checkout, generation, directory } = await fixture(4, false, {
    'listener.ts': (register ? 'function register(cb: () => void): void {}\n' : '') + callback,
    'unrelated.ts': 'export class Noise { missing(): void {} }\n',
  });
  const held = openPublished(checkout, generation);
  try {
    const db = held.getDb();
    expect(db.prepare(`SELECT p.outcome, u.status FROM base.raw_unresolved_refs r
      JOIN base.resolution_reference_producers p ON p.raw_id = r.id
      JOIN base.unresolved_refs u ON u.id = r.id
      WHERE r.file_path = 'listener.ts' AND r.reference_name = 'this.missing'`).all())
      .toEqual([{ outcome: 'deferred', status: 'failed' }]);
    expect(db.prepare(`SELECT 1 FROM main.files WHERE path = 'established0.go'`).get()).toBeDefined();
    expect(db.prepare('SELECT version FROM base.resolution_dependency_schedule').all()).toEqual([{ version: 2 }]);
    expect(db.prepare('SELECT edge_closure FROM main.resolution_dependency_schedule_coverage').get())
      .toEqual({ edge_closure: 1 });
    write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
    const actualPhases = fs.mkdtempSync(path.join(directory, 'deferred-phases-'));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const latest = openPublished(checkout, generation);
    try {
      await expectFresh(checkout.root, directory, latest.getDb(), actualPhases);
      const linked = createDatabase(path.join(actualPhases, '2-resolve-and-link.db'), { readOnly: true }).db;
      try {
        expect(linked.prepare(`SELECT status FROM unresolved_refs
          WHERE file_path = 'listener.ts' AND reference_name = 'this.missing'`).all())
          .toEqual([{ status: 'pending' }]);
      } finally { linked.close(); }
    } finally { latest.close(); }
    expect(readerFailures(db)).toEqual([{ name: callName, status: 'failed' }]);
    expect(dependencyExecution(measured.runs.at(-1)!.result)).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(measured.attempts.some(attempt => attempt.path === 'listener.ts')).toBe(false);
  } finally { held.close(); }
}, 60_000);

test.runIf(process.platform === 'linux')('seals deferred settlement, reads, and admissions separately from initial linking', async () => {
  const { base } = await fixture(0, false, {
    'base.ts': 'export class Base { inherited(): void {} }\n',
    'listener.ts': "import { Base } from './base';\nfunction register(cb: () => void): void {}\n" +
      'export class Listener extends Base { run(): void { register(this.inherited); register(this.missing); } }\n',
    'unrelated.ts': 'export class Noise { missing(): void {} }\n',
  }, 'clean');
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const deferred = db.prepare(`SELECT r.reference_name AS name, p.outcome AS linked, d.phase, d.ordinal,
      d.outcome AS settled, f.status AS final
      FROM raw_unresolved_refs r JOIN resolution_reference_producers p ON p.raw_id = r.id
      JOIN resolution_deferred_producers d ON d.raw_id = r.id LEFT JOIN unresolved_refs f ON f.id = r.id
      WHERE r.file_path = 'listener.ts' AND r.reference_name IN ('this.inherited', 'this.missing')
      ORDER BY d.ordinal`).all();
    expect(deferred).toEqual([
      { name: 'this.inherited', linked: 'deferred', phase: 'this-member', ordinal: 0, settled: 'resolved', final: null },
      { name: 'this.missing', linked: 'deferred', phase: 'this-member', ordinal: 1, settled: 'failed', final: 'failed' },
    ]);
    expect(db.prepare(`SELECT p.kind, n.name FROM resolution_dependency_posting p
      JOIN nodes n ON n.id = p.key JOIN resolution_deferred_producers d ON p.producer = d.raw_id
      WHERE p.kind = 'hierarchy' AND n.name = 'Listener' ORDER BY d.ordinal`).all())
      .toEqual([{ kind: 'hierarchy', name: 'Listener' }, { kind: 'hierarchy', name: 'Listener' }]);
    expect(db.prepare(`SELECT a.phase, a.attempt, a.outcome, e.kind, n.name FROM resolution_edge_admission a
      JOIN edges e ON e.id = a.edge_id JOIN nodes n ON n.id = e.target WHERE a.phase = 'this-member'`).all())
      .toEqual([{ phase: 'this-member', attempt: 0, outcome: 'inserted', kind: 'references', name: 'inherited' }]);
  } finally { db.close(); }
}, 60_000);

test.runIf(process.platform === 'linux').each(['base schedule version', 'predecessor edge order'] as const)(
  'falls back with fresh phase order when the %s is unproved', async damage => {
    const { checkout, generation, directory, base } = await fixture(4, false, {
      'listener.ts': 'function register(cb: () => void): void {}\n' +
        'export class Listener { run(): void { register(this.missing); } }\n',
      'unrelated.ts': 'export class Noise { missing(): void {} }\n',
    });
    const baseChanged = damage === 'base schedule version';
    const filename = baseChanged ? base : overlayPath(checkout);
    const mode = fs.statSync(filename).mode & 0o777;
    fs.chmodSync(filename, mode | 0o200);
    try {
      const db = createDatabase(filename).db;
      try {
        if (baseChanged) {
          expect(db.prepare('UPDATE resolution_dependency_schedule SET version = 1 WHERE version = 2').run().changes).toBe(1);
          db.pragma('journal_mode = DELETE');
        } else {
          expect(db.prepare('SELECT version FROM overlay_edge_order_receipt').all()).toEqual([{ version: 1 }]);
          expect(db.prepare('SELECT edge_order FROM resolution_dependency_schedule_coverage WHERE version = 1').get())
            .toEqual({ edge_order: 1 });
          db.exec('ALTER TABLE resolution_dependency_schedule_coverage DROP COLUMN edge_order');
        }
      } finally { db.close(); }
    } finally { fs.chmodSync(filename, mode); }

    write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
    const actualPhases = fs.mkdtempSync(path.join(directory, 'unproved-phases-'));
    const record = path.join(directory, 'unproved-record.json');
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
    const measured = await observeSync(checkout).finally(() => {
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
      vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
    });
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const latest = openPublished(checkout, generation);
    try { await expectFresh(checkout.root, directory, latest.getDb(), actualPhases); }
    finally { latest.close(); }
    // Each fault is injected above, so the keyed route leaves with IncompatibleOrDamaged and
    // the sync rebuilds from the base (ruling 136 §5).
    const reason = baseChanged ? 'damaged-base-deferred-schedule' : 'unrecorded-predecessor-edge-order';
    expect(dependencyExecution(measured.runs.at(-1)!.result)).toMatchObject({ route: 'fallback', reason });
    expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({ route: `rebuild:${reason}`, reason });
  }, 60_000);

test.runIf(process.platform === 'linux')('replays the first edit using the base as predecessor', async () => {
  const { checkout, generation, directory } = await fixture(4, false, {}, 'clean');
  const { connection: held, status } = openSharedIndex(checkout);
  if (!held) throw new Error(`The clean overlay did not open (${status.state})`);
  try {
    expect(status).toMatchObject({ state: 'ready', differences: 0, generation });
    expect(readerFailures(held.getDb())).toEqual([{ name: callName, status: 'failed' }]);
    write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.existing_action'));
    expect(git(checkout.root, ['diff', '--name-only']).trim()).toBe(readerPath);
    const actualPhases = fs.mkdtempSync(path.join(directory, 'first-edit-phases-'));
    const trace = path.join(directory, 'first-edit-trace.ndjson');
    vi.stubEnv('CODEGRAPH_TRACE_SHARED_PHASES', trace);
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    const measured = await observeSync(checkout).finally(() => {
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
      vi.stubEnv('CODEGRAPH_TRACE_SHARED_PHASES', undefined);
    });
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const latest = openPublished(checkout, generation);
    try {
      await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, [
        { name: 'existing_action', path: providerPath, kind: 'function' },
      ]);
    } finally { latest.close(); }
    expect(readerFailures(held.getDb())).toEqual([{ name: callName, status: 'failed' }]);
    expect(measured.runs).toHaveLength(1);
    expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(measured.runs[0]!.result.publication?.work.tables.overlay_input_receipt).toMatchObject({ read: 0 });
    const references = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.phase === 'reference-replay');
    expect(references).toEqual([expect.objectContaining({ dependencyDonorBytes: 0 })]);
    expect(references[0].dependencyExactAttempts).toBeGreaterThan(0);
  } finally { held.close(); }
});

test.runIf(process.platform === 'linux')('withdraws synthesis input membership only after the last reader leaves', async () => {
  const menu = "import { Card } from './card';\nexport function Menu() { return <Card />; }\n";
  const lazy = "import { lazy } from 'react';\n" +
    "export const LazyCard = lazy(() => import('./card'));\nexport function render() { return LazyCard; }\n";
  const { checkout, generation } = await fixture(0, false, {
    'plain.ts': 'export class Plain {}\n',
    'card.ts': 'export class Card {}\nexport default Card;\n',
    'menu.tsx': menu,
    'lazy.tsx': lazy,
    'spare.ts': 'export function Spare() { return null; }\nexport default Spare;\n',
  }, 'clean');
  const paths = (db: SqliteDatabase) => db.prepare(`SELECT file_path AS path FROM synthesis_inputs
    WHERE file_path IN ('plain.ts', 'card.ts', 'spare.ts') ORDER BY file_path`).all().map(row => row.path);
  const check = async (expected: string[]) => {
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.outcome.generation).toBe(generation);
    expect(measured.runs).toHaveLength(1);
    const execution = dependencyExecution(measured.runs[0]!.result);
    expect(execution, JSON.stringify(execution)).toMatchObject({ route: 'keyed', donorBytes: 0 });
    const fresh = await CodeGraph.init(checkout.root);
    const published = openPublished(checkout, generation);
    try {
      expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      expect(paths(fresh['db'].getDb()), 'fresh synthesis inputs').toEqual(expected);
      expect(paths(published.getDb()), 'reopened synthesis inputs').toEqual(expected);
    } finally {
      published.close();
      fresh.close();
      fs.unlinkSync(getDatabasePath(checkout.root));
    }
  };

  const before = openPublished(checkout, generation);
  try { expect(paths(before.getDb())).toEqual(['card.ts', 'plain.ts']); }
  finally { before.close(); }

  write(checkout.root, 'plain.ts', 'export function plain() {}\n');
  await check(['card.ts']);
  write(checkout.root, 'card.ts', 'export function Card() { return null; }\nexport default Card;\n');
  await check(['card.ts']);
  write(checkout.root, 'menu.tsx', menu.replace("{ Card } from './card'", "{ Spare as Card } from './spare'"));
  await check(['card.ts', 'spare.ts']);
  write(checkout.root, 'lazy.tsx', lazy.replace("'./card'", "'./spare'"));
  await check(['spare.ts']);
  write(checkout.root, 'lazy.tsx', lazy);
  await check(['card.ts', 'spare.ts']);
}, 90_000);

test.runIf(process.platform === 'linux')('scopes callback synthesis after a one-file edit', async () => {
  const publish = "import { notifications } from './listeners';\n" +
    "export function publish() { notifications.emit('draft-created'); }\n";
  const { checkout, generation, directory } = await fixture(0, false, {
    'listeners.ts': [
      "import { EventEmitter } from 'events';",
      'export const notifications = new EventEmitter();',
      'export function onDraftCreated() {}',
      'export function onDraftUpdated() {}',
      'export function onAuditEntry() {}',
      "notifications.on('draft-created', onDraftCreated);",
      "notifications.on('draft-updated', onDraftUpdated);",
      "notifications.on('audit-entry', onAuditEntry);",
      '',
    ].join('\n'),
    'publish.ts': publish,
    'publishAudit.ts': "import { notifications } from './listeners';\n" +
      "export function publishAudit() { notifications.emit('audit-entry'); }\n",
  }, 'clean');

  function emitterCalls(db: SqliteDatabase) {
    return orderedGraphRows(db, 'edges', `s.file_path AS sourceFile, s.name AS source,
        t.file_path AS targetFile, t.name AS target, r.line, r.provenance,
        json_extract(r.metadata, '$.synthesizedBy') AS producer,
        json_extract(r.metadata, '$.event') AS event,
        json_extract(r.metadata, '$.registeredAt') AS registeredAt`,
    `JOIN nodes s ON s.id = r.source JOIN nodes t ON t.id = r.target
      WHERE r.kind = 'calls' AND s.file_path IN ('publish.ts', 'publishAudit.ts')
        AND json_extract(r.metadata, '$.synthesizedBy') IS NOT NULL`).map(({ payload }) => payload);
  }

  const before = (() => {
    const previous = openPublished(checkout, generation);
    try { return emitterCalls(previous.getDb()); }
    finally { previous.close(); }
  })();

  write(checkout.root, 'publish.ts', publish.replace('draft-created', 'draft-updated'));
  const synthesize = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
  const stampReplayMetadata = CodeGraph.stampReplayMetadata;
  const stamp = vi.spyOn(CodeGraph, 'stampReplayMetadata').mockImplementation((...args) => {
    const enumerate = vi.spyOn(args[1], 'getAllFilePaths');
    try {
      stampReplayMetadata(...args);
      expect(enumerate, 'file-path enumeration while stamping replay metadata').not.toHaveBeenCalled();
    } finally {
      enumerate.mockRestore();
    }
  });
  const measured = await observeSync(checkout).then(result => {
    if (result.outcome.kind === 'refused') throw result.outcome.error;
    expect(synthesize.mock.calls.length, 'full callback synthesis during one-file shared sync').toBe(0);
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(result.outcome.generation).toBe(generation);
    return result;
  }).finally(() => { stamp.mockRestore(); synthesize.mockRestore(); });

  expect(measured.runs).toHaveLength(1);
  const { result, discoveredChanges } = measured.runs[0]!;
  expect(discoveredChanges).toEqual(['publish.ts']);
  const execution = dependencyExecution(result);
  expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
  expect(execution!.exactAttempts).toBeGreaterThan(0);

  const edge = { targetFile: 'listeners.ts', line: 2, provenance: 'heuristic', producer: 'event-emitter' };
  const edited = { ...edge, sourceFile: 'publish.ts', source: 'publish' };
  const audit = { ...edge, sourceFile: 'publishAudit.ts', source: 'publishAudit',
    target: 'onAuditEntry', event: 'audit-entry', registeredAt: 'listeners.ts:8' };
  expect(before).toEqual([
    { ...edited, target: 'onDraftCreated', event: 'draft-created', registeredAt: 'listeners.ts:6' },
    audit,
  ]);
  const latest = openPublished(checkout, generation);
  try {
    expect(latest.getDb().prepare("SELECT value FROM project_metadata WHERE key = 'indexed_with_version'").get())
      .toMatchObject({ value: expect.stringMatching(/\S/) });
    expect(emitterCalls(latest.getDb())).toEqual([
      { ...edited, target: 'onDraftUpdated', event: 'draft-updated', registeredAt: 'listeners.ts:7' },
      audit,
    ]);
    await expectFresh(checkout.root, directory, latest.getDb(), undefined, []);
    const pythonRoot = "SELECT value FROM project_metadata WHERE key = 'python_root_fingerprint'";
    const fresh = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
    try {
      const expected = fresh.prepare(pythonRoot).get();
      expect(expected).toMatchObject({ value: expect.stringMatching(/\S/) });
      expect(latest.getDb().prepare(pythonRoot).get()).toEqual(expected);
    } finally { fresh.close(); }
  } finally { latest.close(); }
}, 90_000);

test.runIf(process.platform === 'linux').each(['tracked', 'untracked'] as const)(
  'stamps the inherited Python package root before and after deleting its initializer (%s)', verifyNestedPythonInitializer, 90_000,
);

async function verifyNestedPythonInitializer(tracking: 'tracked' | 'untracked') {
  const initializer = 'plugins/pkg/__init__.py';
  const publicationPath = 'publication.ts';
  const { checkout, generation, directory } = await fixture(0, false, {
    ...(tracking === 'tracked' ? { [initializer]: '' } : {}),
    [publicationPath]: 'export const release = 1;\n',
  }, 'clean');
  const editedPublication = 'export const release = 2;\n';
  function putUntrackedInitializer(root: string) {
    if (tracking === 'untracked') {
      fs.mkdirSync(path.dirname(path.join(root, initializer)), { recursive: true });
      write(root, initializer, '');
    }
  }
  putUntrackedInitializer(checkout.root);
  const trackedInitializer = tracking === 'tracked' ? `${initializer}\0` : '';
  expect(git(checkout.root, ['ls-files', '-z', '--', initializer])).toBe(trackedInitializer);
  expect(git(checkout.root, ['ls-files', '-z', '--others', '--exclude-standard', '--', initializer]))
    .toBe(tracking === 'untracked' ? `${initializer}\0` : '');
  write(checkout.root, publicationPath, editedPublication);
  const oracleBefore = path.join(directory, 'before-deletion');
  git(directory, ['clone', '-q', '--no-hardlinks', checkout.root, oracleBefore]);
  putUntrackedInitializer(oracleBefore);
  write(oracleBefore, publicationPath, editedPublication);

  const metadata = `SELECT key, value FROM project_metadata
    WHERE key IN ('indexed_with_version', 'indexed_with_extraction_version', 'python_root_fingerprint') ORDER BY key`;
  async function checkPublished(oracleRoot: string, changedPaths: string[], initializerPresent: boolean) {
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.outcome.generation).toBe(generation);
    expect(measured.runs).toHaveLength(1);
    const { result, discoveredChanges } = measured.runs[0]!;
    expect([...discoveredChanges].sort()).toEqual(changedPaths);
    expect([...result.changedPaths].sort()).toEqual(changedPaths);
    const execution = dependencyExecution(result);
    expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(result.publication?.kind).toBe('patched');

    const published = openPublished(checkout, generation);
    try {
      const db = published.getDb();
      expect(db.prepare('SELECT path FROM base.files WHERE path = ?').get(readerPath)).toEqual({ path: readerPath });
      expect(db.prepare('SELECT path FROM files WHERE path = ?').get(readerPath)).toEqual({ path: readerPath });
      const indexedInit = db.prepare('SELECT path FROM files WHERE path = ?').get(initializer);
      expect(indexedInit).toEqual(initializerPresent ? { path: initializer } : undefined);
      await expectFresh(oracleRoot, directory, db, undefined, []);
      const fresh = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
      try {
        const expected = fresh.prepare(metadata).all();
        expect(expected).toEqual(['indexed_with_extraction_version', 'indexed_with_version', 'python_root_fingerprint']
          .map(key => ({ key, value: expect.stringMatching(/\S/) })));
        expect(db.prepare(metadata).all(), 'published package roots and version metadata').toEqual(expected);
        return expected.find(row => row.key === 'python_root_fingerprint')!.value;
      } finally { fresh.close(); }
    } finally { published.close(); }
  }

  const firstChanges = tracking === 'untracked' ? [initializer, publicationPath] : [publicationPath];
  const withInitializer = await checkPublished(oracleBefore, firstChanges, true);
  fs.unlinkSync(path.join(checkout.root, initializer));
  expect(git(checkout.root, ['ls-files', '-z', '--', initializer])).toBe(trackedInitializer);
  expect(git(checkout.root, ['ls-files', '-z', '--others', '--exclude-standard', '--', initializer])).toBe('');
  const stampReplayMetadata = CodeGraph.stampReplayMetadata;
  const stamp = vi.spyOn(CodeGraph, 'stampReplayMetadata').mockImplementation((...args) => {
    const db = args[0].getDb();
    expect(db.prepare('SELECT path FROM main.files LIMIT 1').get()).toBeUndefined();
    expect(db.prepare('SELECT path FROM files WHERE path = ?').get(readerPath)).toEqual({ path: readerPath });
    stampReplayMetadata(...args);
    expect(args[1].getMetadata('indexed_with_version')).toMatch(/\S/);
    expect(args[1].getMetadata('indexed_with_extraction_version')).toMatch(/\S/);
  });
  const withoutInitializer = await checkPublished(checkout.root, [initializer], false).then(value => {
    expect(stamp).toHaveBeenCalledTimes(1);
    return value;
  }).finally(() => stamp.mockRestore());
  expect(withoutInitializer).not.toBe(withInitializer);
}

test.runIf(process.platform === 'linux')('stamps competing Python import roots in SQLite path order', async () => {
  // UTF-8 sorts the BMP service first, while JavaScript's default UTF-16 sort puts the astral service first.
  const trackedService = 'services/\u{10000}-tracked';
  const untrackedService = 'services/\uE000-untracked';
  const trackedModule = `${trackedService}/module.py`;
  const untrackedModule = `${untrackedService}/module.py`;
  const config = '[tool.pytest.ini_options]\npythonpath = ["../../common"]\n';
  const { checkout, generation, directory } = await fixture(0, false, {
    'publication.ts': 'export const release = 1;\n',
    'common/shared.py': 'shared = 1\n',
    [trackedModule]: 'tracked = 1\n',
    [`${trackedService}/pyproject.toml`]: config,
  }, 'clean', root => {
    fs.mkdirSync(path.join(root, untrackedService), { recursive: true });
    write(root, untrackedModule, 'untracked = 1\n');
    write(root, `${untrackedService}/pyproject.toml`, config);
  });
  const services = ['--', trackedService, untrackedService];
  expect(git(checkout.root, ['ls-files', '-z', ...services]))
    .toBe(`${trackedModule}\0${trackedService}/pyproject.toml\0`);
  expect(git(checkout.root, ['ls-files', '-z', '--others', '--exclude-standard', ...services]))
    .toBe(`${untrackedModule}\0${untrackedService}/pyproject.toml\0`);

  write(checkout.root, 'publication.ts', 'export const release = 2;\n');
  const fingerprint = vi.spyOn(ReferenceResolver.prototype, 'getPythonRootFingerprint');
  const measured = await observeSync(checkout).then(measured => {
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.runs.map(({ result }) => dependencyExecution(result)), 'sync replay routes')
      .toEqual([expect.objectContaining({ route: 'keyed', donorBytes: 0 })]);
    expect(fingerprint.mock.calls).toEqual([[[
      providerPath, 'common/shared.py', readerPath, trackedModule, untrackedModule,
    ]]]);
    return measured;
  }).finally(() => fingerprint.mockRestore());
  expect(measured.outcome.generation).toBe(generation);
  expect(measured.runs).toHaveLength(1);
  const { result, discoveredChanges } = measured.runs[0]!;
  expect(discoveredChanges).toEqual(['publication.ts']);
  expect(result.publication?.kind).toBe('patched');

  const published = openPublished(checkout, generation);
  try {
    const db = published.getDb();
    expect(db.prepare('SELECT path FROM files WHERE path IN (?, ?) ORDER BY path COLLATE BINARY')
      .all(trackedModule, untrackedModule)).toEqual([{ path: untrackedModule }, { path: trackedModule }]);
    await expectFresh(checkout.root, directory, db, undefined, []);
    const fresh = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
    const rootFingerprint = "SELECT value FROM project_metadata WHERE key = 'python_root_fingerprint'";
    try {
      const expected = fresh.prepare(rootFingerprint).get();
      expect(expected).toMatchObject({ value: expect.stringMatching(/\S/) });
      expect(db.prepare(rootFingerprint).get(), 'published Python root fingerprint').toEqual(expected);
    } finally { fresh.close(); }
  } finally { published.close(); }
}, 90_000);

test.runIf(process.platform === 'linux').each([
  { scenario: 'intact', reason: null, mutation: null },
  { scenario: 'truncated', reason: 'damaged-predecessor-synthesis-span',
    mutation: 'UPDATE synthesis_edge_span SET after_id = after_id + 1 WHERE closed = 1' },
  { scenario: 'missing after publication', reason: 'damaged-predecessor-synthesis-span',
    mutation: 'DELETE FROM synthesis_edge_span WHERE closed = 1' },
  { scenario: 'missing span without a source edit', reason: 'damaged-predecessor-synthesis-span',
    mutation: 'DELETE FROM synthesis_edge_span WHERE closed = 1' },
  { scenario: 'masked after publication', reason: 'damaged-prior-dependency-guard', mutation: null },
  { scenario: 'masked without a source edit', reason: 'damaged-prior-dependency-guard', mutation: null },
  { scenario: 'unreadable receipt', reason: 'damaged-predecessor-synthesis-span',
    mutation: 'INSERT INTO synthesis_edge_span VALUES (2, 0, 9007199254740992, 0)' },
  { scenario: 'incompatible proposal receipt', reason: 'unproved-synthesis-proposal-receipt',
    mutation: 'UPDATE synthesis_proposal_receipt SET version = 999' },
  { scenario: 'substituted receipt', reason: 'damaged-predecessor-synthesis-span', mutation: null },
  { scenario: 'changed output', reason: null, mutation: null },
  { scenario: 'appended reference edge', reason: null, mutation: null },
] as const)('keeps unchanged synthesis edges at the canonical barrier and order ($scenario)', async ({ scenario, reason, mutation }) => {
  const appendsReferenceEdge = scenario === 'appended reference edge' || scenario === 'substituted receipt';
  const missingSpan = scenario === 'missing after publication' || scenario === 'missing span without a source edit';
  const noEdit = scenario === 'masked without a source edit' || scenario === 'missing span without a source edit';
  const maskAfterPublication = scenario === 'masked after publication' || scenario === 'masked without a source edit';
  const { checkout, generation, directory, base } = await fixture(0, false, {
    [providerPath]: `${provider}\ndef alternate_action():\n    return 2\n\ndef intermediate_action():\n    return 3\n`,
    [readerPath]: appendsReferenceEdge ? reader : reader.replace(callName, 'changing_provider.existing_action'),
    'owners.go': 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n',
    'methods.go': 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n',
  }, 'clean');
  const expected = [
    { source: 'Alpha', target: 'Alpha::First', kind: 'contains', synthesizedBy: 'go-method-contains' },
    { source: 'Beta', target: 'Beta::Second', kind: 'contains', synthesizedBy: 'go-method-contains' },
    { source: 'Alpha', target: 'Firster', kind: 'implements', synthesizedBy: 'go-implements' },
    { source: 'Firster::First', target: 'Alpha::First', kind: 'calls', synthesizedBy: 'interface-impl' },
  ];
  if (missingSpan || maskAfterPublication) {
    write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.intermediate_action'));
    const first = await observeSync(checkout);
    expect(first.runs).toHaveLength(1);
    if (first.outcome.kind === 'refused') throw first.outcome.error;
    expect(dependencyExecution(first.runs[0]!.result)).toMatchObject({ route: 'keyed' });
  }
  const held = openPublished(checkout, generation);
  try {
    const inherited = orderedGoSynthesis(held.getDb());
    const priorPayload = inherited.map(({ payload }) => payload);
    expect(priorPayload).toMatchObject(expected);
    if (mutation || scenario === 'substituted receipt') {
      const mode = fs.statSync(base).mode;
      fs.chmodSync(base, mode | 0o200);
      try {
        const { db } = createDatabase(base);
        try {
          if (mutation) {
            expect(db.prepare(mutation).run().changes).toBe(1);
            const spanRows = scenario === 'unreadable receipt' ? 2 : Number(!missingSpan);
            expect(db.prepare('SELECT count(*) AS n FROM synthesis_edge_span').get().n).toBe(spanRows);
          } else {
            db.exec(`ALTER TABLE synthesis_edge_span RENAME TO former_synthesis_edge_span;
              CREATE TABLE synthesis_edge_span AS SELECT 1 AS version, 0 AS after_id, 0 AS through_id, 1 AS closed;`);
          }
          db.pragma('journal_mode = DELETE');
        } finally { db.close(); }
      } finally { fs.chmodSync(base, mode); }
    }
    if (maskAfterPublication) {
      const masked = held.getDb().prepare(`SELECT e.id FROM base.edges e
        JOIN base.nodes s ON s.id = e.source JOIN base.nodes t ON t.id = e.target
        WHERE e.kind = 'contains' AND s.qualified_name = 'Alpha' AND t.qualified_name = 'Alpha::First'
          AND json_extract(e.metadata, '$.synthesizedBy') = 'go-method-contains'`).all();
      expect(masked).toHaveLength(1);
      const { db } = createDatabase(overlayPath(checkout));
      try {
        db.exec(`ALTER TABLE mask_edge RENAME TO former_mask_edge;
          CREATE TABLE mask_edge (base_id INTEGER PRIMARY KEY);
          INSERT INTO mask_edge SELECT base_id FROM former_mask_edge`);
        expect(db.prepare('INSERT INTO mask_edge VALUES (?)').run(masked[0].id).changes).toBe(1);
      } finally { db.close(); }
      const damaged = openPublished(checkout, generation);
      try {
        expect(orderedGoSynthesis(damaged.getDb()).map(({ payload }) => payload))
          .not.toContainEqual(priorPayload[0]);
      } finally { damaged.close(); }
    }
    if (!noEdit) write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.alternate_action'));
    if (scenario === 'changed output') {
      write(checkout.root, 'methods.go', 'package background\n\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n');
    }
    const actualPhases = fs.mkdtempSync(path.join(directory, 'synthesis-barrier-'));
    const record = path.join(directory, 'synthesis-barrier-record.json');
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
    const measured = await observeSync(checkout).finally(() => {
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
      vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
    });
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.runs).toHaveLength(1);
    const execution = dependencyExecution(measured.runs[0]!.result);
    expect(execution, execution?.reason).toMatchObject(reason === null
      ? { route: 'keyed', donorBytes: 0 }
      : { route: 'fallback', reason });
    // Every row with a reason injects damage above, and the sync rebuilds from the base (ruling 136 §5).
    // Three rows (truncated, unreadable and substituted receipt) edit from the base itself: the
    // predecessor staged from the damaged base computes edge_closure 0, which its writer also stores
    // for a healthy edit it cannot close. The proof reads the base's own seal record first, so the
    // damage is refused as damage, not as that edit shape (finding F9).
    if (reason !== null) {
      expect(JSON.parse(fs.readFileSync(record, 'utf8')), 'sync record').toMatchObject({ route: `rebuild:${reason}`, reason });
    }
    if (reason === null) expect(execution!.exactAttempts).toBeGreaterThan(0);
    for (const [i, phase] of phases.entries()) {
      const db = createDatabase(path.join(actualPhases, phase), { readOnly: true }).db;
      try {
        const derived = orderedGoSynthesis(db);
        expect(derived.map(({ payload }) => payload), phase).toMatchObject(i < 2 ? [] : expected);
        if (i >= 2) {
          const ordinary = orderedGraphRows(db, 'edges', 'r.source',
            "JOIN nodes n ON n.id = r.source WHERE n.name = 'read_provider' AND r.kind = 'calls'");
          const raw = orderedGraphRows(db, 'edges', 'r.source',
            "JOIN nodes n ON n.id = r.source WHERE n.file_path = ? AND r.kind = 'contains'", readerPath);
          expect(ordinary, phase).toHaveLength(1);
          expect(raw.length, phase).toBeGreaterThan(0);
          expect(ordinary[0]!.ordinal, phase).toBeLessThan(derived[0]!.ordinal);
          expect(raw.at(-1)!.ordinal, phase).toBeLessThan(ordinary[0]!.ordinal);
        }
      } finally { db.close(); }
    }
    const latest = openPublished(checkout, generation);
    try {
      const current = orderedGoSynthesis(latest.getDb()).map(({ payload }) => payload);
      expect(current).toMatchObject(expected);
      if (scenario === 'changed output') expect(current[0]!.line).toBe(priorPayload[0]!.line + 1);
      else expect(current).toEqual(priorPayload);
      await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, [
        { name: noEdit ? 'intermediate_action' : 'alternate_action', path: providerPath, kind: 'function' },
      ]);
    } finally { latest.close(); }
    expect(orderedGoSynthesis(held.getDb())).toEqual(inherited);
  } finally { held.close(); }
}, 120_000);

test.runIf(process.platform === 'linux')('does not withdraw synthesis as raw when both endpoints change', async () => {
  const owners = 'package background\ntype Owner struct{}\n';
  const methods = 'package background\nfunc (*Owner) Work() {}\n';
  const { checkout, generation, directory } = await fixture(0, false, {
    [readerPath]: reader.replace(callName, 'changing_provider.existing_action'),
    'owners.go': `${owners}// owner note\n`, 'methods.go': `${methods}// method note\n`,
  }, 'clean');
  const held = openPublished(checkout, generation);
  try {
    const before = orderedGoSynthesis(held.getDb());
    expect(before).toHaveLength(1);
    write(checkout.root, 'owners.go', `${owners}// new owner note\n`);
    write(checkout.root, 'methods.go', `${methods}// new method note\n`);
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const latest = openPublished(checkout, generation);
    try {
      expect(orderedGoSynthesis(latest.getDb()).map(({ payload }) => payload))
        .toEqual(before.map(({ payload }) => payload));
      await expectFresh(checkout.root, directory, latest.getDb(), undefined, [
        { name: 'existing_action', path: providerPath, kind: 'function' },
      ]);
    } finally { latest.close(); }
    expect(measured.runs).toHaveLength(1);
    expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(orderedGoSynthesis(held.getDb())).toEqual(before);
  } finally { held.close(); }
}, 120_000);

test.runIf(process.platform === 'linux').each(['unchanged', 'changed mount', 'already mounted'] as const)(
  'checks active Express and React hooks before keyed replay (%s)', async scenario => {
    const mount = (prefix: string) => `import express from 'express';
import routes from './routes';
const app = express();
app.use('${prefix}', routes);
`;
    const { checkout, generation, directory } = await fixture(0, false, {
      [providerPath]: `${provider}\ndef alternate_action():\n    return 2\n`,
      [readerPath]: reader.replace(callName, 'changing_provider.existing_action'),
      'package.json': JSON.stringify({ dependencies: { express: '^5.0.0', react: '^19.0.0' } }),
      'app.ts': mount(scenario === 'already mounted' ? '/old' : '/'),
      'routes.ts': `import { Router } from 'express';
const routes = Router();
function item(req, res) { res.send('item'); }
routes.get('/item', item);
export default routes;
`,
      'Screen.tsx': 'export function Screen() { return <main>Screen</main>; }\n',
    }, 'clean');
    const routeNames = (db: SqliteDatabase) =>
      db.prepare("SELECT name FROM nodes WHERE kind = 'route' AND file_path = 'routes.ts'").all();
    const held = openPublished(checkout, generation);
    try {
      const frameworks = held.getDb().prepare(`SELECT value FROM base.project_metadata
        WHERE key = 'resolver_frameworks_at_index'`).get();
      expect(JSON.parse(frameworks?.value)).toEqual(expect.arrayContaining(['express', 'react']));
      const inheritedRoute = scenario === 'already mounted' ? 'GET /old/item' : 'GET /item';
      expect(routeNames(held.getDb())).toEqual([{ name: inheritedRoute }]);
      write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.alternate_action'));
      if (scenario === 'changed mount') write(checkout.root, 'app.ts', mount('/new'));
      const actualPhases = fs.mkdtempSync(path.join(directory, 'framework-barrier-'));
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
      const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
      if (measured.outcome.kind === 'refused') throw measured.outcome.error;
      expect(measured.runs).toHaveLength(1);
      const latest = openPublished(checkout, generation);
      try {
        expect(routeNames(latest.getDb())).toEqual([{
          name: scenario === 'changed mount' ? 'GET /new/item' : inheritedRoute,
        }]);
        await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, [
          { name: 'alternate_action', path: providerPath, kind: 'function' },
        ]);
      } finally { latest.close(); }
      expect(routeNames(held.getDb())).toEqual([{ name: inheritedRoute }]);
      const execution = dependencyExecution(measured.runs[0]!.result);
      expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(execution!.exactAttempts).toBeGreaterThan(0);
    } finally { held.close(); }
  }, 120_000);

test.runIf(process.platform === 'linux')('keeps a first-edit retarget ahead of a later retained call in every phase', async () => {
  const { checkout, generation, directory } = await fixture(0, false, {
    [providerPath]: `${provider}\ndef alternate_action():\n    return 2\n`,
    [readerPath]: reader.replace(callName, 'changing_provider.existing_action'),
    'tail.py': 'def retained():\n    return 3\n\ndef tail_reader():\n    return retained()\n',
  }, 'clean');
  write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.alternate_action'));
  const actualPhases = fs.mkdtempSync(path.join(directory, 'first-retarget-phases-'));
  vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
  const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({ route: 'keyed', donorBytes: 0 });
  const latest = openPublished(checkout, generation);
  try {
    await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, [
      { name: 'alternate_action', path: providerPath, kind: 'function' },
    ]);
  } finally { latest.close(); }
});

test.runIf(process.platform === 'linux')('preserves raw order when the first edit removes an occurrence', async () => {
  const { checkout, generation, directory } = await fixture(4, false, {
    [readerPath]: reader.replace(callName, 'changing_provider.existing_action'),
  }, 'clean');
  write(checkout.root, readerPath, reader.replace(`${callName}()`, '0'));
  const actualPhases = fs.mkdtempSync(path.join(directory, 'first-slot-removal-phases-'));
  vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
  const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  expect(measured.runs).toHaveLength(1);
  const execution = dependencyExecution(measured.runs[0]!.result);
  expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
  expect(execution!.exactAttempts).toBeGreaterThan(0);
  const latest = openPublished(checkout, generation);
  try { await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, []); }
  finally { latest.close(); }
});

test.runIf(process.platform === 'linux')('replays the first edit when an optional base slot index is unavailable', async () => {
  const { checkout, generation, directory, base } = await fixture(0, false, {}, 'clean');
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const { db } = createDatabase(base);
    try {
      db.exec('DROP INDEX raw_unresolved_refs_file');
      expect(db.prepare('SELECT version FROM resolution_dependency_schedule').get()?.version).toBe(1);
      expect(db.prepare('SELECT version FROM resolution_dependency_seal').get()?.version).toBe(1);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }

  write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.existing_action'));
  const measured = await observeSync(checkout);
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({ route: 'fallback' });
  const latest = openPublished(checkout, generation);
  try {
    await expectFresh(checkout.root, directory, latest.getDb(), undefined, [
      { name: 'existing_action', path: providerPath, kind: 'function' },
    ]);
  } finally { latest.close(); }
});

test.runIf(process.platform === 'linux')('rechecks inherited resolver inputs before reusing a clean base', async () => {
  const { checkout, generation, directory } = await fixture(0, false, {
    '.gitignore': '/tsconfig.json\n',
    'entry.ts': 'import "@/pick";\n',
    'alt/pick.ts': 'export function pick() { return 1; }\n',
    'src/pick.ts': 'export function pick() { return 2; }\n',
    'quiet.py': 'def quiet():\n    return 0\n',
  }, 'clean');
  const imports = (db: SqliteDatabase) => db.prepare(`SELECT target.file_path AS path FROM edges e
    JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
    WHERE source.file_path = 'entry.ts' AND e.kind = 'imports'`).all();
  const held = openPublished(checkout, generation);
  try {
    expect(imports(held.getDb())).toEqual([{ path: 'src/pick.ts' }]);
    write(checkout.root, 'tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['alt/*'] } } }));
    write(checkout.root, 'quiet.py', 'def quiet():\n    return 1\n');
    expect(git(checkout.root, ['diff', '--name-only']).trim()).toBe('quiet.py');
    expect(git(checkout.root, ['check-ignore', 'tsconfig.json']).trim()).toBe('tsconfig.json');
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    // The changed ignored tsconfig is an input-operation key: its readers re-resolve keyed (B6).
    expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({ route: 'keyed' });
    const latest = openPublished(checkout, generation);
    try {
      expect(imports(latest.getDb())).toEqual([{ path: 'alt/pick.ts' }]);
      await expectFresh(checkout.root, directory, latest.getDb(), undefined, []);
    } finally { latest.close(); }
    expect(imports(held.getDb())).toEqual([{ path: 'src/pick.ts' }]);
  } finally { held.close(); }
});

test.runIf(process.platform === 'linux').each([true, false])(
  'retargets an ignored tsconfig through keyed sync (with indexed edit: %s)', async editIndexedFile => {
    const caller = 'import { pick } from "@/pick";\nexport function entry() { return pick(); }\n';
    const { checkout, generation, directory } = await fixture(4, false, {
      '.gitignore': '/tsconfig.json\n',
      'entry.ts': caller,
      'alt/pick.ts': 'export function pick() { return 1; }\n',
      'src/pick.ts': 'export function pick() { return 2; }\n',
      'third/pick.ts': 'export function pick() { return 3; }\n',
      'quiet.py': 'def quiet():\n    return 0\n',
    }, 'clean');
    const targets = (db: SqliteDatabase) => db.prepare(`SELECT e.kind, target.file_path AS path FROM edges e
      JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
      WHERE source.file_path = 'entry.ts' AND e.kind IN ('imports', 'calls') ORDER BY e.kind`).all();
    const expected = (target: string) => ['calls', 'imports', 'imports'].map(kind => ({ kind, path: `${target}/pick.ts` }));
    const held = openPublished(checkout, generation);
    let firstOverlay: DatabaseConnection | undefined;
    try {
      expect(targets(held.getDb())).toEqual(expected('src'));
      if (editIndexedFile) write(checkout.root, 'quiet.py', 'def quiet():\n    return 1\n');
      expect(git(checkout.root, ['diff', '--name-only']).trim()).toBe(editIndexedFile ? 'quiet.py' : '');
      expect(git(checkout.root, ['check-ignore', 'tsconfig.json']).trim()).toBe('tsconfig.json');

      for (const target of ['alt', 'third', 'src']) {
        if (target === 'src') fs.unlinkSync(path.join(checkout.root, 'tsconfig.json'));
        else write(checkout.root, 'tsconfig.json', JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@/*': [`${target}/*`] } },
        }));
        const measured = await observeSync(checkout);
        if (measured.outcome.kind === 'refused') throw measured.outcome.error;
        expect(measured.outcome.generation).toBe(generation);
        // Deleting tsconfig.json with no indexed edit restores every base input: the sync
        // publishes the base again and needs no replay, as a full revert does.
        const restored = !editIndexedFile && target === 'src';
        expect(measured.runs).toHaveLength(restored ? 0 : 1);
        if (!restored) {
          const { result, discoveredChanges } = measured.runs[0]!;
          expect(discoveredChanges).toEqual(editIndexedFile && target === 'alt' ? ['quiet.py'] : []);
          const execution = dependencyExecution(result);
          expect(execution, JSON.stringify(execution ?? result.replayWork.sparsePublicationFallback))
            .toMatchObject({ route: 'keyed', donorBytes: 0 });
          expect(execution!.producerVisits).toBeGreaterThan(0);
          expect(execution!.postingReads).toBeGreaterThan(0);
          expect(result.replayWork.rawReferencePopulation).toBeGreaterThan(execution!.exactAttempts);
          expect(result.publication?.kind).toBe('patched');
          expect(new Set(measured.attempts.map(({ path }) => path))).toEqual(new Set(['entry.ts']));
          expect(new Set(measured.attempts.map(({ kind }) => kind))).toEqual(new Set(['imports', 'calls']));
        } else {
          expect(measured.attempts).toEqual([]);
        }
        const latest = openPublished(checkout, generation);
        try {
          expect(targets(latest.getDb())).toEqual(expected(target));
          await expectFresh(checkout.root, directory, latest.getDb(), undefined, []);
          if (target === 'alt') firstOverlay = latest;
        } finally { if (latest !== firstOverlay) latest.close(); }
        fs.unlinkSync(getDatabasePath(checkout.root));
        expect(targets(held.getDb())).toEqual(expected('src'));
        expect(targets(firstOverlay!.getDb())).toEqual(expected('alt'));
      }
      if (!editIndexedFile) {
        write(checkout.root, 'tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["alt/*"]}}}');
        vi.stubEnv('CODEGRAPH_HARNESS_FAULT', '{}');
        const hook = Symbol.for('codegraph.harness.verification-window');
        const hooks = globalThis as Record<symbol, unknown>;
        const previousHook = hooks[hook];
        hooks[hook] = ({ window, edge }: { window: string; edge: string }) => {
          if (window === 'late-revalidation' && edge === 'start') {
            write(checkout.root, 'tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["third/*"]}}}');
          }
        };
        try {
          const raced = await observeSync(checkout);
          expect(dependencyExecution(raced.runs[0]!.result)).toMatchObject({ route: 'keyed' });
          expect(raced.outcome).toMatchObject({ kind: 'refused', error: {
            state: 'needs-rebase', detail: 'input readText tsconfig.json',
          } });
          const { connection, status } = openSharedIndex(checkout);
          connection?.close();
          expect(status.state).toBe('needs-rebase');
          expect(targets(firstOverlay!.getDb())).toEqual(expected('alt'));
        } finally {
          hooks[hook] = previousHook;
          vi.stubEnv('CODEGRAPH_HARNESS_FAULT', undefined);
        }
      }
    } finally { firstOverlay?.close(); held.close(); }
  },
  60_000,
);

test.runIf(process.platform === 'linux')('repairs a deleted reader of an ignored tsconfig by exact replay', async () => {
  const { checkout, generation, directory, base } = await fixture(0, false, {
    '.gitignore': '/tsconfig.json\n',
    'entry.ts': 'import { pick } from "@/pick";\nexport function entry() { return pick(); }\n',
    'alt/pick.ts': 'export function pick() { return 1; }\n',
    'src/pick.ts': 'export function pick() { return 2; }\n',
  }, 'clean');
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const { db } = createDatabase(base);
    try {
      const key = JSON.stringify(['kind', 'tsconfig.json', 'resolver']);
      const readers = db.prepare(`SELECT p.producer FROM resolution_dependency_posting p
        JOIN raw_unresolved_refs r ON r.id = p.producer
        WHERE p.kind = 'input-operation' AND p.key = ? AND r.file_path = 'entry.ts' AND r.reference_kind = 'calls'`)
        .all(key);
      expect(readers).toHaveLength(1);
      expect(db.prepare('SELECT version FROM resolution_dependency_seal').get()).toEqual({ version: 1 });
      expect(db.prepare(`DELETE FROM resolution_dependency_posting
        WHERE kind = 'input-operation' AND key = ? AND producer = ?`).run(key, readers[0]!.producer).changes).toBe(1);
      expect(db.prepare('SELECT version FROM resolution_dependency_seal').get()).toBeUndefined();
      expect(db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode).toBe('delete');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }

  write(checkout.root, 'tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["alt/*"]}}}');
  const measured = await observeSync(checkout);
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  expect(measured.outcome.generation).toBe(generation);
  expect(measured.runs).toHaveLength(1);
  expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({
    route: 'fallback', reason: 'damaged-dependency-receipt',
  });
  const latest = openPublished(checkout, generation);
  try {
    expect(latest.getDb().prepare(`SELECT target.file_path AS path FROM edges e
      JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
      WHERE source.file_path = 'entry.ts' AND e.kind = 'calls'`).all()).toEqual([{ path: 'alt/pick.ts' }]);
    await expectFresh(checkout.root, directory, latest.getDb(), undefined, []);
  } finally { latest.close(); }
}, 60_000);

test.runIf(process.platform === 'linux')('replaces the raw payload in an existing occurrence slot across two publications', async () => {
  const { checkout, generation, directory } = await fixture(4, false, {
    [providerPath]: `${provider}\ndef alternate_action():\n    return 2\n`,
  });
  const held = openPublished(checkout, generation);
  try {
    const raw = held.getDb().prepare(`SELECT reference_name AS name, line, col FROM base.raw_unresolved_refs
      WHERE file_path = ? AND reference_kind = 'calls'`).all(readerPath);
    expect(raw).toEqual([{ name: callName, line: 4, col: 11 }]);
    for (const name of ['existing_action', 'alternate_action']) {
      const referenceName = `changing_provider.${name}`;
      write(checkout.root, readerPath, reader.replace(callName, referenceName));
      const actualPhases = fs.mkdtempSync(path.join(directory, 'changed-slot-phases-'));
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
      const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
      if (measured.outcome.kind === 'refused') throw measured.outcome.error;
      const latest = openPublished(checkout, generation);
      try {
        await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, [
          { name, path: providerPath, kind: 'function' },
        ]);
        expect(measured.runs).toHaveLength(1);
        const { result } = measured.runs[0]!;
        const execution = dependencyExecution(result);
        expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
        expect(execution!.exactAttempts).toBeGreaterThan(0);
        expect(result.publication?.work.clone).toBe('in-place');
        const occurrence = latest.getDb().prepare(`SELECT raw.reference_name AS name, raw.line, raw.col, p.outcome
          FROM main.raw_unresolved_refs raw LEFT JOIN main.resolution_reference_producers p ON p.raw_id = raw.id
          WHERE raw.file_path = ? AND raw.reference_kind = 'calls'`).all(readerPath);
        expect(occurrence).toEqual([{ name: referenceName, line: 4, col: 11, outcome: 'resolved' }]);
      } finally {
        latest.close();
        fs.unlinkSync(getDatabasePath(checkout.root));
      }
      expect(readerFailures(held.getDb())).toEqual([{ name: callName, status: 'failed' }]);
    }
  } finally { held.close(); }
});

test.runIf(process.platform === 'linux').each(['established', 'clean'] as const)(
  'retargets Ruby parameter flow in keyed replay and restores it on revert (%s predecessor)', async predecessor => {
  const { checkout, generation, directory } = await fixture(4, false, {
    'lib/reference.rb': `class Reference
  def add_to(table)
    table.column(:a)
  end
end
`,
    'lib/tables.rb': `class TableDefinition
  def references(name)
    Reference.new.add_to(self)
  end

  def column(name)
    name
  end
end
`,
    'lib/guess.rb': `class Table
  def column(name)
    name
  end
end
`,
    'lib/mention.rb': "NOTE = 'add_to'\n",
  }, predecessor);
  const targets = (db: SqliteDatabase) => db.prepare(`SELECT target.qualified_name AS name FROM edges e
    JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
    WHERE e.kind = 'calls' AND source.qualified_name = 'Reference::add_to'`).all();
  const previous = openPublished(checkout, generation);
  try {
    expect(targets(previous.getDb())).toEqual([{ name: 'Table::column' }]);
    for (const [source, target] of [
      ["NOTE = 'unrelated'\n", 'TableDefinition::column'],
      ["NOTE = 'still_unrelated'\n", 'TableDefinition::column'],
      ["NOTE = 'add_to'\n", 'Table::column'],
    ] as const) {
      write(checkout.root, 'lib/mention.rb', source);
      // Keep a separate delta so the clean-base arm exercises a keyed revert of the Ruby file.
      if (source.includes('still_unrelated')) write(checkout.root, 'background0.go',
        'package background\nfunc background0() { unrelatedTarget0() }\n// Keep the overlay open.\n');
      const actualPhases = fs.mkdtempSync(path.join(directory, 'ruby-flow-phases-'));
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
      const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
      if (measured.outcome.kind === 'refused') throw measured.outcome.error;
      expect(measured.runs).toHaveLength(1);
      const { result } = measured.runs[0]!;
      const execution = dependencyExecution(result);
      expect(execution, JSON.stringify(execution)).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(result.publication?.kind).toBe('patched');
      if (!source.includes('still_unrelated')) {
        expect(result.publication?.work.tables.edges?.written).toBeGreaterThan(0);
        expect(measured.attempts).toEqual([]);
      }
      const latest = openPublished(checkout, generation);
      try {
        expect(targets(latest.getDb())).toEqual([{ name: target }]);
        await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, []);
      } finally {
        latest.close();
        fs.rmSync(getDatabasePath(checkout.root), { force: true });
      }
      expect(targets(previous.getDb())).toEqual([{ name: 'Table::column' }]);
    }
    if (predecessor === 'established') {
      write(checkout.root, 'lib/mention.rb', `class Job
  include Sidekiq::Job
  def perform
  end
end
class Scheduler
  def enqueue
    Job.perform_async
  end
end
`);
      const measured = await observeSync(checkout);
      if (measured.outcome.kind === 'refused') throw measured.outcome.error;
      expect(dependencyExecution(measured.runs.at(-1)!.result)).toMatchObject({
        route: 'fallback', reason: 'unproved-synthesis-passes: sidekiqEdges',
      });
      const latest = openPublished(checkout, generation);
      try {
        expect(latest.getDb().prepare(`SELECT s.qualified_name AS source, t.qualified_name AS target FROM edges e
          JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
          WHERE json_extract(e.metadata, '$.synthesizedBy') = 'sidekiq-dispatch'`).all())
          .toEqual([{ source: 'Scheduler::enqueue', target: 'Job::perform' }]);
      } finally { latest.close(); }
    }
  } finally { previous.close(); }
}, 90_000);

const RUBY_FLOW_FILES = {
  'lib/reference.rb': `class Reference
  def add_to(table)
    table.column(:a)
  end
end
`,
  'lib/tables.rb': `class TableDefinition
  def references(name)
    Reference.new.add_to(self)
  end

  def column(name)
    name
  end
end
`,
  'lib/guess.rb': `class Table
  def column(name)
    name
  end
end
`,
  'lib/mention.rb': "NOTE = 'add_to'\n",
};

// Repair plan D2 (ruling 191 item 4): exact replay is a §5 rebuild, so it seals keyed receipts in a
// checkout with a Ruby file too, and the next edit is keyed.
test.runIf(process.platform === 'linux')('keys the next Ruby flow edit after an exact replay and keeps the overlay on an unchanged sync', async () => {
  const runs: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const forced = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, forceExactReplay: true, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  const { checkout, generation, directory } = await fixture(4, false, RUBY_FLOW_FILES, 'clean',
    root => {
      write(root, 'lib/mention.rb', "NOTE = 'unrelated'\n");
      // A second dirty file keeps a delta when the Ruby file returns to the base's text.
      write(root, 'background0.go', 'package background\nfunc background0() { unrelatedTarget0() }\n// Keep the overlay open.\n');
    }).finally(() => forced.mockRestore());
  expect(runs).toHaveLength(1);
  const initial = dependencyExecution(runs[0]!);
  expect(initial, JSON.stringify(initial)).toMatchObject({ route: 'fallback' });
  expect(initial!.exactAttempts).toBeGreaterThan(0);
  expect(runs[0]!.publication).toBeUndefined();
  const targets = (db: SqliteDatabase) => db.prepare(`SELECT target.qualified_name AS name FROM edges e
    JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
    WHERE e.kind = 'calls' AND source.qualified_name = 'Reference::add_to'`).all();
  const exact = openPublished(checkout, generation);
  try { expect(targets(exact.getDb())).toEqual([{ name: 'TableDefinition::column' }]); }
  finally { exact.close(); }
  for (const [source, target] of [
    ["NOTE = 'add_to'\n", 'Table::column'],
    ["NOTE = 'unrelated'\n", 'TableDefinition::column'],
  ] as const) {
    write(checkout.root, 'lib/mention.rb', source);
    const actualPhases = fs.mkdtempSync(path.join(directory, 'ruby-exact-phases-'));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.runs).toHaveLength(1);
    const { result } = measured.runs[0]!;
    const execution = dependencyExecution(result);
    expect(execution, JSON.stringify(execution)).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(result.publication?.kind).toBe('patched');
    const latest = openPublished(checkout, generation);
    try {
      expect(targets(latest.getDb())).toEqual([{ name: target }]);
      await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, []);
    } finally {
      latest.close();
      fs.rmSync(getDatabasePath(checkout.root), { force: true });
    }
  }
  // An unchanged sync keeps the overlay: no replay and no resolution.
  const before = fs.statSync(overlayPath(checkout), { bigint: true });
  const unchanged = await observeSync(checkout);
  if (unchanged.outcome.kind === 'refused') throw unchanged.outcome.error;
  expect(unchanged.runs).toHaveLength(0);
  expect(unchanged.attempts).toEqual([]);
  const after = fs.statSync(overlayPath(checkout), { bigint: true });
  expect({ ino: after.ino, mtime: after.mtimeNs }).toEqual({ ino: before.ino, mtime: before.mtimeNs });
}, 90_000);

function deleteEmptyPosting(base: string): void {
  const fileMode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, fileMode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      expect(db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?`)
        .get('resolution_dependency_posting'), 'published base must contain the dependency posting receipt').toBeDefined();
      const key = JSON.stringify([providerPath, targetName]);
      const posting = db.prepare(`SELECT p.producer FROM resolution_dependency_posting p
        JOIN raw_unresolved_refs r ON r.id = p.producer
        WHERE p.kind = 'export-name' AND p.key = ? AND p.empty = 1
          AND r.file_path = ? AND r.reference_kind = 'calls' AND r.reference_name = ?`);
      const matches = posting.all(key, readerPath, callName);
      expect(matches, 'the unchanged Python call must have one observed empty export lookup').toHaveLength(1);
      const deleted = db.prepare(`DELETE FROM resolution_dependency_posting
        WHERE kind = 'export-name' AND key = ? AND producer = ? AND empty = 1`).run(key, matches[0]!.producer);
      expect(deleted.changes).toBe(1);
      expect(posting.all(key, readerPath, callName)).toEqual([]);
      expect(db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode).toBe('delete');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, fileMode); }
}

test.runIf(process.platform === 'linux').each([
  { view: 'the default view', mockless: false },
  { view: 'a view that hides manual mocks', mockless: true },
])('Python dependency execution handles a deleted empty lookup posting in $view', async ({ mockless }) => {
  const { checkout, generation, directory, base } = await fixture(4, mockless);
  deleteEmptyPosting(base);
  write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
  const measured = await observeSync(checkout);
  if (measured.outcome.kind === 'refused') {
    expect(measured.outcome.error).toBeInstanceOf(SharedIndexError);
    expect(measured.outcome.error).toMatchObject({ state: 'needs-rebase' });
    const { graph, status } = CodeGraph.openShared(checkout);
    graph?.close();
    expect(graph).toBeNull();
    expect(status).toMatchObject({ state: 'needs-rebase', generation, refusal: expect.stringMatching(/\S/) });
    return;
  }
  expect(measured.outcome.generation).toBe(generation);
  const result = measured.runs.at(-1)?.result;
  expect(result, 'an explicit exact fallback must publish a replay receipt').toBeDefined();
  // A base whose sealed dependency postings were changed is damaged (ruling 136 section 5): the sync rebuilds
  // from the base and names that reason, never another fallback.
  expect(dependencyExecution(result!)).toMatchObject({ route: 'fallback', reason: 'damaged-dependency-receipt' });
  expect(measured.attempts).toContainEqual({ path: readerPath, name: callName, kind: 'calls' });
  const latest = openPublished(checkout, generation);
  const worker = CodeGraph.openSync(checkout.root, { readOnly: true });
  try {
    expect(workerCalls(worker)).toEqual(expectedCall);
    expect(readerFailures(latest.getDb())).toEqual([]);
    await expectFresh(checkout.root, directory, latest.getDb());
  } finally { worker.close(); latest.close(); }
});


// ---- Resolver inputs: detection, readers gone, first init (review of the resolver-inputs port, B3RevRI2) ----
const rev2Alias = {
  '.gitignore': '/tsconfig.json\n',
  'entry.ts': 'import { pick } from "@/pick";\nexport function entry() { return pick(); }\n',
  'alt/pick.ts': 'export function pick() { return 1; }\n',
  'src/pick.ts': 'export function pick() { return 2; }\n',
};
const rev2AliasConfig = (target: string) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': [`${target}/*`] } } });
const rev2Calls = (db: SqliteDatabase) => db.prepare(`SELECT target.file_path AS path FROM edges e
  JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
  WHERE source.file_path = 'entry.ts' AND e.kind = 'calls'`).all();

async function rev2Sync(label: string, checkout: SharedCheckout, generation: string) {
  // Dynamic imports keep the file's import block untouched, so this block applies at the port and at the base.
  const { readManifest } = await import('../src/shared/store');
  const { classifyInheritedInputChanges } = await import('../src/shared/replay-dependency-selection');
  const changes = classifyInheritedInputChanges(checkout.root, readManifest(checkout.repoDir, generation).resolutionInputs);
  const measured = await observeSync(checkout);
  const routes = measured.runs.map(run => dependencyExecution(run.result) ?? null);
  const error = measured.outcome.kind === 'refused' ? measured.outcome.error as Error : undefined;
  const summary = JSON.stringify({
    outcome: error ? `${error.name}: ${error.message}` : 'ready', routes,
    changedDetection: changes.changedDetectionOperations, changedResolver: changes.changedOperations,
  });
  console.log(`REV2 ${label} ${summary}`);
  return { measured, routes, summary, error };
}

test.runIf(process.platform === 'linux')('rev2 detect: adding main.py that names no framework stays keyed', async () => {
  const { checkout, generation, directory } = await fixture(0, false, { 'quiet.py': 'def quiet():\n    return 0\n' }, 'clean');
  write(checkout.root, 'main.py', 'def main():\n    return 0\n');
  const { routes, summary, error } = await rev2Sync('add-main', checkout, generation);
  if (error) throw new Error(`the sync refused: ${summary}`);
  expect(routes, summary).toEqual([expect.objectContaining({ route: 'keyed' })]);
  const latest = openPublished(checkout, generation);
  try { await expectFresh(checkout.root, directory, latest.getDb(), undefined, []); } finally { latest.close(); }
}, 60_000);

test.runIf(process.platform === 'linux')('rev2 detect: deleting a tracked main.py stays keyed', async () => {
  const { checkout, generation, directory } = await fixture(0, false, {
    'quiet.py': 'def quiet():\n    return 0\n', 'main.py': 'def main():\n    return 0\n',
  }, 'clean');
  fs.unlinkSync(path.join(checkout.root, 'main.py'));
  const { routes, summary, error } = await rev2Sync('delete-main', checkout, generation);
  if (error) throw new Error(`the sync refused: ${summary}`);
  expect(routes, summary).toEqual([expect.objectContaining({ route: 'keyed' })]);
  const latest = openPublished(checkout, generation);
  try { await expectFresh(checkout.root, directory, latest.getDb(), undefined, []); } finally { latest.close(); }
}, 60_000);

test.runIf(process.platform === 'linux')('rev2 detect: an ignored requirements.txt with no source edit does not refuse', async () => {
  const { checkout, generation, directory } = await fixture(0, false, {
    '.gitignore': '/requirements.txt\n', 'quiet.py': 'def quiet():\n    return 0\n',
  }, 'clean');
  write(checkout.root, 'requirements.txt', 'requests\n');
  expect(git(checkout.root, ['status', '--porcelain']).trim()).toBe('');
  const { measured, summary, error } = await rev2Sync('ignored-requirements', checkout, generation);
  if (error) throw new Error(`the sync refused: ${summary}`);
  expect(measured.runs.length, summary).toBeLessThanOrEqual(1);
  for (const run of measured.runs) expect(dependencyExecution(run.result), summary).toMatchObject({ route: 'keyed' });
  const latest = openPublished(checkout, generation);
  try { await expectFresh(checkout.root, directory, latest.getDb(), undefined, []); } finally { latest.close(); }
}, 60_000);

test.runIf(process.platform === 'linux')('rev2 reader gone: a tsconfig change after its only reader stops importing stays keyed', async () => {
  const { checkout, generation, directory } = await fixture(0, false, rev2Alias, 'clean');
  write(checkout.root, 'entry.ts', 'export function entry() { return 0; }\n');
  const first = await rev2Sync('reader-gone-1', checkout, generation);
  if (first.error) throw new Error(`the first sync refused: ${first.summary}`);
  expect(first.routes, first.summary).toEqual([expect.objectContaining({ route: 'keyed' })]);
  write(checkout.root, 'tsconfig.json', rev2AliasConfig('alt'));
  const second = await rev2Sync('reader-gone-2', checkout, generation);
  if (second.error) throw new Error(`the second sync refused: ${second.summary}`);
  expect(second.measured.runs.length, second.summary).toBeLessThanOrEqual(1);
  for (const run of second.measured.runs) expect(dependencyExecution(run.result), second.summary).toMatchObject({ route: 'keyed' });
  const latest = openPublished(checkout, generation);
  try { await expectFresh(checkout.root, directory, latest.getDb(), undefined, []); } finally { latest.close(); }
}, 60_000);

test.runIf(process.platform === 'linux')('rev2 init: a first init whose ignored tsconfig differs from the base stays keyed', async () => {
  const runs: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  let made: Awaited<ReturnType<typeof fixture>>;
  try {
    made = await fixture(0, false, rev2Alias, 'clean', root => { write(root, 'tsconfig.json', rev2AliasConfig('alt')); });
  } finally { observed.mockRestore(); }
  const routes = runs.map(run => dependencyExecution(run) ?? null);
  console.log(`REV2 init ${JSON.stringify(routes)}`);
  expect(routes, JSON.stringify(routes)).toEqual([expect.objectContaining({ route: 'keyed' })]);
  const latest = openPublished(made.checkout, made.generation);
  try {
    expect(rev2Calls(latest.getDb())).toEqual([{ path: 'alt/pick.ts' }]);
    await expectFresh(made.checkout.root, made.directory, latest.getDb(), undefined, []);
  } finally { latest.close(); }
}, 60_000);

// A real framework change (FastAPI arrives with main.py): the sync detects again and must equal a
// fresh index, on the keyed route or a typed one; under strict mode an edit-shape exit throws.
// routes.py is unchanged, and FastAPI's extraction gives it a route only once FastAPI is detected.
test.runIf(process.platform === 'linux')('rev2 detect control: adding main.py with a FastAPI app equals a fresh index', async () => {
  const { checkout, generation, directory } = await fixture(0, false, {
    'quiet.py': 'def quiet():\n    return 0\n',
    'routes.py': 'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.get("/items")\ndef items():\n    return []\n',
  }, 'clean');
  write(checkout.root, 'main.py', 'from fastapi import FastAPI\n\napp = FastAPI()\n\n@app.get("/health")\ndef health():\n    return 1\n');
  const { summary, error } = await rev2Sync('add-fastapi', checkout, generation);
  if (error) throw new Error(`the sync refused: ${summary}`);
  const latest = openPublished(checkout, generation);
  try {
    expect(latest.getDb().prepare("SELECT 1 FROM nodes WHERE file_path = 'routes.py' AND kind = 'route'").all(), summary).not.toEqual([]);
    await expectFresh(checkout.root, directory, latest.getDb(), undefined, []);
  } finally { latest.close(); }
}, 60_000);

// M2, the outside-path half: a resolver input outside the checkout changes with no source edit.
// tsconfig.json extends ../outside.json, which neither the base's clone nor the checkout has until
// it is written after the first init; its `input-operation` key selects its reader, as a change
// inside the checkout does, so the sync stays keyed.
test.runIf(process.platform === 'linux')('detinput: an outside resolver input that changes with no source edit stays keyed', async () => {
  const { checkout, generation, directory } = await fixture(0, false, {
    'entry.ts': rev2Alias['entry.ts'], 'alt/pick.ts': rev2Alias['alt/pick.ts'], 'src/pick.ts': rev2Alias['src/pick.ts'],
    'tsconfig.json': JSON.stringify({ extends: '../outside.json', compilerOptions: { baseUrl: '.' } }),
  }, 'clean');
  write(checkout.root, '../outside.json', JSON.stringify({ compilerOptions: { paths: { '@/*': ['alt/*'] } } }));
  expect(git(checkout.root, ['status', '--porcelain']).trim()).toBe('');
  const { measured, summary, error } = await rev2Sync('outside-input', checkout, generation);
  if (error) throw new Error(`the sync refused: ${summary}`);
  expect(measured.runs.length, summary).toBe(1);
  expect(dependencyExecution(measured.runs[0]!.result), summary).toMatchObject({ route: 'keyed' });
  const latest = openPublished(checkout, generation);
  try {
    expect(rev2Calls(latest.getDb())).toEqual([{ path: 'alt/pick.ts' }]);
    await expectFresh(checkout.root, directory, latest.getDb(), undefined, []);
  } finally { latest.close(); }
}, 60_000);

// App gating (ExtractionOrchestrator.frameworksForFile): Next's extraction runs on a file only when
// the nearest package.json that names a gated framework declares next. A manifest edit can change
// that answer for files it does not touch, with no framework entering or leaving the set.
const detRoutes = (db: SqliteDatabase) => db.prepare(`SELECT file_path AS path, name FROM nodes
  WHERE kind = 'route' ORDER BY file_path, name`).all();

// What a publication records about its frameworks (CodeGraph.stampFullExtraction): a fresh index of
// the same tree writes every one of these keys, so the published overlay must carry each with the
// fresh index's value (a key only the overlay carries, or a stale gate, fails).
const detRecordKeys = ['app_gated_frameworks_at_index', 'frameworks_at_index', 'resolver_frameworks_at_index'] as const;
const detRecorded = (db: SqliteDatabase) => Object.fromEntries(detRecordKeys.map(key =>
  [key, db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(key)?.value ?? null]));

// Parity with a fresh index of the checkout as it is now, built in a copy so that a test can ask it
// after each of several syncs; the recorded framework keys are compared too.
async function detExpectFresh(label: string, checkout: SharedCheckout, directory: string, published: SqliteDatabase) {
  const fresh = path.join(directory, `fresh-${label}`);
  fs.cpSync(checkout.root, fresh, { recursive: true, filter: source => path.basename(source) !== '.codegraph' });
  await expectFresh(fresh, directory, published, undefined, []);
  const oracle = createDatabase(getDatabasePath(fresh), { readOnly: true }).db;
  try {
    const expected = detRecorded(oracle);
    expect(expected.app_gated_frameworks_at_index, `${label}: a fresh index records the app gate`).not.toBeNull();
    expect(detRecorded(published), `${label}: recorded frameworks against a fresh index`).toEqual(expected);
  } finally { oracle.close(); }
}

async function detSyncKeyed(label: string, checkout: SharedCheckout, generation: string, directory: string) {
  const { measured, summary, error } = await rev2Sync(label, checkout, generation);
  if (error) throw new Error(`the sync refused: ${summary}`);
  expect(measured.runs.length, summary).toBe(1);
  expect(dependencyExecution(measured.runs[0]!.result), summary).toMatchObject({ route: 'keyed' });
  const latest = openPublished(checkout, generation);
  try {
    const routes = detRoutes(latest.getDb());
    await detExpectFresh(label, checkout, directory, latest.getDb());
    return routes;
  } finally { latest.close(); }
}

// Synthesis passes that post no scoped reads yet leave the keyed route before the selection runs
// (repair plan D6, c3). A row that checks the selection turns them off for its own run, as
// shared-framework-replay.test.ts does; the fresh index it is compared with runs without them too.
function detPassesOff(names: readonly string[]): () => void {
  const restores = names.map(name => {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    return () => { pass.gate = gate; };
  });
  return () => { for (const restore of restores) restore(); };
}

// Both apps are in Elysia's gate before and after (apps/api declares elysia); only apps/other's
// answer changes, with no framework entering or leaving the set.
const detElysia = (path: string) => `import { Elysia } from 'elysia';\n\nexport const app = new Elysia().get('${path}', () => 1);\n`;
test.runIf(process.platform === 'linux')('detinput: a package.json that starts declaring elysia re-extracts its app and stays keyed', async () => {
  const { checkout, generation, directory } = await fixture(0, false, {
    'apps/api/package.json': JSON.stringify({ name: 'api', dependencies: { elysia: '1.0.0' } }),
    'apps/api/server.ts': detElysia('/a'),
    'apps/other/package.json': JSON.stringify({ name: 'other' }),
    'apps/other/server.ts': detElysia('/b'),
  }, 'clean');
  const before = openPublished(checkout, generation);
  try { expect(detRoutes(before.getDb()).map(({ path }) => path), 'the base gates Elysia to apps/api').toEqual(['apps/api/server.ts']); }
  finally { before.close(); }
  write(checkout.root, 'apps/other/package.json', JSON.stringify({ name: 'other', dependencies: { elysia: '1.0.0' } }));
  const routes = await detSyncKeyed('gate-app', checkout, generation, directory);
  expect(routes.map(({ path }) => path)).toEqual(['apps/api/server.ts', 'apps/other/server.ts']);
}, 60_000);

// The gate itself: with no manifest naming nuxt, nuxt.config.ts detects Nuxt and every page is its
// app's. A new apps/site/package.json that declares nuxt gates Nuxt, so the root page, outside that
// directory, loses its route although nothing under its directory changed.
const detVuePage = '<template>\n  <div />\n</template>\n';
// Removing that manifest again takes Nuxt out of the gate: the next sync reads the gate the prior
// overlay recorded (app_gated_frameworks_at_index), and the root page gets its route back. The Vue
// synthesis passes are off (c3's exits, before the selection at b3). So is angularTemplateEdges: its
// gate (dependsOn, package-deps.ts) reads apps/site/package.json's existence through the memo that
// detection warms, with no producer, so the base posts that read unowned (review M-a) until c3's
// pass capture (D6) gives the pass an owner.
test.runIf(process.platform === 'linux')('detinput: a manifest that gates nuxt, then stops, re-extracts pages outside its directory and stays keyed', async () => {
  const restore = detPassesOff(['vueEdges', 'vueRouterLinkEdges', 'angularTemplateEdges']);
  onTestFinished(restore);
  const { checkout, generation, directory } = await fixture(0, false, {
    'nuxt.config.ts': 'export default {};\n',
    'pages/index.vue': detVuePage,
    'apps/site/pages/about.vue': detVuePage,
  }, 'clean');
  const before = openPublished(checkout, generation);
  let routesBefore: string[];
  try { routesBefore = detRoutes(before.getDb()).map(({ path }) => path); } finally { before.close(); }
  expect(routesBefore, 'the base runs Nuxt on every page').toEqual(['apps/site/pages/about.vue', 'pages/index.vue']);
  // kept.py stays changed in both syncs, so the second one does not return the checkout to the base.
  write(checkout.root, 'kept.py', 'def kept():\n    return 1\n');
  write(checkout.root, 'apps/site/package.json', JSON.stringify({ name: 'site', dependencies: { nuxt: '3.0.0' } }));
  const routes = await detSyncKeyed('gate-set', checkout, generation, directory);
  expect(routes.map(({ path }) => path)).toEqual(['apps/site/pages/about.vue']);
  fs.unlinkSync(path.join(checkout.root, 'apps/site/package.json'));
  const after = await detSyncKeyed('gate-unset', checkout, generation, directory);
  expect(after.map(({ path }) => path)).toEqual(['apps/site/pages/about.vue', 'pages/index.vue']);
}, 120_000);

// A framework with no `extract` enters the set with no manifest change: swift-objc-bridge is detected
// once the project has Swift and Objective-C sources. Caller.m is unchanged; only its posting of
// ('framework-set', 'objc') selects its call, which the bridge then resolves to Thing.swift's @objc method.
const detCallTargets = (db: SqliteDatabase, file: string) => db.prepare(`SELECT target.file_path AS path, target.name AS name
  FROM edges e JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
  WHERE source.file_path = ? AND e.kind = 'calls' ORDER BY path, name`).all(file);

async function detBridgeEnters(): Promise<void> {
  const { checkout, generation, directory } = await fixture(0, false, {
    'Caller.m': '#import <Foundation/Foundation.h>\n\n@interface Caller : NSObject\n@end\n\n@implementation Caller\n' +
      '- (void)run:(id)thing {\n    [thing fooWithBar:42];\n}\n@end\n',
  }, 'clean');
  write(checkout.root, 'Thing.swift', 'import Foundation\n\nclass Thing: NSObject {\n    @objc func foo(bar: Int) {}\n}\n');
  const { measured, summary, error } = await rev2Sync('bridge-enters', checkout, generation);
  if (error) throw new Error(`the sync refused: ${summary}`);
  expect(measured.runs.length, summary).toBe(1);
  expect(dependencyExecution(measured.runs[0]!.result), summary).toMatchObject({ route: 'keyed' });
  const latest = openPublished(checkout, generation);
  try {
    expect(detCallTargets(latest.getDb(), 'Caller.m')).toContainEqual({ path: 'Thing.swift', name: 'foo' });
    await detExpectFresh('bridge-enters', checkout, directory, latest.getDb());
  } finally { latest.close(); }
}

test.runIf(process.platform === 'linux')('detinput: a resolver-only framework that enters the set with no manifest change stays keyed', async () => {
  await detBridgeEnters();
}, 60_000);

test.runIf(process.platform === 'linux')('detinput: a resolver-only framework that enters the set with no manifest change stays keyed (closure synthesis off)', async () => {
  const restore = detPassesOff(['closureCollEdges']);
  try { await detBridgeEnters(); } finally { restore(); }
}, 60_000);

// A resolver-only framework enters and then leaves the set while the reader and its target never
// change. The second sync's set equals the base's, so only the selection's ('framework-set',
// language) key computed against the prior overlay's recorded set (replay-dependency-selection.ts,
// `recordedResolverFrameworks`) re-resolves the reader; against the base's set it would keep the
// first sync's answer.
async function detResolverOnlyEntersLeaves(label: string, options: {
  files: Record<string, string>; toggle: string; toggleSource: string; reader: string; target: { path: string; name: string };
  targetWith: boolean; passesOff: readonly string[];
}): Promise<void> {
  const restore = detPassesOff(options.passesOff);
  try {
    const { checkout, generation, directory } = await fixture(0, false, options.files, 'clean');
    const answer = () => {
      const latest = openPublished(checkout, generation);
      try { return detCallTargets(latest.getDb(), options.reader).some(({ path, name }) => path === options.target.path && name === options.target.name); }
      finally { latest.close(); }
    };
    expect(answer(), `${label}: the base's answer, without the framework`).toBe(!options.targetWith);
    const step = async (name: string, expectWith: boolean) => {
      const { measured, summary, error } = await rev2Sync(`${label}-${name}`, checkout, generation);
      if (error) throw new Error(`the ${name} sync refused: ${summary}`);
      expect(measured.runs.length, summary).toBe(1);
      expect(dependencyExecution(measured.runs[0]!.result), summary).toMatchObject({ route: 'keyed' });
      const latest = openPublished(checkout, generation);
      try { await detExpectFresh(`${label}-${name}`, checkout, directory, latest.getDb()); } finally { latest.close(); }
      expect(answer(), `${label}: the ${name} sync's answer`).toBe(expectWith === options.targetWith);
    };
    // kept.py stays changed in both syncs, so the second one does not return the checkout to the base.
    write(checkout.root, 'kept.py', 'def kept():\n    return 1\n');
    write(checkout.root, options.toggle, options.toggleSource);
    await step('enters', true);
    fs.unlinkSync(path.join(checkout.root, options.toggle));
    await step('leaves', false);
  } finally { restore(); }
}

// Vue is detected from a .vue file in the file list and has no `extract` for TypeScript. With it,
// `defineProps()` in the unchanged comp.ts is a compiler macro; without it the call resolves by name to
// the decoy in lib/macros.ts.
test.runIf(process.platform === 'linux')('detinput: a resolver-only framework enters and leaves the set, its reader follows (Vue macro)', async () => {
  await detResolverOnlyEntersLeaves('vue', {
    files: {
      'src/comp.ts': 'export function setup() {\n  return defineProps();\n}\n',
      'src/lib/macros.ts': 'export function defineProps(): number { return 1; }\n',
    },
    toggle: 'src/App.vue', toggleSource: '<template>\n  <div></div>\n</template>\n',
    reader: 'src/comp.ts', target: { path: 'src/lib/macros.ts', name: 'defineProps' }, targetWith: false,
    passesOff: ['vueEdges'],
  });
}, 120_000);

// Next.js app gating per directory, with c3's Next synthesis passes off (they leave the keyed route
// before the selection at b3).
const detPage = (name: string) => `export default function ${name}() {\n  return null;\n}\n`;
test.runIf(process.platform === 'linux')('detinput: a package.json that starts declaring next re-extracts its app and stays keyed (Next synthesis off)', async () => {
  const restore = detPassesOff(['nextLinkEdges', 'nextProxyEdges']);
  try {
    const { checkout, generation, directory } = await fixture(0, false, {
      'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { next: '14.0.0' } }),
      'apps/web/pages/index.tsx': detPage('Home'),
      'apps/other/package.json': JSON.stringify({ name: 'other' }),
      'apps/other/pages/about.tsx': detPage('About'),
    }, 'clean');
    const before = openPublished(checkout, generation);
    try { expect(detRoutes(before.getDb()).map(({ path }) => path), 'the base gates Next to apps/web').toEqual(['apps/web/pages/index.tsx']); }
    finally { before.close(); }
    write(checkout.root, 'apps/other/package.json', JSON.stringify({ name: 'other', dependencies: { next: '14.0.0' } }));
    const routes = await detSyncKeyed('gate-next', checkout, generation, directory);
    expect(routes.map(({ path }) => path)).toEqual(['apps/other/pages/about.tsx', 'apps/web/pages/index.tsx']);
  } finally { restore(); }
}, 60_000);

// The gate itself, with no framework entering or leaving the set: next.config.js detects Next with no
// manifest naming it, so every page is its app's. A new apps/web/package.json that declares next gates
// Next, so the root page, outside that directory, loses its route although nothing under its directory
// changed; removing the manifest again gives it back. Only the gate the prior overlay or the base
// recorded (app_gated_frameworks_at_index) shows the flip. The Next synthesis passes are off (c3).
test.runIf(process.platform === 'linux')('detinput: a manifest that gates next, then stops, re-extracts pages outside its directory and stays keyed (Next synthesis off)', async () => {
  const restore = detPassesOff(['nextLinkEdges', 'nextProxyEdges']);
  onTestFinished(restore);
  const { checkout, generation, directory } = await fixture(0, false, {
    'next.config.js': 'module.exports = {};\n',
    'pages/index.tsx': detPage('Home'),
    'apps/web/pages/about.tsx': detPage('About'),
  }, 'clean');
  const before = openPublished(checkout, generation);
  try { expect(detRoutes(before.getDb()).map(({ path }) => path), 'the base runs Next on every page').toEqual(['apps/web/pages/about.tsx', 'pages/index.tsx']); }
  finally { before.close(); }
  // kept.py stays changed in both syncs, so the second one does not return the checkout to the base.
  write(checkout.root, 'kept.py', 'def kept():\n    return 1\n');
  write(checkout.root, 'apps/web/package.json', JSON.stringify({ name: 'web', dependencies: { next: '14.0.0' } }));
  const gated = await detSyncKeyed('next-gate-set', checkout, generation, directory);
  expect(gated.map(({ path }) => path)).toEqual(['apps/web/pages/about.tsx']);
  fs.unlinkSync(path.join(checkout.root, 'apps/web/package.json'));
  const ungated = await detSyncKeyed('next-gate-unset', checkout, generation, directory);
  expect(ungated.map(({ path }) => path)).toEqual(['apps/web/pages/about.tsx', 'pages/index.tsx']);
}, 120_000);

// ---- Null resolver reads on the keyed route (b3: B3RevFix2 F2-M1 and F2-M2, B3RevDet M-a) ----
// A resolver read that answers null, a file over the source limit or an absent codegraph.json, is an input
// like any other: an edit that changes its answer reaches its readers on the keyed route, with parity with a
// fresh index of the checkout, and the next unchanged sync runs nothing. Each row's oracle is a fresh index.
const inputfixLimit = 4 * 1024 * 1024;
// 80 bytes a line, a comment in Python and in Ruby alike.
const inputfixFiller = (bytes: number) => `# ${'x'.repeat(77)}\n`.repeat(Math.ceil(bytes / 80));
const inputfixLarge = `NOTE = 'add_to'\n${inputfixFiller(inputfixLimit + 8192)}`;
const inputfixSmall = "NOTE = 'add_to'\n";
// The Ruby flow's definitions with no write of `add_to` (B3RevFix2's fixture): the flow reads every Ruby file.
const inputfixRubyFlow = {
  ...Object.fromEntries(Object.entries(RUBY_FLOW_FILES).filter(([file]) => file !== 'lib/mention.rb')),
  'lib/mention.rb': "NOTE = 'unrelated'\n",
};
let inputfixCopies = 0;

/** One sync: it proves every changed input operation, stays keyed, and publishes a fresh index's graph. */
async function inputfixSyncKeyed(label: string, checkout: SharedCheckout, generation: string, directory: string) {
  // Dynamic imports keep the file's import block untouched.
  const selection = await import('../src/shared/replay-dependency-selection');
  const seek = selection.seekChangedReferenceDependencies;
  const unproved: string[] = [];
  const spy = vi.spyOn(selection, 'seekChangedReferenceDependencies').mockImplementation((db, paths, hasPrior, options) =>
    seek(db, paths, hasPrior, { ...options, onUnprovedInputOperation: (reason, operation) => {
      unproved.push(`${reason} ${operation}`);
      options.onUnprovedInputOperation?.(reason, operation);
    } }));
  const { measured, summary, error } = await rev2Sync(label, checkout, generation).finally(() => spy.mockRestore());
  const outcome = error ? `${error.name}: ${error.message}`.slice(0, 1200) : 'ready';
  // A thrown message keeps the whole operation text in the report (an assertion diff cuts it).
  if (unproved.length || outcome !== 'ready') throw new Error(`${label}: not keyed: ${JSON.stringify({ unproved, outcome })}`);
  expect(measured.runs.length, summary).toBe(1);
  expect(dependencyExecution(measured.runs[0]!.result), summary).toMatchObject({ route: 'keyed' });
  const latest = openPublished(checkout, generation);
  try {
    const fresh = path.join(directory, `fresh-${label}-${++inputfixCopies}`);
    fs.cpSync(checkout.root, fresh, { recursive: true, filter: source => path.basename(source) !== '.codegraph' });
    await expectFresh(fresh, directory, latest.getDb(), undefined, []);
  } finally { latest.close(); }
}

/** The next sync of the same checkout keeps the overlay: no replay and no resolution. */
async function inputfixUnchanged(label: string, checkout: SharedCheckout) {
  const before = fs.statSync(overlayPath(checkout), { bigint: true });
  const unchanged = await observeSync(checkout);
  if (unchanged.outcome.kind === 'refused') throw unchanged.outcome.error;
  expect(unchanged.runs.map(run => dependencyExecution(run.result) ?? null), `${label}: the next unchanged sync replays`).toEqual([]);
  expect(unchanged.attempts, `${label}: the next unchanged sync resolves`).toEqual([]);
  const after = fs.statSync(overlayPath(checkout), { bigint: true });
  expect({ ino: after.ino, mtime: after.mtimeNs }, `${label}: the next unchanged sync rewrites the overlay`)
    .toEqual({ ino: before.ino, mtime: before.mtimeNs });
}

// F2-M1: the base stores lib/big.<ext> over the limit (no graph rows; a resolver reads it as null), and the
// sync shrinks it under the limit. Arm `.py`: no Ruby reader. Arm `.rb`: the Ruby flow reads it too.
test.runIf(process.platform === 'linux').each(['py', 'rb'] as const)(
  'inputfix shrink: a .%s file stored over the source limit that shrinks under it stays keyed with parity', async extension => {
    const file = `lib/big.${extension}`;
    const { checkout, generation, directory } = await fixture(4, false, { ...inputfixRubyFlow, [file]: inputfixLarge }, 'clean');
    write(checkout.root, file, inputfixSmall);
    await inputfixSyncKeyed(`shrink-${extension}`, checkout, generation, directory);
    await inputfixUnchanged(`shrink-${extension}`, checkout);
  }, 600_000);

// F2-M1, both directions on a keyed predecessor: the file grows over the limit (the overlay reads it as null),
// then shrinks back. kept.py stays changed, so the second sync does not return the checkout to the base.
test.runIf(process.platform === 'linux').each(['py', 'rb'] as const)(
  'inputfix grow: a .%s file that grows over the source limit and shrinks back stays keyed with parity', async extension => {
    const file = `lib/big.${extension}`;
    const { checkout, generation, directory } = await fixture(4, false, { ...inputfixRubyFlow, [file]: inputfixSmall }, 'clean');
    write(checkout.root, 'kept.py', 'def kept():\n    return 1\n');
    write(checkout.root, file, inputfixLarge);
    await inputfixSyncKeyed(`grow-${extension}`, checkout, generation, directory);
    await inputfixUnchanged(`grow-${extension}`, checkout);
    write(checkout.root, file, inputfixSmall);
    await inputfixSyncKeyed(`grow-back-${extension}`, checkout, generation, directory);
    await inputfixUnchanged(`grow-back-${extension}`, checkout);
  }, 600_000);

// F2-M2: codegraph.json maps `.cgx` to a language, so tools/tool.cgx is indexed and src/use.ts's import and
// call reach it. The sync adds the mapping (the file joins the index), changes the language it maps to (the
// file stays, in another language), or removes the mapping file (the file leaves the index).
const inputfixConfig = (language: string) => JSON.stringify({ extensions: { '.cgx': language } });
const inputfixConfigFiles = {
  'tools/tool.cgx': 'export function tool() {\n  return 1;\n}\n',
  'src/use.ts': "import { tool } from '../tools/tool.cgx';\n\nexport function use() {\n  return tool();\n}\n",
};
test.runIf(process.platform === 'linux').each(['added', 'changed', 'removed'] as const)(
  'inputfix config: a codegraph.json mapping %s in the sync stays keyed with parity', async arm => {
    const { checkout, generation, directory } = await fixture(0, false, {
      ...inputfixConfigFiles, ...(arm === 'added' ? {} : { 'codegraph.json': inputfixConfig('typescript') }),
    }, 'clean');
    if (arm === 'removed') fs.rmSync(path.join(checkout.root, 'codegraph.json'));
    else write(checkout.root, 'codegraph.json', inputfixConfig(arm === 'added' ? 'typescript' : 'javascript'));
    await inputfixSyncKeyed(`config-${arm}`, checkout, generation, directory);
    await inputfixUnchanged(`config-${arm}`, checkout);
  }, 120_000);

// B3RevDet M-a (ruling 190): framework detection reads package.json through the resolver's file cache, and
// manifestScope('src') reads it again through that cache, as the parent of src/package.json. Each reader of
// the `src` scope reads both files, so each posts both reads (the ignored manifest is read, not covered).
test.runIf(process.platform === 'linux')('inputfix memo: each reader of src/package.json posts its read of the package.json detection memoized', async () => {
  const { base } = await fixture(0, false, {
    '.gitignore': '/package.json\n',
    'package.json': JSON.stringify({ name: 'app', dependencies: { react: '18.0.0' } }),
    'src/util.ts': 'export function helper() {\n  return 1;\n}\n',
    'src/main.ts': "import { helper } from 'extlib';\n\nexport function run() {\n  return helper();\n}\n",
  }, 'clean');
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const readers = (file: string) => db.prepare(`SELECT producer FROM resolution_dependency_posting
      WHERE kind = 'input-operation' AND key = ? AND producer > 0 ORDER BY producer`)
      .all(JSON.stringify(['readText', file, 'resolver', inputfixLimit])).map(({ producer }) => producer as number);
    const nested = readers('src/package.json');
    expect(nested.length, 'the fixture has readers of src/package.json').toBeGreaterThan(0);
    const root = readers('package.json');
    expect({ nested, missing: nested.filter(producer => !root.includes(producer)) }).toEqual({ nested, missing: [] });
  } finally { db.close(); }
}, 60_000);
