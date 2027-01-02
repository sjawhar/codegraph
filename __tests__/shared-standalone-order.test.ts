/**
 * This fork's read order (decision 65): equal hits come back in file, line
 * and column order, and explore's miss candidates are the first names in name
 * order, in shared and standalone checkouts alike.
 *
 * Each arm indexes the same source on its own: a fresh standalone index of
 * the final tree, a standalone index of the first commit synced to the final
 * tree, and a shared overlay synced over a base built from that commit. The
 * first commit holds the rows that sort last, so in the synced arms insertion
 * order is not path order. Upstream reads these in insertion order; the
 * controls below show that order differs from the one asserted.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import CodeGraph, { DatabaseConnection, getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/fork-read-order';
const NAME = 'sharedTarget';

/** A literal longer than a signature shows, so its members are listed on the owner. */
const settings = (owner: string, tag: string) => [
  `export const ${owner} = {`,
  "  cachePolicy: 'lru',",
  ...Array.from({ length: 6 }, (_, i) => `  ${tag}Setting${'abcdef'[i]}: 'value-${i}-${'x'.repeat(12)}',`),
  '};',
  '',
].join('\n');
const fn = (name: string) => `export function ${name}(): number { return 1; }\n`;

/** The first commit: every row here sorts after the rows the change adds. */
const baseFiles: Record<string, string> = {
  'z/settings.ts': settings('ZONE_SETTINGS', 'zone'),
  ...Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`defs/late-${String(i).padStart(2, '0')}.ts`, fn(NAME)])),
  'vocab/base.ts': ['qiAlpha', 'qjBeta', 'qkAlpha', 'qlBeta', 'qmAlpha', 'qnBeta', 'qoAlpha', 'qpBeta',
    'alphabetical', 'pqOmega', 'omegaland', 'omegacorp'].map(fn).join(''),
};
/** Written after the first commit, then indexed by sync. */
const changeFiles: Record<string, string> = {
  'm/settings.ts': settings('MAIN_SETTINGS', 'main'),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`defs/early-${String(i).padStart(2, '0')}.ts`, fn(NAME)])),
  'vocab/change.ts': ['qaAlpha', 'qbBeta', 'qcAlpha', 'qdBeta', 'qeAlpha', 'qfBeta', 'qgAlpha', 'qhBeta',
    'betamax', 'abOmega', 'omegabyte'].map(fn).join(''),
};

/** Code-unit order, as SQLite's BINARY collation sorts. */
const definitionPaths = [...Object.keys(baseFiles), ...Object.keys(changeFiles)]
  .filter(file => file.startsWith('defs/'))
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
/** The fork's expected answers, the same for every arm. */
const FORK = {
  members: ['m/settings.ts', 'z/settings.ts'],
  exact: definitionPaths.slice(0, 20),
  fullPage: ['qaAlpha', 'qbBeta', 'qcAlpha', 'qdBeta', 'qeAlpha', 'qfBeta', 'qgAlpha', 'qhBeta', 'qiAlpha', 'qjBeta', 'qkAlpha', 'qlBeta'],
  partialPage: ['abOmega', 'pqOmega', 'omegabyte', 'omegacorp', 'omegaland'],
};

function write(root: string, files: Record<string, string>): void {
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
}

interface Arm { name: string; queries: QueryBuilder; close(): void }

const directories: string[] = [];
const arms: Arm[] = [];
let synced: DatabaseConnection;
let fresh: DatabaseConnection;
let shared: DatabaseConnection;

