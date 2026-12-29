import assert from 'node:assert/strict';
import { chmodSync, constants, copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';

const payload = defineCheck('rows.payload', 'ROW_MISMATCH');
const schema = defineCheck('rows.schema', 'ROW_MISMATCH');
const unresolvedOrder = defineCheck('rows.unresolved-order', 'ROW_MISMATCH');
const searchIndex = defineCheck('rows.search-index', 'ROW_MISMATCH');
const sealedReceipts = defineCheck('rows.sealed-receipts', 'ROW_MISMATCH');
const physicalIds = defineCheck('rows.physical-ids', 'PHYSICAL_ID_MISMATCH');
const physicalCorrespondence = defineCheck('rows.physical-correspondence', 'ROW_MISMATCH');
const cliBytes = defineCheck('rows.cli-bytes', 'BYTE_MISMATCH');

export function compareStreams(a, b, label, saveMismatch) {
  if (a.status === b.status && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr)) return;
  saveMismatch?.(a, b);
  throw cliBytes.fail({}, `${label}; exits ${a.status}/${b.status}`);
}

const tables = {
  files: { exclude: ['modified_at', 'indexed_at'], json: ['errors'] },
  nodes: { exclude: ['rowid', 'updated_at'], json: ['decorators', 'type_parameters'] },
  edges: { exclude: ['id'], json: ['metadata'] },
  unresolved_refs: { exclude: ['id', 'rowid'], json: ['candidates'] },
};

const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;

function columns(db, schema, table) {
  const result = db.prepare(`PRAGMA ${schema}.table_info(${quote(table)})`).all().map(({ name }) => name);
  assert(result.length > 0, `UNKNOWN: ${schema}.${table} has no schema`);
  return result;
}

function normalizeJson(value) {
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalizeJson(value[key])]));
  }
  return value;
}

// Stream rows sorted by every non-JSON field. Buffer only ties so object key
// order inside JSON cannot change the comparison or hide repeated references.
function* stableRows(db, source, names, json, observe, extra = []) {
  const scalars = names.filter((name) => !json.includes(name));
  const order = scalars.map((name) => `${quote(name)} COLLATE BINARY`).join(', ');
  const selected = [...scalars, ...json, ...extra].map(quote).join(', ');
  let key;
  let payloads = [];
  for (const row of db.prepare(`SELECT ${selected} FROM ${source} ORDER BY ${order}`).iterate()) {
    observe?.(row);
    const next = JSON.stringify(scalars.map((name) => row[name]));
    if (key !== next) {
      for (const payload of payloads.sort()) yield [key, payload];
      key = next;
      payloads = [];
    }
    payloads.push(JSON.stringify(json.map((name) => row[name] === null ? null : [normalizeJson(JSON.parse(row[name]))])));
  }
  for (const payload of payloads.sort()) yield [key, payload];
}

function rowOrder([aKey, aPayload], [bKey, bPayload]) {
  if (aKey !== bKey) {
    const a = JSON.parse(aKey), b = JSON.parse(bKey);
    for (let i = 0; i < a.length; i++) {
      const left = a[i], right = b[i];
      if (left === right) continue;
      if (left === null || right === null) return left === null ? -1 : 1;
      if (typeof left === 'number' && typeof right === 'number') return left - right;
      if (typeof left === 'number' || typeof right === 'number') return typeof left === 'number' ? -1 : 1;
      assert(typeof left === 'string' && typeof right === 'string', 'UNKNOWN: non-scalar logical row key');
      const order = Buffer.compare(Buffer.from(left), Buffer.from(right));
      if (order) return order;
    }
  }
  return aPayload === bPayload ? 0 : aPayload < bPayload ? -1 : 1;
}

export function compareRows(expected, actual, schema, label, options = {}) {
  const counts = compareLogicalRows(expected, actual, schema, label, payload, options);
  if (!options.published) return counts;
  compareUnresolvedOrder(expected, actual, schema, label);
  return { ...counts, ...compareSearchIndexes(expected, actual, schema, label, options.requireSearchPopulation) };
}

