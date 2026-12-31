/**
 * Shared vocabulary readers answer as a fresh index does (INFRA-6812, R9
 * repair plan 1.2 items 1 and 2; reviewer finding B7).
 *
 * After keyed replay renames a base node in a post-extract hook (an Express
 * remount), the overlay hides the base row through OVERLAY_POST_EXTRACT_NODES,
 * not `main.mask_node`. The four vocabulary readers in shared mode must still
 * answer exactly what the same readers answer on a fresh index of the same
 * tree. A fresh index keeps the vocabulary row of a name its extraction wrote
 * before a post-extract rename ("orphans the honesty gate drops",
 * segment-vocab.test.ts): three readers return it, and the explore miss
 * diagnostics drop it because no live node has that name.
 *
 * Each row builds one edit shape (A to D below) and syncs it by one
 * publication route: the keyed route, or the exact replay a section 5 rebuild
 * takes, each with and without a prior overlay. Every row must equal fresh.
 *
 * The second half holds the parity check in scripts/shared-graph/rows.mjs to
 * the same standard: it must compare what the readers answer, so it fails on
 * the overlay above while the readers differ, and it reports one planted
 * vocabulary or project_metadata difference.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase, initializeMasks } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';
import type { Node } from '../src/types';
import { isCheckFailure } from '../scripts/shared-graph/check-failure.mjs';
import { compareRows } from '../scripts/shared-graph/rows.mjs';

const repo = 'github.com/example/shared-vocabulary';
const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests; these readers need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function scratch(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-vocabulary-'));
  directories.push(directory);
  return directory;
}

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

const mount = (prefix: string) => `import express from 'express';
import routes from './routes';
const app = express();
app.use('${prefix}', routes);
`;
const routes = (extra = '') => `import { Router } from 'express';
const routes = Router();
function item(req, res) { res.send('item'); }
routes.get('/item', item);
${extra}export default routes;
`;
const reader = (provider: string) => `import changing_provider\n\ndef read_provider():\n    return changing_provider.${provider}()\n`;

/** The reviewer's review-controls-4 project without its router: a Python call and a React screen. */
const project: Record<string, string> = {
  'changing_provider.py': 'def existing_action():\n    return 1\n\ndef alternate_action():\n    return 2\n',
  'reader.py': reader('existing_action'),
  'package.json': JSON.stringify({ dependencies: { express: '^5.0.0', react: '^19.0.0' } }),
  'Screen.tsx': 'export function Screen() { return <main>Screen</main>; }\n',
};

/**
 * Four edit shapes. Each leaves a name a fresh extraction writes before the
 * Express post-extract rename: A the base route renamed by a remount of `/`;
 * B a base route whose raw name already differed (mounted at `/old`); C a
 * route added to a replayed router, whose raw name only the overlay's
 * extraction holds; D an edit that replays no router file, so the base
 * route's raw name stays an orphan of an unreplayed file.
 */
const shapes = {
  A: { base: { 'app.ts': mount('/'), 'routes.ts': routes() },
    edit: { 'app.ts': mount('/new'), 'reader.py': reader('alternate_action') } },
  B: { base: { 'app.ts': mount('/old'), 'routes.ts': routes() }, edit: { 'app.ts': mount('/new') } },
  C: { base: { 'app.ts': mount('/new'), 'routes.ts': routes() },
    edit: { 'routes.ts': routes("function other(req, res) { res.send('other'); }\nroutes.get('/other', other);\n") } },
  D: { base: { 'app.ts': mount('/new'), 'routes.ts': routes() },
    edit: { 'changing_provider.py': project['changing_provider.py']!.replace('existing_action', 'renamed_action'),
      'reader.py': reader('renamed_action') } },
} as const;
type Shape = keyof typeof shapes;
/** The base route's composed name under each shape's first mount. */
const baseRoutes: Record<Shape, string> = { A: 'GET /item', B: 'GET /old/item', C: 'GET /new/item', D: 'GET /new/item' };
/** `keyed` is the route the sync chooses; `exact` forces the exact replay a section 5 rebuild takes. */
type Route = 'keyed' | 'exact';
interface Row { shape: Shape; route: Route; prior: boolean }

/** An unrelated first edit that leaves an overlay with a delta, so the next sync replays against a prior overlay. */
const priorEdit = { 'extra.py': 'def extra_helper():\n    return 3\n' };

interface DependencyExecution { route: 'keyed' | 'fallback'; reason?: string }

/** Syncs once and returns what the replay reported; `exact` passes the option the rebuild route passes. */
async function sync(checkout: SharedCheckout, generation: string, route: Route) {
  const runs: replay.OverlayReplay[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true, ...(route === 'exact' ? { forceExactReplay: true } : {}) });
    runs.push(result);
    return result;
  });
  try { expect(await syncShared(checkout)).toBe(generation); } finally { observed.mockRestore(); }
  const last = runs.at(-1);
  const work: { dependencyExecution?: DependencyExecution } | undefined = last?.replayWork;
  return { replays: runs.length, route: work?.dependencyExecution?.route ?? null, patched: last?.publication?.kind ?? null };
}

