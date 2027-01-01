/**
 * D2 of the R9 repair plan (INFRA-6812, PR b2): every publication route writes
 * a predecessor that keyed replay accepts. Each test drives real shared syncs
 * and reads three things the plan asks of every route change: the route the
 * sync reports (`dependencyExecution`), the work it did (replay runs and
 * `resolveOne` calls), and parity of the published graph with a fresh index of
 * the same tree. The fixture and helpers are copies of those in
 * `shared-r9-review-controls.test.ts` (PR t, 21726fba), which copies them from
 * `shared-dependency-execution.test.ts`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import * as sqliteAdapter from '../src/db/sqlite-adapter';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared, uninitShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as dependencyPatch from '../src/shared/replay-dependency-patch';
import * as dependencySelection from '../src/shared/replay-dependency-selection';
import * as predecessorProof from '../src/shared/replay-predecessor-proof';
import { EXTRACTION_RECEIPT } from '../src/shared/replay-extraction';
import { BUNDLE_REFERENCE_ORDER_TABLES } from '../src/shared/replay-bundle-coordinates';
import { IncompatibleOrDamaged, type IntactCondition, type IntactReason } from '../src/shared/replay-refusals';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { syncRecordState } from '../src/shared/sync-record';
import { UnprovedOverlayPatch } from '../src/shared/replay-patch-proof';

const repo = 'github.com/example/dependency-execution';
const readerPath = 'reader.py';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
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
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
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

/** Run `action` and record every overlay replay and every exact resolver attempt it makes. */
async function observe<T>(action: () => Promise<T>) {
  const runs: { result: replay.OverlayReplay; discoveredChanges: readonly string[] | undefined }[] = [];
  // Every replay call, including one that throws: its predecessor, whether it forced exact replay, and the refusal it rebuilds after.
  const calls: { from: 'prior' | 'base' | 'none'; forced: boolean; rebuildReason?: string }[] = [];
  // The route the sync record held when each replay call started (null: no exit and no route yet).
  const callRoutes: (string | null)[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    calls.push({ from: options.previousOverlayPath ? 'prior' : options.basePredecessor ? 'base' : 'none',
      forced: options.forceExactReplay === true, rebuildReason: options.rebuildReason });
    callRoutes.push(syncRecordState()?.route ?? null);
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    runs.push({ result, discoveredChanges: options.discovery?.paths });
    return result;
  });
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  try {
    const outcome = await action().then(
      value => ({ kind: 'ready' as const, value }),
      (error: unknown) => ({ kind: 'refused' as const, error }),
    );
    const attempts = resolve.mock.calls.map(([ref]) => ({ path: ref.filePath, name: ref.referenceName, kind: ref.referenceKind }));
    return { outcome, runs, attempts, calls, callRoutes };
  } finally { resolve.mockRestore(); observed.mockRestore(); }
}

type Observed = Awaited<ReturnType<typeof observe>>;

function observeSync(checkout: SharedCheckout) {
  return observe(() => syncShared(checkout));
}

function ready(step: Observed): Observed {
  if (step.outcome.kind === 'refused') throw step.outcome.error;
  return step;
}

/** The route, work and receipts of one sync, for assertions and the trace line. */
function stepRecord(checkout: SharedCheckout, generation: string, step: Observed) {
  const result = step.runs.at(-1)?.result;
  return {
    route: result ? dependencyExecution(result) ?? null : null,
    runs: step.runs.length,
    attempts: step.attempts.length,
    goAttempts: step.attempts.filter(attempt => attempt.path?.endsWith('.go')).length,
    rawReferencesVisited: result?.replayWork.rawReferencesVisited ?? null,
    receipts: keyedReceipts(checkout, generation),
  };
}

// A copy of `fixture` in shared-r9-review-controls.test.ts at 21726fba, which can also observe the first init.
async function fixture(
  background: number, additional: Record<string, string> = {}, predecessor: 'established' | 'clean' = 'established',
  beforeInit?: (root: string) => void, defaults = true,
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-keyed-predecessor-'));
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
  if (defaults) {
    write(root, readerPath, reader);
    write(root, providerPath, provider);
    write(root, 'go.mod', 'module example.com/background\n\ngo 1.22\n');
  }
  for (let i = 0; i < background; i++) {
    write(root, `background${i}.go`, `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`);
  }
  for (const [file, source] of Object.entries(additional)) write(root, file, source);
  commit(root);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  beforeInit?.(root);
  const init = await observe(() => initShared(checkout));
  if (init.outcome.kind === 'refused') throw init.outcome.error;
  expect(init.outcome.value).toBe(generation);

  if (predecessor === 'established') {
    // Resolve the background calls in a separate publication before changing Python.
    for (let i = 0; i < background; i++) {
      write(root, `established${i}.go`, `package background\nfunc unrelatedTarget${i}() {}\n`);
    }
    expect(await syncShared(checkout)).toBe(generation);
  }
  return { checkout, generation, directory, init };
}

