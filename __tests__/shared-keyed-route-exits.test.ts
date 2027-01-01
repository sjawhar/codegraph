// D1 (R9 repair plan 1.3 and section 5, PR b1): every exit from the keyed
// route is one of three kinds. An edit-shape exit throws under vitest unless
// the pending list holds it (strict), is recorded and continues in census mode,
// and continues in production; a typed exit (ruling 136 §5) is recorded in
// every mode. Census lines go to <dir>/exits-<pid>.jsonl.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as overlayInputReceipt from '../src/shared/overlay-input-receipt';
import * as dependencySelection from '../src/shared/replay-dependency-selection';
import { DEPENDENCY_POSTINGS } from '../src/shared/resolution-dependencies';
import { overlayPath } from '../src/shared/store';

const repo = 'github.com/example/keyed-route-exits';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
// review-controls-2 "base caller": the base already has reader.py calling new_action.
const withCall = `${provider}\ndef new_action():\n    return 2\n`;
const bodyEdit = `${provider}\ndef new_action():\n    return 3\n`;
const thisFile = '__tests__/shared-keyed-route-exits.test.ts';
const repositoryRoot = path.resolve(__dirname, '..');
// resolution-dependencies.ts keeps the seal table's name private; the check below proves it exists.
const DEPENDENCY_SEAL = 'resolution_dependency_seal';
const directories: string[] = [];

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/** A shared checkout with an established keyed predecessor; the setup's own exits go to a census of their own. */
async function fixture(background: number, additional: Record<string, string> = {}) {
  const directory = scratch('codegraph-keyed-route-exits-');
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'setup-census'));
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  const files: Record<string, string> = { 'reader.py': reader, [providerPath]: provider,
    'go.mod': 'module example.com/background\n\ngo 1.22\n', ...additional };
  for (let i = 0; i < background; i++) {
    files[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  }
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  for (let i = 0; i < background; i++) {
    fs.writeFileSync(path.join(root, `established${i}.go`), `package background\nfunc unrelatedTarget${i}() {}\n`);
  }
  expect(await syncShared(checkout)).toBe(generation);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  return { checkout, generation, root, directory };
}

interface CensusLine {
  version: number; class: string; reason: string; condition: string | null; site: string | null;
  sink: string | null; testFile: string | null; testName: string | null; pid: number; inSharedSync: boolean;
}

function census(directory: string): CensusLine[] {
  const file = path.join(directory, `exits-${process.pid}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as CensusLine);
}

test.runIf(process.platform === 'linux')('strict mode throws for the base caller edit shape', async () => {
  const { checkout, root } = await fixture(4, { [providerPath]: withCall });
  expect(process.env.CODEGRAPH_EDIT_SHAPE_CENSUS).toBeUndefined();
  fs.writeFileSync(path.join(root, providerPath), bodyEdit);
  await expect(syncShared(checkout)).rejects.toThrow(/EditShapeFallback: unselected-incident-edge at src\/shared\/replay-dependency-publication\.ts:\d+/);
}, 90_000);

test.runIf(process.platform === 'linux')('a pending entry for the running test silences the throw', async () => {
  const { checkout, generation, root, directory } = await fixture(4, { [providerPath]: withCall });
  // The setup sets these from edit-shape-pending.json; this test stands in for an entry.
  const reached = path.join(directory, 'reached');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_PENDING', JSON.stringify(['unselected-incident-edge']));
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_REACHED', reached);
  fs.writeFileSync(path.join(root, providerPath), bodyEdit);
  expect(await syncShared(checkout)).toBe(generation);
  expect(fs.readFileSync(reached, 'utf8').split('\n').filter(Boolean)).toContain('unselected-incident-edge');
}, 90_000);

test.runIf(process.platform === 'linux')('census mode records the base caller edit shape and continues', async () => {
  const { checkout, generation, root, directory } = await fixture(4, { [providerPath]: withCall });
  const exits = path.join(directory, 'census');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  fs.writeFileSync(path.join(root, providerPath), bodyEdit);
  expect(await syncShared(checkout)).toBe(generation);
  const lines = census(exits);
  expect(lines.filter(line => line.reason === 'unselected-incident-edge')).toEqual([expect.objectContaining({
    version: 1, class: 'edit-shape', condition: null,
    site: expect.stringMatching(/^src\/shared\/replay-dependency-publication\.ts:\d+$/),
    testFile: thisFile, testName: 'census mode records the base caller edit shape and continues',
    pid: process.pid, inSharedSync: true,
  })]);
}, 90_000);

test.runIf(process.platform === 'linux')('census records a damaged prior dependency receipt as IncompatibleOrDamaged', async () => {
  const { checkout, generation, root, directory } = await fixture(4);
  const overlay = createDatabase(overlayPath(checkout)).db;
  try {
    // Damage: the prior overlay keeps one of its two dependency receipt tables.
    const present = overlay.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN (?, ?)
      ORDER BY name`).all(DEPENDENCY_POSTINGS, DEPENDENCY_SEAL) as { name: string }[];
    expect(present.map(row => row.name), 'the established overlay has both receipt tables').toEqual(
      [DEPENDENCY_POSTINGS, DEPENDENCY_SEAL].sort());
    overlay.exec(`DROP TABLE ${DEPENDENCY_SEAL}`);
  } finally { overlay.close(); }
  const exits = path.join(directory, 'census');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  fs.writeFileSync(path.join(root, providerPath), `${provider}\ndef new_action():\n    return 2\n`);
  expect(await syncShared(checkout)).toBe(generation);
  const lines = census(exits).filter(line => line.reason === 'damaged-prior-dependency-receipt');
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).toMatchObject({ class: 'IncompatibleOrDamaged', condition: 'verified-corruption',
      site: expect.stringMatching(/^src\/shared\/replay-predecessor-proof\.ts:\d+$/), inSharedSync: true });
  }
}, 90_000);

