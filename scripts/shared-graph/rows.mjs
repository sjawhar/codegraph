import assert from 'node:assert/strict';
import { chmodSync, constants, copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';
import { CheckUnknown } from './check-unknown.mjs';

const payload = defineCheck('rows.payload', 'ROW_MISMATCH');
const schema = defineCheck('rows.schema', 'ROW_MISMATCH');
const unresolvedOrder = defineCheck('rows.unresolved-order', 'ROW_MISMATCH');
const edgeOrder = defineCheck('rows.edge-order', 'ROW_MISMATCH');
const searchIndex = defineCheck('rows.search-index', 'ROW_MISMATCH');
// Each sealed receipt rejection has its own check: the two sides differ, a
// producer its kind forbids, a posting of no input occurrence, a malformed or
// repeated manifest entry, signatures that do not cover the indexed paths.
const sealedPayload = defineCheck('rows.sealed-receipts.payload', 'ROW_MISMATCH');
const sealedProducer = defineCheck('rows.sealed-receipts.producer', 'ROW_MISMATCH');
const sealedOccurrence = defineCheck('rows.sealed-receipts.occurrence', 'ROW_MISMATCH');
const sealedManifestEntry = defineCheck('rows.sealed-receipts.manifest-entry', 'ROW_MISMATCH');
const sealedCoverage = defineCheck('rows.sealed-receipts.coverage', 'ROW_MISMATCH');
const physicalIds = defineCheck('rows.physical-ids', 'PHYSICAL_ID_MISMATCH');
const physicalCorrespondence = defineCheck('rows.physical-correspondence', 'ROW_MISMATCH');
const cliBytes = defineCheck('rows.cli-bytes', 'BYTE_MISMATCH');
const readerAnswers = defineCheck('rows.reader-answers', 'ROW_MISMATCH');
const origins = defineCheck('rows.origins', 'ROW_MISMATCH');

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

function columns(db, namespace, table) {
  const result = db.prepare(`PRAGMA ${namespace}.table_info(${quote(table)})`).all().map(({ name }) => name);
  if (result.length === 0) {
    throw new CheckUnknown(schema.check, 'no-schema', { table, subject: namespace }, `${namespace}.${table} has no schema`);
  }
  return result;
}

function normalizeJson(value) {
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalizeJson(value[key])]));
  }
  return value;
}

// Sort scalar fields in SQLite. Compare parsed JSON within scalar ties so
// whitespace is ignored and duplicate payloads still count.
function* stableRows(db, source, names, json, { observe, extra = [], jsonValue = normalizeJson } = {}) {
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
    payloads.push(JSON.stringify(json.map(name => row[name] === null ? null : [jsonValue(JSON.parse(row[name]))])));
  }
  for (const payload of payloads.sort()) yield [key, payload];
}

function rowOrder([aKey, aPayload], [bKey, bPayload], check, table) {
  if (aKey !== bKey) {
    const a = JSON.parse(aKey), b = JSON.parse(bKey);
    for (let i = 0; i < a.length; i++) {
      const left = a[i], right = b[i];
      if (left === right) continue;
      if (left === null || right === null) return left === null ? -1 : 1;
      if (typeof left === 'number' && typeof right === 'number') return left - right;
      if (typeof left === 'number' || typeof right === 'number') return typeof left === 'number' ? -1 : 1;
      if (typeof left !== 'string' || typeof right !== 'string') {
        throw new CheckUnknown(check.check, 'non-scalar-key', { table }, 'non-scalar logical row key');
      }
      const order = Buffer.compare(Buffer.from(left), Buffer.from(right));
      if (order) return order;
    }
  }
  return aPayload === bPayload ? 0 : aPayload < bPayload ? -1 : 1;
}

export function compareRows(expected, actual, schema, label, options = {}) {
  const counts = compareLogicalRows(expected, actual, schema, label, payload, options);
  if (options.published || options.ordered) {
    compareOrderedPayloads(expected, actual, schema, label, 'edges', edgeOrder);
    compareOrderedPayloads(expected, actual, schema, label, 'unresolved_refs', unresolvedOrder);
  }
  if (!options.published) return counts;
  return { ...counts, ...compareSearchIndexes(expected, actual, schema, label, options) };
}

