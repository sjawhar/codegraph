/**
 * INFRA-6812 R9 repair plan, PR c2 (the ninth change log; 1.4 M2; the 191a
 * counters of 4.2): a keyed shared sync reads no whole population. While the
 * sync runs, each test counts the five QueryBuilder whole scans ruling 191a's
 * record counts and every whole-project Python root fingerprint
 * (`ReferenceResolver.getPythonRootFingerprint`, which `stampReplayMetadata`
 * runs over every discovered `.py` path), with the call that made each one.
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
import { expectKeyedTargetParity, runMemoCase, type MemoCase } from './shared-memo-fixture';

const WHOLE_SCANS = ['getAllFilePaths', 'getAllFiles', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes'] as const;
type Counter = (typeof WHOLE_SCANS)[number] | 'getPythonRootFingerprint';
const COUNTERS: readonly Counter[] = [...WHOLE_SCANS, 'getPythonRootFingerprint'];
const zero = (): Record<Counter, number> => Object.fromEntries(COUNTERS.map(name => [name, 0])) as Record<Counter, number>;

interface WholeScans {
  counts: Record<Counter, number>;
  /** Each counted call, with the frames that made it. */
  calls: string[];
  /** Shared syncs that ran inside the count. */
  syncs: number;
  /** Run `work` as if a shared sync were running (the instrument's own check). */
  during<T>(work: () => Promise<T>): Promise<T>;
}

/** Count each whole scan made while a shared sync runs, by wrapping the prototype methods. */
function countWholeScansDuringSync(): WholeScans {
  let open = 0;
  const scans: WholeScans = {
    counts: zero(),
    calls: [],
    syncs: 0,
    async during(work) {
      open++;
      try { return await work(); } finally { open--; }
    },
  };
  const count = (name: Counter) => {
    if (open === 0) return;
    scans.counts[name]++;
    scans.calls.push(`${name} < ${(new Error().stack ?? '').split('\n').slice(2, 16).map(line => line.trim()).join(' < ')}`);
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
    count('getPythonRootFingerprint');
    return fingerprint.apply(this, args);
  });
  const sync = init.syncShared;
  vi.spyOn(init, 'syncShared').mockImplementation(async (...args) => {
    scans.syncs++;
    return scans.during(() => sync(...args));
  });
  return scans;
}

function expectNoWholeScans(scans: WholeScans): void {
  expect(scans.syncs, 'shared syncs inside the count').toBe(1);
  expect.soft(scans.counts, `whole scans while the keyed sync ran:\n${scans.calls.join('\n')}`).toEqual(zero());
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

describe.runIf(process.platform === 'linux')('a keyed shared sync reads no whole population', () => {
  test.each(Object.keys(cases))('a keyed %s sync makes no whole scan and matches a fresh index', async language => {
    const scans = countWholeScansDuringSync();
    const run = await runMemoCase(cases[language]!);
    console.log(JSON.stringify({ check: 'keyed-whole-scans', language, counts: scans.counts, calls: scans.calls }));
    expectNoWholeScans(scans);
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
  const scans = countWholeScansDuringSync();
  write(spec.change);
  expect(await init.syncShared(checkout)).toBe(generation);
  expect(forced, 'the sync replayed the overlay').toHaveBeenCalled();
  return scans;
}

describe.runIf(process.platform === 'linux')('control: forced exact replay reaches the counters', () => {
  test.each(Object.keys(cases))('control: a forced exact %s sync counts its whole scans', async language => {
    const scans = await forcedExactSync(cases[language]!);
    console.log(JSON.stringify({ check: 'forced-exact-whole-scans', language, counts: scans.counts }));
    expect(scans.syncs).toBe(1);
    // The whole file list, and the whole-project Python root fingerprint that
    // stampReplayMetadata takes on the exact route whatever the language.
    expect(scans.counts.getAllFilePaths, scans.calls.join('\n')).toBeGreaterThan(0);
    expect(scans.counts.getPythonRootFingerprint, scans.calls.join('\n')).toBeGreaterThan(0);
  }, 180_000);

  // The instrument itself: each of the six counts under its own name inside a
  // sync, and nothing counts outside one.
  test('control: each counter counts under its own name inside a sync only', async () => {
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
        getPythonRootFingerprint: () => resolver.getPythonRootFingerprint([]),
      };
      const scans = countWholeScansDuringSync();
      for (const name of COUNTERS) calls[name]();
      expect(scans.counts).toEqual(zero());
      await scans.during(async () => COUNTERS.forEach((name, index) => {
        for (let n = 0; n <= index; n++) calls[name]();
      }));
      expect(scans.counts).toEqual(Object.fromEntries(COUNTERS.map((name, index) => [name, index + 1])));
    } finally {
      connection.close();
    }
  });
});