function commit(root: string): void {
  git(root, ['add', '-A', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

function keyedReceipts(checkout: SharedCheckout, generation: string): string[] {
  const published = openPublished(checkout, generation);
  try {
    return published.getDb().prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN
      ('resolution_dependency_schedule_coverage', 'overlay_reference_order_receipt', 'resolution_dependency_seal')
      ORDER BY name`).all().map(row => row.name as string);
  } finally { published.close(); }
}

/** Change the published overlay in place, as damage or an older writer would. */
function changeOverlay(checkout: SharedCheckout, change: (db: SqliteDatabase) => void): void {
  const filename = overlayPath(checkout);
  const mode = fs.statSync(filename).mode & 0o777;
  fs.chmodSync(filename, mode | 0o200);
  try {
    const db = createDatabase(filename).db;
    try { change(db); } finally { db.close(); }
  } finally { fs.chmodSync(filename, mode); }
}

/** Write a guarded table with its triggers dropped, then put them back from their own SQL: the seal row stays. */
function withoutGuards(db: SqliteDatabase, table: string, write: () => void): void {
  const guards = db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`)
    .all(table) as { name: string; sql: string }[];
  expect(guards.length, `${table} has guards`).toBeGreaterThan(0);
  db.transaction(() => {
    for (const { name } of guards) db.exec(`DROP TRIGGER main."${name.replaceAll('"', '""')}"`);
    write();
    for (const { sql } of guards) db.exec(sql);
  })();
  const after = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`).get(table);
  expect(after.n, `${table} guards restored`).toBe(guards.length);
}

/** Drops the predecessor's edge-order column, so the next sync must rebuild once (`unrecorded-predecessor-edge-order`). */
function damagePredecessorEdgeOrder(checkout: SharedCheckout): void {
  changeOverlay(checkout, db => db.exec('ALTER TABLE resolution_dependency_schedule_coverage DROP COLUMN edge_order'));
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !(omit as string[]).includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

/** Parity: the published graph equals a fresh standalone index of a copy of the same working tree. */
async function expectFreshParity(checkout: SharedCheckout, generation: string, directory: string, label: string) {
  const published = openPublished(checkout, generation);
  let actual: ReturnType<typeof graphRows>;
  try { actual = graphRows(published.getDb()); } finally { published.close(); }
  const freshRoot = fs.mkdtempSync(path.join(directory, 'fresh-'));
  fs.rmSync(freshRoot, { recursive: true });
  git(directory, ['clone', '-q', '--no-hardlinks', checkout.root, freshRoot]);
  const tracked = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)))
    .filter(file => !file.split(path.sep).some(part => part === '.git' || part === '.codegraph'));
  const current = new Set(tracked(checkout.root));
  for (const file of tracked(freshRoot)) if (!current.has(file)) fs.rmSync(path.join(freshRoot, file));
  for (const file of current) {
    fs.mkdirSync(path.dirname(path.join(freshRoot, file)), { recursive: true });
    fs.copyFileSync(path.join(checkout.root, file), path.join(freshRoot, file));
  }
  const fresh = await CodeGraph.init(freshRoot);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
  finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  try { expect(actual, `${label}: published graph against a fresh index`).toEqual(graphRows(oracle)); }
  finally { oracle.close(); }
}

const listener = {
  'listener.ts': 'function register(cb: () => void): void {}\n' +
    'export class Listener { run(): void { register(this.missing); } }\n',
  'unrelated.ts': 'export class Noise { missing(): void {} }\n',
};

// Edits that no reader of an existing node sees: a new file, then its body.
// They take the keyed route on any keyed-capable predecessor, with or without D3.
const unrelatedEdits = ['def extra_one():\n    return 1\n', 'def extra_one():\n    return 2\n\ndef extra_two():\n    return 3\n'];

const addAction = (value: number) => `${provider}\ndef new_action():\n    return ${value}\n`;

// B2, review control post-fallback-keyed: a copy of `B2:` in shared-r9-review-controls.test.ts at 21726fba (lines 160-186).
// Its later edits change the body and then the name of a function another file calls, so it also needs D3 (B1).
test.runIf(process.platform === 'linux')('B2: returns to keyed sync on the next edit after an exact fallback with a prior overlay', async () => {
  const { checkout, generation } = await fixture(4, listener);
  damagePredecessorEdgeOrder(checkout);
  write(checkout.root, providerPath, addAction(2));
  const repaired = ready(await observeSync(checkout));
  const repairRoute = dependencyExecution(repaired.runs.at(-1)!.result);
  const afterRepair = keyedReceipts(checkout, generation);

  const steps = [];
  for (const source of [addAction(3), `${provider}\ndef alternate_action():\n    return 4\n`]) {
    write(checkout.root, providerPath, source);
    steps.push(stepRecord(checkout, generation, ready(await observeSync(checkout))));
  }
  console.log(`R9_REVIEW_POST_FALLBACK ${JSON.stringify({ repairRoute, afterRepair, steps })}`);
  expect(repairRoute).toMatchObject({ route: 'fallback', reason: 'unrecorded-predecessor-edge-order' });
  for (const step of steps) expect(step.route, JSON.stringify(step)).toMatchObject({ route: 'keyed' });
}, 120_000);

// B1 and B2, review control post-fallback-growth, damaged arms only: a copy of `B1 and B2:` in
// shared-r9-review-controls.test.ts at 21726fba (lines 188-227). The undamaged arms are B1 alone (D3).
test.runIf(process.platform === 'linux')('B1 and B2 damaged arms: later edits are keyed after an exact fallback', async () => {
  const arms = [];
  for (const background of [4, 32]) {
    const { checkout, generation } = await fixture(background, listener);
    damagePredecessorEdgeOrder(checkout);
    const steps = [];
    for (const source of [addAction(2), addAction(3), `${provider}\ndef alternate_action():\n    return 4\n`]) {
      write(checkout.root, providerPath, source);
      steps.push(stepRecord(checkout, generation, ready(await observeSync(checkout))));
    }
    arms.push({ background, steps });
  }
  console.log(`R9_REVIEW_POST_FALLBACK ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  for (const arm of arms) {
    expect(arm.steps[0]!.route, evidence).toMatchObject({ route: 'fallback', reason: 'unrecorded-predecessor-edge-order' });
    for (const step of arm.steps.slice(1)) expect(step.route, evidence).toMatchObject({ route: 'keyed' });
  }
}, 300_000);

// D2 alone: the same fallback, then edits that no existing reader sees, so B1 cannot refuse them.
test.runIf(process.platform === 'linux')('D2: edits after an exact fallback with a prior overlay are keyed', async () => {
  const arms = [];
  for (const background of [4, 32]) {
    const { checkout, generation, directory } = await fixture(background, listener);
    const established = keyedReceipts(checkout, generation);
    damagePredecessorEdgeOrder(checkout);
    write(checkout.root, providerPath, addAction(2));
    const steps = [stepRecord(checkout, generation, ready(await observeSync(checkout)))];
    for (const source of unrelatedEdits) {
      write(checkout.root, 'extra.py', source);
      steps.push(stepRecord(checkout, generation, ready(await observeSync(checkout))));
      await expectFreshParity(checkout, generation, directory, `background ${background}, step ${steps.length - 1}`);
    }
    arms.push({ background, established, steps });
  }
  console.log(`R9_B2_D2_POST_FALLBACK ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  for (const arm of arms) {
    for (const step of arm.steps.slice(1)) {
      expect(step.route, `the next edit after an exact fallback is not keyed: ${evidence}`).toMatchObject({ route: 'keyed' });
      expect(step.goAttempts, `background Go references re-resolved: ${evidence}`).toBe(0);
    }
    expect(arm.steps[0]!.route, evidence).toMatchObject({ route: 'fallback', reason: 'unrecorded-predecessor-edge-order' });
    expect(arm.steps[0]!.receipts, `the rebuild publishes the receipts a keyed publication has: ${evidence}`).toEqual(arm.established);
  }
}, 300_000);

// M4 and tester item 2: the unchanged-sync shortcut after a fallback-era edit.
test.runIf(process.platform === 'linux')('M4: an unchanged sync after a fallback-era edit keeps the overlay', async () => {
  const { checkout, generation, directory } = await fixture(4, listener);
  damagePredecessorEdgeOrder(checkout);
  write(checkout.root, providerPath, addAction(2));
  const edit = ready(await observeSync(checkout));
  const unchanged = ready(await observeSync(checkout));
  const record = { edit: stepRecord(checkout, generation, edit),
    unchanged: { runs: unchanged.runs.length, attempts: unchanged.attempts.length,
      route: unchanged.runs.map(run => dependencyExecution(run.result) ?? null) } };
  console.log(`R9_B2_M4_UNCHANGED ${JSON.stringify(record)}`);
  const evidence = JSON.stringify(record);
  // Live-counter control: the same two counters read above zero on a sync that replays.
  expect(record.edit.route, evidence).toMatchObject({ route: 'fallback' });
  expect(edit.runs.length, evidence).toBe(1);
  expect(edit.attempts.length, evidence).toBeGreaterThan(0);
  expect(unchanged.runs.length, `the unchanged sync replayed the overlay: ${evidence}`).toBe(0);
  expect(unchanged.attempts.length, `the unchanged sync called resolveOne: ${evidence}`).toBe(0);
  await expectFreshParity(checkout, generation, directory, 'after the unchanged sync');
}, 120_000);

// Repair plan 4.3: each ruling 136 section 5 rebuild route seals a keyed predecessor.
test.runIf(process.platform === 'linux')('4.3: after each section 5 rebuild the next edit is keyed', async () => {
  const arms = [];
  for (const rebuild of ['damaged-receipt', 'incompatible-format', 'withdrawn-base'] as const) {
    const fixed = await fixture(4, listener);
    const { checkout, directory } = fixed;
    let generation = fixed.generation;
    let rebuilt: Observed;
    if (rebuild === 'withdrawn-base') {
      // The checkout's base is withdrawn for a newer one; the checkout rebases with a new init over its local edit.
      // buildBase returns the published base while the newest pointer names one, so the pointer is withdrawn first.
      commit(checkout.root);
      fs.rmSync(path.join(checkout.repoDir, 'newest'));
      const next = await buildBase(repo);
      expect(next.generation).not.toBe(generation);
      fs.rmSync(generationDirectory(checkout.repoDir, generation), { recursive: true });
      generation = next.generation;
      write(checkout.root, providerPath, addAction(2));
      uninitShared(checkout);
      rebuilt = await observe(() => initShared(checkout));
      if (rebuilt.outcome.kind === 'refused') throw rebuilt.outcome.error;
    } else {
      changeOverlay(checkout, db => db.exec(rebuild === 'damaged-receipt'
        ? 'DELETE FROM resolution_dependency_seal'
        : 'DROP TABLE resolution_dependency_schedule_coverage'));
      write(checkout.root, providerPath, addAction(2));
      rebuilt = ready(await observeSync(checkout));
    }
    await expectFreshParity(checkout, generation, directory, `${rebuild} rebuild`);
    const steps = [];
    for (const source of unrelatedEdits) {
      write(checkout.root, 'extra.py', source);
      steps.push(stepRecord(checkout, generation, ready(await observeSync(checkout))));
      await expectFreshParity(checkout, generation, directory, `${rebuild}, step ${steps.length}`);
    }
    const unchanged = ready(await observeSync(checkout));
    arms.push({ rebuild, rebuilt: stepRecord(checkout, generation, rebuilt), steps,
      unchanged: { runs: unchanged.runs.length, attempts: unchanged.attempts.length } });
  }
  console.log(`R9_B2_REBUILDS ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  for (const arm of arms) {
    for (const step of arm.steps) {
      expect(step.route, `${arm.rebuild}: the next edit after the rebuild is not keyed: ${evidence}`).toMatchObject({ route: 'keyed' });
    }
    expect(arm.unchanged, `${arm.rebuild}: the unchanged sync after the rebuild replayed: ${evidence}`).toEqual({ runs: 0, attempts: 0 });
    expect(arm.rebuilt.route, `${arm.rebuild}: the rebuild reports no route: ${evidence}`).not.toBeNull();
  }
}, 300_000);

/** One sync with a census directory and a sync record: its observation, every census line it wrote, and its record. */
async function censusSync(checkout: SharedCheckout, directory: string) {
  const census = fs.mkdtempSync(path.join(directory, 'census-'));
  const record = path.join(census, 'record.json');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', census);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  let step: Observed;
  try { step = await observeSync(checkout); } finally {
    vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined);
  }
  const lines = fs.readdirSync(census).filter(name => name.startsWith('exits-')).flatMap(name =>
    fs.readFileSync(path.join(census, name), 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { class: string; reason: string; condition: string | null }));
  return { step, lines: lines.map(line => ({ class: line.class, reason: line.reason, condition: line.condition })),
    record: JSON.parse(fs.readFileSync(record, 'utf8')) as { route: string; reason: string | null; counters: Record<string, unknown> } };
}

const [ORDER_FILES] = BUNDLE_REFERENCE_ORDER_TABLES;
const COVERAGE = 'resolution_dependency_schedule_coverage';

interface ReceiptRebuild {
  /** How the predecessor's receipt is damaged. */
  damage?: (db: SqliteDatabase) => void;
  /** A refusal no real check raises at its step: installed before the rebuild's sync; returns how often it fired. */
  inject?: () => () => number;
  reason: IntactReason;
  condition: IntactCondition;
  /**
   * A replay from the prior overlay runs first and the refusal follows (the keyed route or its publication refuses the
   * prior overlay); otherwise the sync refuses it before any replay.
   */
  refusedByKeyedReplay: boolean;
  /** The edit that reaches the refusal: [file, source]. Default: the provider gains new_action. */
  edit?: readonly [string, string];
}

// Repair plan D2 and 4.3 (ruling 136 §5): a predecessor whose receipt is damaged or has another format is rebuilt
// from the base on the keyed route, whichever check refuses it: the overlay input receipt and the resolver input
// witnesses (keyedReplayFallback, before any replay), the bundle order receipt (on the open, B1Lead decision D-b),
// or the predecessor proof (the keyed route from the prior overlay). The rebuild is one keyed replay from the base,
// with no exact replay, and it reports the refusal; the census and the sync record hold that one exit as
// IncompatibleOrDamaged with its §5 condition. Then the next edit is keyed and an unchanged sync keeps the overlay.
const RECEIPT_REBUILDS: Record<string, ReceiptRebuild> = {
  'input receipt without its root': {
    damage: db => expect(db.prepare(`DELETE FROM overlay_input_receipt WHERE digest = (
      SELECT json_extract(value, '$[1]') FROM project_metadata WHERE key = 'shared_overlay_input_root_v1')`).run().changes).toBe(1),
    reason: 'damaged-overlay-input-receipt', condition: 'verified-corruption', refusedByKeyedReplay: false,
  },
  'resolver input witnesses missing': {
    damage: db => expect(db.prepare("DELETE FROM project_metadata WHERE key = 'shared_replay_input_witnesses'").run().changes).toBe(1),
    reason: 'missing-replay-input-witnesses', condition: 'receipt-format', refusedByKeyedReplay: false,
  },
  'bundle order table missing': {
    damage: db => db.exec(`DROP TABLE ${ORDER_FILES}`),
    reason: 'incomplete-bundle-reference-order', condition: 'verified-corruption', refusedByKeyedReplay: false,
  },
  // The predecessor proof's coverage row (readProvenPriorCoverage). Every coverage writer of this engine creates the
  // edge_closure column (sealInitialOverlayDependencySchedule), so a table without it has an older receipt format.
  'coverage without edge_closure': {
    damage: db => db.exec(`ALTER TABLE ${COVERAGE} DROP COLUMN edge_closure`),
    reason: 'unrecorded-predecessor-derived-output', condition: 'receipt-format', refusedByKeyedReplay: true,
  },
  // The row's edge order version is written from the overlay's own base edge order table at the seal, and no later
  // publication changes either; the seal row stays, so only the proof's comparison sees the other version.
  'coverage edge order version': {
    damage: db => withoutGuards(db, COVERAGE, () => expect(db.prepare(`UPDATE ${COVERAGE}
      SET edge_order = edge_order + 1 WHERE version = 1`).run().changes).toBe(1)),
    reason: 'damaged-predecessor-edge-order', condition: 'verified-corruption', refusedByKeyedReplay: true,
  },
  // Review MEDIUM-5: the keyed selection reads a changed file's bundle in the prior overlay through its raw extraction
  // receipt. Every publication of this engine writes one for each file it stores, so a stored file without it has an
  // older receipt format; the edit changes that file. The seal row stays.
  'stored file without its receipt': {
    damage: db => withoutGuards(db, EXTRACTION_RECEIPT, () => expect(db.prepare(
      `DELETE FROM ${EXTRACTION_RECEIPT} WHERE path = 'established0.go'`).run().changes).toBe(1)),
    edit: ['established0.go', 'package background\nfunc unrelatedTarget0() {}\nfunc addedTarget0() {}\n'],
    reason: 'missing-prior-extraction-receipt', condition: 'receipt-format', refusedByKeyedReplay: true,
  },
  // The keyed route patches a prior overlay in place, which only its WAL mode allows (b1 F10). A runtime without SQLite
  // backup publishes in rollback-journal mode, so its overlay is refused as `prior-overlay-not-wal` (engine-format): how
  // the predecessor was published, not the edit. This runtime can back up, so the rebuild publishes in WAL mode.
  'prior overlay without WAL': {
    damage: db => expect(db.prepare('PRAGMA journal_mode = DELETE').get()).toMatchObject({ journal_mode: 'delete' }),
    reason: 'prior-overlay-not-wal', condition: 'engine-format', refusedByKeyedReplay: true,
  },
  // HIGH-2 of the b2 review, the publication half (publishOverlay's catch): damage that refuses the keyed patch's
  // publication over the prior overlay. No real check at the publication's validate raises a typed refusal (the
  // dependency patch's own validate throws a plain Error), so the arm injects a damaged dependency receipt there, once.
  'publication refused by a damaged receipt': {
    inject: () => {
      let fired = 0;
      const original = dependencyPatch.tryDependencyPatch;
      vi.spyOn(dependencyPatch, 'tryDependencyPatch').mockImplementation(async options => {
        const keyed = await original(options);
        const publication = keyed?.publication;
        if (publication && options.previousOverlayPath !== undefined && fired === 0) {
          const validate = publication.validate.bind(publication);
          publication.validate = candidate => {
            validate(candidate);
            fired++;
            throw new IncompatibleOrDamaged('damaged-dependency-receipt');
          };
        }
        return keyed;
      });
      return () => fired;
    },
    reason: 'damaged-dependency-receipt', condition: 'verified-corruption', refusedByKeyedReplay: true,
  },
};

test.runIf(process.platform === 'linux').each(Object.keys(RECEIPT_REBUILDS))('4.3 receipt rebuild: %s', async arm => {
  const { damage, inject, reason, condition, refusedByKeyedReplay, edit = [providerPath, addAction(2)] } = RECEIPT_REBUILDS[arm]!;
  const { checkout, generation, directory } = await fixture(4, listener);
  if (damage) changeOverlay(checkout, damage);
  const fired = inject?.();
  write(checkout.root, ...edit);
  const rebuilt = await censusSync(checkout, directory);
  if (fired) expect(fired(), `${arm}: the injected refusal never fired`).toBe(1);
  ready(rebuilt.step);
  await expectFreshParity(checkout, generation, directory, `${arm}: rebuild`);
  write(checkout.root, 'extra.py', unrelatedEdits[0]!);
  const next = await censusSync(checkout, directory);
  const nextStep = stepRecord(checkout, generation, ready(next.step));
  await expectFreshParity(checkout, generation, directory, `${arm}: next edit`);
  const unchanged = ready(await observeSync(checkout));
  const evidence = JSON.stringify({ arm, rebuild: { calls: rebuilt.step.calls, lines: rebuilt.lines, record: rebuilt.record,
    route: stepRecord(checkout, generation, rebuilt.step).route }, next: { ...nextStep, lines: next.lines },
  unchanged: { runs: unchanged.runs.length, attempts: unchanged.attempts.length } });
  console.log(`R9_B2_RECEIPT_REBUILD ${evidence}`);
  expect(rebuilt.lines, `${arm}: the rebuild's census: ${evidence}`).toEqual([{ class: 'IncompatibleOrDamaged', reason, condition }]);
  expect(rebuilt.record, `${arm}: the rebuild's record: ${evidence}`).toMatchObject({ route: `rebuild:${reason}`, reason });
  expect(rebuilt.record.counters.exactReplays, `${arm}: the rebuild ran exact replay: ${evidence}`).toBe(0);
  expect(rebuilt.step.calls, `${arm}: the rebuild's replays: ${evidence}`).toEqual([
    ...(refusedByKeyedReplay ? [{ from: 'prior', forced: false, rebuildReason: undefined }] : []),
    { from: 'base', forced: false, rebuildReason: reason },
  ]);
  expect(stepRecord(checkout, generation, rebuilt.step).route, evidence).toMatchObject({ route: 'fallback', reason });
  expect(nextStep.route, `${arm}: the next edit after the rebuild is not keyed: ${evidence}`).toMatchObject({ route: 'keyed' });
  expect(next.lines, `${arm}: the next edit left the keyed route: ${evidence}`).toEqual([]);
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts.length },
    `${arm}: the unchanged sync after the rebuild replayed: ${evidence}`).toEqual({ runs: 0, attempts: 0 });
  // The reason is a typed §5 reason of that condition in b1's reason table.
  expect(new IncompatibleOrDamaged(reason).condition).toBe(condition);
}, 300_000);