function compareOrderedPayloads(expected, actual, schema, label, table, check) {
  const names = columns(expected, 'main', table).filter(name => name !== 'id' && name !== 'rowid');
  const orderView = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
  const query = (db, namespace) => {
    const ordered = db.prepare(`SELECT 1 FROM ${namespace}.sqlite_schema WHERE name = ?`).get(orderView);
    const logicalOrder = ordered ? 'o.ordinal' : 'abs(r.id)';
    const join = ordered ? `LEFT JOIN ${namespace}.${orderView} o ON o.id = r.id` : '';
    return `SELECT ${logicalOrder} AS ordinal, ${names.map(name => `r.${quote(name)}`).join(', ')}
      FROM ${namespace}.${table} r ${join} ORDER BY ordinal, r.id DESC`;
  };
  const a = expected.prepare(query(expected, 'main')).iterate();
  const b = actual.prepare(query(actual, schema)).iterate();
  const json = tables[table].json;
  const value = row => names.map(name =>
    json.includes(name) && row[name] !== null ? JSON.parse(row[name]) : row[name]);
  let position = 0;
  let previousExpected = 0;
  let previousActual = 0;
  try {
    for (const row of a) {
      const next = b.next();
      check.assert(!next.done, { table }, `${label}: ${table} missing row after position ${position}`);
      const wanted = row.ordinal, observed = next.value.ordinal;
      const subject = table === 'edges' ? 'edge' : 'reference';
      check.assert(Number.isSafeInteger(wanted) && wanted > previousExpected, { table },
        `${label}: invalid or repeated fresh ${subject} ordinal ${wanted}`);
      check.assert(Number.isSafeInteger(observed) && observed > previousActual, { table },
        `${label}: invalid or repeated published ${subject} ordinal ${observed}`);
      position++;
      check.assert(JSON.stringify(value(row)) === JSON.stringify(value(next.value)),
        { table }, `${label}: ${subject} payload at position ${position} (${row.file_path ?? row.source}) differs`);
      previousExpected = wanted;
      previousActual = observed;
    }
    check.assert(b.next().done, { table }, `${label}: ${table} unexpected row after position ${position}`);
  } finally {
    a.return();
    b.return();
  }
}

