// Ruling 191a: each shared `sync` invocation writes one record of its route and
// of the whole-population work it did, for the timed-run gate
// (scripts/shared-graph/timed-run-gate.mjs). These tests read that record.
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { ReferenceResolver } from '../src/resolution';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as record from '../src/shared/sync-record';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const repoRoot = path.resolve(__dirname, '..');
const cli = path.join(repoRoot, 'dist/bin/codegraph.js');
const faults = path.join(repoRoot, 'scripts/shared-graph/faults.cjs');
const repo = 'github.com/example/sync-record';
const directories: string[] = [];

// The record's fields, in order, as brief-common.md fixes them for the scorer.
const RECORD_FIELDS = ['version', 'invocation', 'pid', 'launcherPid', 'route', 'reason', 'counters', 'visited', 'population', 'complete'];
// The QueryBuilder scans that ruling 191a counts while resolution runs (plan 4.2 and F3's census), from the engine's list.
const WHOLE_SCANS = record.WHOLE_SCANS;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
// R9 finding (b1 record report, "R9 finding"): the keyed Go sync reads the whole file
// population twice while it resolves, once in `ReferenceResolver.manualMockNames`
// (src/resolution/index.ts:5692) and once in the ambient-module declaration scan
// (src/resolution/dependency-reads.ts:16 -> src/resolution/index.ts:1421). Those reads
// are c2's (D4). The pattern matches that one count, `getAllFilePaths` at 2 with every
// other whole-population count at 0; any other count or failure stays red. The
// counts are in the record's order (the engine's list).
const KEYED_GO_WORK = { exactReplays: 0, wholeGraphSynthesisCalls: 0, wholeProjectPythonFingerprints: 0,
  ...Object.fromEntries(WHOLE_SCANS.map(scan => [scan, scan === 'getAllFilePaths' ? 2 : 0])) };
const KEYED_GO_WHOLE_SCANS = new RegExp(
  `^keyed whole-population work ${JSON.stringify(KEYED_GO_WORK).replace(/[{}]/g, brace => `\\${brace}`)}: expected `);
