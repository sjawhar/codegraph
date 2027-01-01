/**
 * The proof behind rows.mjs's list of project_metadata keys that no
 * shared-mode read reads (`UNREAD_SHARED_METADATA`; INFRA-6812, R9 repair
 * plan 1.2, part a, D7: parity is judged through the readers' own answers).
 *
 * The rows check does not compare a listed key, on either side. That is right
 * only while no read a user makes of a shared checkout reads the key. So, on a
 * real shared checkout of a tree that gives each listed key a value, this test
 * removes each listed key from the published overlay, gives it the value a
 * fresh index writes, the value the base writes and a value no writer writes,
 * and requires every read to answer byte for byte as before: the CLI reads of
 * each command the CLI comparator runs (`CODEGRAPH_TREE_READS`), named for
 * this tree, `status` in both formats, and the rows check itself (its
 * vocabulary readers and every key it compares). If one of these reads starts
 * to read a listed key, a plant changes an answer and this test fails. The
 * test runs no shared `sync` after a plant, so it cannot see a key that only a
 * shared sync reads from the overlay: that no shared sync reads a listed key
 * rests on the reasons rows.mjs gives for each entry of the list.
 *
 * The same plant on `index_state`, which `status` reads, must change a read:
 * without that the reads could be blind to every metadata key.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { CODEGRAPH_TREE_READS, compareReads, describeDifferences, readSpec, runReads } from '../scripts/shared-graph/cli-compare.mjs';
import { compareRows, SHARED_LAYER_METADATA, UNREAD_SHARED_METADATA } from '../scripts/shared-graph/rows.mjs';
import {
  GO_TREE, openPublished, openReadOnly, publishedSearchOptions, scratch, sharedFixture, stockIndex, syncOnce, writeFiles,
  type SharedFixture,
} from './shared-metadata-fixture';

const log = (step: string, data: Record<string, unknown>) => console.log(`R9_UNREAD_METADATA ${JSON.stringify({ step, ...data })}`);

/** A Ruby parameter flow (`add_to(table)` reaches TableDefinition), so a fresh index writes a flow record, and a test file for `affected`. */
const TREE: Record<string, string> = {
  ...GO_TREE,
  'lib/reference.rb': 'class Reference\n  def add_to(table)\n    table.column(:a)\n    table.index(:a)\n  end\nend\n',
  'lib/tables.rb': 'class TableDefinition\n  def references(name)\n    Reference.new.add_to(self)\n  end\nend\n',
  'lib/columns.rb': 'class TableDefinition\n  def column(name)\n    name\n  end\n\n  def index(name)\n    name\n  end\nend\n',
  'fixture_object.test.ts': "import { fixtureObject } from './fixture_object';\n\nexport const seen = fixtureObject.fixtureMember0;\n",
};

/** The comparator's read commands, each named for this tree, and `status`. */
const READS = [
  ['query', 'add_to', '--json', '--limit', '50'],
  ['callers', 'add_to', '--json', '--limit', '200'],
  ['callees', 'references', '--json', '--limit', '200'],
  ['impact', 'add_to', '--json'],
  ['node', '--file', 'lib/reference.rb', '--symbols-only'],
  ['node', 'add_to'],
  ['files', '--json', '--filter', 'lib'],
  ['affected', 'fixture_object.ts', '--json'],
  ['explore', 'Reference', 'TableDefinition', 'add_to'],
  ['explore', 'how a table definition adds a reference'],
  ['context', 'how a table definition adds a reference', '--format', 'json', '--no-code'],
  ['cycles', '--json'],
  ['status', '--json'],
  ['status'],
].map(args => readSpec(args));

/** A value no writer writes: not JSON, so a reader that parses it cannot answer as before. */
const FOREIGN = '{not a value any writer writes';
/** A key `status` reads (`getIndexState`), for the control. */
const READ_KEY = 'index_state';

type Row = { key: string; value: string; updated_at: number };
type State = { name: string; fixture: SharedFixture; fresh: SqliteDatabase; overlay: string; base: Record<string, string> };

let directory = '';
const states: State[] = [];

function env(fixture: SharedFixture): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...fixture.environment, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' })) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

const cli = [process.execPath, path.resolve(__dirname, '../dist/bin/codegraph.js')];
const reads = (state: State) => runReads({ command: cli, cwd: state.fixture.root, env: env(state.fixture), reads: READS, timeout: 120_000 });