function compareSearchIndexes(expected, actual, schema, label, { requireSearchPopulation, baseOnlySearch = false, readers }) {
  assert(['main', 'temp'].includes(schema), `${label}: unsupported published graph namespace ${schema}`);
  const temporary = [];
  const counts = { searchRowsByShard: {} };
  const shards = schema === 'temp' ? ['main', 'base'] : ['main'];
  const membership = shards.map(shard => `in_${shard}`);
  const renamed = schema === 'temp' && actual.prepare(`SELECT 1 FROM main.sqlite_schema
    WHERE name = 'overlay_post_extract_nodes' AND type = 'table'`).get();
  const visibleOwner = (shard, owner, relation) => shard === 'base'
    ? `WHERE NOT EXISTS (SELECT 1 FROM main.mask_node WHERE node_id = ${owner})${
      renamed && relation === 'nodes'
        ? ` AND NOT EXISTS (SELECT 1 FROM main.overlay_post_extract_nodes WHERE node_id = ${owner})` : ''}` : '';
  const visibleVocabulary = (source, nodes, flags) => `SELECT v.segment, v.name${flags ? `, ${flags}` : ''}
    FROM ${source}.name_segment_vocab v
    WHERE EXISTS (SELECT 1 FROM ${nodes}.nodes n WHERE n.name = v.name AND n.kind NOT IN ('file', 'import'))`;
  const emptySources = {};
  const sourceHasRows = (table, shard) => {
    if (table === 'name_segment_vocab') {
      return actual.prepare(`${visibleVocabulary(shard, schema)} LIMIT 1`).get() !== undefined;
    }
    const relation = table === 'nodes_fts' ? 'nodes' : 'object_members';
    return actual.prepare(`SELECT 1 FROM ${shard}.${relation} AS backing
      ${visibleOwner(shard, table === 'nodes_fts' ? 'backing.id' : 'backing.owner', relation)} LIMIT 1`).get() !== undefined;
  };
  const compare = (table, left, right, names, mayBeEmpty) => {
    const populations = { fresh: 0, ...Object.fromEntries(shards.map(shard => [shard, 0])) };
    const read = (db, source, side, extra) => stableRows(db, source, names, [], { extra, observe(row) {
      if (table === 'nodes_fts' || table === 'object_members_fts') {
        searchIndex.assert(row.owner !== null, { table }, `${label}: ${side} ${table} has a posting without its backing row`);
      }
      if (side === 'fresh') populations.fresh++;
      else {
        if (table === 'name_segment_vocab' && schema === 'temp') {
          searchIndex.assert(row.in_reader === 1 && membership.some(key => row[key] === 1), { table },
            `${label}: the reader vocabulary differs from the union of its visible shards`);
        }
        for (const shard of shards) populations[shard] += row[`in_${shard}`];
      }
    } });
    const a = read(expected, left, 'fresh', []);
    const b = read(actual, right, 'published', table === 'name_segment_vocab' && schema === 'temp'
      ? [...membership, 'in_reader'] : membership);
    counts[table] = compareRowStreams(a, b, table, label, searchIndex, mayBeEmpty, requireSearchPopulation
      ? () => {
          for (const [shard, count] of Object.entries(populations)) {
            if (count > 0) continue;
            if (requireSearchPopulation !== 'verify-empty' || schema !== 'temp' || shard === 'fresh' || sourceHasRows(table, shard)) {
              throw new CheckUnknown(searchIndex.check, 'empty-shard', { table, subject: shard },
                `${label}: ${shard}.${table} enumerated zero visible rows`);
            }
            (emptySources[table] ??= []).push(shard);
          }
        } : undefined);
    counts.searchRowsByShard[table] = populations;
    if (baseOnlySearch) {
      searchIndex.assert(populations.main === 0 && !sourceHasRows(table, 'main'), { table },
        `${label}: base-only fixture has visible overlay rows for ${table}`);
    }
  };
  const sourceColumns = source => shards.map(shard => `${Number(shard === source)} AS in_${shard}`);
  // Reading an external-content FTS table without MATCH reads its backing
  // content, even when the inverted index is empty. Read the postings instead.
  const postings = (db, table, shard, prefix, relation, rowId, ownerId) => {
    const vocabulary = quote(`parity_${prefix}_${shard}_${table}`);
    db.exec(`CREATE VIRTUAL TABLE temp.${vocabulary} USING fts5vocab('${shard}', '${table}', 'instance')`);
    temporary.push([db, vocabulary]);
    return `SELECT r.${ownerId} AS owner, v.term, v.col, v.offset, ${sourceColumns(shard).join(', ')}
      FROM temp.${vocabulary} v LEFT JOIN ${shard}.${relation} r ON r.${rowId} = v.doc
      ${visibleOwner(shard, `r.${ownerId}`, relation)}`;
  };
  try {
    for (const table of ['nodes_fts', 'object_members_fts', 'object_members', 'name_segment_vocab']) {
      columns(expected, 'main', table);
      for (const shard of shards) columns(actual, shard, table);
    }
    for (const [table, relation, rowId, ownerId] of [
      ['nodes_fts', 'nodes', 'rowid', 'id'],
      ['object_members_fts', 'object_members', 'id', 'owner'],
    ]) {
      const left = postings(expected, table, 'main', 'fresh', relation, rowId, ownerId);
      const right = shards.map(shard => postings(actual, table, shard, 'published', relation, rowId, ownerId));
      compare(table, `(${left})`, `(${right.join(' UNION ALL ')})`, ['owner', 'term', 'col', 'offset'],
        table === 'object_members_fts');
    }
    // The member reader derives IDs and locations from these ordered strings.
    // The detail=none inverted index only retains which words occur in a list.
    const memberLists = shard => `SELECT owner, lines, names, ${sourceColumns(shard).join(', ')}
      FROM ${shard}.object_members ${visibleOwner(shard, 'object_members.owner')}`;
    compare('object_members', `(${memberLists('main')})`, `(${shards.map(memberLists).join(' UNION ALL ')})`,
      ['owner', 'lines', 'names'], true);
    const freshVocabulary = visibleVocabulary('main', 'main', '1 AS in_main');
    if (schema === 'temp') {
      columns(actual, schema, 'name_segment_vocab');
      checkVocabularySources(actual, baseOnlySearch ? ['base'] : shards, label);
    }
    // Enumerate both physical sources directly, then check the de-duplicated
    // reader view against their union. A matching row in another shard does
    // not stand in for reading that shard.
    const union = shards.map(shard => visibleVocabulary(shard, schema, [...sourceColumns(shard), '0 AS in_reader'].join(', ')));
    const publishedVocabulary = schema === 'main' ? freshVocabulary : `SELECT segment, name,
      MAX(in_main) AS in_main, MAX(in_base) AS in_base, MAX(in_reader) AS in_reader
      FROM (${[...union, visibleVocabulary('temp', 'temp', '0 AS in_main, 0 AS in_base, 1 AS in_reader')].join(' UNION ALL ')})
      GROUP BY segment, name`;
    compare('name_segment_vocab', `(${freshVocabulary})`, `(${publishedVocabulary})`, ['segment', 'name'], false);
    if (Object.keys(emptySources).length > 0) counts.searchEmptyByShard = emptySources;
    counts.readerAnswers = compareReaderAnswers(expected, actual, schema, label, readers);
    return counts;
  } finally {
    for (const [db, vocabulary] of temporary) db.exec(`DROP TABLE temp.${vocabulary}`);
  }
}

// The rows above can match while a reader answers differently: in B7 the
// shared vocabulary readers hid a base name by `main.mask_node` alone, the
// `nodes` view also hid a post-extract rename, and the vocabulary comparison
// above, which decides visibility by that view, passed. So what users read is
// compared by asking the product's readers themselves, on both sides, with
// nothing normalized. A caller may pass the QueryBuilder class it tests;
// otherwise the build beside this harness answers.
const require = createRequire(import.meta.url);
const READER_CHUNK = 500;
const MISS_WORDS = 16;

