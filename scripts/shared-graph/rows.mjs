import assert from 'node:assert/strict';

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

export function compareRows(expected, actual, schema, label) {
  const counts = {};
  for (const [table, { exclude, json }] of Object.entries(tables)) {
    const names = columns(expected, 'main', table).filter((name) => !exclude.includes(name));
    const other = columns(actual, schema, table).filter((name) => !exclude.includes(name));
    assert.deepEqual(other.sort(), [...names].sort(), `${label}: ${table} schema`);
    const a = stableRows(expected, 'main', table, names, json);
    const b = stableRows(actual, schema, table, names, json);
    let count = 0;
    try {
      for (;;) {
        const left = a.next();
        const right = b.next();
        if (left.done && right.done) break;
        if (left.done || right.done || left.value[0] !== right.value[0] || left.value[1] !== right.value[1]) {
          throw new Error(`${label}: ${table} payload mismatch at sorted row ${count + 1}`);
        }
        count++;
      }
    } finally {
      a.return();
      b.return();
    }
    assert(count > 0, `UNKNOWN: ${label} enumerated no ${table} rows`);
    counts[table] = count;
  }
  return counts;
}

export function checkRowControls(expected, control) {
  for (const [table, mutation] of [
    ['nodes', "UPDATE nodes SET signature = 'control payload' WHERE id = (SELECT min(id) FROM nodes)"],
    ['edges', 'DELETE FROM edges WHERE id = (SELECT min(id) FROM edges)'],
    ['unresolved_refs', "UPDATE unresolved_refs SET candidates = '[\"control\"]' WHERE id = (SELECT min(id) FROM unresolved_refs)"],
  ]) {
    control.exec('BEGIN');
    try {
      assert.equal(control.prepare(mutation).run().changes, 1, `UNKNOWN: ${table} control changed no row`);
      assert.throws(() => compareRows(expected, control, 'main', 'control'), {
        message: new RegExp(`^control: ${table} payload mismatch`),
      });
    } finally {
      control.exec('ROLLBACK');
    }
  }
}
