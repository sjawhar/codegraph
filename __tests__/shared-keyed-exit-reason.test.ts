/**
 * The route reason a replay reports is the exit the sync recorded (INFRA-6812,
 * R9 repair plan 1.3, PR b2; B2Review LOW-1).
 *
 * `replayOverlay` reports why it left the keyed route in
 * `replayWork.dependencyExecution.reason`, and the 191a sync record keeps the
 * first exit the sync noted. The two must name the same exit. A caller outside
 * a sync that gives no discovery gets the exact oracle, with no keyed-route
 * reason at all.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { compareSnapshot } from '../src/shared/snapshot';
import { generationDirectory, readManifest } from '../src/shared/store';

const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests. These syncs need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const linuxTest = test.runIf(process.platform === 'linux');

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

// The base resolves `@/pick` without a tsconfig.json, so it records the missing,
// ignored tsconfig.json as a resolver input. Writing it changes that input and no
// extraction input.
const files = {
  '.gitignore': '/tsconfig.json\n',
  'entry.ts': 'import "@/pick";\n',
  'alt/pick.ts': 'export function pick() { return 1; }\n',
  'src/pick.ts': 'export function pick() { return 2; }\n',
  'quiet.py': 'def quiet():\n    return 0\n',
};
const tsconfig = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['alt/*'] } } });

/** A committed shared checkout, its base and its clean overlay (no delta: the base is the keyed predecessor). */
async function cleanCheckout(repo: string): Promise<{ checkout: SharedCheckout; generation: string; directory: string }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-keyed-exit-reason-'));
  directories.push(directory);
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
  if (!checkout) throw new Error('UNKNOWN: the shared fixture did not bind to its store');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory };
}

linuxTest('a changed base resolver input reports the exit the sync record keeps', async () => {
  const { checkout, directory } = await cleanCheckout('github.com/example/keyed-exit-base-input');
  const census = path.join(directory, 'census');
  const recordPath = path.join(directory, 'record.json');
  // Census mode: the edit-shape exit is recorded and the sync continues, as in production.
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', census);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', recordPath);
  write(checkout.root, 'quiet.py', 'def quiet():\n    return 1\n');
  // The sync checks the base's resolver inputs before it replays. The input changes
  // after that check and before the keyed route checks it again (a concurrent edit).
  const executions: unknown[] = [];
  const original = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    if (executions.length === 0) write(checkout.root, 'tsconfig.json', tsconfig);
    const result = await original(options);
    executions.push(result.replayWork.dependencyExecution ?? null);
    return result;
  });
  const outcome = await syncShared(checkout).then(value => value, (error: unknown) => error);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as { route: string | null; reason: string | null };
  const lines = fs.existsSync(census) ? fs.readdirSync(census).flatMap(file =>
    fs.readFileSync(path.join(census, file), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))) : [];
  const observed = JSON.stringify({ outcome: outcome instanceof Error ? `${outcome.name}: ${outcome.message}` : outcome,
    record, executions, census: lines.map(({ class: kind, reason, site }) => ({ kind, reason, site })) });
  // Reach: the keyed route from the base met the changed input and recorded that exit first.
  expect(record, `the record keeps the keyed route's exit; ${observed}`)
    .toMatchObject({ route: 'edit-shape-fallback', reason: 'changed-base-predecessor-input' });
  expect(executions, `one replay ran; ${observed}`).toHaveLength(1);
  expect((executions[0] as { route?: string; reason?: string } | null)?.reason,
    `the replay's dependencyExecution.reason names the recorded exit; ${observed}`).toBe(record.reason);
}, 180_000);

linuxTest('a replay with a predecessor but no discovery is the exact oracle, with no keyed-route reason', async () => {
  const { checkout, generation, directory } = await cleanCheckout('github.com/example/keyed-exit-no-discovery');
  write(checkout.root, 'quiet.py', 'def quiet():\n    return 1\n');
  const workArea = path.join(directory, 'work');
  fs.mkdirSync(workArea);
  const manifest = readManifest(checkout.repoDir, generation);
  const delta = compareSnapshot(checkout.root, {
    commit: manifest.commit, inputs: manifest.extractionInputs, blobs: {}, files: manifest.files,
  });
  expect(delta.changed, 'UNKNOWN: the checkout differs from the base in quiet.py').toEqual(['quiet.py']);
  // A caller outside a sync: it names the base predecessor but gives no discovery or source scan.
  const result = await replay.replayOverlay({
    checkoutRoot: checkout.root, baseDbPath: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db'),
    added: delta.added, changed: delta.changed, deleted: delta.deleted, workArea,
    verificationInputs: delta.snapshot.inputs, basePredecessor: manifest.resolutionInputs,
  });
  expect(result.publication, 'the oracle rebuilds; it publishes no patch').toBeUndefined();
  expect(result.replayWork.dependencyExecution ?? null, 'no keyed route ran, so no keyed-route reason').toBeNull();
}, 180_000);
