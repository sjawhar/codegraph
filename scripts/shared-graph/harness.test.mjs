import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { fullScenario } from './fixtures.mjs';
import * as performanceChecks from './performance.mjs';
import { checkOrigins } from './rows.mjs';

test('its origin oracle detects an absent base parent without correlated scans', async () => {
  const { expectCheckFailure } = await import('./check-failure.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE baseNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE overlayNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE main.files(path TEXT PRIMARY KEY);
      CREATE TABLE main.edges(source TEXT,target TEXT);
      CREATE TABLE main.unresolved_refs(from_node_id TEXT,file_path TEXT);
      CREATE TEMP VIEW files AS SELECT * FROM main.files;
      CREATE TEMP VIEW edges AS SELECT * FROM main.edges;
      CREATE TEMP VIEW unresolved_refs AS SELECT * FROM main.unresolved_refs;
      CREATE TEMP VIEW nodes AS SELECT * FROM baseNodes UNION ALL SELECT * FROM overlayNodes;
      INSERT INTO main.files VALUES ('base.ts'), ('overlay.ts');
      INSERT INTO baseNodes VALUES ('a','base.ts');
      INSERT INTO overlayNodes VALUES ('b','overlay.ts');
      INSERT INTO main.edges VALUES ('b','a');
      INSERT INTO main.unresolved_refs VALUES ('b','overlay.ts');
    `);
    const plans = [];
    checkOrigins({ prepare(sql) {
      plans.push(...db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
      return db.prepare(sql);
    } }, 'temp', 'origin control');
    db.exec("UPDATE main.edges SET target = 'absent'");
    const failure = expectCheckFailure(() => checkOrigins(db, 'temp', 'origin control'),
      'ROW_MISMATCH', { check: 'rows.origins' });
    assert.deepEqual(failure.detail, { table: 'edges', subject: 'target' });
    assert(plans.length > 0);
    assert.deepEqual(plans.filter(line => line.includes('CORRELATED')), []);
  } finally { db.close(); }
});

// The project_metadata answers of a fresh index and of a shared overlay,
// compared as rows.mjs compares the two readers' getAllMetadata answers.
test('project_metadata: a key only one side carries is reported, whichever side carries it', async () => {
  const { expectCheckFailure } = await import('./check-failure.mjs');
  const rows = await import('./rows.mjs');
  const both = { index_state: 'complete' };
  for (const [fresh, published] of [[both, { ...both, fixture_one_sided: '1' }], [{ ...both, fixture_one_sided: '1' }, both]]) {
    const failure = expectCheckFailure(() => rows.compareProjectMetadata(fresh, published, 'one-sided control'),
      'ROW_MISMATCH', { check: 'rows.reader-answers' });
    assert.deepEqual(failure.detail, { table: 'project_metadata', subject: 'fixture_one_sided' });
  }
  rows.compareProjectMetadata(both, { ...both }, 'equal control');
});

test('project_metadata: a key no shared-mode read reads is not compared, and the same difference on a read key is', async () => {
  const { expectCheckFailure } = await import('./check-failure.mjs');
  const rows = await import('./rows.mjs');
  const unread = rows.UNREAD_SHARED_METADATA;
  assert(Array.isArray(unread) && unread.length > 0, 'UNKNOWN: rows.mjs names no project_metadata key that no shared-mode read reads');
  const read = 'index_state';
  assert(!unread.includes(read), `UNKNOWN: ${read} is listed as unread; this test needs a read key`);
  for (const key of unread) {
    const fresh = { [read]: 'complete', [key]: '{"flows":[],"written":[]}' };
    // A different raw value, absence on the published side, and absence on the fresh side.
    rows.compareProjectMetadata(fresh, { [read]: 'complete', [key]: '' }, `${key} differs`);
    rows.compareProjectMetadata(fresh, { [read]: 'complete' }, `${key} only fresh`);
    rows.compareProjectMetadata({ [read]: 'complete' }, { [read]: 'complete', [key]: '' }, `${key} only published`);
    // The same three differences on a read key are reported.
    for (const [want, got] of [[{ ...fresh, [read]: 'complete' }, { ...fresh, [read]: '' }],
      [fresh, { [key]: fresh[key] }], [{ [key]: fresh[key] }, fresh]]) {
      const failure = expectCheckFailure(() => rows.compareProjectMetadata(want, got, `${read} differs`),
        'ROW_MISMATCH', { check: 'rows.reader-answers' });
      assert.deepEqual(failure.detail, { table: 'project_metadata', subject: read });
    }
  }
});

test("project_metadata: an overlay-only key in the shared layer's own namespace is not compared; a fresh-index key there is", async () => {
  const { expectCheckFailure } = await import('./check-failure.mjs');
  const rows = await import('./rows.mjs');
  assert(rows.SHARED_LAYER_METADATA instanceof RegExp, "UNKNOWN: rows.mjs names no shared layer namespace");
  const both = { index_state: 'complete' };
  const bookkeeping = ['shared_fixture_generation', 'overlay_fixture_high_water_mark'];
  for (const key of bookkeeping) assert(rows.SHARED_LAYER_METADATA.test(key), `UNKNOWN: ${key} is outside the namespace`);
  rows.compareProjectMetadata(both, { ...both, ...Object.fromEntries(bookkeeping.map(key => [key, '1'])) }, 'bookkeeping control');
  for (const key of bookkeeping) {
    for (const published of [both, { ...both, [key]: '2' }]) {
      const failure = expectCheckFailure(() => rows.compareProjectMetadata({ ...both, [key]: '1' }, published, `fresh ${key}`),
        'ROW_MISMATCH', { check: 'rows.reader-answers' });
      assert.deepEqual(failure.detail, { table: 'project_metadata', subject: key });
    }
  }
});

test('sealed base group census distinguishes missing, empty, and reusable proof', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /UNKNOWN: sealed raw reference population/);
    db.exec(`CREATE TABLE raw_reference_file_counts (population INTEGER);
      INSERT INTO raw_reference_file_counts VALUES (3), (7);`);
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: null, groupReferences: null });
    db.exec('CREATE TABLE reference_group (population INTEGER)');
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: 0, groupReferences: 0 });
    db.exec('INSERT INTO reference_group VALUES (2), (3)');
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: 2, groupReferences: 5 });
    db.exec('INSERT INTO reference_group VALUES (6)');
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /sealed group population exceeds raw/);
  } finally { db.close(); }
});

// rows.mjs reports what it could not read as a typed UNKNOWN (b-F4). A
// CheckUnknown carries the check's name, a stable reason and a detail, so a
// caller tells it from a CheckFailure by its type and never by its message.
// Each case builds the input that leaves one check without the population it
// needs. The message keeps its `UNKNOWN: ` prefix for callers that still read it.
const rowsModule = fileURLToPath(new URL('./rows.mjs', import.meta.url));
const graphSchema = readFileSync(new URL('../../src/db/schema.sql', import.meta.url), 'utf8');

function rowsScratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function graphFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(graphSchema);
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

// A published reader with an empty base shard attached beside its overlay.
function attachedFixture(t) {
  const fresh = graphFixture(t), published = graphFixture(t);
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

function sealedFixture(t) {
  const db = graphFixture(t);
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

// A hierarchy-visibility contender keyed <lookup> U+001F 'c' <JSON [producer, source, target, kind, line, column]>.
const receiptContender = (producer, target = 'a') =>
  `${JSON.stringify(['supertype', 'b'])}\x1fc${JSON.stringify([producer, 'b', target, 'extends', 1, 0])}`;

// The producer-0 postings a sealed base writes: an input operation, the
// hierarchy-visibility marker, a contender and a reader of the same lookup.
function producerlessReceipts(t) {
  const fixture = sealedFixture(t);
  const put = fixture.db.prepare('INSERT INTO resolution_dependency_posting VALUES (?, ?, ?, ?)');
  for (const row of [
    ['input-operation', JSON.stringify(['kind', 'config.json', 'resolver']), 0, 0],
    ['hierarchy-visibility', '1', 0, 0],
    ['hierarchy-visibility', receiptContender(1), 0, 0],
    ['hierarchy-visibility', `${JSON.stringify(['supertype', 'b'])}\x1fr`, 2, 0],
  ]) put.run(...row);
  return fixture;
}

// Readers that answer alike on both sides: a case reaches the population it
// plants without a build of the product's readers.
class AlikeReaders {
  getNamesForSegment() { return []; }
  getSegmentNameCounts() { return []; }
  getSegmentCoOccurrence() { return []; }
  getExploreMissDiagnostics() { return []; }
  getAllMetadata() { return {}; }
}

// A copy of rows.mjs and the sibling modules it imports under a root of its
// own, so a case decides what sits at ../../dist/db/queries.js beside it.
async function copiedRows(t, queries) {
  const { copyFileSync, realpathSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const root = realpathSync(rowsScratch(t, 'rows-copy-'));
  const dir = join(root, 'scripts', 'shared-graph');
  mkdirSync(dir, { recursive: true });
  const siblings = [...readFileSync(rowsModule, 'utf8').matchAll(/from '\.\/([\w-]+\.mjs)'/g)].map(([, name]) => name);
  assert(siblings.length > 0, 'rows.mjs imports no sibling module');
  for (const name of ['rows.mjs', ...siblings]) copyFileSync(new URL(`./${name}`, import.meta.url), join(dir, name));
  const reader = join(root, 'dist', 'db', 'queries.js');
  if (queries !== undefined) {
    mkdirSync(join(root, 'dist', 'db'), { recursive: true });
    writeFileSync(reader, queries);
  }
  return { rows: await import(pathToFileURL(join(dir, 'rows.mjs')).href), reader };
}

// The line of rows.mjs that raised each CheckUnknown the cases saw.
const unknownSites = new Set();

async function expectUnknown(run, check, reason) {
  let error;
  try { await run(); } catch (caught) { error = caught; }
  assert(error !== undefined, `expected CheckUnknown ${check} ${reason}; nothing was thrown`);
  assert.equal(error?.name, 'CheckUnknown', `expected CheckUnknown ${check} ${reason}; got ${error?.stack ?? error}`);
  const { isCheckUnknown } = await import('./check-unknown.mjs');
  assert.equal(isCheckUnknown(error), true);
  assert.deepEqual([error.check, error.reason], [check, reason], error.stack);
  assert(error.message.startsWith('UNKNOWN: '), error.message);
  const site = String(error.stack).split('\n').map(line => /[/\\]rows\.mjs:(\d+):\d+\)?$/.exec(line.trim())).find(Boolean);
  assert(site, `no rows.mjs frame in ${error.stack}`);
  unknownSites.add(Number(site[1]));
  return error;
}

test('rows.mjs reports each population it could not read as a typed UNKNOWN', async t => {
  const rows = await import('./rows.mjs');

  await t.test('a table without a schema', async t => {
    const empty = new DatabaseSync(':memory:');
    t.after(() => empty.close());
    const error = await expectUnknown(() => rows.compareRows(graphFixture(t), empty, 'main', 'no schema', { only: ['files'] }),
      'rows.schema', 'no-schema');
    assert.deepEqual(error.detail, { table: 'files', subject: 'main' });
  });

  await t.test('a logical row key that is not a scalar', async t => {
    const fresh = graphFixture(t), published = graphFixture(t);
    fresh.exec("UPDATE files SET content_hash = x'01' WHERE path = 'a.py'");
    published.exec("UPDATE files SET content_hash = x'02' WHERE path = 'a.py'");
    const error = await expectUnknown(() => rows.compareRows(fresh, published, 'main', 'blob key', { only: ['files'] }),
      'rows.payload', 'non-scalar-key');
    assert.deepEqual(error.detail, { table: 'files' });
  });

  await t.test('a base shard with backing nodes and no node postings', async t => {
    const { fresh, published } = attachedFixture(t);
    published.exec("INSERT INTO base.nodes SELECT rowid, * FROM main.nodes WHERE id = 'b'");
    const error = await expectUnknown(() => rows.compareRows(fresh, published, 'temp', 'unposted base node',
      { published: true, requireSearchPopulation: 'verify-empty', readers: AlikeReaders }), 'rows.search-index', 'empty-shard');
    assert.deepEqual(error.detail, { table: 'nodes_fts', subject: 'base' });
  });

  await t.test('no reader build beside the harness', async t => {
    const copy = await copiedRows(t);
    const error = await expectUnknown(() => copy.rows.compareRows(graphFixture(t), graphFixture(t), 'main', 'no reader', { published: true }),
      'rows.reader-answers', 'no-reader');
    assert.deepEqual(error.detail, { path: copy.reader });
  });

  await t.test('a reader build that exports no QueryBuilder', async t => {
    const copy = await copiedRows(t, 'module.exports = {};\n');
    const error = await expectUnknown(() => copy.rows.compareRows(graphFixture(t), graphFixture(t), 'main', 'no QueryBuilder', { published: true }),
      'rows.reader-answers', 'no-query-builder');
    assert.deepEqual(error.detail, { path: copy.reader });
  });

  await t.test('a vocabulary with no visible segment on either side', async t => {
    const fresh = graphFixture(t), published = graphFixture(t);
    for (const db of [fresh, published]) db.exec('DELETE FROM name_segment_vocab');
    const error = await expectUnknown(() => rows.compareRows(fresh, published, 'main', 'no vocabulary', { published: true, readers: AlikeReaders }),
      'rows.search-index', 'empty-population');
    assert.deepEqual(error.detail, { table: 'name_segment_vocab' });
  });

  await t.test('a fresh index with no project_metadata', async t => {
    const { fresh, published } = attachedFixture(t);
    const error = await expectUnknown(() => rows.compareRows(fresh, published, 'temp', 'no metadata', { published: true, readers: AlikeReaders }),
      'rows.reader-answers', 'no-metadata');
    assert.deepEqual(error.detail, { table: 'project_metadata' });
  });

  // Every key either side holds is one the comparison leaves out: a listed
  // unread key, or an overlay-only key in the shared layer's namespace. Nothing
  // is left to compare, so the answer is UNKNOWN, not a pass.
  await t.test('project_metadata whose every key is exempt', async () => {
    const unread = rows.UNREAD_SHARED_METADATA;
    assert(unread.length > 0, 'UNKNOWN: rows.mjs lists no unread project_metadata key');
    const bookkeeping = ['shared_fixture_generation', 'overlay_fixture_high_water_mark'];
    for (const key of bookkeeping) assert(rows.SHARED_LAYER_METADATA.test(key), `UNKNOWN: ${key} is outside the namespace`);
    const fresh = Object.fromEntries(unread.map(key => [key, '{"flows":[],"written":[]}']));
    const published = { ...Object.fromEntries(unread.map(key => [key, ''])), ...Object.fromEntries(bookkeeping.map(key => [key, '1'])) };
    const error = await expectUnknown(() => rows.compareProjectMetadata(fresh, published, 'only exempt keys'),
      'rows.reader-answers', 'only-exempt-metadata');
    assert.deepEqual(error.detail, { table: 'project_metadata' });
  });

  await t.test('a receipt manifest with no entries', async t => {
    const fresh = sealedFixture(t), published = sealedFixture(t);
    published.manifest.extractionInputs = [];
    const error = await expectUnknown(() => rows.compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest], 'no manifest'),
      'rows.sealed-receipts.payload', 'no-evidence');
    assert.deepEqual(error.detail, { table: 'extractionInputs' });
  });

  await t.test('a base that sealed no dependency postings', async t => {
    const fresh = sealedFixture(t), published = sealedFixture(t);
    published.db.exec('DELETE FROM resolution_dependency_seal');
    const error = await expectUnknown(() => rows.compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest], 'unsealed'),
      'rows.sealed-receipts.payload', 'not-sealed');
    assert.deepEqual(error.detail, { table: 'resolution_dependency_seal' });
  });

  await t.test('no dependency posting on either side while a reference is pending', async t => {
    const fresh = sealedFixture(t), published = sealedFixture(t);
    for (const { db } of [fresh, published]) db.exec('DELETE FROM resolution_dependency_posting');
    const error = await expectUnknown(() => rows.compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest], 'no postings'),
      'rows.sealed-receipts.payload', 'empty-population');
    assert.deepEqual(error.detail, { table: 'resolution_dependency_posting' });
  });

  await t.test('a sealed receipt control with nothing to change', async t => {
    const copyOf = (fixture) => {
      const path = join(rowsScratch(t, 'sealed-receipt-base-'), 'base.db');
      fixture.db.prepare('VACUUM INTO ?').run(path);
      return path;
    };
    const full = producerlessReceipts(t), fullBase = producerlessReceipts(t);
    const labels = rows.checkSealedReceiptControls(full.db, copyOf(fullBase), [full.manifest, fullBase.manifest], rowsScratch(t, 'sealed-receipt-'));
    assert(labels.length > 0);
    // Without producer-0 postings the marker control has no row to change.
    const fresh = sealedFixture(t), published = sealedFixture(t);
    const error = await expectUnknown(() => rows.checkSealedReceiptControls(fresh.db, copyOf(published),
      [fresh.manifest, published.manifest], rowsScratch(t, 'sealed-receipt-')), 'rows.sealed-receipts.payload', 'control-not-planted');
    assert.equal(error.detail.table, 'resolution_dependency_posting');
    assert(labels.includes(error.detail.subject), `${error.detail.subject} is not one of ${labels}`);
  });

  await t.test('a physical ID control whose symbol is not indexed', async t => {
    const fresh = graphFixture(t), base = graphFixture(t);
    const symbol = 'notIndexedAnywhere';
    assert.equal(base.prepare('SELECT count(*) AS n FROM nodes WHERE name = ?').get(symbol).n, 0);
    const baseFile = join(rowsScratch(t, 'physical-base-'), 'base.db');
    base.prepare('VACUUM INTO ?').run(baseFile);
    const error = await expectUnknown(() => rows.checkPhysicalIds(fresh, baseFile, rowsScratch(t, 'physical-'), symbol),
      'rows.physical-ids', 'control-not-planted');
    assert.deepEqual(error.detail, { table: 'nodes' });
  });

  await t.test('phase snapshot directories with no snapshot', async t => {
    const expected = rowsScratch(t, 'phases-fresh-'), actual = rowsScratch(t, 'phases-replay-');
    const error = await expectUnknown(() => rows.comparePhaseSnapshots(expected, actual), 'rows.phase-snapshots', 'incomplete-snapshots');
    assert.deepEqual(error.detail, { path: expected });
  });

  const phases = (t, write) => {
    const dirs = [rowsScratch(t, 'phases-fresh-'), rowsScratch(t, 'phases-replay-')];
    for (const dir of dirs) {
      const db = write(t);
      for (const phase of ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db']) {
        db.prepare('VACUUM INTO ?').run(join(dir, phase));
      }
    }
    return dirs;
  };

  await t.test('a raw phase with references and no node to unpost', async t => {
    const [expected, actual] = phases(t, t => {
      const db = graphFixture(t);
      db.exec('PRAGMA foreign_keys = OFF; DELETE FROM object_members; DELETE FROM edges; DELETE FROM nodes;');
      return db;
    });
    const error = await expectUnknown(() => rows.comparePhaseSnapshots(expected, actual), 'rows.search-index', 'control-not-planted');
    assert.deepEqual(error.detail, { table: 'nodes_fts' });
  });

  await t.test('a final phase whose edge matches no resolved raw reference', async t => {
    const alike = `module.exports.QueryBuilder = class {
      getNamesForSegment() { return []; } getSegmentNameCounts() { return []; } getSegmentCoOccurrence() { return []; }
      getExploreMissDiagnostics() { return []; } getAllMetadata() { return {}; } };\n`;
    const copy = await copiedRows(t, alike);
    const [expected, actual] = phases(t, graphFixture);
    const error = await expectUnknown(() => copy.rows.comparePhaseSnapshots(expected, actual), 'rows.payload', 'control-not-planted');
    assert.deepEqual(error.detail, { table: 'edges' });
  });

  await t.test('a row control with no reference to change', async t => {
    const control = graphFixture(t);
    control.exec('DELETE FROM unresolved_refs');
    const error = await expectUnknown(() => rows.checkRowControls(graphFixture(t), control), 'rows.payload', 'control-not-planted');
    assert.deepEqual(error.detail, { table: 'unresolved_refs' });
  });

  // Every line of rows.mjs that builds a CheckUnknown raised one above.
  const sites = readFileSync(rowsModule, 'utf8').split('\n').flatMap((line, index) => line.includes('new CheckUnknown(') ? [index + 1] : []);
  assert(sites.length > 0, 'rows.mjs builds no CheckUnknown');
  assert.deepEqual(sites.filter(line => !unknownSites.has(line)), [],
    `CheckUnknown sites that no case raised; the cases raised lines ${[...unknownSites].sort((a, b) => a - b)}`);
});

test('rows.mjs raises UNKNOWN only as a CheckUnknown', () => {
  const lines = readFileSync(rowsModule, 'utf8').split('\n');
  assert(lines.length > 1);
  const untyped = lines.map((line, index) => [index + 1, line.replace(/\/\/.*$/, '')]).filter(([, code]) => code.includes('UNKNOWN'));
  assert.deepEqual(untyped, []);
});

test('each sealed receipt rejection names its own check', async t => {
  const { expectCheckFailure } = await import('./check-failure.mjs');
  const { compareSealedReceipts } = await import('./rows.mjs');
  const compare = (fresh, published, label) => () =>
    compareSealedReceipts(fresh.db, published.db, [fresh.manifest, published.manifest], label);
  const kinds = new Map();
  const saw = (kind, failure) => {
    kinds.set(kind, new Set([...(kinds.get(kind) ?? []), failure.check]));
    return failure;
  };

  await t.test('payload: the two sides differ', t => {
    for (const [table, change] of [
      ['extractionInputs', fixture => { fixture.manifest.extractionInputs[0][1] = 'c'.repeat(64); }],
      ['resolutionInputs', fixture => { fixture.manifest.resolutionInputs[0].digest = 'b'.repeat(64); }],
      ['raw_extraction_context', fixture => fixture.db.exec(`UPDATE raw_extraction_context SET signature = '["changed"]' WHERE path = 'a.py'`)],
      ['resolution_dependency_posting', fixture => fixture.db.exec("UPDATE resolution_dependency_posting SET producer = 2 WHERE key = 'missing_new'")],
    ]) {
      const fresh = sealedFixture(t), published = sealedFixture(t);
      change(published);
      const failure = saw('payload', expectCheckFailure(compare(fresh, published, table), 'ROW_MISMATCH', { check: 'rows.sealed-receipts.payload' }));
      assert.deepEqual(failure.detail, { table });
    }
    const fresh = producerlessReceipts(t), published = producerlessReceipts(t);
    published.db.prepare("INSERT INTO resolution_dependency_posting VALUES ('input-operation', ?, 0, 0)")
      .run(JSON.stringify(['kind', 'other.json', 'resolver']));
    const failure = saw('payload', expectCheckFailure(compare(fresh, published, 'producer-0'), 'ROW_MISMATCH', { check: 'rows.sealed-receipts.payload' }));
    assert.deepEqual(failure.detail, { table: 'resolution_dependency_posting' });
  });

  await t.test('producer: a posting whose producer its kind forbids', t => {
    const fresh = producerlessReceipts(t), published = producerlessReceipts(t);
    for (const { db } of [fresh, published]) {
      db.prepare('INSERT INTO resolution_dependency_posting VALUES (?, ?, ?, ?)').run('name', 'missing_new', -1, 1);
    }
    const failure = saw('producer', expectCheckFailure(compare(fresh, published, 'negative producer'), 'ROW_MISMATCH', { check: 'rows.sealed-receipts.producer' }));
    assert.deepEqual(failure.detail, { table: 'resolution_dependency_posting', subject: 'producer' });
  });

  await t.test('occurrence: a posting or contender that names no input occurrence', t => {
    for (const row of [['name', 'missing_other', 99, 1], ['hierarchy-visibility', receiptContender(99), 0, 0]]) {
      const fresh = producerlessReceipts(t), published = producerlessReceipts(t);
      for (const { db } of [fresh, published]) db.prepare('INSERT INTO resolution_dependency_posting VALUES (?, ?, ?, ?)').run(...row);
      const failure = saw('occurrence', expectCheckFailure(compare(fresh, published, row[1]), 'ROW_MISMATCH', { check: 'rows.sealed-receipts.occurrence' }));
      assert.deepEqual(failure.detail, { table: 'resolution_dependency_posting', subject: 'occurrence' });
    }
  });

  await t.test('manifest entry: a repeated entry', t => {
    const fresh = sealedFixture(t), published = sealedFixture(t);
    for (const { manifest } of [fresh, published]) manifest.extractionInputs.push([...manifest.extractionInputs[0]]);
    const failure = saw('manifest-entry', expectCheckFailure(compare(fresh, published, 'repeated entry'), 'ROW_MISMATCH', { check: 'rows.sealed-receipts.manifest-entry' }));
    assert.deepEqual(failure.detail, { table: 'extractionInputs' });
  });

  await t.test('coverage: an indexed path without an extraction signature', t => {
    const fresh = sealedFixture(t), published = sealedFixture(t);
    for (const { db } of [fresh, published]) db.exec("DELETE FROM raw_extraction_context WHERE path = 'b.py'");
    const failure = saw('coverage', expectCheckFailure(compare(fresh, published, 'uncovered path'), 'ROW_MISMATCH', { check: 'rows.sealed-receipts.coverage' }));
    assert.deepEqual(failure.detail, { table: 'raw_extraction_context' });
  });

  // One check name per kind of rejection, and no name shared by two kinds.
  assert.equal(kinds.size, 5);
  for (const [kind, checks] of kinds) assert.equal(checks.size, 1, `${kind} raised ${[...checks]}`);
  assert.equal(new Set([...kinds.values()].map(checks => [...checks][0])).size, kinds.size);
});
const commandModule = new URL('./command.mjs', import.meta.url).href;

test('diagnostic base progress reaches the job log and ordinary reads retain stderr', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { run } from ${JSON.stringify(commandModule)};
    const args = ['-e', 'process.stderr.write("live progress\\\\n"); process.stdout.write("finished")'];
    const captured = run(process.execPath, args, {});
    const live = run(process.execPath, args, {}, { liveStderr: true });
    console.log(JSON.stringify([captured.stderr.toString(), live.stderr.toString(), live.stdout.toString()]));
  `], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, 'live progress\n');
  assert.deepEqual(JSON.parse(run.stdout), ['live progress\n', '', 'finished']);
});
const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));

