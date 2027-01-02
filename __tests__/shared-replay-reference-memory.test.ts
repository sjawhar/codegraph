/**
 * R9 c-r6 (INFRA-6812): the exact replay from the base keeps nothing for each reference it resolves.
 *
 * Any sync that leaves the keyed route (an edit-shape exit, a refused predecessor) rebuilds its overlay
 * with the exact replay from the base (replay.ts buildReplayOverlay), which resolves every reference of
 * the repository again under a dependency capture. On Legion (4.13 million references) c-r6 ran out of
 * Node's default heap there (Jobs d9fa6018 and 2d265a87: the heap fell after the keyed attempt, then grew
 * in a straight line until V8 aborted). On generated repositories the replay's heap after a full
 * collection grew by 290-450 bytes for each reference, with no saturation: per-context memos in
 * name-matcher.ts filled for each reference (JS_FN_LOCAL_MEMO), each function line range and name
 * (JS_CODE_BINDS) and each candidate (LEXICAL_SCOPE_MEMO, with the reads the capture keeps for each of its
 * entries) were dropped only when the resolve ended.
 *
 * The test forces the exact replay of a one-file edit and reads the heap after a full collection at the
 * end of each resolver batch, with the resolver's LRU caches emptied first (they are bounded by count and
 * weight). From the third batch on, the heap may grow by at most BYTES_PER_REFERENCE for each reference
 * resolved: a structure that keeps something for each reference grows with the repository, and Legion has
 * about 90 times the references of this one. The replayed overlay must still equal a fresh index.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { LRUCache } from '../src/resolution/lru-cache';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/replay-reference-memory';
const temporary: string[] = [];
/**
 * Few declarations, many references, resolved by name: each function calls the helpers of its own file,
 * 48 calls, one a line. A structure bounded by declarations (the resolver's node caches, a memo by
 * candidate or target) grows by 25 nodes for each 384 references; one kept for each reference grows with
 * each of them. 120 x 8 x 48: 46,080 references, ten resolver batches of 5,000.
 */
const FILES = 120;
const FUNCTIONS_PER_FILE = 8;
const HELPERS_PER_FILE = 16;
const CALLS_PER_FUNCTION = 48;
/** The growth a batch may show for each reference it resolved, from the third batch on. */
const BYTES_PER_REFERENCE = 100;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function source(file: number): string {
  const lines: string[] = [];
  for (let helper = 0; helper < HELPERS_PER_FILE; helper++) {
    lines.push(`function helper${file}_${helper}(x: number): number { return x + ${helper}; }`);
  }
  for (let index = 0; index < FUNCTIONS_PER_FILE; index++) {
    lines.push(`export function fn${file}_${index}(x: number): number {`, '  let total = x;');
    for (let call = 0; call < CALLS_PER_FUNCTION; call++) lines.push(`  total += helper${file}_${call % HELPERS_PER_FILE}(x);`);
    lines.push('  return total;', '}');
  }
  return `${lines.join('\n')}\n`;
}

async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-replay-reference-memory-'));
  temporary.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (let file = 0; file < FILES; file++) fs.writeFileSync(path.join(root, `m${file}.ts`), source(file));
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error(`Fixture is not configured for shared CodeGraph: ${root}`);
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation };
}

/** `v8.queryObjects` collects all garbage before it counts; its class is only the argument it needs. */
class FullCollection {}
function heapAfterFullCollection(): number {
  v8.queryObjects(FullCollection, { format: 'count' });
  v8.queryObjects(FullCollection, { format: 'count' });
  return v8.getHeapStatistics().used_heap_size;
}

/** Least-squares slope of `heap` over the batches, in bytes per batch. */
function slope(heap: readonly number[]): number {
  const mx = (heap.length - 1) / 2;
  const my = heap.reduce((sum, y) => sum + y, 0) / heap.length;
  let numerator = 0;
  let denominator = 0;
  heap.forEach((y, x) => { numerator += (x - mx) * (y - my); denominator += (x - mx) ** 2; });
  return numerator / denominator;
}

