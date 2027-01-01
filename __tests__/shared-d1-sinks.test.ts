// D1 sinks (R9 repair plan 1.3 "D1, every sink", reviewer R1, M5; B1Lead decision 4).
// Each test reaches one sink from a shared sync entry (initShared or syncShared)
// and injects a TypeError into the step the sink guards. It first shows that
// the injection fired, so a test that never reaches its sink fails, and then
// that the sync rejects with the same TypeError object: a sink narrows to the
// refusals it routes, and any other error is a defect that propagates (M5).
//
// Census mode (CODEGRAPH_EDIT_SHAPE_CENSUS) is on in every test, so an
// edit-shape exit on the way to a sink is recorded and the sync continues, as
// it does in production.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as bundleCoordinates from '../src/shared/replay-bundle-coordinates';
import { generationDirectory } from '../src/shared/store';

const directories: string[] = [];
let census = '';

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  census = scratch('codegraph-d1-sinks-census-');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', census);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const linuxTest = test.runIf(process.platform === 'linux');

function scratch(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

/** A committed shared checkout and its base; the caller runs the first init. */
async function prepare(repo: string, files: Record<string, string>) {
  const directory = scratch('codegraph-d1-sinks-');
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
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
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  return { checkout, generation, root, directory, base };
}

/**
 * Make `name` of `owner` throw `error` on the first call whose stack matches
 * `caller` (the step a sink guards); every other call runs the original.
 * `fired` counts injections and `calls` counts the matching calls, so a test
 * proves the guarded step ran before it reads the sync's outcome.
 */
function injectAt<T extends object>(owner: T, name: string, caller: RegExp, error: unknown): { fired: number; calls: number } {
  const state = { fired: 0, calls: 0 };
  const target = owner as Record<string, (...args: unknown[]) => unknown>;
  const original = target[name]!;
  vi.spyOn(target, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (caller.test(new Error().stack ?? '')) {
      state.calls++;
      if (state.fired === 0) {
        state.fired++;
        throw error;
      }
    }
    return original.apply(this, args);
  });
  return state;
}

interface ReplayRun {
  basePredecessor: boolean;
  previousOverlay: boolean;
  forced: boolean;
  settled?: string;
  work?: unknown;
}

/** Record each replay's route (for the reach assertions and their failure messages); `force` forces exact replay. */
function observeReplays(force = false): ReplayRun[] {
  const runs: ReplayRun[] = [];
  const original = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const run: ReplayRun = { basePredecessor: options.basePredecessor !== undefined,
      previousOverlay: options.previousOverlayPath !== undefined, forced: force || options.forceExactReplay === true };
    runs.push(run);
    try {
      const result = await original(force ? { ...options, forceExactReplay: true } : options);
      const work = result.replayWork as unknown as Record<string, { route?: string; result?: string; reason?: string } | string | undefined>;
      const brief = (value: unknown) => {
        if (typeof value !== 'object' || value === null) return value;
        const { route, result: outcome, reason } = value as { route?: string; result?: string; reason?: string };
        return { route, result: outcome, reason };
      };
      run.settled = result.publication ? `published ${result.publication.kind}` : 'replayed';
      run.work = { dependency: brief(work.dependencyExecution), affected: brief(work.affectedExecution),
        transitive: brief(work.transitiveExecution), sparse: work.sparsePublicationFallback };
      return result;
    } catch (error) {
      run.settled = `threw ${String(error)}`;
      throw error;
    }
  });
  return runs;
}