// Repair plan D2 and review MEDIUM-2 (ruling 136 §5): an edit-shape exit that the edit causes, after the predecessor
// proof accepted the prior overlay, takes exact replay once and is recorded once. The sync does not drop the prior
// overlay for it: a keyed rebuild from the base would retry the whole delta and meet the same exit again. The exit is
// raised at its real site (`missing-touched-dependency-reads`: the keyed selection returns no touched reads), and the
// test first checks that the injection fired. The checkout has no synthesis output, so the exact replay seeds the
// keyed receipts: the next edit is keyed and an unchanged sync keeps the overlay. (An exact replay with synthesis
// output cannot seed them yet; L4Seal's seal work records that cause and the next edit rebuilds from the base.)
test.runIf(process.platform === 'linux')('D2: an edit-shape exit takes exact replay once', async () => {
  const reason = 'missing-touched-dependency-reads';
  const { checkout, generation, directory } = await fixture(4);
  const injected = { calls: 0 };
  const selection = vi.spyOn(dependencySelection, 'seekChangedReferenceDependencies').mockImplementation(() => {
    injected.calls++;
    return undefined;
  });
  write(checkout.root, providerPath, addAction(2));
  let exit: Awaited<ReturnType<typeof censusSync>>;
  try { exit = await censusSync(checkout, directory); } finally { selection.mockRestore(); }
  ready(exit.step);
  expect(injected.calls, 'the keyed selection the injection replaces never ran').toBeGreaterThan(0);
  await expectFreshParity(checkout, generation, directory, 'edit-shape exit');
  write(checkout.root, 'extra.py', unrelatedEdits[0]!);
  const next = await censusSync(checkout, directory);
  const nextStep = stepRecord(checkout, generation, ready(next.step));
  await expectFreshParity(checkout, generation, directory, 'next edit');
  const unchanged = ready(await observeSync(checkout));
  const evidence = JSON.stringify({ keyedSelections: injected.calls, exit: { calls: exit.step.calls, lines: exit.lines,
    record: exit.record, route: stepRecord(checkout, generation, exit.step).route }, next: { ...nextStep, lines: next.lines },
  unchanged: { runs: unchanged.runs.length, attempts: unchanged.attempts.length } });
  console.log(`R9_B2_EDIT_SHAPE_ONCE ${evidence}`);
  expect(exit.lines, `the exit is recorded more than once: ${evidence}`).toEqual([{ class: 'edit-shape', reason, condition: null }]);
  expect(exit.step.calls, `the sync retried the edit from the base: ${evidence}`).toEqual([
    { from: 'prior', forced: false, rebuildReason: undefined },
  ]);
  expect(injected.calls, `keyed attempts: ${evidence}`).toBe(1);
  expect(exit.record, `the exit's record: ${evidence}`).toMatchObject({ route: 'edit-shape-fallback', reason });
  expect(exit.record.counters.exactReplays, `exact replays: ${evidence}`).toBe(1);
  expect(stepRecord(checkout, generation, exit.step).route, evidence).toMatchObject({ route: 'fallback', reason });
  expect(nextStep.route, `the next edit after the exact replay is not keyed: ${evidence}`).toMatchObject({ route: 'keyed' });
  expect(next.lines, `the next edit left the keyed route: ${evidence}`).toEqual([]);
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts.length },
    `the unchanged sync after the exact replay replayed: ${evidence}`).toEqual({ runs: 0, attempts: 0 });
}, 300_000);