function productReaders(readers) {
  if (readers !== undefined) return readers;
  const file = fileURLToPath(new URL('../../dist/db/queries.js', import.meta.url));
  let loaded;
  try {
    loaded = require(file).QueryBuilder;
  } catch (error) {
    throw new CheckUnknown(readerAnswers.check, 'no-reader', { path: file },
      `no reader to compare vocabulary and project_metadata through; build ${file} or pass options.readers: ${error.message}`,
      { cause: error });
  }
  if (typeof loaded !== 'function') {
    throw new CheckUnknown(readerAnswers.check, 'no-query-builder', { path: file }, `${file} exports no QueryBuilder`);
  }
  return loaded;
}

const sortedBytes = values => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const shown = value => {
  const text = JSON.stringify(value instanceof Map ? [...value] : value) ?? String(value);
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
};

function compareReaderAnswers(expected, actual, schema, label, readers) {
  const Readers = productReaders(readers);
  const fresh = new Readers(expected, false);
  const published = new Readers(actual, schema === 'temp');
  const same = (table, subject, input, read) => {
    const want = read(fresh);
    const got = read(published);
    readerAnswers.assert(isDeepStrictEqual(got, want), { table, subject },
      `${label}: ${subject}(${shown(input)}) answers ${shown(got)}; a fresh index answers ${shown(want)}`);
  };
  // Ask about every segment either side holds: each physical table, and the
  // relation the readers themselves read by its plain name.
  const segments = new Set();
  const sources = [[expected, ['main']], [actual, schema === 'temp' ? ['main', 'base'] : ['main']]];
  for (const [db, shards] of sources) {
    for (const source of [...shards.map(shard => `${shard}.name_segment_vocab`), 'name_segment_vocab']) {
      for (const { segment } of db.prepare(`SELECT DISTINCT segment FROM ${source}`).iterate()) segments.add(segment);
    }
  }
  // compareSearchIndexes reads name_segment_vocab first and is UNKNOWN when it
  // enumerates no visible row, so a caller always reaches here with a segment.
  const words = sortedBytes(segments);
  const vocabulary = 'name_segment_vocab';
  for (const word of words) same(vocabulary, 'getNamesForSegment', word, reader => reader.getNamesForSegment(word, -1));
  for (let start = 0; start < words.length; start += READER_CHUNK) {
    const chunk = words.slice(start, start + READER_CHUNK);
    const input = `${chunk.length} segments from ${chunk[0]}`;
    same(vocabulary, 'getSegmentNameCounts', input, reader => reader.getSegmentNameCounts(chunk));
    same(vocabulary, 'getSegmentCoOccurrence', input,
      reader => reader.getSegmentCoOccurrence(chunk.map(segment => ({ segment, word: segment })), 1, -1));
  }
  for (let start = 0; start < words.length; start += MISS_WORDS) {
    const query = words.slice(start, start + MISS_WORDS).join(' ');
    same(vocabulary, 'getExploreMissDiagnostics', query, reader => reader.getExploreMissDiagnostics(query));
  }
  const answers = { segments: words.length };
  if (schema === 'temp') answers.projectMetadata = compareProjectMetadata(fresh.getAllMetadata(), published.getAllMetadata(), label);
  return answers;
}

/**
 * project_metadata keys that no read of a shared checkout reads, so the rows
 * check compares them on neither side. Each entry says why it is unread.
 * __tests__/shared-rows-unread-metadata.test.ts checks the reads: on a shared
 * checkout it removes each entry from the overlay, or gives it another value,
 * and every CLI read the CLI comparator runs, `status` and this rows check
 * must answer as before. If one of those reads starts to read an entry, that
 * test fails. It runs no shared `sync` after a plant, so it cannot see an
 * entry that only a shared sync reads; that no shared sync reads an entry
 * rests on the reasons given here.
 *
 * - parameter_flow_record_ruby: read only by ParameterFlowQueries.getRecord
 *   (src/db/parameter-flow-queries.ts), for the FlowChange that
 *   ReferenceResolver.trackParameterFlows makes, which only CodeGraph.sync
 *   calls: the incremental flow pass of a local sync. A shared checkout never
 *   runs CodeGraph.sync: CodeGraph.open refuses anything but a read-only open
 *   of it (requireShared), CLI `sync` sends it to syncShared, no shared code
 *   calls CodeGraph.sync, and MCP refuses a shared checkout. A fresh index
 *   writes the record; a clean overlay holds the base's '' and a delta
 *   publication none.
 */
