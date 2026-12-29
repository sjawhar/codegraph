import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as SourceDb from '../src/db';
import * as SourceQueries from '../src/db/queries';
import * as SourceStore from '../src/shared/store';
import * as SourceAttachment from '../src/shared/attachment';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import type { SharedCheckout } from '../src/shared/config';
import type { Node, SearchOptions, SearchResult } from '../src/types';

const dist = process.env.CODEGRAPH_SHARED_SEARCH_DIST;
function load<T>(file: string, source: T): T {
  return dist ? require(resolve(dist, file)) as T : source;
}
const { DatabaseConnection } = load('db/index.js', SourceDb);
const { QueryBuilder } = load('db/queries.js', SourceQueries);
const { engine, engineId, generationDirectory, META, openSharedIndex, overlayPath } = load('shared/store.js', SourceStore);
const { initializeMasks } = load('shared/attachment.js', SourceAttachment);

const node = (id: string, name: string, filePath: string, extra: Partial<Node> = {}): Node => ({
  id, name, qualifiedName: name, filePath, kind: 'function', language: 'typescript',
  startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 1, ...extra,
});
const wire = (rows: SearchResult[]): string => JSON.stringify(rows);
const ids = (rows: SearchResult[]): string[] => rows.map(({ node }) => node.id);
const paths = (rows: SearchResult[]): string[] => rows.map(({ node }) => node.filePath);

let dir: string;
let connections: SourceDb.DatabaseConnection[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cg-shared-search-'));
  connections = [];
});
afterEach(() => {
  for (const connection of connections.reverse()) connection.close();
  rmSync(dir, { recursive: true, force: true });
});

function initialize(filename: string): SourceDb.DatabaseConnection {
  const connection = DatabaseConnection.initialize(filename);
  connections.push(connection);
  return connection;
}

function seal(connection: SourceDb.DatabaseConnection): void {
  const db = connection.getDb();
  expect(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy).toBe(0);
  db.pragma('journal_mode = DELETE');
  expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
  connection.close();
}

function dropMemberFts(db: SqliteDatabase): void {
  db.exec('DROP TRIGGER object_members_ai; DROP TRIGGER object_members_ad; DROP TABLE object_members_fts');
}

function withoutFts(db: SqliteDatabase): void {
  db.exec('DROP TRIGGER nodes_ai; DROP TRIGGER nodes_ad; DROP TRIGGER nodes_au; DROP TABLE nodes_fts');
  dropMemberFts(db);
}

function fixture(
  rows: Node[],
  members: ReadonlyArray<readonly [owner: string, names: string]> = [],
  options: { withoutFts?: boolean; withoutOverlayMemberFts?: boolean } = {},
) {
  const repo = 'example.invalid/team/search';
  const store = join(dir, 'store');
  const checkout: SharedCheckout = {
    root: join(dir, 'checkout'), store, repoDir: join(store, repo),
    repository: { repo, defaultBranch: 'main', sourceClone: join(dir, 'source') },
  };
  const generation = 'da40e655-356d-4aa2-9c09-6f7732b10166';
  const baseDir = generationDirectory(checkout.repoDir, generation);
  const basePath = join(baseDir, 'codegraph.db');
  const freshPath = join(dir, 'fresh.db');
  const overlay = initialize(overlayPath(checkout));
  const base = initialize(basePath);
  const fresh = initialize(freshPath).getDb();

  if (options.withoutFts) {
    withoutFts(base.getDb());
    withoutFts(fresh);
  }
  if (options.withoutOverlayMemberFts) dropMemberFts(overlay.getDb());
  const oracle = new QueryBuilder(fresh);
  oracle.insertNodes(rows);
  new QueryBuilder(base.getDb()).insertNodes(rows.slice().reverse());
  const memberInsert = 'INSERT INTO object_members(id, owner, lines, names) VALUES (?, ?, ?, ?)';
  for (const [i, [owner, names]] of members.entries()) {
    fresh.prepare(memberInsert).run(i + 1, owner, '3 1', names);
    base.getDb().prepare(memberInsert).run(20 - i, owner, '3 1', names);
  }
  for (const connection of [base, overlay]) {
    const metadata = new QueryBuilder(connection.getDb());
    metadata.setMetadata(META.repo, repo);
    metadata.setMetadata(META.generation, generation);
    metadata.setMetadata(META.engine, engineId);
  }
  initializeMasks(overlay.getDb());
  new QueryBuilder(overlay.getDb()).setMetadata(META.differences, '0');
  overlay.close();
  seal(base);
  writeFileSync(join(baseDir, 'lease'), '');
  writeFileSync(join(baseDir, 'manifest.json'), JSON.stringify({ repo, generation, engine }));
  writeFileSync(join(checkout.repoDir, 'newest'), `${generation}\n`);

  const { status, connection } = openSharedIndex(checkout);
  if (connection) connections.push(connection);
  expect(status).toMatchObject({ state: 'ready', mode: 'shared', differences: 0, generation });
  if (!connection) throw new Error('Expected an open shared index');
  const shared = connection.getDb();
  const databases = shared.prepare('PRAGMA database_list').all();
  expect(databases.find(({ name }) => name === 'base')?.file).toBe(realpathSync(basePath));
  expect(fresh.prepare('PRAGMA database_list').get().file).toBe(realpathSync(freshPath));
  expect(shared.prepare('SELECT COUNT(*) AS n FROM main.nodes').get().n).toBe(0);
  expect(shared.prepare('SELECT id FROM base.nodes ORDER BY rowid LIMIT 1').get().id).toBe(rows.at(-1)?.id);
  expect(fresh.prepare('SELECT id FROM main.nodes ORDER BY rowid LIMIT 1').get().id).toBe(rows[0]?.id);
  return { actual: new QueryBuilder(shared, true), oracle, shared, fresh };
}