function graphRows(db: SqliteDatabase) {
  const omitted: Record<string, readonly string[]> = {
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  };
  return Object.fromEntries(Object.entries(omitted).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter((name) => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

test.runIf(process.platform === 'linux')(
  'the exact replay from the base keeps nothing for each reference it resolves', async ({ task }) => {
    const { checkout, generation } = await fixture();
    fs.writeFileSync(path.join(checkout.root, 'm0.ts'), `// moved down one line\n${source(0)}`);
    // Each batch the replay resolves: its references, and the heap after a full collection once it ends.
    const batches: { references: number; heap: number }[] = [];
    let measuring = false;
    // Not vi.spyOn: a spy keeps the arguments and the result of every call, each batch's references.
    const resolver = ReferenceResolver.prototype as unknown as { resolveBatchYielding(batch: unknown[], ...rest: unknown[]): Promise<unknown> };
    const resolveBatch = resolver.resolveBatchYielding;
    resolver.resolveBatchYielding = async function measured(this: object, batch: unknown[], ...rest: unknown[]) {
      const result = await resolveBatch.call(this, batch, ...rest);
      if (measuring) {
        // The resolver's LRU caches hold at most a fixed count and weight of nodes and file text, which this
        // repository does not reach: emptied, they show only what grows with it. Reads through the
        // dependency capture post the same keys on a cache hit and a miss.
        for (const value of Object.values(this)) if (value instanceof LRUCache) value.clear();
        batches.push({ references: batch.length, heap: heapAfterFullCollection() });
      }
      return result;
    };
    const replays: replay.OverlayReplay[] = [];
    const replayOverlay = replay.replayOverlay;
    vi.spyOn(replay, 'replayOverlay').mockImplementation(async (options) => {
      const result = await replayOverlay({ ...options, forceExactReplay: true });
      replays.push(result);
      return result;
    });
    measuring = true;
    try { expect(await syncShared(checkout)).toBe(generation); } finally {
      measuring = false;
      resolver.resolveBatchYielding = resolveBatch;
    }
    expect(replays, 'one overlay replay').toHaveLength(1);
    expect(replays[0]!.replayWork.dependencyExecution?.route, 'the sync took the exact replay from the base').toBe('fallback');

    const measured = batches.slice(2);
    const references = measured.reduce((sum, { references: count }) => sum + count, 0);
    const bytesPerReference = Math.round(slope(measured.map(({ heap }) => heap)) / (references / measured.length));
    const facts = {
      batches: batches.length, references: batches.reduce((sum, { references: count }) => sum + count, 0),
      heapMiB: batches.map(({ heap }) => Math.round(heap / 10485.76) / 100), bytesPerReference,
    };
    (task.meta as Record<string, unknown>).replayReferenceMemory = facts;
    console.log(`REPLAY-REFERENCE-MEMORY ${JSON.stringify(facts)}`);
    // The instrument reads the replay of every reference, over enough batches for a slope.
    expect(facts.references).toBeGreaterThanOrEqual(FILES * FUNCTIONS_PER_FILE * CALLS_PER_FUNCTION);
    expect(measured.length).toBeGreaterThanOrEqual(5);
    expect(bytesPerReference, `heap growth for each reference the exact replay resolved, from the third batch on: ` +
      `${bytesPerReference} bytes (heap MiB by batch: ${facts.heapMiB.join(', ')})`).toBeLessThanOrEqual(BYTES_PER_REFERENCE);

    // The replayed overlay equals a fresh index of the same tree.
    const { status, connection } = openSharedIndex(checkout, 'verify');
    let shared: ReturnType<typeof graphRows>;
    try {
      expect(status).toMatchObject({ state: 'ready', generation, differences: 1 });
      if (!connection) throw new Error('Ready overlay did not open');
      shared = graphRows(connection.getDb());
    } finally { connection?.close(); }
    const fresh = await CodeGraph.init(checkout.root);
    try {
      expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    } finally { fresh.close(); }
    const oracle = getDatabasePath(checkout.root);
    const { db } = createDatabase(oracle, { readOnly: true });
    try { expect(shared).toEqual(graphRows(db)); } finally {
      db.close();
      fs.unlinkSync(oracle);
    }
  }, 600_000,
);