export const UNREAD_SHARED_METADATA = Object.freeze(['parameter_flow_record_ruby']);

/**
 * The shared layer's own keys (src/shared: store identity, differences,
 * delta flag, input witnesses and receipts, dependency source order,
 * replacement format, reference high-water mark). A fresh index cannot write
 * them, so an overlay's key in this namespace that the fresh index lacks has
 * nothing to compare with; what it does to reads is what the row and reader
 * comparisons judge. A key in it that a fresh index writes is compared.
 */
export const SHARED_LAYER_METADATA = /^(?:shared|overlay)_/;

/**
 * Compare what `getAllMetadata` answers on a shared overlay (`got`) with what
 * it answers on a fresh index of the same tree (`want`), both ways: every key
 * either side carries must read the same through both readers, except a key
 * UNREAD_SHARED_METADATA lists and an overlay-only key of the shared layer.
 * Returns the number of keys compared. It is a CheckUnknown when the fresh
 * index holds no key, or when every key either side holds is exempt, so that
 * nothing is compared.
 */
export function compareProjectMetadata(want, got, label) {
  if (Object.keys(want).length === 0) {
    throw new CheckUnknown(readerAnswers.check, 'no-metadata', { table: 'project_metadata' },
      `${label}: the fresh index has no project_metadata`);
  }
  const unread = new Set(UNREAD_SHARED_METADATA);
  const keys = sortedBytes(new Set([...Object.keys(want), ...Object.keys(got)]))
    .filter(key => !unread.has(key) && (Object.hasOwn(want, key) || !SHARED_LAYER_METADATA.test(key)));
  if (keys.length === 0) {
    throw new CheckUnknown(readerAnswers.check, 'only-exempt-metadata', { table: 'project_metadata' },
      `${label}: every project_metadata key either side holds is exempt, so nothing is compared`);
  }
  for (const key of keys) {
    readerAnswers.assert(Object.hasOwn(want, key) && Object.hasOwn(got, key) && sameTreeMetadata(got[key], want[key]),
      { table: 'project_metadata', subject: key },
      `${label}: project_metadata ${key} reads ${shown(got[key] ?? null)}; a fresh index reads ${shown(want[key] ?? null)}`);
  }
  return keys.length;
}

// A module-config snapshot (src/resolution/index.ts, `ModuleConfigSnapshot`)
// maps a config path to `<digest>@<stamp>` or 'absent'. The digest is what
// resolution reads from the file. The stamp is the stat that the checkout which
// wrote the index gave the file: `mtimeMs:size`, or `mtimeMs:size:ctimeMs:mode`
// for a C# or VB.NET project input; a key that ends in `}` is a folder's
// listing of those project files, stamped with the folder's stat. Sync decides
// by the digest (`changedModuleConfigs`) and reads a stamp only to skip reading
// a file whose stamp has not moved (`moduleConfigEntry`). Two checkouts of one
// tree write their files at different times, and a folder's size also counts
// entries outside the tree (`.codegraph*`). So a snapshot compares by its keys,
// digests, file sizes and modes, not by times or folder sizes. A value of any
// other shape, a stamp of any other length included, compares byte for byte.
const STAMP_TIMES = new Map([[2, [0]], [4, [0, 2]]]);
const STAMP_SIZE = 1;
const STAMP_FIELD = /^\d+(?:\.\d+)?$/;

function treeSnapshot(value) {
  let parsed;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed);
  if (entries.length === 0) return null;
  const tree = {};
  for (const [file, entry] of entries) {
    if (entry === 'absent') {
      tree[file] = entry;
      continue;
    }
    const at = typeof entry === 'string' ? entry.indexOf('@') : -1;
    if (at <= 0) return null;
    const stamp = entry.slice(at + 1).split(':');
    const times = STAMP_TIMES.get(stamp.length);
    if (!times || !stamp.every(field => STAMP_FIELD.test(field))) return null;
    const checkout = file.endsWith('}') ? [...times, STAMP_SIZE] : times;
    tree[file] = [entry.slice(0, at), ...stamp.filter((_, i) => !checkout.includes(i))];
  }
  return tree;
}

/** Whether a published project_metadata value reads as a fresh index of the same tree writes it. */
function sameTreeMetadata(got, want) {
  if (got === want) return true;
  const published = typeof got === 'string' ? treeSnapshot(got) : null;
  const fresh = typeof want === 'string' ? treeSnapshot(want) : null;
  return published !== null && fresh !== null && isDeepStrictEqual(published, fresh);
}