// ---------------------------------------------------------------------------
// Helpers for the tests below (TaxWorker4).

/** The edit-shape exit module, loaded per test so a tree without it fails each test, not the file. */
async function exitModule() {
  return await import('../src/shared/edit-shape-exit');
}

/**
 * Make `name` of `owner` throw `error` on the first call whose stack matches
 * `caller` (the step a sink guards); every other call runs the original.
 * Returns the number of injections, so a test proves the step was reached.
 */
function injectAt<T extends object>(owner: T, name: string, caller: RegExp, error: unknown): { fired: number } {
  const state = { fired: 0 };
  const original = (owner as Record<string, (...args: unknown[]) => unknown>)[name]!;
  vi.spyOn(owner as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (state.fired === 0 && caller.test(new Error().stack ?? '')) {
      state.fired++;
      throw error;
    }
    return original.apply(this, args);
  });
  return state;
}

/** Make the prior overlay's input receipt read throw `error` once (the read `prepareOverlayInputReceipt` guards). */
function failReceiptRead(error: unknown): { fired: number } {
  const state = { fired: 0 };
  const original = overlayInputReceipt.prepareOverlayInputReceipt;
  vi.spyOn(overlayInputReceipt, 'prepareOverlayInputReceipt').mockImplementation((base, current, donor) => {
    const failing = donor && new Proxy(donor, {
      get(target, property, receiver) {
        if (property !== 'prepare') {
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (state.fired === 0 && /project_metadata|overlay_input_receipt/.test(sql)) {
            state.fired++;
            throw error;
          }
          return target.prepare(sql);
        };
      },
    });
    return original(base, current, failing);
  });
  return state;
}

/** A real node:sqlite SQLITE_BUSY error: a reader with no busy timeout against an exclusive writer. */
function realBusyError(directory: string): Error {
  const file = path.join(directory, 'busy.db');
  const writer = new DatabaseSync(file);
  writer.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t (x); INSERT INTO t VALUES (1); BEGIN EXCLUSIVE");
  const reader = new DatabaseSync(file);
  try {
    reader.exec('PRAGMA busy_timeout = 0');
    reader.prepare('SELECT x FROM t').all();
  } catch (error) {
    return error as Error;
  } finally {
    reader.close();
    writer.exec('ROLLBACK');
    writer.close();
  }
  throw new Error('the reader was not refused with SQLITE_BUSY');
}

function readRecord(file: string): { route: string | null; reason: string | null } {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as { route: string | null; reason: string | null };
}

const linuxTest = test.runIf(process.platform === 'linux');