test('full acceptance refuses to report success without a private scenario', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: full acceptance requires --scenario/);
});

test('performance mode refuses to substitute the candidate binary for stock', () => {
  const run = spawnSync(process.execPath, [harness, '--performance', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: performance requires --stock-cli/);
});

test('a witnessed timing has to observe nonzero reuse on the measured sync', () => {
  const phase = { phase: 'reference-replay', reused: 8, invalidated: 1, resolved: 3 };
  assert.throws(() => performanceChecks.assertObservedReuse([], 'one-file'), /UNKNOWN: one-file reference replay counters/);
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, reused: 0 }], 'one-file'),
    /one-file: no reference outcomes were reused/);
  assert.deepEqual(performanceChecks.assertObservedReuse([phase], 'one-file'), { reused: 8, invalidated: 1, resolved: 3 });
});

test('group reference outcomes count once against the later first-pass population', () => {
  const phase = { phase: 'reference-replay', reused: 2, invalidated: 1, resolved: 3,
    rawReferencePopulation: 99, referenceBatchPopulation: 100, groupReferencesAdmitted: 95 };
  assert.deepEqual(performanceChecks.assertObservedReuse([phase], 'one-file'), {
    reused: 2, invalidated: 1, resolved: 3, rawReferencePopulation: 99, referenceBatchPopulation: 100,
    groupReferencesAdmitted: 95, reuseFraction: 0.97,
  });
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, referenceBatchPopulation: 99 }], 'one-file'),
    /UNKNOWN: one-file reference replay population does not balance/);
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, groupReferencesAdmitted: undefined }], 'one-file'),
    /UNKNOWN: one-file group reference counters/);
});

