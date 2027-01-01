/**
 * The two routes a shared sync takes when nothing it indexes changed (INFRA-6812,
 * R9 repair plan 1.3, PR b2; B2Review LOW-6 and inventory item 58).
 *
 * 1. An unchanged sync over an overlay with a delta keeps that overlay only when
 *    the predecessor proof accepts it (`isCurrentOverlay` in src/shared/init.ts).
 *    A refusal of the proof routes the sync to replay, which reports why; any
 *    other error there is a defect and reaches the caller (M5, b1's condition on
 *    sink tests): each test first shows its injection fired. An input the proof
 *    cannot read (RetryOrRefuse, ruling 136 §5) refuses the sync before any
 *    replay, as it does on every other route (B2 review batch 3 L-4).
 * 2. The keyed route from the base over a tree with no change publishes the
 *    staged first predecessor. That overlay must read, through
 *    `project_metadata`, the frameworks a fresh index of the same tree records.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { prepareOverlayInputReceipt } from '../src/shared/overlay-input-receipt';
import * as replay from '../src/shared/replay';
import * as predecessorProof from '../src/shared/replay-predecessor-proof';
import { IncompatibleOrDamaged, RetryOrRefuse } from '../src/shared/replay-refusals';
import { compareSnapshot } from '../src/shared/snapshot';
import { generationDirectory, overlayPath, readManifest, SharedIndexError } from '../src/shared/store';
import { GO_MODULE, GO_TREE, goMod, openReadOnly, sharedFixture, stockIndex, withEnv } from './shared-metadata-fixture';

const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests. These readers need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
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

// ---------------------------------------------------------------------------
// 1. The current-overlay proof of an unchanged sync.

const readerPath = 'reader.py';
const reader = (target: string) => `import changing_provider\n\ndef read_provider():\n    return changing_provider.${target}()\n`;
const files = {
  'changing_provider.py': 'def existing_action():\n    return 1\n\ndef intermediate_action():\n    return 3\n',
  [readerPath]: reader('existing_action'),
};

/**
 * A committed shared checkout, its base, the clean overlay, and one keyed edit
 * published over it: the overlay then has a delta, so the next sync with no
 * change asks the current-overlay proof whether to keep it.
 */
async function overlayWithDelta(repo: string) {
  const directory = scratch('codegraph-unchanged-overlay-');
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  // Census mode: an edit-shape exit on the way is recorded and the sync continues, as in production.
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'census'));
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
  if (!checkout) throw new Error('UNKNOWN: the shared fixture did not bind to its store');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  write(root, readerPath, reader('intermediate_action'));
  expect(await syncShared(checkout)).toBe(generation);
  return { checkout, generation, directory };
}

/**
 * Make the current-overlay proof's coverage read throw `error` once, on a call
 * from `isCurrentOverlay`; every other call (the replay's own proof) runs the
 * original. `fired` counts the injections, `calls` the matching calls.
 */
function injectCurrentOverlayProof(error: unknown): { fired: number; calls: number } {
  const state = { fired: 0, calls: 0 };
  const original = predecessorProof.readProvenPriorCoverage;
  vi.spyOn(predecessorProof, 'readProvenPriorCoverage').mockImplementation((...args) => {
    if (/\bisCurrentOverlay\b/.test(new Error().stack ?? '')) {
      state.calls++;
      if (state.fired === 0) {
        state.fired++;
        throw error;
      }
    }
    return original(...args);
  });
  return state;
}

function countReplays(): { runs: number } {
  const state = { runs: 0 };
  const original = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    state.runs++;
    return original(options);
  });
  return state;
}

function settle(run: Promise<unknown>): Promise<unknown> {
  return run.then(() => 'the sync resolved', (error: unknown) => error);
}

const describeOutcome = (outcome: unknown) => outcome instanceof Error ? `${outcome.name}: ${outcome.message}` : String(outcome);

linuxTest('a TypeError in the current-overlay proof of an unchanged sync propagates', async () => {
  const { checkout } = await overlayWithDelta('github.com/example/unchanged-overlay-defect');
  const replays = countReplays();
  const defect = new TypeError('injected current-overlay proof defect');
  const injected = injectCurrentOverlayProof(defect);
  const outcome = await settle(syncShared(checkout));
  const observed = `outcome ${describeOutcome(outcome)}; replays ${replays.runs}`;
  expect(injected.fired, `the injection in isCurrentOverlay fired; ${observed}`).toBe(1);
  expect(outcome, `the sync passes the defect on, not a replay; ${observed}`).toBe(defect);
}, 180_000);

linuxTest('a refusal of the current-overlay proof still routes an unchanged sync to replay', async () => {
  // Control for the narrowing: the proof's own refusal is not a defect.
  const { checkout, generation } = await overlayWithDelta('github.com/example/unchanged-overlay-refusal');
  const replays = countReplays();
  const injected = injectCurrentOverlayProof(new IncompatibleOrDamaged('damaged-prior-dependency-receipt'));
  const outcome = await settle(syncShared(checkout));
  const observed = `outcome ${describeOutcome(outcome)}; replays ${replays.runs}`;
  expect(injected.fired, `the injection in isCurrentOverlay fired; ${observed}`).toBe(1);
  expect(outcome, observed).toBe('the sync resolved');
  expect(replays.runs, `the refused proof sends the sync to replay; ${observed}`).toBeGreaterThan(0);
  expect(await syncShared(checkout)).toBe(generation);
}, 180_000);

