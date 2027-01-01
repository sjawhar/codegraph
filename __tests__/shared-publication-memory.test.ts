/**
 * R9 (INFRA-6812, PR b2): a keyed shared sync holds no result set that grows with the
 * producers an edit reaches.
 *
 * On Legion a one-file edit re-resolved 462,733 producers on the keyed route, and the
 * publication read each stage table whole with `.all()`: the dependency postings took the
 * heap from about 1.5 GiB to Node's default limit (Job cff263e0, `SELECT * FROM
 * main.resolution_dependency_posting`). The stage tables grow with the reach, so such a read
 * has no bound. Two edits of one repository, one that reaches N producers and one that
 * reaches 4N, must materialize `.all()` result sets of the same size: the repository is the
 * same, so only work that grows with the reach can differ.
 *
 * The same holds for rows the route keeps between reads. On Legion c-r6 (an A->B overlay
 * sync) ran out of the default heap inside the keyed route, before the publication (Jobs
 * 3803cacc and 62cea7a8): the bundle settlement read the raw reference row of every selected
 * producer from `temp.dependency_raw_refs` at its start and kept it until the feed ended, about
 * 1.1-1.4 GiB for 1.4-1.77 million producers. The second test counts those rows that are still
 * reachable while the sync reads them, for the same two edits.
 *
 * The third test closes a gap in the first one: it sees only `.all()`, so an ID list drained
 * with `Array.from(stmt.iterate())` passes it. The publication's capture pass reads the stage
 * connection's temp tables, which `apply` (another connection) cannot reach; a whole-table read
 * of one there whose size grows with the reach holds that list in memory until `apply` runs.
 * A keyed read (bound parameters, such as the incident edges of one touched node) streams the
 * rows of one key, and the test does not count it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as publication from '../src/shared/replay-dependency-publication';
import { openSharedIndex } from '../src/shared/store';

type SqliteStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  iterate(...params: unknown[]): IterableIterator<unknown>;
  readonly sourceSQL: string;
};
const { StatementSync } = require('node:sqlite') as { StatementSync: { prototype: SqliteStatement } };

const repo = 'github.com/example/publication-memory';
const temporary: string[] = [];
const FUNCTIONS_PER_FILE = 25;
const CALLER_FILES = { narrow: 8, wide: 32 } as const;
type Target = keyof typeof CALLER_FILES;

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** One repository for both edits: every caller file has the same shape, only the count of callers of each target differs. */
function sources(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [target, count] of Object.entries(CALLER_FILES)) {
    files[`${target}.ts`] = `export function ${target}Target(): number { return ${count}; }\n`;
    for (let file = 0; file < count; file++) {
      files[`${target}-caller${file}.ts`] = `import { ${target}Target } from './${target}';\n` +
        Array.from({ length: FUNCTIONS_PER_FILE },
          (_, index) => `export function ${target}Caller${file}_${index}(): number { return ${target}Target(); }\n`).join('');
    }
  }
  return files;
}

async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-publication-memory-'));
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
  for (const [file, source] of Object.entries(sources())) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error(`Fixture is not configured for shared CodeGraph: ${root}`);
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation };
}

/** A marker that lives exactly as long as the row it is attached to: a WeakMap value dies with its key. */
class LiveRawReference {}
const RAW_REFERENCES = /\btemp\.dependency_raw_refs\b/;
/** A table of the connection's own temp schema. */
const CONNECTION_TEMP = /\btemp\./;
const statementKey = (sql: string) => sql.replace(/\s+/g, ' ').trim().slice(0, 160);

/**
 * Counts the rows read from `temp.dependency_raw_refs` that are still reachable, every 32 reads.
 * A WeakRef cannot count them: it keeps its target alive until the current job ends, and the
 * keyed route reads and settles in one job, so every row would read as alive. `v8.queryObjects`
 * counts the markers after a full collection, and a marker is reachable only through its row.
 */
