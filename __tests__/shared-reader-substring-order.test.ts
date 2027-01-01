/**
 * Tester concern 1 on part a (INFRA-6812, R9 repair plan 1.2, D7): after edits
 * A and B, `explore "dependency receipt coverage of the predecessor proof"` on
 * codegraph's own tree printed a "Not shown above" pointer line of an unchanged
 * file with the same names as a fresh index, in another order.
 *
 * The first reader whose rows differ in order (same set) is the name-substring
 * lookup explore runs for each word of a plain-word query
 * (`findNodesByNameSubstring`, the camel-case step of `ContextBuilder`). It
 * orders by name length only. A fresh index leaves rows of equal length in its
 * plan's order; the shared view lists overlay rows before base rows, so a name
 * in the edited file comes first. The order of explore's entry points follows,
 * then the order of the walk from them, then the order of the names on a
 * pointer line.
 *
 * The fixture: `planGearFeed` (unchanged `src/alpha/feed.ts`) and
 * `tryGearPatch` (edited `src/zeta/patch.ts`) have names of equal length that
 * hold the word `gear` after their first hump. Each reaches one helper of the
 * unchanged `src/gamma/helpers.ts` in two hops. Five `gear…` functions in other
 * files give the text search hits (so it does not fall back to a LIKE scan) and
 * fill the files explore shows, so the helpers' file goes to the pointer list.
 * 520 one-line files make the index large enough for that list. One module
 * changes; a sync publishes an overlay; the overlay's replay-input receipt is
 * then removed (a damaged receipt), so the next sync drops the prior overlay
 * and rebuilds it from the base on the keyed route (ruling 136 section 5,
 * repair plan D2, as in `shared-reader-edge-order.test.ts`). That rebuild
 * wrote the rows the reads below see. The oracle is a fresh standalone index
 * of the same tree.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as cliCompare from '../scripts/shared-graph/cli-compare.mjs';
import CodeGraph, { DatabaseConnection, getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex, overlayPath } from '../src/shared/store';
import type { NodeKind } from '../src/types';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const FILLER = 520;
/** The replay-input receipt `publishOverlay` reads from a prior overlay (src/shared/init.ts). */
const WITNESS_RECEIPT = 'shared_replay_input_witnesses';
const EDITED = 'src/zeta/patch.ts';
const UNCHANGED_HELPERS = 'src/gamma/helpers.ts';
/** The kinds and options of explore's camel-case lookups (src/context/index.ts). */
const CALLABLE_KINDS: NodeKind[] = ['function', 'method', 'component'];
const READS = [['explore', 'gear']].map(args => cliCompare.readSpec(args));

type Environment = Record<string, string | undefined>;

interface ReplayRun { forced: boolean; previousOverlay: boolean; fallback?: string; rebuildReason?: string; error?: string }

function patchSource(edited: boolean): string {
  return [
    "import { stepOne } from '../mid/one';",
    `export function tryGearPatch(): number { return stepOne() + ${edited ? 2 : 1}; }`,
    '',
  ].join('\n');
}

