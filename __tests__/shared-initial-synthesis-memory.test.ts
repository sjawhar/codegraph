/**
 * R9 (INFRA-6812, PR b2), review finding 7: the exact replay seed's synthesis step holds no
 * result set that grows with the repository, only with the change.
 *
 * An exact rebuild reads the whole tree, so its work grows with the repository; but the overlay
 * keeps only its difference from the base (replay-initial-synthesis.ts), so the seed needs to
 * hold only the changed pairs and partitions in memory. Two repositories with the same one-file
 * change, one with N events and one with 4N, must materialize the same amount during `prepare()`
 * and `publish()`: the largest `.all()` result of each statement, and in the heap, what it holds
 * at once during `prepare()` (sampled after a collection every SAMPLE_SEEKS receipt seeks) and
 * what it keeps from `prepare()` to `publish()` (its owners and unchanged partitions). Each may
 * grow by at most RETAINED_BYTES_PER_EVENT for each event the wide repository adds. The
 * proposals the seeks return, the owner lookups and the unchanged partition deletes are work,
 * which an exact rebuild does for the whole tree; the test reports them.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as initialSynthesis from '../src/shared/replay-initial-synthesis';
import * as edgeOrder from '../src/shared/replay-synthesis-edge-order';
import * as dependencies from '../src/shared/resolution-dependencies';
import { openSharedIndex } from '../src/shared/store';
import * as synthesisProposals from '../src/shared/synthesis-proposals';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const EXPECTED_RED: ExpectedRedTable = {
  // Review finding 7: the seed seeks every base and main proposal pair and keeps every owner and unchanged partition.
  'the exact rebuild synthesis seed holds no work that grows with the repository': { pr: 'b2',
    reason: /^the synthesis seed materializes work that grows with the repository: / },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

type SqliteStatement = { all(...params: unknown[]): unknown[]; readonly sourceSQL: string };
const { StatementSync } = require('node:sqlite') as { StatementSync: { prototype: SqliteStatement } };
v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

const repo = 'github.com/example/initial-synthesis-memory';
const directories: string[] = [];
const KEYED_RECEIPTS = ['overlay_reference_order_receipt', 'resolution_dependency_schedule_coverage', 'resolution_dependency_seal'];
const EVENTS_PER_FILE = 50;
const FILES = { narrow: 8, wide: 32 } as const;
// At 70d00f18 the seed kept about 280 bytes per event (Job 0132b322: 186 KB at 50 events, 228 KB at 200).
const RETAINED_BYTES_PER_EVENT = 128;
const SAMPLE_SEEKS = 200;
type Size = keyof typeof FILES;

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const listeners = (file: string, events: readonly string[]) => "import { EventEmitter } from 'events';\n" +
  `export const ${file} = new EventEmitter();\n` + events.map(event => `export function on_${event}() {}\n`).join('') +
  events.map(event => `${file}.on('${event}', on_${event});\n`).join('');
const emitters = (file: string, events: readonly string[]) => `import { ${file} } from './${file}';\n` +
  events.map(event => `export function fire_${event}(): void { ${file}.emit('${event}'); }\n`).join('');

/** Every file pair has the same shape; only their count differs. The change is in its own pair. */
function sources(size: Size): Record<string, string> {
  const files: Record<string, string> = {
    'busx.ts': listeners('busx', ['xa', 'xb']), 'firex.ts': emitters('busx', ['xa']),
    'other.ts': 'export function other(): number { return 1; }\n',
  };
  for (let file = 0; file < FILES[size]; file++) {
    const events = Array.from({ length: EVENTS_PER_FILE }, (_, index) => `f${file}e${index}`);
    files[`bus${file}.ts`] = listeners(`bus${file}`, events);
    files[`fire${file}.ts`] = emitters(`bus${file}`, events);
  }
  return files;
}

async function fixture(size: Size) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-initial-synthesis-memory-'));
  directories.push(directory);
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
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(sources(size))) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '-A', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory };
}

/** One sync, with the exact rebuild when `exact`: the route of each replay it runs. */
async function sync(checkout: SharedCheckout, exact: boolean) {
  const routes: unknown[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true,
      ...(exact ? { forceExactReplay: true, sparsePublicationFallback: 'edit-shape-exit' } : {}) });
    routes.push((result.replayWork as { dependencyExecution?: unknown }).dependencyExecution ?? null);
    return result;
  });
  try { return { generation: await syncShared(checkout), routes }; } finally { observed.mockRestore(); }
}