test('generation filtering is restricted to c-r9 acceptance and accepts only named generations', () => {
  for (const [args, expected] of [
    [['--sync-generation', 'newest'], /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--measure-first', '--sync-generation', 'old-pinned'],
      /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--sync-generation', 'unknown'],
      /--sync-generation must be newest or old-pinned/],
  ]) {
    const run = spawnSync(process.execPath, [harness, '--cli', '/not-opened', ...args], { encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, expected);
  }
});

test('stock storage sampling does not spin after the WAL shrinks', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'stock-wal-test-'));
  const state = join(scratch, '.codegraph');
  const wal = join(state, 'codegraph.db-wal');
  const trace = join(scratch, 'profile.jsonl');
  const profile = fileURLToPath(new URL('./stock-profile.cjs', import.meta.url));
  try {
    mkdirSync(state);
    writeFileSync(join(state, 'codegraph.db'), '');
    writeFileSync(wal, Buffer.alloc(4096));
    const run = spawnSync(process.execPath, ['--require', profile, '-e', `
      require('node:fs').truncateSync(process.argv[1], 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    `, wal], { cwd: scratch, env: { ...process.env, CODEGRAPH_DIR: '.codegraph', CODEGRAPH_TRACE_SHARED_PHASES: trace }, encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const total = readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      .find(row => row.phase === 'stock-total');
    assert.equal(total?.peakWalBytes, 4096, 'the sampler must see the WAL before truncation');
    assert(total.storageSamples > 1, 'the sampler must run again after truncation');
    assert(total.storageSamples <= Math.ceil(total.wallMs / 5) + 2, `sampled ${total.storageSamples} times in ${total.wallMs} ms`);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});

test('rejects a PR whose transplanted files already match the pinned base', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'codegraph-pr-preflight-'));
  const git = (...args) => execFileSync('git', ['-C', scratch,
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trimEnd();
  try {
    git('init', '-q');
    const commit = (path, contents) => {
      writeFileSync(join(scratch, path), contents);
      git('add', '--', path);
      git('commit', '-qm', path);
      return git('rev-parse', 'HEAD');
    };
    const from = commit('seed.ts', 'export const seed = 0;\n');
    const pullRequests = [];
    let parent = from;
    for (let number = 1; number <= 5; number++) {
      const merge = commit(`file${number}.ts`, `export const value = ${number};\n`);
      pullRequests.push({ number, parent, merge });
      parent = merge;
    }
    const scenario = { pullRequests, highFanIn: 'seed.ts',
      samples: ['changed', 'caller', 'third-file', 'unchanged'].map(role => ({ role, symbol: 'seed', file: 'seed.ts' })) };
    assert.equal(fullScenario(scenario, git, from), scenario);
    assert.throws(() => fullScenario(scenario, git, pullRequests[0].merge),
      /UNKNOWN: pull request 1 has no file content changes at the pinned base/);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('sealed full sync requires the exact release archive identity before opening it', () => {
  const args = [harness, '--fixture', 'full', '--performance', '--cli', '/not-opened',
    '--stock-cli', '/not-opened-stock', '--repo', '/not-opened-repo',
    '--from', '1'.repeat(40), '--to', '2'.repeat(40), '--sealed-store', '/not-opened-store'];
  const missing = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.ifError(missing.error);
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /UNKNOWN: full sealed store requires --sealed-release-sha/);
});

test('refuses an old sealed generation without a verified newest generation to compare', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--performance',
    '--sync-generation', 'old-pinned', '--cli', '/not-opened', '--stock-cli', '/not-opened-stock',
    '--repo', '/not-opened-repo', '--from', '1'.repeat(40), '--to', '2'.repeat(40),
    '--sealed-old-store', '/not-opened-old', '--sealed-release-sha', '3'.repeat(64)], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: old sealed generation requires a verified newest generation/);
});