function fixtureFiles(): Record<string, string> {
  const files: Record<string, string> = {
    '.gitignore': '.codegraph*/\n',
    'src/alpha/feed.ts': "import { stepTwo } from '../mid/two';\nexport function planGearFeed(): number { return stepTwo() + 1; }\n",
    [EDITED]: patchSource(false),
    'src/mid/one.ts': "import { helperOne } from '../gamma/helpers';\nexport function stepOne(): number { return helperOne() * 3; }\n",
    'src/mid/two.ts': "import { helperTwo } from '../gamma/helpers';\nexport function stepTwo(): number { return helperTwo() * 5; }\n",
    [UNCHANGED_HELPERS]: 'export function helperOne(): number { return 1; }\nexport function helperTwo(): number { return 2; }\n',
  };
  ['Registry', 'Catalog', 'Ledger', 'Roster', 'Index'].forEach((name, k) => {
    files[`src/beta/decoy${k}.ts`] = `export function gear${name}(): number { return ${k}; }\n`;
  });
  for (let k = 0; k < FILLER; k++) files[`filler/f${String(k).padStart(4, '0')}.ts`] = `export const filler${k} = ${k};\n`;
  return files;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

function withEnvSync<T>(mapping: Environment, run: () => T): T {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(mapping)) {
    prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return run(); } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withEnv<T>(mapping: Environment, run: () => Promise<T>): Promise<T> {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(mapping)) {
    prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await run(); } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

let directory: string;
let root: string;
let checkout: SharedCheckout;
let environment: Environment;
let freshEnvironment: Environment;
let generation: string;
let freshDb: string;
const problems: string[] = [];
let runs: ReplayRun[] | undefined;

beforeAll(async () => {
  // In-process opens use SQLite without the native scorer; the CLI loads its own.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const originalReplay = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const run: ReplayRun = { forced: Boolean(options.forceExactReplay), previousOverlay: Boolean(options.previousOverlayPath),
      fallback: options.sparsePublicationFallback, rebuildReason: options.rebuildReason };
    runs?.push(run);
    try { return await originalReplay(options); } catch (error) { run.error = String(error); throw error; }
  });

  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reader-substring-order-'));
  root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = 'example.invalid/codegraph/reader-substring-order';
  environment = { XDG_CONFIG_HOME: config, CODEGRAPH_SHARED_DIR: store, CODEGRAPH_DIR: '.codegraph' };
  freshEnvironment = { XDG_CONFIG_HOME: path.join(directory, 'empty-config'), CODEGRAPH_SHARED_DIR: path.join(directory, 'empty-store'),
    CODEGRAPH_DIR: '.codegraph-fresh' };
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  fs.mkdirSync(store);
  writeFiles(root, fixtureFiles());
  const runGit = (...args: string[]) => git(root, ['-c', 'core.hooksPath=/dev/null', ...args]).trim();
  runGit('init', '-q', '--initial-branch=main');
  runGit('remote', 'add', 'origin', `https://${repo}.git`);
  runGit('add', '--all');
  runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Public synthetic fixture');
  runGit('update-ref', 'refs/remotes/origin/main', runGit('rev-parse', 'HEAD'));
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'),
    JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));

  await withEnv(environment, async () => {
    const bound = sharedCheckout(root);
    if (!bound) throw new Error('UNKNOWN: the fixture did not bind to the shared store');
    checkout = bound;
    generation = (await buildBase(repo)).generation;
    expect(await initShared(checkout)).toBe(generation);
    writeFiles(root, { [EDITED]: patchSource(true) });
    expect(await syncShared(checkout)).toBe(generation);

    // A damaged receipt: the prior overlay no longer holds its replay-input witnesses.
    const overlay = new DatabaseSync(overlayPath(checkout));
    try {
      const removed = overlay.prepare('DELETE FROM project_metadata WHERE key = ?').run(WITNESS_RECEIPT).changes;
      if (removed !== 1) problems.push(`fixture: removed ${removed} replay-input receipt rows, expected 1`);
    } finally { overlay.close(); }
    runs = [];
    try { expect(await syncShared(checkout)).toBe(generation); } finally {
      const rebuilt = runs;
      runs = undefined;
      // Repair plan D2: the damaged predecessor is rebuilt from the base on the keyed route, which reports the refusal.
      const expected = [{ forced: false, previousOverlay: false, rebuildReason: 'missing-replay-input-witnesses' }];
      if (JSON.stringify(rebuilt) !== JSON.stringify(expected)) {
        problems.push(`fixture: the sync after the damaged receipt ran ${JSON.stringify(rebuilt)}, expected ${JSON.stringify(expected)}`);
      }
    }
  });

  await withEnv(freshEnvironment, async () => {
    const graph = await CodeGraph.init(root);
    try {
      const index = await graph.indexAll();
      if (!(index.success && index.filesIndexed >= FILLER + 10 && index.filesErrored === 0)) {
        problems.push(`fixture: fresh index ${index.filesIndexed} indexed, ${index.filesErrored} errored`);
      }
      freshDb = getDatabasePath(root);
    } finally { graph.close(); }
  });
}, 600_000);

