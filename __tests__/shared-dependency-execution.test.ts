import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { expectCheckFailure } from '../scripts/shared-graph/check-failure.mjs';
import { compareOrderedRows, compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import type { ResolvedRef, UnresolvedRef } from '../src/resolution/types';
import { attachBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as dependencyStage from '../src/shared/replay-dependency-stage';
import type { DeferredReferencePhase } from '../src/shared/resolution-producers';
import { snapshot } from '../src/shared/snapshot';
import { generationDirectory, openSharedIndex, overlayPath, SharedIndexError } from '../src/shared/store';
import type { Edge } from '../src/types';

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

function compareGraphs(actual: SqliteDatabase, expected: SqliteDatabase, label: string, tables?: readonly string[]): void {
  expect(graphRows(actual, tables), label).toEqual(graphRows(expected, tables));
  const callOrder = (db: SqliteDatabase) => db.prepare(`SELECT source, target, line, col FROM edges
    WHERE kind = 'calls' ORDER BY abs(id)`).all();
  const failureOrder = (db: SqliteDatabase) => db.prepare(`SELECT file_path, line, col, reference_name
    FROM unresolved_refs ORDER BY abs(id)`).all();
  expect(callOrder(actual), `${label} call order`).toEqual(callOrder(expected));
  expect(failureOrder(actual), `${label} reference order`).toEqual(failureOrder(expected));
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

async function observeSync(checkout: SharedCheckout, beforeReplay?: (
  run: typeof replay.replayOverlay, options: replay.ReplayOverlayOptions,
) => Promise<void>) {
  const runs: { result: replay.OverlayReplay; inputs: number; discoveredChanges: readonly string[] | undefined }[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    await beforeReplay?.(replayOverlay, options);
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

const phaseTables = ['files', 'nodes', 'edges', 'unresolved_refs', 'object_members'];
const publicationTables = [...phaseTables, 'synthesis_inputs'];

async function withPhaseSnapshots<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.CODEGRAPH_SHARED_PHASE_SNAPSHOTS;
  vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', directory);
  try { return await run(); }
  finally { vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', previous); }
}

async function publishParitySubject(checkout: SharedCheckout, generation: string, directory: string, control?: (
  run: typeof replay.replayOverlay, options: replay.ReplayOverlayOptions,
) => Promise<void>) {
  const actualPhases = fs.mkdtempSync(path.join(directory, 'subject-phases-'));
  const exactPhases = fs.mkdtempSync(path.join(directory, 'exact-phases-'));
  const exactWork = fs.mkdtempSync(path.join(directory, 'exact-work-'));
  const exactRuns: replay.OverlayReplay[] = [];
  const measured = await withPhaseSnapshots(actualPhases, () => observeSync(checkout, async (run, options) => {
    // Keep the previous overlay and verification inputs that sync actually saw.
    // Run this while the old overlay is still published, in a separate stage.
    exactRuns.push(await withPhaseSnapshots(exactPhases, () =>
      run({ ...options, workArea: exactWork, forceExactReplay: true })));
    await control?.(run, options);
  }));
  if (measured.outcome.kind === 'refused') throw measured.outcome.error;
  expect(measured.outcome.generation).toBe(generation);
  expect(measured.runs).toHaveLength(1);
  expect(exactRuns).toHaveLength(1);
  const exact = exactRuns[0]!;
  expect(exact.publication).toBeUndefined();
  expect(path.relative(exactWork, exact.stageDbPath)).toMatch(/^\.replay-/);
  return { actualPhases, exactPhases, exactPath: exact.stageDbPath, work: measured.runs[0]!.result.replayWork };
}

async function indexParityOracle(root: string, directory: string): Promise<string> {
  const freshPhases = fs.mkdtempSync(path.join(directory, 'standalone-phases-'));
  await withPhaseSnapshots(freshPhases, async () => {
    expect(fs.existsSync(getDatabasePath(root))).toBe(false);
    const fresh = await CodeGraph.init(root);
    try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
    finally { fresh.close(); }
  });
  return freshPhases;
}

function compareParity(expected: SqliteDatabase, actual: SqliteDatabase, namespace: 'main' | 'temp',
  label: string, only = phaseTables, expectedSchema: 'main' | 'temp' = 'main'): void {
  compareRows(expected, actual, namespace, label, { only, expectedSchema });
  compareOrderedRows(expected, actual, namespace, label, { expectedSchema });
}

function rejectParity(expected: SqliteDatabase, actual: SqliteDatabase, namespace: 'main' | 'temp',
  label: string, check = 'rows.payload', only = phaseTables, expectedSchema: 'main' | 'temp' = 'main'): void {
  const failure = expectCheckFailure(() => compareParity(expected, actual, namespace, label, only, expectedSchema),
    'ROW_MISMATCH', { check });
  expect(failure.detail.table, label).toBe('edges');
}

function withFault(db: SqliteDatabase, run: () => void): void {
  db.exec('BEGIN');
  try { run(); }
  finally { db.exec('ROLLBACK'); }
}

function edgeBetween(db: SqliteDatabase, sourcePath: string, source: string, targetPath: string, target: string, kind: string) {
  return db.prepare(`SELECT e.* FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = ? AND s.name = ? AND t.file_path = ? AND t.name = ? AND e.kind = ?`)
    .all(sourcePath, source, targetPath, target, kind);
}

function prerequisiteEdges(db: SqliteDatabase) {
  return edgeBetween(db, 'listener.ts', 'Listener', 'base.ts', 'Base', 'extends');
}

function deferredEdges(db: SqliteDatabase, file = 'base.ts') {
  return edgeBetween(db, 'listener.ts', 'run', file, 'inherited', 'references');
}

function deferredRefs(db: SqliteDatabase) {
  return db.prepare(`SELECT status FROM unresolved_refs
    WHERE file_path = 'listener.ts' AND reference_name = 'this.inherited' AND reference_kind = 'function_ref'`).all();
}

function compareParitySnapshots(actualDir: string, exactDir: string, freshDir: string, control?: (
  phase: string, actual: SqliteDatabase, exact: SqliteDatabase, fresh: SqliteDatabase,
) => void): void {
  for (const dir of [actualDir, exactDir, freshDir]) {
    expect(fs.readdirSync(dir).filter(file => file.endsWith('.db')).sort(), dir).toEqual(phases);
  }
  for (const phase of phases) {
    const actual = createDatabase(path.join(actualDir, phase), { readOnly: !control }).db;
    const exact = createDatabase(path.join(exactDir, phase), { readOnly: true }).db;
    const fresh = createDatabase(path.join(freshDir, phase), { readOnly: true }).db;
    try {
      control?.(phase, actual, exact, fresh);
      compareParity(exact, actual, 'main', `${phase} against exact replay`);
      compareParity(fresh, actual, 'main', `${phase} against standalone`);
    } finally { fresh.close(); exact.close(); actual.close(); }
  }
}

function compareParityPublication(actual: SqliteDatabase, exact: SqliteDatabase, fresh: SqliteDatabase): void {
  compareParity(exact, actual, 'temp', 'publication against exact replay', publicationTables, 'temp');
  compareParity(fresh, actual, 'temp', 'publication against standalone', publicationTables);
}

const settings = `export const Options = {
  cachePolicy: 'lru',
  dumpTransitions: 'long value for the object member summary',
  checkDependencies: 'long value for the object member summary',
  ignoreUntracked: 'long value for the object member summary',
};
`;

test.runIf(process.platform === 'linux')('parity instrument rejects a wrong deferred target, competing winner, and late prerequisite', async () => {
  const { checkout, generation, directory, base } = await fixture(0, false, {
    [providerPath]: `${provider}\ndef new_action():\n    return 2\n`,
    [readerPath]: reader.replace(callName, 'changing_provider.existing_action'),
    'base.ts': 'export class Base { inherited(): void {} }\n',
    'listener.ts': "import { Base } from './base';\nfunction register(cb: () => void): void {}\n" +
      'export class Listener extends Base { run(): void { register(this.inherited); register(this.missing); } }\n',
    'noise.ts': 'export class Noise { inherited(): void {} }\n',
    'send.ts': "import { socket } from './receive';\nexport function send() {\n  socket.emit('denomination');\n}\n",
    'receive.ts': "export const socket = new Server();\nexport function receive() {}\nsocket.on('denomination', receive);\n",
    'settings.ts': settings,
  }, 'clean');
  write(checkout.root, readerPath, reader);
  const visibility: { barrier: number | string; before: unknown; after: unknown }[] = [];
  const install = dependencyStage.installDependencyStage;
  const stageSpy = vi.spyOn(dependencyStage, 'installDependencyStage').mockImplementation((...args) => {
    const [db] = args;
    const stage = install(...args);
    const visible = () => ({
      prerequisite: prerequisiteEdges(db).length, inherited: deferredEdges(db).length, pending: deferredRefs(db),
    });
    return {
      ...stage,
      afterBatch(batch) {
        const before = visible();
        stage.afterBatch(batch);
        visibility.push({ barrier: batch, before, after: visible() });
      },
      afterDeferred(phase) {
        const before = visible();
        stage.afterDeferred(phase);
        visibility.push({ barrier: phase, before, after: visible() });
      },
    };
  });
  const observed = await publishParitySubject(checkout, generation, directory).finally(() => stageSpy.mockRestore());
  const pending = [{ status: 'pending' }];
  const linked = { prerequisite: 1, inherited: 0, pending };
  const trace = JSON.stringify({ execution: observed.work.dependencyExecution, visibility });
  expect(visibility, trace).toEqual([
    { barrier: 0, before: { ...linked, prerequisite: 0 }, after: linked },
    { barrier: 1, before: linked, after: linked },
    { barrier: 'conformance', before: linked, after: linked },
    { barrier: 'this-member', before: linked, after: { prerequisite: 1, inherited: 1, pending: [] } },
  ]);
  const contenders = new Map<string, Edge[]>();
  const passes = ['tierEdges', 'emitterEdges'].map(name => {
    const pass = SYNTH_PASSES.find(candidate => candidate.name === name)!;
    const run = pass.run;
    return vi.spyOn(pass, 'run').mockImplementation(async (...args) => {
      const edges = await run(...args);
      contenders.set(name, edges);
      return edges;
    });
  });
  const freshPhases = await indexParityOracle(checkout.root, directory)
    .finally(() => { for (const pass of passes) pass.mockRestore(); });

  const collisionEdges = (db: SqliteDatabase) => edgeBetween(db, 'send.ts', 'send', 'receive.ts', 'receive', 'calls');
  const published = openPublished(checkout, generation);
  const exact = createDatabase(observed.exactPath, { readOnly: true }).db;
  const fresh = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
  try {
    attachBase(exact, base);
    expect(collisionEdges(published.getDb())).toHaveLength(1);
    const winner = collisionEdges(published.getDb())[0]!;
    const competing = [...contenders].map(([pass, edges]) => ({
      pass, edges: edges.filter(edge => edge.source === winner.source && edge.target === winner.target && edge.kind === 'calls'),
    }));
    expect(competing).toEqual([
      { pass: 'tierEdges', edges: [expect.objectContaining({ metadata: expect.objectContaining({ synthesizedBy: 'event-bus' }) })] },
      { pass: 'emitterEdges', edges: [expect.objectContaining({ metadata: expect.objectContaining({ synthesizedBy: 'event-emitter' }) })] },
    ]);
    const [first, second] = competing.map(pass => pass.edges[0]!);
    expect(JSON.parse(winner.metadata)).toEqual(first!.metadata);
    expect(deferredEdges(published.getDb())).toHaveLength(1);
    expect(edgeBetween(published.getDb(), readerPath, 'read_provider', providerPath, targetName, 'calls')).toHaveLength(1);
    expect(published.getDb().prepare(`SELECT names FROM object_members WHERE names LIKE '%cache.Policy%'`).all()).toHaveLength(1);
    expect(published.getDb().prepare(`SELECT file_path FROM synthesis_inputs WHERE file_path IN ('receive.ts', 'send.ts')
      ORDER BY file_path`).all()).toEqual([{ file_path: 'receive.ts' }, { file_path: 'send.ts' }]);

    compareParitySnapshots(observed.actualPhases, observed.exactPhases, freshPhases, (phase, actual, exact, fresh) => {
      if (phase === '0-raw.db' || phase === '1-post-extract.db') {
        expect(prerequisiteEdges(actual), phase).toEqual([]);
        expect(deferredRefs(actual), phase).toEqual([{ status: 'pending' }]);
        return;
      }
      const prerequisite = prerequisiteEdges(actual);
      expect(prerequisite, phase).toHaveLength(1);
      const checkFault = (label: string, check?: string) => {
        rejectParity(exact, actual, 'main', `${phase}: ${label} against exact replay`, check);
        rejectParity(fresh, actual, 'main', `${phase}: ${label} against standalone`, check);
      };
      if (phase === '2-resolve-and-link.db') {
        expect(deferredRefs(actual)).toEqual([{ status: 'pending' }]);
        expect(deferredEdges(actual)).toEqual([]);
        withFault(actual, () => {
          // Late admission leaves the edge absent at linking but visible in the final snapshot.
          expect(actual.prepare('DELETE FROM edges WHERE id = ?').run(prerequisite[0]!.id).changes).toBe(1);
          expect(prerequisiteEdges(actual)).toEqual([]);
          checkFault('prerequisite delayed until the final phase');
        });
        return;
      }

      expect(deferredRefs(actual)).toEqual([]);
      const deferred = deferredEdges(actual);
      expect(deferred).toHaveLength(1);
      expect(Math.abs(prerequisite[0]!.id)).toBeLessThan(Math.abs(deferred[0]!.id));
      const wrong = actual.prepare(`SELECT id FROM nodes WHERE file_path = 'noise.ts' AND name = 'inherited'`).all();
      expect(wrong).toHaveLength(1);
      withFault(actual, () => {
        expect(actual.prepare('UPDATE edges SET target = ? WHERE id = ?').run(wrong[0]!.id, deferred[0]!.id).changes).toBe(1);
        expect(deferredEdges(actual)).toEqual([]);
        expect(deferredEdges(actual, 'noise.ts')).toHaveLength(1);
        checkFault('wrong inherited member');
      });

      const collisions = collisionEdges(actual);
      expect(collisions).toHaveLength(1);
      const collision = collisions[0]!;
      expect(JSON.parse(collision.metadata)).toEqual(first!.metadata);
      withFault(actual, () => {
        expect(actual.prepare('UPDATE edges SET line = ?, col = ?, provenance = ?, metadata = ? WHERE id = ?')
          .run(second!.line ?? null, second!.column ?? null, second!.provenance ?? null,
            JSON.stringify(second!.metadata), collision.id).changes).toBe(1);
        expect(JSON.parse(collisionEdges(actual)[0]!.metadata)).toEqual(second!.metadata);
        checkFault('emitter contender wins the socket edge');
      });
      withFault(actual, () => {
        expect(actual.prepare(`UPDATE edges SET id = -id WHERE id IN (?, ?)`).run(collision.id, deferred[0]!.id).changes)
          .toBe(2);
        expect(actual.prepare(`UPDATE edges SET id = CASE WHEN id = ? THEN ? ELSE ? END WHERE id IN (?, ?)`)
          .run(-collision.id, deferred[0]!.id, collision.id, -collision.id, -deferred[0]!.id).changes).toBe(2);
        expect(collisionEdges(actual)[0]!.id).toBe(deferred[0]!.id);
        expect(deferredEdges(actual)[0]!.id).toBe(collision.id);
        compareRows(fresh, actual, 'main', 'reordered contender retains the payload multiset');
        checkFault('socket winner moves in the output sequence', 'rows.order');
      });
    });
    compareParityPublication(published.getDb(), exact, fresh);
  } finally { fresh.close(); exact.close(); published.close(); }
}, 120_000);

test.runIf(process.platform === 'linux')('parity instrument rejects a stale publication after an unindexed alias changes', async () => {
  const { checkout, generation, directory, base } = await fixture(0, false, {
    '.gitignore': '/tsconfig.json\n',
    'entry.ts': 'import "@/pick";\n',
    'alt/pick.ts': 'export function pick() { return 1; }\n',
    'src/pick.ts': 'export function pick() { return 2; }\n',
    'settings.ts': settings,
    'quiet.ts': 'export class Quiet {}\n',
  }, 'clean');
  const imports = (db: SqliteDatabase) => db.prepare(`SELECT t.file_path AS path FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = 'entry.ts' AND e.kind = 'imports'`).all();
  const root = checkout.root;
  const alias = (target: string) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': [`${target}/*`] } } });
  write(root, 'tsconfig.json', alias('src'));
  write(root, 'quiet.ts', 'export class Quiet {}\n// edit\n');
  const staleGeneration = await syncShared(checkout);
  expect(staleGeneration).toBe(generation);
  const stale = openPublished(checkout, generation);
  try {
    const before = snapshot(root);
    expect(before.sourcePaths).toEqual(expect.arrayContaining(['entry.ts', 'src/pick.ts', 'alt/pick.ts']));
    expect(before.sourcePaths).not.toContain('tsconfig.json');
    expect(git(root, ['check-ignore', 'tsconfig.json']).trim()).toBe('tsconfig.json');
    expect(before.inputs.some(([file]) => file === 'tsconfig.json')).toBe(false);
    expect(stale.getDb().prepare('SELECT path FROM files WHERE path = ?').all('tsconfig.json')).toEqual([]);
    expect(imports(stale.getDb())).toEqual([{ path: 'src/pick.ts' }]);
    write(root, 'tsconfig.json', alias('alt'));
    const after = snapshot(root);
    expect(after.sourcePaths).toEqual(before.sourcePaths);
    expect(after.inputs).toEqual(before.inputs);

    const observed = await publishParitySubject(checkout, generation, directory);
    const freshPhases = await indexParityOracle(root, directory);
    const published = openPublished(checkout, generation);
    const exact = createDatabase(observed.exactPath, { readOnly: true }).db;
    const fresh = createDatabase(getDatabasePath(root), { readOnly: true }).db;
    try {
      attachBase(exact, base);
      expect(imports(fresh)).toEqual([{ path: 'alt/pick.ts' }]);
      expect(imports(exact)).toEqual([{ path: 'alt/pick.ts' }]);
      expect(imports(published.getDb())).toEqual([{ path: 'alt/pick.ts' }]);
      expect(imports(stale.getDb())).toEqual([{ path: 'src/pick.ts' }]);
      rejectParity(exact, stale.getDb(), 'temp', 'stale alias against exact replay', 'rows.payload', publicationTables, 'temp');
      rejectParity(fresh, stale.getDb(), 'temp', 'stale alias against standalone', 'rows.payload', publicationTables);
      compareParitySnapshots(observed.actualPhases, observed.exactPhases, freshPhases);
      compareParityPublication(published.getDb(), exact, fresh);
    } finally { fresh.close(); exact.close(); published.close(); }
  } finally { stale.close(); }
}, 120_000);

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
});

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

test.runIf(process.platform === 'linux')('conformance parity rejects a wrong target persisted by the deferred pass', async () => {
  const alpha = 'src/main/java/a/Foo.java';
  const beta = 'src/main/java/b/Foo.java';
  const caller = 'src/main/java/use/Caller.java';
  const source = (packageName: string) =>
    `package use;\nimport ${packageName}.Foo;\npublic class Caller { int run() { return new Foo().bar(); } }\n`;
  const { base, checkout, directory, generation } = await fixture(0, false, {
    [alpha]: 'package a;\npublic class Foo { public int bar() { return 1; } }\n',
    [beta]: 'package b;\npublic class Foo { public int bar() { return 2; } }\n',
    [caller]: source('a'),
    'settings.ts': settings,
  }, 'clean');
  const between = (db: SqliteDatabase, callee: string) => edgeBetween(db, caller, 'run', callee, 'bar', 'calls');
  const held = openPublished(checkout, generation);
  try {
    const inherited = held.getDb();
    expect(inherited.prepare(`SELECT r.reference_name AS name, p.outcome AS linked, d.phase, d.outcome AS settled,
      a.outcome AS admission, a.attempt
      FROM base.raw_unresolved_refs r
      JOIN base.resolution_reference_producers p ON p.raw_id = r.id
      JOIN base.resolution_deferred_producers d ON d.raw_id = r.id
      JOIN base.resolution_edge_admission a ON a.raw_id = r.id AND a.phase = d.phase
      WHERE r.file_path = ? ORDER BY d.ordinal, a.attempt`).all(caller)).toEqual([
      { name: 'new Foo().bar', linked: 'deferred', phase: 'conformance', settled: 'resolved', admission: 'inserted', attempt: 0 },
    ]);
    const previous = between(inherited, alpha);
    expect(previous).toHaveLength(1);
    expect(between(inherited, beta)).toEqual([]);
    const wrongTarget = previous[0]!.target as string;
    write(checkout.root, caller, source('b'));

    const faultPhases = fs.mkdtempSync(path.join(directory, 'wrong-conformance-phases-'));
    const faultWork = fs.mkdtempSync(path.join(directory, 'wrong-conformance-work-'));
    let faultPath: string | undefined;
    let changed = 0;
    const observed = await publishParitySubject(checkout, generation, directory, async (run, options) => {
      const resolver = ReferenceResolver.prototype as unknown as {
        persistDeferredReferences(phase: DeferredReferencePhase, deferred: UnresolvedRef[], resolved: ResolvedRef[]): Promise<number>;
      };
      const persist = resolver.persistDeferredReferences;
      const fault = vi.spyOn(resolver, 'persistDeferredReferences').mockImplementation(function (phase, deferred, resolved) {
        const attempts = phase === 'conformance' ? resolved.map(match => {
          if (match.original.filePath !== caller) return match;
          expect(match.targetNodeId).not.toBe(wrongTarget);
          changed++;
          return { ...match, targetNodeId: wrongTarget };
        }) : resolved;
        return persist.call(this, phase, deferred, attempts);
      });
      try {
        const faulty = await withPhaseSnapshots(faultPhases, () => run({ ...options, workArea: faultWork, forceExactReplay: true }));
        faultPath = faulty.stageDbPath;
      } finally { fault.mockRestore(); }
    });
    expect(changed).toBe(1);
    if (!faultPath) throw new Error('The conformance fault replay did not produce a graph');

    const freshPhases = await indexParityOracle(checkout.root, directory);
    const published = openPublished(checkout, generation);
    const exact = createDatabase(observed.exactPath, { readOnly: true }).db;
    const fresh = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
    const fault = createDatabase(faultPath, { readOnly: true }).db;
    try {
      attachBase(exact, base);
      attachBase(fault, base);
      expect(between(published.getDb(), alpha)).toEqual([]);
      expect(between(published.getDb(), beta)).toHaveLength(1);
      expect(published.getDb().prepare(`SELECT p.key FROM main.resolution_dependency_posting p
        JOIN main.resolution_deferred_producers d ON d.raw_id = p.producer
        WHERE d.phase = 'conformance' AND p.kind = 'scope'`).all()).toContainEqual({ key: 'project' });
      expect(between(fault, beta)).toEqual([]);
      expect(between(fault, alpha)).toHaveLength(1);
      expect(between(inherited, alpha)).toEqual(previous);
      compareParityPublication(published.getDb(), exact, fresh);
      rejectParity(exact, fault, 'temp', 'wrong conformance target in completed replay', 'rows.payload', publicationTables, 'temp');

      compareParitySnapshots(observed.actualPhases, observed.exactPhases, freshPhases, (phase, actual, oracle, freshPhase) => {
        const faulty = createDatabase(path.join(faultPhases, phase), { readOnly: true }).db;
        try {
          if (phase === '3-final.db') {
            rejectParity(oracle, faulty, 'main', 'wrong conformance target in final phase');
            rejectParity(freshPhase, faulty, 'main', 'wrong conformance target against fresh final phase');
          } else {
            compareParity(oracle, faulty, 'main', `${phase} before the injected settlement`);
          }
          if (phase === '2-resolve-and-link.db') {
            expect(between(actual, beta)).toEqual([]);
            expect(actual.prepare(`SELECT status FROM unresolved_refs
              WHERE file_path = ? AND reference_name = 'new Foo().bar'`).all(caller)).toEqual([{ status: 'pending' }]);
          }
        } finally { faulty.close(); }
      });
      expect(observed.work.dependencyExecution, JSON.stringify(observed.work.dependencyExecution)).toMatchObject({ route: 'keyed' });
      expect(observed.work.dependencyExecution?.producerVisits).toBeGreaterThan(0);
    } finally { fault.close(); fresh.close(); exact.close(); published.close(); }
  } finally { held.close(); }
}, 120_000);

test.runIf(process.platform === 'linux')('parks and restores a this-member call across two publications', async () => {
  const listener = 'listener.ts';
  const parent = 'parent.ts';
  const program = (method: string) => `import { Parent } from './parent';
export class Listener extends Parent {
  ${method}(): void {}
  run(): void { register(this.pick); register(this.other); }
}
`;
  const { checkout, base, directory, generation } = await fixture(0, false, {
    [listener]: program('pick'),
    [parent]: 'export class Parent { other(): void {} }\n',
    'unrelated.ts': 'export class Noise { pick(): void {} }\n',
    'settings.ts': settings,
  }, 'clean');
  const held = openPublished(checkout, generation);
  const targets = (db: SqliteDatabase) => edgeBetween(db, listener, 'run', listener, 'pick', 'references');
  let previous = held;
  try {
    expect(targets(held.getDb())).toHaveLength(1);
    for (const deferred of [true, false]) {
      write(checkout.root, listener, deferred ? program('unused') : `${program('pick')}// Reinstated.\n`);
      const observed = await publishParitySubject(checkout, generation, directory);
      const oraclePhases = await indexParityOracle(checkout.root, directory);
      const next = openPublished(checkout, generation);
      const exact = createDatabase(observed.exactPath, { readOnly: true }).db;
      const fresh = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
      try {
        attachBase(exact, base);
        expect(targets(next.getDb())).toHaveLength(deferred ? 0 : 1);
        expect(targets(previous.getDb())).toHaveLength(deferred ? 1 : 0);
        expect(next.getDb().prepare(`SELECT status FROM unresolved_refs
          WHERE file_path = ? AND reference_name = 'this.pick'`).all(listener))
          .toEqual(deferred ? [{ status: 'failed' }] : []);
        compareParityPublication(next.getDb(), exact, fresh);
        compareParitySnapshots(observed.actualPhases, observed.exactPhases, oraclePhases, (phase, actual) => {
          if (phase !== '2-resolve-and-link.db') return;
          expect(actual.prepare(`SELECT status FROM unresolved_refs
            WHERE file_path = ? AND reference_name = 'this.pick'`).all(listener))
            .toEqual(deferred ? [{ status: 'pending' }] : []);
        });
        expect(observed.work.dependencyExecution, JSON.stringify(observed.work.dependencyExecution)).toMatchObject({ route: 'keyed' });
      } finally {
        exact.close();
        fresh.close();
        fs.unlinkSync(getDatabasePath(checkout.root));
        if (previous !== held) previous.close();
        previous = next;
      }
    }
  } finally {
    if (previous !== held) previous.close();
    held.close();
  }
}, 120_000);

test.runIf(process.platform === 'linux')('seals the first deferred edge when two attempts share its identity', async () => {
  const caller = 'src/use/Caller.java';
  const alpha = 'src/a/Foo.java';
  const beta = 'src/b/Foo.java';
  const source = (packageName: string) =>
    `package use;\nimport ${packageName}.Foo;\npublic class Caller { int run() { return new Foo().bar(); } }\n`;
  const create = ReferenceResolver.prototype.createEdges;
  vi.spyOn(ReferenceResolver.prototype, 'createEdges').mockImplementation(function (this: ReferenceResolver, resolved, ordinals) {
    const edges = create.call(this, resolved, ordinals);
    const occurrence = resolved.find(({ original }) => original.filePath === caller && original.referenceName === 'new Foo().bar');
    if (occurrence) {
      const first = edges.find(edge => edge.kind === 'calls' && edge.target === occurrence.targetNodeId);
      if (!first) throw new Error('The competing deferred attempt has no first edge');
      edges.push({ ...first, metadata: { ...first.metadata, confidence: 0.01 } });
      ordinals?.push(occurrence.original.rowId);
    }
    return edges;
  });
  const { checkout, base, directory, generation } = await fixture(0, false, {
    [alpha]: 'package a;\npublic class Foo { public int bar() { return 1; } }\n',
    [beta]: 'package b;\npublic class Foo { public int bar() { return 2; } }\n',
    [caller]: source('a'),
    'settings.ts': settings,
  }, 'clean');
  const held = openPublished(checkout, generation);
  try {
    expect(held.getDb().prepare(`SELECT outcome FROM base.resolution_edge_admission
      WHERE phase = 'conformance' ORDER BY attempt`).all()).toEqual([{ outcome: 'inserted' }, { outcome: 'duplicate' }]);
    write(checkout.root, caller, source('b'));
    const observed = await publishParitySubject(checkout, generation, directory);
    const freshPhases = await indexParityOracle(checkout.root, directory);
    const next = openPublished(checkout, generation);
    const exact = createDatabase(observed.exactPath, { readOnly: true }).db;
    const fresh = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
    try {
      attachBase(exact, base);
      const admitted = next.getDb().prepare(`SELECT inserted, json_extract(metadata, '$.confidence') AS confidence
        FROM main.resolution_edge_attempts WHERE phase = 'conformance' ORDER BY attempt`).all();
      expect(admitted).toEqual([{ inserted: 1, confidence: expect.any(Number) }, { inserted: 0, confidence: 0.01 }]);
      expect(admitted[0]!.confidence).not.toBe(0.01);
      expect(edgeBetween(next.getDb(), caller, 'run', beta, 'bar', 'calls')).toHaveLength(1);
      compareParitySnapshots(observed.actualPhases, observed.exactPhases, freshPhases);
      compareParityPublication(next.getDb(), exact, fresh);
      expect(observed.work.dependencyExecution, JSON.stringify(observed.work.dependencyExecution)).toMatchObject({ route: 'keyed' });
    } finally { fresh.close(); exact.close(); next.close(); }
  } finally { held.close(); }
}, 120_000);

test.runIf(process.platform === 'linux')('appends raw edges before the first previously published reference edge', async () => {
  const tail = 'z.py';
  const origin = 'def spare():\n    return 1\n';
  const body = (name: string) => `def ${name}():\n    return 2\n\ndef read_provider():\n    return target_fn()\n`;
  const { checkout, generation, directory } = await fixture(0, false, {
    [readerPath]: body('placeholder_fn'),
    [tail]: origin,
  }, 'clean');
  const base = openPublished(checkout, generation);
  try {
    expect(base.getDb().prepare("SELECT count(*) AS n FROM base.resolution_edge_admission WHERE outcome = 'inserted'").get())
      .toEqual({ n: 0 });
    write(checkout.root, readerPath, body('target_fn'));
    const first = await observeSync(checkout);
    if (first.outcome.kind === 'refused') throw first.outcome.error;
    expect(dependencyExecution(first.runs[0]!.result)).toMatchObject({ route: 'keyed' });
    const held = openPublished(checkout, generation);
    try {
      const ordinary = (db: SqliteDatabase) => edgeBetween(db, readerPath, 'read_provider', readerPath, 'target_fn', 'calls');
      expect(ordinary(held.getDb())).toHaveLength(1);
      write(checkout.root, tail, `${origin}\ndef added_one():\n    return 2\n\ndef added_two():\n    return 3\n`);
      const actualPhases = fs.mkdtempSync(path.join(directory, 'tail-growth-'));
      const second = await withPhaseSnapshots(actualPhases, () => observeSync(checkout));
      if (second.outcome.kind === 'refused') throw second.outcome.error;
      expect(dependencyExecution(second.runs[0]!.result)).toMatchObject({ route: 'keyed' });
      const latest = openPublished(checkout, generation);
      try {
        const db = latest.getDb();
        const edges = db.prepare(`SELECT e.kind, t.name FROM edges e JOIN nodes t ON t.id = e.target
          WHERE t.name IN ('added_one', 'added_two') OR e.kind = 'calls' ORDER BY abs(e.id)`).all();
        expect(edges).toEqual([
          { kind: 'contains', name: 'added_one' }, { kind: 'contains', name: 'added_two' }, { kind: 'calls', name: 'target_fn' },
        ]);
        expect(ordinary(held.getDb())).toHaveLength(1);
        expect(held.getDb().prepare("SELECT 1 FROM nodes WHERE name = 'added_one'").get()).toBeUndefined();
        await expectFresh(checkout.root, directory, db, actualPhases, [{ path: readerPath, name: 'target_fn', kind: 'function' }]);
      } finally { latest.close(); }
    } finally { held.close(); }
  } finally { base.close(); }
}, 120_000);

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
          expect(db.prepare('SELECT count(*) AS n FROM overlay_base_edge_order').get()?.n).toBeGreaterThan(0);
          db.exec('DROP TABLE overlay_base_edge_order');
          if (db.prepare('PRAGMA table_info(resolution_dependency_schedule_coverage)').all().some(row => row.name === 'edge_order')) {
            db.exec('ALTER TABLE resolution_dependency_schedule_coverage DROP COLUMN edge_order');
          }
        }
      } finally { db.close(); }
    } finally { fs.chmodSync(filename, mode); }

    write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
    const actualPhases = fs.mkdtempSync(path.join(directory, 'unproved-phases-'));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const latest = openPublished(checkout, generation);
    try { await expectFresh(checkout.root, directory, latest.getDb(), actualPhases); }
    finally { latest.close(); }
    expect(dependencyExecution(measured.runs.at(-1)!.result)).toMatchObject({ route: 'fallback' });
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

