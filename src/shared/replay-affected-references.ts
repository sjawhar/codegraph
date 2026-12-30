import type { SqliteDatabase } from '../db/sqlite-adapter';
import {
  hasOverlayReferenceProof, overlayReferenceContacts, seekOverlayReferenceProducers,
} from './overlay-reference-dependencies';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { carriedGoProducerCount, sealGoEdgeReceipts, snapshotCarriedGoCalls,
  type CarriedGoCalls } from './go-affected-edge-receipts';
import type { ReplayWork } from './replay-facts';
import { seekAffectedReferenceProducers } from './replay-reference-groups';

const RECEIPT = 'overlay_keyed_failure_batch';
const BASE_RECEIPT = 'reference_keyed_failure_batch';

export interface PriorInputDiscovery {
  paths: readonly string[];
  comparisons: number;
  branchesCompared?: number;
  nodesVisited?: number;
  priorRowsRead?: number;
}

export interface AffectedExecution {
  population: number;
  selected: readonly { path: string; rawId: number }[];
  carried?: CarriedGoCalls;
}

export type AffectedExecutionWork =
  | { result: 'used'; producers: number; retainedProducersCopied: number; retainedPostingsCopied: number; retainedEdgePayloadsCopied: number }
  | { result: 'fallback'; reason: string };

