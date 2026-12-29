import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isCheckFailure } from './check-failure.mjs';
import { compareRows, compareSealedReceipts } from './rows.mjs';

const schema = readFileSync(new URL('../../src/db/schema.sql', import.meta.url), 'utf8');

function openFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.exec(`
    INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at) VALUES
      ('a.py', 'hash-a', 'python', 42, 0, 0), ('b.py', 'hash-b', 'python', 42, 0, 0);
    INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
      start_line, end_line, start_column, end_column, updated_at) VALUES
      ('a', 'function', 'new', 'new', 'a.py', 'python', 1, 2, 0, 4, 0),
      ('b', 'function', 'held', 'held', 'b.py', 'python', 1, 2, 0, 4, 0);
    INSERT INTO edges (source, target, kind) VALUES ('a', 'b', 'calls');
    INSERT INTO unresolved_refs (id, from_node_id, reference_name, reference_kind, line, col,
      file_path, language, status) VALUES
      (1, 'a', 'missing_new', 'calls', 2, 11, 'a.py', 'python', 'failed'),
      (2, 'b', 'missing_held', 'calls', 2, 11, 'b.py', 'python', 'failed');
    INSERT INTO object_members (id, owner, lines, names) VALUES (6, 'b', 'member', 'member');
    INSERT INTO name_segment_vocab VALUES ('new', 'new'), ('held', 'held');
  `);
  return db;
}

function compare(expected, actual, label) {
  return compareRows(expected, actual, 'main', label, { published: true });
}

function mismatch(check, table) {
  return error => isCheckFailure(error, 'ROW_MISMATCH') && error.check === check && error.detail.table === table;
}

test('published rows reject the a.py and b.py ordinal tie with identical reference payloads', t => {
  const fresh = openFixture(t), reopened = openFixture(t);
  assert.equal(compare(fresh, reopened, 'identical ordinals').unresolved_refs, 2);
  reopened.exec("UPDATE unresolved_refs SET id = -2 WHERE file_path = 'b.py'");
  assert.equal(compare(fresh, reopened, 'equivalent signed identities').unresolved_refs, 2);
  reopened.exec("UPDATE unresolved_refs SET id = -1 WHERE file_path = 'b.py'");
  assert.deepEqual(reopened.prepare('SELECT id FROM unresolved_refs ORDER BY file_path').all().map(row => row.id), [1, -1]);
  assert.throws(() => compare(fresh, reopened, 'reopened tie'), mismatch('rows.unresolved-order', 'unresolved_refs'));
});

test('published rows reject a changed reference sequence without a tie', t => {
  const fresh = openFixture(t), changed = openFixture(t);
  changed.exec("UPDATE unresolved_refs SET id = -2 WHERE file_path = 'a.py'; UPDATE unresolved_refs SET id = -1 WHERE file_path = 'b.py'");
  assert.throws(() => compare(fresh, changed, 'references reversed'), mismatch('rows.unresolved-order', 'unresolved_refs'));
});

for (const [table, edit, match] of [
  ['nodes_fts', `INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
    SELECT 'delete', rowid, id, name, qualified_name, docstring, signature FROM nodes WHERE id = 'a'`,
   "SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH 'new'"],
  ['object_members_fts', "INSERT INTO object_members_fts(object_members_fts, rowid, names) VALUES ('delete', 6, 'member')",
   "SELECT rowid FROM object_members_fts WHERE object_members_fts MATCH 'member'"],
  ['name_segment_vocab', "DELETE FROM name_segment_vocab WHERE name = 'held'",
   "SELECT name FROM name_segment_vocab WHERE name = 'held'"],
]) {
  test(`published rows reject a missing ${table} entry`, t => {
    const fresh = openFixture(t), changed = openFixture(t);
    assert(fresh.prepare(match).get(), `${table} control has no target`);
    assert.equal(compare(fresh, changed, `${table} identical`).unresolved_refs, 2);
    changed.exec(edit);
    assert.equal(changed.prepare(match).get(), undefined);
    assert.throws(() => compare(fresh, changed, `${table} entry removed`), mismatch('rows.search-index', table));
  });
}

function sealedFixture(t) {
  const db = openFixture(t);
  db.exec(`
    CREATE TABLE raw_extraction_context (path TEXT PRIMARY KEY, signature TEXT NOT NULL);
    INSERT INTO raw_extraction_context VALUES ('a.py', '["python-a"]'), ('b.py', '["python-b"]');
    CREATE TABLE raw_unresolved_refs AS SELECT * FROM unresolved_refs;
    UPDATE raw_unresolved_refs SET status = 'pending';
    CREATE UNIQUE INDEX raw_reference_id ON raw_unresolved_refs(id);
    CREATE TABLE resolution_post_extract_refs AS SELECT * FROM unresolved_refs WHERE 0;
    CREATE UNIQUE INDEX post_extract_reference_id ON resolution_post_extract_refs(id);
    CREATE TABLE resolution_post_extract_removed (id INTEGER PRIMARY KEY);
    CREATE TABLE resolution_dependency_seal (version INTEGER PRIMARY KEY);
    INSERT INTO resolution_dependency_seal VALUES (1);
    CREATE TABLE resolution_dependency_posting (kind TEXT, key TEXT, producer INTEGER, empty INTEGER,
      PRIMARY KEY (kind, key, producer)) WITHOUT ROWID;
    INSERT INTO resolution_dependency_posting VALUES ('name', 'missing_new', 1, 1), ('name', 'missing_held', 2, 1);
  `);
  const manifest = {
    extractionInputs: [['a.py', 'a'.repeat(64)], ['b.py', 'b'.repeat(64)]],
    resolutionInputs: [{ op: { op: 'readText', path: 'config.json', profile: 'resolver' }, digest: 'a'.repeat(64) }],
  };
  return { db, manifest };
}