type CensusSync = Awaited<ReturnType<typeof censusSync>>;

const EXIT_ROUTE = /^(edit-shape-fallback|rebuild:.+)$/;

function exactReplaySummary(sync: CensusSync) {
  return { calls: sync.step.calls, callRoutes: sync.step.callRoutes, lines: sync.lines, route: sync.record.route,
    reason: sync.record.reason, exactReplays: sync.record.counters.exactReplays };
}

/**
 * Repair plan 1.3, R2 row `:102`: after D2 `forceExactReplay` is only the oracle or the sealed section 5 rebuild, never
 * an edit route. In a sync that means: no replay takes the oracle (a sync always names its predecessor); a forced call
 * starts only after the sync record holds an exit route; a sync runs at most one exact replay; and a sync that ran one
 * recorded exactly one exit from the keyed route, the one its record reports (an edit-shape exit, or a refusal that
 * rebuilds from the base). The sync record counts every exact replay, forced or not (ruling 191a).
 */
function expectExactReplayOnlyAfterExit(label: string, sync: CensusSync): void {
  const exact = sync.record.counters.exactReplays as number;
  const evidence = JSON.stringify(exactReplaySummary(sync));
  expect(sync.step.calls.filter(call => call.from === 'none'),
    `${label}: a replay named no predecessor (the oracle) in a sync: ${evidence}`).toEqual([]);
  sync.step.calls.forEach((call, i) => {
    if (call.forced) {
      expect(sync.step.callRoutes[i] ?? 'no route', `${label}: forced exact replay with no recorded exit: ${evidence}`)
        .toMatch(EXIT_ROUTE);
    }
  });
  expect(exact, `${label}: more than one exact replay: ${evidence}`).toBeLessThanOrEqual(1);
  if (exact === 0) return;
  expect(sync.lines.length, `${label}: exact replay with ${sync.lines.length} recorded exits, not one: ${evidence}`).toBe(1);
  expect(sync.record.route, `${label}: exact replay on a route that is not an exit: ${evidence}`).toMatch(EXIT_ROUTE);
  expect(sync.record.reason, `${label}: exact replay for another exit than the recorded one: ${evidence}`)
    .toBe(sync.lines[0]!.reason);
}