function compareUnresolvedOrder(expected, actual, schema, label) {
  const table = 'unresolved_refs';
  const names = columns(expected, 'main', table).filter(name => name !== 'id' && name !== 'rowid');
  const query = namespace => `SELECT id, ${names.map(quote).join(', ')}
    FROM ${namespace}.unresolved_refs ORDER BY abs(id), id DESC`;
  const a = expected.prepare(query('main')).iterate();
  const b = actual.prepare(query(schema)).iterate();
  const value = row => names.map(name =>
    name === 'candidates' && row[name] !== null ? normalizeJson(JSON.parse(row[name])) : row[name]);
  let previous = 0;
  try {
    for (const row of a) {
      const next = b.next();
      unresolvedOrder.assert(!next.done, { table }, `${label}: missing reference after ordinal ${previous}`);
      const wanted = Math.abs(row.id), observed = Math.abs(next.value.id);
      unresolvedOrder.assert(Number.isSafeInteger(wanted) && wanted > previous, { table },
        `${label}: invalid or repeated fresh reference ordinal ${wanted}`);
      unresolvedOrder.assert(Number.isSafeInteger(observed) && observed > previous, { table },
        `${label}: invalid or repeated published reference ordinal ${observed}`);
      unresolvedOrder.assert(wanted === observed && JSON.stringify(value(row)) === JSON.stringify(value(next.value)),
        { table }, `${label}: reference at ordinal ${wanted} in ${row.file_path} differs from ordinal ${observed} in ${next.value.file_path}`);
      previous = wanted;
    }
    unresolvedOrder.assert(b.next().done, { table }, `${label}: unexpected reference after ordinal ${previous}`);
  } finally {
    a.return();
    b.return();
  }
}

function compareSearchIndexes(expected, actual, schema, label, requirePopulation) {
  assert(['main', 'temp'].includes(schema), `${label}: unsupported published graph namespace ${schema}`);
  const temporary = [];
  const counts = { searchRowsByShard: {} };
  const shards = schema === 'temp' ? ['main', 'base'] : ['main'];
  const membership = shards.map(shard => `in_${shard}`);
  const compare = (table, left, right, names, mayBeEmpty) => {
    const populations = { fresh: 0, ...Object.fromEntries(shards.map(shard => [shard, 0])) };
    const a = stableRows(expected, left, names, [], () => { populations.fresh++; });
    const b = stableRows(actual, right, names, [], row => {
      for (const shard of shards) populations[shard] += row[`in_${shard}`];
    }, membership);
    counts[table] = compareRowStreams(a, b, table, label, searchIndex, mayBeEmpty);
    counts.searchRowsByShard[table] = populations;
    if (requirePopulation) {
      for (const [shard, count] of Object.entries(populations)) {
        assert(count > 0, `UNKNOWN: ${label}: ${shard}.${table} enumerated zero visible rows`);
      }
    }
  };
  // Reading an external-content FTS table without MATCH reads its backing
  // content, even when the inverted index is empty. Read the postings instead.
  const postings = (db, table, shard, prefix, relation, rowId, ownerId) => {
    const vocabulary = quote(`parity_${prefix}_${shard}_${table}`);
    db.exec(`CREATE VIRTUAL TABLE temp.${vocabulary} USING fts5vocab('${shard}', '${table}', 'instance')`);
    temporary.push([db, vocabulary]);
    const source = shards.map(name => `${Number(name === shard)} AS in_${name}`);
    return `SELECT r.${ownerId} AS owner, v.term, v.col, v.offset, ${source.join(', ')} FROM temp.${vocabulary} v
      JOIN ${shard}.${relation} r ON r.${rowId} = v.doc
      ${shard === 'base' ? `WHERE NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id = r.${ownerId})` : ''}`;
  };
  try {
    for (const [table, relation, rowId, ownerId] of [
      ['nodes_fts', 'nodes', 'rowid', 'id'],
      ['object_members_fts', 'object_members', 'id', 'owner'],
    ]) {
      const left = postings(expected, table, 'main', 'fresh', relation, rowId, ownerId);
      const right = shards.map(shard => postings(actual, table, shard, 'published', relation, rowId, ownerId));
      compare(table, `(${left})`, `(${right.join(' UNION ALL ')})`, ['owner', 'term', 'col', 'offset'],
        table === 'object_members_fts');
    }
    const visibleVocabulary = (ns, source = []) => `(SELECT ${['v.segment', 'v.name', ...source].join(', ')}
      FROM ${ns}.name_segment_vocab v
      WHERE EXISTS (SELECT 1 FROM ${ns}.nodes n WHERE n.name = v.name AND n.kind NOT IN ('file', 'import')))`;
    // Count which shard supplied each visible proposal without changing the
    // de-duplicated rows supplied by the reader's vocabulary view.
    const sources = shards.map(shard => schema === 'main' ? '1 AS in_main' :
      `EXISTS (SELECT 1 FROM ${shard}.name_segment_vocab p WHERE p.segment = v.segment AND p.name = v.name) AS in_${shard}`);
    compare('name_segment_vocab', visibleVocabulary('main'), visibleVocabulary(schema, sources), ['segment', 'name'], true);
    return counts;
  } finally {
    for (const [db, vocabulary] of temporary) db.exec(`DROP TABLE temp.${vocabulary}`);
  }
}

