// Row equality of a c-r4-update output with the fresh full build of the same commit (INFRA-6812, plan t3s,
// ruling 184 item 3 as amendment 184b splits it): files, nodes, edges and unresolved references, less the
// columns two correct builds may differ in (the engine's own test, __tests__/shared-base-update.test.ts
// `graphRows`: files.modified_at and indexed_at, nodes.updated_at, edges.id, unresolved_refs.id), and every value
// of shared_file_edge_totals and shared_node_fts_tokens.
//
//   node equality.mjs <update codegraph.db> <fresh codegraph.db> <out.json> <detail.json> [fresh generation]
//
// Each table is compared as a multiset of rows: its row count and an order-independent digest (the sum, in four
// 64-bit lanes, of each row's SHA-256 over a typed encoding). Where the digests or counts differ, the table is
// counted again in SQLite, as (row, multiplicity) EXCEPT in both directions, and up to SAMPLE differing rows of
// each direction go to the detail file, which the Job seals for a private repository. out.json holds counts,
// digests and verdicts only, never a row.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const TABLES = {
  files: ['modified_at', 'indexed_at'],
  nodes: ['updated_at'],
  edges: ['id'],
  unresolved_refs: ['id'],
  shared_file_edge_totals: [],
  shared_node_fts_tokens: [],
};
const SAMPLE = 20;
const quote = (name) => `"${name.replaceAll('"', '""')}"`;

function columns(db, schema, table) {
  return db.prepare(`PRAGMA ${schema}.table_info(${quote(table)})`).all().map(({ name }) => String(name));
}

function encode(value) {
  if (value === null) return null;
  if (typeof value === 'bigint') return ['i', value.toString()];
  if (typeof value === 'number') return ['r', value];
  if (typeof value === 'string') return ['s', value];
  if (value instanceof Uint8Array) return ['b', Buffer.from(value).toString('hex')];
  throw new Error(`unexpected value type ${typeof value}`);
}

function digest(db, schema, table, names) {
  const stmt = db.prepare(`SELECT ${names.map(quote).join(', ')} FROM ${schema}.${quote(table)}`);
  stmt.setReadBigInts(true);
  const arrays = typeof stmt.setReturnArrays === 'function';
  if (arrays) stmt.setReturnArrays(true);
  const lanes = new BigUint64Array(4);
  let rows = 0;
  for (const row of stmt.iterate()) {
    const values = arrays ? row : names.map((name) => row[name]);
    const hash = createHash('sha256').update(JSON.stringify(values.map(encode))).digest();
    for (let lane = 0; lane < 4; lane += 1) lanes[lane] += hash.readBigUInt64LE(lane * 8);
    rows += 1;
  }
  return { rows, digest: [...lanes].map((lane) => lane.toString(16).padStart(16, '0')).join('') };
}

function differences(db, table, names, from, to) {
  const list = names.map(quote).join(', ');
  const grouped = (schema) => `SELECT ${list}, count(*) AS multiplicity FROM ${schema}.${quote(table)} GROUP BY ${list}`;
  const except = `${grouped(from)} EXCEPT ${grouped(to)}`;
  const count = Number(db.prepare(`SELECT count(*) AS n FROM (${except})`).get().n);
  const sample = db.prepare(`${except} LIMIT ${SAMPLE}`).all();
  return { count, sample };
}

export function compareGraphs(updatePath, freshPath) {
  const started = performance.now();
  const db = new DatabaseSync(updatePath, { readOnly: true });
  try {
    db.exec('PRAGMA temp_store = FILE');
    db.prepare('ATTACH DATABASE ? AS fresh').run(freshPath);
    const tables = {};
    const detail = {};
    const different = [];
    for (const [table, ignored] of Object.entries(TABLES)) {
      const mine = columns(db, 'main', table);
      const theirs = columns(db, 'fresh', table);
      if (mine.length === 0 || theirs.length === 0) {
        tables[table] = { equal: false, reason: `table missing in ${mine.length === 0 ? 'update' : 'fresh build'}` };
        different.push(table);
        continue;
      }
      if (JSON.stringify(mine) !== JSON.stringify(theirs)) {
        tables[table] = { equal: false, reason: 'columns differ', updateColumns: mine, freshColumns: theirs };
        different.push(table);
        continue;
      }
      const names = mine.filter((name) => !ignored.includes(name));
      const update = digest(db, 'main', table, names);
      const fresh = digest(db, 'fresh', table, names);
      const row = { columns: names, ignored, update, fresh, equal: update.rows === fresh.rows && update.digest === fresh.digest };
      if (!row.equal) {
        const onlyInUpdate = differences(db, table, names, 'main', 'fresh');
        const onlyInFresh = differences(db, table, names, 'fresh', 'main');
        row.onlyInUpdate = onlyInUpdate.count;
        row.onlyInFresh = onlyInFresh.count;
        detail[table] = { onlyInUpdate: onlyInUpdate.sample, onlyInFresh: onlyInFresh.sample };
        different.push(table);
      }
      tables[table] = row;
    }
    return { verdict: different.length ? 'DIFFERENT' : 'EQUAL', different, tables, detail,
      seconds: (performance.now() - started) / 1000 };
  } finally { db.close(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [update, fresh, out, detailOut, freshGeneration] = process.argv.slice(2);
  const startedAt = new Date().toISOString();
  const { detail, ...result } = compareGraphs(update, fresh);
  const replacer = (_key, value) => (typeof value === 'bigint' ? value.toString() : value);
  writeFileSync(out, JSON.stringify({ startedAt, endedAt: new Date().toISOString(), freshGeneration: freshGeneration ?? null, ...result },
    replacer, 1) + '\n');
  writeFileSync(detailOut, JSON.stringify(detail, replacer, 1) + '\n');
  console.log(JSON.stringify({ verdict: result.verdict, different: result.different, seconds: result.seconds }));
}
