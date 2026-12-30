import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseConnection as SourceConnection } from '../src/db';
import { QueryBuilder as SourceQueries } from '../src/db/queries';
import * as SourceAttachment from '../src/shared/attachment';
import { sealBaseReadStatistics } from '../src/shared/base-read-statistics';
import { SharedNodeSearch } from '../src/shared/search';
import type { Node, SearchOptions, SearchResult } from '../src/types';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import type * as Search from '../src/shared/search';

// Acceptance sets this to the extracted release's dist and uses its bundled Node.
// The default suite still exercises fallback, which does not need a native build.
const dist = process.env.CODEGRAPH_SHARED_SEARCH_DIST;
const release = <T>(file: string): T => require(resolve(dist!, file)) as T;
const Connection = dist
  ? release<{ DatabaseConnection: typeof SourceConnection }>('db/index.js').DatabaseConnection
  : SourceConnection;
const Queries = dist
  ? release<{ QueryBuilder: typeof SourceQueries }>('db/queries.js').QueryBuilder
  : SourceQueries;
const { attachBase, initializeMasks } = dist
  ? release<typeof SourceAttachment>('shared/attachment.js')
  : SourceAttachment;

const node = (id: string, name: string, filePath: string, extra: Partial<Node> = {}): Node => ({
  id, name, qualifiedName: name, filePath, kind: 'function', language: 'typescript',
  startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 1, ...extra,
});
const wire = (rows: SearchResult[]): string => JSON.stringify(rows.map(({ node, score }) => [node.id, score]));
const ids = (rows: SearchResult[]): string[] => rows.map(({ node }) => node.id);

let dir: string;
let connections: SourceConnection[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cg-shared-search-'));
  connections = [];
});
afterEach(() => {
  for (const connection of connections) connection.close();
  rmSync(dir, { recursive: true, force: true });
});

function initialize(name?: string): SourceConnection {
  const connection = Connection.initialize(name ? join(dir, `${name}.db`) : ':memory:');
  connections.push(connection);
  return connection;
}

function seal(connection: SourceConnection): void {
  const db = connection.getDb();
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
  expect(checkpoint.busy).toBe(0);
  db.pragma('journal_mode = DELETE');
  expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
  connection.close();
}

function withoutFts(db: SqliteDatabase): void {
  db.exec(`
    DROP TRIGGER nodes_ai; DROP TRIGGER nodes_ad; DROP TRIGGER nodes_au;
    DROP TRIGGER object_members_ai; DROP TRIGGER object_members_ad;
    DROP TABLE nodes_fts; DROP TABLE object_members_fts;
  `);
}

it('uses the same filter-only, substring, fuzzy and unseen-name fallbacks without FTS', () => {
  const base = initialize('base');
  const overlay = initialize();
  const fresh = initialize();
  for (const connection of [base, overlay, fresh]) withoutFts(connection.getDb());
  const visibleBase = node('shared', 'findProfile', 'Src/Équipe/profile.ts');
  const visibleOverlay = node('added', 'findProfile', 'Src/Équipe/local.ts');
  const duplicate = node('shadowed', 'findProfile', 'Src/Équipe/hidden.ts');
  new Queries(base.getDb()).insertNodes([visibleBase, duplicate]);
  new Queries(overlay.getDb()).insertNode(visibleOverlay);
  new Queries(fresh.getDb()).insertNodes([visibleBase, visibleOverlay]);
  initializeMasks(overlay.getDb());
  overlay.getDb().prepare('INSERT INTO mask_node VALUES (?)').run('shadowed');
  seal(base);
  attachBase(overlay.getDb(), join(dir, 'base.db'));
  const actual = new Queries(overlay.getDb(), true);
  const expected = new Queries(fresh.getDb());
  for (const [text, wanted] of [
    // The filename bonus outranks the lexical path tie-break for this query.
    ['Profile path:équipe', ['shared', 'added']],
    ['findPrifile', ['added', 'shared']],
    ['kind:function path:équipe', ['added', 'shared']],
  ] as const) {
    const freshResults = expected.searchNodes(text);
    expect(ids(freshResults), text).toEqual(wanted);
    expect(wire(actual.searchNodes(text)), text).toBe(wire(freshResults));
  }
  expect(actual.getUnseenNames(['findProfile', 'absent'])).toEqual(['absent']);
  expect(actual.getExploreMissDiagnostics('find absent')).toEqual(expected.getExploreMissDiagnostics('find absent'));
});