const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function manifestRows(entries, table, split, label) {
  assert(Array.isArray(entries) && entries.length, `UNKNOWN: ${label} has no ${table} evidence`);
  const rows = new Map();
  for (const entry of entries) {
    const [key, hash] = split(entry);
    sealedReceipts.assert(typeof key === 'string' && digest(hash) && !rows.has(key), { table },
      `${label}: invalid or repeated ${table} entry`);
    rows.set(key, hash);
  }
  return rows;
}

// A producer refers to the pending input after extraction hooks have run.
// Use its position within the file because independent builds can allocate
// different global IDs. Include the input payload to detect a wrong binding.
const effectiveDependencyInputs = `
    SELECT * FROM main.resolution_post_extract_refs
    UNION ALL
    SELECT r.* FROM main.raw_unresolved_refs r
    WHERE NOT EXISTS (SELECT 1 FROM main.resolution_post_extract_refs x WHERE x.id = r.id)
      AND NOT EXISTS (SELECT 1 FROM main.resolution_post_extract_removed x WHERE x.id = r.id)`;

const dependencyPostingRows = `(
  WITH numbered AS (
    SELECT *, row_number() OVER (PARTITION BY file_path ORDER BY id) AS occurrence
    FROM (${effectiveDependencyInputs})
  )
  SELECT r.file_path, r.occurrence, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col,
    r.language, r.candidates, p.kind, p.key, p.empty
  FROM main.resolution_dependency_posting p LEFT JOIN numbered r ON r.id = p.producer
)`;

export function compareSealedReceipts(expected, actual, manifests, label) {
  const counts = {};
  for (const [table, split] of [
    ['extractionInputs', entry => Array.isArray(entry) && entry.length === 2 ? entry : []],
    ['resolutionInputs', entry => {
      const op = entry?.op;
      return op && typeof op.op === 'string' && typeof op.path === 'string' && typeof op.profile === 'string'
        ? [JSON.stringify(normalizeJson(op)), entry.digest] : [];
    }],
  ]) {
    const [a, b] = manifests.map(manifest => manifestRows(manifest[table], table, split, label));
    sealedReceipts.assert(a.size === b.size, { table }, `${label}: ${table} entries ${a.size}/${b.size}`);
    for (const [key, hash] of a) {
      sealedReceipts.assert(b.get(key) === hash, { table }, `${label}: ${table} differs at ${key}`);
    }
    counts[table] = a.size;
  }

  const context = 'raw_extraction_context';
  const posting = 'resolution_dependency_posting';
  let mayBeEmpty = true;
  for (const db of [expected, actual]) {
    for (const table of [context, posting, 'raw_unresolved_refs', 'resolution_post_extract_refs',
      'resolution_post_extract_removed', 'resolution_dependency_seal']) {
      columns(db, 'main', table);
    }
    assert(db.prepare('SELECT 1 FROM main.resolution_dependency_seal WHERE version = 1').get(),
      `UNKNOWN: ${label} has no sealed dependency postings`);
    sealedReceipts.assert(!db.prepare(`SELECT f.path FROM main.files f LEFT JOIN main.${context} c USING (path)
      WHERE c.signature IS NULL OR c.signature = ''
      UNION ALL SELECT c.path FROM main.${context} c LEFT JOIN main.files f USING (path) WHERE f.path IS NULL
      LIMIT 1`).get(), { table: context }, `${label}: extraction signatures do not cover the indexed paths`);
    mayBeEmpty = !db.prepare(`SELECT 1 FROM (${effectiveDependencyInputs}) WHERE status = 'pending' LIMIT 1`).get() && mayBeEmpty;
  }
  counts[context] = compareTable(expected, actual, 'main', context, ['path', 'signature'], [], label, sealedReceipts);
  const postings = db => stableRows(db, dependencyPostingRows,
    ['file_path', 'occurrence', 'from_node_id', 'reference_name', 'reference_kind', 'line', 'col',
      'language', 'kind', 'key', 'empty', 'candidates'], ['candidates'], row => {
      sealedReceipts.assert(row.file_path !== null, { table: posting }, `${label}: posting has no input occurrence`);
    });
  counts[posting] = compareRowStreams(postings(expected), postings(actual), posting, label, sealedReceipts, mayBeEmpty);
  return counts;
}

