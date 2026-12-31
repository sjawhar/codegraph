import type { SqliteDatabase } from '../db/sqlite-adapter';
import { DEPENDENCY_COVERAGE, readBaseDependencySchedule, readBaseSynthesisEdgeSpan } from './replay-base-schedule';
import { requirePatch } from './replay-patch-proof';
import { requireIntact } from './replay-refusals';
import { OVERLAY_BASE_EDGE_ORDER } from './replay-storage-names';
import { dependencyReceipt } from './resolution-dependencies';
import { DEFERRED_PRODUCERS } from './resolution-producers';

// Keyed replay and an unchanged sync keep prior rows only after these checks.
// Both callers use this module, so a check added here applies to both.

type PriorSchema = 'main' | 'prior_overlay';

/**
 * Exact replay records this key in an overlay it publishes without keyed receipts because
 * the order seed does not order a checkout with a Ruby file (`hasRubyFile` in
 * replay-initial-reference-order.ts). Repair plan D2 says the seed seals or ends in a typed
 * class; for Ruby that waits for b3 (ruby-flow), so the next edit names this reason.
 */
export const UNORDERED_PREDECESSOR_KEY = 'overlay_unordered_reason';
export const UNSUPPORTED_RUBY_REFERENCE_ORDER = 'unsupported-ruby-reference-order';

const EDGE_MASK_GUARDS = ['dependency_mask_edge_insert', 'dependency_mask_edge_update', 'dependency_mask_edge_delete'];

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
 * Check the dependency receipts of the base and of the prior overlay, and the
 * triggers that keep the overlay's edge masks inside those receipts. Every
 * publication route writes dependency coverage, so an overlay without it has an
 * older receipt format; a live overlay must also be in WAL mode. A staged first
 * predecessor is not live.
 */
export function requireProvenPriorReceipts(db: SqliteDatabase, prior: PriorSchema, live: boolean): void {
  const unordered = db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = 'table' AND name = 'project_metadata'`).get() &&
    db.prepare(`SELECT 1 FROM ${prior}.project_metadata WHERE key = ? AND value = ?`)
      .get(UNORDERED_PREDECESSOR_KEY, UNSUPPORTED_RUBY_REFERENCE_ORDER);
  requirePatch(!unordered, UNSUPPORTED_RUBY_REFERENCE_ORDER);
  requireIntact(db.prepare(`SELECT 1 FROM ${prior}.sqlite_schema WHERE type = ? AND name = ?`)
    .get('table', DEPENDENCY_COVERAGE), 'missing-prior-dependency-coverage');
  requireIntact(!live || db.prepare(`PRAGMA ${prior}.journal_mode`).get().journal_mode === 'wal', 'prior-overlay-not-wal');
  requirePatch(dependencyReceipt(db, 'base') === 'sealed', 'damaged-dependency-receipt');
  requirePatch(dependencyReceipt(db, prior) === 'sealed', 'damaged-prior-dependency-receipt');
  const edgeMaskGuards = db.prepare(`SELECT name FROM ${prior}.sqlite_schema
    WHERE type = 'trigger' AND tbl_name = 'mask_edge' AND name IN (?, ?, ?)`).all(...EDGE_MASK_GUARDS);
  requirePatch(edgeMaskGuards.length === EDGE_MASK_GUARDS.length, 'damaged-prior-dependency-receipt');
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

/**
 * A predecessor without the bundle reference order keeps post-extract nodes in
 * place only when its coverage row closes the raw nodes they came from.
 */
export function requirePostExtractGraph(graph: { raw_node_closure?: unknown }): void {
  requirePatch(graph.raw_node_closure === 1, 'unproved-predecessor-post-extract-graph');
}
