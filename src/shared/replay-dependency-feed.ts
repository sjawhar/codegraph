import { referenceNameTail } from '../db/reference-tail';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { ResolutionResult } from '../resolution/types';
import type { Edge } from '../types';
import {
  affectsResolutionVisibility, DEPENDENCY_BATCH_DELTA, DEPENDENCY_BATCHES, DEPENDENCY_COVERAGE, DEPENDENCY_FILES,
  dependencySourceOrder, readBaseDependencySchedule,
} from './replay-dependency-schedule';
import type { DependencySelection } from './replay-dependency-selection';
import type { DependencyExecutionWork, ReplayWork } from './replay-facts';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import type { ReplayGroupAdmission, ReplayReferenceGroup } from './replay-reference-groups';
import { REFERENCE_FIELDS, referenceFromRow, type ReplayReferenceFeed, type ReplayReferenceWrites } from './replay-references';
import { DEPENDENCY_POSTINGS, dependencyReceipt } from './resolution-dependencies';
import { DEFERRED_PRODUCERS, prepareResolutionEdgeCandidateLookup, type DeferredReferencePhase, type ReferencePhase } from './resolution-producers';

export { DEPENDENCY_COVERAGE } from './replay-dependency-schedule';

export class UnprovedDependencyFeed extends Error {}

export interface DependencyFeedOptions {
  hasPrior: boolean;
  batchSize: number;
  /** The caller verified the prior-relative fact selection and resolver's operation scope. */
  complete: boolean;
  sourcePaths: readonly string[];
  changedPaths: readonly string[];
  /** Expose completed prerequisite admissions before the next exact batch. */
  retainedInPlace?: { afterBatch(batch: number): void; linked(): void; afterDeferred(phase: DeferredReferencePhase): void };
}

interface DependencyFeedWork extends DependencyExecutionWork {
  scheduleBatchesRead: number;
  schedulePathsRead: number;
  touchedSlotSeeks: number;
  rawEdgeRowsRead: number;
  baseEdgeRowsRead: number;
  touchedBaseNodeRowsRead: number;
  touchedBaseRawEdgeRowsRead: number;
  baseCoverageProducerRowsRead: number;
  priorRawEdgeRowsRead: number;
  priorProducerRowsRead: number;
  priorPostingRowsRead: number;
  priorAttemptRowsRead: number;
  priorFailureRowsRead: number;
  priorFailureDeltasRead: number;
  exactAttemptRowsRead: number;
  exactPostingRowsRead: number;
  priorProducerRowsCopied: number;
  priorPostingRowsCopied: number;
  priorAttemptRowsCopied: number;
  retainedEdgeWrites: number;
  retainedEdgeActivations: number;
  retainedFailureWrites: number;
  selectedDeferred: number;
  deferredAttempts: number;
}

export interface DependencyFeedPlan {
  readonly stats: Readonly<DependencyFeedWork>;
  /** In-place mode returns the predecessor's outcome and ordered attempts for each selected raw ID. */
  readonly previous?: ReadonlyMap<number, Producer & { readonly attempts: readonly Attempt[] }>;
  settleDeferred?(phase: DeferredReferencePhase, result: ResolutionResult): void;
  /** Call only after post-extract hooks are known to leave the ordered input and graph visibility intact. */
  prepare(): ReplayReferenceFeed;
  /** Call after the full-index driver and before sealing dependency capture. */
  seal(): void;
}

interface Batch {
  batch: number;
  phase: ReferencePhase;
  first_raw: number;
  last_raw: number;
  population: number;
  failed: number;
  deferred?: number;
}

type Producer = Pick<Batch, 'phase' | 'batch'> & { raw_id: number; outcome: 'resolved' | 'failed' | 'deferred' };
type Attempt = Pick<Batch, 'batch'> & { phase: ReferencePhase | DeferredReferencePhase; raw_id: number; attempt: number } & {
  source: string; target: string; kind: Edge['kind']; metadata: string | null;
  line: number | null; column: number | null; provenance: Edge['provenance'] | null;
};

const attemptFields = (table: string) => `${table}.source, ${table}.target, ${table}.kind, ${table}.metadata,
  ${table}.line, ${table}.col AS column, ${table}.provenance`;
const REFERENCE_COLUMNS = REFERENCE_FIELDS.split(', ');
const FAILURE_FIELDS = `${REFERENCE_FIELDS}, status, name_tail`;
const payload = (edge: Attempt) => [edge.source, edge.target, edge.kind, edge.metadata, edge.line, edge.column, edge.provenance];
const identity = (edge: Attempt | Edge) => [edge.source, edge.target, edge.kind, edge.line ?? -1, edge.column ?? -1];

function proved(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new UnprovedDependencyFeed(reason);
}

function readSchedule(db: SqliteDatabase, stats: DependencyFeedWork, options: DependencyFeedOptions) {
  const receipt = readBaseDependencySchedule(db);
  proved(receipt, 'missing-base-dependency-schedule');
  proved(receipt.version === 1 && !receipt.visibility || options.retainedInPlace, 'unproved-copy-of-staged-output');
  const batches = db.prepare(`SELECT * FROM base.${DEPENDENCY_BATCHES} ORDER BY batch`).all() as Batch[];
  stats.scheduleBatchesRead = batches.length;
  let scheduled = 0;
  let deferred = 0;
  for (const [i, batch] of batches.entries()) {
    const previous = batches[i - 1];
    proved(batch.batch === i && (batch.phase === 'prerequisite' || batch.phase === 'dependent') &&
      [batch.first_raw, batch.last_raw, batch.population, batch.failed].every(Number.isSafeInteger) &&
      batch.first_raw > 0 && batch.last_raw >= batch.first_raw && batch.last_raw <= receipt.population &&
      batch.population > 0 && batch.population <= options.batchSize && batch.population <= batch.last_raw - batch.first_raw + 1 &&
      batch.failed >= 0 && batch.failed <= batch.population &&
      (receipt.version === 1 ? (batch.deferred ?? 0) === 0 :
        batch.deferred !== undefined && Number.isSafeInteger(batch.deferred) && batch.deferred >= 0 &&
        batch.deferred + batch.failed <= batch.population && (batch.phase === 'dependent' || batch.deferred === 0)) &&
      !(previous?.phase === 'dependent' && batch.phase === 'prerequisite') &&
      (previous?.phase !== batch.phase || previous.last_raw < batch.first_raw && previous.population === options.batchSize),
    'changed-dependency-batches');
    scheduled += batch.population;
    deferred += batch.deferred ?? 0;
  }
  proved(scheduled === receipt.population && (receipt.version === 2) === (deferred > 0), 'changed-dependency-population');

  if (!options.retainedInPlace) {
    // The existing stage order comes from the verified source scan. Files with
    // zero slots may come and go without shifting a reference's original rank.
    const paths = db.prepare(`SELECT f.path, p.position, p.changed FROM base.${DEPENDENCY_FILES} f
      LEFT JOIN temp.replay_path p ON p.path = f.path ORDER BY f.first_raw`);
    let previousPosition = -1;
    for (const row of paths.iterate()) {
      stats.schedulePathsRead++;
      proved(row.changed === 0 && row.position > previousPosition && options.sourcePaths[row.position] === row.path,
        'changed-dependency-slot-order');
      previousPosition = row.position;
    }
    proved(!db.prepare('SELECT 1 FROM main.raw_unresolved_refs LIMIT 1').get(), 'local-dependency-slots');
  }
  return { total: scheduled, batches, visibility: receipt.visibility };
}