afterAll(() => {
  vi.restoreAllMocks();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

function readers<T>(read: (queries: QueryBuilder, db: SqliteDatabase) => T): { shared: T; fresh: T } {
  return withEnvSync(environment, () => {
    const opened = openSharedIndex(checkout);
    if (!opened.connection) throw new Error(`UNKNOWN: the shared index did not open: ${JSON.stringify(opened.status)}`);
    const fresh = DatabaseConnection.open(freshDb, { readOnly: true });
    try {
      return { shared: read(new QueryBuilder(opened.connection.getDb(), true), opened.connection.getDb()),
        fresh: read(new QueryBuilder(fresh.getDb()), fresh.getDb()) };
    } finally { opened.connection.close(); fresh.close(); }
  });
}

describe('shared name-substring order after the rebuild of a damaged prior overlay (tester concern 1)', () => {
  test('the rebuild route wrote the overlay, with the edited name in it', () => {
    expect(problems, problems.join(' | ')).toEqual([]);
    const overlayNames = readers((_queries, db) =>
      (db.prepare('SELECT name FROM main.nodes WHERE name IN (?, ?) ORDER BY name').all('planGearFeed', 'tryGearPatch') as Array<{ name: string }>)
        .map(row => row.name)).shared;
    expect(overlayNames, 'fixture: the overlay holds the edited file\'s name and not the unchanged one').toEqual(['tryGearPatch']);
  });

  test('the substring lookup lists names of equal length as a fresh index', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    for (const excludePrefix of [true, false]) {
      const { shared, fresh } = readers(queries => queries.findNodesByNameSubstring('Gear', { kinds: CALLABLE_KINDS, excludePrefix, limit: 200 })
        .map(result => `${result.node.name}@${result.node.filePath}:${result.node.startLine}`));
      // Ties decide the order only when two names of one length are in the answer, one from each side of the shared view.
      expect(fresh, 'fixture: both names of equal length are found').toEqual(expect.arrayContaining([
        'planGearFeed@src/alpha/feed.ts:2', 'tryGearPatch@src/zeta/patch.ts:2']));
      expect(shared, `findNodesByNameSubstring('Gear', excludePrefix ${excludePrefix}) differs from a fresh index`).toEqual(fresh);
    }
  });

  test('CLI explore in plain words equals a fresh index, pointer lines included', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    const command = [process.execPath, BIN];
    const cliEnv = (overrides: Environment) => ({ ...process.env, ...overrides, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' });
    const shared = cliCompare.runReads({ command, cwd: root, env: cliEnv(environment), reads: READS });
    const fresh = cliCompare.runReads({ command, cwd: root, env: cliEnv(freshEnvironment), reads: READS });
    const freshText: string = fresh.rows[0].stdout.toString();
    expect(fresh.rows[0].status, `fixture: fresh explore failed: ${fresh.rows[0].stderr.toString().slice(0, 300)}`).toBe(0);
    // The read must reach the pointer list with two or more names of the unchanged helpers file.
    const pointers = freshText.slice(freshText.indexOf('**Not shown above'));
    const helpersLine = pointers.split('\n').find(line => line.startsWith(`- ${UNCHANGED_HELPERS}: `));
    expect(freshText.includes('**Not shown above') && helpersLine?.split(', ').length,
      `fixture: no pointer line with two names of ${UNCHANGED_HELPERS} in the fresh explore:\n${freshText}`).toBeGreaterThanOrEqual(2);
    // The tester's symptom first, so a failure names it: the unchanged file's pointer line, compared whole.
    const sharedText: string = shared.rows[0].stdout.toString();
    const sharedLine = sharedText.slice(sharedText.indexOf('**Not shown above')).split('\n')
      .find(line => line.startsWith(`- ${UNCHANGED_HELPERS}: `));
    expect.soft(sharedLine, `the pointer line of the unchanged ${UNCHANGED_HELPERS} differs from a fresh index`).toBe(helpersLine);
    const comparison = cliCompare.compareReads(shared, fresh, READS);
    expect(comparison.state, `CLI explore differs from a fresh index: ${cliCompare.describeDifferences(comparison)}`).toBe('equal');
  }, 300_000);
});