interface Injection { fired: () => number; restore: () => void }

/** The first keyed publication's validate throws `refusal`, once, after its own checks pass. */
function refuseFirstPublication(refusal: () => Error): Injection {
  let wrapped = false;
  let fired = 0;
  const original = dependencyPatch.tryDependencyPatch;
  const spy = vi.spyOn(dependencyPatch, 'tryDependencyPatch').mockImplementation(async options => {
    const keyed = await original(options);
    const publication = keyed?.publication;
    if (publication && !wrapped) {
      wrapped = true;
      const validate = publication.validate.bind(publication);
      publication.validate = candidate => {
        validate(candidate);
        fired++;
        throw refusal();
      };
    }
    return keyed;
  });
  return { fired: () => fired, restore: () => spy.mockRestore() };
}

interface ExactReplayArm {
  predecessor: 'established' | 'clean';
  background?: number;
  additional?: Record<string, string>;
  defaults?: boolean;
  /** Damage to the predecessor, or an injection at a real site, before the arm's sync. */
  prepare?: (checkout: SharedCheckout) => Injection | void;
  /** The arm's edit ([file, source]); none for an unchanged sync. */
  edit: readonly (readonly [string, string])[];
  /** The route the arm is built to reach (power) and the exact replays the plan allows on it. */
  route: RegExp;
  exactReplays: 0 | 1;
  /** The next edit is keyed (ruling 191 item 1), except where the arm's changed input stays. */
  nextKeyed?: false;
}