/** Builds the base from `row.shape`'s base files, applies the optional prior edit, then the shape's edit by `row.route`. */
async function synced(row: Row) {
  const directory = scratch();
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
  const { base, edit } = shapes[row.shape];
  for (const [file, source] of Object.entries({ ...project, ...base })) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);

  const held = openPublished(checkout, generation);
  try {
    expect(new QueryBuilder(held.getDb(), true).getNamesForSegment('item', 20), 'the base route at its first mount')
      .toContain(baseRoutes[row.shape]);
  } finally { held.close(); }
  let priorRun: Awaited<ReturnType<typeof sync>> | null = null;
  if (row.prior) {
    for (const [file, source] of Object.entries(priorEdit)) write(root, file, source);
    priorRun = await sync(checkout, generation, 'keyed');
  }
  for (const [file, source] of Object.entries(edit)) write(root, file, source);
  const run = await sync(checkout, generation, row.route);
  console.log(`R9_B7_ROUTE ${JSON.stringify({ row, prior: priorRun, run })}`);
  // The forced exact replay publishes a staged graph, never a patch; the keyed route reports itself.
  if (row.route === 'exact') expect({ replays: run.replays, patched: run.patched }, 'the exact replay').toEqual({ replays: 1, patched: null });
  else expect(run.route, 'the edit sync route').toBe('keyed');
  return { checkout, generation };
}

/** The B7 remount: the base at `/`, remounted at `/new`, keyed. */
const remounted = () => synced({ shape: 'A', route: 'keyed', prior: false });

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

