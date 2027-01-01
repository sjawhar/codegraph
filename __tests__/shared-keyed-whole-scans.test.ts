/**
 * INFRA-6812 R9 repair plan, PR c2 (the ninth change log; 1.4 M2; the 191a
 * counters of 4.2): a keyed shared sync reads no whole population.
 *
 * Each test counts the five QueryBuilder whole scans ruling 191a's record
 * counts while resolution runs (`ReferenceResolver.resolveAndPersistBatched`
 * inside a shared sync, the record's resolve window), and every whole-project
 * Python root fingerprint the sync takes (`getPythonRootFingerprint` over the
 * whole discovered list or over the index; a call with an empty list reads
 * only the top-level build configs and is not counted, as the record does).
 * The scans the sync makes outside the resolve window (framework detection,
 * healing of zero-node rows) are logged, not asserted: C2Lead reported them
 * to R9Lead-4 as a finding outside c2.
 *
 * Each keyed case also takes the keyed route and publishes the graph a fresh
 * index of the target has. The positive control forces exact replay on the
 * same fixtures, so a zero is not the reading of a blind instrument.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import * as init from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoRun } from './shared-memo-fixture';

const WHOLE_SCANS = ['getAllFilePaths', 'getAllFiles', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes'] as const;
type Scan = (typeof WHOLE_SCANS)[number];
type Counter = Scan | 'getPythonRootFingerprint';
const COUNTERS: readonly Counter[] = [...WHOLE_SCANS, 'getPythonRootFingerprint'];
const zeroScans = (): Record<Scan, number> => Object.fromEntries(WHOLE_SCANS.map(name => [name, 0])) as Record<Scan, number>;
const zero = (): Record<Counter, number> => Object.fromEntries(COUNTERS.map(name => [name, 0])) as Record<Counter, number>;

/** Where a counted scan came from, by the first frame that names a known reader. */
const ORIGINS = [
  ['manual-mocks', /\.manualMockNames \(/],
  ['declaration-files', /\bscanDeclarationFiles \(|\.declarationFiles \(/],
  ['python-module-index', /\bbuildPythonModuleIndex \(/],
] as const;
type Origin = (typeof ORIGINS)[number][0] | 'other';

interface Call {
  name: Counter;
  window: 'resolve' | 'sync';
  origin: Origin;
  stack: string;
}

interface WholeScans {
  /** The five scans made while resolution ran inside a shared sync. */
  resolve: Record<Scan, number>;
  /** Every counter while a shared sync ran, resolve window included. */
  sync: Record<Counter, number>;
  calls: Call[];
  /** Shared syncs, and resolve windows opened inside one. */
  syncs: number;
  resolves: number;
  /** Run `work` as if a shared sync, or resolution inside one, were running (the instrument's own check). */
  syncing<T>(work: () => Promise<T>): Promise<T>;
  resolving<T>(work: () => Promise<T>): Promise<T>;
}

function originOf(stack: string): Origin {
  for (const [origin, frame] of ORIGINS) if (frame.test(stack)) return origin;
  return 'other';
}

/** Count each whole scan by wrapping the prototype methods; the windows open with the shared sync and resolution. */
function countWholeScans(): WholeScans {
  let syncOpen = 0;
  let resolveOpen = 0;
  const scans: WholeScans = {
    resolve: zeroScans(),
    sync: zero(),
    calls: [],
    syncs: 0,
    resolves: 0,
    async syncing(work) {
      syncOpen++;
      try { return await work(); } finally { syncOpen--; }
    },
    async resolving(work) {
      resolveOpen++;
      try { return await work(); } finally { resolveOpen--; }
    },
  };
  const count = (name: Counter) => {
    if (syncOpen === 0) return;
    const window = resolveOpen > 0 && name !== 'getPythonRootFingerprint' ? 'resolve' : 'sync';
    scans.sync[name]++;
    if (window === 'resolve') scans.resolve[name as Scan]++;
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 24;
    const frames = (new Error().stack ?? '').split('\n').slice(2).map(line => line.trim());
    Error.stackTraceLimit = limit;
    const stack = frames.join(' < ');
    scans.calls.push({ name, window, origin: originOf(stack), stack });
  };
  for (const name of WHOLE_SCANS) {
    const original = QueryBuilder.prototype[name] as (this: QueryBuilder, ...args: unknown[]) => unknown;
    vi.spyOn(QueryBuilder.prototype, name).mockImplementation(function (this: QueryBuilder, ...args: unknown[]) {
      count(name);
      return original.apply(this, args);
    } as never);
  }
  const fingerprint = ReferenceResolver.prototype.getPythonRootFingerprint;
  vi.spyOn(ReferenceResolver.prototype, 'getPythonRootFingerprint').mockImplementation(function (
    this: ReferenceResolver, ...args: Parameters<ReferenceResolver['getPythonRootFingerprint']>
  ) {
    // No list reads the index; an empty list reads the top-level configs only.
    const [discovered] = args;
    if (!discovered || discovered.length > 0) count('getPythonRootFingerprint');
    return fingerprint.apply(this, args);
  });
  const resolve = ReferenceResolver.prototype.resolveAndPersistBatched;
  vi.spyOn(ReferenceResolver.prototype, 'resolveAndPersistBatched').mockImplementation(function (
    this: ReferenceResolver, ...args: Parameters<ReferenceResolver['resolveAndPersistBatched']>
  ) {
    if (syncOpen > 0) scans.resolves++;
    return scans.resolving(() => resolve.apply(this, args));
  });
  const sync = init.syncShared;
  vi.spyOn(init, 'syncShared').mockImplementation(async (...args) => {
    scans.syncs++;
    return scans.syncing(() => sync(...args));
  });
  return scans;
}

function calls(scans: WholeScans, window: Call['window'], origin?: Origin): string[] {
  return scans.calls.filter(call => call.window === window && (origin === undefined || call.origin === origin))
    .map(call => `${call.name} [${call.origin}] < ${call.stack}`);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// The keyed Go sync of b1's record test (from shared-go-func-field-sync): the
// field's new type makes `h.Run()` dispatch to the function `newHook` stores.
const goCase: MemoCase = {
  before: {
    'go.mod': 'module example.com/hooks\n\ngo 1.22\n',
    'hook.go': 'package hooks\n\ntype Hook struct {\n    Run any\n}\n\nfunc checkHook() { checkWiring() }\n',
    'dispatch.go': 'package hooks\nfunc dispatchLater(h *Hook) { h.Run() }\nfunc dispatchEarlier(h *Hook) { h.Run() }\nfunc checkWiring() {}\n',
    'wiring.go': 'package hooks\nfunc first() {}\nfunc second() {}\nfunc newHook() *Hook {\n    checkWiring()\n    return &Hook{Run: first}\n}\n',
  },
  change: { 'hook.go': 'package hooks\n\ntype Hook struct {\n    Run func()\n}\n\nfunc checkHook() { checkWiring() }\n' },
};

// A TypeScript project with an ambient module (shared-memo-deps-b, the witnessed
// call reader): the change ends the block before `helper`, which becomes global.
const tsCase: MemoCase = {
  before: {
    'pkg/package.json': '{ "name": "pkg" }\n',
    'pkg/types.d.ts': "declare module 'x' {\n  export {};\n  function other(): void;\n  function helper(): void;\n}\n",
    'main.ts': 'other();\nhelper();\n',
  },
  change: { 'pkg/types.d.ts': "declare module 'x' {\n  export {};\n  function other(): void;\n} function helper(): void;\n\n" },
};

// The keyed Python sync of b1's record test: the provider gains the function the reader calls.
const provider = 'def existing_action():\n    return 1\n';
const pythonCase: MemoCase = {
  before: {
    'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
    'changing_provider.py': provider,
  },
  change: { 'changing_provider.py': `${provider}\ndef new_action():\n    return 2\n` },
};

const cases: Record<string, MemoCase> = { Go: goCase, TypeScript: tsCase, Python: pythonCase };

interface KeyedRun {
  scans: WholeScans;
  run: MemoRun;
}

// One keyed sync per language; each test below reads its counts.
const keyedRuns = new Map<string, Promise<KeyedRun>>();
function keyedRun(language: string): Promise<KeyedRun> {
  let pending = keyedRuns.get(language);
  if (!pending) {
    pending = (async () => {
      const scans = countWholeScans();
      const run = await runMemoCase(cases[language]!);
      console.log(JSON.stringify({
        check: 'keyed-whole-scans', language, syncs: scans.syncs, resolves: scans.resolves,
        resolve: scans.resolve, sync: scans.sync, routes: run.routes,
        calls: scans.calls.map(call => `${call.window} ${call.name} [${call.origin}] < ${call.stack}`),
      }));
      return { scans, run };
    })();
    keyedRuns.set(language, pending);
  }
  return pending;
}

/** The count read the keyed sync's resolve window: one sync, at least one resolution inside it. */
function expectResolveWindow(scans: WholeScans): void {
  expect(scans.syncs, 'shared syncs inside the count').toBe(1);
  expect(scans.resolves, 'resolutions inside the keyed sync').toBeGreaterThan(0);
}

describe.runIf(process.platform === 'linux')('a keyed shared sync reads no whole population', () => {
  test.each(Object.keys(cases))('a keyed %s sync reads the manual mocks without a whole scan', async language => {
    const { scans } = await keyedRun(language);
    expectResolveWindow(scans);
    expect(calls(scans, 'resolve', 'manual-mocks'), 'whole scans manualMockNames made while the keyed sync resolved').toEqual([]);
  }, 180_000);

  test.each(Object.keys(cases))('a keyed %s sync reads the declaration files without a whole scan', async language => {
    const { scans } = await keyedRun(language);
    expectResolveWindow(scans);
    expect(calls(scans, 'resolve', 'declaration-files'), 'whole scans the declaration-file list made while the keyed sync resolved').toEqual([]);
  }, 180_000);

  test.each(Object.keys(cases))('a keyed %s sync takes no whole-project Python fingerprint', async language => {
    const { scans } = await keyedRun(language);
    expect(scans.syncs, 'shared syncs inside the count').toBe(1);
    expect(scans.sync.getPythonRootFingerprint, calls(scans, 'sync').filter(call => call.startsWith('getPythonRootFingerprint')).join('\n')).toBe(0);
  }, 180_000);

  test.each(Object.keys(cases))('a keyed %s sync makes no whole scan while it resolves and matches a fresh index', async language => {
    const { scans, run } = await keyedRun(language);
    expectResolveWindow(scans);
    expect.soft(scans.resolve, `whole scans while the keyed sync resolved:\n${calls(scans, 'resolve').join('\n')}`).toEqual(zeroScans());
    expectKeyedTargetParity(run);
  }, 180_000);
});

// Positive control: the same edits under forced exact replay, which reads the
// whole population, so each counter the oracle path reaches reads nonzero.
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function forcedExactSync(spec: MemoCase): Promise<WholeScans> {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-keyed-whole-scans-'));
  directories.push(directory);
  const repo = 'github.com/example/keyed-whole-scans';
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
  const write = (files: Record<string, string | null>) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      if (text === null) fs.rmSync(path.join(root, file));
      else fs.writeFileSync(path.join(root, file), text);
    }
  };
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(spec.before);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('The fixture was not configured for shared CodeGraph');
  const { generation } = await buildBase(repo);
  expect(await init.initShared(checkout)).toBe(generation);
  const original = replay.replayOverlay;
  const forced = vi.spyOn(replay, 'replayOverlay').mockImplementation(options => original({ ...options, forceExactReplay: true }));
  const scans = countWholeScans();
  write(spec.change);
  expect(await init.syncShared(checkout)).toBe(generation);
  expect(forced, 'the sync replayed the overlay').toHaveBeenCalled();
  return scans;
}

describe.runIf(process.platform === 'linux')('control: forced exact replay reaches the counters', () => {
  test.each(Object.keys(cases))('control: a forced exact %s sync counts its whole scans', async language => {
    const scans = await forcedExactSync(cases[language]!);
    console.log(JSON.stringify({ check: 'forced-exact-whole-scans', language, resolves: scans.resolves, resolve: scans.resolve, sync: scans.sync }));
    expect(scans.syncs).toBe(1);
    expect(scans.resolves, 'resolutions inside the forced exact sync').toBeGreaterThan(0);
    // The whole file list while resolving (the caches exact resolution warms),
    // and the whole-project Python root fingerprint that stampReplayMetadata
    // takes on the exact route whatever the language.
    expect(scans.resolve.getAllFilePaths, calls(scans, 'resolve').join('\n')).toBeGreaterThan(0);
    expect(scans.sync.getPythonRootFingerprint, calls(scans, 'sync').join('\n')).toBeGreaterThan(0);
  }, 180_000);

  // The instrument itself: inside a sync each counter counts under its own
  // name; the five scans count in the resolve window only while resolution
  // runs; a fingerprint over an empty list does not count; nothing counts
  // outside a sync, resolution included.
  test('control: each counter counts under its own name, in its window only', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-keyed-whole-scans-hooks-'));
    directories.push(directory);
    const connection = DatabaseConnection.initialize(path.join(directory, 'scans.db'));
    try {
      const queries = new QueryBuilder(connection.getDb());
      const resolver = new ReferenceResolver(directory, queries);
      const calls: Record<Counter, () => unknown> = {
        getAllFilePaths: () => queries.getAllFilePaths(),
        getAllFiles: () => queries.getAllFiles(),
        getAllNodeNames: () => queries.getAllNodeNames(),
        iterateNodeNames: () => [...queries.iterateNodeNames()],
        getAllNodes: () => queries.getAllNodes(),
        getPythonRootFingerprint: () => resolver.getPythonRootFingerprint(['module.py']),
      };
      const scans = countWholeScans();
      for (const name of COUNTERS) calls[name]();
      await scans.resolving(async () => { for (const name of COUNTERS) calls[name](); });
      expect(scans.sync).toEqual(zero());
      expect(scans.resolve).toEqual(zeroScans());
      await scans.syncing(async () => {
        for (const name of WHOLE_SCANS) calls[name]();
        resolver.getPythonRootFingerprint([]);
        resolver.getPythonRootFingerprint();
        await scans.resolving(async () => COUNTERS.forEach((name, index) => {
          for (let n = 0; n <= index; n++) calls[name]();
        }));
      });
      expect(scans.resolve).toEqual({ getAllFilePaths: 1, getAllFiles: 2, getAllNodeNames: 3, iterateNodeNames: 4, getAllNodes: 5 });
      // Outside resolution: each scan once, and the fingerprint with no list,
      // which counts and reads the file list once (getAllFilePaths 1 + 1 + 1).
      expect(scans.sync).toEqual({
        getAllFilePaths: 3, getAllFiles: 3, getAllNodeNames: 4, iterateNodeNames: 5, getAllNodes: 6, getPythonRootFingerprint: 7,
      });
    } finally {
      connection.close();
    }
  });
});