test.runIf(process.platform === 'linux').each([
  { scenario: 'intact', reason: null, mutation: null },
  { scenario: 'truncated', reason: 'unproved-predecessor-derived-output',
    mutation: 'UPDATE synthesis_edge_span SET after_id = after_id + 1 WHERE closed = 1' },
  { scenario: 'missing after publication', reason: 'unproved-predecessor-derived-output',
    mutation: 'DELETE FROM synthesis_edge_span WHERE closed = 1' },
  { scenario: 'masked after publication', reason: 'changed-derived-edge-output', mutation: null },
  { scenario: 'unreadable receipt', reason: 'unproved-predecessor-derived-output',
    mutation: 'INSERT INTO synthesis_edge_span VALUES (2, 0, 9007199254740992, 0)' },
  { scenario: 'substituted receipt', reason: 'unproved-predecessor-derived-output', mutation: null },
  { scenario: 'changed output', reason: 'changed-derived-edge-output', mutation: null },
  { scenario: 'appended reference edge', reason: null, mutation: null },
] as const)('keeps unchanged synthesis edges at the canonical barrier and order ($scenario)', async ({ scenario, reason, mutation }) => {
  const appendsReferenceEdge = scenario === 'appended reference edge' || scenario === 'substituted receipt';
  const { checkout, generation, directory, base } = await fixture(0, false, {
    [providerPath]: `${provider}\ndef alternate_action():\n    return 2\n\ndef intermediate_action():\n    return 3\n`,
    [readerPath]: appendsReferenceEdge ? reader : reader.replace(callName, 'changing_provider.existing_action'),
    'owners.go': 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n',
    'methods.go': 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n',
  }, 'clean');
  const synthesized = (db: SqliteDatabase) => db.prepare(`SELECT abs(e.id) AS ordinal, s.qualified_name AS source,
      t.qualified_name AS target, e.kind, e.line, json_extract(e.metadata, '$.synthesizedBy') AS synthesizedBy
    FROM edges e CROSS JOIN nodes s ON s.id = e.source CROSS JOIN nodes t ON t.id = e.target
    WHERE json_extract(e.metadata, '$.synthesizedBy') IN ('go-method-contains', 'go-implements', 'interface-impl')
    ORDER BY ordinal`).all();
  const expected = [
    { source: 'Alpha', target: 'Alpha::First', kind: 'contains', synthesizedBy: 'go-method-contains' },
    { source: 'Beta', target: 'Beta::Second', kind: 'contains', synthesizedBy: 'go-method-contains' },
    { source: 'Alpha', target: 'Firster', kind: 'implements', synthesizedBy: 'go-implements' },
    { source: 'Firster::First', target: 'Alpha::First', kind: 'calls', synthesizedBy: 'interface-impl' },
  ];
  if (scenario === 'missing after publication' || scenario === 'masked after publication') {
    write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.intermediate_action'));
    const first = await observeSync(checkout);
    expect(first.runs).toHaveLength(1);
    if (first.outcome.kind === 'refused') throw first.outcome.error;
    expect(dependencyExecution(first.runs[0]!.result)).toMatchObject({ route: 'keyed' });
  }
  if (mutation || scenario === 'substituted receipt') {
    const mode = fs.statSync(base).mode;
    fs.chmodSync(base, mode | 0o200);
    try {
      const { db } = createDatabase(base);
      try {
        if (mutation) {
          expect(db.prepare(mutation).run().changes).toBe(1);
          expect(db.prepare('SELECT count(*) AS n FROM synthesis_edge_span').get().n)
            .toBe(scenario === 'unreadable receipt' ? 2 : Number(scenario === 'truncated'));
        } else {
          db.exec(`ALTER TABLE synthesis_edge_span RENAME TO former_synthesis_edge_span;
            CREATE TABLE synthesis_edge_span AS SELECT 1 AS version, 0 AS after_id, 0 AS through_id, 1 AS closed;`);
        }
        db.pragma('journal_mode = DELETE');
      } finally { db.close(); }
    } finally { fs.chmodSync(base, mode); }
  }
  const held = openPublished(checkout, generation);
  try {
    const inherited = synthesized(held.getDb());
    expect(inherited).toMatchObject(expected);
    if (scenario === 'masked after publication') {
      const { db } = createDatabase(overlayPath(checkout));
      try {
        db.exec(`ALTER TABLE mask_edge RENAME TO former_mask_edge;
          CREATE TABLE mask_edge (base_id INTEGER PRIMARY KEY);
          INSERT INTO mask_edge SELECT base_id FROM former_mask_edge`);
        expect(db.prepare('INSERT INTO mask_edge VALUES (?)').run(inherited[0].ordinal).changes).toBe(1);
      } finally { db.close(); }
    }
    write(checkout.root, readerPath, reader.replace(callName, 'changing_provider.alternate_action'));
    if (scenario === 'changed output') {
      write(checkout.root, 'methods.go', 'package background\n\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n');
    }
    const actualPhases = fs.mkdtempSync(path.join(directory, 'synthesis-barrier-'));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
    const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    expect(measured.runs).toHaveLength(1);
    const execution = dependencyExecution(measured.runs[0]!.result);
    expect(execution, execution?.reason).toMatchObject(reason === null
      ? { route: 'keyed', donorBytes: 0 }
      : { route: 'fallback', reason });
    for (const [i, phase] of phases.entries()) {
      const db = createDatabase(path.join(actualPhases, phase), { readOnly: true }).db;
      try {
        const derived = synthesized(db);
        expect(derived, phase).toMatchObject(i < 2 ? [] : expected);
        if (i >= 2) {
          const ordinary = db.prepare(`SELECT abs(e.id) AS ordinal FROM edges e
            CROSS JOIN nodes n ON n.id = e.source WHERE n.name = 'read_provider' AND e.kind = 'calls'`).get();
          expect(ordinary?.ordinal, phase).toBeLessThan(derived[0].ordinal);
          const raw = db.prepare(`SELECT max(abs(e.id)) AS ordinal FROM edges e
            CROSS JOIN nodes n ON n.id = e.source WHERE n.file_path = ? AND e.kind = 'contains'`).get(readerPath);
          expect(raw?.ordinal, phase).toBeLessThan(ordinary?.ordinal);
        }
      } finally { db.close(); }
    }
    const latest = openPublished(checkout, generation);
    try {
      if (scenario === 'changed output') {
        expect(synthesized(latest.getDb())[0].line).toBe(inherited[0].line + 1);
      } else if (appendsReferenceEdge) {
        expect(synthesized(latest.getDb())).toMatchObject(expected);
      } else {
        expect(synthesized(latest.getDb())).toEqual(inherited);
      }
      await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, [
        { name: 'alternate_action', path: providerPath, kind: 'function' },
      ]);
    } finally { latest.close(); }
    expect(synthesized(held.getDb())).toEqual(inherited);
  } finally { held.close(); }
}, 120_000);

