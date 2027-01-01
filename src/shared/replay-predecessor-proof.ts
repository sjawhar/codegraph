import type { SqliteDatabase } from '../db/sqlite-adapter';
import { DEPENDENCY_COVERAGE, readBaseDependencySchedule, readProvenBaseSynthesisEdgeSpan } from './replay-base-schedule';
import { DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_INPUTS, dependencySourceOrder } from './replay-dependency-schedule';
import { requirePatch } from './replay-patch-proof';
import { frameworkReferenceClosure } from './replay-reference-bundles';
import { requireIntact } from './replay-refusals';
import { OVERLAY_BASE_EDGE_ORDER } from './replay-storage-names';
import { dependencyReceipt, dependencySealTriggers } from './resolution-dependencies';
import { DEFERRED_PRODUCERS } from './resolution-producers';

// Every route that keeps a prior overlay's rows calls this module first: the
// unchanged-sync shortcut and keyed replay. A check added here applies to both.
// Damage raises IncompatibleOrDamaged with a reason that names the failed
// check, and the caller rebuilds from the base.

type PriorSchema = 'main' | 'prior_overlay';

export interface PriorProofOptions {
  /** The caller patches this overlay in place, which needs its WAL transport. */
  inPlace: boolean;
  /** The checkout's source paths, for an older coverage row that records none. */
  sourcePaths: readonly string[];
}

/**
 * Exact replay records this key in an overlay it publishes without keyed receipts, with the
 * reason the order seed could not seal (repair plan D2: the seed seals or ends in a typed
 * class). The next edit names the recorded reason as an edit-shape exit and rebuilds from the
 * base. One value is not an edit shape: an engine before the Ruby lift (repair plan D2, PR b3)
 * recorded the value below because its order seed ordered no checkout with a Ruby file. This
 * engine's exact replay seals keyed receipts in a Ruby checkout too, and no writer of this
 * engine records that value, so an overlay that carries it has an older receipt format, which
 * the sync rebuilds from the base (ruling 136 §5; repair plan 1.3 D1).
 */
export const UNORDERED_PREDECESSOR_KEY = 'overlay_unordered_reason';
export const UNSUPPORTED_RUBY_REFERENCE_ORDER = 'unsupported-ruby-reference-order';

/** Read the attached base's schedule. A version 1 schedule with deferred producers proves nothing. */
export function readProvenBaseSchedule(db: SqliteDatabase) {
  const schedule = readBaseDependencySchedule(db);
  if (schedule?.version === 1 && db.prepare(`SELECT 1 FROM base.sqlite_schema
    WHERE type = 'table' AND name = ?`).get(DEFERRED_PRODUCERS)) {
    // The writer stores version 2 exactly when deferred producers exist, and a trigger on
    // them deletes the schedule row on any later write: version 1 beside them is damage.
    requireIntact(!db.prepare(`SELECT 1 FROM base.${DEFERRED_PRODUCERS} LIMIT 1`).get(),
      'damaged-base-deferred-schedule');
  }
  return schedule;
}

/**
 * Prove a prior overlay before its rows are kept. Every publication route writes
 * dependency coverage (repair plan D2), so an overlay without it has an older
 * receipt format. The base's and the prior overlay's dependency receipts are
 * sealed; every trigger that `seal` creates on a keyed predecessor is on its table,
 * so no write since the seal went unrecorded; and the coverage row's source order
 * is the digest of the source paths it records (K1). Returns those source paths.
 * An in-place caller patches the overlay through its WAL transport, so a proven
 * overlay that is not in WAL mode has an engine format it cannot patch. A staged
 * first predecessor is not patched in place.
 */