// ---------------------------------------------------------------------------
// Decision 1: one predicate types a failed read.

test('asUnreadableInput types each kind of failed read and returns any other error unchanged', async () => {
  const { asUnreadableInput } = await exitModule();
  const { IncompatibleOrDamaged, RetryOrRefuse } = await import('../src/shared/replay-refusals');
  const directory = scratch('codegraph-unreadable-input-');
  const db = new DatabaseSync(path.join(directory, 'sealed.db'));
  db.exec('CREATE TABLE present (x)');
  const thrown = (run: () => unknown): unknown => {
    try { run(); } catch (error) { return error; }
    throw new Error('expected a throw');
  };
  const typeError = new TypeError('a defect');
  const rows: [string, unknown, string | undefined][] = [
    ['no such table', thrown(() => db.prepare('SELECT * FROM absent').all()), 'IncompatibleOrDamaged:damaged-sealed-schema'],
    ['no such column', thrown(() => db.prepare('SELECT absent FROM present').all()), 'IncompatibleOrDamaged:damaged-sealed-schema'],
    ['SQLITE_BUSY', realBusyError(directory), 'RetryOrRefuse:unreadable-required-input'],
    ['ENOENT', thrown(() => fs.readFileSync(path.join(directory, 'absent'))), 'RetryOrRefuse:unreadable-required-input'],
    ['SQLite syntax error', thrown(() => db.prepare('SELEC 1').all()), undefined],
    ['TypeError', typeError, undefined],
  ];
  db.close();
  expect(rows).toHaveLength(6);
  for (const [label, error, expected] of rows) {
    const typed = asUnreadableInput(error);
    if (expected === undefined) {
      expect(typed, label).toBe(error);
      continue;
    }
    expect(typed instanceof IncompatibleOrDamaged || typed instanceof RetryOrRefuse, label).toBe(true);
    const refusal = typed as InstanceType<typeof IncompatibleOrDamaged> | InstanceType<typeof RetryOrRefuse>;
    expect(`${refusal.name}:${refusal.reason}`, label).toBe(expected);
    expect(refusal.cause, label).toBe(error);
  }
});

// ---------------------------------------------------------------------------
// The sync record's route for each kind of exit (plan 4.2).

linuxTest('the record says edit-shape-fallback with the reason when strict mode is off', async () => {
  const { checkout, generation, root, directory } = await fixture(4, { [providerPath]: withCall });
  const record = path.join(directory, 'record.json');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'census'));
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  fs.writeFileSync(path.join(root, providerPath), bodyEdit);
  expect(await syncShared(checkout)).toBe(generation);
  expect(readRecord(record)).toMatchObject({ route: 'edit-shape-fallback', reason: 'unselected-incident-edge' });
}, 90_000);

linuxTest('the record says rebuild:<reason> for a damaged prior dependency receipt', async () => {
  const { checkout, generation, root, directory } = await fixture(4);
  const overlay = createDatabase(overlayPath(checkout)).db;
  try { overlay.exec(`DROP TABLE ${DEPENDENCY_SEAL}`); } finally { overlay.close(); }
  const record = path.join(directory, 'record.json');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'census'));
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  fs.writeFileSync(path.join(root, providerPath), withCall);
  expect(await syncShared(checkout)).toBe(generation);
  expect(readRecord(record)).toMatchObject({ route: 'rebuild:damaged-prior-dependency-receipt' });
}, 90_000);

linuxTest('a busy prior overlay refuses the sync, keeps the overlay, and the record says refused:<reason>', async () => {
  const { checkout, root, directory } = await fixture(4);
  const record = path.join(directory, 'record.json');
  const exits = path.join(directory, 'census');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  const before = fs.statSync(overlayPath(checkout)).ino;
  const injected = failReceiptRead(realBusyError(directory));
  fs.writeFileSync(path.join(root, providerPath), withCall);
  await expect(syncShared(checkout)).rejects.toThrow(/needs-rebase: Sync refused \(unreadable-required-input\)/);
  expect(injected.fired).toBe(1);
  expect(fs.statSync(overlayPath(checkout)).ino, 'nothing was published over the overlay').toBe(before);
  expect(readRecord(record)).toMatchObject({ route: 'refused:unreadable-required-input' });
  expect(census(exits).filter(line => line.class === 'RetryOrRefuse')).toEqual([expect.objectContaining({
    reason: 'unreadable-required-input', condition: 'unreadable-input', inSharedSync: true })]);
}, 90_000);

