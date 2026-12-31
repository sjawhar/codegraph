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
 * The second half holds the parity check in scripts/shared-graph/rows.mjs to
 * the same standard: it must compare what the readers answer, so it fails on
 * the overlay above while the readers differ, and it reports one planted
 * vocabulary or project_metadata difference.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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

/** The reviewer's review-controls-4 project: an Express router mounted at `/`, a Python call and a React screen. */
const sources: Record<string, string> = {
  'changing_provider.py': 'def existing_action():\n    return 1\n\ndef alternate_action():\n    return 2\n',
  'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.existing_action()\n',
  'package.json': JSON.stringify({ dependencies: { express: '^5.0.0', react: '^19.0.0' } }),
  'app.ts': mount('/'),
  'routes.ts': `import { Router } from 'express';
const routes = Router();
function item(req, res) { res.send('item'); }
routes.get('/item', item);
export default routes;
`,
  'Screen.tsx': 'export function Screen() { return <main>Screen</main>; }\n',
};

interface DependencyExecution { route: 'keyed' | 'fallback'; reason?: string }

/**
 * Builds the base at `/`, then remounts the router at `/new` and syncs. Keyed
 * replay renames the base route `GET /item` to `GET /new/item` by the Express
 * post-extract hook.
 */
async function remounted() {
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
  for (const [file, source] of Object.entries(sources)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);

  const held = openPublished(checkout, generation);
  try {
    expect(new QueryBuilder(held.getDb(), true).getNamesForSegment('item', 20), 'the base route at its first mount')
      .toContain('GET /item');
  } finally { held.close(); }
  write(root, 'reader.py', sources['reader.py']!.replace('existing_action', 'alternate_action'));
  write(root, 'app.ts', mount('/new'));

  const runs: replay.OverlayReplay[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  try { expect(await syncShared(checkout)).toBe(generation); } finally { observed.mockRestore(); }
  const work: { dependencyExecution?: DependencyExecution } | undefined = runs.at(-1)?.replayWork;
  expect(work?.dependencyExecution ?? null, 'the remount sync route').toMatchObject({ route: 'keyed' });
  return { checkout, generation };
}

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

/** What each of the four vocabulary readers answers for every segment, unlimited. */
function vocabularyAnswers(db: SqliteDatabase, shared: boolean, words: readonly string[]) {
  const readers = new QueryBuilder(db, shared);
  const miss: unknown[] = [];
  for (let i = 0; i < words.length; i += 16) miss.push(readers.getExploreMissDiagnostics(words.slice(i, i + 16).join(' ')));
  return {
    getNamesForSegment: Object.fromEntries(words.map(word => [word, readers.getNamesForSegment(word, -1)])),
    getSegmentNameCounts: [...readers.getSegmentNameCounts([...words])],
    getSegmentCoOccurrence: readers.getSegmentCoOccurrence(words.map(word => ({ segment: word, word })), 1, -1),
    getExploreMissDiagnostics: miss,
  };
}

test.runIf(process.platform === 'linux')('B7: each shared vocabulary reader answers as a fresh index after a keyed remount', async () => {
  const { checkout, generation } = await remounted();
  const latest = openPublished(checkout, generation);
  try {
    const fresh = await freshIndex(checkout.root);
    try {
      const words = segments(fresh, latest.getDb());
      expect(words, 'UNKNOWN: the remount fixture has no route vocabulary').toEqual(expect.arrayContaining(['get', 'item', 'new']));
      const expected = vocabularyAnswers(fresh, false, words);
      const actual = vocabularyAnswers(latest.getDb(), true, words);
      const miss = new QueryBuilder(latest.getDb(), true).getExploreMissDiagnostics('GET item');
      console.log(`R9_B7_VOCABULARY ${JSON.stringify({ item: { fresh: expected.getNamesForSegment.item, shared: actual.getNamesForSegment.item }, miss })}`);
      expect(miss.candidates, 'shared explore miss candidates').not.toContain('GET /item');
      for (const reader of Object.keys(expected) as (keyof typeof expected)[]) {
        expect(actual[reader], `shared ${reader} differs from a fresh index`).toEqual(expected[reader]);
      }
    } finally { fresh.close(); }
  } finally { latest.close(); }
}, 180_000);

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