beforeAll(async () => {
  // Source builds have no native scorer. None of the reads below rank with it.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-fork-read-order-'));
  directories.push(directory);

  const freshRoot = path.join(directory, 'fresh');
  write(freshRoot, { ...baseFiles, ...changeFiles });
  (await CodeGraph.init(freshRoot, { index: true })).close();

  const syncedRoot = path.join(directory, 'synced');
  write(syncedRoot, baseFiles);
  const syncing = await CodeGraph.init(syncedRoot, { index: true });
  write(syncedRoot, changeFiles);
  await syncing.sync();
  syncing.close();

  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(config, 'codegraph', 'a'.repeat(64));
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  const sharedConfig = path.join(config, 'codegraph', 'shared.json');
  fs.writeFileSync(sharedConfig, JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', sharedConfig);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, baseFiles);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('The shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  write(root, changeFiles);
  expect(await syncShared(checkout)).toBe(generation);
  const opened = openSharedIndex(checkout);
  if (!opened.connection) throw new Error(`The shared fixture did not open (${opened.status.state}: ${opened.status.refusal ?? ''})`);
  expect(opened.status).toMatchObject({ state: 'ready', generation });

  fresh = DatabaseConnection.open(getDatabasePath(freshRoot), { readOnly: true });
  synced = DatabaseConnection.open(getDatabasePath(syncedRoot), { readOnly: true });
  shared = opened.connection;
  arms.push(
    { name: 'fresh standalone', queries: new QueryBuilder(fresh.getDb()), close: () => fresh.close() },
    { name: 'synced standalone', queries: new QueryBuilder(synced.getDb()), close: () => synced.close() },
    { name: 'shared overlay', queries: new QueryBuilder(shared.getDb(), true), close: () => shared.close() },
  );
}, 180_000);

afterAll(() => {
  for (const arm of arms.splice(0)) arm.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('fork read order in shared and standalone checkouts', () => {
  it('indexes the change after the first commit in the synced arms', () => {
    // Insertion order is the first commit, then the change: upstream's order.
    const owners = synced.getDb().prepare(`
      SELECT nodes.file_path AS file FROM object_members JOIN nodes ON nodes.id = object_members.owner ORDER BY object_members.id
    `).all() as Array<{ file: string }>;
    expect(owners.map(row => row.file)).toEqual(['z/settings.ts', 'm/settings.ts']);
    const inserted = synced.getDb().prepare('SELECT file_path AS file FROM nodes WHERE lower(name) = lower(?) ORDER BY rowid')
      .all(NAME) as Array<{ file: string }>;
    expect(inserted).toHaveLength(definitionPaths.length);
    expect(inserted.slice(0, 20).map(row => row.file)).not.toEqual(FORK.exact);
    // The shared arm reads both shards: the first commit from the base, the change from the overlay.
    const shards = shared.getDb().prepare(`
      SELECT (SELECT count(*) FROM base.nodes WHERE name = ?) AS base, (SELECT count(*) FROM main.nodes WHERE name = ?) AS main
    `).all(NAME, NAME);
    expect(shards).toEqual([{ base: 13, main: 12 }]);
  });

  it('answers equal member hits in path order', () => {
    for (const { name, queries } of arms) {
      const both = queries.findObjectMembers('cachePolicy', { limit: 2 });
      expect(both.map(({ node }) => node.filePath), name).toEqual(FORK.members);
      // A tie: two whole-name hits with the same positive score.
      expect(both[0]!.score, name).toBeGreaterThan(0);
      expect(both[1]!.score, name).toBe(both[0]!.score);
      expect(queries.findObjectMembers('cachePolicy', { limit: 1 }).map(({ node }) => node.filePath), name).toEqual([FORK.members[0]]);
      expect(queries.findObjectMembersHoldingTwo(['cache', 'policy'], { limit: 1 }).map(({ node }) => node.filePath), name)
        .toEqual([FORK.members[0]]);
    }
  });

  it('cuts more than twenty exact definitions at the first twenty in path order', () => {
    expect(definitionPaths).toHaveLength(25);
    for (const { name, queries } of arms) {
      const found = queries.findNodesByExactName([NAME], { limit: 20 });
      expect(found.map(({ node }) => node.filePath), name).toEqual(FORK.exact);
    }
    // Text search ranks with the native scorer in a shared checkout, which a
    // source build lacks; the release package checks that arm.
    for (const { name, queries } of arms.filter(arm => arm.name !== 'shared overlay')) {
      const found = queries.searchNodes(NAME, { limit: 20 });
      expect(found.map(({ node }) => node.filePath), name).toEqual(FORK.exact);
    }
  });

  it('chooses a full page of miss candidates in name order across words', () => {
    // Names that start with a word are text-index matches and wait for a short page.
    const prefixed = fresh.getDb().prepare(`
      SELECT nodes.name AS name FROM nodes_fts JOIN nodes ON nodes.rowid = nodes_fts.rowid WHERE nodes_fts MATCH ? ORDER BY nodes.name
    `).all('name : ("alpha"* OR "beta"*)') as Array<{ name: string }>;
    expect(prefixed.map(row => row.name)).toEqual(['alphabetical', 'betamax']);
    // Word by word, the vocabulary gives a different first page.
    const byWord = fresh.getDb().prepare(`
      SELECT name FROM name_segment_vocab WHERE segment IN ('alpha', 'beta') ORDER BY segment, name LIMIT 12
    `).all() as Array<{ name: string }>;
    expect(byWord.map(row => row.name)).not.toEqual(FORK.fullPage);
    for (const { name, queries } of arms) {
      const miss = queries.getExploreMissDiagnostics('alpha beta');
      expect(miss.candidates, name).toEqual(FORK.fullPage);
      expect(miss.matched, name).toEqual(['alpha', 'beta']);
    }
  });

  it('fills a short page of miss candidates with text-index names in name order', () => {
    // In the synced arm the text index holds these in insertion order.
    const inserted = synced.getDb().prepare(`
      SELECT nodes.name AS name FROM nodes_fts JOIN nodes ON nodes.rowid = nodes_fts.rowid WHERE nodes_fts MATCH ? ORDER BY nodes_fts.rowid
    `).all('name : ("omega"*)') as Array<{ name: string }>;
    expect(inserted.map(row => row.name)).toEqual(['omegaland', 'omegacorp', 'omegabyte']);
    for (const { name, queries } of arms) {
      expect(queries.getExploreMissDiagnostics('omega').candidates, name).toEqual(FORK.partialPage);
    }
  });
});