function compareLogicalRows(expected, actual, namespace, label, check, { only = Object.keys(tables), zero = [] } = {}) {
  const counts = {};
  for (const table of only) {
    const { exclude, json } = tables[table];
    const names = columns(expected, 'main', table).filter((name) => !exclude.includes(name));
    const other = columns(actual, namespace, table).filter((name) => !exclude.includes(name));
    schema.assert(other.sort().join('\0') === [...names].sort().join('\0'), { table }, `${label}: ${table} schema`);
    counts[table] = compareTable(expected, actual, namespace, table, names, json, label, check, zero.includes(table));
  }
  return counts;
}

function compareTable(expected, actual, namespace, table, names, json, label, check, mayBeEmpty = false) {
  const a = stableRows(expected, `main.${quote(table)}`, names, json);
  const b = stableRows(actual, `${namespace}.${quote(table)}`, names, json);
  return compareRowStreams(a, b, table, label, check, mayBeEmpty);
}

function compareRowStreams(a, b, table, label, check, mayBeEmpty) {
  let count = 0, expectedOnly = 0, actualOnly = 0;
  try {
    let left = a.next(), right = b.next();
    while (!left.done || !right.done) {
      const order = left.done ? 1 : right.done ? -1 : rowOrder(left.value, right.value);
      if (order < 0) expectedOnly++;
      else if (order > 0) actualOnly++;
      else count++;
      if (order <= 0) left = a.next();
      if (order >= 0) right = b.next();
    }
  } finally {
    a.return();
    b.return();
  }
  check.assert(!expectedOnly && !actualOnly, { table },
    `${label}: ${table} payload mismatch: ${expectedOnly} expected-only, ${actualOnly} actual-only`);
  assert(count > 0 || mayBeEmpty, `UNKNOWN: ${label} enumerated no ${table} rows`);
  return count;
}

export function comparePhysicalIds(freshDb, baseDb, label = 'unchanged physical IDs') {
  const url = pathToFileURL(baseDb);
  url.search = '?mode=ro&immutable=1';
  freshDb.prepare('ATTACH DATABASE ? AS base').run(url.href);
  try {
    compareLogicalRows(freshDb, freshDb, 'base', label, physicalCorrespondence, { only: ['nodes', 'edges'] });
    // SQLite's hidden nodes.rowid is absent from PRAGMA table_info.
    const nodes = compareTable(freshDb, freshDb, 'base', 'nodes', ['id', 'rowid'], [], label, physicalIds);
    const edges = compareTable(freshDb, freshDb, 'base', 'edges',
      columns(freshDb, 'main', 'edges'), tables.edges.json, label, physicalIds);
    return { nodes, edges };
  } finally {
    freshDb.exec('DETACH DATABASE base');
  }
}

export function checkPhysicalIds(freshDb, baseDb, scratch, symbol) {
  const counts = comparePhysicalIds(freshDb, baseDb);
  const mutants = [];
  for (const [table, sql, args] of [
    ['nodes', `UPDATE nodes SET rowid = (SELECT max(rowid) FROM nodes) + 1
      WHERE rowid = (SELECT min(rowid) FROM nodes WHERE name = ?)`, [symbol]],
    ['edges', 'UPDATE edges SET id = (SELECT max(id) FROM edges) + 1 WHERE id = (SELECT min(id) FROM edges)', []],
  ]) {
    const file = join(scratch, `physical-${table}-mutant.db`);
    copyFileSync(baseDb, file, constants.COPYFILE_EXCL);
    chmodSync(file, 0o600);
    const mutant = new DatabaseSync(file);
    let logicalRows;
    try {
      assert.equal(mutant.prepare(sql).run(...args).changes, 1, `UNKNOWN: ${table} control did not change one row`);
      logicalRows = compareRows(freshDb, mutant, 'main', `${table} ID mutant logical rows`);
    } finally {
      mutant.close();
    }
    const failure = expectCheckFailure(() => comparePhysicalIds(freshDb, file, `${table} ID mutant`),
      'PHYSICAL_ID_MISMATCH', { check: 'rows.physical-ids' });
    assert.equal(failure.detail.table, table);
    mutants.push({ table, code: failure.code, check: failure.check, logicalRows });
  }
  return { ...counts, mutants };
}