for (const [table, change] of [
  ['resolutionInputs', fixture => { fixture.manifest.resolutionInputs[0].digest = 'b'.repeat(64); }],
  ['raw_extraction_context', fixture => {
    fixture.db.exec(`UPDATE raw_extraction_context SET signature = '["changed"]' WHERE path = 'a.py'`);
  }],
  ['resolution_dependency_posting', fixture => {
    fixture.db.exec("UPDATE resolution_dependency_posting SET producer = 2 WHERE key = 'missing_new'");
  }],
]) {
  test(`sealed receipt parity finds a difference in ${table} with identical graph rows`, t => {
    const fresh = sealedFixture(t), published = sealedFixture(t);
    const compareReceipts = () => compareSealedReceipts(fresh.db, published.db,
      [fresh.manifest, published.manifest], `${table} parity`);
    assert.equal(compareReceipts()[table], table === 'resolutionInputs' ? 1 : 2);
    change(published);
    assert.equal(compareRows(fresh.db, published.db, 'main', `${table} graph rows`).files, 2);
    assert.throws(compareReceipts, mismatch('rows.sealed-receipts', table));
  });
}

test('sealed receipt parity follows a producer across a change of physical reference IDs', t => {
  const fresh = sealedFixture(t), published = sealedFixture(t);
  published.db.exec(`
    UPDATE raw_unresolved_refs SET id = id + 100;
    UPDATE resolution_dependency_posting SET producer = producer + 100;
  `);
  const counts = compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest],
    'renumbered reference producers');
  assert.equal(counts.resolution_dependency_posting, 2);
});

test('sealed receipt parity distinguishes empty from unread dependency evidence', t => {
  const fresh = sealedFixture(t), published = sealedFixture(t);
  for (const { db } of [fresh, published]) {
    db.exec('DELETE FROM resolution_dependency_posting;');
  }
  const compare = () => compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest],
    'empty dependency postings');
  assert.throws(compare, /UNKNOWN: .*enumerated no resolution_dependency_posting rows/);
  for (const { db } of [fresh, published]) db.exec('DELETE FROM raw_unresolved_refs;');
  assert.equal(compare().resolution_dependency_posting, 0);
  published.db.exec('DELETE FROM resolution_dependency_seal');
  assert.throws(compare, /UNKNOWN: .*no sealed dependency postings/);
  published.db.exec('INSERT INTO resolution_dependency_seal VALUES (1); DROP TABLE resolution_dependency_posting;');
  assert.throws(compare, /UNKNOWN: main\.resolution_dependency_posting has no schema/);
});

test('a missing shard population is unknown even when the union matches the fresh index', t => {
  const fresh = openFixture(t), published = openFixture(t);
  published.exec(`
    ATTACH DATABASE ':memory:' AS base;
    CREATE TABLE base.nodes AS SELECT rowid, * FROM main.nodes WHERE 0;
    CREATE TABLE base.object_members AS SELECT * FROM main.object_members WHERE 0;
    CREATE TABLE base.name_segment_vocab AS SELECT * FROM main.name_segment_vocab WHERE 0;
    CREATE TABLE main.mask_node (node_id TEXT PRIMARY KEY);
    CREATE VIRTUAL TABLE base.nodes_fts USING fts5(id, name, qualified_name, docstring, signature);
    CREATE VIRTUAL TABLE base.object_members_fts USING fts5(names, detail=none);
    CREATE TEMP VIEW nodes AS SELECT * FROM main.nodes;
    CREATE TEMP VIEW files AS SELECT * FROM main.files;
    CREATE TEMP VIEW edges AS SELECT * FROM main.edges;
    CREATE TEMP VIEW unresolved_refs AS SELECT * FROM main.unresolved_refs;
    CREATE TEMP VIEW name_segment_vocab AS SELECT * FROM main.name_segment_vocab UNION SELECT * FROM base.name_segment_vocab;
  `);
  const compareShards = options => compareRows(fresh, published, 'temp', 'empty base source', { published: true, ...options });
  assert(compareShards().nodes_fts > 0);
  assert.throws(() => compareShards({ requireSearchPopulation: true }), /UNKNOWN: .*base\.nodes_fts enumerated zero visible rows/);
});