test.runIf(process.platform === 'linux')('does not withdraw synthesis as raw when both endpoints change', async () => {
  const owners = 'package background\ntype Owner struct{}\n';
  const methods = 'package background\nfunc (*Owner) Work() {}\n';
  const { checkout, generation, directory } = await fixture(0, false, {
    [readerPath]: reader.replace(callName, 'changing_provider.existing_action'),
    'owners.go': `${owners}// owner note\n`, 'methods.go': `${methods}// method note\n`,
  }, 'clean');
  const ownership = (db: SqliteDatabase) => db.prepare(`SELECT abs(id) AS ordinal, source, target, line, metadata
    FROM edges WHERE kind = 'contains' AND json_extract(metadata, '$.synthesizedBy') = 'go-method-contains'`).all();
  const held = openPublished(checkout, generation);
  try {
    const before = ownership(held.getDb());
    expect(before).toHaveLength(1);
    write(checkout.root, 'owners.go', `${owners}// new owner note\n`);
    write(checkout.root, 'methods.go', `${methods}// new method note\n`);
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const latest = openPublished(checkout, generation);
    try {
      expect(ownership(latest.getDb())).toEqual(before);
      await expectFresh(checkout.root, directory, latest.getDb(), undefined, [
        { name: 'existing_action', path: providerPath, kind: 'function' },
      ]);
    } finally { latest.close(); }
    expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({ route: 'fallback', reason: 'unselected-incident-edge' });
    expect(ownership(held.getDb())).toEqual(before);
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
      expect(execution, execution?.reason).toMatchObject(scenario === 'unchanged'
        ? { route: 'keyed', donorBytes: 0 }
        : { route: 'fallback', reason: scenario === 'changed mount'
          ? 'changed-post-extract-scope' : 'unproved-predecessor-post-extract-graph' });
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
  expect(dependencyExecution(measured.runs[0]!.result)).toMatchObject({
    route: 'fallback', reason: 'changed-dependency-slot-shape',
  });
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
    const latest = openPublished(checkout, generation);
    try {
      expect(imports(latest.getDb())).toEqual([{ path: 'alt/pick.ts' }]);
      await expectFresh(checkout.root, directory, latest.getDb(), undefined, []);
    } finally { latest.close(); }
    expect(imports(held.getDb())).toEqual([{ path: 'src/pick.ts' }]);
  } finally { held.close(); }
});

