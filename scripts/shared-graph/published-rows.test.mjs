import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isCheckFailure } from './check-failure.mjs';
import { checkSealedReceiptControls, comparePhaseSnapshots, compareRows, compareSealedReceipts } from './rows.mjs';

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

test('published edges accept physical gaps and reject a changed payload sequence', t => {
  const fresh = openFixture(t), published = openFixture(t);
  for (const db of [fresh, published]) db.exec("INSERT INTO edges (source, target, kind) VALUES ('b', 'a', 'calls')");
  published.exec('UPDATE edges SET id = -id');
  assert.equal(compare(fresh, published, 'equivalent signed edge IDs').edges, 2);
  fresh.exec('UPDATE edges SET id = id * 10');
  assert.equal(compare(fresh, published, 'renumbered fresh edge sequence').edges, 2);
  published.exec("UPDATE edges SET id = -3 WHERE source = 'b'");
  assert.equal(compare(fresh, published, 'same edge sequence with different IDs').edges, 2);
  published.exec("UPDATE edges SET id = -2 WHERE source = 'a'; UPDATE edges SET id = -1 WHERE source = 'b'");
  assert.throws(() => compare(fresh, published, 'reversed edge order'), mismatch('rows.edge-order', 'edges'));
});

test('published order uses logical positions independently of physical edge and reference IDs', t => {
  const fresh = openFixture(t), published = openFixture(t);
  for (const db of [fresh, published]) db.exec("INSERT INTO edges (source, target, kind) VALUES ('b', 'a', 'calls')");
  published.exec(`
    UPDATE edges SET id = 300 - id;
    UPDATE unresolved_refs SET id = 400 - id;
    CREATE VIEW logical_edge_order AS SELECT id, 300 - id AS ordinal FROM edges;
    CREATE VIEW logical_reference_order AS SELECT id, 400 - id AS ordinal FROM unresolved_refs;
  `);
  assert.equal(compare(fresh, published, 'physical IDs reversed').edges, 2);
  published.exec(`
    DROP VIEW logical_reference_order;
    CREATE VIEW logical_reference_order AS SELECT id, id - 397 AS ordinal FROM unresolved_refs;
  `);
  assert.throws(() => compare(fresh, published, 'logical references reversed'), mismatch('rows.unresolved-order', 'unresolved_refs'));
  published.exec(`
    DROP VIEW logical_reference_order;
    CREATE VIEW logical_reference_order AS SELECT id, 400 - id AS ordinal FROM unresolved_refs WHERE file_path = 'a.py';
  `);
  assert.throws(() => compare(fresh, published, 'logical position missing'), mismatch('rows.unresolved-order', 'unresolved_refs'));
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

test('an indexed node document without a backing node cannot silently enter the scoring corpus', t => {
  const fresh = openFixture(t), changed = openFixture(t);
  assert.equal(compare(fresh, changed, 'same scores').nodes_fts, 6);
  changed.exec("INSERT INTO nodes_fts (rowid, id, name, qualified_name) VALUES (99, 'ghost', 'held', 'held')");
  const hits = "SELECT count(*) AS n FROM nodes_fts WHERE nodes_fts MATCH 'held'";
  assert.equal(fresh.prepare(hits).get().n, 1);
  assert.equal(changed.prepare(hits).get().n, 2);
  assert.throws(() => compare(fresh, changed, 'orphan posting'), mismatch('rows.search-index', 'nodes_fts'));
});

test('phase comparison detects the planted posting deletion and accepts restored checkpoints', t => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-parity-phases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const expected = join(root, 'fresh'), actual = join(root, 'replay');
  for (const dir of [expected, actual]) {
    mkdirSync(dir);
    const db = openFixture(t);
    const snapshot = phase => db.prepare('VACUUM INTO ?').run(join(dir, phase));
    snapshot('0-raw.db');
    snapshot('1-post-extract.db');
    db.exec('UPDATE edges SET line = 2, col = 11; DELETE FROM unresolved_refs WHERE id = 1');
    snapshot('2-resolve-and-link.db');
    snapshot('3-final.db');
  }
  assert.doesNotThrow(() => comparePhaseSnapshots(expected, actual));
});

test('published node parity preserves nested JSON property order while ignoring JSON whitespace', t => {
  const fresh = openFixture(t), changed = openFixture(t);
  const write = (db, json) => db.prepare("UPDATE nodes SET type_parameters = ? WHERE id = 'a'").run(json);
  write(fresh, '[{"name":"Item","constraint":{"first":1,"second":2}}]');
  write(changed, '[ { "name": "Item", "constraint": { "first": 1, "second": 2 } } ]');
  assert.equal(compare(fresh, changed, 'same parsed JSON bytes').nodes, 2);
  write(changed, '[{"name":"Item","constraint":{"second":2,"first":1}}]');
  assert.throws(() => compare(fresh, changed, 'different nested JSON bytes'), mismatch('rows.payload', 'nodes'));
});

for (const [label, lines, names] of [
  ['member line changed', '1 b 1 1', 'first { needle.Member } second { other }'],
  ['member holder changed', '1 9 1 1', 'first { other } second { needle.Member }'],
]) {
  test(`published rows reject a ${label} with the same indexed terms`, t => {
    const fresh = openFixture(t), changed = openFixture(t);
    for (const db of [fresh, changed]) {
      db.exec(`DELETE FROM object_members;
        INSERT INTO object_members VALUES (6, 'b', '1 9 1 1', 'first { needle.Member } second { other }')`);
    }
    const matches = "SELECT rowid FROM object_members_fts WHERE object_members_fts MATCH 'needle AND member'";
    assert(fresh.prepare(matches).get());
    assert.equal(compare(fresh, changed, 'identical member list').unresolved_refs, 2);
    changed.prepare('UPDATE object_members SET lines = ?, names = ? WHERE owner = ?').run(lines, names, 'b');
    assert.deepEqual(changed.prepare(matches).all(), fresh.prepare(matches).all());
    assert.throws(() => compare(fresh, changed, label), mismatch('rows.search-index', 'object_members'));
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

test('sealed receipt parity rejects a changed extraction input digest while raw signatures agree', t => {
  const fresh = sealedFixture(t), published = sealedFixture(t);
  const compareReceipts = () => compareSealedReceipts(fresh.db, published.db,
    [fresh.manifest, published.manifest], 'manifest extraction input parity');
  assert.doesNotThrow(compareReceipts);
  published.manifest.extractionInputs[0][1] = 'c'.repeat(64);
  assert.equal(compareRows(fresh.db, published.db, 'main', 'manifest-only change').files, 2);
  assert.throws(compareReceipts, mismatch('rows.sealed-receipts', 'extractionInputs'));
  published.manifest.extractionInputs[0][1] = fresh.manifest.extractionInputs[0][1];
  assert.equal(compareReceipts().extractionInputs, 2);
});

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

test('sealed receipt parity compares derived memberships without a reference occurrence', t => {
  const fresh = sealedFixture(t), published = sealedFixture(t);
  const compare = () => compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest],
    'derived memberships');
  for (const { db } of [fresh, published]) db.exec(`
    INSERT INTO resolution_dependency_posting VALUES
      ('derived-lookup', '5:final7:emitter7:channel1:x1:a', 0, 1),
      ('derived-partition', '5:final7:emitter1:a7:channel1:x', 0, 1);
  `);
  const counts = compare();
  assert.equal(counts.resolution_dependency_posting, 2);
  assert.equal(counts['resolution_dependency_posting (producer 0 or pseudo-producer)'], 2);
  published.db.exec("DELETE FROM resolution_dependency_posting WHERE kind = 'derived-partition'");
  assert.throws(compare, mismatch('rows.sealed-receipts', 'resolution_dependency_posting'));
  published.db.exec(`INSERT INTO resolution_dependency_posting VALUES
    ('derived-partition', '5:final7:emitter1:a7:channel1:x', 1, 1);`);
  assert.throws(compare, mismatch('rows.sealed-receipts', 'resolution_dependency_posting'));
});

const unit = '\x1f';
const operation = JSON.stringify(['kind', 'config.json', 'resolver']);
const lookup = JSON.stringify(['supertype', 'b']);
const contender = (producer, target = 'a') =>
  `${lookup}${unit}c${JSON.stringify([producer, 'b', target, 'extends', 1, 0])}`;
const producerless = 'resolution_dependency_posting (producer 0 or pseudo-producer)';

// Producer 0 marks a posting that no reference occurrence owns: a derived
// membership (ruling 138), the hierarchy-visibility format marker and a
// prerequisite contender (ruling 142), and a resolver input operation read
// outside any reference. A reader of a hierarchy key keeps its producer.
function producerlessFixture(t) {
  const fixture = sealedFixture(t);
  const put = fixture.db.prepare('INSERT INTO resolution_dependency_posting VALUES (?, ?, ?, ?)');
  for (const row of [
    ['input-operation', operation, 0, 0],
    ['hierarchy-visibility', '1', 0, 0],
    ['hierarchy-visibility', contender(1), 0, 0],
    ['hierarchy-visibility', `${lookup}${unit}r`, 2, 0],
  ]) put.run(...row);
  return fixture;
}

const compareProducerless = (fresh, published, label) =>
  compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest], label);