export function planAffectedExecution(
  db: SqliteDatabase, work: ReplayWork, discovery: PriorInputDiscovery | undefined, hasPrior: boolean,
  onlyAddedInputs: boolean, batchSize: number, sourcePaths: readonly string[],
  readRetainedPayloads = true,
): AffectedExecution | undefined {
  const report = (reason: string) => { work.affectedExecution = { result: 'fallback', reason }; };
  report('missing-changed-paths');
  if (!discovery) {
    if (hasPrior) work.overlayAffectedReferences = { postingsVisited: 0, producers: 0, fallback: 'missing-changed-paths' };
    return undefined;
  }
  if (hasPrior && !hasOverlayReferenceProof(db, 'prior_overlay')) {
    work.overlayAffectedReferences = { postingsVisited: 0, producers: 0, pathsCompared: discovery.comparisons,
      pathsVisited: 0, fallback: 'missing-overlay-proof' };
    report('missing-overlay-proof');
    return undefined;
  }
  const contacts = overlayReferenceContacts(db, discovery.paths, hasPrior);
  const overlay = hasPrior ? seekOverlayReferenceProducers(db, contacts, 'prior_overlay') : undefined;
  if (overlay) {
    work.overlayAffectedReferences = { postingsVisited: overlay.postingsVisited, producers: overlay.producers.length,
      pathsCompared: discovery.comparisons, pathsVisited: discovery.paths.length, fallback: overlay.fallback };
  }
  report('changed-input-stream');
  if (!onlyAddedInputs || db.prepare(`SELECT 1 FROM main.mask_path UNION ALL
    SELECT 1 FROM main.mask_node UNION ALL SELECT 1 FROM main.raw_unresolved_refs LIMIT 1`).get()) return undefined;
  const missingReceipt = (schema: 'main' | 'prior_overlay') => db.prepare(`SELECT 1 FROM json_each(?) p
    CROSS JOIN ${schema}.raw_files f ON f.path = p.value
    WHERE NOT EXISTS (SELECT 1 FROM ${schema}.${EXTRACTION_RECEIPT} r WHERE r.path = f.path) LIMIT 1`)
    .get(JSON.stringify(discovery.paths));
  if (missingReceipt('main') || (hasPrior && missingReceipt('prior_overlay'))) return undefined;

  report('missing-base-batch-proof');
  if (!hasBatchTable(db, 'base', BASE_RECEIPT)) return undefined;
  const proof = db.prepare(`SELECT population, ordered_paths FROM base.${BASE_RECEIPT} WHERE version = 2`).get();
  const population = proof?.population;
  if (!Number.isSafeInteger(population) || population < 1 || population > batchSize ||
      typeof proof?.ordered_paths !== 'string') return undefined;
  const ordered: unknown = JSON.parse(proof.ordered_paths);
  if (!Array.isArray(ordered) || ordered.length === 0 || ordered.length > population ||
      ordered.some(file => typeof file !== 'string') || new Set(ordered).size !== ordered.length) return undefined;
  // Git can move a byte-identical file from the tracked to the untracked
  // portion of discovery. Base raw IDs are fresh ordinals only if the
  // relative order of the inherited reference-bearing paths still holds.
  report('changed-reference-order');
  const inherited = new Set(ordered);
  const discovered = sourcePaths.filter(file => inherited.has(file));
  if (discovered.length !== ordered.length || discovered.some((file, rank) => file !== ordered[rank])) return undefined;
  report('missing-base-batch-proof');
  const base = seekAffectedReferenceProducers(db, contacts);
  work.affectedReferences = { postingsVisited: base.postingsVisited, producers: base.producers.length, fallback: base.fallback };
  if (base.fallback || base.coverage?.population !== population || base.producers.some(producer =>
    producer.phase !== 'dependent' || producer.batch !== 0 || producer.outcome !== 'failed' || producer.rawId > population)) return undefined;

  const selected = new Map<number, { path: string; rawId: number }>();
  let replacements = 0;
  if (hasPrior) {
    report('missing-overlay-batch-proof');
    if (!hasBatchTable(db, 'prior_overlay', RECEIPT)) return undefined;
    const batch = db.prepare(`SELECT replacements FROM prior_overlay.${RECEIPT} WHERE version = 1`).get();
    if (!batch || !Number.isSafeInteger(batch.replacements) ||
        batch.replacements < overlay!.producers.length || batch.replacements > population) return undefined;
    replacements = batch.replacements;
    for (const { identity } of overlay!.producers) {
      if (identity.origin !== 'base' || identity.rawId > population) return undefined;
      selected.set(identity.rawId, { path: identity.path, rawId: identity.rawId });
    }
  }
  for (const { rawId, path } of base.producers) {
    if (!selected.has(rawId)) selected.set(rawId, { path, rawId });
  }
  const orderedProducers = [...selected.values()].sort((a, b) => a.rawId - b.rawId);
  if (replacements > 0) {
    const replaced = db.prepare(`SELECT 1 FROM prior_overlay.overlay_reference_producers WHERE base_raw_id = ?`);
    for (const { rawId } of orderedProducers) if (replaced.get(rawId)) replacements--;
  }
  if (replacements === 0 || !readRetainedPayloads) return { population, selected: orderedProducers };
  report('unproved-retained-outcome');
  // Mask base-selected replacements as well as matches in prior postings.
  const carried = snapshotCarriedGoCalls(db, orderedProducers.map(({ rawId }) => rawId), replacements, population);
  return carried && { population, selected: orderedProducers, carried };
}

function hasBatchTable(db: SqliteDatabase, schema: 'base' | 'prior_overlay', name: string): boolean {
  return db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

export function sealAffectedExecution(db: SqliteDatabase, selected: number, reusedBase: number): void {
  const replacements = db.prepare('SELECT count(*) AS n FROM main.overlay_reference_producers').get().n;
  if (replacements + reusedBase !== selected + carriedGoProducerCount(db)) return;
  db.transaction(() => {
    db.exec(`CREATE TABLE main.${RECEIPT} (version INTEGER PRIMARY KEY, replacements INTEGER NOT NULL);
      ${['overlay_reference_proof', 'overlay_reference_producers', 'overlay_reference_posting', EXTRACTION_RECEIPT,
        'raw_files', 'raw_nodes', 'raw_unresolved_refs'].flatMap(table => ['INSERT', 'UPDATE', 'DELETE'].map(op =>
        `CREATE TRIGGER ${RECEIPT}_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
          BEGIN DELETE FROM ${RECEIPT}; END;`)).join('\n')}`);
    sealGoEdgeReceipts(db, RECEIPT);
    db.prepare(`INSERT INTO main.${RECEIPT} VALUES (1, ?)`).run(replacements);
  })();
}
