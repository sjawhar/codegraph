import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const alpha = '"alpha"*';
const beta = '"beta"*';
const quartz = '"quartz"*';
const amber = '"amber"*';
const conjunctive = `${alpha} AND ${beta}`;
const disjunctive = `${quartz} OR ${amber}`;
const weights = '0,20,5,1,2';
const baseRows = [
  { id: 'aVisibleAlpha', name: 'alphalight', doc: 'there' },
  { id: 'aMaskedAlpha', name: 'alphaold', doc: 'alpha alpha', masked: true, file: 'base/deleted.ts' },
  { id: 'aMaskedCutoff', name: 'amberstone', doc: 'quartz quartz', member: 'hidden.Member', memberId: 8, masked: true, file: 'base/deleted.ts' },
  { id: 'aAccent', name: 'CaféMiner' },
  { id: 'aMemberOwner', name: 'baseSettings', member: 'base.Member', memberId: 7 },
  { id: 'aFallback', name: 'findInternalNeedle' },
];
const overlayRows = [
  { id: 'zBoth', name: 'alphabeta', doc: 'beta beta' },
  { id: 'zOverlayCutoff', name: 'amberwood', doc: 'quartz quartz filler filler filler' },
  { id: 'zMemberOwner', name: 'overlaySettings', member: 'overlay.Member', memberId: 7 },
  { id: 'decoyKind', name: 'wrongKind', doc: 'quartz neutral', kind: 'variable', file: 'overlay/Élite/symbols.ts' },
  { id: 'decoyPath', name: 'wrongPath', doc: 'quartz neutral', file: 'overlay/Étranger/symbols.ts' },
];
for (let i = 0; i < 182; i++) {
  const rows = i < 132 && i % 2 ? overlayRows : baseRows;
  rows.push({
    id: `tie${String(i).padStart(3, '0')}`, name: `symbol${i}`, doc: 'quartz neutral',
    ...(rows === baseRows && i !== 165 && { kind: 'variable' }),
    ...(rows === overlayRows && i % 4 === 1 && { file: 'overlay/Élite/symbols.ts' }),
  });
}
for (const [layer, rows] of [['base', baseRows], ['overlay', overlayRows]]) {
  for (const row of rows) row.file ??= `${layer}/symbols.ts`;
}