linuxTest('an unreadable input in the current-overlay proof refuses the sync', async () => {
  // RetryOrRefuse is a refusal of the sync (ruling 136 §5), not a proof that the overlay is stale.
  const { checkout } = await overlayWithDelta('github.com/example/unchanged-overlay-unreadable');
  const before = fs.statSync(overlayPath(checkout)).ino;
  const replays = countReplays();
  const injected = injectCurrentOverlayProof(new RetryOrRefuse('unreadable-required-input'));
  const outcome = await settle(syncShared(checkout));
  const observed = `outcome ${describeOutcome(outcome)}; replays ${replays.runs}`;
  expect(injected.fired, `the injection in isCurrentOverlay fired; ${observed}`).toBe(1);
  expect(replays.runs, `the unreadable input refuses before any replay; ${observed}`).toBe(0);
  expect(outcome instanceof SharedIndexError && { state: outcome.state, detail: outcome.detail },
    `the sync refuses with the unreadable input's reason; ${observed}`)
    .toEqual({ state: 'needs-rebase', detail: 'Sync refused (unreadable-required-input)' });
  expect(fs.statSync(overlayPath(checkout)).ino, 'nothing was published over the overlay').toBe(before);
}, 180_000);

// ---------------------------------------------------------------------------
// 2. The keyed unchanged route from the base.

/** GoFrame is detected from its module in go.mod, so a fresh index records a framework. */
const GOFRAME_TREE = { ...GO_TREE, 'go.mod': goMod(GO_MODULE, '\nrequire github.com/gogf/gf/v2 v2.7.0\n') };

linuxTest('the keyed route from the base over an unchanged tree publishes the frameworks a fresh index records', async () => {
  const directory = scratch('codegraph-unchanged-from-base-');
  const fixture = await sharedFixture(directory, 'unchanged-from-base', GOFRAME_TREE);
  const workArea = path.join(directory, 'work');
  fs.mkdirSync(workArea);
  // The options publishOverlay passes for a checkout with no published delta (the
  // base is its predecessor), over a checkout that differs from the base in no input.
  const result = await withEnv(fixture.environment, async () => {
    const manifest = readManifest(fixture.checkout.repoDir, fixture.generation);
    const base = path.join(generationDirectory(fixture.checkout.repoDir, fixture.generation), 'codegraph.db');
    const delta = compareSnapshot(fixture.root, {
      commit: manifest.commit, inputs: manifest.extractionInputs, blobs: {}, files: manifest.files,
    });
    const receipt = prepareOverlayInputReceipt(manifest.extractionInputs, delta.snapshot.inputs);
    return replay.replayOverlay({
      checkoutRoot: fixture.root, baseDbPath: base, added: delta.added, changed: delta.changed, deleted: delta.deleted,
      workArea, verificationInputs: delta.snapshot.inputs, reuseSourceScan: true,
      basePredecessor: manifest.resolutionInputs, discovery: receipt.discovery, onlyAddedInputs: true,
    });
  });
  // Reach: the keyed route from the base, with nothing to extract, publishing the staged predecessor.
  expect({ execution: result.replayWork.dependencyExecution, changed: result.changedPaths,
    kind: result.publication?.kind, inPlace: result.publication?.apply !== undefined, stage: path.basename(result.stageDbPath) })
    .toEqual({ execution: expect.objectContaining({ route: 'keyed' }),
      changed: [], kind: 'patched', inPlace: false, stage: 'first-overlay.db' });

  const fresh = openReadOnly(await stockIndex(fixture.root, fixture.stock('.codegraph-fresh')));
  const staged = openReadOnly(result.stageDbPath);
  try {
    const want = new QueryBuilder(fresh, false).getAllMetadata();
    const got = new QueryBuilder(staged, false).getAllMetadata();
    const keys = Object.keys(want).filter(key => key.includes('framework')).sort();
    // The population: a fresh index of this tree records its frameworks, GoFrame among them.
    expect(keys.length, `UNKNOWN: a fresh index records no framework key: ${JSON.stringify(want)}`).toBeGreaterThan(0);
    expect(keys.some(key => /gogf|goframe/i.test(want[key] ?? '')),
      `UNKNOWN: the fresh index did not detect GoFrame: ${JSON.stringify(Object.fromEntries(keys.map(key => [key, want[key]])))}`)
      .toBe(true);
    expect(Object.fromEntries(keys.map(key => [key, got[key] ?? null])), 'the staged overlay\'s framework keys')
      .toEqual(Object.fromEntries(keys.map(key => [key, want[key]])));
  } finally {
    staged.close();
    fresh.close();
  }
}, 300_000);