function searchFixture(options?: { withoutOverlayMemberFts?: boolean }) {
  const rows = [
    node('base-owner', 'settings', 'b/base.ts'),
    node('setting-owner', 'settings', 'a/settings.ts'),
    node('long-doc', 'alphaSource', 'other/alpha.ts', { docstring: 'alpha alpha', signature: 'filler '.repeat(150) }),
    node('base-weight', 'caféRéférence', 'équipe/name.ts', { qualifiedName: 'scope café Référence', docstring: 'catalogue' }),
    node('base-signature', 'searchSignature', 'équipe/signature.ts', { qualifiedName: 'scope', signature: 'rare' }),
    node('base-case-reject', 'other', 'équipée/no.ts', { docstring: 'rare' }),
    node('base-filter', 'filteredBase', 'équipe/filtered/base.ts', { docstring: 'catalogue' }),
    node('both-terms', 'visibleSymbol', 'other/both.ts', { docstring: 'alpha beta beta' }),
    node('doc-hit', 'Documented', 'équipe/doc.ts', { qualifiedName: 'scope', docstring: 'rare' }),
    node('wrong-kind', 'caféCounter', 'équipe/wrong-kind.ts', { kind: 'class', docstring: 'rare' }),
    node('wrong-path', 'caféService', 'outside/wrong-path.ts'),
    node('wrong-language', 'caféDriver', 'équipe/wrong-language.py', { language: 'python', docstring: 'rare' }),
    node('local-filter', 'filteredOverlay', 'équipe/filtered/local.ts', { docstring: 'catalogue' }),
  ];
  for (let i = 0; i < 260; i++) {
    const ordinal = String(i).padStart(3, '0');
    // At equal BM25, tie-100 would win if rescoring saw one more candidate.
    const name = i === 99 ? 'catalogXYZ' : i === 100 ? 'catalogZ' : 'catalogueItem';
    rows.push(node(`tie-${ordinal}`, name, `ties/Écart-${ordinal}.ts`));
  }
  return fixture(rows, [
    ['setting-owner', 'cache.Policy overlay.Only'],
    ['base-owner', 'cache.Policy base.Only'],
  ], options);
}

function nativeScores(db: SqliteDatabase, schema: 'base' | 'main', expression: string, weights = '0, 20, 5, 1, 2') {
  return db.prepare(`
    SELECT n.id, -bm25(nodes_fts, ${weights}) AS score
    FROM ${schema}.nodes_fts JOIN ${schema}.nodes n ON n.rowid = nodes_fts.rowid
    WHERE nodes_fts MATCH ?
    ORDER BY score DESC, n.file_path, n.start_line, n.start_column, n.kind, n.id
  `).all(expression) as Array<{ id: string; score: number }>;
}

