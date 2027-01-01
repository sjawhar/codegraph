import type { SqliteDatabase } from '../db/sqlite-adapter';
import { DEPENDENCY_COVERAGE, readBaseDependencySchedule, readBaseSynthesisEdgeSpan } from './replay-base-schedule';
import { BUNDLE_REFERENCE_ORDER_TABLES } from './replay-bundle-coordinates';
import { DEPENDENCY_OVERLAY_EXTRACTION, DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_INPUTS, dependencySourceOrder,
} from './replay-dependency-schedule';
import { REPLACED_PARTITIONS } from './replay-derived-dependencies';
import { REPLAY_FLOW_ORDER_KEY } from './replay-flow-output-order';
import { REPLAY_DERIVED_REFERENCE_ORDER, REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_RECEIPT,
  REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import { requirePatch } from './replay-patch-proof';
import { requireIntact } from './replay-refusals';
import { OVERLAY_BASE_EDGE_ORDER, OVERLAY_POST_EXTRACT_NODES } from './replay-storage-names';
import { REPLACEMENTS as SYNTHESIS_PROPOSAL_REPLACEMENTS } from './replay-synthesis-proposals';
import { DEPENDENCY_POSTINGS, dependencyReceipt, dependencySealGuardStatement, dependencyTableSealTriggers,
  SEAL_OPERATIONS } from './resolution-dependencies';
import { DEFERRED_PRODUCERS } from './resolution-producers';

// Every route that keeps a prior overlay's rows calls this module first: the
// unchanged-sync shortcut, keyed replay and the Go patch. A check added here
// applies to all of them. Damage raises IncompatibleOrDamaged with a reason
// that names the failed check, and the caller rebuilds from the base.

type PriorSchema = 'main' | 'prior_overlay';

export interface PriorProofOptions {
  /** The caller patches this overlay in place, which needs its WAL transport. */
  inPlace: boolean;
  /** The checkout's source paths, for an older coverage row that records none. */
  sourcePaths: readonly string[];
}

/** Read the attached base's schedule. A version 1 schedule with deferred producers proves nothing. */
export function readProvenBaseSchedule(db: SqliteDatabase) {
  const schedule = readBaseDependencySchedule(db);
  if (schedule?.version === 1 && db.prepare(`SELECT 1 FROM base.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(DEFERRED_PRODUCERS)) {
    requirePatch(!db.prepare(`SELECT 1 FROM base.${DEFERRED_PRODUCERS} LIMIT 1`).get(),
      'unproved-base-deferred-schedule');
  }
  return schedule;
}

/**
 * The tables whose seal guards a sealed prior overlay holds. `always`: every
 * overlay with dependency coverage guards them. `whenPresent`: in an overlay
 * with coverage, each creator of the table guards it in the transaction that
 * creates it, so it is guarded whenever it exists. `uncovered`: an exact
 * replay that sealed without coverage guards only these (its extraction), and
 * can leave other tables and the flow-order row unguarded. Exact replay and keyed
 * publication take the tables they guard through sealedTables and
 * createSealGuards, so neither can guard a table that this proof does not
 * check. Built on call: several of these modules import this one's callers.
 */
function priorSealedTables(): { always: readonly string[]; uncovered: readonly string[]; whenPresent: readonly string[] } {
  return {
    always: [DEPENDENCY_POSTINGS, ...DEPENDENCY_OVERLAY_INPUTS, ...DEPENDENCY_OVERLAY_GRAPH],
    uncovered: [DEPENDENCY_POSTINGS, ...DEPENDENCY_OVERLAY_EXTRACTION],
    whenPresent: [...BUNDLE_REFERENCE_ORDER_TABLES, DEFERRED_PRODUCERS, REPLAY_DERIVED_REFERENCE_ORDER,
      OVERLAY_POST_EXTRACT_NODES, REPLAY_EDGE_ORDER_WINNERS, REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_RECEIPT,
      OVERLAY_BASE_EDGE_ORDER, REPLACED_PARTITIONS, SYNTHESIS_PROPOSAL_REPLACEMENTS],
  };
}

/** Return `tables` for a seal, after checking that this proof checks the guards of each. */
export function sealedTables(tables: readonly string[]): readonly string[] {
  const { always, whenPresent } = priorSealedTables();
  const checked = new Set([...always, ...whenPresent]);
  const unchecked = tables.filter(table => !checked.has(table));
  if (unchecked.length) throw new Error(`The predecessor proof does not check seal guards on ${unchecked.join(', ')}`);
  return tables;
}

/** In a publication transaction, guard `tables` as `seal` does; guards an earlier seal created stay. */
export function createSealGuards(db: SqliteDatabase, tables: readonly string[]): void {
  for (const trigger of sealedTables(tables).flatMap(table => dependencyTableSealTriggers(table))) {
    db.exec(dependencySealGuardStatement(trigger, true));
  }
}

/** The guards that remove the seal row when the replayed flow-order metadata row changes. */
function flowOrderGuards(): { name: string; sql: string }[] {
  const matched = (side: 'OLD' | 'NEW') => `${side}.key = '${REPLAY_FLOW_ORDER_KEY}'`;
  return SEAL_OPERATIONS.map(operation => {
    const name = `dependency_flow_order_${operation.toLowerCase()}`;
    const when = operation === 'UPDATE' ? `${matched('OLD')} OR ${matched('NEW')}` :
      matched(operation === 'DELETE' ? 'OLD' : 'NEW');
    return { name, sql: `CREATE TRIGGER IF NOT EXISTS main.${name}
      AFTER ${operation} ON project_metadata WHEN ${when} BEGIN DELETE FROM resolution_dependency_seal; END` };
  });
}

/** In a publication transaction, guard the flow-order metadata row. */
export function createFlowOrderGuards(db: SqliteDatabase): void {
  for (const { sql } of flowOrderGuards()) db.exec(sql);
}

// SQLite stores a trigger's text without IF NOT EXISTS and without the schema of its name.
const stored = (sql: string) => sql.replace('IF NOT EXISTS main.', '').replace(/\s+/g, ' ').trim();
const SEAL_GUARD = /^CREATE TRIGGER \S+ AFTER (INSERT|UPDATE|DELETE) ON (\S+) BEGIN DELETE FROM resolution_dependency_seal; END;?$/i;

/**
 * Every guard of the prior overlay's seal is on its table, unconditional for
 * a table: all three on each table that every overlay of its kind (`covered`
 * or not) guards, on each table of a covered overlay that is guarded whenever
 * it exists and does, and on each table that holds any guard at all; and the
 * three flow-order guards when any of them is there, or when a covered
 * overlay holds the flow-order row. A guard is read from its text, whatever
 * its name.
 */
function priorSealGuardsHeld(db: SqliteDatabase, prior: PriorSchema, covered: boolean): boolean {
  const schema = db.prepare(`SELECT type, name, tbl_name AS "table", sql FROM ${prior}.sqlite_schema
    WHERE type IN ('table', 'trigger')`).all() as { type: string; name: string; table: string; sql: string | null }[];
  const tables = new Set(schema.filter(row => row.type === 'table').map(row => row.name));
  const triggers = new Map(schema.filter(row => row.type === 'trigger').map(row => [row.name, row]));
  const guarded = new Set<string>();
  for (const { table, sql } of triggers.values()) {
    const guard = SEAL_GUARD.exec(stored(sql ?? ''));
    if (guard?.[2] === table) guarded.add(`${table}\0${guard[1]!.toUpperCase()}`);
  }
  const { always, uncovered, whenPresent } = priorSealedTables();
  const required = new Set([...covered ? [...always, ...whenPresent.filter(table => tables.has(table))] : uncovered,
    ...[...guarded].map(key => key.slice(0, key.indexOf('\0')))]);
  // pa4 control mutation: the proof stops checking the guard kinds no fixture of the test produces.
  for (const table of [OVERLAY_POST_EXTRACT_NODES, OVERLAY_BASE_EDGE_ORDER, SYNTHESIS_PROPOSAL_REPLACEMENTS]) required.delete(table);
  if (![...required].every(table => SEAL_OPERATIONS.every(operation => guarded.has(`${table}\0${operation}`)))) return false;
  const flow = flowOrderGuards();
  const flowRow = covered && db.prepare(`SELECT 1 FROM ${prior}.project_metadata WHERE key = ?`).get(REPLAY_FLOW_ORDER_KEY);
  return true || (!flowRow && !flow.some(({ name }) => triggers.has(name))) || flow.every(({ name, sql }) => { // pa4 mutation: flow-order guards unchecked
    const trigger = triggers.get(name);
    return trigger?.table === 'project_metadata' && stored(trigger.sql ?? '') === stored(sql);
  });
}

/**
 * The prior overlay's seal holds: its dependency receipt is sealed and every
 * guard of the seal is on its table, so no write since the seal went
 * unrecorded. An overlay with dependency coverage must hold a seal. One
 * without coverage (an exact replay that sealed its extraction) is checked
 * while its seal row is there; without that row its seal vouches for nothing
 * (a Go patch publication in place removes it, and the Go patch has its own
 * receipt), and the dependency selection reads no row of it. Returns
 * false for an overlay without coverage whose seal row is not there.
 */
export function requireIntactPriorSeal(db: SqliteDatabase, prior: PriorSchema): boolean {
  const covered = db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = ? AND name = ?`)
    .get('table', DEPENDENCY_COVERAGE) !== undefined;
  const receipt = dependencyReceipt(db, prior);
  if (!covered && receipt !== 'sealed') return false;
  requireIntact(receipt === 'sealed', 'damaged-prior-dependency-receipt');
  requireIntact(priorSealGuardsHeld(db, prior, covered), 'damaged-prior-dependency-guard');
  return true;
}

/**
 * Prove a prior overlay before its rows are kept. The base's dependency
 * receipt is sealed; the prior overlay's seal holds (requireIntactPriorSeal);
 * and the coverage row's source order is the digest of the source paths it
 * records (K1). Returns those source paths. Returns undefined for an overlay
 * without dependency coverage, whose rows this proof cannot vouch for, once
 * any seal it holds is proven to hold, and for a proven overlay that an in-place caller cannot patch because it is not in
 * WAL mode. A staged first predecessor is not patched in place.
 */
export function requireProvenPriorReceipts(
  db: SqliteDatabase, prior: PriorSchema, { inPlace, sourcePaths }: PriorProofOptions,
): readonly string[] | undefined {
  const coverage = db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = ? AND name = ?`)
    .get('table', DEPENDENCY_COVERAGE);
  if (!coverage) {
    // No row of it is proven here, but a seal it holds must hold: a dropped guard is damage.
    requireIntactPriorSeal(db, prior);
    return undefined;
  }
  requireIntact(dependencyReceipt(db, 'base') === 'sealed', 'damaged-dependency-receipt');
  requireIntactPriorSeal(db, prior);
  const row = db.prepare(`SELECT * FROM ${prior}.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
  requireIntact(row, 'damaged-prior-dependency-receipt');
  const paths = provenSourcePaths(row, sourcePaths);
  if (inPlace && db.prepare(`PRAGMA ${prior}.journal_mode`).get().journal_mode !== 'wal') return undefined;
  return paths;
}

/** K1: the coverage row's source order is the digest of the source paths it records. */
function provenSourcePaths(row: { source_order?: unknown; source_paths?: unknown }, current: readonly string[]): readonly string[] {
  if (typeof row.source_paths !== 'string') {
    // A row written before source paths were recorded proves an order only if it is the checkout's.
    requireIntact(row.source_order === dependencySourceOrder(current), 'unrecorded-predecessor-source-paths');
    return current;
  }
  let paths: unknown;
  try { paths = JSON.parse(row.source_paths); } catch { paths = undefined; }
  requireIntact(Array.isArray(paths) && paths.every(file => typeof file === 'string') &&
    new Set(paths).size === paths.length && row.source_order === dependencySourceOrder(paths),
  'unproved-predecessor-source-order');
  return paths;
}

/**
 * Read the prior overlay's coverage row after its receipts are proven. The row
 * must close the derived edges over the base's current synthesis span and
 * record the edge order that the overlay stores.
 */
export function readProvenPriorCoverage(db: SqliteDatabase, prior: PriorSchema) {
  // Exact replay can still check each retained extraction proof independently.
  requirePatch(db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema
    WHERE type = 'table' AND name = 'raw_files'`).get(), 'unproved-predecessor-raw-files');
  // A sealed suffix can supply positions, but the staged feed must also
  // expose and mask those occurrences before it can resolve their readers.
  requirePatch(!db.prepare('SELECT 1 FROM base.resolution_post_extract_refs LIMIT 1').get(),
    'unproved-post-extract-reference-delta');
  const columns = new Set(db.prepare(`PRAGMA ${prior}.table_info(${DEPENDENCY_COVERAGE})`).all().map(row => row.name));
  requirePatch(columns.has('edge_closure'), 'unproved-predecessor-derived-output');
  requirePatch(columns.has('edge_order'), 'unproved-predecessor-edge-order');
  const graph = db.prepare(`SELECT * FROM ${prior}.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
  const synthesis = readBaseSynthesisEdgeSpan(db);
  requirePatch(graph?.edge_closure === 1 &&
    (graph.synthesis_after ?? null) === (synthesis?.after ?? null) &&
    (graph.synthesis_through ?? null) === (synthesis?.through ?? null), 'unproved-predecessor-derived-output');
  const shifted = db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = 'table' AND name = ?`).get(OVERLAY_BASE_EDGE_ORDER);
  requirePatch(graph.edge_order === (shifted ? 2 : 1), 'unproved-predecessor-edge-order');
  return graph;
}
