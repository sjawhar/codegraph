/**
 * The rows parity check reads a module-config snapshot as a fact of the tree
 * (INFRA-6812, R9 repair plan 1.2, part a; PA3ModuleConfig findings R1-R6).
 *
 * `module_config_snapshot` records, for each module-config file resolution
 * read, what it read and the stat the checkout that wrote the index gave the
 * file. A clean shared overlay holds the base's value, written in the base's
 * own source checkout; a fresh index of the user's checkout writes that
 * checkout's file times. Both are indexes of one tree, so the rows check
 * (`scripts/shared-graph/rows.mjs`) must pass on them, and must still fail
 * when what resolution read, a file's size or mode, or a file differs.
 *
 * Every value planted below is one a real stock index wrote: a second
 * checkout of the same tree, and checkouts that differ from it in one way.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import type { DatabaseConnection } from '../src/db';
import { isCheckFailure } from '../scripts/shared-graph/check-failure.mjs';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import {
  cloneCheckout, CSHARP_PROJECT, GO_MODULE, GO_TREE, goMod, openPublished, openReadOnly, publishedSearchOptions, scratch,
  sharedFixture, stockIndex, writeFiles, type SharedFixture,
} from './shared-metadata-fixture';

/** The key under test: the module-config files the index was resolved by. */
const KEY = 'module_config_snapshot';
const log = (step: string, data: Record<string, unknown>) => console.log(`R9_MODULE_CONFIG_ROWS ${JSON.stringify({ step, ...data })}`);
const sql = (text: string) => `'${text.replaceAll("'", "''")}'`;

let directory = '';
let fixture: SharedFixture;
let published: DatabaseConnection;
let fresh: SqliteDatabase;
/** Each other checkout's module-config snapshot, read through a stock reader: `same` is the same tree. */
const checkouts: Record<string, Record<string, string>> = {};
/** What each other checkout changed, read from the files themselves. */
const changed: Record<string, unknown> = {};

function snapshotOf(value: string | undefined, label: string): Record<string, string> {
  expect(value, `UNKNOWN: ${label} has no ${KEY}`).toBeTypeOf('string');
  const parsed: unknown = JSON.parse(value!);
  expect(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), `UNKNOWN: ${label} ${KEY} is not an object`).toBe(true);
  return parsed as Record<string, string>;
}

/** A stock index of a clone of the fixture with `change` applied to it; returns its snapshot through the reader. */
async function otherCheckout(name: string, change: (root: string) => void): Promise<Record<string, string>> {
  const root = cloneCheckout(fixture, name);
  change(root);
  const db = openReadOnly(await stockIndex(root, fixture.stock('.codegraph')));
  try { return snapshotOf(new QueryBuilder(db, false).getAllMetadata()[KEY], name); } finally { db.close(); }
}

beforeAll(async () => {
  // The native scorer is built by the bundle tests; these readers need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  directory = scratch('codegraph-rows-module-config-');
  fixture = await sharedFixture(directory, 'rows-module-config', { ...GO_TREE, ...CSHARP_PROJECT });
  fresh = openReadOnly(await stockIndex(fixture.root, fixture.stock('.codegraph-fresh')));
  published = await openPublished(fixture);
  checkouts.same = await otherCheckout('same', () => {});
  // Resolution reads the module path from go.mod: one of the same length, then the same path with one more line.
  const renamed = GO_MODULE.slice(0, -1) + (GO_MODULE.endsWith('x') ? 'y' : 'x');
  checkouts.digest = await otherCheckout('digest', root => writeFiles(root, { 'go.mod': goMod(renamed) }));
  checkouts.size = await otherCheckout('size', root => writeFiles(root, { 'go.mod': goMod(GO_MODULE, '// one more line\n') }));
  // The owner's execute bit, which git also records.
  checkouts.mode = await otherCheckout('mode', root => {
    const file = path.join(root, 'app.csproj');
    fs.chmodSync(file, (fs.statSync(file).mode & 0o777) ^ 0o100);
  });
  const stat = (name: string, file: string) => fs.statSync(path.join(directory, name, file));
  changed.digest = { module: renamed, size: [stat('same', 'go.mod').size, stat('digest', 'go.mod').size] };
  changed.size = { size: [stat('same', 'go.mod').size, stat('size', 'go.mod').size] };
  changed.mode = { mode: [stat('same', 'app.csproj').mode, stat('mode', 'app.csproj').mode] };
  expect(stat('mode', 'app.csproj').mode, 'UNKNOWN: the mode checkout did not change the mode').not.toBe(stat('same', 'app.csproj').mode);
  expect(stat('size', 'go.mod').size, 'UNKNOWN: the size checkout did not change the size').not.toBe(stat('same', 'go.mod').size);
}, 600_000);