// The real shared open holds a lease through flock, as in the public fixture.
describe.runIf(process.platform === 'linux')('zero-difference shared search', () => {
  it('matches the fresh filter-only, substring, fuzzy and unseen-name fallbacks without FTS', () => {
    const { actual, oracle, shared } = fixture([
      node('shared', 'findProfile', 'Src/Équipe/profile.ts'),
      node('added', 'findProfile', 'Src/Équipe/local.ts'),
    ], [], { withoutFts: true });
    expect(shared.prepare("SELECT name FROM main.sqlite_schema WHERE name = 'nodes_fts'").get()?.name).toBe('nodes_fts');
    expect(shared.prepare("SELECT name FROM base.sqlite_schema WHERE name = 'nodes_fts'").get()).toBeUndefined();
    for (const [text, wanted] of [
      ['Profile path:équipe', ['shared', 'added']],
      ['findPrifile', ['added', 'shared']],
      ['kind:function path:équipe', ['added', 'shared']],
    ] as const) {
      const expected = oracle.searchNodes(text);
      expect(ids(expected), text).toEqual(wanted);
      expect(wire(actual.searchNodes(text)), text).toBe(wire(expected));
    }
    const names = ['findProfile', 'absent'];
    expect(oracle.getUnseenNames(names)).toEqual(['absent']);
    expect(actual.getUnseenNames(names)).toEqual(oracle.getUnseenNames(names));
    const miss = oracle.getExploreMissDiagnostics('find absent');
    expect(miss).toEqual({ matched: ['find'], unmatched: ['absent'], candidates: ['findProfile'], limited: false });
    expect(actual.getExploreMissDiagnostics('find absent')).toEqual(miss);
    expect(actual.searchNodes('Profile', { indexedTextOnly: true })).toEqual([]);
  });

  it('matches the fresh raw BM25 scores and public search bytes', () => {
    const { oracle, actual, shared, fresh } = searchFixture();
    const text = 'catalog caf rare';
    const expression = '"catalog"* OR "caf"* OR "rare"*';
    const options = { limit: 500, indexedTextOnly: true };
    const rawFresh = nativeScores(fresh, 'main', expression);
    const full = oracle.searchNodes(text, options);
    expect(full.length).toBeGreaterThan(260);
    expect(ids(full)).toContain('tie-259');
    expect(rawFresh).toHaveLength(full.length);
    expect(rawFresh.every(({ score }) => score > 0)).toBe(true);
    const weightControl = nativeScores(fresh, 'main', expression, '0, 1, 5, 20, 2');
    const alteredScore = weightControl.find(({ id }) => id === 'base-weight')?.score;
    expect(alteredScore).toBeGreaterThan(0);
    expect(alteredScore).not.toBe(rawFresh.find(({ id }) => id === 'base-weight')?.score);
    expect(nativeScores(shared, 'main', expression)).toEqual([]);
    // Compare before the JavaScript bonuses can round away a BM25 difference.
    for (const queries of [actual, oracle]) {
      const raw = queries['searchNodesFTS'](text, options).map(({ node, score }) => ({ id: node.id, score }));
      expect(JSON.stringify(raw)).toBe(JSON.stringify(rawFresh));
    }
    expect(wire(actual.searchNodes(text, options))).toBe(wire(full));
  });

  it('preserves the BM25 cutoff, offsets and phrase shapes', () => {
    const { oracle, actual, fresh } = searchFixture();
    const ranked = nativeScores(fresh, 'main', '"catalog"*');
    expect(ranked.slice(99, 102).map(({ id }) => id)).toEqual(['tie-099', 'tie-100', 'tie-101']);
    expect(ranked[100]!.score).toBe(ranked[0]!.score);
    const firstPage = { limit: 1, indexedTextOnly: true };
    const first = oracle.searchNodes('catalog', firstPage);
    expect(ids(first)).toEqual(['tie-099']);
    expect(wire(actual.searchNodes('catalog', firstPage))).toBe(wire(first));
    for (const offset of [0, 98, 130, 254]) {
      const options: SearchOptions = { limit: 7, offset, indexedTextOnly: true };
      const expected = oracle.searchNodes('catalog caf rare', options);
      expect(expected).toHaveLength(7);
      expect(wire(actual.searchNodes('catalog caf rare', options))).toBe(wire(expected));
    }
    const tiePage = { limit: 3, offset: 99, indexedTextOnly: true };
    const ties = oracle.searchNodes('catalog', tiePage);
    expect(ids(ties)).toEqual(['tie-100', 'tie-099', 'tie-101']);
    expect(wire(actual.searchNodes('catalog', tiePage))).toBe(wire(ties));
    for (const text of ['caf --- rare', 'café-réf', 'caf rare caf absentword']) {
      const options = { limit: 10, indexedTextOnly: true };
      const expected = oracle.searchNodes(text, options);
      expect(ids(expected)).toContain('base-weight');
      expect(wire(actual.searchNodes(text, options))).toBe(wire(expected));
    }
  });

  it('ranks against the whole corpus and applies Unicode filters before the page', () => {
    const { oracle, actual } = searchFixture();
    for (const [text, options, expectedIds] of [
      ['caf lang:typescript kind:function path:ÉQUIPE/', { limit: 1 }, ['base-weight']],
      ['rare kind:function path:ÉQUIPE/ name:signature', { limit: 1 }, ['base-signature']],
      ['catalog path:ÉQUIPE/filtered', { limit: 1 }, ['base-filter']],
      ['catalog path:ÉQUIPE/filtered', { limit: 1, offset: 1 }, ['local-filter']],
    ] as const) {
      const page = { ...options, indexedTextOnly: true };
      const expected = oracle.searchNodes(text, page);
      expect(ids(expected)).toEqual(expectedIds);
      expect(wire(actual.searchNodes(text, page))).toBe(wire(expected));
    }
    const all = oracle['searchNodesFTS']('rare', { limit: 20 });
    expect(ids(all)).toEqual(expect.arrayContaining(['wrong-kind', 'wrong-language']));
    const eligible = all.filter(({ node }) => node.kind === 'function' && node.language === 'typescript');
    expect(eligible.find(({ node }) => node.id === 'base-signature')?.score).toBeGreaterThan(0);
    const options: SearchOptions = { limit: 20, kinds: ['function'], languages: ['typescript'] };
    expect(wire(oracle['searchNodesFTS']('rare', options))).toBe(wire(eligible));
    expect(wire(actual['searchNodesFTS']('rare', options))).toBe(wire(eligible));
  });

  it('includes phrase-only rows in the native corpus statistics', () => {
    const { shared, fresh } = searchFixture();
    const expression = '"alpha" AND "beta"';
    const original = nativeScores(fresh, 'main', expression);
    expect(original.map(({ id }) => id)).toEqual(['both-terms']);
    expect(original[0]!.score).toBeGreaterThan(0);
    expect(nativeScores(shared, 'base', '"alpha"').map(({ id }) => id)).toEqual(
      expect.arrayContaining(['long-doc', 'both-terms']),
    );
    expect(nativeScores(shared, 'base', '"alpha"')).toHaveLength(2);
    const reversed = nativeScores(fresh, 'main', expression, '0, 1, 5, 20, 2');
    expect(reversed[0]!.score).not.toBe(original[0]!.score);
    // Change a phrase hit outside the result set without changing its token count.
    expect(fresh.prepare("UPDATE nodes SET docstring = 'gamma gamma' WHERE id = 'long-doc'").run().changes).toBe(1);
    expect(nativeScores(fresh, 'main', '"alpha"').map(({ id }) => id)).toEqual(['both-terms']);
    const altered = nativeScores(fresh, 'main', expression);
    expect(altered.map(({ id }) => id)).toEqual(['both-terms']);
    expect(altered[0]!.score).not.toBe(original[0]!.score);
    expect(JSON.stringify(nativeScores(shared, 'base', expression))).toBe(JSON.stringify(original));
  });

  it('uses base postings for unseen names and the fresh vocabulary for candidates', () => {
    const { oracle, actual } = searchFixture();
    const names = ['alpha', 'package.beta', 'hiddenlexeme', 'never-indexed'];
    expect(oracle.getUnseenNames(names)).toEqual(['hiddenlexeme', 'never-indexed']);
    expect(actual.getUnseenNames(names)).toEqual(oracle.getUnseenNames(names));
    const text = 'alpha beta hiddenlexeme catalogue';
    const miss = oracle.getExploreMissDiagnostics(text);
    expect(miss.matched).toEqual(['alpha', 'beta', 'catalogue']);
    expect(miss.unmatched).toEqual(['hiddenlexeme']);
    expect(miss.candidates).toContain('alphaSource');
    expect(actual.getExploreMissDiagnostics(text)).toEqual(miss);
    const prefix = 'searchsig absent';
    const fallback = oracle.getExploreMissDiagnostics(prefix);
    expect(fallback).toEqual({ matched: ['searchsig'], unmatched: ['absent'], candidates: ['searchSignature'], limited: false });
    expect(actual.getExploreMissDiagnostics(prefix)).toEqual(fallback);
    expect(oracle.getNamesForSegment('alpha', 1)).toEqual(['alphaSource']);
    expect(actual.getNamesForSegment('alpha', 1)).toEqual(oracle.getNamesForSegment('alpha', 1));
    expect(oracle.getSegmentNameCounts(['alpha']).get('alpha')).toBe(1);
    expect(actual.getSegmentNameCounts(['alpha'])).toEqual(oracle.getSegmentNameCounts(['alpha']));
  });

  it('keeps object-member budgets in logical owner order and reads listed members back', () => {
    const { oracle, actual, shared } = searchFixture({ withoutOverlayMemberFts: true });
    expect(shared.prepare("SELECT name FROM main.sqlite_schema WHERE name = 'object_members_fts'").get()).toBeUndefined();
    const budget = { chars: 10_000, rows: 5 };
    const both = actual.findObjectMembers('cachePolicy', { limit: 2, budget: { ...budget } });
    const expected = oracle.findObjectMembers('cachePolicy', { limit: 2, budget: { ...budget } });
    expect(paths(expected)).toEqual(['a/settings.ts', 'b/base.ts']);
    expect(wire(both)).toBe(wire(expected));
    const sharedBudget: SourceQueries.ObjectMemberScanBudget = { ...budget };
    const freshBudget: SourceQueries.ObjectMemberScanBudget = { ...budget };
    const first = oracle.findObjectMembers('cachePolicy', { limit: 1, budget: freshBudget });
    expect(paths(first)).toEqual(['a/settings.ts']);
    expect(wire(actual.findObjectMembers('cachePolicy', { limit: 1, budget: sharedBudget }))).toBe(wire(first));
    expect([...sharedBudget.lists!.keys()]).toEqual([20]);
    expect([...freshBudget.lists!.keys()]).toEqual([1]);
    expect(sharedBudget.rows).toBe(4);
    const remaining = sharedBudget.chars;
    expect(wire(actual.findObjectMembers('cachePolicy', { limit: 1, budget: sharedBudget }))).toBe(wire(first));
    expect(sharedBudget.rows).toBe(4);
    expect(sharedBudget.chars).toBe(remaining - (sharedBudget.lists!.get(20)!.names.length >> 2));
    for (const constrained of [{ ...budget, rows: 1 }, { ...budget, chars: 1 }]) {
      const capped = oracle.findObjectMembers('cachePolicy', { limit: 2, budget: { ...constrained } });
      expect(paths(capped)).toEqual(['a/settings.ts']);
      expect(wire(actual.findObjectMembers('cachePolicy', { limit: 2, budget: { ...constrained } }))).toBe(wire(capped));
    }
    for (const [name, wanted] of [['hiddenOnly', []], ['baseOnly', ['b/base.ts']], ['overlayOnly', ['a/settings.ts']]] as const) {
      const options = { budget: { ...budget } };
      const found = oracle.findObjectMembers(name, { budget: { ...budget } });
      expect(paths(found)).toEqual(wanted);
      expect(wire(actual.findObjectMembers(name, options))).toBe(wire(found));
    }
    const id = both[0]!.node.id;
    expect(oracle.getNodeById(id)?.filePath).toBe('a/settings.ts');
    expect(actual.getNodeById(id)).toEqual(oracle.getNodeById(id));
    const terms = ['cache', 'policy'];
    const holdingTwo = oracle.findObjectMembersHoldingTwo(terms, { limit: 1 });
    expect(paths(holdingTwo)).toEqual(['a/settings.ts']);
    expect(wire(actual.findObjectMembersHoldingTwo(terms, { limit: 1 }))).toBe(wire(holdingTwo));
  });
});