const EXPECTED_RED: ExpectedRedTable = {
  'a keyed sync records the keyed route and no whole-population work': { pr: 'c2', reason: KEYED_GO_WHOLE_SCANS },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const goFiles = {
  'go.mod': 'module example.com/hooks\n\ngo 1.22\n',
  'hook.go': 'package hooks\n\ntype Hook struct {\n    Run any\n}\n\nfunc checkHook() { checkWiring() }\n',
  'dispatch.go': 'package hooks\nfunc dispatchLater(h *Hook) { h.Run() }\nfunc dispatchEarlier(h *Hook) { h.Run() }\nfunc checkWiring() {}\n',
  'wiring.go': 'package hooks\nfunc first() {}\nfunc second() {}\nfunc newHook() *Hook {\n    checkWiring()\n    return &Hook{Run: first}\n}\n',
};
const goEdit = ['hook.go', goFiles['hook.go'].replace('Run any', 'Run func()')] as const;

const provider = 'def existing_action():\n    return 1\n';
const pythonFiles = {
  'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
  'changing_provider.py': provider,
};
const pythonEdit = ['changing_provider.py', `${provider}\ndef new_action():\n    return 2\n`] as const;

interface SyncRecord {
  version: number;
  invocation: string | null;
  pid: number;
  launcherPid: number | null;
  route: string | null;
  reason: string | null;
  counters: Record<string, number> & { wholeScansDuringResolve: Record<string, number> };
  visited: number | null;
  population: number | null;
  complete: true;
}

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function scratch(name: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-sync-record-${name}-`));
  directories.push(directory);
  return directory;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
}

function commitFixture(root: string, files: Record<string, string>): void {
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  writeFiles(root, files);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
}

/** An initialized shared checkout of `files`, built and attached in this process. */
async function sharedFixture(name: string, files: Record<string, string>) {
  const directory = scratch(name);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  commitFixture(root, files);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('The fixture was not configured for shared CodeGraph');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory, root };
}

function readRecord(file: string): SyncRecord {
  const text = fs.readFileSync(file, 'utf8');
  const value = JSON.parse(text) as SyncRecord;
  expect(Object.keys(value), text).toEqual(RECORD_FIELDS);
  return value;
}

function isCompleteRecord(text: string): boolean {
  try {
    return (JSON.parse(text) as { complete?: unknown }).complete === true;
  } catch {
    return false;
  }
}

/** Run one in-process shared sync with the record variables set, and return its record file. */
async function recordedSync(checkout: SharedCheckout, directory: string, invocation: string): Promise<string> {
  const file = path.join(directory, `record-${invocation}.json`);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', file);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD_ID', invocation);
  try {
    await syncShared(checkout);
  } finally {
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', '');
    vi.stubEnv('CODEGRAPH_SYNC_RECORD_ID', '');
  }
  return file;
}

/** The counters ruling 191 item 3 fails a timed run on. */
function wholePopulation({ counters }: SyncRecord) {
  return {
    exactReplays: counters.exactReplays,
    wholeGraphSynthesisCalls: counters.wholeGraphSynthesisCalls,
    wholeProjectPythonFingerprints: counters.wholeProjectPythonFingerprints,
    ...counters.wholeScansDuringResolve,
  };
}

const zeroWholePopulation = {
  exactReplays: 0, wholeGraphSynthesisCalls: 0, wholeProjectPythonFingerprints: 0,
  ...Object.fromEntries(WHOLE_SCANS.map(scan => [scan, 0])),
};

test.runIf(process.platform === 'linux')('every shared sync opens its sync scope, with or without a record file', async () => {
  const { checkout, root } = await sharedFixture('scope', goFiles);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', '');
  // A direct call outside a sync.
  expect(record.inSharedSync()).toBe(false);
  const original = replay.replayOverlay;
  const seen: Array<{ inside: boolean; replayRuns: number | undefined }> = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original(options);
    seen.push({ inside: record.inSharedSync(), replayRuns: record.syncRecordState()?.counters.replayRuns });
    return result;
  });
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  await syncShared(checkout);
  // Inside the sync the scope is open and keeps its counts, though no record file is written.
  expect(seen).toEqual([{ inside: true, replayRuns: 1 }]);
  expect(record.inSharedSync()).toBe(false);
  expect(record.syncRecordState()).toBeUndefined();

  vi.spyOn(replay, 'replayOverlay').mockRejectedValue(new Error('injected replay failure'));
  fs.writeFileSync(path.join(root, 'dispatch.go'), `${goFiles['dispatch.go']}func later() {}\n`);
  await expect(syncShared(checkout)).rejects.toThrow('injected replay failure');
  expect(record.inSharedSync()).toBe(false);
}, 120_000);

test.runIf(process.platform === 'linux')('the record names each exit route and lets the first exit decide', async () => {
  const { checkout, directory, root } = await sharedFixture('routes', goFiles);
  // Counts made outside a sync are dropped: the next sync, unchanged since init, starts from zero.
  record.countSyncWork('replayRuns', 5);
  expect(record.syncRecordState()).toBeUndefined();
  const unchanged = readRecord(await recordedSync(checkout, directory, 'after-dropped'));
  expect(unchanged).toMatchObject({ route: 'unchanged', reason: null });
  expect(unchanged.counters.replayRuns).toBe(0);

  const original = replay.replayOverlay;
  let notes: () => void = () => undefined;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    notes();
    return original(options);
  });
  // With no exit, the first route note stands against the keyed note this keyed edit's sync makes later.
  notes = () => record.noteSyncRoute('unchanged');
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  expect(readRecord(await recordedSync(checkout, directory, 'first-note'))).toMatchObject({ route: 'unchanged', reason: null });

  const exits: Array<[record.SyncExit, string]> = [
    [{ kind: 'edit-shape', reason: 'unproved-overlay-patch' }, 'edit-shape-fallback'],
    [{ kind: 'IncompatibleOrDamaged', reason: 'damaged-dependency-receipt' }, 'rebuild:damaged-dependency-receipt'],
    [{ kind: 'RetryOrRefuse', reason: 'overlay-lock-unavailable' }, 'refused:overlay-lock-unavailable'],
  ];
  expect(exits).toHaveLength(3);
  for (const [index, [exit, route]] of exits.entries()) {
    notes = () => {
      // A route note before the exit, a second exit after it, and whatever the sync notes later.
      record.noteSyncRoute('keyed');
      record.noteSyncExit(exit);
      record.noteSyncExit({ kind: 'RetryOrRefuse', reason: 'unreadable-required-input' });
    };
    fs.appendFileSync(path.join(root, 'dispatch.go'), `func exit${index}() {}\n`);
    const noted = readRecord(await recordedSync(checkout, directory, `exit-${index}`));
    expect(noted, route).toMatchObject({ route, reason: exit.reason, complete: true });
  }
}, 120_000);

test.runIf(process.platform === 'linux')('each whole scan counts while resolution runs in a sync and not outside it', async () => {
  const { checkout, directory, root } = await sharedFixture('scans', goFiles);
  const connection = DatabaseConnection.initialize(path.join(directory, 'scans.db'));
  try {
    const queries = new QueryBuilder(connection.getDb());
    // The private reads are the ones their memos call when stale.
    const inner = queries as unknown as Record<'readLoweredNodePaths' | 'readQualifiedNameRuns' | 'computeDominantFile', () => unknown> & {
      readNameSubstringIndex(table: 'nodes'): unknown;
      searchAllByFilters(options: { limit: number; offset: number }): unknown;
    };
    const scans: Record<(typeof WHOLE_SCANS)[number], () => unknown> = {
      getAllFilePaths: () => queries.getAllFilePaths(),
      getAllNodeNames: () => queries.getAllNodeNames(),
      iterateNodeNames: () => [...queries.iterateNodeNames()],
      getAllNodes: () => queries.getAllNodes(),
      getAllFiles: () => queries.getAllFiles(),
      getNodesByKind: () => queries.getNodesByKind('function'),
      iterateNodesByKind: () => [...queries.iterateNodesByKind('function')],
      iterateNodesByKindIn: () => [...queries.iterateNodesByKindIn('function', ['go'])],
      iterateNodesByLanguageWithDecorator: () => [...queries.iterateNodesByLanguageWithDecorator('python', 'route')],
      getFilePathsOfLanguage: () => queries.getFilePathsOfLanguage('go'),
      getDistinctFileLanguages: () => queries.getDistinctFileLanguages(),
      getNodeNamesOfKinds: () => queries.getNodeNamesOfKinds('go', ['function']),
      getCppIncludeNodes: () => queries.getCppIncludeNodes(),
      getCppIncludeEdges: () => queries.getCppIncludeEdges(),
      getTopLevelSignaturesMentioning: () => queries.getTopLevelSignaturesMentioning(['function'], ['go'], ['Hook']),
      getNodeAndEdgeCount: () => queries.getNodeAndEdgeCount(),
      getResolvedNavigations: () => queries.getResolvedNavigations(),
      getRouteEdgesMovedBy: () => queries.getRouteEdgesMovedBy(['hook.go']),
      getFailedModuleKeys: () => queries.getFailedModuleKeys(),
      getFailedPythonAttrRefKeys: () => queries.getFailedPythonAttrRefKeys(['reader.py']),
      getResolutionEdgesBySourceLanguage: () => queries.getResolutionEdgesBySourceLanguage('go'),
      getEdgesWithTypeFrom: () => queries.getEdgesWithTypeFrom(),
      readLoweredNodePaths: () => inner.readLoweredNodePaths(),
      readQualifiedNameRuns: () => inner.readQualifiedNameRuns(),
      readNameSubstringIndex: () => inner.readNameSubstringIndex('nodes'),
      searchAllByFilters: () => inner.searchAllByFilters({ limit: 1, offset: 0 }),
      getUnresolvedReferences: () => queries.getUnresolvedReferences(),
      getFailedScopedImports: () => queries.getFailedScopedImports(),
      getFailedFolderImports: () => queries.getFailedFolderImports(),
      getStats: () => queries.getStats(),
      getTopDependedOn: () => queries.getTopDependedOn(1),
      getTopCallingFiles: () => queries.getTopCallingFiles(1),
      getCrossFileDependencyPairs: () => queries.getCrossFileDependencyPairs(0.5),
      getFileImportPairs: () => queries.getFileImportPairs(),
      aggregateModuleGraph: () => queries.aggregateModuleGraph([{ filePath: 'hook.go', module: 'hooks' }],
        { kinds: ['calls'], minConfidence: 0, topPairsPerLink: 1, pairKinds: ['calls'] }),
      computeDominantFile: () => inner.computeDominantFile(),
      getRoutingManifest: () => queries.getRoutingManifest(),
      getUnreferencedNodes: () => queries.getUnreferencedNodes(['function'], 1),
      getLanguagesWithExports: () => queries.getLanguagesWithExports(['go']),
      getTopRouteFile: () => queries.getTopRouteFile(),
      getLastIndexedAt: () => queries.getLastIndexedAt(),
      getIndexRevision: () => queries.getIndexRevision(),
      getParsedFileCounts: () => queries.getParsedFileCounts(),
      countGeneratedFiles: () => queries.countGeneratedFiles(),
      getFilesWithoutNodesOrWithErrors: () => queries.getFilesWithoutNodesOrWithErrors(),
    };
    // One entry point for each scan the engine counts, and none other.
    expect(Object.keys(scans).sort()).toEqual([...WHOLE_SCANS].sort());
    // Inside the sync, scan i runs i + 1 times in the resolve window and once on each side of it,
    // so a hook that counts under another scan's name, or outside the window, fails.
    vi.spyOn(replay, 'replayOverlay').mockImplementation(async () => {
      WHOLE_SCANS.forEach((scan, index) => {
        scans[scan]();
        const leave = record.enterSyncResolve();
        for (let n = 0; n <= index; n++) scans[scan]();
        leave();
        scans[scan]();
      });
      throw new Error('scans done');
    });
    fs.appendFileSync(path.join(root, 'dispatch.go'), 'func later() {}\n');
    await expect(recordedSync(checkout, directory, 'scans')).rejects.toThrow('scans done');
    const scanned = readRecord(path.join(directory, 'record-scans.json'));
    expect(scanned.counters.wholeScansDuringResolve).toEqual(
      Object.fromEntries(WHOLE_SCANS.map((scan, index) => [scan, index + 1])));
    // In a resolve window outside any sync, nothing is counted.
    for (const scan of WHOLE_SCANS) {
      const leave = record.enterSyncResolve();
      scans[scan]();
      leave();
    }
    expect(record.syncRecordState()).toBeUndefined();
  } finally { connection.close(); }
}, 120_000);

// F3 (C4Lead4): a pass that reads a whole kind population while resolution runs
// (`getNodesByKind`, as the synthesis table passes do in each scoped evaluate)
// makes a whole scan, as `getAllNodes` does. Here the pass runs inside a real
// keyed sync's resolve window, and the record must count both reads.
test.runIf(process.platform === 'linux')('a whole kind read in a keyed sync resolve is counted as a whole scan', async () => {
  const { checkout, directory, root } = await sharedFixture('kind-read', goFiles);
  const resolve = ReferenceResolver.prototype.resolveBatchesAndSynthesize;
  let reads = 0;
  vi.spyOn(ReferenceResolver.prototype, 'resolveBatchesAndSynthesize').mockImplementation(function (this: ReferenceResolver, ...args) {
    const queries = (this as unknown as { queries: QueryBuilder }).queries;
    queries.getNodesByKind('function');
    queries.getAllNodes();
    reads++;
    return resolve.apply(this, args);
  });
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  const kindRead = readRecord(await recordedSync(checkout, directory, 'kind-read'));
  expect(kindRead.route, JSON.stringify(kindRead)).toBe('keyed');
  expect(reads).toBeGreaterThan(0);
  const scans = kindRead.counters.wholeScansDuringResolve;
  expect(scans.getAllNodes, JSON.stringify(scans)).toBeGreaterThanOrEqual(reads);
  expect(scans.getNodesByKind ?? 0, JSON.stringify(scans)).toBeGreaterThanOrEqual(reads);
}, 120_000);

test.runIf(process.platform === 'linux')('a keyed sync records the keyed route and no whole-population work', async () => {
  const { checkout, directory, root } = await sharedFixture('keyed', goFiles);
  // Each whole scan the record counts, with the calls that reached it (a nonzero count is an R9 finding).
  const countWholeScan = record.countWholeScan;
  const counted: string[] = [];
  vi.spyOn(record, 'countWholeScan').mockImplementation(scan => {
    const before = record.syncRecordState()?.counters.wholeScansDuringResolve[scan] ?? 0;
    countWholeScan(scan);
    if ((record.syncRecordState()?.counters.wholeScansDuringResolve[scan] ?? 0) > before) {
      counted.push(`${scan} < ${(new Error().stack ?? '').split('\n').slice(2, 16).map(line => line.trim()).join(' < ')}`);
    }
  });
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  const keyed = readRecord(await recordedSync(checkout, directory, 'keyed-1'));
  console.log(JSON.stringify({ check: 'keyed-sync-record', record: keyed }));
  console.log(JSON.stringify({ check: 'keyed-whole-scan-calls', counted }));
  expect(keyed).toMatchObject({ invocation: 'keyed-1', pid: process.pid, route: 'keyed', reason: null, complete: true });
  expect(Number.isSafeInteger(keyed.version) && keyed.version > 0).toBe(true);
  const keyedWork = wholePopulation(keyed);
  expect(keyedWork, `keyed whole-population work ${JSON.stringify(keyedWork)}`).toEqual(zeroWholePopulation);
  expect(keyed.counters.replayRuns).toBe(1);
  expect(keyed.counters.exactAttempts).toBeGreaterThan(0);
  expect(keyed.counters.resolveOneCalls).toBeGreaterThan(0);

  const unchanged = readRecord(await recordedSync(checkout, directory, 'unchanged-1'));
  console.log(JSON.stringify({ check: 'unchanged-sync-record', record: unchanged }));
  expect(unchanged).toMatchObject({ invocation: 'unchanged-1', pid: process.pid, route: 'unchanged', reason: null, complete: true });
  expect(wholePopulation(unchanged)).toEqual(zeroWholePopulation);
  expect(unchanged.counters).toMatchObject({ replayRuns: 0, exactAttempts: 0, resolveOneCalls: 0 });
}, 120_000);

test.runIf(process.platform === 'linux')('a keyed Python sync counts the whole-project Python fingerprint (M2)', async () => {
  const { checkout, directory, root } = await sharedFixture('python', pythonFiles);
  await syncShared(checkout);
  fs.writeFileSync(path.join(root, pythonEdit[0]), pythonEdit[1]);
  const keyed = readRecord(await recordedSync(checkout, directory, 'python-keyed'));
  console.log(JSON.stringify({ check: 'python-keyed-sync-record', record: keyed }));
  expect(keyed.counters.wholeProjectPythonFingerprints).toBeGreaterThan(0);
  expect(keyed.route).toBe('keyed');
}, 120_000);

test.runIf(process.platform === 'linux')('forced exact replay shows every counter the oracle path reaches', async () => {
  const { checkout, directory, root } = await sharedFixture('exact', pythonFiles);
  await syncShared(checkout);
  const original = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(options => original({ ...options, forceExactReplay: true }));
  fs.writeFileSync(path.join(root, pythonEdit[0]), pythonEdit[1]);
  const exact = readRecord(await recordedSync(checkout, directory, 'forced-exact'));
  console.log(JSON.stringify({ check: 'forced-exact-sync-record', record: exact }));
  expect(exact.complete).toBe(true);
  expect(exact.counters.replayRuns).toBeGreaterThan(0);
  expect(exact.counters.exactReplays).toBeGreaterThan(0);
  expect(exact.counters.exactAttempts).toBeGreaterThan(0);
  expect(exact.counters.resolveOneCalls).toBeGreaterThan(0);
  expect(exact.counters.wholeGraphSynthesisCalls).toBeGreaterThan(0);
  expect(exact.counters.wholeProjectPythonFingerprints).toBeGreaterThan(0);
  // F3: the whole scans of F3's census that the oracle path reaches here (seen in
  // the b1f5-f3-green Job's record) each count.
  for (const scan of ['iterateNodesByKind', 'getDistinctFileLanguages', 'getNodeAndEdgeCount'] as const) {
    expect(exact.counters.wholeScansDuringResolve[scan], scan).toBeGreaterThan(0);
  }
}, 120_000);

test.runIf(process.platform === 'linux')('the harness knob runs one whole-graph synthesis inside a keyed sync', async () => {
  const { checkout, directory, root } = await sharedFixture('knob', goFiles);
  const synthesize = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
  vi.stubEnv('CODEGRAPH_HARNESS_FAULT', JSON.stringify({ wholeGraphSynthesis: 1 }));
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  const knob = readRecord(await recordedSync(checkout, directory, 'knob'));
  console.log(JSON.stringify({ check: 'knob-sync-record', record: knob }));
  expect(synthesize).toHaveBeenCalledTimes(1);
  expect(knob.counters.wholeGraphSynthesisCalls).toBe(1);
  expect(knob.route).toBe('keyed');
  // F3: the whole synthesis pass reads whole kind populations inside the resolve window.
  for (const scan of ['iterateNodesByKind', 'iterateNodesByKindIn'] as const) {
    expect(knob.counters.wholeScansDuringResolve[scan], scan).toBeGreaterThan(0);
  }
}, 120_000);

test.runIf(process.platform === 'linux')('the record takes the route of a noted exit and is written when the sync fails', async () => {
  const { checkout, directory, root } = await sharedFixture('exits', goFiles);
  const original = replay.replayOverlay;
  const exited = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original(options);
    // A sink that left the keyed route notes its exit; TaxWorker's sinks do this.
    record.noteSyncExit({ kind: 'RetryOrRefuse', reason: 'checkout-changed-during-sync' });
    return result;
  });
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  const refused = readRecord(await recordedSync(checkout, directory, 'exit'));
  expect(refused).toMatchObject({ route: 'refused:checkout-changed-during-sync', reason: 'checkout-changed-during-sync', complete: true });
  exited.mockRestore();

  vi.spyOn(replay, 'replayOverlay').mockRejectedValue(new Error('injected replay failure'));
  fs.writeFileSync(path.join(root, 'dispatch.go'), `${goFiles['dispatch.go']}func later() {}\n`);
  await expect(recordedSync(checkout, directory, 'failed')).rejects.toThrow('injected replay failure');
  const failed = readRecord(path.join(directory, 'record-failed.json'));
  expect(failed).toMatchObject({ invocation: 'failed', pid: process.pid, route: null, reason: null, complete: true });
}, 120_000);

test.runIf(process.platform === 'linux')('the sync never overwrites a file that already holds the record path', async () => {
  const { checkout, directory } = await sharedFixture('exclusive', goFiles);
  const file = path.join(directory, 'record-taken.json');
  fs.writeFileSync(file, 'held by another invocation\n');
  // The sync runs as it would without the variable; the record is not written.
  await expect(recordedSync(checkout, directory, 'taken')).resolves.toBe(file);
  expect(fs.readFileSync(file, 'utf8')).toBe('held by another invocation\n');
  const fresh = readRecord(await recordedSync(checkout, directory, 'fresh'));
  expect(fresh).toMatchObject({ invocation: 'fresh', route: 'unchanged', complete: true });
}, 120_000);

test.runIf(process.platform === 'linux')('worker-thread resolution counts reach the main thread record', () => {
  const directory = scratch('workers');
  const root = path.join(directory, 'project');
  fs.mkdirSync(root);
  const sources: Record<string, string> = {};
  for (let f = 0; f < 4; f++) {
    sources[`module${f}.ts`] = `export function helper${f}(): void {}\n` +
      Array.from({ length: 6 }, (_, m) => `export function caller${f}_${m}(): void { helper${(f + 1) % 4}(); }\n`).join('');
  }
  writeFiles(root, sources);
  const home = path.join(directory, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), CODEGRAPH_DIR: '.codegraph',
    CODEGRAPH_SHARED_DIR: '', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1',
    DO_NOT_TRACK: '1', NO_COLOR: '1' };
  const init = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, 'init', '--yes', root], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env,
  });
  expect(init.status, init.stdout + init.stderr).toBe(0);
  // The main thread of this child resolves nothing: every count comes from a worker.
  const script = `
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [dist, dbPath, root] = process.argv.slice(1);
const record = require(path.join(dist, 'shared/sync-record.js'));
const { ResolverPool } = require(path.join(dist, 'resolution/resolver-pool.js'));
(async () => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const nodes = db.prepare("SELECT id, file_path, language FROM nodes WHERE kind = 'function' ORDER BY id").all();
  db.close();
  const refs = nodes.map((node, i) => ({ fromNodeId: node.id, referenceName: 'helper0', referenceKind: 'calls',
    line: 1, column: i, filePath: node.file_path, language: node.language }));
  const finish = record.startSyncRecord();
  const pool = ResolverPool.tryCreate(dbPath, root);
  if (!pool) throw new Error('no resolver pool');
  let out;
  try { await pool.ready(); out = await pool.resolveBatch(refs); } finally { await pool.destroy(); }
  finish();
  const state = JSON.parse(require('node:fs').readFileSync(process.env.CODEGRAPH_SYNC_RECORD, 'utf8'));
  process.stdout.write(JSON.stringify({ refs: refs.length, results: out.resolved.length + out.unresolved.length, counters: state.counters }));
})().catch((error) => { console.error(error); process.exit(1); });
`;
  const child = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script, path.join(repoRoot, 'dist'),
    path.join(root, '.codegraph', 'codegraph.db'), root], {
    cwd: root, encoding: 'utf8', timeout: 120_000,
    env: { ...env, CODEGRAPH_RESOLVE_WORKERS: '2', CODEGRAPH_SYNC_RECORD: path.join(directory, 'worker-record.json') },
  });
  expect(child.status, child.stderr).toBe(0);
  const result = JSON.parse(child.stdout) as { refs: number; results: number; counters: record.SyncWorkCounters };
  console.log(JSON.stringify({ check: 'worker-sync-counts', result }));
  expect(result.refs).toBeGreaterThan(0);
  expect(result.results).toBeGreaterThan(0);
  expect(result.counters.exactAttempts).toBe(result.refs);
  expect(result.counters.resolveOneCalls).toBeGreaterThanOrEqual(result.refs);
}, 180_000);

/** A shared checkout of the Go fixture, built and (unless `initialize` is false) initialized by the CLI. */
function cliFixture(name: string, initialize = true) {
  const directory = scratch(name);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const home = path.join(directory, 'home');
  const config = path.join(home, '.config', 'codegraph');
  fs.mkdirSync(root);
  fs.mkdirSync(config, { recursive: true });
  commitFixture(root, goFiles);
  fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config), CODEGRAPH_DIR: '.codegraph',
    CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1',
    DO_NOT_TRACK: '1', NO_COLOR: '1' };
  for (const name of ['CODEGRAPH_SYNC_RECORD', 'CODEGRAPH_SYNC_RECORD_ID', 'CODEGRAPH_HARNESS_FAULT', 'CODEGRAPH_FAULT_PLAN', 'NODE_OPTIONS',
    'CODEGRAPH_NO_RELAUNCH', 'CODEGRAPH_WASM_RELAUNCHED', 'CODEGRAPH_LAUNCHER_PID']) {
    delete env[name];
  }
  // With the runtime flags the CLI runs the sync itself, without a relaunched child.
  const argv = (args: string[]) => [...WASM_RUNTIME_FLAGS, cli, ...args];
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, argv(args), {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...env, ...extra },
  });
  for (const args of [['base', 'build', '--repo', repo], ...(initialize ? [['init', '--yes']] : [])]) {
    const result = run(args);
    expect(result.status, `${args.join(' ')}: ${result.stdout}${result.stderr}`).toBe(0);
  }
  return { directory, root, env, argv, run };
}

test.runIf(process.platform === 'linux')('the CLI sync records its own pid and keeps its output and exit code', () => {
  const { directory, root, run } = cliFixture('cli');
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  const file = path.join(directory, 'cli-keyed.json');
  const keyed = run(['sync'], { CODEGRAPH_SYNC_RECORD: file, CODEGRAPH_SYNC_RECORD_ID: 'cli-keyed' });
  expect(keyed.status, keyed.stdout + keyed.stderr).toBe(0);
  const keyedRecord = readRecord(file);
  console.log(JSON.stringify({ check: 'cli-keyed-sync-record', pid: keyed.pid, record: keyedRecord }));
  // Run with the runtime flags, the CLI is not relaunched, so it names no launcher.
  expect(keyedRecord).toMatchObject({ invocation: 'cli-keyed', pid: keyed.pid, launcherPid: null, route: 'keyed', complete: true });
  expect(keyedRecord.pid).not.toBe(process.pid);

  const output = ({ status, stdout, stderr }: ReturnType<typeof run>) => ({ status, stdout, stderr });
  const plain = run(['sync']);
  expect(plain.status, plain.stdout + plain.stderr).toBe(0);
  const unchangedFile = path.join(directory, 'cli-unchanged.json');
  const recorded = run(['sync'], { CODEGRAPH_SYNC_RECORD: unchangedFile, CODEGRAPH_SYNC_RECORD_ID: 'cli-unchanged' });
  expect(output(recorded)).toEqual(output(plain));
  expect(readRecord(unchangedFile)).toMatchObject({ invocation: 'cli-unchanged', pid: recorded.pid, route: 'unchanged' });
  // A record path that cannot be created changes nothing either.
  const unwritable = run(['sync'], { CODEGRAPH_SYNC_RECORD: path.join(directory, 'missing', 'record.json'), CODEGRAPH_SYNC_RECORD_ID: 'x' });
  expect(output(unwritable)).toEqual(output(plain));
}, 240_000);

test.runIf(process.platform === 'linux')('a sync killed mid-way leaves a record without complete', async () => {
  const { directory, root, env, argv } = cliFixture('killed');
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  const file = path.join(directory, 'killed.json');
  const ready = path.join(directory, 'paused');
  const release = path.join(directory, 'release');
  const child = spawn(process.execPath, argv(['sync']), {
    cwd: root, stdio: 'ignore',
    env: { ...env, CODEGRAPH_SYNC_RECORD: file, CODEGRAPH_SYNC_RECORD_ID: 'killed', NODE_OPTIONS: `--require=${faults}`,
      CODEGRAPH_HARNESS_FAULT: '{}', CODEGRAPH_FAULT_PLAN: JSON.stringify({
        mode: 'pause', window: 'initial-verification', at: 'start', ready, release, timeoutMs: 60_000,
      }) },
  });
  const exited = new Promise<NodeJS.Signals | null>(resolve => child.on('exit', (_code, signal) => resolve(signal)));
  const deadline = Date.now() + 60_000;
  while (!fs.existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  try {
    // The sync holds inside its initial verification, after the record file was created.
    expect(fs.existsSync(ready)).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  } finally {
    child.kill('SIGKILL');
  }
  expect(await exited).toBe('SIGKILL');
  expect(isCompleteRecord(fs.readFileSync(file, 'utf8'))).toBe(false);
}, 240_000);

test.runIf(process.platform === 'linux')('an init that finds the overlay another init published syncs it inside a sync scope', async () => {
  const { directory, root, env, argv, run } = cliFixture('raced', false);
  const file = path.join(directory, 'raced.json');
  const ready = path.join(directory, 'paused');
  const release = path.join(directory, 'release');
  const late = spawn(process.execPath, argv(['init', '--yes']), {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, CODEGRAPH_SYNC_RECORD: file, CODEGRAPH_SYNC_RECORD_ID: 'raced', NODE_OPTIONS: `--require=${faults}`,
      CODEGRAPH_HARNESS_FAULT: '{}', CODEGRAPH_FAULT_PLAN: JSON.stringify({
        mode: 'pause', window: 'initial-verification', at: 'start', ready, release, timeoutMs: 60_000,
      }) },
  });
  let output = '';
  late.stdout.on('data', chunk => { output += chunk; });
  late.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise<number | null>(resolve => late.on('exit', code => resolve(code)));
  const deadline = Date.now() + 60_000;
  while (!fs.existsSync(ready) && late.exitCode === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  try {
    // The late init holds after its first overlay check, before it takes the checkout lock.
    expect(fs.existsSync(ready), output).toBe(true);
    const first = run(['init', '--yes']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    fs.writeFileSync(release, '');
  }
  expect(await exited, output).toBe(0);
  // It finds the overlay under the checkout lock and syncs it: the sync scope's record is written.
  expect(readRecord(file)).toMatchObject({ invocation: 'raced', route: 'unchanged', reason: null, complete: true });
}, 240_000);

test.runIf(process.platform === 'linux')('a relaunched CLI sync names the spawned process as its launcher', () => {
  const { directory, root, env } = cliFixture('relaunched');
  fs.writeFileSync(path.join(root, goEdit[0]), goEdit[1]);
  const file = path.join(directory, 'relaunched.json');
  // Without the runtime flags the CLI relaunches itself with them, and the relaunched child runs the sync.
  const child = spawnSync(process.execPath, [cli, 'sync'], {
    cwd: root, encoding: 'utf8', timeout: 120_000,
    env: { ...env, CODEGRAPH_SYNC_RECORD: file, CODEGRAPH_SYNC_RECORD_ID: 'relaunched' },
  });
  expect(child.status, child.stdout + child.stderr).toBe(0);
  const relaunched = readRecord(file);
  console.log(JSON.stringify({ check: 'cli-relaunched-sync-record', pid: child.pid, record: relaunched }));
  expect(relaunched).toMatchObject({ invocation: 'relaunched', launcherPid: child.pid, route: 'keyed', complete: true });
  expect(relaunched.pid).not.toBe(child.pid);
  // A launcher pid inherited by a process its launcher did not start is not that process's launcher.
  const unchangedFile = path.join(directory, 'inherited.json');
  const inherited = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, 'sync'], {
    cwd: root, encoding: 'utf8', timeout: 120_000,
    env: { ...env, CODEGRAPH_SYNC_RECORD: unchangedFile, CODEGRAPH_SYNC_RECORD_ID: 'inherited', CODEGRAPH_LAUNCHER_PID: String(child.pid) },
  });
  expect(inherited.status, inherited.stdout + inherited.stderr).toBe(0);
  expect(readRecord(unchangedFile)).toMatchObject({ invocation: 'inherited', pid: inherited.pid, launcherPid: null });
}, 240_000);