// One arm per way a sync reaches replay at b2: the keyed route from the base and from a prior overlay (edit, addition),
// the unchanged shortcut, a refused predecessor (keyed rebuild from the base), an edit-shape exit after the proof
// (replay.ts), an unproved publication over a prior overlay and a damaged publication from the base (init.ts
// publication re-entry), and the inherited resolver input exit (keyedReplayFallback, before any replay).
const EXACT_REPLAY_ARMS: Record<string, ExactReplayArm> = {
  'edit from the base': { predecessor: 'clean', edit: [[providerPath, addAction(2)]], route: /^keyed$/, exactReplays: 0 },
  'edit from a prior overlay': {
    predecessor: 'established', additional: listener, edit: [[providerPath, addAction(2)]], route: /^keyed$/, exactReplays: 0,
  },
  'file addition': {
    predecessor: 'established', additional: listener, edit: [['added.py', unrelatedEdits[1]!]], route: /^keyed$/, exactReplays: 0,
  },
  'unchanged sync': { predecessor: 'established', edit: [], route: /^unchanged$/, exactReplays: 0 },
  'refused predecessor': {
    predecessor: 'established', additional: listener,
    prepare: checkout => changeOverlay(checkout, RECEIPT_REBUILDS['coverage without edge_closure']!.damage!),
    edit: [[providerPath, addAction(2)]], route: /^rebuild:unrecorded-predecessor-derived-output$/, exactReplays: 0,
  },
  'edit-shape exit': {
    predecessor: 'established',
    prepare: () => {
      let calls = 0;
      const spy = vi.spyOn(dependencySelection, 'seekChangedReferenceDependencies').mockImplementation(() => {
        calls++;
        return undefined;
      });
      return { fired: () => calls, restore: () => spy.mockRestore() };
    },
    edit: [[providerPath, addAction(2)]], route: /^edit-shape-fallback$/, exactReplays: 1,
  },
  'unproved publication': {
    predecessor: 'established', additional: listener,
    prepare: () => refuseFirstPublication(() => new UnprovedOverlayPatch('missing-wal-transport')),
    edit: [[providerPath, addAction(2)]], route: /^edit-shape-fallback$/, exactReplays: 1,
  },
  'damaged publication': {
    predecessor: 'clean',
    prepare: () => refuseFirstPublication(() => new IncompatibleOrDamaged('damaged-dependency-receipt')),
    edit: [[providerPath, addAction(2)]], route: /^rebuild:damaged-dependency-receipt$/, exactReplays: 1,
  },
  // B6 (review-controls-3): an ignored tsconfig.json the resolver reads changes. b3 closes this exit
  // (edit-shape-pending.json); until then the changed input stays, and the next edit meets the same exit.
  'inherited resolver input': {
    predecessor: 'clean', background: 0, defaults: false,
    additional: {
      '.gitignore': '/tsconfig.json\n', 'entry.ts': 'import "@/pick";\n', 'alt/pick.ts': 'export function pick() { return 1; }\n',
      'src/pick.ts': 'export function pick() { return 2; }\n', 'quiet.py': 'def quiet():\n    return 0\n',
    },
    edit: [
      ['tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['alt/*'] } } })],
      ['quiet.py', 'def quiet():\n    return 1\n'],
    ],
    route: /^edit-shape-fallback$/, exactReplays: 1, nextKeyed: false,
  },
};

test.runIf(process.platform === 'linux').each(Object.keys(EXACT_REPLAY_ARMS))('R2 102 forceExactReplay: %s', async arm => {
  const { predecessor, background = 4, additional = {}, defaults = true, prepare, edit, route, exactReplays, nextKeyed } =
    EXACT_REPLAY_ARMS[arm]!;
  const { checkout, generation, directory } = await fixture(background, additional, predecessor, undefined, defaults);
  const injection = prepare?.(checkout);
  for (const [file, source] of edit) write(checkout.root, file, source);
  let sync: CensusSync;
  try { sync = await censusSync(checkout, directory); } finally { injection?.restore(); }
  ready(sync.step);
  await expectFreshParity(checkout, generation, directory, arm);
  write(checkout.root, 'extra.py', unrelatedEdits[0]!);
  const next = await censusSync(checkout, directory);
  ready(next.step);
  const evidence = JSON.stringify({ arm, fired: injection?.fired() ?? null, sync: exactReplaySummary(sync),
    next: exactReplaySummary(next) });
  console.log(`R9_B2_R2_102 ${evidence}`);
  expectExactReplayOnlyAfterExit(arm, sync);
  expectExactReplayOnlyAfterExit(`${arm}, next edit`, next);
  // Power: the arm reached the route it is built for, with its injection fired once.
  if (injection) expect(injection.fired(), `${arm}: the injection fired other than once: ${evidence}`).toBe(1);
  expect(sync.record.route, `${arm}: the sync did not reach the arm's route: ${evidence}`).toMatch(route);
  expect(sync.record.counters.exactReplays, `${arm}: exact replays: ${evidence}`).toBe(exactReplays);
  if (nextKeyed !== false) expect(next.record.route, `${arm}: the next edit is not keyed: ${evidence}`).toBe('keyed');
}, 300_000);

// Repair plan D2 (B2Lead4's routing input): an exact rebuild that could not seal the keyed receipts records its cause
// on the overlay (`overlay_unordered_reason`, L4Seal). The predecessor proof names that cause on the next edit. The
// cause is the predecessor's, not the edit's, so the sync drops the overlay and rebuilds from the base on the keyed
// route, which seals a keyed predecessor: one replay from the prior overlay that refuses, one keyed replay from the base
// that reports the cause, and no exact replay. Then the next edit is keyed and an unchanged sync keeps the overlay.
// The fixture writes the cause on an established overlay as such an exact rebuild leaves it (project_metadata is not a
// sealed table). The value is the one every engine of this line names (a checkout with a Ruby file).
test.runIf(process.platform === 'linux')('D2: a recorded unsealed cause rebuilds from the base', async () => {
  const cause = predecessorProof.UNSUPPORTED_RUBY_REFERENCE_ORDER;
  const { checkout, generation, directory } = await fixture(4, listener);
  changeOverlay(checkout, db => expect(db.prepare('INSERT OR REPLACE INTO project_metadata VALUES (?, ?, ?)')
    .run(predecessorProof.UNORDERED_PREDECESSOR_KEY, cause, Date.now()).changes).toBe(1));
  write(checkout.root, providerPath, addAction(2));
  const rebuilt = await censusSync(checkout, directory);
  ready(rebuilt.step);
  const rebuiltStep = stepRecord(checkout, generation, rebuilt.step);
  await expectFreshParity(checkout, generation, directory, 'recorded cause: rebuild');
  write(checkout.root, 'extra.py', unrelatedEdits[0]!);
  const next = await censusSync(checkout, directory);
  const nextStep = stepRecord(checkout, generation, ready(next.step));
  await expectFreshParity(checkout, generation, directory, 'recorded cause: next edit');
  const unchanged = ready(await observeSync(checkout));
  const evidence = JSON.stringify({ rebuild: { calls: rebuilt.step.calls, lines: rebuilt.lines, record: rebuilt.record,
    ...rebuiltStep }, next: { ...nextStep, lines: next.lines },
  unchanged: { runs: unchanged.runs.length, attempts: unchanged.attempts.length } });
  console.log(`R9_B2_RECORDED_CAUSE ${evidence}`);
  expect(rebuilt.step.calls, `the recorded cause did not rebuild from the base on the keyed route: ${evidence}`).toEqual([
    { from: 'prior', forced: false, rebuildReason: undefined },
    { from: 'base', forced: false, rebuildReason: cause },
  ]);
  expect(rebuilt.record.counters.exactReplays, `the rebuild ran exact replay: ${evidence}`).toBe(0);
  expect(rebuilt.lines, `the rebuild's census: ${evidence}`).toEqual([{ class: 'edit-shape', reason: cause, condition: null }]);
  expect(rebuiltStep.route, evidence).toMatchObject({ route: 'fallback', reason: cause });
  expect(nextStep.route, `the next edit after the rebuild is not keyed: ${evidence}`).toMatchObject({ route: 'keyed' });
  expect(next.lines, `the next edit left the keyed route: ${evidence}`).toEqual([]);
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts.length },
    `the unchanged sync after the rebuild replayed: ${evidence}`).toEqual({ runs: 0, attempts: 0 });
}, 300_000);

// Review MEDIUM-4: exact replay seeds the keyed receipts through the initial reference order, whose publish() wrapped
// every failed check as IncompatibleOrDamaged('unproved-initial-reference-order'), so the sync refused the base as
// damaged (needs-rebase). A healthy base reaches one of those checks: its callback synthesis edge comes from the edited
// file, and the edit removes the only emit, so the replay synthesizes nothing (the seed runs) while the edit masks the
// base synthesis edge's source (the derived edges cannot close). That is the edit's shape, not damage: the exact replay
// publishes the edit and the sync never refuses the base. The exact replay is reached through a real edit-shape exit
// (the keyed selection returns nothing; the test checks that the injection fired).
const emitterFiles = {
  'listeners.ts': "import { EventEmitter } from 'events';\nexport const notifications = new EventEmitter();\n" +
    "export function onDraftCreated() {}\nnotifications.on('draft-created', onDraftCreated);\n",
  'publish.ts': "import { notifications } from './listeners';\nexport function publish() { notifications.emit('draft-created'); }\n",
};

test.runIf(process.platform === 'linux')('D2: an exact replay whose seed cannot close derived edges publishes', async () => {
  const { checkout, generation, directory } = await fixture(4, emitterFiles);
  const synthesized = () => {
    const published = openPublished(checkout, generation);
    try {
      return published.getDb().prepare(`SELECT count(*) AS n FROM edges e JOIN nodes s ON s.id = e.source
        JOIN nodes t ON t.id = e.target WHERE s.name = 'publish' AND t.name = 'onDraftCreated'`).get().n as number;
    } finally { published.close(); }
  };
  expect(synthesized(), 'the base has the synthesized callback edge from publish').toBeGreaterThan(0);
  const injected = { calls: 0 };
  const selection = vi.spyOn(dependencySelection, 'seekChangedReferenceDependencies').mockImplementation(() => {
    injected.calls++;
    return undefined;
  });
  write(checkout.root, 'publish.ts', "import { notifications } from './listeners';\nexport function publish() { return notifications; }\n");
  let exit: Awaited<ReturnType<typeof censusSync>>;
  try { exit = await censusSync(checkout, directory); } finally { selection.mockRestore(); }
  const outcome = exit.step.outcome.kind === 'refused'
    ? { refused: exit.step.outcome.error instanceof Error ? exit.step.outcome.error.message : String(exit.step.outcome.error) }
    : { ready: exit.step.outcome.value };
  const evidence = JSON.stringify({ keyedSelections: injected.calls, outcome, calls: exit.step.calls, lines: exit.lines,
    record: exit.record });
  console.log(`R9_B2_SEED_EDGE_CLOSURE ${evidence}`);
  expect(injected.calls, `the keyed selection the injection replaces never ran: ${evidence}`).toBeGreaterThan(0);
  expect(outcome, `the exact replay refused a healthy base: ${evidence}`).toEqual({ ready: generation });
  expect(exit.lines, `the sync's census: ${evidence}`).toEqual([
    { class: 'edit-shape', reason: 'missing-touched-dependency-reads', condition: null },
  ]);
  expect(exit.record.counters.exactReplays, `exact replays: ${evidence}`).toBe(1);
  expect(synthesized(), 'the edit removed the synthesized edge').toBe(0);
  await expectFreshParity(checkout, generation, directory, 'seed without derived edge closure');
}, 300_000);

// M5, kept for the sink D2 rewrites (replayOverlay's catch and the predecessor proof's marking): a sink narrows to the
// three refusal kinds, so a TypeError raised in the predecessor proof of an established overlay propagates, the same
// object. The test first checks that the injection fired.
test.runIf(process.platform === 'linux')('M5: a TypeError in the predecessor proof propagates', async () => {
  const { checkout } = await fixture(4, listener);
  const defect = new TypeError('injected predecessor proof defect');
  const injected = { fired: 0 };
  const original = predecessorProof.readProvenPriorCoverage;
  vi.spyOn(predecessorProof, 'readProvenPriorCoverage').mockImplementation((db, prior) => {
    if (prior === 'prior_overlay' && injected.fired === 0) {
      injected.fired++;
      throw defect;
    }
    return original(db, prior);
  });
  write(checkout.root, providerPath, addAction(2));
  const step = await observeSync(checkout);
  expect(injected.fired, 'the predecessor proof of the prior overlay never ran').toBe(1);
  expect(step.calls, 'one replay, from the prior overlay').toEqual([{ from: 'prior', forced: false, rebuildReason: undefined }]);
  expect(step.outcome.kind === 'refused' ? step.outcome.error : step.outcome).toBe(defect);
}, 120_000);

// R8 (repair plan section 9): the fourth route of review section 3, the non-forced old builder reusing prior extraction.
test.runIf(process.platform === 'linux')('R8: damaged extraction rows of a prior overlay are never reused', async () => {
  const { checkout, generation, directory } = await fixture(4, listener);
  damagePredecessorEdgeOrder(checkout);
  write(checkout.root, providerPath, addAction(2));
  const fallback = stepRecord(checkout, generation, ready(await observeSync(checkout)));
  // Damage one retained local file's extraction. Its receipt (path, digest, signature) still matches the checkout.
  changeOverlay(checkout, db => {
    expect(db.prepare(`SELECT path FROM raw_extraction_reuse_v1 WHERE path = 'established0.go'`).all())
      .toEqual([{ path: 'established0.go' }]);
    expect(db.prepare(`UPDATE raw_nodes SET name = 'damagedTarget0'
      WHERE file_path = 'established0.go' AND name = 'unrelatedTarget0'`).run().changes).toBe(1);
  });
  write(checkout.root, 'extra.py', unrelatedEdits[0]!);
  const next = stepRecord(checkout, generation, ready(await observeSync(checkout)));
  const published = openPublished(checkout, generation);
  let damaged: unknown[];
  try {
    damaged = published.getDb().prepare(`SELECT file_path, name FROM nodes WHERE name = 'damagedTarget0'`).all();
  } finally { published.close(); }
  console.log(`R9_B2_R8 ${JSON.stringify({ fallback, next, damaged })}`);
  expect(damaged, `the published overlay reused damaged prior extraction rows: ${JSON.stringify(next)}`).toEqual([]);
  await expectFreshParity(checkout, generation, directory, 'after the damaged predecessor');
}, 120_000);

// R2 row `:102` (repair plan 1.3): a first init with local edits starts from the base that already exists.
test.runIf(process.platform === 'linux')('R2 102: a first init on a dirty checkout is keyed', async () => {
  const { checkout, generation, directory, init } = await fixture(4, listener, 'clean',
    root => write(root, providerPath, addAction(2)));
  const record = { ...stepRecord(checkout, generation, init), discovered: init.runs.map(run => run.discoveredChanges) };
  write(checkout.root, 'extra.py', unrelatedEdits[0]!);
  const next = stepRecord(checkout, generation, ready(await observeSync(checkout)));
  console.log(`R9_B2_DIRTY_INIT ${JSON.stringify({ init: record, next })}`);
  expect(record.runs, JSON.stringify(record)).toBe(1);
  expect(record.route, `the first init on a dirty checkout is not keyed: ${JSON.stringify(record)}`).toMatchObject({ route: 'keyed' });
  expect(record.goAttempts, `the first init re-resolved background Go references: ${JSON.stringify(record)}`).toBe(0);
  expect(next.route, JSON.stringify(next)).toMatchObject({ route: 'keyed' });
  await expectFreshParity(checkout, generation, directory, 'after the first init and an edit');
}, 120_000);

// Repair plan 2.5 row 1: the only matrix shapes whose base holds no references.
test.runIf(process.platform === 'linux').each(['file-addition', 'file-deletion'] as const)(
  '2.5 row 1: %s on a zero-reference base is keyed', async shape => {
    const def = (name: string) => `def ${name}():\n    return 1\n`;
    const { checkout, generation, directory } = await fixture(0,
      { 'kept.py': def('kept'), 'deleted.py': def('first_removed') }, 'clean', undefined, false);
    const base = createDatabase(path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
    try {
      expect(base.prepare('SELECT count(*) AS n FROM raw_unresolved_refs').get()!.n, 'the base holds no references').toBe(0);
    } finally { base.close(); }
    if (shape === 'file-addition') write(checkout.root, 'added.py', def('file_first'));
    else fs.rmSync(path.join(checkout.root, 'deleted.py'));
    const step = stepRecord(checkout, generation, ready(await observeSync(checkout)));
    console.log(`R9_B2_ZERO_REFERENCES ${JSON.stringify({ shape, step })}`);
    expect(step.route, `${shape} on a zero-reference base is not keyed: ${JSON.stringify(step)}`).toMatchObject({ route: 'keyed' });
    await expectFreshParity(checkout, generation, directory, shape);
  }, 120_000,
);

// Part a's M8 report (R9Lead-3.PartALead): an edit on a covered non-WAL overlay crashed with
// `UNIQUE constraint failed: resolution_dependency_posting...` on the old non-forced builder
// (replay.ts:106 at b2f46b3b). The overlay is built the way `nonWalFixture` in
// shared-predecessor-proof.test.ts (part a, ef5d85d8) builds it. Under D2 the keyed route refuses a
// non-WAL predecessor as `prior-overlay-not-wal` (engine-format) and the sync rebuilds from the base.
test.runIf(process.platform === 'linux')('D2: an edit on a covered non-WAL overlay is rebuilt from the base', async () => {
  const { checkout, generation, directory } = await fixture(0, {
    'reader.go': 'package background\nfunc reader() { editedTarget() }\n',
    'background.go': 'package background\nfunc background() {\n  absentBackground0()\n}\n',
  }, 'clean');
  vi.spyOn(sqliteAdapter, 'canBackupDatabase').mockReturnValue(false);
  write(checkout.root, 'provider.go', 'package background\nfunc editedTarget() {}\n');
  const first = ready(await observeSync(checkout));
  expect(dependencyExecution(first.runs.at(-1)!.result), 'the first edit is keyed from the base').toMatchObject({ route: 'keyed' });
  const { db } = createDatabase(overlayPath(checkout));
  try { expect(db.pragma('journal_mode', { simple: true })).toBe('delete'); } finally { db.close(); }

  write(checkout.root, 'provider.go', 'package background\nfunc editedTarget() {}\nfunc otherTarget() {}\n');
  const edited = ready(await observeSync(checkout));
  expect(dependencyExecution(edited.runs.at(-1)!.result)).toMatchObject({ route: 'fallback', reason: 'prior-overlay-not-wal' });
  await expectFreshParity(checkout, generation, directory, 'edit on a non-WAL overlay');
}, 120_000);

// The keyed route for shared-sparse-work.test.ts's Go growth case (repair plan D2 line 148: the
// grouped builder that case measured is deleted). With ten times the unchanged Go population, a Go
// edit stays keyed, equals a fresh index, and its resolver work does not grow with the population.
test.runIf(process.platform === 'linux')('D2: a Go edit stays keyed with bounded work as an unchanged Go population grows', async () => {
  const records: Array<ReturnType<typeof stepRecord> & { count: number }> = [];
  for (const count of [12, 120]) {
    const { checkout, generation, directory } = await fixture(count);
    write(checkout.root, 'established0.go', 'package background\nfunc unrelatedTarget0() {}\nfunc addedTarget() {}\n');
    records.push({ count, ...stepRecord(checkout, generation, ready(await observeSync(checkout))) });
    await expectFreshParity(checkout, generation, directory, `Go edit beside ${count} Go files`);
  }
  console.log(`R9_D2_GO_GROWTH ${JSON.stringify(records)}`);
  const [small, large] = records as [typeof records[number], typeof records[number]];
  for (const record of records) expect(record.route, JSON.stringify(record)).toMatchObject({ route: 'keyed' });
  expect(large.attempts, JSON.stringify(records)).toBeLessThanOrEqual(small.attempts + 16);
  expect(large.goAttempts, JSON.stringify(records)).toBeLessThanOrEqual(small.goAttempts + 16);
  for (const field of ['producerVisits', 'postingReads', 'exactAttempts'] as const) {
    expect(large.route![field], `${field}: ${JSON.stringify(records)}`).toBeLessThanOrEqual(small.route![field] + 16);
  }
}, 600_000);