function heapUsed(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

/** Counts the seed's materialized work while its `prepare()` or `publish()` runs. */
function measureSeed() {
  const facts = {
    prepared: 0, published: 0, unsealed: null as string | null,
    largest: new Map<string, number>(), seekProposals: 0, ownerCalls: { prepare: 0, publish: 0 }, unchangedDeletes: 0,
    heap: { beforePrepare: 0, peakInPrepare: 0, afterPrepare: 0, afterPublish: 0 }, seeks: 0,
  };
  let measuring: 'prepare' | 'publish' | undefined;
  const all = StatementSync.prototype.all;
  StatementSync.prototype.all = function materialized(this: SqliteStatement, ...params: unknown[]) {
    const rows = all.apply(this, params);
    if (measuring) {
      const sql = this.sourceSQL.replace(/\s+/g, ' ').trim().slice(0, 160);
      if (rows.length > (facts.largest.get(sql) ?? 0)) facts.largest.set(sql, rows.length);
    }
    return rows;
  };
  const openReceipt = synthesisProposals.openSynthesisProposalReceipt;
  const spies: { mockRestore(): void }[] = [vi.spyOn(synthesisProposals, 'openSynthesisProposalReceipt').mockImplementation((...args) => {
    const receipt = openReceipt(...args);
    if (!receipt) return receipt;
    const counted = (seek: synthesisProposals.SynthesisProposalReceipt['seek']) => (source: string, target: string) => {
      const proposals = seek(source, target);
      if (measuring) facts.seekProposals += proposals?.length ?? 0;
      if (measuring === 'prepare' && ++facts.seeks % SAMPLE_SEEKS === 0) facts.heap.peakInPrepare = Math.max(facts.heap.peakInPrepare, heapUsed());
      return proposals;
    };
    return { ...receipt, seek: counted(receipt.seek), seekGoStructural: counted(receipt.seekGoStructural) };
  })];
  const openOrder = edgeOrder.openSynthesisEdgeOrder;
  spies.push(vi.spyOn(edgeOrder, 'openSynthesisEdgeOrder').mockImplementation(db => {
    const order = openOrder(db);
    return order && { ...order, owner: (phase, proposal) => {
      if (measuring) facts.ownerCalls[measuring]++;
      return order.owner(phase, proposal);
    } };
  }));
  const deletePartition = dependencies.deleteDerivedReadsByPartition;
  spies.push(vi.spyOn(dependencies, 'deleteDerivedReadsByPartition').mockImplementation((...args) => {
    if (measuring) facts.unchangedDeletes++;
    return deletePartition(...args);
  }));
  const capture = initialSynthesis.captureInitialSynthesis;
  spies.push(vi.spyOn(initialSynthesis, 'captureInitialSynthesis').mockImplementation(db => {
    const inner = capture(db);
    return { ...inner, prepare() {
      facts.heap.beforePrepare = heapUsed();
      measuring = 'prepare';
      let seed: ReturnType<typeof inner.prepare>;
      try { seed = inner.prepare(); } finally { measuring = undefined; }
      facts.prepared++;
      if ('unsealed' in seed) {
        facts.unsealed = seed.unsealed;
        return seed;
      }
      facts.heap.afterPrepare = heapUsed();
      facts.heap.peakInPrepare = Math.max(facts.heap.peakInPrepare, facts.heap.afterPrepare);
      const prepared = seed;
      return { publish() {
        measuring = 'publish';
        try { return prepared.publish(); } finally {
          measuring = undefined;
          facts.published++;
          facts.heap.afterPublish = heapUsed();
        }
      } };
    } };
  }));
  // Each measurement wraps the original functions, not the previous measurement's spies.
  return { facts, restore: () => {
    StatementSync.prototype.all = all;
    for (const spy of spies) spy.mockRestore();
  } };
}

function publishedReceipts(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  try {
    const db = connection.getDb();
    return {
      receipts: db.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN (${KEYED_RECEIPTS.map(() => '?').join(', ')})
        ORDER BY name`).all(...KEYED_RECEIPTS).map(row => row.name as string),
      recordedReason: db.prepare(`SELECT value FROM main.project_metadata WHERE key = 'overlay_unordered_reason'`).get()?.value ?? null,
    };
  } finally { connection.close(); }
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

/** The published graph equals a fresh standalone index of a copy of the same working tree. */
async function expectFreshParity(checkout: SharedCheckout, directory: string) {
  const { connection } = openSharedIndex(checkout);
  if (!connection) throw new Error('The published fixture did not open');
  let actual: ReturnType<typeof graphRows>;
  try { actual = graphRows(connection.getDb()); } finally { connection.close(); }
  const freshRoot = path.join(directory, 'fresh');
  fs.mkdirSync(freshRoot);
  for (const file of fs.readdirSync(checkout.root)) {
    if (file.endsWith('.ts')) fs.copyFileSync(path.join(checkout.root, file), path.join(freshRoot, file));
  }
  const fresh = await CodeGraph.init(freshRoot);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  try { expect(actual, 'the exact rebuild against a fresh index').toEqual(graphRows(oracle)); } finally { oracle.close(); }
}

/** A keyed edit, then the exact rebuild of a one-file change: the seed's measured work. */
async function seedWork(size: Size) {
  const { checkout, generation, directory } = await fixture(size);
  fs.writeFileSync(path.join(checkout.root, 'other.ts'), 'export function other(): number { return 2; }\n');
  expect(await sync(checkout, false)).toMatchObject({ generation, routes: [{ route: 'keyed' }] });
  fs.writeFileSync(path.join(checkout.root, 'firex.ts'), emitters('busx', ['xb']));
  const { facts, restore } = measureSeed();
  let rebuilt: Awaited<ReturnType<typeof sync>>;
  try { rebuilt = await sync(checkout, true); } finally { restore(); }
  const published = publishedReceipts(checkout, generation);
  const evidence = JSON.stringify({ size, rebuilt, receipts: published, seed: { prepared: facts.prepared, published: facts.published, unsealed: facts.unsealed } });
  expect(rebuilt.generation, evidence).toBe(generation);
  expect({ prepared: facts.prepared, published: facts.published }, `the seed did not prepare and publish once: ${evidence}`)
    .toEqual({ prepared: 1, published: 1 });
  expect(published, `the exact rebuild published no keyed receipts: ${evidence}`).toEqual({ receipts: KEYED_RECEIPTS, recordedReason: null });
  await expectFreshParity(checkout, directory);
  return facts;
}

test.runIf(process.platform === 'linux')(
  'the exact rebuild synthesis seed holds no work that grows with the repository', async ({ task }) => {
    const narrow = await seedWork('narrow');
    const wide = await seedWork('wide');
    const top = (largest: Map<string, number>) => [...largest].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const retained = (facts: typeof narrow) => facts.heap.afterPrepare - facts.heap.beforePrepare;
    const peak = (facts: typeof narrow) => facts.heap.peakInPrepare - facts.heap.beforePrepare;
    const report = (size: Size, facts: typeof narrow) => ({ events: FILES[size] * EVENTS_PER_FILE,
      peakInPrepare: peak(facts), retainedByPrepare: retained(facts), afterPublish: facts.heap.afterPublish - facts.heap.beforePrepare,
      // Work, not memory: an exact rebuild reads every pair, proves every owner and drops every unchanged partition.
      seeks: facts.seeks, seekProposals: facts.seekProposals, ownerCalls: facts.ownerCalls, unchangedDeletes: facts.unchangedDeletes,
      top: top(facts.largest) });
    const facts = { narrow: report('narrow', narrow), wide: report('wide', wide) };
    (task.meta as Record<string, unknown>).initialSynthesisMemory = facts;
    console.log(`INITIAL-SYNTHESIS-MEMORY ${JSON.stringify(facts)}`);
    // The wide repository has four times the events of the narrow one.
    const added = facts.wide.events - facts.narrow.events;
    const grown = [
      ...[...wide.largest].filter(([sql, rows]) => rows > 2 * (narrow.largest.get(sql) ?? 0) + 64)
        .map(([sql, rows]) => `${rows} rows (narrow: ${narrow.largest.get(sql) ?? 0}) from ${sql}`),
      ...(peak(wide) - peak(narrow) > RETAINED_BYTES_PER_EVENT * added
        ? [`heap held in prepare ${peak(wide)} bytes (narrow: ${peak(narrow)}) for ${added} more events`] : []),
      ...(retained(wide) - retained(narrow) > RETAINED_BYTES_PER_EVENT * added
        ? [`retained heap ${retained(wide)} bytes (narrow: ${retained(narrow)}) for ${added} more events`] : []),
    ];
    expect(grown, `the synthesis seed materializes work that grows with the repository: ${grown.join('; ')}`).toEqual([]);
  }, 900_000,
);