/** A standalone index of the checkout's working tree, built beside the overlay and opened read-only. */
async function freshIndex(root: string): Promise<SqliteDatabase> {
  const fresh = await CodeGraph.init(root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { fresh.close(); }
  return createDatabase(getDatabasePath(root), { readOnly: true }).db;
}

/** Every segment either side's readers can be asked about: the fresh table and the shared reader's view. */
function segments(fresh: SqliteDatabase, published: SqliteDatabase): string[] {
  const read = (db: SqliteDatabase) => db.prepare('SELECT DISTINCT segment FROM name_segment_vocab').all()
    .map(row => row.segment as string);
  return [...new Set([...read(fresh), ...read(published)])].sort();
}

/** What each of the four vocabulary readers answers for every segment, unlimited, as each reader returns it. */
function vocabularyAnswers(db: SqliteDatabase, shared: boolean, words: readonly string[]) {
  const readers = new QueryBuilder(db, shared);
  const miss: unknown[] = [];
  for (let i = 0; i < words.length; i += 16) miss.push(readers.getExploreMissDiagnostics(words.slice(i, i + 16).join(' ')));
  return {
    getNamesForSegment: Object.fromEntries(words.map(word => [word, readers.getNamesForSegment(word, -1)])),
    getSegmentNameCounts: readers.getSegmentNameCounts([...words]),
    getSegmentCoOccurrence: readers.getSegmentCoOccurrence(words.map(word => ({ segment: word, word })), 1, -1),
    getExploreMissDiagnostics: miss,
  };
}

const rows: Row[] = (['keyed', 'exact'] as const).flatMap(route => [false, true].flatMap(prior =>
  (Object.keys(shapes) as Shape[]).map(shape => ({ shape, route, prior }))));

for (const row of rows) {
  const title = `B7: ${row.shape} ${row.route}${row.prior ? ' after a prior edit' : ''}: readers equal fresh`;
  test.runIf(process.platform === 'linux')(title, async () => {
    const { checkout, generation } = await synced(row);
    const latest = openPublished(checkout, generation);
    try {
      const fresh = await freshIndex(checkout.root);
      try {
        const words = segments(fresh, latest.getDb());
        expect(words, 'UNKNOWN: the fixture has no route vocabulary').toEqual(expect.arrayContaining(['get', 'item']));
        const expected = vocabularyAnswers(fresh, false, words);
        const actual = vocabularyAnswers(latest.getDb(), true, words);
        const readers = Object.keys(expected) as (keyof typeof expected)[];
        const differing = Object.fromEntries(readers.filter(reader => !isDeepStrictEqual(actual[reader], expected[reader]))
          .map(reader => [reader, { fresh: expected[reader], shared: actual[reader] }]));
        console.log(`R9_B7_VOCABULARY ${JSON.stringify({ row, item: { fresh: expected.getNamesForSegment.item, shared: actual.getNamesForSegment.item }, differing: Object.keys(differing) })}`);
        expect(differing, 'shared vocabulary readers that differ from a fresh index').toEqual({});
      } finally { fresh.close(); }
    } finally { latest.close(); }
  }, 180_000);
}

test.runIf(process.platform === 'linux')('B7: the rows parity check compares the remount overlay through its readers', async () => {
  const { checkout, generation } = await remounted();
  const latest = openPublished(checkout, generation);
  try {
    const fresh = await freshIndex(checkout.root);
    try {
      const counts = compareRows(fresh, latest.getDb(), 'temp', 'B7 remount', { published: true, readers: QueryBuilder });
      console.log(`R9_B7_ROWS ${JSON.stringify(counts)}`);
    } finally { fresh.close(); }
  } finally { latest.close(); }
}, 180_000);

// A published shared graph and its fresh twin built row by row, so the
// controls below change exactly one thing a reader returns.
describe('rows parity check meta-controls', () => {
  const node = (id: string, name: string, filePath: string): Node => ({
    id, name, qualifiedName: name, filePath, kind: 'function', language: 'python',
    startLine: 1, endLine: 2, startColumn: 0, endColumn: 4, updatedAt: 1,
  });
  const file = (db: SqliteDatabase, filePath: string) => db.prepare(`INSERT INTO files
    (path, content_hash, language, size, modified_at, indexed_at) VALUES (?, ?, 'python', 42, 0, 0)`).run(filePath, `hash-${filePath}`);
  const metadata = (db: SqliteDatabase) => db.prepare(`INSERT INTO project_metadata (key, value, updated_at)
    VALUES ('python_root_fingerprint', 'fixture-roots', 0), ('index_state', 'complete', 0)`).run();

  function sharedPair() {
    const directory = scratch();
    const open = (name: string) => DatabaseConnection.initialize(path.join(directory, `${name}.db`));
    const base = open('base');
    const overlay = open('overlay');
    const fresh = open('fresh');
    // The base holds `held` and `gone`; the overlay adds `added` and deletes gone.py.
    file(base.getDb(), 'held.py');
    file(base.getDb(), 'gone.py');
    new QueryBuilder(base.getDb()).insertNodes([node('held', 'heldAction', 'held.py'), node('gone', 'goneAction', 'gone.py')]);
    file(overlay.getDb(), 'added.py');
    new QueryBuilder(overlay.getDb()).insertNodes([node('added', 'addedAction', 'added.py')]);
    for (const db of [fresh.getDb()]) {
      file(db, 'added.py');
      file(db, 'held.py');
      new QueryBuilder(db).insertNodes([node('added', 'addedAction', 'added.py'), node('held', 'heldAction', 'held.py')]);
    }
    metadata(overlay.getDb());
    metadata(fresh.getDb());
    const db = base.getDb();
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    db.pragma('journal_mode = DELETE');
    base.close();
    const shared = overlay.getDb();
    initializeMasks(shared);
    shared.exec("INSERT INTO main.mask_path VALUES ('gone.py'); INSERT INTO main.mask_node VALUES ('gone');");
    attachBase(shared, path.join(directory, 'base.db'));
    return { fresh: fresh.getDb(), shared, close: () => { overlay.close(); fresh.close(); } };
  }

  const compare = (fresh: SqliteDatabase, shared: SqliteDatabase, label: string) => compareRows(fresh, shared, 'temp', label,
    { published: true, zero: ['edges', 'unresolved_refs'], readers: QueryBuilder });
  /** The comparison's failure, which must be the reader check naming `table`. */
  function expectReported(run: () => unknown, table: string): void {
    let failure: unknown;
    try { run(); } catch (error) { failure = error; }
    expect(failure, 'the parity check passed a planted difference').toBeDefined();
    expect(isCheckFailure(failure, 'ROW_MISMATCH'), String(failure)).toBe(true);
    const { check, detail } = failure as { check: string | null; detail: { table?: string } };
    expect({ check, table: detail.table }, String(failure)).toEqual({ check: 'rows.reader-answers', table });
  }

  test('the unplanted pair compares equal', () => {
    const { fresh, shared, close } = sharedPair();
    try {
      expect(new QueryBuilder(shared, true).getNamesForSegment('action', -1)).toEqual(['heldAction', 'addedAction']);
      compare(fresh, shared, 'unplanted');
    } finally { close(); }
  });

  test('a planted vocabulary row the readers return is reported', () => {
    const { fresh, shared, close } = sharedPair();
    try {
      // The fresh readers read `name_segment_vocab` by its plain name; this
      // temporary view adds one row to what they return and leaves the table.
      fresh.exec(`CREATE TEMP VIEW name_segment_vocab AS
        SELECT segment, name FROM main.name_segment_vocab UNION ALL SELECT 'held', 'addedAction'`);
      expect(new QueryBuilder(fresh).getNamesForSegment('held', -1)).toEqual(['heldAction', 'addedAction']);
      expectReported(() => compare(fresh, shared, 'planted vocabulary row'), 'name_segment_vocab');
    } finally { close(); }
  });

  test.each([
    ['a changed value', "UPDATE main.project_metadata SET value = 'planted-roots' WHERE key = 'python_root_fingerprint'"],
    ['a missing key', "DELETE FROM main.project_metadata WHERE key = 'python_root_fingerprint'"],
  ])('a planted project_metadata row (%s) is reported', (_shape, plant) => {
    const { fresh, shared, close } = sharedPair();
    try {
      expect(shared.prepare(plant).run().changes).toBe(1);
      expectReported(() => compare(fresh, shared, 'planted project_metadata row'), 'project_metadata');
    } finally { close(); }
  });
});
