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
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

type SqliteStatement = { all(...params: unknown[]): unknown[]; readonly sourceSQL: string };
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
  const all = StatementSync.prototype.all;
  StatementSync.prototype.all = function materialized(this: SqliteStatement, ...params: unknown[]) {
    const rows = all.apply(this, params);
    const sql = this.sourceSQL.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (rows.length > (largest.get(sql) ?? 0)) largest.set(sql, rows.length);
    return rows;
  };
  try { expect(await syncShared(checkout)).toBe(generation); } finally {
    StatementSync.prototype.all = all;
    observer.mockRestore();
  }
  expect(replays, 'one overlay replay').toHaveLength(1);
  const [result] = replays;
  expect(result!.publication?.kind, 'the edit took the keyed dependency patch').toBe('patched');
  expect(largest.size, 'the probe saw the sync read rows with `.all()`').toBeGreaterThan(0);
  await expectFreshParity(checkout, generation);
  return { largest, visited: result!.replayWork.rawReferencesVisited };
}

test.runIf(process.platform === 'linux')(
  'a keyed sync materializes no result set that grows with the producers the edit reaches', async ({ task }) => {
    const narrow = await editSync('narrow');
    const wide = await editSync('wide');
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