// ---------------------------------------------------------------------------
// M5: a sink narrows; a TypeError in the step it guards propagates unchanged, the same object (R1).
// The synthesis test also guards the sinks a keyed-route error passes on its way out:
// replay-dependency-patch.ts (publication catch) and both catches of replayOverlay.

linuxTest('a TypeError reading the prior input receipt propagates', async () => {
  const { checkout, root } = await fixture(4);
  const defect = new TypeError('injected receipt defect');
  const injected = failReceiptRead(defect);
  fs.writeFileSync(path.join(root, providerPath), withCall);
  await expect(syncShared(checkout)).rejects.toBe(defect);
  expect(injected.fired).toBe(1);
}, 90_000);

linuxTest('a TypeError in keyed-route edge synthesis propagates', async () => {
  const { checkout, root } = await fixture(4);
  const defect = new TypeError('injected synthesis defect');
  const injected = injectAt(ReferenceResolver.prototype, 'runHarnessWholeGraphSynthesis', /tryDependencyPatch/, defect);
  fs.writeFileSync(path.join(root, providerPath), withCall);
  await expect(syncShared(checkout)).rejects.toBe(defect);
  expect(injected.fired).toBe(1);
}, 90_000);

linuxTest('a TypeError staging the base predecessor propagates', async () => {
  const { checkout, root } = await fixture(0);
  // A first keyed step from the base stages its predecessor; the fixture's own sync already did, so drop the overlay's delta.
  const defect = new TypeError('injected population defect');
  const injected = injectAt(dependencySelection, 'matchingBaseReferencePopulation', /stageBasePredecessor/, defect);
  fs.writeFileSync(path.join(root, providerPath), withCall);
  await expect(syncShared(checkout)).rejects.toBe(defect);
  expect(injected.fired).toBe(1);
}, 90_000);

// ---------------------------------------------------------------------------
// The pending list cannot keep a stale row: a nested vitest run of a fixture
// test that reaches no exit fails with the entry listed, and passes without it.

const pendingFixtures = '__tests__/fixtures/edit-shape-pending';
let pendingRuns = 0;

/** One nested vitest run of one fixture file under the real edit-shape setup, with `entries` as the pending list. */
function runPendingFixture(directory: string, fixture: string, entries: unknown[], extra: string[] = []) {
  const vitest = path.join(repositoryRoot, 'node_modules', 'vitest', 'vitest.mjs');
  const config = path.join(repositoryRoot, pendingFixtures, 'vitest.config.mts');
  const list = path.join(directory, `pending-${++pendingRuns}.json`);
  fs.writeFileSync(list, JSON.stringify(entries));
  const env: NodeJS.ProcessEnv = { ...process.env, CODEGRAPH_EDIT_SHAPE_PENDING_LIST: list };
  for (const name of Object.keys(env)) {
    if (name.startsWith('CODEGRAPH_EDIT_SHAPE_') && name !== 'CODEGRAPH_EDIT_SHAPE_PENDING_LIST') delete env[name];
    if (name.startsWith('VITEST')) delete env[name];
  }
  return spawnSync(process.execPath, [vitest, 'run', '--config', config, `${pendingFixtures}/${fixture}`, ...extra],
    { cwd: repositoryRoot, env, encoding: 'utf8', timeout: 120_000 });
}

test('a pending entry the test does not reach fails that test', () => {
  const directory = scratch('codegraph-pending-control-');
  const entry = { reason: 'unselected-incident-edge', testFile: `${pendingFixtures}/unreached.fixture.ts`,
    testName: 'reaches no keyed-route exit', closedBy: 'R9 PR b1 control' };
  const listed = runPendingFixture(directory, 'unreached.fixture.ts', [entry]);
  expect(listed.status, listed.stdout + listed.stderr).not.toBe(0);
  expect(listed.stdout + listed.stderr).toContain('lists unselected-incident-edge for this test, and the test did not reach it');
  const unlisted = runPendingFixture(directory, 'unreached.fixture.ts', []);
  expect(unlisted.status, unlisted.stdout + unlisted.stderr).toBe(0);
}, 300_000);