function hierarchyReaders(db: SqliteDatabase, selected: Set<number>, sources: Set<string>, stats: DependencyFeedWork) {
  const base = db.prepare(`SELECT producer FROM base.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
  const prior = db.prepare(`SELECT producer FROM prior_overlay.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
  const names = db.prepare(`SELECT name FROM base.nodes WHERE id = ?
    UNION SELECT name FROM prior_overlay.nodes WHERE id = ?
    UNION SELECT name FROM main.nodes WHERE id = ?`);
  const contacts = new Set<string>();
  const seek = (kind: string, key: string) => {
    const contact = `${kind}\0${key}`;
    if (contacts.has(contact)) return;
    contacts.add(contact);
    for (const source of [base, prior]) {
      for (const row of source.iterate(kind, key)) {
        stats.postingReads++;
        selected.add(row.producer);
      }
    }
  };
  return (id: string) => {
    if (sources.has(id)) return;
    sources.add(id);
    seek('extends', id);
    seek('supertype', id);
    seek('hierarchy', id);
    for (const { name } of names.iterate(id, id, id)) seek('supertype-name', name);
  };
}

/** Build the original batch windows with only selected raw inputs in `rows`. */
export function planDependencyFeed(
  db: SqliteDatabase, selection: DependencySelection, work: ReplayWork, admission: ReplayGroupAdmission,
  writes: ReplayReferenceWrites, admit: (group: ReplayReferenceGroup) => void, options: DependencyFeedOptions,
): DependencyFeedPlan | undefined {
  const stats: DependencyFeedWork = {
    route: 'fallback', producerVisits: 0, postingReads: selection.basePostings + selection.overlayPostings,
    exactAttempts: 0, donorBytes: 0, scheduleBatchesRead: 0, schedulePathsRead: 0, touchedSlotSeeks: 0,
    rawEdgeRowsRead: 0, baseEdgeRowsRead: 0, touchedBaseNodeRowsRead: 0, touchedBaseRawEdgeRowsRead: 0,
    baseCoverageProducerRowsRead: 0, priorRawEdgeRowsRead: 0, priorProducerRowsRead: 0,
    priorPostingRowsRead: 0, priorAttemptRowsRead: 0,
    priorFailureRowsRead: 0, priorFailureDeltasRead: 0, priorProducerRowsCopied: 0, priorPostingRowsCopied: 0,
    priorAttemptRowsCopied: 0, exactAttemptRowsRead: 0, exactPostingRowsRead: 0,
    retainedEdgeWrites: 0, retainedEdgeActivations: 0, retainedFailureWrites: 0,
    selectedDeferred: 0, deferredAttempts: 0,
  };
  work.dependencyExecution = stats;
  try {
    return plan(db, selection, work, admission, writes, admit, options, stats);
  } catch (error) {
    stats.reason = error instanceof UnprovedDependencyFeed ? error.message : 'unreadable-dependency-schedule';
    return undefined;
  }
}

function plan(
  db: SqliteDatabase, selection: DependencySelection, work: ReplayWork, admission: ReplayGroupAdmission,
  writes: ReplayReferenceWrites, admit: (group: ReplayReferenceGroup) => void, options: DependencyFeedOptions,
  stats: DependencyFeedWork,
): DependencyFeedPlan {
  const { hasPrior, batchSize, retainedInPlace } = options;
  proved(options.complete && options.changedPaths.length &&
    (retainedInPlace ? hasPrior && selection.existingFiles && selection.alignedSlots : selection.changedOccurrences === 0) &&
    Number.isSafeInteger(batchSize) && batchSize > 0, 'unproved-dependency-inputs');
  proved(dependencyReceipt(db, 'base') === 'sealed', 'missing-base-dependency-receipt');
  const { total, batches, visibility } = readSchedule(db, stats, options);
  const findBaseCompetitors = prepareResolutionEdgeCandidateLookup(db);
  proved(findBaseCompetitors, 'missing-base-edge-competitors');

  if (hasPrior) {
    proved(dependencyReceipt(db, 'prior_overlay') === 'sealed', 'missing-prior-dependency-receipt');
    const hasCoverage = db.prepare("SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?").get(DEPENDENCY_COVERAGE);
    proved(hasCoverage && db.prepare(`SELECT 1 FROM prior_overlay.${DEPENDENCY_COVERAGE} WHERE version = 1`).get() &&
      (retainedInPlace || !db.prepare('SELECT 1 FROM prior_overlay.raw_unresolved_refs LIMIT 1').get()), 'missing-prior-dependency-coverage');
    if (retainedInPlace) {
      const order = db.prepare(`SELECT source_order FROM prior_overlay.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
      proved(order?.source_order === dependencySourceOrder(options.sourcePaths), 'changed-dependency-slot-order');
      stats.touchedSlotSeeks = options.changedPaths.length;
      const rawVisibility = db.prepare(`SELECT 1 FROM prior_overlay.raw_edges INDEXED BY dependency_overlay_raw_edge_kind
        WHERE kind IN ('extends', 'implements') LIMIT 1`).get();
      if (rawVisibility) stats.priorRawEdgeRowsRead++;
      proved(!rawVisibility, 'prior-raw-dependency-visibility');
      const attemptVisibility = db.prepare(`SELECT 1 FROM prior_overlay.resolution_edge_attempts
        INDEXED BY dependency_overlay_attempt_visibility WHERE kind IN ('extends', 'implements')
        ${visibility ? "AND phase <> 'prerequisite'" : ''} LIMIT 1`).get();
      if (attemptVisibility) stats.priorAttemptRowsRead++;
      proved(!attemptVisibility, 'prior-linked-dependency-visibility');
    } else {
      // Removing an inheritance edge is just as visible to a later batch as adding one.
      const rawEdges = db.prepare(`SELECT count(*) AS population,
        coalesce(max(kind IN ('extends', 'implements')), 0) AS visible FROM prior_overlay.raw_edges`).get();
      stats.priorRawEdgeRowsRead = rawEdges.population;
      proved(rawEdges.visible === 0, 'prior-raw-dependency-visibility');
    }
  }

  const readBaseProducer = db.prepare('SELECT raw_id, phase, batch, outcome FROM base.resolution_reference_producers WHERE raw_id = ?');
  const haveBaseDeferred = db.prepare('SELECT 1 FROM base.sqlite_schema WHERE name = ?').get(DEFERRED_PRODUCERS);
  const havePriorDeferred = retainedInPlace && db.prepare('SELECT 1 FROM prior_overlay.sqlite_schema WHERE name = ?').get(DEFERRED_PRODUCERS);
  const readBaseDeferred = haveBaseDeferred && db.prepare(`SELECT phase, outcome FROM base.${DEFERRED_PRODUCERS} WHERE raw_id = ?`);
  const readPriorDeferred = havePriorDeferred && db.prepare(`SELECT phase, outcome FROM prior_overlay.${DEFERRED_PRODUCERS} WHERE raw_id = ?`);
  const validProducer = (row: Producer | undefined): row is Producer => {
    const batch = row && batches[row.batch];
    return !!batch && row.phase === batch.phase && row.raw_id >= batch.first_raw && row.raw_id <= batch.last_raw &&
      (row.outcome === 'resolved' || row.outcome === 'failed' ||
        !!retainedInPlace && row.phase === 'dependent' && row.outcome === 'deferred');
  };
  const exact = new Map<number, Producer>();
  const prior = new Map<number, Producer>();
  const slotsByBatch = batches.map(() => new Map<number, Producer>());
  const readPriorProducer = retainedInPlace && db.prepare(`SELECT raw_id, phase, batch, outcome
    FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?`);
  const selected = new Set(selection.producers);
  const visibilitySources = new Set<string>();
  const seekReaders = visibility && hierarchyReaders(db, selected, visibilitySources, stats);
  if (seekReaders) {
    for (const schema of ['base', 'prior_overlay']) {
      const incoming = db.prepare(`SELECT source FROM ${schema}.edges INDEXED BY idx_edges_target_kind
        WHERE target = ? AND kind IN ('extends', 'implements')`);
      for (const node of selection.changedNodes) {
        for (const edge of incoming.iterate(node)) {
          if (schema === 'base') stats.baseEdgeRowsRead++;
          else stats.priorAttemptRowsRead++;
          seekReaders(edge.source);
        }
      }
    }
  }
  const basalWiring = visibility && db.prepare(`SELECT e.source FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
    CROSS JOIN base.edges e ON e.id = a.edge_id
    WHERE a.raw_id = ? AND a.phase = 'prerequisite' AND e.kind IN ('extends', 'implements')`);
  const priorWiring = visibility && db.prepare(`SELECT source FROM prior_overlay.resolution_edge_attempts INDEXED BY resolution_attempts_producer
    WHERE raw_id = ? AND phase = 'prerequisite' AND kind IN ('extends', 'implements')`);
  for (const id of selected) {
    proved(Number.isSafeInteger(id) && id > 0 && !exact.has(id), 'unsupported-dependency-producer');
    const row = readBaseProducer.get(id) as Producer | undefined;
    if (row) stats.producerVisits++;
    proved(retainedInPlace || row?.outcome !== 'deferred', 'selected-deferred-producer');
    proved(validProducer(row), 'missing-base-dependency-producer');
    exact.set(id, row);
    slotsByBatch[row.batch]!.set(id, row);
    const previous = readPriorProducer && readPriorProducer.get(id) as Producer | undefined;
    if (previous) {
      stats.priorProducerRowsRead++;
      proved(validProducer(previous) && previous.phase === row.phase && previous.batch === row.batch,
        'changed-prior-dependency-slots');
      prior.set(id, previous);
    }
    if ((previous || row).outcome === 'deferred') stats.selectedDeferred++;
    if (seekReaders && row.phase === 'prerequisite') {
      const wiring = previous ? priorWiring : basalWiring;
      proved(wiring, 'missing-prerequisite-admissions');
      for (const edge of wiring.iterate(id)) {
        if (previous) stats.priorAttemptRowsRead++;
        else stats.baseEdgeRowsRead++;
        seekReaders(edge.source);
      }
    }
  }
  if (hasPrior && !retainedInPlace) {
    for (const row of db.prepare('SELECT raw_id, phase, batch, outcome FROM prior_overlay.resolution_reference_producers').iterate() as Iterable<Producer>) {
      stats.priorProducerRowsRead++;
      const basal = exact.get(row.raw_id) ?? readBaseProducer.get(row.raw_id) as Producer | undefined;
      if (basal && !exact.has(row.raw_id)) stats.baseCoverageProducerRowsRead++;
      proved(validProducer(row) && validProducer(basal) && row.phase === basal.phase && row.batch === basal.batch,
        'changed-prior-dependency-slots');
      prior.set(row.raw_id, row);
      slotsByBatch[row.batch]!.set(row.raw_id, basal);
    }
  }

  const priorInsertion = havePriorDeferred ? 'a.inserted AS inserted,' : '';
  const allPriorAttempts = hasPrior && db.prepare(`SELECT a.raw_id, a.phase, a.batch, a.attempt, ${priorInsertion} ${attemptFields('a')}
    FROM prior_overlay.resolution_edge_attempts a INDEXED BY resolution_attempts_producer
    WHERE a.raw_id = ? ORDER BY a.phase, a.batch, a.attempt`);
  const findPriorCompetitors = hasPrior && db.prepare(`SELECT raw_id FROM prior_overlay.resolution_edge_attempts
    INDEXED BY resolution_attempts_identity WHERE source = ? AND target = ? AND kind = ? AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`);
  const hasRetainedBaseCompetitor = (edge: Attempt | Edge, baseWinner?: number) => {
    const rows = findBaseCompetitors({ ...edge, line: edge.line ?? undefined, column: edge.column ?? undefined });
    stats.baseEdgeRowsRead += rows.length;
    const retained = rows.filter(row => row.rawId === null ||
      !prior.has(row.rawId) && !exact.has(row.rawId) && !(readPriorProducer && readPriorProducer.get(row.rawId)));
    // A base interval never inserts a duplicate. Its original winner can
    // still write the edge at the exact slot that beat these attempts.
    return retained.length > 0 && !(baseWinner !== undefined &&
      rows.some(row => row.rawId === baseWinner && row.outcome === 'inserted') &&
      retained.every(row => row.rawId !== null && row.outcome === 'duplicate'));
  };
  const hasRetainedPriorCompetitor = (edge: Attempt | Edge) => {
    const rows = findPriorCompetitors ? findPriorCompetitors.all(...identity(edge)) : [];
    stats.priorAttemptRowsRead += rows.length;
    return rows.some(row => !exact.has(row.raw_id));
  };

  // A retained base interval bypasses normal INSERT OR IGNORE, so a local
  // extraction attempt at the same identity needs the exact admission path.
  for (const raw of db.prepare('SELECT source, target, kind, line, col AS column FROM main.raw_edges').iterate()) {
    stats.rawEdgeRowsRead++;
    proved(!affectsResolutionVisibility(raw.kind), 'raw-dependency-visibility');
    proved(!hasRetainedBaseCompetitor(raw) && !hasRetainedPriorCompetitor(raw),
      'raw-edge-competes-with-retained-producer');
  }
  {
    // A removed raw winner can expose an old, unselected resolution attempt.
    // Seek the old raw identities in the touched files as well as the new ones.
    const extraction = hasPrior ? db.prepare(`SELECT edges_after, edges_through
      FROM prior_overlay.${EXTRACTION_RECEIPT} WHERE path = ?`) : undefined;
    const priorRawEdges = hasPrior ? db.prepare(`SELECT source, target, kind, line, col AS column
      FROM prior_overlay.raw_edges WHERE id > ? AND id <= ?`) : undefined;
    const basalOwners = db.prepare(`SELECT id FROM base.nodes INDEXED BY idx_nodes_file_path WHERE file_path = @path
      UNION SELECT id FROM base.raw_nodes INDEXED BY raw_nodes_file WHERE file_path = @path`);
    const basalRawEdges = db.prepare(`SELECT e.source, e.target, e.kind, e.line, e.col AS column
      FROM base.edges e INDEXED BY idx_edges_source_kind
      WHERE e.source = @source AND e.id <= (SELECT max_order FROM base.raw_edges_scope)
        AND NOT EXISTS (SELECT 1 FROM base.raw_edges_mask m WHERE m.id = e.id)
        AND NOT EXISTS (SELECT 1 FROM base.raw_edges p WHERE p.id = e.id)
      UNION ALL SELECT source, target, kind, line, col FROM base.raw_edges INDEXED BY raw_edges_source_kind
        WHERE source = @source`);
    const checkWithdrawal = (raw: Edge) => {
      proved(!hasRetainedBaseCompetitor(raw) && !hasRetainedPriorCompetitor(raw), 'withdrawn-raw-edge-competes-with-retained-producer');
    };
    for (const path of options.changedPaths) {
      const range = extraction?.get(path);
      if (range && priorRawEdges) {
        for (const edge of priorRawEdges.iterate(range.edges_after, range.edges_through)) {
          stats.priorRawEdgeRowsRead++;
          checkWithdrawal(edge);
        }
      } else {
        for (const { id } of basalOwners.iterate({ path })) {
          stats.touchedBaseNodeRowsRead++;
          for (const edge of basalRawEdges.iterate({ source: id })) {
            stats.touchedBaseRawEdgeRowsRead++;
            checkWithdrawal(edge);
          }
        }
      }
    }
  }

  const oldBaseAttempts = db.prepare(`SELECT a.raw_id, a.phase, a.batch, a.attempt,
      a.outcome AS admission, a.uses_final_edge AS finalPayload, ${attemptFields('e')}
    FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
    LEFT JOIN base.edges e ON e.id = a.edge_id WHERE a.raw_id = ? ORDER BY a.phase, a.batch, a.attempt`);
  const oldAttempts = (row: Producer, baseWinnersOnly = false): Attempt[] => {
    const fromPrior = prior.has(row.raw_id);
    const statement = fromPrior ? allPriorAttempts : oldBaseAttempts;
    proved(statement, 'missing-prior-edge-attempts');
    const recorded = statement.all(row.raw_id) as (Attempt & { admission?: string; finalPayload?: number; inserted?: number })[];
    const attempts = fromPrior ? recorded.filter(edge => edge.inserted !== 0) : retainedInPlace || baseWinnersOnly
      ? recorded.filter(edge => edge.admission === 'inserted') : recorded;
    if (fromPrior) stats.priorAttemptRowsRead += recorded.length;
    else {
      stats.baseEdgeRowsRead += recorded.length;
      proved(attempts.every(edge => edge.admission === 'inserted' && edge.finalPayload === 1),
        'selected-base-edge-admission-exception');
    }
    const previous = prior.get(row.raw_id) ?? row;
    const deferred = previous.outcome === 'deferred' && (fromPrior ? readPriorDeferred : readBaseDeferred);
    const settlement = deferred ? deferred.get(row.raw_id) : undefined;
    proved(previous.outcome !== 'deferred' || settlement &&
      (settlement.phase === 'conformance' || settlement.phase === 'this-member') &&
      (settlement.outcome === 'resolved' || settlement.outcome === 'failed'), 'missing-predecessor-deferred-settlement');
    proved(((settlement?.outcome ?? previous.outcome) === 'resolved' || !attempts.length) && attempts.every(edge =>
      edge.phase === (settlement?.phase ?? row.phase) && edge.batch === (settlement ? 0 : row.batch) &&
        (!affectsResolutionVisibility(edge.kind) || visibility && row.phase === 'prerequisite')), 'unsupported-prior-edge-attempt');
    return attempts;
  };
  const previous = retainedInPlace ? new Map<number, Producer & { readonly attempts: readonly Attempt[] }>() : undefined;
  if (previous) {
    const oldIdentities = new Set<string>();
    for (const row of exact.values()) {
      const attempts = oldAttempts(row);
      for (const edge of attempts) {
        const key = JSON.stringify(identity(edge));
        proved(!oldIdentities.has(key) && !hasRetainedBaseCompetitor(edge) && !hasRetainedPriorCompetitor(edge),
          'unproved-prior-edge-competitor');
        oldIdentities.add(key);
      }
      previous.set(row.raw_id, { ...(prior.get(row.raw_id) ?? row), attempts });
    }
  }
  const priorDeferredDelta = !!retainedInPlace && db.prepare(`PRAGMA prior_overlay.table_info(${DEPENDENCY_BATCH_DELTA})`)
    .all().some(column => column.name === 'deferred');
  const readPriorDelta = retainedInPlace && db.prepare(`SELECT failed, ${priorDeferredDelta ? 'deferred' : '0 AS deferred'}
    FROM prior_overlay.${DEPENDENCY_BATCH_DELTA} WHERE batch = ?`);
  const baseBound = (order: 'ASC' | 'DESC') => db.prepare(`SELECT raw_id, edge_id
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_dependency_input
    WHERE outcome = 'inserted' AND phase = ? AND batch = ? AND raw_id BETWEEN ? AND ?
    ORDER BY raw_id ${order}, attempt ${order} LIMIT 1`);
  const firstBaseEdge = baseBound('ASC');
  const lastBaseEdge = baseBound('DESC');
  const hasName = db.prepare('SELECT 1 FROM nodes WHERE name = ? LIMIT 1');
  const hasNode = db.prepare('SELECT 1 FROM nodes WHERE id = ?');
  const findVisibleEdge = db.prepare(`SELECT id FROM edges WHERE source = ? AND target = ? AND kind = ?
    AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`);
  const putEdge = db.prepare('INSERT INTO edges (source, target, kind, metadata, line, col, provenance) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const getRaw = db.prepare(retainedInPlace
    ? `SELECT id, ${REFERENCE_FIELDS}, name_tail FROM temp.dependency_raw_refs WHERE id = ?`
    : `SELECT id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs WHERE rowid = ?`);
  const baseFailure = db.prepare("SELECT name_tail FROM base.unresolved_refs WHERE id = ? AND status = 'failed'");
  const completePending = retainedInPlace && db.prepare(`UPDATE main.unresolved_refs SET status = 'failed', name_tail = ?
    WHERE id = ? AND status = 'pending'`);
  const removePending = retainedInPlace && db.prepare("DELETE FROM main.unresolved_refs WHERE id = ? AND status = 'pending'");
  const priorFailure = hasPrior && !retainedInPlace && db.prepare(`SELECT ${FAILURE_FIELDS} FROM prior_overlay.unresolved_refs WHERE id = ?`);
  const priorMasksFailure = hasPrior && !retainedInPlace && db.prepare('SELECT 1 FROM prior_overlay.mask_ref WHERE base_id = ?');
  // Prepared during planning, before the caller necessarily creates current capture tables.
  const putFailure = db.prepare(`INSERT INTO main.unresolved_refs (id, ${FAILURE_FIELDS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const exactPayloads = new Map<number, Record<string, unknown>>();
  const batchesByPhase = {
    prerequisite: batches.filter(batch => batch.phase === 'prerequisite'),
    dependent: batches.filter(batch => batch.phase === 'dependent'),
  };
  const next = { prerequisite: 0, dependent: 0 };
  const exactEdgeCounts = new Map<number, number>();
  const exactEdgeIdentities = new Set<string>();
  const exactTargets = new Map<number, Set<string>>();
  let linked = 0;
  let active: Batch | undefined;
  let carriedGroups = new Map<ReplayReferenceGroup, Attempt[]>();
  let retainedPriorFailures: number[] = [];
  let prepared = false;
  let retainedLinked = false;
  const pendingDeferred = new Set<number>();
  let deferredStep = 0;

  function finishLinking(): void {
    if (!retainedInPlace || retainedLinked || linked !== batches.length) return;
    retainedInPlace.linked();
    retainedLinked = true;
  }

  function readExactReference(id: number) {
    const raw = getRaw.get(id);
    if (raw) work.rawReferencesVisited++;
    proved(raw?.id === id, 'missing-base-dependency-payload');
    exactPayloads.set(id, raw);
    return referenceFromRow(raw);
  }

  const windowFor: NonNullable<ReplayReferenceFeed['readWindow']> = (after, limit, prerequisites) => {
    const phase = prerequisites ? 'prerequisite' : 'dependent';
    const schedule = batchesByPhase[phase];
    const index = next[phase];
    proved(limit === batchSize && !active && after === (schedule[index - 1]?.last_raw ?? 0), 'changed-dependency-window');
    const batch = schedule[index];
    if (!batch) {
      if (!prerequisites) finishLinking();
      return { rows: [], groups: [], population: 0, cursor: after };
    }
    proved(batch.batch === linked, 'changed-dependency-window-order');
    next[phase]++;
    active = batch;
    const slots = [...slotsByBatch[batch.batch]!.values()].sort((a, b) => a.raw_id - b.raw_id);
    if (previous) {
      proved(readPriorDelta, 'missing-prior-dependency-batch-delta');
      const delta = readPriorDelta.get(batch.batch);
      if (delta) stats.priorFailureDeltasRead++;
      const priorFailed = batch.failed + (delta?.failed ?? 0);
      const retainedPopulation = batch.population - slots.length;
      let failed = priorFailed;
      const priorDeferred = (batch.deferred ?? 0) + (delta?.deferred ?? 0);
      let deferred = priorDeferred;
      for (const slot of slots) {
        const old = previous.get(slot.raw_id);
        proved(old, 'missing-selected-dependency-outcome');
        if (old.outcome === 'failed') failed--;
        if (old.outcome === 'deferred') deferred--;
      }
      proved(Number.isSafeInteger(priorFailed) && Number.isSafeInteger(priorDeferred) &&
        priorFailed >= 0 && priorDeferred >= 0 && priorFailed + priorDeferred <= batch.population &&
        failed >= 0 && deferred >= 0 && failed + deferred <= retainedPopulation, 'invalid-prior-dependency-batch-delta');
      const rows = slots.map(slot => readExactReference(slot.raw_id));
      work.groupReferencesAdmitted += retainedPopulation;
      return { rows, groups: [], population: batch.population, cursor: batch.last_raw,
        retained: { failed, deferred, resolved: retainedPopulation - failed - deferred } };
    }
    carriedGroups = new Map();
    retainedPriorFailures = [];
    const rows = [];
    const groups: ReplayReferenceGroup[] = [];
    const baseGroups: ReplayReferenceGroup[] = [];
    const group = (first: number, last: number, edgeStart: number, edgeEnd: number): ReplayReferenceGroup => ({
      phase, batch: batch.batch, phaseStart: 0, first, last, rawStart: first, rawEnd: last,
      edgeStart, edgeEnd, failed: 0, population: 0,
    });
    const addBaseInterval = (first: number, last: number) => {
      if (first > last) return;
      const from = firstBaseEdge.get(phase, batch.batch, first, last);
      if (!from) return;
      const to = lastBaseEdge.get(phase, batch.batch, first, last);
      stats.baseEdgeRowsRead += to ? 2 : 1;
      proved(to && to.edge_id >= from.edge_id, 'damaged-base-dependency-interval');
      const inherited = group(from.raw_id, to.raw_id, from.edge_id, to.edge_id);
      baseGroups.push(inherited);
      groups.push(inherited);
    };
    let first = batch.first_raw;
    let failures = batch.failed;
    for (const slot of slots) {
      const id = slot.raw_id;
      addBaseInterval(first, id - 1);
      first = id + 1;
      if (slot.outcome === 'failed') failures--;
      if (exact.has(id)) {
        rows.push(readExactReference(id));
        continue;
      }
      const retained = prior.get(id)!;
      if (retained.outcome === 'failed') {
        failures++;
        retainedPriorFailures.push(id);
      }
      const attempts = oldAttempts(slot);
      if (attempts.length) {
        // The driver flushes exact writes before a group's first producer.
        // Its edge range is only a linking cue for these materialized groups.
        const carried = group(id, id, id, id);
        groups.push(carried);
        carriedGroups.set(carried, attempts);
      }
    }
    addBaseInterval(first, batch.last_raw);
    proved(failures >= 0 && failures <= batch.population - rows.length && admission.prepare(baseGroups),
      'invalid-retained-dependency-window');
    work.groupReferencesAdmitted += batch.population - rows.length;
    return { rows, groups, population: batch.population, cursor: batch.last_raw,
      retained: { failed: failures, resolved: batch.population - rows.length - failures } };
  };

  function persistPriorFailure(id: number): void {
    proved(priorFailure && priorMasksFailure, 'missing-prior-failure-store');
    const failed = priorFailure.get(id);
    if (failed) stats.priorFailureRowsRead++;
    if (!failed && !priorMasksFailure.get(id) && baseFailure.get(id)) {
      proved(admission.retainReference(id, id), 'overlapping-prior-failure');
      writes.retainedFailed++;
      return;
    }
    const raw = getRaw.get(id);
    if (raw) work.rawReferencesVisited++;
    proved(failed?.status === 'failed' && raw && REFERENCE_COLUMNS.every(field => raw[field] === failed[field]),
      'missing-prior-dependency-failure');
    const inserted = putFailure.run(id, ...REFERENCE_COLUMNS.map(field => failed[field]), failed.status, failed.name_tail).changes;
    stats.retainedFailureWrites += inserted;
    writes.inserted += inserted;
  }

  function carry(group: ReplayReferenceGroup): void {
    const attempts = carriedGroups.get(group);
    if (!attempts) { admit(group); return; }
    db.transaction(() => {
      for (const edge of attempts) {
        proved(!hasRetainedBaseCompetitor(edge) && !findVisibleEdge.get(...identity(edge)) &&
          hasNode.get(edge.source) && hasNode.get(edge.target), 'unproved-retained-edge-admission');
        putEdge.run(...payload(edge));
        const inserted = findVisibleEdge.get(...identity(edge));
        proved(inserted, 'missing-retained-edge-write');
        if (inserted.id < 0) stats.retainedEdgeWrites++;
        else stats.retainedEdgeActivations++;
      }
    })();
    work.groupsAdmitted++;
  }

  function beforeLink(phase: ReferencePhase, edges: readonly Edge[]): void {
    const batch = active;
    proved(batch?.phase === phase, 'unexpected-dependency-barrier');
    const captured = db.prepare(`SELECT a.raw_id, a.phase, a.batch, a.attempt, ${attemptFields('a')}
      FROM main.resolution_edge_attempts a WHERE a.phase = ? AND a.batch = ? ORDER BY a.attempt`).all(phase, batch.batch) as Attempt[];
    stats.exactAttemptRowsRead += captured.length;
    proved(captured.length === edges.length && captured.every((edge, i) =>
      edge.attempt === i && exact.get(edge.raw_id)?.batch === batch.batch &&
      (!retainedInPlace || i === 0 || captured[i - 1]!.raw_id <= edge.raw_id)), 'missing-ordered-dependency-attempts');
    if (!retainedInPlace) exactEdgeCounts.set(batch.batch, captured.length);
    for (const edge of captured) {
      proved(!affectsResolutionVisibility(edge.kind) ||
        visibility && phase === 'prerequisite' && visibilitySources.has(edge.source), 'linked-dependency-visibility');
      const baseWinner = !retainedInPlace && !prior.has(edge.raw_id) ? edge.raw_id : undefined;
      proved(!hasRetainedBaseCompetitor(edge, baseWinner) && !hasRetainedPriorCompetitor(edge),
        'unselected-edge-competitor');
    }
    if (retainedInPlace) {
      for (const edge of captured) {
        const key = JSON.stringify(identity(edge));
        proved(!exactEdgeIdentities.has(key) && !findVisibleEdge.get(...identity(edge)) &&
          hasNode.get(edge.source) && hasNode.get(edge.target), 'unproved-staged-edge-admission');
        exactEdgeIdentities.add(key);
        let targets = exactTargets.get(edge.raw_id);
        if (!targets) exactTargets.set(edge.raw_id, (targets = new Set()));
        targets.add(edge.target);
      }
    }
    const currentByProducer = new Map<number, Attempt[]>();
    if (!retainedInPlace || phase === 'prerequisite') {
      for (const edge of captured) {
        const current = currentByProducer.get(edge.raw_id);
        if (current) current.push(edge);
        else currentByProducer.set(edge.raw_id, [edge]);
      }
    }
    const readResult = db.prepare('SELECT raw_id, phase, batch, outcome FROM main.resolution_reference_producers WHERE raw_id = ?');
    for (const row of slotsByBatch[batch.batch]!.values()) {
      if (!exact.has(row.raw_id)) continue;
      const result = readResult.get(row.raw_id);
      proved(validProducer(result) && result.phase === phase && result.batch === batch.batch, 'missing-exact-outcome');
      stats.exactAttempts++;
      const current = currentByProducer.get(row.raw_id) ?? [];
      if (phase !== 'prerequisite') {
        if (!retainedInPlace) {
          const emitted = new Set(current.map(edge => JSON.stringify(identity(edge))));
          for (const old of oldAttempts(row, true)) {
            if (!emitted.has(JSON.stringify(identity(old)))) {
              proved(!hasRetainedBaseCompetitor(old) && !hasRetainedPriorCompetitor(old),
                'unproved-prior-edge-competitor');
            }
          }
        }
        continue;
      }
      const old = previous?.get(row.raw_id);
      if (old) proved(old.outcome === result.outcome, 'changed-prerequisite-outcome');
      const attempts = old?.attempts ?? oldAttempts(row);
      proved(attempts.length === current.length && attempts.every((edge, i) => {
        const replacement = current[i]!;
        if (previous && edge.kind === replacement.kind) {
          // Stable slots still publish these attempts. Later resolution windows
          // read inheritance edges, while imports are read from source mappings.
          if (!affectsResolutionVisibility(edge.kind) ||
              edge.source === replacement.source && visibilitySources.has(edge.source)) return true;
        }
        const candidate = payload(replacement);
        return payload(edge).every((value, field) => value === candidate[field]);
      }), 'changed-prerequisite-edge');
    }
  }

  function settleDeferred(phase: DeferredReferencePhase, result: ResolutionResult): void {
    proved(retainedInPlace && retainedLinked && completePending && removePending &&
      deferredStep === (phase === 'conformance' ? 0 : 1), 'unexpected-deferred-dependency-settlement');
    const settle = (ref: { rowId?: number }, persist: (id: number) => number) => {
      const id = ref.rowId;
      proved(id !== undefined && pendingDeferred.delete(id) && persist(id) === 1, 'missing-selected-deferred-input');
      stats.deferredAttempts++;
    };
    for (const ref of result.unresolved) {
      const tail = ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind);
      settle(ref, id => completePending.run(tail, id).changes);
    }
    for (const { original } of result.resolved) settle(original, id => removePending.run(id).changes);
    const captured = db.prepare(`SELECT a.raw_id, a.phase, a.batch, a.attempt, ${attemptFields('a')}
      FROM main.resolution_edge_attempts a WHERE a.phase = ? AND a.batch = 0 ORDER BY a.attempt`).all(phase) as Attempt[];
    stats.exactAttemptRowsRead += captured.length;
    proved(captured.every((edge, i) => edge.attempt === i && (i === 0 || captured[i - 1]!.raw_id <= edge.raw_id)),
      'missing-ordered-deferred-attempts');
    const lose = db.prepare('UPDATE main.resolution_edge_attempts SET inserted = 0 WHERE phase = ? AND batch = 0 AND attempt = ?');
    for (const edge of captured) {
      proved(!affectsResolutionVisibility(edge.kind), 'deferred-dependency-visibility');
      const key = JSON.stringify(identity(edge));
      if (exactEdgeIdentities.has(key) || findVisibleEdge.get(...identity(edge)) ||
          !hasNode.get(edge.source) || !hasNode.get(edge.target)) {
        lose.run(phase, edge.attempt);
      } else {
        // A retained attempt in this or a later phase is hidden from the
        // matching query. It can still compete for ownership at publication.
        proved(!hasRetainedBaseCompetitor(edge) && !hasRetainedPriorCompetitor(edge), 'unselected-deferred-edge-competitor');
        putEdge.run(...payload(edge));
        exactEdgeIdentities.add(key);
      }
      let targets = exactTargets.get(edge.raw_id);
      if (!targets) exactTargets.set(edge.raw_id, (targets = new Set()));
      targets.add(edge.target);
    }
  }

  return {
    stats,
    ...(previous && { previous }),
    ...(retainedInPlace && { settleDeferred }),
    prepare() {
      proved(!prepared && !db.prepare('SELECT 1 FROM main.unresolved_refs LIMIT 1').get(), 'post-extract-dependency-inputs');
      // The sealed base starts without inheritance edges visible to resolution.
      // Check the stage's physical edge table after post-extract as well.
      if (!retainedInPlace) {
        proved(!db.prepare("SELECT 1 FROM main.replay_edges WHERE kind IN ('extends', 'implements') LIMIT 1").get(),
          'raw-dependency-visibility');
      }
      const captureTables = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema
        WHERE type = 'table' AND name IN ('resolution_reference_producers', 'resolution_edge_attempts', ?)`).get(DEPENDENCY_POSTINGS);
      proved(captureTables.n === 3, 'missing-current-dependency-capture');
      prepared = true;
      stats.route = 'keyed';
      work.rawReferencePopulation = total;
      if (!retainedInPlace) {
        const ranges = [];
        let first = 1;
        const replaced = new Set([...exact.keys(), ...prior.keys()]);
        for (const id of [...replaced].sort((a, b) => a - b)) {
          if (first < id) ranges.push({ first, last: id - 1 });
          first = id + 1;
        }
        if (first <= total) ranges.push({ first, last: total });
        admission.retainFailureRanges(ranges);
      }
      db.prepare(`INSERT INTO main.sqlite_sequence (name, seq) SELECT 'unresolved_refs', ?
        WHERE NOT EXISTS (SELECT 1 FROM main.sqlite_sequence WHERE name = 'unresolved_refs')`).run(total);
      db.prepare(`UPDATE main.sqlite_sequence SET seq = max(seq, ?) WHERE name = 'unresolved_refs'`).run(total);
      return {
        total, writes, readWindow: windowFor, read: (after, limit, prerequisites) => windowFor(after, limit, prerequisites).rows,
        ...(retainedInPlace ? {} : { admit: carry }), hasNodeName: name => hasName.get(name) !== undefined,
        phaseBarrier: {
          beforeLink,
          afterLink(phase) {
            proved(active?.phase === phase, 'unexpected-dependency-barrier');
            for (const id of retainedPriorFailures) persistPriorFailure(id);
            linked++;
            retainedInPlace?.afterBatch(linked - 1);
            active = undefined;
            finishLinking();
          },
        },
        ...(retainedInPlace && { afterDeferred(phase: DeferredReferencePhase) {
          proved(deferredStep === (phase === 'conformance' ? 0 : 1), 'unexpected-deferred-dependency-barrier');
          retainedInPlace.afterDeferred(phase);
          deferredStep++;
        } }),
        persist(unresolved, deferred) {
          return db.transaction(() => {
            let inserted = 0;
            for (const ref of unresolved) {
              const id = ref.rowId!;
              const raw = exactPayloads.get(id);
              const pending = deferred.has(id);
              proved(raw && (!pending || retainedInPlace), 'unproved-deferred-dependency-outcome');
              if (pending) pendingDeferred.add(id);
              const tail = pending ? raw.name_tail : ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind);
              if (!retainedInPlace && baseFailure.get(id)?.name_tail === tail && admission.retainReference(id, id)) writes.retainedFailed++;
              else inserted += putFailure.run(id, ...REFERENCE_COLUMNS.map(field => raw[field]), pending ? 'pending' : 'failed', tail).changes;
            }
            writes.inserted += inserted;
            return inserted;
          })();
        },
      };
    },
    seal() {
      proved(prepared && linked === batches.length && stats.exactAttempts === exact.size &&
        (!retainedInPlace || retainedLinked && deferredStep === 2 && pendingDeferred.size === 0), 'incomplete-dependency-execution');
      if (retainedInPlace) {
        const hasPosting = db.prepare(`SELECT 1 FROM main.${DEPENDENCY_POSTINGS} WHERE kind = 'node' AND key = ? AND producer = ?`);
        for (const [id, raw] of exactPayloads) {
          proved(hasPosting.get(raw.from_node_id, id), 'missing-exact-dependency-postings');
          stats.exactPostingRowsRead++;
          for (const target of exactTargets.get(id) ?? []) {
            proved(hasPosting.get(target, id), 'missing-exact-dependency-target-postings');
            stats.exactPostingRowsRead++;
          }
        }
      } else {
        sealOverlayDependencySchedule(db, exactPayloads, exact, prior, exactEdgeCounts, hasPrior, stats);
      }
    },
  };
}

function sealOverlayDependencySchedule(
  db: SqliteDatabase, payloads: ReadonlyMap<number, Record<string, unknown>>, exact: ReadonlyMap<number, Producer>,
  prior: ReadonlyMap<number, Producer>, exactEdgeCounts: Map<number, number>, hasPrior: boolean, stats: DependencyFeedWork,
): void {
  db.transaction(() => {
    const hasPosting = db.prepare(`SELECT 1 FROM main.${DEPENDENCY_POSTINGS} WHERE kind = 'node' AND key = ? AND producer = ?`);
    const postTargets = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS}
      SELECT 'node', target, raw_id, 0 FROM main.resolution_edge_attempts INDEXED BY resolution_attempts_producer
      WHERE raw_id = ?`);
    for (const [id, raw] of payloads) {
      proved(hasPosting.get(raw.from_node_id, id), 'missing-exact-dependency-postings');
      postTargets.run(id);
    }
    if (hasPrior) {
      const copyPosting = db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, ?, ?)`);
      for (const row of db.prepare(`SELECT kind, key, producer, empty FROM prior_overlay.${DEPENDENCY_POSTINGS}`).iterate()) {
        stats.priorPostingRowsRead++;
        if (!exact.has(row.producer)) stats.priorPostingRowsCopied += copyPosting.run(row.kind, row.key, row.producer, row.empty).changes;
      }
    }
    if (prior.size) {
      const copyProducer = db.prepare(`INSERT INTO main.resolution_reference_producers
        SELECT * FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?`);
      const copyAttempts = db.prepare(`INSERT INTO main.resolution_edge_attempts
        (phase, batch, attempt, raw_id, source, target, kind, metadata, line, col, provenance)
        SELECT phase, batch, ? + row_number() OVER (ORDER BY attempt) - 1, raw_id,
          source, target, kind, metadata, line, col, provenance
        FROM prior_overlay.resolution_edge_attempts INDEXED BY resolution_attempts_producer WHERE raw_id = ?`);
      for (const row of prior.values()) {
        if (exact.has(row.raw_id)) continue;
        const producers = copyProducer.run(row.raw_id).changes;
        const attempts = copyAttempts.run(exactEdgeCounts.get(row.batch), row.raw_id).changes;
        proved(producers === 1, 'missing-carried-dependency-receipt');
        stats.priorProducerRowsRead += producers;
        stats.priorAttemptRowsRead += attempts;
        stats.priorProducerRowsCopied += producers;
        stats.priorAttemptRowsCopied += attempts;
        exactEdgeCounts.set(row.batch, exactEdgeCounts.get(row.batch)! + attempts);
      }
    }
    db.exec(`CREATE TABLE main.${DEPENDENCY_COVERAGE} (version INTEGER PRIMARY KEY);
      INSERT INTO main.${DEPENDENCY_COVERAGE} VALUES (1);`);
  })();
}