it('does not turn a missing shared scorer into a text-search miss', () => {
  const base = initialize('base');
  const overlay = initialize();
  new Queries(base.getDb()).insertNode(node('probe', 'uniqueProbe', 'src/probe.ts'));
  initializeMasks(overlay.getDb());
  seal(base);
  attachBase(overlay.getDb(), join(dir, 'base.db'));
  expect(() => new Queries(overlay.getDb(), true).searchNodes('uniquePro'))
    .toThrow(/codegraph_bm25/);
});

it.each(['legacy', 'sealed', 'incomplete'])('subtracts masked FTS corpus statistics (%s)', (format) => {
  const base = initialize('base');
  const overlay = initialize();
  const visible = node('visible', 'alpha', 'visible.ts');
  const hidden = node('hidden', 'alpha', 'hidden.ts', { docstring: 'alpha '.repeat(160) });
  const local = node('local', 'beta', 'local.ts');
  new Queries(base.getDb()).insertNodes([visible, hidden]);
  new Queries(overlay.getDb()).insertNode(local);
  if (format !== 'legacy') {
    const donor = base.getDb();
    donor.transaction(() => sealBaseReadStatistics(donor))();
    expect(donor.prepare('SELECT node_id, tokens FROM shared_node_fts_tokens ORDER BY node_id').all())
      .toEqual([{ node_id: 'hidden', tokens: 163 }, { node_id: 'visible', tokens: 3 }]);
    if (format === 'incomplete') donor.exec("DELETE FROM shared_node_fts_tokens WHERE node_id = 'hidden'");
  }
  seal(base);
  const db = overlay.getDb();
  initializeMasks(db);
  db.exec("INSERT INTO main.mask_node VALUES ('hidden'), ('absent')");
  attachBase(db, join(dir, 'base.db'));
  const prepare = db.prepare.bind(db);
  const statements: string[] = [];
  db.prepare = (sql: string) => {
    statements.push(sql);
    return prepare(sql);
  };
  try {
    const { args, schemas } = new SharedNodeSearch(db).rank(['"alpha"', '"beta"']);
    expect(args).toEqual([2, 6, 1, 1]);
    expect(schemas).toEqual(['base', 'main']);
    expect(statements.some(sql => sql.includes('base.nodes_fts_docsize'))).toBe(format !== 'sealed');
  } finally {
    db.prepare = prepare;
  }
});