// A sync in a beforeAll or afterAll runs where no test does, so a pending entry
// names it with the testName '(hooks)' of its file (finding F2, PR b1 stage 2:
// shared-graph-harness-codes builds its fixture's overlay in a beforeAll).
test('a pending (hooks) entry covers an edit-shape exit in a beforeAll, and fails when unreached', () => {
  const directory = scratch('codegraph-pending-hooks-');
  const hooks = (fixture: string) => ({ reason: 'unselected-incident-edge', testFile: `${pendingFixtures}/${fixture}`,
    testName: '(hooks)', closedBy: 'R9 PR b1 control' });
  const unlisted = runPendingFixture(directory, 'hook-exit.fixture.ts', []);
  expect(unlisted.status, unlisted.stdout + unlisted.stderr).not.toBe(0);
  expect(unlisted.stdout + unlisted.stderr).toContain('EditShapeFallback: unselected-incident-edge');
  const listed = runPendingFixture(directory, 'hook-exit.fixture.ts', [hooks('hook-exit.fixture.ts')]);
  expect(listed.status, listed.stdout + listed.stderr).toBe(0);
  expect(listed.stdout + listed.stderr).toContain('1 passed');
  const stale = runPendingFixture(directory, 'unreached.fixture.ts', [hooks('unreached.fixture.ts')]);
  expect(stale.status, stale.stdout + stale.stderr).not.toBe(0);
  expect(stale.stdout + stale.stderr).toContain('lists unselected-incident-edge for the hooks of this file, and they did not reach it');
}, 300_000);

// A pending entry that names a test or a file that no longer exists is stale
// too, though no test reaches it (b3's verifier, concern 3; plan section 5:
// the list holds no stale rows). Skipped, todo and `-t`-filtered tests are
// collected, so their entries are not stale, and a file that does not run is
// not checked.
const collectedEntry = (testName: string, testFile = `${pendingFixtures}/collected.fixture.ts`) =>
  ({ reason: 'unselected-incident-edge', testFile, testName, closedBy: 'R9 PR b1 control' });

test('a pending entry that names a test its file does not collect is reported', () => {
  const directory = scratch('codegraph-pending-stale-name-');
  const stale = runPendingFixture(directory, 'collected.fixture.ts', [collectedEntry('collected renamed away')]);
  expect(stale.status, stale.stdout + stale.stderr).not.toBe(0);
  expect(stale.stdout + stale.stderr).toContain('lists unselected-incident-edge for "collected renamed away", and this file has no test of that name');
}, 300_000);

test('a pending entry whose test file does not exist is reported', () => {
  const directory = scratch('codegraph-pending-stale-file-');
  const gone = `${pendingFixtures}/gone.fixture.ts`;
  expect(fs.existsSync(path.join(repositoryRoot, gone))).toBe(false);
  const stale = runPendingFixture(directory, 'unreached.fixture.ts', [collectedEntry('reaches no keyed-route exit', gone)]);
  expect(stale.status, stale.stdout + stale.stderr).not.toBe(0);
  expect(stale.stdout + stale.stderr).toContain(`the test file of each entry must exist; missing: ${gone}`);
}, 300_000);

test('entries for skipped, todo and filtered-out tests, and for a file that does not run, are not stale', () => {
  const directory = scratch('codegraph-pending-collected-');
  const entries = [
    collectedEntry('collected second passes'),
    collectedEntry('collected skipped'),
    collectedEntry('collected todo'),
    collectedEntry('reaches no keyed-route exit', `${pendingFixtures}/unreached.fixture.ts`),
  ];
  expect(entries).toHaveLength(4);
  const filtered = runPendingFixture(directory, 'collected.fixture.ts', entries, ['-t', 'first passes']);
  // The nested run's summary, without the colour codes vitest adds under a colour terminal.
  const output = (filtered.stdout + filtered.stderr).replace(/\u001b\[[0-9;]*m/g, '');
  expect(filtered.status, output).toBe(0);
  // The filter ran exactly one test, so the other three were collected and not run.
  expect(output).toMatch(/\b1 passed\b/);
  expect(output).not.toContain('has no test of that name');
}, 300_000);