/** The published overlay's database file, and the base's metadata, read from the reader's own connection. */
async function published(fixture: SharedFixture): Promise<{ overlay: string; base: Record<string, string> }> {
  const connection = await openPublished(fixture);
  try {
    const db = connection.getDb();
    const main = (db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]).find(row => row.name === 'main');
    expect(main?.file, 'UNKNOWN: the published reader has no main database file').toBeTruthy();
    const base = Object.fromEntries((db.prepare('SELECT key, value FROM base.project_metadata').all() as Row[]).map(row => [row.key, row.value]));
    return { overlay: main!.file, base };
  } finally { connection.close(); }
}

/** Runs `run` on a writable connection to the overlay, then folds the WAL back so the file sizes `status` prints do not move. */
function onOverlay<T>(file: string, run: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(file);
  try {
    const result = run(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return result;
  } finally { db.close(); }
}

const metadataRows = (db: SqliteDatabase) => db.prepare('SELECT key, value, updated_at FROM main.project_metadata ORDER BY key').all() as Row[];
const sizes = (file: string) => [file, `${file}-wal`].map(name => (fs.existsSync(name) ? fs.statSync(name).size : null));

/** The overlay with `key` removed (`value` undefined) or set to `value`; everything else as it was, checked. */
async function planted<T>(state: State, key: string, value: string | undefined, run: () => T | Promise<T>): Promise<T> {
  const before = onOverlay(state.overlay, metadataRows);
  const beforeSizes = sizes(state.overlay);
  onOverlay(state.overlay, db => {
    db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(key);
    if (value !== undefined) db.prepare('INSERT INTO main.project_metadata VALUES (?, ?, ?)').run(key, value, Date.now());
  });
  try {
    const during = onOverlay(state.overlay, metadataRows);
    expect(during.filter(row => row.key !== key), 'UNKNOWN: the plant changed another key').toEqual(before.filter(row => row.key !== key));
    expect(during.find(row => row.key === key)?.value, 'UNKNOWN: the plant did not reach the overlay').toBe(value);
    expect(sizes(state.overlay), 'UNKNOWN: the plant changed a file size that status prints').toEqual(beforeSizes);
    return await run();
  } finally {
    onOverlay(state.overlay, db => {
      db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(key);
      const row = before.find(row => row.key === key);
      if (row) db.prepare('INSERT INTO main.project_metadata VALUES (?, ?, ?)').run(row.key, row.value, row.updated_at);
    });
    expect(onOverlay(state.overlay, metadataRows), 'the overlay metadata was not restored').toEqual(before);
  }
}

/** The rows check of the published reader against the fresh index: undefined when it passes, else its failure. */
async function rowsCheck(state: State, label: string): Promise<unknown> {
  const published = await openPublished(state.fixture);
  try {
    compareRows(state.fresh, published.getDb(), 'temp', label,
      { published: true, zero: ['unresolved_refs'], readers: QueryBuilder, ...publishedSearchOptions(published.getDb()) });
    return undefined;
  } catch (error) {
    return error;
  } finally { published.close(); }
}

beforeAll(async () => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  directory = scratch('codegraph-rows-unread-metadata-');
  const clean = await sharedFixture(path.join(directory, 'clean'), 'rows-unread-clean', TREE);
  states.push({ name: 'clean overlay', fixture: clean,
    fresh: openReadOnly(await stockIndex(clean.root, clean.stock('.codegraph-fresh'))), ...await published(clean) });
  // A Python edit beside the Ruby files, synced: a delta publication takes metadata from its stage.
  const edited = await sharedFixture(path.join(directory, 'edited'), 'rows-unread-edited', TREE);
  writeFiles(edited.root, { 'fixture_anchor.py': 'def fixtureAnchor():\n    return 10\n' });
  const sync = await syncOnce(edited, 'keyed');
  log('edited-sync', sync);
  states.push({ name: 'synced Python edit', fixture: edited,
    fresh: openReadOnly(await stockIndex(edited.root, edited.stock('.codegraph-fresh'))), ...await published(edited) });
  // Fold any WAL the publication left, so every read below sees the same file sizes.
  for (const state of states) onOverlay(state.overlay, () => undefined);
}, 900_000);