function rawReferenceRows() {
  const marks = new WeakMap<object, LiveRawReference>();
  const rows = { reads: 0, samples: [] as number[] };
  const track = (row: unknown) => {
    if (row === null || typeof row !== 'object') return;
    marks.set(row, new LiveRawReference());
    if (++rows.reads % 32 === 0) rows.samples.push(v8.queryObjects(LiveRawReference, { format: 'count' }));
  };
  return { rows, track };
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

/** The overlay graph after the edit equals a fresh index of the same tree. */
async function expectFreshParity(checkout: SharedCheckout, generation: string) {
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
}

/** Edit one target file and sync: the keyed route, its reach, and the largest `.all()` result of each statement. */
async function editSync(target: Target) {
  const { checkout, generation } = await fixture();
  fs.writeFileSync(path.join(checkout.root, `${target}.ts`), `// moved down one line\n${sources()[`${target}.ts`]}`);
  const replays: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const observer = vi.spyOn(replay, 'replayOverlay').mockImplementation(async (options) => {
    const result = await original({ ...options, measureReplayWork: true });
    replays.push(result);
    return result;
  });
  const largest = new Map<string, number>();
  const raw = rawReferenceRows();
  // The publication's capture pass: each temp-table statement's largest result, `.all()` or one `iterate()` drained.
  const capture = { active: false, calls: 0, reads: 0, largest: new Map<string, number>() };
  // Only a whole-table read (no bound parameters) of a temp table counts: it drains the table.
  const held = (sql: string, params: unknown[]) =>
    capture.active && params.length === 0 && CONNECTION_TEMP.test(sql) ? statementKey(sql) : undefined;
  const note = (key: string, rows: number) => {
    capture.reads += rows;
    if (rows > (capture.largest.get(key) ?? 0)) capture.largest.set(key, rows);
  };
  const capturePublication = publication.dependencyPublication;
  const captured = vi.spyOn(publication, 'dependencyPublication').mockImplementation((...args) => {
    capture.calls++;
    capture.active = true;
    try { return capturePublication(...args); } finally { capture.active = false; }
  });
  const { all, get, iterate } = StatementSync.prototype;
  StatementSync.prototype.all = function materialized(this: SqliteStatement, ...params: unknown[]) {
    const rows = all.apply(this, params);
    const sql = statementKey(this.sourceSQL);
    if (rows.length > (largest.get(sql) ?? 0)) largest.set(sql, rows.length);
    if (RAW_REFERENCES.test(this.sourceSQL)) rows.forEach(raw.track);
    const key = held(this.sourceSQL, params);
    if (key) note(key, rows.length);
    return rows;
  };
  StatementSync.prototype.get = function read(this: SqliteStatement, ...params: unknown[]) {
    const row = get.apply(this, params);
    if (RAW_REFERENCES.test(this.sourceSQL)) raw.track(row);
    return row;
  };
  StatementSync.prototype.iterate = function streamed(this: SqliteStatement, ...params: unknown[]) {
    const rows = iterate.apply(this, params);
    const tracked = RAW_REFERENCES.test(this.sourceSQL);
    const key = held(this.sourceSQL, params);
    if (!tracked && !key) return rows;
    return (function* yielded() {
      let count = 0;
      try {
        for (const row of rows) {
          if (tracked) raw.track(row);
          count++;
          yield row;
        }
      } finally { if (key) note(key, count); }
    })();
  };
  try { expect(await syncShared(checkout)).toBe(generation); } finally {
    Object.assign(StatementSync.prototype, { all, get, iterate });
    captured.mockRestore();
    observer.mockRestore();
  }
  expect(replays, 'one overlay replay').toHaveLength(1);
  const [result] = replays;
  expect(result!.publication?.kind, 'the edit took the keyed dependency patch').toBe('patched');
  expect(largest.size, 'the probe saw the sync read rows with `.all()`').toBeGreaterThan(0);
  await expectFreshParity(checkout, generation);
  return { largest, rows: raw.rows, capture, visited: result!.replayWork.rawReferencesVisited };
}

type EditRun = Awaited<ReturnType<typeof editSync>>;
let edits: Promise<Record<Target, EditRun>> | undefined;
/** Both tests read the same two syncs. */
const bothEdits = () => edits ??= (async () => ({ narrow: await editSync('narrow'), wide: await editSync('wide') }))();

test.runIf(process.platform === 'linux')(
  'a keyed sync materializes no result set that grows with the producers the edit reaches', async ({ task }) => {
    const { narrow, wide } = await bothEdits();
    const top = (largest: Map<string, number>) => [...largest].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const facts = { narrow: { visited: narrow.visited, top: top(narrow.largest) }, wide: { visited: wide.visited, top: top(wide.largest) } };
    (task.meta as Record<string, unknown>).publicationMemory = facts;
    console.log(`PUBLICATION-MEMORY ${JSON.stringify(facts)}`);
    // The knob works: the wide edit reaches about four times the producers of the narrow one.
    expect(narrow.visited).toBeGreaterThanOrEqual(CALLER_FILES.narrow * FUNCTIONS_PER_FILE);
    expect(wide.visited).toBeGreaterThanOrEqual(3 * narrow.visited);
    // A statement whose largest result grows with the reach holds the reached work in memory at once.
    const grown = [...wide.largest].filter(([sql, rows]) => rows > 2 * (narrow.largest.get(sql) ?? 0) + 64)
      .map(([sql, rows]) => `${rows} rows (narrow edit: ${narrow.largest.get(sql) ?? 0}) from ${sql}`);
    expect(grown, `reach ${narrow.visited} -> ${wide.visited}: .all() results that grow with the reach: ${grown.join('; ')}`).toEqual([]);
  }, 240_000,
);

test.runIf(process.platform === 'linux')(
  'a keyed sync keeps no raw reference row of each producer the edit reaches', async ({ task }) => {
    const { narrow, wide } = await bothEdits();
    const peak = (samples: readonly number[]) => Math.max(...samples);
    const facts = {
      narrow: { visited: narrow.visited, reads: narrow.rows.reads, peak: peak(narrow.rows.samples), samples: narrow.rows.samples.length },
      wide: { visited: wide.visited, reads: wide.rows.reads, peak: peak(wide.rows.samples), samples: wide.rows.samples.length },
    };
    (task.meta as Record<string, unknown>).rawReferenceRows = facts;
    console.log(`RAW-REFERENCE-ROWS ${JSON.stringify(facts)}`);
    // The instrument reads the reached rows, and it sees a live row: each sample counts the row being returned.
    expect(narrow.rows.reads).toBeGreaterThanOrEqual(CALLER_FILES.narrow * FUNCTIONS_PER_FILE);
    expect(wide.rows.reads).toBeGreaterThanOrEqual(3 * narrow.rows.reads);
    expect(narrow.rows.samples.length).toBeGreaterThan(0);
    expect(Math.min(...narrow.rows.samples, ...wide.rows.samples)).toBeGreaterThanOrEqual(1);
    // A route that keeps each reached producer's row holds rows that grow with the reach.
    expect(facts.wide.peak, `reach ${narrow.visited} -> ${wide.visited}: rows read from temp.dependency_raw_refs and still ` +
      `reachable: ${facts.wide.peak} (narrow edit: ${facts.narrow.peak}) over ${wide.rows.reads} reads (narrow edit: ${narrow.rows.reads})`)
      .toBeLessThanOrEqual(2 * facts.narrow.peak + 64);
  }, 240_000,
);

test.runIf(process.platform === 'linux')(
  'the publication capture drains no temp table that grows with the producers the edit reaches', async ({ task }) => {
    const { narrow, wide } = await bothEdits();
    const top = (largest: Map<string, number>) => [...largest].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const facts = {
      narrow: { visited: narrow.visited, calls: narrow.capture.calls, reads: narrow.capture.reads, top: top(narrow.capture.largest) },
      wide: { visited: wide.visited, calls: wide.capture.calls, reads: wide.capture.reads, top: top(wide.capture.largest) },
    };
    (task.meta as Record<string, unknown>).publicationCapture = facts;
    console.log(`PUBLICATION-CAPTURE ${JSON.stringify(facts)}`);
    // The instrument saw one capture pass per sync, and that pass read its temp tables.
    expect(narrow.capture.calls).toBe(1);
    expect(wide.capture.calls).toBe(1);
    expect(narrow.capture.reads).toBeGreaterThan(0);
    const grown = [...wide.capture.largest].filter(([sql, rows]) => rows > 2 * (narrow.capture.largest.get(sql) ?? 0) + 64)
      .map(([sql, rows]) => `${rows} rows (narrow edit: ${narrow.capture.largest.get(sql) ?? 0}) from ${sql}`);
    expect(grown, `reach ${narrow.visited} -> ${wide.visited}: whole temp tables the publication capture drains that grow ` +
      `with the reach: ${grown.join('; ')}`).toEqual([]);
  }, 240_000,
);