function checkVocabularySources(db, shards, label) {
  const table = 'name_segment_vocab';
  const databases = new Map(db.prepare('PRAGMA database_list').all().map(({ name, seq }) => [name, seq]));
  const reads = db.prepare('EXPLAIN SELECT segment, name FROM temp.name_segment_vocab').all()
    .filter(({ opcode }) => opcode === 'OpenRead');
  for (const shard of shards) {
    const pages = new Set(db.prepare(`SELECT rootpage FROM ${shard}.sqlite_schema WHERE tbl_name = ? AND rootpage > 0`)
      .all(table).map(({ rootpage }) => rootpage));
    searchIndex.assert(reads.some(({ p2, p3 }) => p3 === databases.get(shard) && pages.has(p2)), { table },
      `${label}: reader vocabulary does not read ${shard}.${table}`);
  }
}

const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function manifestRows(entries, table, split, label) {
  if (!Array.isArray(entries) || !entries.length) {
    throw new CheckUnknown(sealedPayload.check, 'no-evidence', { table }, `${label} has no ${table} evidence`);
  }
  const rows = new Map();
  for (const entry of entries) {
    const [key, hash] = split(entry);
    sealedManifestEntry.assert(typeof key === 'string' && digest(hash) && !rows.has(key), { table },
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

const numberedDependencyInputs = `numbered AS (
    SELECT *, row_number() OVER (PARTITION BY file_path ORDER BY id) AS occurrence
    FROM (${effectiveDependencyInputs})
  )`;

const occurrenceNames = ['file_path', 'occurrence', 'from_node_id', 'reference_name', 'reference_kind', 'line', 'col',
  'language', 'candidates'];
const occurrenceColumns = occurrenceNames.map(name => `r.${name}`).join(', ');

const dependencyPostingRows = `(
  WITH ${numberedDependencyInputs}
  SELECT ${occurrenceColumns}, p.kind, p.key, p.empty
  FROM main.resolution_dependency_posting p LEFT JOIN numbered r ON r.id = p.producer
  WHERE p.producer > 0
)`;

// Producer 0 marks a posting that no reference occurrence owns: a derived-pass
// membership (ruling 138); the hierarchy-visibility format marker '1' and each
// prerequisite contender, keyed <lookup> U+001F 'c' <JSON [producer, source,
// target, edge kind, line, column]> (ruling 142); and a resolver input
// operation read outside any reference (sealBaseUnownedInputOperations). Every
// other posting names its reference occurrence, as does a hierarchy reader.
const derivedPostingKinds = "'derived-lookup', 'derived-partition'";
const hierarchyKind = "'hierarchy-visibility'";
const producerlessKinds = `${derivedPostingKinds}, ${hierarchyKind}, 'input-operation'`;
const contenderMember = 'substr(key, instr(key, char(31)) + 2)';
const isContender = `(kind = ${hierarchyKind} AND instr(key, char(31)) > 0
  AND substr(key, instr(key, char(31)) + 1, 1) = 'c')`;
const validContender = `CASE WHEN json_valid(${contenderMember}) THEN json_type(${contenderMember}) = 'array'
  AND json_array_length(${contenderMember}) = 6 AND json_type(${contenderMember}, '$[0]') = 'integer'
  AND json_extract(${contenderMember}, '$[0]') > 0 ELSE 0 END`;
const invalidProducer = `producer < 0
  OR (producer = 0 AND kind NOT IN (${producerlessKinds}))
  OR (producer <> 0 AND kind IN (${derivedPostingKinds}))
  OR (kind = ${hierarchyKind} AND CASE
    WHEN key = '1' THEN producer <> 0
    WHEN ${isContender} THEN producer <> 0 OR NOT (${validContender})
    ELSE producer = 0 END)`;

// A contender's member names its producer. Replace that physical ID with the
// occurrence it refers to, as for an owned posting.
const producerlessPostingRows = `(
  WITH ${numberedDependencyInputs},
  zero AS (
    SELECT kind, key, empty, CASE WHEN ${isContender} THEN ${contenderMember} END AS member
    FROM main.resolution_dependency_posting WHERE producer = 0
  )
  SELECT p.kind, p.empty, p.member IS NOT NULL AS bound,
    CASE WHEN p.member IS NULL THEN p.key ELSE substr(p.key, 1, instr(p.key, char(31))) || 'c' END AS key,
    CASE WHEN p.member IS NOT NULL THEN json_remove(p.member, '$[0]') END AS contender,
    ${occurrenceColumns}
  FROM zero p LEFT JOIN numbered r ON p.member IS NOT NULL AND r.id = json_extract(p.member, '$[0]')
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
    sealedPayload.assert(a.size === b.size, { table }, `${label}: ${table} entries ${a.size}/${b.size}`);
    for (const [key, hash] of a) {
      sealedPayload.assert(b.get(key) === hash, { table }, `${label}: ${table} differs at ${key}`);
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
    if (!db.prepare('SELECT 1 FROM main.resolution_dependency_seal WHERE version = 1').get()) {
      throw new CheckUnknown(sealedPayload.check, 'not-sealed', { table: 'resolution_dependency_seal' },
        `${label} has no sealed dependency postings`);
    }
    sealedProducer.assert(!db.prepare(`SELECT 1 FROM main.${posting} WHERE ${invalidProducer} LIMIT 1`).get(),
      { table: posting, subject: 'producer' }, `${label}: invalid producer for dependency posting kind`);
    sealedCoverage.assert(!db.prepare(`SELECT f.path FROM main.files f LEFT JOIN main.${context} c USING (path)
      WHERE c.signature IS NULL OR c.signature = ''
      UNION ALL SELECT c.path FROM main.${context} c LEFT JOIN main.files f USING (path) WHERE f.path IS NULL
      LIMIT 1`).get(), { table: context }, `${label}: extraction signatures do not cover the indexed paths`);
    mayBeEmpty = !db.prepare(`SELECT 1 FROM (${effectiveDependencyInputs}) WHERE status = 'pending' LIMIT 1`).get() && mayBeEmpty;
  }
  counts[context] = compareTable(expected, actual, 'main', context, ['path', 'signature'], [], label, sealedPayload);
  const postings = db => stableRows(db, dependencyPostingRows, [...occurrenceNames, 'kind', 'key', 'empty'],
    ['candidates'], { observe(row) {
      sealedOccurrence.assert(row.file_path !== null, { table: posting, subject: 'occurrence' },
        `${label}: posting has no input occurrence`);
    } });
  counts[posting] = compareRowStreams(postings(expected), postings(actual), posting, label, sealedPayload, mayBeEmpty);
  // Every producer-0 posting, whatever its kind, is compared here.
  const producerless = db => stableRows(db, producerlessPostingRows,
    ['kind', 'key', 'contender', 'empty', 'bound', ...occurrenceNames], ['candidates'], { observe(row) {
      sealedOccurrence.assert(!row.bound || row.file_path !== null, { table: posting, subject: 'occurrence' },
        `${label}: hierarchy-visibility contender has no input occurrence`);
    } });
  counts[`${posting} (producer 0)`] = compareRowStreams(producerless(expected), producerless(actual), posting, label,
    sealedPayload, true);
  return counts;
}

// Change one dependency posting in a copy of the selected base, seal the copy
// again, and require the comparison with the independent base to reject it.
// The unchanged copy must compare equal first, or a broken copy would pass
// every control.
export function checkSealedReceiptControls(expected, actualPath, manifests, scratch) {
  const posting = 'resolution_dependency_posting';
  const dir = mkdtempSync(join(scratch, 'sealed-receipt-control-'));
  const path = join(dir, 'base.db');
  copyFileSync(actualPath, path, constants.COPYFILE_EXCL);
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  const controls = [
    ['planted producer-0 input-operation posting', `INSERT INTO main.${posting} VALUES
      ('input-operation', '["receipt-control"]', 0, 0)`, undefined],
    ['changed producer-0 hierarchy-visibility marker', `UPDATE main.${posting} SET empty = 1
      WHERE kind = 'hierarchy-visibility' AND key = '1' AND producer = 0`, undefined],
    ['planted negative producer', `INSERT INTO main.${posting} VALUES
      ('input-operation', '["receipt-control"]', -1, 0)`, 'producer'],
  ];
  try {
    compareSealedReceipts(expected, db, manifests, 'unchanged copy of the selected base');
    for (const [label, mutation, subject] of controls) {
      db.exec('BEGIN');
      try {
        if (db.prepare(mutation).run().changes !== 1) {
          throw new CheckUnknown((subject === 'producer' ? sealedProducer : sealedPayload).check, 'control-not-planted',
            { table: posting, subject: label }, `${label} control did not change exactly one row`);
        }
        db.exec('INSERT OR IGNORE INTO main.resolution_dependency_seal VALUES (1)');
        const run = () => compareSealedReceipts(expected, db, manifests, `${label} control`);
        const failure = subject === 'producer'
          ? expectCheckFailure(run, 'ROW_MISMATCH', { check: 'rows.sealed-receipts.producer' })
          : expectCheckFailure(run, 'ROW_MISMATCH', { check: 'rows.sealed-receipts.payload' });
        // A payload mismatch has no subject; an invalid producer names 'producer'.
        assert.deepEqual([failure.detail.table, failure.detail.subject], [posting, subject],
          `${label} control failed another check`);
      } finally {
        db.exec('ROLLBACK');
      }
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
  return controls.map(([label]) => label);
}

function compareLogicalRows(expected, actual, namespace, label, check,
  { only = Object.keys(tables), zero = [], published = false, ordered = false } = {}) {
  const counts = {};
  for (const table of only) {
    const { exclude, json } = tables[table];
    const names = columns(expected, 'main', table).filter((name) => !exclude.includes(name));
    const other = columns(actual, namespace, table).filter((name) => !exclude.includes(name));
    schema.assert(other.sort().join('\0') === [...names].sort().join('\0'), { table }, `${label}: ${table} schema`);
    const jsonValue = published || ordered ? value => value : normalizeJson;
    counts[table] = compareTable(expected, actual, namespace, table, names, json, label, check, zero.includes(table), jsonValue);
  }
  return counts;
}

function compareTable(expected, actual, namespace, table, names, json, label, check, mayBeEmpty = false, jsonValue) {
  const a = stableRows(expected, `main.${quote(table)}`, names, json, { jsonValue });
  const b = stableRows(actual, `${namespace}.${quote(table)}`, names, json, { jsonValue });
  return compareRowStreams(a, b, table, label, check, mayBeEmpty);
}

function compareRowStreams(a, b, table, label, check, mayBeEmpty, verifyPopulation) {
  let count = 0, expectedOnly = 0, actualOnly = 0;
  try {
    let left = a.next(), right = b.next();
    while (!left.done || !right.done) {
      const order = left.done ? 1 : right.done ? -1 : rowOrder(left.value, right.value, check, table);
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
  verifyPopulation?.();
  check.assert(!expectedOnly && !actualOnly, { table },
    `${label}: ${table} payload mismatch: ${expectedOnly} expected-only, ${actualOnly} actual-only`);
  if (count === 0 && !mayBeEmpty) {
    throw new CheckUnknown(check.check, 'empty-population', { table }, `${label} enumerated no ${table} rows`);
  }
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
      if (mutant.prepare(sql).run(...args).changes !== 1) {
        throw new CheckUnknown(physicalIds.check, 'control-not-planted', { table }, `${table} control did not change one row`);
      }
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
    origins.assert(!orphan, { table: child, subject: key }, `${label}: ${child}.${key} has an invisible ${parent} origin`);
  }
}

export function comparePhaseSnapshots(expected, actual, { requireSearchPopulation = true } = {}) {
  const phases = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
  for (const dir of [expected, actual]) {
    if (!isDeepStrictEqual(readdirSync(dir).filter(file => file.endsWith('.db')).sort(), phases)) {
      throw new CheckUnknown('rows.phase-snapshots', 'incomplete-snapshots', { path: dir }, `incomplete phase snapshots in ${dir}`);
    }
  }
  for (const phase of phases) {
    const a = new DatabaseSync(join(expected, phase), { readOnly: true });
    const b = new DatabaseSync(join(actual, phase), { readOnly: phase !== phases[0] && phase !== phases.at(-1) });
    try {
      const compare = () => compareRows(a, b, 'main', phase, { published: true, requireSearchPopulation });
      if (phase === phases[0]) checkMutation(a, b, 'unresolved_refs',
        "UPDATE unresolved_refs SET reference_name = reference_name || 'control' WHERE rowid = (SELECT min(rowid) FROM unresolved_refs)");
      if (phase === phases.at(-1)) checkParkedReference(a, b, join(actual, phases[0]));
      if (phase === phases[0] && requireSearchPopulation === true) {
        checkPhaseSearchPosting(b, compare);
      }
      console.log(`c-r2 phase ${phase}: ${JSON.stringify(compare())}`);
    } finally {
      b.close();
      a.close();
    }
  }
}

function checkPhaseSearchPosting(checkpoint, compare) {
  checkpoint.exec('BEGIN');
  try {
    const deleted = checkpoint.prepare(`INSERT INTO nodes_fts (nodes_fts, rowid, id, name, qualified_name, docstring, signature)
      SELECT 'delete', rowid, id, name, qualified_name, docstring, signature FROM main.nodes ORDER BY rowid LIMIT 1`).run();
    if (deleted.changes !== 1) {
      throw new CheckUnknown(searchIndex.check, 'control-not-planted', { table: 'nodes_fts' },
        'raw-phase posting control selected no document');
    }
    const error = expectCheckFailure(compare, 'ROW_MISMATCH', { check: 'rows.search-index' });
    assert.equal(error.detail.table, 'nodes_fts');
  } finally { checkpoint.exec('ROLLBACK'); }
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
    if (!retained) {
      throw new CheckUnknown(payload.check, 'control-not-planted', { table: 'edges' },
        'no retained edge matched its original resolved reference');
    }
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
    if (db.prepare(mutation).run().changes !== 1) {
      throw new CheckUnknown(payload.check, 'control-not-planted', { table }, `${table} control did not affect exactly one row`);
    }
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

// The scoped-sync matrix test reads the reopened reader's search postings and vocabulary through this check.
export { compareSearchIndexes };