test.runIf(process.platform === 'linux')('replaces the raw payload in an existing occurrence slot across two publications', async () => {
  const { checkout, generation, directory } = await fixture(4, false, {
    [providerPath]: `${provider}\ndef alternate_action():\n    return 2\n`,
  });
  const held = openPublished(checkout, generation);
  try {
    const raw = held.getDb().prepare(`SELECT id, reference_name FROM base.raw_unresolved_refs
      WHERE file_path = ? AND reference_kind = 'calls'`).get(readerPath);
    expect(raw?.reference_name).toBe(callName);
    for (const name of ['existing_action', 'alternate_action']) {
      write(checkout.root, readerPath, reader.replace(callName, `changing_provider.${name}`));
      const actualPhases = fs.mkdtempSync(path.join(directory, 'changed-slot-phases-'));
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', actualPhases);
      const measured = await observeSync(checkout).finally(() => vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined));
      if (measured.outcome.kind === 'refused') throw measured.outcome.error;
      const latest = openPublished(checkout, generation);
      try {
        await expectFresh(checkout.root, directory, latest.getDb(), actualPhases, [
          { name, path: providerPath, kind: 'function' },
        ]);
        const result = measured.runs.at(-1)!.result;
        expect(dependencyExecution(result)).toMatchObject({ route: 'keyed', donorBytes: 0 });
        expect(result.publication?.work.clone).toBe('in-place');
        expect(latest.getDb().prepare('SELECT outcome FROM main.resolution_reference_producers WHERE raw_id = ?')
          .get(raw.id)?.outcome).toBe('resolved');
      } finally {
        latest.close();
        fs.unlinkSync(getDatabasePath(checkout.root));
      }
      expect(readerFailures(held.getDb())).toEqual([{ name: callName, status: 'failed' }]);
    }
  } finally { held.close(); }
});

