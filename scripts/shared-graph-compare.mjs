import assert from 'node:assert/strict';

const excludedColumns = {
  files: ['modified_at', 'indexed_at'],
  nodes: ['updated_at'],
  edges: ['id'],
  unresolved_refs: ['id'],
};

const jsonColumns = new Set(['errors', 'decorators', 'type_parameters', 'metadata', 'candidates']);
const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function payload(columns, row) {
  return JSON.stringify(columns.map((col) => {
    const value = row[col];
    if (typeof value !== 'string' || !jsonColumns.has(col)) return value;
    try {
      return canonical(JSON.parse(value));
    } catch {
      return value;
    }
  }));
}

export function compareTable(label, table, left, right) {
  try {
    const columns = (db) => db.prepare(`PRAGMA table_info(${quote(table)})`).all()
      .map(({ name }) => name).filter((name) => !excludedColumns[table].includes(name)).sort();
    const fields = columns(left);
    assert(fields.length, `UNKNOWN: ${table} has no columns`);
    assert.deepEqual(columns(right), fields, `UNKNOWN: ${table} schemas differ`);
    // Group by logical identity so equivalent JSON encodings need not have the same SQL sort order.
    const key = {
      files: ['path'], nodes: ['id'], edges: ['source', 'target', 'kind', 'line', 'col'],
      unresolved_refs: ['file_path', 'from_node_id', 'reference_name', 'reference_kind', 'line', 'col'],
    }[table];
    const sql = `SELECT ${fields.map(quote).join(', ')} FROM ${quote(table)} ORDER BY ${key.map(quote).join(', ')}`;
    function* groups(db) {
      let identity;
      let rows = [];
      for (const row of db.prepare(sql).iterate()) {
        const next = JSON.stringify(key.map((col) => row[col]));
        if (identity !== undefined && next !== identity) {
          yield { identity, rows: rows.sort() };
          rows = [];
        }
        identity = next;
        rows.push(payload(fields, row));
      }
      if (rows.length) yield { identity, rows: rows.sort() };
    }
    const a = groups(left);
    const b = groups(right);
    let count = 0;
    try {
      while (true) {
        const x = a.next();
        const y = b.next();
        if (x.done && y.done) break;
        assert.deepEqual(x.value, y.value, `${label}: ${table} differs after ${count} rows`);
        count += x.value.rows.length;
      }
    } finally {
      a.return();
      b.return();
    }
    return count;
  } catch (error) {
    if (error.code === 'ERR_ASSERTION') throw error;
    throw new Error(`UNKNOWN: could not enumerate ${label} ${table}`, { cause: error });
  }
}

export function compareGraph(label, left, right) {
  assert.deepEqual(left.prepare('SELECT version FROM schema_versions ORDER BY version').all(),
    right.prepare('SELECT version FROM schema_versions ORDER BY version').all(), `${label}: schema versions`);
  return Object.fromEntries(Object.keys(excludedColumns).map((table) => {
    const count = compareTable(label, table, left, right);
    assert(count > 0, `UNKNOWN: ${label} ${table} enumeration was empty`);
    return [table, count];
  }));
}

export function compareOutput(label, expected, actual) {
  assert.equal(actual.status, expected.status, `${label}: exit status`);
  for (const stream of ['stdout', 'stderr']) {
    assert(expected[stream].equals(actual[stream]), `${label}: ${stream} differs; see ${expected.log} and ${actual.log}`);
  }
}

const statusExceptions = new Set([
  'indexPath', 'lastIndexed', 'dbSizeBytes', 'mode', 'repo', 'store', 'generation', 'differences', 'state',
]);

export function compareStatus(label, expected, actual) {
  const a = JSON.parse(expected.stdout);
  const b = JSON.parse(actual.stdout);
  compareOutput(label, { ...expected, stdout: Buffer.alloc(0) }, { ...actual, stdout: Buffer.alloc(0) });
  const stable = (value) => Object.fromEntries(Object.entries(value).filter(([key]) => !statusExceptions.has(key)));
  assert.deepEqual(stable(b), stable(a), `${label}: status fields outside the allowlist`);
  return b;
}