const rejects = pattern => error =>
  mismatch('rows.sealed-receipts', 'resolution_dependency_posting')(error) && pattern.test(error.message);

test('sealed receipt parity compares producer-0 input-operation and hierarchy-visibility postings', t => {
  const fresh = producerlessFixture(t), published = producerlessFixture(t);
  const counts = compareProducerless(fresh, published, 'producer-0 postings');
  assert.equal(counts.resolution_dependency_posting, 3);
  assert.equal(counts[producerless], 3);
});

// The harness plants each control in a file copy of one real base, which the
// harness keeps read-only.
function sealedFile(t, fixture) {
  const dir = mkdtempSync(join(tmpdir(), 'sealed-receipt-controls-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'base.db');
  fixture.db.prepare('VACUUM INTO ?').run(path);
  chmodSync(path, 0o444);
  return { dir, path };
}

test('sealed receipt controls each fail the comparison of two bases with producer-0 postings', t => {
  const fresh = producerlessFixture(t), published = producerlessFixture(t);
  const { dir, path } = sealedFile(t, published);
  assert.deepEqual(checkSealedReceiptControls(fresh.db, path, [fresh.manifest, published.manifest], dir), [
    'planted producer-0 input-operation posting', 'changed producer-0 hierarchy-visibility marker',
    'planted pseudo-producer input-operation posting', 'planted unknown negative producer']);
});

test('sealed receipt controls refuse a copy that differs before any control', t => {
  const fresh = producerlessFixture(t), published = producerlessFixture(t);
  published.db.prepare(`INSERT INTO resolution_dependency_posting VALUES ('input-operation', ?, 0, 0)`)
    .run(JSON.stringify(['kind', 'other.json', 'resolver']));
  const { dir, path } = sealedFile(t, published);
  assert.throws(() => checkSealedReceiptControls(fresh.db, path, [fresh.manifest, published.manifest], dir),
    error => mismatch('rows.sealed-receipts', 'resolution_dependency_posting')(error) && error.detail.subject === undefined);
});

test('sealed receipt controls are UNKNOWN on a base without a hierarchy-visibility marker', t => {
  const fresh = sealedFixture(t), published = sealedFixture(t);
  const { dir, path } = sealedFile(t, published);
  assert.throws(() => checkSealedReceiptControls(fresh.db, path, [fresh.manifest, published.manifest], dir),
    /^AssertionError.*UNKNOWN: changed producer-0 hierarchy-visibility marker control did not change exactly one row/s);
});

for (const [label, change] of [
  ['changed input-operation key', db => db.exec(`UPDATE resolution_dependency_posting SET key = key || ' '
    WHERE kind = 'input-operation' AND producer = 0`)],
  ['missing input-operation posting', db => db.exec(`DELETE FROM resolution_dependency_posting
    WHERE kind = 'input-operation' AND producer = 0`)],
  ['planted input-operation posting', db => db.prepare(`INSERT INTO resolution_dependency_posting VALUES
    ('input-operation', ?, 0, 0)`).run(JSON.stringify(['kind', 'other.json', 'resolver']))],
  ['changed hierarchy-visibility marker', db => db.exec(`UPDATE resolution_dependency_posting SET empty = 1
    WHERE kind = 'hierarchy-visibility' AND key = '1'`)],
  ['missing hierarchy-visibility contender', db => db.prepare(`DELETE FROM resolution_dependency_posting
    WHERE kind = 'hierarchy-visibility' AND key = ?`).run(contender(1))],
  ['hierarchy-visibility contender of another occurrence', db => db.prepare(`UPDATE resolution_dependency_posting
    SET key = ? WHERE kind = 'hierarchy-visibility' AND key = ?`).run(contender(2), contender(1))],
  ['hierarchy-visibility contender with another target', db => db.prepare(`UPDATE resolution_dependency_posting
    SET key = ? WHERE kind = 'hierarchy-visibility' AND key = ?`).run(contender(1, 'b'), contender(1))],
]) {
  test(`sealed receipt parity rejects a ${label} in one base`, t => {
    const fresh = producerlessFixture(t), published = producerlessFixture(t);
    assert.equal(compareProducerless(fresh, published, label)[producerless], 3);
    change(published.db);
    assert.throws(() => compareProducerless(fresh, published, label), rejects(/payload mismatch/));
  });
}

test('sealed receipt parity follows a hierarchy-visibility contender across a change of physical reference IDs', t => {
  const fresh = producerlessFixture(t), published = producerlessFixture(t);
  published.db.prepare(`UPDATE resolution_dependency_posting SET key = ?
    WHERE kind = 'hierarchy-visibility' AND key = ?`).run(contender(101), contender(1));
  published.db.exec(`
    UPDATE raw_unresolved_refs SET id = id + 100;
    UPDATE resolution_dependency_posting SET producer = producer + 100 WHERE producer > 0;
  `);
  const counts = compareProducerless(fresh, published, 'renumbered contender producers');
  assert.equal(counts.resolution_dependency_posting, 3);
  assert.equal(counts[producerless], 3);
});

for (const [label, row, pattern] of [
  ['negative producer outside the pseudo-producers', ['input-operation', operation, -5, 0], /invalid producer/],
  ['negative producer of a reference posting', ['name', 'missing_new', -1, 1], /invalid producer/],
  ['reference posting without a producer', ['name', 'missing_new', 0, 1], /invalid producer/],
  ['hierarchy-visibility reader without a producer', ['hierarchy-visibility', `${lookup}${unit}d`, 0, 0], /invalid producer/],
  ['hierarchy-visibility contender with a producer', ['hierarchy-visibility', contender(2), 2, 0], /invalid producer/],
  ['hierarchy-visibility marker with a producer', ['hierarchy-visibility', '1', 1, 0], /invalid producer/],
  ['malformed hierarchy-visibility contender', ['hierarchy-visibility', `${lookup}${unit}c[`, 0, 0], /invalid producer/],
  ['derived membership with a producer', ['derived-lookup', '5:final7:emitter7:channel1:x1:a', 1, 1], /invalid producer/],
  ['hierarchy-visibility contender of no occurrence', ['hierarchy-visibility', contender(99), 0, 0], /no input occurrence/],
]) {
  test(`sealed receipt parity rejects a ${label} in both bases`, t => {
    const fresh = producerlessFixture(t), published = producerlessFixture(t);
    for (const { db } of [fresh, published]) {
      db.prepare('INSERT INTO resolution_dependency_posting VALUES (?, ?, ?, ?)').run(...row);
    }
    assert.throws(() => compareProducerless(fresh, published, label), rejects(pattern));
  });
}

// The keyed route proves some resolver input reads itself, with no reference
// occurrence, and posts them under a pseudo-producer
// (src/shared/resolution-dependencies.ts): -1 framework detection, -2 go.mod
// layout, -3 synthesis inputs, -4 the Python root set. Only input-operation
// postings carry one, and one operation may also be read unowned (producer 0).
const pseudoProducers = [-1, -2, -3, -4];
const pseudoOperation = producer => JSON.stringify(['readText', `pseudo${-producer}.json`, 'resolver']);

function pseudoProducerFixture(t) {
  const fixture = producerlessFixture(t);
  const put = fixture.db.prepare(`INSERT INTO resolution_dependency_posting VALUES ('input-operation', ?, ?, 0)`);
  for (const producer of pseudoProducers) put.run(pseudoOperation(producer), producer);
  put.run(operation, -1);
  return fixture;
}

const changeOne = (db, sql, ...args) => assert.equal(db.prepare(sql).run(...args).changes, 1, sql);

test('sealed receipt parity accepts and compares input-operation postings under each pseudo-producer', t => {
  const fresh = pseudoProducerFixture(t), published = pseudoProducerFixture(t);
  const counts = compareProducerless(fresh, published, 'pseudo-producer postings');
  assert.equal(counts.resolution_dependency_posting, 3);
  assert.equal(counts[producerless], 3 + pseudoProducers.length + 1);
});

for (const [label, change] of [
  ['planted pseudo-producer posting', db => changeOne(db, `INSERT INTO resolution_dependency_posting VALUES
    ('input-operation', ?, -1, 0)`, JSON.stringify(['readText', 'planted.json', 'resolver']))],
  ['missing pseudo-producer posting', db => changeOne(db, `DELETE FROM resolution_dependency_posting
    WHERE kind = 'input-operation' AND producer = -3`)],
  ['changed pseudo-producer posting key', db => changeOne(db, `UPDATE resolution_dependency_posting SET key = ?
    WHERE kind = 'input-operation' AND key = ? AND producer = -1`, pseudoOperation(-5), pseudoOperation(-1))],
  ['pseudo-producer posting marked empty', db => changeOne(db, `UPDATE resolution_dependency_posting SET empty = 1
    WHERE kind = 'input-operation' AND key = ? AND producer = -1`, pseudoOperation(-1))],
  ['posting moved to another pseudo-producer', db => changeOne(db, `UPDATE resolution_dependency_posting SET producer = -2
    WHERE kind = 'input-operation' AND key = ? AND producer = -1`, pseudoOperation(-1))],
  ['pseudo-producer posting read unowned instead', db => changeOne(db, `UPDATE resolution_dependency_posting SET producer = 0
    WHERE kind = 'input-operation' AND key = ? AND producer = -4`, pseudoOperation(-4))],
]) {
  test(`sealed receipt parity rejects a ${label} in one base as a payload mismatch`, t => {
    const fresh = pseudoProducerFixture(t), published = pseudoProducerFixture(t);
    change(published.db);
    assert.throws(() => compareProducerless(fresh, published, label),
      error => rejects(/payload mismatch/)(error) && error.detail.subject === undefined);
  });
}

// One operation read under producer 0 and two pseudo-producers: the merge must
// pair the rows by producer, so a one-sided row is counted once.
test('sealed receipt parity counts each one-sided posting of an operation read under several producers', t => {
  const fresh = pseudoProducerFixture(t), published = pseudoProducerFixture(t);
  for (const { db } of [fresh, published]) {
    changeOne(db, `INSERT INTO resolution_dependency_posting VALUES ('input-operation', ?, -3, 0)`, operation);
  }
  const compare = label => () => compareProducerless(fresh, published, label);
  changeOne(published.db, `DELETE FROM resolution_dependency_posting
    WHERE kind = 'input-operation' AND key = ? AND producer = -1`, operation);
  assert.throws(compare('deleted middle producer'), rejects(/: 1 expected-only, 0 actual-only$/));
  changeOne(published.db, `INSERT INTO resolution_dependency_posting VALUES ('input-operation', ?, -2, 0)`, operation);
  assert.throws(compare('replaced middle producer'), rejects(/: 1 expected-only, 1 actual-only$/));
});

for (const [label, row] of [
  ['pseudo-producer -1 on a reference posting', ['name', 'missing_held', -1, 1]],
  ['pseudo-producer -2 on a derived membership', ['derived-lookup', '5:final7:emitter7:channel1:x1:a', -2, 1]],
  ['pseudo-producer -3 on a hierarchy-visibility reader', ['hierarchy-visibility', `${lookup}${unit}d`, -3, 0]],
  ['pseudo-producer -4 on a node posting', ['node', 'a', -4, 0]],
  ['fractional negative producer of an input operation', ['input-operation', pseudoOperation(-1), -1.5, 0]],
]) {
  test(`sealed receipt parity rejects a ${label} in one base as an invalid producer`, t => {
    const fresh = pseudoProducerFixture(t), published = pseudoProducerFixture(t);
    published.db.prepare('INSERT INTO resolution_dependency_posting VALUES (?, ?, ?, ?)').run(...row);
    assert.throws(() => compareProducerless(fresh, published, label),
      error => rejects(/invalid producer/)(error) && error.detail.subject === 'producer');
  });
}

test('sealed receipt controls each fail the comparison of two bases with pseudo-producer postings', t => {
  const fresh = pseudoProducerFixture(t), published = pseudoProducerFixture(t);
  const { dir, path } = sealedFile(t, published);
  assert.deepEqual(checkSealedReceiptControls(fresh.db, path, [fresh.manifest, published.manifest], dir), [
    'planted producer-0 input-operation posting', 'changed producer-0 hierarchy-visibility marker',
    'planted pseudo-producer input-operation posting', 'planted unknown negative producer']);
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

function openAttachedFixture(t) {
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
  return { fresh, published };
}

test('a missing shard population is unknown even when the union matches the fresh index', t => {
  const { fresh, published } = openAttachedFixture(t);
  const compareShards = options => compareRows(fresh, published, 'temp', 'empty base source', { published: true, ...options });
  assert(compareShards().nodes_fts > 0);
  assert.throws(() => compareShards({ requireSearchPopulation: true }), /UNKNOWN: .*base\.nodes_fts enumerated zero visible rows/);
});

test('the full fixture identifies a proven empty shard and refuses zero postings with backing rows', t => {
  const { fresh, published } = openAttachedFixture(t);
  const compareShards = () => compareRows(fresh, published, 'temp', 'empty base source',
    { published: true, requireSearchPopulation: 'verify-empty' });
  assert.deepEqual(compareShards().searchEmptyByShard, {
    nodes_fts: ['base'], object_members_fts: ['base'], object_members: ['base'], name_segment_vocab: ['base'],
  });
  published.exec("INSERT INTO base.nodes SELECT rowid, * FROM main.nodes WHERE id = 'b'");
  assert.throws(compareShards, /UNKNOWN: .*base\.nodes_fts enumerated zero visible rows/);
});

test('the full fixture reports an unread vocabulary population even when both enumerations are empty', t => {
  const { fresh, published } = openAttachedFixture(t);
  const compareShards = () => compareRows(fresh, published, 'temp', 'full vocabulary',
    { published: true, requireSearchPopulation: 'verify-empty' });
  assert.equal(compareShards().name_segment_vocab, 2);
  for (const db of [fresh, published]) {
    db.exec("UPDATE main.name_segment_vocab SET name = name || '-outside-the-reader-scope'");
    assert.equal(db.prepare('SELECT count(*) AS n FROM main.name_segment_vocab').get().n, 2);
  }
  assert.throws(compareShards, /UNKNOWN: full vocabulary: fresh\.name_segment_vocab enumerated zero visible rows/);
  fresh.exec('DROP TABLE main.name_segment_vocab');
  assert.throws(compareShards, /UNKNOWN: main\.name_segment_vocab has no schema/);
});

test('a duplicated vocabulary row does not excuse a reader view that drops its base source', t => {
  const { fresh, published } = openAttachedFixture(t);
  for (const db of [fresh, published]) {
    db.exec("INSERT INTO main.object_members (id, owner, lines, names) VALUES (7, 'a', '1', 'other')");
  }
  const nodeColumns = published.prepare('PRAGMA main.table_info(nodes)').all().map(({ name }) => `"${name}"`);
  published.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO base.nodes SELECT rowid, * FROM main.nodes WHERE id = 'b';
    INSERT INTO base.nodes_fts(rowid, id, name, qualified_name, docstring, signature)
      SELECT rowid, id, name, qualified_name, docstring, signature FROM base.nodes;
    INSERT INTO base.object_members SELECT * FROM main.object_members WHERE owner = 'b';
    INSERT INTO base.object_members_fts(rowid, names) SELECT id, names FROM base.object_members;
    DELETE FROM main.object_members WHERE owner = 'b';
    DELETE FROM main.nodes WHERE id = 'b';
    PRAGMA foreign_keys = ON;
    DROP VIEW temp.nodes;
    CREATE TEMP VIEW nodes AS SELECT * FROM main.nodes UNION ALL SELECT ${nodeColumns.join(', ')} FROM base.nodes;
    INSERT INTO base.name_segment_vocab VALUES ('held', 'held');
  `);
  const compareShards = () => compareRows(fresh, published, 'temp', 'duplicated vocabulary',
    { published: true, requireSearchPopulation: true });
  assert.equal(compareShards().name_segment_vocab, 2);
  published.exec('DROP VIEW temp.name_segment_vocab; CREATE TEMP VIEW name_segment_vocab AS SELECT * FROM main.name_segment_vocab');
  assert.throws(compareShards, mismatch('rows.search-index', 'name_segment_vocab'));
});