afterAll(() => {
  published?.close();
  fresh?.close();
  vi.restoreAllMocks();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

const compare = (label: string) => compareRows(fresh, published.getDb(), 'temp', label,
  { published: true, zero: ['unresolved_refs'], readers: QueryBuilder, ...publishedSearchOptions(published.getDb()) });

/** Runs `run` while the published reader answers `value` for the snapshot, and nothing else changed. */
function planted(value: string, run: () => void): void {
  const db = published.getDb();
  db.exec(`CREATE TEMP VIEW project_metadata AS SELECT key, CASE key WHEN ${sql(KEY)} THEN ${sql(value)} ELSE value END AS value,
    updated_at FROM main.project_metadata`);
  try {
    expect(new QueryBuilder(db, true).getAllMetadata()[KEY], 'UNKNOWN: the plant did not reach the reader').toBe(value);
    run();
  } finally { db.exec('DROP VIEW temp.project_metadata'); }
}

/** The published snapshot with `file`'s entry replaced by `entry`, or removed when `entry` is undefined. */
function withEntry(file: string, entry: string | undefined): string {
  const snapshot = snapshotOf(new QueryBuilder(published.getDb(), true).getAllMetadata()[KEY], 'the published reader');
  expect(Object.hasOwn(snapshot, file), `UNKNOWN: the published snapshot has no ${file}`).toBe(true);
  if (entry === undefined) delete snapshot[file];
  else snapshot[file] = entry;
  return JSON.stringify(snapshot);
}

function failureOf(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  return undefined;
}

/** The comparison must fail in the reader check, on this key alone. */
function expectReported(failure: unknown): void {
  expect(failure, 'the rows check passed a planted difference').toBeDefined();
  expect(isCheckFailure(failure, 'ROW_MISMATCH'), String(failure)).toBe(true);
  const { check, detail } = failure as { check: string | null; detail: { table?: string; subject?: string } };
  expect({ check, table: detail.table, subject: detail.subject }, String(failure))
    .toEqual({ check: 'rows.reader-answers', table: 'project_metadata', subject: KEY });
}

describe.runIf(process.platform === 'linux')('rows check: module-config snapshots of one tree', () => {
  test('a clean overlay and a fresh index of the same tree pass the rows check', () => {
    const want = new QueryBuilder(fresh, false).getAllMetadata();
    const got = new QueryBuilder(published.getDb(), true).getAllMetadata();
    const differing = Object.keys(want).filter(key => got[key] !== want[key]).sort();
    log('clean-overlay', { differing, published: got[KEY], fresh: want[KEY] });
    // Without a byte difference this test would prove nothing about the check.
    expect(differing, 'UNKNOWN: the two indexes hold the same snapshot bytes').toContain(KEY);
    expect(Object.keys(snapshotOf(got[KEY], 'published')).sort(), 'the same config files')
      .toEqual(Object.keys(snapshotOf(want[KEY], 'fresh')).sort());
    const failure = failureOf(() => compare('clean overlay against a fresh index'));
    log('clean-overlay-check', { failure: failure === undefined ? null : String(failure) });
    expect(failure, String(failure)).toBeUndefined();
  });

  test('a snapshot a second checkout of the same tree wrote passes the rows check', () => {
    const value = JSON.stringify(checkouts.same);
    const failure = failureOf(() => planted(value, () => compare('second checkout of the same tree')));
    log('same-tree', { planted: value, failure: failure === undefined ? null : String(failure) });
    expect(failure, String(failure)).toBeUndefined();
  });

  test.each([
    ['what resolution read from go.mod', 'digest', 'go.mod'],
    ['the size of go.mod', 'size', 'go.mod'],
    ['the mode of a C# project file', 'mode', 'app.csproj'],
  ])('%s differs: the rows check fails on the snapshot', (_what, name, file) => {
    const entry = checkouts[name]![file];
    expect(entry, `UNKNOWN: the ${name} checkout's snapshot has no ${file}`).toBeTypeOf('string');
    expect(entry, `UNKNOWN: the ${name} checkout wrote the same ${file} entry as the same tree`).not.toBe(checkouts.same![file]);
    const value = withEntry(file, entry);
    const failure = failureOf(() => planted(value, () => compare(`${name} of ${file} differs`)));
    log('planted', { name, file, changed: changed[name], entry, same: checkouts.same![file], failure: String(failure) });
    expectReported(failure);
  });

  test('a config file missing from the snapshot: the rows check fails on the snapshot', () => {
    const value = withEntry('go.mod', undefined);
    const failure = failureOf(() => planted(value, () => compare('go.mod missing')));
    log('planted', { name: 'missing', file: 'go.mod', failure: String(failure) });
    expectReported(failure);
  });
});