test.runIf(process.platform === 'linux')('does not publish a stage that could not retarget a parameter flow', async () => {
  const { checkout, generation } = await fixture(4, false, {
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
  });
  const targets = (db: SqliteDatabase) => db.prepare(`SELECT target.qualified_name AS name FROM edges e
    JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
    WHERE e.kind = 'calls' AND source.qualified_name = 'Reference::add_to'`).all();
  const previous = openPublished(checkout, generation);
  try {
    expect(targets(previous.getDb())).toEqual([{ name: 'Table::column' }]);
    write(checkout.root, 'lib/mention.rb', "NOTE = 'unrelated'\n");
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const latest = openPublished(checkout, generation);
    try { expect(targets(latest.getDb())).toEqual([{ name: 'TableDefinition::column' }]); }
    finally { latest.close(); }
    expect(dependencyExecution(measured.runs.at(-1)!.result)).toMatchObject({
      route: 'fallback', reason: 'unsupported-derived-reference-mutation',
    });
  } finally { previous.close(); }
});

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
  expect(dependencyExecution(result!)).toMatchObject({ route: 'fallback', reason: expect.stringMatching(/\S/) });
  expect(measured.attempts).toContainEqual({ path: readerPath, name: callName, kind: 'calls' });
  const latest = openPublished(checkout, generation);
  const worker = CodeGraph.openSync(checkout.root, { readOnly: true });
  try {
    expect(workerCalls(worker)).toEqual(expectedCall);
    expect(readerFailures(latest.getDb())).toEqual([]);
    await expectFresh(checkout.root, directory, latest.getDb());
  } finally { worker.close(); latest.close(); }
});