function exits(): string[] {
  const file = path.join(census, `exits-${process.pid}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map(line => { const { class: kind, reason, site } = JSON.parse(line); return `${kind} ${reason} ${site}`; });
}

function settle(run: Promise<unknown>): Promise<unknown> {
  return run.then(() => 'the sync resolved', (error: unknown) => error);
}

function evidence(runs: readonly ReplayRun[], outcome: unknown): string {
  return JSON.stringify({ outcome: outcome instanceof Error ? `${outcome.name}: ${outcome.message}` : outcome, runs, exits: exits() });
}

// ---------------------------------------------------------------------------
// Fixtures.

// The Python checkout of shared-predecessor-proof.test.ts: its first edit after
// a clean init is keyed from the base (basePredecessor) and publishes a patch.
const readerPath = 'reader.py';
const reader = (target: string) => `import changing_provider\n\ndef read_provider():\n    return changing_provider.${target}()\n`;
const synthesisFiles = {
  'changing_provider.py': 'def existing_action():\n    return 1\n\ndef alternate_action():\n    return 2\n\n' +
    'def intermediate_action():\n    return 3\n',
  [readerPath]: reader('existing_action'),
  'go.mod': 'module example.com/background\n\ngo 1.22\n',
  'owners.go': 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n',
  'methods.go': 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n',
};

async function firstEditFixture() {
  const fixture = await prepare('github.com/example/d1-sinks-first-edit', synthesisFiles);
  expect(await initShared(fixture.checkout)).toBe(fixture.generation);
  write(fixture.root, readerPath, reader('intermediate_action'));
  return fixture;
}

// ---------------------------------------------------------------------------
// Sinks that already narrowed before D1 (task step 2, B1Lead decision 4): guards.

linuxTest('a TypeError publishing the initial reference order propagates', async () => {
  // The dirty initialization of shared-dependency-execution.test.ts "seeds keyed
  // sync from a forced exact dirty initialization": its exact build publishes the
  // initial reference order, whose catch routes only order refusals.
  const provider = 'def existing_action():\n    return 1\n';
  const fixture = await prepare('github.com/example/d1-sinks-initial-order', {
    'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
    'changing_provider.py': provider,
    'go.mod': 'module example.com/background\n\ngo 1.22\n',
  });
  write(fixture.root, 'changing_provider.py', `${provider}\ndef parked():\n    missing_probe()\n    missing_probe()\n`);
  const runs = observeReplays(true);
  const defect = new TypeError('injected initial-order defect');
  const injected = injectAt(bundleCoordinates, 'seedBundleOrder', /replay-initial-reference-order\.ts/, defect);
  const outcome = await settle(initShared(fixture.checkout));
  expect(injected.fired, evidence(runs, outcome)).toBe(1);
  expect(outcome).toBe(defect);
}, 120_000);

linuxTest('a TypeError publishing a keyed patch propagates', async () => {
  const { checkout } = await firstEditFixture();
  const runs = observeReplays();
  const defect = new TypeError('injected publication defect');
  // The late revalidation of a keyed publication; init.ts retries only a publication refusal.
  const injected = injectAt(replay, 'verifyReplayWitnesses', /publishOverlay/, defect);
  const outcome = await settle(syncShared(checkout));
  expect(injected.fired, evidence(runs, outcome)).toBe(1);
  // The first replay was keyed and returned a publication: the retry catch acts only when one exists.
  expect(runs[0]?.settled, 'the keyed replay returned a publication').toMatch(/^published /);
  expect(outcome).toBe(defect);
}, 120_000);

linuxTest('a TypeError in a first keyed edit from the base propagates', async () => {
  // basePredecessor is set: the dependency patch's own catch and replayOverlay's
  // catch are on the way out, and each passes only a refusal.
  const { checkout } = await firstEditFixture();
  const runs = observeReplays();
  const defect = new TypeError('injected keyed synthesis defect');
  const injected = injectAt(ReferenceResolver.prototype, 'runHarnessWholeGraphSynthesis', /tryDependencyPatch/, defect);
  const outcome = await settle(syncShared(checkout));
  expect(injected.fired, evidence(runs, outcome)).toBe(1);
  expect(runs.map(run => run.basePredecessor), 'one replay, from the base predecessor').toEqual([true]);
  expect(outcome).toBe(defect);
}, 120_000);