export function checkOrigins(db, schema, label) {
  assert(['main', 'temp'].includes(schema));
  for (const [child, key, parent, column] of [
    ['nodes', 'file_path', 'files', 'path'],
    ['edges', 'source', 'nodes', 'id'],
    ['edges', 'target', 'nodes', 'id'],
    ['unresolved_refs', 'from_node_id', 'nodes', 'id'],
    ['unresolved_refs', 'file_path', 'files', 'path'],
  ]) {
    const orphan = db.prepare(`SELECT 1 FROM (
      SELECT ${key} AS origin FROM ${schema}.${child}
      EXCEPT SELECT ${column} AS origin FROM ${schema}.${parent}
    ) LIMIT 1`).get();
    assert(!orphan, `${label}: ${child}.${key} has an invisible ${parent} origin`);
  }
}

export function comparePhaseSnapshots(expected, actual) {
  const phases = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
  for (const dir of [expected, actual]) {
    assert.deepEqual(readdirSync(dir).filter(file => file.endsWith('.db')).sort(), phases,
      `UNKNOWN: incomplete phase snapshots in ${dir}`);
  }
  for (const phase of phases) {
    const a = new DatabaseSync(join(expected, phase), { readOnly: true });
    const b = new DatabaseSync(join(actual, phase), { readOnly: phase !== phases[0] && phase !== phases.at(-1) });
    try {
      if (phase === phases[0]) checkMutation(a, b, 'unresolved_refs',
        "UPDATE unresolved_refs SET reference_name = reference_name || 'control' WHERE rowid = (SELECT min(rowid) FROM unresolved_refs)");
      if (phase === phases.at(-1)) checkParkedReference(a, b, join(actual, phases[0]));
      console.log(`c-r2 phase ${phase}: ${JSON.stringify(compareRows(a, b, 'main', phase))}`);
    } finally {
      b.close();
      a.close();
    }
  }
}

function checkParkedReference(expected, control, rawPath) {
  control.prepare('ATTACH DATABASE ? AS raw').run(rawPath);
  control.exec('BEGIN');
  try {
    const retained = control.prepare(`SELECT e.rowid AS edge, r.rowid AS ref FROM edges e
      JOIN raw.unresolved_refs r ON r.from_node_id=e.source AND r.line=e.line AND r.col=e.col
      WHERE e.kind='calls' AND r.reference_kind='calls'
        AND NOT EXISTS (SELECT 1 FROM unresolved_refs p WHERE p.from_node_id=r.from_node_id
          AND p.line=r.line AND p.col=r.col AND p.reference_name=r.reference_name AND p.reference_kind=r.reference_kind)
      LIMIT 1`).get();
    assert(retained, 'UNKNOWN: no retained edge matched its original resolved reference');
    assert.equal(control.prepare('DELETE FROM main.edges WHERE rowid=?').run(retained.edge).changes, 1);
    const columns = control.prepare('PRAGMA main.table_info(unresolved_refs)').all()
      .map(({ name }) => name).filter(name => name !== 'id');
    assert.equal(control.prepare(`INSERT INTO main.unresolved_refs (${columns.map(quote).join(',')})
      SELECT ${columns.map(name => name === 'status' ? "'failed'" : quote(name)).join(',')}
      FROM raw.unresolved_refs WHERE rowid=?`).run(retained.ref).changes, 1);
    for (const table of ['edges', 'unresolved_refs']) {
      const failure = expectCheckFailure(() => compareRows(expected, control, 'main', 'parked reference control', { only: [table] }),
        'ROW_MISMATCH', { check: 'rows.payload' });
      assert.equal(failure.detail.table, table);
    }
  } finally {
    control.exec('ROLLBACK; DETACH DATABASE raw');
  }
}

function checkMutation(expected, db, table, mutation) {
  db.exec('BEGIN');
  try {
    assert.equal(db.prepare(mutation).run().changes, 1, `UNKNOWN: ${table} control did not affect exactly one row`);
    const failure = expectCheckFailure(() => compareRows(expected, db, 'main', 'control', { only: [table] }),
      'ROW_MISMATCH', { check: 'rows.payload' });
    assert.equal(failure.detail.table, table);
  } finally {
    db.exec('ROLLBACK');
  }
}

export function checkRowControls(expected, control) {
  for (const [table, mutation] of [
    ['nodes', "UPDATE nodes SET signature = 'control payload' WHERE id = (SELECT min(id) FROM nodes)"],
    ['edges', 'DELETE FROM edges WHERE id = (SELECT min(id) FROM edges)'],
    ['unresolved_refs', "UPDATE unresolved_refs SET candidates = '[\"control\"]' WHERE id = (SELECT min(id) FROM unresolved_refs)"],
  ]) {
    checkMutation(expected, control, table, mutation);
  }
}