export function requireProvenPriorReceipts(
  db: SqliteDatabase, prior: PriorSchema, { inPlace, sourcePaths }: PriorProofOptions,
): readonly string[] {
  const unordered: unknown = db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = 'table' AND name = 'project_metadata'`).get() &&
    db.prepare(`SELECT value FROM ${prior}.project_metadata WHERE key = ?`).get(UNORDERED_PREDECESSOR_KEY)?.value;
  requireIntact(unordered !== UNSUPPORTED_RUBY_REFERENCE_ORDER, UNSUPPORTED_RUBY_REFERENCE_ORDER);
  requirePatch(typeof unordered !== 'string', String(unordered));
  requireIntact(db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = ? AND name = ?`)
    .get('table', DEPENDENCY_COVERAGE), 'missing-prior-dependency-coverage');
  requireIntact(dependencyReceipt(db, 'base') === 'sealed', 'damaged-dependency-receipt');
  requireIntact(dependencyReceipt(db, prior) === 'sealed', 'damaged-prior-dependency-receipt');
  const triggers = new Set(db.prepare(`SELECT name, tbl_name FROM ${prior}.sqlite_schema WHERE type = 'trigger'`).all()
    .map(({ name, tbl_name: table }) => `${name}\0${table}`));
  requireIntact(dependencySealTriggers([...DEPENDENCY_OVERLAY_INPUTS, ...DEPENDENCY_OVERLAY_GRAPH])
    .every(({ name, table }) => triggers.has(`${name}\0${table}`)), 'damaged-prior-dependency-guard');
  const row = db.prepare(`SELECT * FROM ${prior}.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
  requireIntact(row, 'damaged-prior-dependency-receipt');
  const paths = provenSourcePaths(row, sourcePaths);
  requireIntact(!inPlace || db.prepare(`PRAGMA ${prior}.journal_mode`).get().journal_mode === 'wal', 'prior-overlay-not-wal');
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
 * must close the derived edges over the base's current synthesis span, with the
 * closure that its framework suffix references record, and record the edge
 * order that the overlay stores. Every coverage writer of this engine writes
 * both columns, and the seal writes the edge order from the overlay's own base
 * edge order table, so a missing column or another edge order is a receipt
 * format or damage (repair plan D2), not an edit shape.
 */
export function readProvenPriorCoverage(db: SqliteDatabase, prior: PriorSchema) {
  // requireProvenPriorReceipts, which every caller runs first, required a seal trigger on raw_files: a miss is a defect.
  if (!db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = 'table' AND name = 'raw_files'`).get()) {
    throw new Error('A proven predecessor has no raw_files table');
  }
  const columns = new Set(db.prepare(`PRAGMA ${prior}.table_info(${DEPENDENCY_COVERAGE})`).all().map(row => row.name));
  // Every coverage writer of this engine creates both columns (sealInitialOverlayDependencySchedule).
  requireIntact(columns.has('edge_closure'), 'unrecorded-predecessor-derived-output');
  requireIntact(columns.has('edge_order'), 'unrecorded-predecessor-edge-order');
  const graph = db.prepare(`SELECT * FROM ${prior}.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
  // Read before edge_closure: a predecessor staged from a base whose sealed span is damaged stores 0 (F9).
  const synthesis = readProvenBaseSynthesisEdgeSpan(db);
  // The row records the span of the base it was sealed over, and a base does not change after
  // its seal: a different span is damage.
  requireIntact((graph?.synthesis_after ?? null) === (synthesis?.after ?? null) &&
    (graph?.synthesis_through ?? null) === (synthesis?.through ?? null), 'damaged-predecessor-synthesis-span');
  // A sealed framework reference table without its seal triggers is damage, as a dependency table
  // without its guard is (`damaged-prior-dependency-guard` above; review M2).
  const closure = frameworkReferenceClosure(db, prior);
  requireIntact(closure !== undefined, 'damaged-prior-framework-reference-guard');
  // The writer records the base's span on every row, and stores edge_closure 0 when it cannot close
  // the derived edges over that healthy span, and the closure that its framework suffix references
  // record otherwise: a different value is an edit shape.
  requirePatch(graph?.edge_closure === closure, 'unproved-predecessor-derived-output');
  // The seal writes the version from the overlay's own base edge order table, which only exact
  // replay creates, before the seal; no later publication changes either.
  const shifted = db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = 'table' AND name = ?`).get(OVERLAY_BASE_EDGE_ORDER);
  requireIntact(graph.edge_order === (shifted ? 2 : 1), 'damaged-predecessor-edge-order');
  return graph;
}