describe.runIf(Boolean(dist))('sealed shared-search release fixture', () => {
  function fixture() {
    const base = initialize('base');
    const overlay = initialize('overlay');
    const fresh = initialize('fresh');
    const moved = node('setting-owner', 'settings', 'a/overlay.ts');
    const baseRows = [
      node('base-owner', 'settings', 'b/base.ts'),
      node('setting-owner', 'settings', '0/hidden.ts', { docstring: 'hiddenlexeme' }),
      node('base-alpha', 'alphaSource', 'other/alpha.ts', { docstring: 'alpha alpha', signature: 'filler '.repeat(150) }),
      node('masked-alpha', 'alpha', '0/masked.ts', { docstring: 'alpha alpha alpha', signature: 'filler '.repeat(210) }),
      node('masked-hot', 'caféCAF', '0/masked.ts', { docstring: 'rare rare rare rare' }),
      node('maskedcatalog', 'catalogPunch', '0/masked.ts'),
      node('base-weight', 'caféRéférence', 'équipe/name.ts', { qualifiedName: 'scope café Référence', docstring: 'catalogue' }),
      node('base-signature', 'searchSignature', 'équipe/signature.ts', { qualifiedName: 'scope', signature: 'rare' }),
      node('base-case-reject', 'other', 'équipée/no.ts', { docstring: 'rare' }),
      node('base-filter', 'filteredBase', 'équipe/filtered/base.ts', { docstring: 'catalogue' }),
    ];
    const overlayRows = [
      moved,
      node('overlay-and', 'visibleSymbol', 'other/both.ts', { docstring: 'alpha beta beta' }),
      node('overlay-doc', 'Documented', 'équipe/doc.ts', { qualifiedName: 'scope', docstring: 'rare' }),
      node('overlay-kind-reject', 'caféCounter', 'équipe/wrong-kind.ts', { kind: 'class' }),
      node('overlay-path-reject', 'caféService', 'outside/wrong-path.ts'),
      node('overlay-filter', 'filteredOverlay', 'équipe/filtered/local.ts', { docstring: 'catalogue' }),
    ];
    for (let i = 0; i < 260; i++) {
      const n = String(i).padStart(3, '0');
      // At equal BM25, only the in-window bonus may win. The next symbol
      // would win if the final rescore saw candidates past the global cutoff.
      const name = i === 99 ? 'catalogXYZ' : i === 100 ? 'catalogZ' : 'catalogueItem';
      (i % 2 ? overlayRows : baseRows).push(node(`tie-${n}`, name, `ties/Écart-${n}.ts`));
    }
    const masked = ['setting-owner', 'masked-alpha', 'masked-hot', 'maskedcatalog'];
    const freshRows = [...baseRows.filter((row) => !masked.includes(row.id)), ...overlayRows];
    const memberLists = [
      [base, 1, 'base-owner', 'cache.Policy base.Only'],
      [base, 2, 'setting-owner', 'hidden.Only cache.Policy'],
      [overlay, 1, 'setting-owner', 'cache.Policy overlay.Only'],
      [fresh, 12, 'base-owner', 'cache.Policy base.Only'],
      [fresh, 13, 'setting-owner', 'cache.Policy overlay.Only'],
    ] as const;
    for (const [connection, input] of [[base, baseRows], [overlay, overlayRows], [fresh, freshRows]] as const) {
      new Queries(connection.getDb()).insertNodes(input.slice().reverse());
    }
    for (const [connection, id, owner, names] of memberLists) {
      connection.getDb().prepare('INSERT INTO object_members(id, owner, lines, names) VALUES (?, ?, ?, ?)')
        .run(id, owner, '3 1', names);
    }
    initializeMasks(overlay.getDb());
    for (const id of masked) overlay.getDb().prepare('INSERT INTO mask_node VALUES (?)').run(id);
    seal(base);
    overlay.close();
    writeFileSync(join(dir, 'lease'), '');
    const shared = Connection.openShared(join(dir, 'overlay.db'), join(dir, 'base.db'));
    connections.push(shared);
    return { fresh: fresh.getDb(), shared: shared.getDb(), oracle: new Queries(fresh.getDb()), actual: new Queries(shared.getDb(), true) };
  }

  it('scores all visible OR hits identically and pages after the global BM25 cutoff', () => {
    const { oracle, actual, shared, fresh } = fixture();
    const text = 'catalog caf rare';
    const full = oracle.searchNodes(text, { limit: 500, indexedTextOnly: true });
    expect(full.length).toBeGreaterThan(260);
    expect(ids(full)).toContain('tie-259');
    expect(ids(full)).not.toContain('masked-hot');
    const phrases = ['"catalog"*', '"caf"*', '"rare"*'];
    const query = phrases.join(' OR ');
    const local = (shard: 'base' | 'main', id: string, expression = query): number => shared.prepare(`
      SELECT bm25(nodes_fts, 0, 20, 5, 1, 2) AS score FROM ${shard}.nodes_fts
      JOIN ${shard}.nodes ON nodes.rowid = nodes_fts.rowid WHERE nodes_fts MATCH ? AND nodes.id = ?
    `).get(expression, id).score;
    expect(local('base', 'tie-000')).not.toBe(local('main', 'tie-001'));
    expect(local('base', 'masked-hot')).toBeLessThan(local('base', 'tie-000'));
    expect(local('base', 'maskedcatalog', '"catalog"*')).toBeLessThan(local('base', 'tie-000', '"catalog"*'));
    expect(local('base', 'tie-100', '"catalog"*')).toBe(local('base', 'tie-000', '"catalog"*'));

    // Compare before the JavaScript bonuses can round away a small BM25 error.
    const { SharedNodeSearch, matchingNodes } = release<typeof Search>('shared/search.js');
    const { score, args, schemas } = new SharedNodeSearch(shared).rank(phrases);
    const rawShared = shared.prepare(schemas.map(schema =>
      `SELECT nodes.id AS id, ${score} AS score ${matchingNodes(schema, '?')}`
    ).join(' UNION ALL ') + ' ORDER BY score, id').all(...schemas.flatMap(() => [...args, query]));
    const rawFresh = fresh.prepare(`
      SELECT nodes.id AS id, bm25(nodes_fts, 0, 20, 5, 1, 2) AS score FROM nodes_fts
      JOIN nodes ON nodes.rowid = nodes_fts.rowid WHERE nodes_fts MATCH ? ORDER BY score, nodes.id
    `).all(query);
    expect(rawFresh).toHaveLength(full.length);
    expect(JSON.stringify(rawShared)).toBe(JSON.stringify(rawFresh));
    expect(wire(actual.searchNodes(text, { limit: 500, indexedTextOnly: true }))).toBe(wire(full));
    const first = oracle.searchNodes('catalog', { limit: 1, indexedTextOnly: true });
    expect(ids(first)).toEqual(['tie-099']);
    expect(wire(actual.searchNodes('catalog', { limit: 1, indexedTextOnly: true }))).toBe(wire(first));
    for (const offset of [0, 98, 130, 254]) {
      const options: SearchOptions = { limit: 7, offset, indexedTextOnly: true };
      const expected = oracle.searchNodes(text, options);
      expect(expected).toHaveLength(7);
      expect(wire(actual.searchNodes(text, options))).toBe(wire(expected));
    }
    const ties = oracle.searchNodes('catalog', { limit: 3, offset: 99, indexedTextOnly: true });
    expect(ids(ties)).toEqual(['tie-100', 'tie-099', 'tie-101']);
    expect(wire(actual.searchNodes('catalog', { limit: 3, offset: 99, indexedTextOnly: true }))).toBe(wire(ties));
    for (const phraseShape of ['caf --- rare', 'café-réf', 'caf rare caf absentword']) {
      const options = { limit: 10, indexedTextOnly: true };
      const expected = oracle.searchNodes(phraseShape, options);
      expect(ids(expected)).toContain('base-weight');
      expect(wire(actual.searchNodes(phraseShape, options))).toBe(wire(expected));
    }
  });

  it('keeps filters out of ranking statistics and applies Unicode filters before the page', () => {
    const { oracle, actual } = fixture();
    for (const [text, expectedIds] of [
      ['caf lang:typescript kind:function path:ÉQUIPE/', ['base-weight']],
      ['rare kind:function path:ÉQUIPE/ name:signature', ['base-signature']],
      ['catalog path:ÉQUIPE/filtered', ['base-filter']],
    ] as const) {
      const options = { limit: 1, indexedTextOnly: true };
      const expected = oracle.searchNodes(text, options);
      expect(ids(expected)).toEqual(expectedIds);
      expect(wire(actual.searchNodes(text, options))).toBe(wire(expected));
    }
    const text = 'catalog path:ÉQUIPE/filtered';
    const options = { limit: 1, offset: 1, indexedTextOnly: true };
    expect(ids(oracle.searchNodes(text, options))).toEqual(['overlay-filter']);
    expect(wire(actual.searchNodes(text, options))).toBe(wire(oracle.searchNodes(text, options)));
  });

  it('scores an AND hit using a visible phrase from a shard with no full-query hits', () => {
    const { fresh, shared } = fixture();
    const { SharedNodeSearch } = release<typeof Search>('shared/search.js');
    const query = '"alpha" AND "beta"';
    const oracle = fresh.prepare(`SELECT bm25(nodes_fts, 0, 20, 5, 1, 2) AS score FROM nodes_fts WHERE nodes_fts MATCH ?`).get(query).score;
    expect(shared.prepare('SELECT count(*) AS n FROM base.nodes_fts WHERE nodes_fts MATCH ?').get(query).n).toBe(0);
    expect(shared.prepare('SELECT count(*) AS n FROM base.nodes_fts WHERE nodes_fts MATCH ?').get('"alpha"').n).toBe(2);
    const { score, args } = new SharedNodeSearch(shared).rank(['"alpha"', '"beta"']);
    expect(args.slice(2)).toEqual([2, 1]);
    const stmt = shared.prepare(`SELECT ${score} AS score FROM main.nodes_fts WHERE nodes_fts MATCH ?`);
    // Same postings and corpus size; dropping the non-hit phrase contribution must fail.
    expect(stmt.get(args[0], args[1], 1, 1, query).score).not.toBe(oracle);
    expect(stmt.get(...args, query).score).toBe(oracle);
    const reversed = fresh.prepare('SELECT bm25(nodes_fts, 0, 1, 5, 20, 2) AS score FROM nodes_fts WHERE nodes_fts MATCH ?').get(query).score;
    expect(oracle).not.toBe(reversed);
  });

  it('applies visibility to every text lookup and budgets lists in logical owner order', () => {
    const { oracle, actual } = fixture();
    const names = ['alpha', 'beta', 'hiddenlexeme', 'overlay-only-miss'];
    expect(actual.getUnseenNames(names)).toEqual(['hiddenlexeme', 'overlay-only-miss']);
    expect(actual.getUnseenNames(names)).toEqual(oracle.getUnseenNames(names));
    expect(actual.getExploreMissDiagnostics('alpha beta hiddenlexeme catalogue')).toEqual(oracle.getExploreMissDiagnostics('alpha beta hiddenlexeme catalogue'));
    expect(actual.getNamesForSegment('alpha', 1)).toEqual(['alphaSource']);
    expect(actual.getSegmentNameCounts(['alpha'])).toEqual(oracle.getSegmentNameCounts(['alpha']));
    const budget = { chars: 10_000, rows: 5 };
    const both = actual.findObjectMembers('cachePolicy', { limit: 2, budget });
    expect(both.map(({ node }) => node.filePath)).toEqual(['a/overlay.ts', 'b/base.ts']);
    expect(wire(both)).toBe(wire(oracle.findObjectMembers('cachePolicy', { limit: 2 })));
    expect(actual.findObjectMembers('hiddenOnly', { budget })).toEqual([]);
    expect(actual.findObjectMembers('baseOnly', { budget })[0]?.node.filePath).toBe('b/base.ts');
    expect(actual.findObjectMembers('overlayOnly', { budget })[0]?.node.filePath).toBe('a/overlay.ts');
    expect(actual.getNodeById(both[0]!.node.id)?.filePath).toBe('a/overlay.ts');
    expect(wire(actual.findObjectMembersHoldingTwo(['cache', 'policy'], { limit: 1 })))
      .toBe(wire(oracle.findObjectMembersHoldingTwo(['cache', 'policy'], { limit: 1 })));
  });
});