afterAll(() => {
  for (const state of states) state.fresh.close();
  vi.restoreAllMocks();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

describe.runIf(process.platform === 'linux')('rows check: project_metadata keys no shared-mode read reads', () => {
  test('the reads cover every command the CLI comparator runs, and answer on this tree', () => {
    const commands = (list: { args: string[] }[]) => [...new Set(list.map(read => read.args[0]))].sort();
    const missing = commands(CODEGRAPH_TREE_READS).filter(command => !commands(READS).includes(command));
    expect(missing, 'a command the CLI comparator runs has no read here').toEqual([]);
    expect(commands(READS)).toContain('status');
    for (const state of states) {
      const first = reads(state);
      const again = compareReads(reads(state), first, READS);
      log('baseline', { state: state.name, state_: again.state, failingFresh: again.failingFresh });
      // Every read answers (UNKNOWN otherwise), and two runs on one overlay answer alike.
      expect(again.state, `${state.name}: ${describeDifferences(again)}`).toBe('equal');
    }
  }, 600_000);

  test("a stock index writes no key in the shared layer's own namespace, and each overlay carries some", () => {
    for (const state of states) {
      const fresh = Object.keys(new QueryBuilder(state.fresh, false).getAllMetadata());
      const overlay = onOverlay(state.overlay, metadataRows).map(row => row.key);
      log('namespace', { state: state.name, fresh, overlay });
      expect(fresh.filter(key => SHARED_LAYER_METADATA.test(key)), `${state.name}: a stock index wrote a key in the namespace`).toEqual([]);
      expect(overlay.filter(key => SHARED_LAYER_METADATA.test(key)).length, `UNKNOWN: ${state.name}: no overlay key in the namespace`).toBeGreaterThan(0);
    }
  });

  test('the reads see a key status reads: planting index_state changes a read, and the rows check reports it', async () => {
    for (const state of states) {
      const baseline = reads(state);
      const value = onOverlay(state.overlay, metadataRows).find(row => row.key === READ_KEY)?.value;
      expect(value, `UNKNOWN: ${state.name} has no ${READ_KEY}`).toBe('complete');
      const [comparison, failure] = await planted(state, READ_KEY, 'partial', async () =>
        [compareReads(reads(state), baseline, READS), await rowsCheck(state, `${state.name}: ${READ_KEY} planted`)] as const);
      log('control', { state: state.name, differences: comparison.differences.map(d => d.args), failure: String(failure) });
      expect(comparison.state, `${state.name}: ${describeDifferences(comparison)}`).toBe('differ');
      expect((failure as { detail?: unknown })?.detail, String(failure)).toEqual({ table: 'project_metadata', subject: READ_KEY });
    }
  }, 600_000);

  test('no listed key changes a read: removed, or given the fresh, the base or a foreign value', async () => {
    for (const state of states) {
      // The rows check passes on the overlay as published, where a listed key differs from the fresh index.
      const rows = await rowsCheck(state, `${state.name}: as published`);
      log('as-published', { state: state.name, failure: rows === undefined ? null : String(rows) });
      expect(rows, String(rows)).toBeUndefined();
    }
    expect(UNREAD_SHARED_METADATA.length, 'UNKNOWN: rows.mjs lists no key').toBeGreaterThan(0);
    for (const state of states) {
      const baseline = reads(state);
      const freshValues = new QueryBuilder(state.fresh, false).getAllMetadata();
      for (const key of UNREAD_SHARED_METADATA) {
        const current = onOverlay(state.overlay, metadataRows).find(row => row.key === key)?.value;
        const fresh = freshValues[key];
        // Whatever the overlay holds, a plant is one a reader of the key would answer differently: the
        // fresh index's value where the overlay holds none or the base's, no value where it holds the fresh one,
        // and a value no writer writes. So the fresh value must be a real one.
        expect(fresh, `UNKNOWN: a fresh index of this tree writes no ${key}, or an empty one`).toMatch(/./);
        const values = [...new Set([undefined, state.base[key], fresh, FOREIGN])].filter(value => value !== current);
        log('plants', { state: state.name, key, current: current ?? null, base: state.base[key] ?? null, fresh, values: values.map(value => value ?? null) });
        for (const value of values) {
          const [comparison, failure] = await planted(state, key, value, async () =>
            [compareReads(reads(state), baseline, READS), await rowsCheck(state, `${state.name}: ${key} = ${value ?? 'absent'}`)] as const);
          expect(comparison.state, `${state.name}, ${key} = ${value ?? 'absent'}: ${describeDifferences(comparison)}`).toBe('equal');
          expect(failure, `${state.name}, ${key} = ${value ?? 'absent'}: ${String(failure)}`).toBeUndefined();
        }
      }
    }
  }, 900_000);
});
