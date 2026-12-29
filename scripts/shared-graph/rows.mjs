import assert from 'node:assert/strict';
import { chmodSync, constants, copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';

const payload = defineCheck('rows.payload', 'ROW_MISMATCH');
const order = defineCheck('rows.order', 'ROW_MISMATCH');
const schema = defineCheck('rows.schema', 'ROW_MISMATCH');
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
const publicationTables = {
  ...tables,
  object_members: { exclude: ['id'], json: [] },
  synthesis_inputs: { exclude: [], json: [] },
};
const orderedTables = ['edges', 'unresolved_refs'];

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
function* stableRows(db, schema, table, names, json) {
  const scalars = names.filter((name) => !json.includes(name));
  const order = scalars.map((name) => `${quote(name)} COLLATE BINARY`).join(', ');
  const selected = [...scalars, ...json].map(quote).join(', ');
  let key;
  let payloads = [];
  for (const row of db.prepare(`SELECT ${selected} FROM ${schema}.${quote(table)} ORDER BY ${order}`).iterate()) {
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

export function compareRows(expected, actual, schema, label, options) {
  return compareLogicalRows(expected, actual, schema, label, payload, options);
}

function compareLogicalRows(expected, actual, namespace, label, check,
  { only = Object.keys(tables), zero = [], expectedSchema = 'main' } = {}) {
  const counts = {};
  for (const table of only) {
    const { exclude, json } = publicationTables[table];
    const names = columns(expected, expectedSchema, table).filter((name) => !exclude.includes(name));
    const other = columns(actual, namespace, table).filter((name) => !exclude.includes(name));
    schema.assert(other.sort().join('\0') === [...names].sort().join('\0'), { table }, `${label}: ${table} schema`);
    counts[table] = compareTable(expected, actual, namespace, table, names, json, label, check, zero.includes(table), expectedSchema);
  }
  return counts;
}

function compareTable(expected, actual, namespace, table, names, json, label, check,
  mayBeEmpty = false, expectedSchema = 'main') {
  const a = stableRows(expected, expectedSchema, table, names, json);
  const b = stableRows(actual, namespace, table, names, json);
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

function* orderedRows(db, namespace, table, names, json, label) {
  const selected = names.map(quote).join(', ');
  let last = 0;
  for (const row of db.prepare(
    `SELECT abs(id) AS ordinal, ${selected} FROM ${namespace}.${quote(table)} ORDER BY ordinal`,
  ).iterate()) {
    // Published base rows can carry negative IDs. Gaps are immaterial, but
    // ties leave the relative order undefined and cannot provide evidence.
    assert(Number.isSafeInteger(row.ordinal) && row.ordinal > last,
      `UNKNOWN: ${label} ${namespace}.${table} has invalid or tied order at ${row.ordinal}`);
    last = row.ordinal;
    yield JSON.stringify(names.map(name => {
      const value = row[name];
      return value !== null && json.includes(name) ? [normalizeJson(JSON.parse(value))] : value;
    }));
  }
}

export function compareOrderedRows(expected, actual, namespace, label, { zero = [], expectedSchema = 'main' } = {}) {
  const counts = {};
  for (const table of orderedTables) {
    const { exclude, json } = tables[table];
    const names = columns(expected, expectedSchema, table).filter(name => !exclude.includes(name));
    const other = columns(actual, namespace, table).filter(name => !exclude.includes(name));
    schema.assert(other.sort().join('\0') === [...names].sort().join('\0'), { table }, `${label}: ${table} schema`);
    const a = orderedRows(expected, expectedSchema, table, names, json, label);
    const b = orderedRows(actual, namespace, table, names, json, label);
    let count = 0;
    try {
      for (;;) {
        const left = a.next();
        const right = b.next();
        order.assert(left.done === right.done && left.value === right.value, { table },
          `${label}: ${table} order mismatch at row ${count + 1}: ${left.value} versus ${right.value}`);
        if (left.done) break;
        count++;
      }
    } finally {
      a.return();
      b.return();
    }
    assert(count > 0 || zero.includes(table), `UNKNOWN: ${label} enumerated no ordered ${table} rows`);
    counts[table] = count;
  }
  return counts;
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