function seed(path, schema, rows, { maskSchema, physicalMemberIds = true } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec(schema);
    if (maskSchema) db.exec(maskSchema);
    db.exec('BEGIN');
    const insertFile = db.prepare(`INSERT INTO files(path, content_hash, language, size, modified_at, indexed_at)
      VALUES (?, ?, 'typescript', 23, 1, 1)`);
    for (const file of new Set(rows.map((row) => row.file))) insertFile.run(file, `synthetic:${file}`);
    const insert = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
      start_line, end_line, start_column, end_column, docstring, updated_at)
      VALUES (?, ?, ?, ?, ?, 'typescript', 1, 3, 0, 4, ?, 1)`);
    const addMember = db.prepare('INSERT INTO object_members(id, owner, names, lines) VALUES (?, ?, ?, ?)');
    for (const { id, name, kind, file, doc, member, memberId } of rows) {
      insert.run(id, kind ?? (member ? 'variable' : 'function'), name, name, file, doc ?? null);
      if (member) addMember.run(physicalMemberIds ? memberId : null, id, member, '2');
    }
    if (maskSchema) {
      db.prepare('INSERT INTO mask_path(path) VALUES (?)').run('base/deleted.ts');
      const mask = db.prepare('INSERT INTO mask_node(node_id) VALUES (?)');
      for (const row of baseRows.filter((row) => row.masked)) mask.run(row.id);
    }
    db.exec('COMMIT');
    assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  } finally {
    db.close();
  }
}

const plain = (rows) => rows.map(({ id, score }) => ({ id, score }));
const ids = (rows) => rows.map(({ node }) => node.id);

export function checkSealedSearch(dist, root) {
  mkdirSync(root);
  const schema = readFileSync(join(dist, 'db/schema.sql'), 'utf8');
  const { MASK_SCHEMA, attachBase } = require(join(dist, 'shared/attach.js'));
  const base = join(root, 'base.db');
  const overlay = join(root, 'overlay.db');
  const fresh = join(root, 'fresh.db');
  seed(base, schema, [...baseRows].reverse());
  seed(overlay, schema, [...overlayRows].reverse(), { maskSchema: MASK_SCHEMA });
  const visible = [...baseRows, ...overlayRows].filter((row) => !row.masked);
  seed(fresh, schema, visible, { physicalMemberIds: false });
  const { createDatabase } = require(join(dist, 'db/sqlite-adapter.js'));
  const { QueryBuilder } = require(join(dist, 'db/queries.js'));
  const { readSharedFtsStatistics, readSharedFtsPage } = require(join(dist, 'shared/search.js'));
  const a = createDatabase(fresh, { readOnly: true }).db;
  const b = createDatabase(overlay, { allowExtension: true }).db;
  try {
    attachBase(b, base, true);
    assert.equal(b.prepare("SELECT count(*) AS n FROM files WHERE path = 'base/deleted.ts'").get().n, 0);
    assert.equal(b.prepare("SELECT count(*) AS n FROM base.files WHERE path = 'base/deleted.ts'").get().n, 1);
    assert.equal(b.prepare('SELECT rowid FROM base.nodes WHERE id = ?').get('tie181').rowid,
      b.prepare('SELECT rowid FROM main.nodes WHERE id = ?').get('tie131').rowid);
    b.exec('BEGIN');
    try {
      b.exec("INSERT INTO main.project_metadata VALUES ('harness-writable-overlay', 'ok', 0)");
      assert.throws(() => b.exec("INSERT INTO base.project_metadata VALUES ('harness-must-not-write-base', 'wrong', 0)"), /readonly|read-only/i);
    } finally {
      b.exec('ROLLBACK');
    }
    const rawOracle = (query) => plain(a.prepare(`SELECT nodes.id, bm25(nodes_fts, ${weights}) AS score
      FROM nodes_fts JOIN nodes ON nodes.rowid = nodes_fts.rowid
      WHERE nodes_fts MATCH ? ORDER BY score, nodes.id`).all(query));
    const rawPage = (query, phrases, limit, offset = 0) =>
      plain(readSharedFtsPage(b, query, phrases, { limit, offset }));

    const baseMatches = (query) => b.prepare(`SELECT count(*) AS n FROM base.nodes_fts WHERE nodes_fts MATCH ?`).get(query).n;
    assert.equal(baseMatches(conjunctive), 0, 'Boolean control requires a shard with zero full-query matches');
    assert.equal(baseMatches(alpha), 2, 'Boolean control requires both live and masked alpha in the zero-match shard');
    const stats = readSharedFtsStatistics(b, [alpha, beta]);
    assert.equal(stats.documentCount, visible.length);
    assert.deepEqual(stats.phraseDocumentCounts, [2, 1]);
    const oracleAnd = rawOracle(conjunctive);
    assert.deepEqual(oracleAnd.map((row) => row.id), ['zBoth']);
    const wrongCounts = Buffer.alloc(16);
    wrongCounts.writeBigUInt64LE(1n, 0);
    wrongCounts.writeBigUInt64LE(1n, 8);
    const missingVisibleAlpha = b.prepare(`SELECT codegraph_bm25(nodes_fts, ?, ?, ?, ${weights}) AS score
      FROM main.nodes_fts WHERE nodes_fts MATCH ?`).get(stats.documentCount, stats.tokenCount, wrongCounts, conjunctive);
    assert.notEqual(missingVisibleAlpha.score, oracleAnd[0].score, 'Score control cannot see the missing alpha document');
    assert.deepEqual(rawPage(conjunctive, [alpha, beta], 10), oracleAnd, 'AND global BM25');

    assert.equal(baseMatches(disjunctive), 117, 'Cutoff control needs more than 100 physical hits in one shard');
    const prematureCut = b.prepare(`SELECT id FROM (
      SELECT nodes.id FROM base.nodes_fts JOIN base.nodes ON nodes.rowid = nodes_fts.rowid
      WHERE nodes_fts MATCH ? ORDER BY bm25(nodes_fts, ${weights}), nodes.id LIMIT 100
    ) WHERE id NOT IN (SELECT node_id FROM main.mask_node)`).all(disjunctive).map(({ id }) => id);
    assert.equal(prematureCut.length, 99);
    assert(!prematureCut.includes('tie165'));
    const correctCut = readSharedFtsPage(b, disjunctive, [quartz, amber],
      { limit: 100, offset: 0, where: " AND nodes.file_path LIKE 'base/%'" });
    assert.equal(correctCut.length, 100);
    assert.equal(correctCut[99].id, 'tie165', 'Masking must precede the candidate cutoff');
    const oracleOr = rawOracle(disjunctive);
    assert.equal(oracleOr.length, 185);
    assert.equal(oracleOr[99].score, oracleOr[100].score, 'Search fixture has no tie across the 100-candidate cutoff');
    assert.equal(oracleOr.filter((row) => row.id === 'aMaskedCutoff').length, 0);
    assert.deepEqual(rawPage(disjunctive, [quartz, amber], 200), oracleOr, 'unpaginated OR IDs/order/exact BM25');
    assert.deepEqual(rawPage(disjunctive, [quartz, amber], 5, 98), oracleOr.slice(98, 103), 'global raw page across cutoff tie');
    const manyPhrases = Array(1025).fill(quartz);
    const manyOr = manyPhrases.join(' OR ');
    const manyOracle = rawOracle(manyOr);
    assert(manyOracle.length > 100, 'Long query control must exercise the scorer');
    assert.deepEqual(rawPage(manyOr, manyPhrases, 5), manyOracle.slice(0, 5), 'Query beyond the SQL function argument limit');

    const freshSearch = new QueryBuilder(a);
    const sharedSearch = new QueryBuilder(b);
    const check = (query, options, expectedCount) => {
      const expected = freshSearch.searchNodes(query, options);
      assert.equal(expected.length, expectedCount, `${query}: oracle count`);
      const actual = sharedSearch.searchNodes(query, options);
      assert.deepEqual(actual, expected, `${query}: production score/order with ${JSON.stringify(options)}`);
      return actual;
    };
    for (const [limit, offset, count] of [[200, 0, 185], [16, 0, 16], [5, 98, 5], [10, 180, 5]]) {
      check('quartz amber', { limit, offset, indexedTextOnly: true }, count);
    }
    assert.deepEqual(ids(check('quartz amber path:base/', { limit: 1, indexedTextOnly: true }, 1)), ['tie165']);
    const filtered = check('quartz amber path:overlay/ kind:function', { limit: 8, offset: 13, indexedTextOnly: true }, 8);
    assert(filtered.every(({ node }) => node.filePath.startsWith('overlay/') && node.kind === 'function'));
    const unicodePage = check('quartz amber path:overlay/élite/ kind:function',
      { limit: 4, offset: 7, indexedTextOnly: true }, 4);
    assert.deepEqual(ids(unicodePage), ['tie029', 'tie033', 'tie037', 'tie041']);
    const wrongKindPage = check('quartz amber path:overlay/élite/',
      { limit: 4, offset: 7, indexedTextOnly: true }, 4);
    assert.deepEqual(ids(wrongKindPage), ['tie025', 'tie029', 'tie033', 'tie037']);
    const undecidedPaths = readSharedFtsPage(b, disjunctive, [quartz, amber],
      { limit: 4, offset: 7, where: " AND nodes.kind = 'function' AND nodes.file_path GLOB '*[^ -~]*'" });
    assert.deepEqual(undecidedPaths.map(({ id }) => id), ['tie025', 'tie029', 'tie033', 'tie037']);
    assert.deepEqual(ids(check('cafe', { indexedTextOnly: true }, 1)), ['aAccent']);
    assert.deepEqual(ids(check('needle', {}, 1)), ['aFallback']);
    assert.deepEqual(ids(check('findInternelNeedle', {}, 1)), ['aFallback']);
    assert.deepEqual(ids(check('alphaold', { indexedTextOnly: true }, 0)), []);
    const names = ['alphaold', 'amberw'];
    assert.deepEqual(freshSearch.getUnseenNames(names), ['alphaold']);
    assert.deepEqual(sharedSearch.getUnseenNames(names), ['alphaold']);
    const diagnostics = { matched: ['amberw'], unmatched: ['alphaold'], candidates: ['amberwood'], limited: false };
    assert.deepEqual(freshSearch.getExploreMissDiagnostics(names.join(' ')), diagnostics);
    assert.deepEqual(sharedSearch.getExploreMissDiagnostics(names.join(' ')), diagnostics);
    for (const [query, owner] of [['baseMember', 'aMemberOwner'], ['overlayMember', 'zMemberOwner']]) {
      const [hit] = check(query, { listedMembers: true }, 1);
      assert.equal(hit.node.kind, 'field');
      assert(hit.node.id.endsWith(`@${owner}`));
    }
    const memberNames = check('member', { listedMembers: true }, 2).map(({ node }) => [node.name, node.id]);
    assert.deepEqual(memberNames.map(([name, id]) => [name, id.slice(id.indexOf('@') + 1)]).sort(),
      [['baseMember', 'aMemberOwner'], ['overlayMember', 'zMemberOwner']]);
    assert(b.prepare(`SELECT 1 FROM base.object_members_fts WHERE object_members_fts MATCH 'hidden'`).get());
    assert.deepEqual(ids(check('hiddenMember', { listedMembers: true }, 0)), []);
    const [baseMemberId, overlayMemberId] = [
      b.prepare("SELECT id FROM base.object_members WHERE owner = 'aMemberOwner'").get().id,
      b.prepare("SELECT id FROM main.object_members WHERE owner = 'zMemberOwner'").get().id,
    ];
    assert.equal(baseMemberId, overlayMemberId, 'Both visible owners must exercise the same local list ID in one search');
    console.log('Sealed full-text fixture: combined phrase statistics, exact scores, cutoff tie, paging, filters and masked members');
  } finally {
    b.close();
    a.close();
  }
}
