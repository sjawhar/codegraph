import { FLOW_MARK } from '../db/parameter-flow-queries';
import { registerReplayFunction, type SqliteDatabase } from '../db/sqlite-adapter';
import { replayOrderReaders } from './lazy-replay-order';
import { DEPENDENCY_COVERAGE, readBaseSynthesisEdgeSpan } from './replay-base-schedule';
import type { BundleReferenceRanks } from './replay-bundle-coordinates';
import { priorDerivedReads } from './replay-derived-dependencies';
import type { AttemptRow, ReplayEdgeOwner } from './replay-edge-arbitration';
import { openReplayFlowOutputOrder, readSharedFlowOutputOrders, REPLAY_FLOW_ORDER_KEY } from './replay-flow-output-order';
import { IncompatibleOrDamaged } from './replay-refusals';
import { decodeSourcePaths } from './replay-source-order';
import { openSynthesisEdgeOrder, synthesisOwnerPhase } from './replay-synthesis-edge-order';
import type { ReferencePhase, DeferredReferencePhase } from './resolution-producers';

const REFERENCE_RECEIPT = 'overlay_reference_order_receipt';
export const REPLAY_EDGE_ORDER_WINNERS = 'overlay_edge_order_winners';
export const REPLAY_EDGE_ORDER_ANCHORS = 'overlay_edge_order_anchors';
export const REPLAY_EDGE_ORDER_RECEIPT = 'overlay_edge_order_receipt';
export const REPLAY_DERIVED_REFERENCE_ORDER = 'overlay_derived_reference_order';

export const REPLAY_EDGE_PHASE = {
  raw: 0, 'post-extract': 1, prerequisite: 2, dependent: 3, synthesis: 4, conformance: 5, 'this-member': 6,
  'parameter-flow': 7,
} as const;

type ReferenceEdgePhase = ReferencePhase | DeferredReferencePhase;
type AnchoredEdgePhase = 'raw' | 'post-extract' | 'synthesis' | 'parameter-flow';
export type ReplayEdgePosition = readonly [phase: number, position: number | string, tie: number, local: number];
type DerivedReferencePosition = readonly [anchor: number | string, position: number];
type FlowPosition = ReturnType<typeof openReplayFlowOutputOrder>['edge'];
type OrderSchema = 'main' | 'prior_overlay';

type EdgeWinner =
  | { phase: ReferenceEdgePhase; raw_id: number; owner: null; attempt: number }
  | { phase: AnchoredEdgePhase; raw_id: null; owner: string; attempt: number };

interface ReplayLogicalOrder {
  readonly referenceOrdinal?: (visibleId: number) => number;
  readonly derivedReferences?: {
    readonly position: (visibleId: number) => DerivedReferencePosition | undefined;
    readonly rawTotal: number;
  };
  readonly edgePosition?: (visibleId: number) => ReplayEdgePosition | undefined;
}

interface ReplayEdgePositionOptions {
  readonly schemas: readonly OrderSchema[];
  readonly sourcePositions?: ReadonlyMap<string, number>;
  readonly owner?: (visibleId: number) => ReplayEdgeOwner | undefined;
  readonly flow?: FlowPosition;
}

const installed = new WeakMap<SqliteDatabase, ReplayLogicalOrder>();
const edgeOrderParts = ['phase', 'position', 'tie', 'local'];
const edgeOrdinal = `CASE WHEN replay_edge_order_phase(id) >= 0 THEN rank() OVER (
  ORDER BY ${edgeOrderParts.map(part => `replay_edge_order_${part}(id)`).join(', ')}
) END`;

function referenceOrdinalSql(order: ReplayLogicalOrder): string {
  const derived = order.derivedReferences;
  if (!derived) return 'replay_reference_ordinal(id)';
  return `CASE replay_reference_is_derived(id) WHEN 1 THEN ${derived.rawTotal} + rank() OVER (
    PARTITION BY replay_reference_is_derived(id)
    ORDER BY replay_reference_ordinal(id), replay_reference_at_cut(id)
  ) ELSE replay_reference_ordinal(id) END`;
}

/** Install once after the stage or published visibility views exist. */
export function installReplayLogicalOrder(db: SqliteDatabase, order: ReplayLogicalOrder): void {
  const rawOrdinal = order.referenceOrdinal;
  if (rawOrdinal) {
    const derived = order.derivedReferences;
    if (derived && (!Number.isSafeInteger(derived.rawTotal) || derived.rawTotal < 0)) {
      throw new Error('Invalid raw reference order population');
    }
    registerReplayFunction(db, 'replay_reference_is_derived', (id: number) => Number(!!derived?.position(id)));
    registerReplayFunction(db, 'replay_reference_ordinal', (id: number) => derived?.position(id)?.[0] ?? rawOrdinal(id));
    registerReplayFunction(db, 'replay_reference_at_cut', (id: number) => derived?.position(id)?.[1] ?? 0);
    db.exec(`CREATE TEMP VIEW logical_reference_order AS
      SELECT id, ${referenceOrdinalSql(order)} AS ordinal FROM temp.unresolved_refs`);
  }
  const edgePosition = order.edgePosition;
  if (edgePosition) {
    // Candidate reads use the lookup directly and never enter this window.
    for (const [index, part] of edgeOrderParts.entries()) {
      registerReplayFunction(db, `replay_edge_order_${part}`, (id: number) => edgePosition(id)?.[index] ?? -1);
    }
    db.exec(`CREATE TEMP VIEW logical_edge_order AS SELECT id, ${edgeOrdinal} AS ordinal FROM temp.edges`);
  }
  installed.set(db, order);
}

/** Copy order into a diagnostic phase snapshot after copying its visible graph rows. */
export function materializeReplayLogicalOrderCheckpoint(db: SqliteDatabase): void {
  const order = installed.get(db);
  if (order?.referenceOrdinal) {
    db.exec(`CREATE TABLE checkpoint.logical_reference_order AS
      SELECT id, ${referenceOrdinalSql(order)} AS ordinal FROM checkpoint.unresolved_refs`);
  }
  if (order?.edgePosition) {
    db.exec(`CREATE TABLE checkpoint.logical_edge_order AS SELECT id, ${edgeOrdinal} AS ordinal FROM checkpoint.edges`);
  }
}

export function replayEdgePosition(db: SqliteDatabase): ReplayLogicalOrder['edgePosition'] {
  return installed.get(db)?.edgePosition;
}

export function replayReferenceOrderTie(db: SqliteDatabase): string {
  return installed.get(db)?.referenceOrdinal
    ? ', replay_reference_is_derived(id), replay_reference_ordinal(id), replay_reference_at_cut(id)' : '';
}

export function compareReplayEdgePositions(left: ReplayEdgePosition, right: ReplayEdgePosition): number {
  const phase = left[0] - right[0];
  if (phase) return phase;
  const a = left[1], b = right[1];
  if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1;
  if (a !== b) return a < b ? -1 : 1;
  return left[2] - right[2] || left[3] - right[3];
}

/** Store only the winning owner of added or replaced edges and moves of base owners. */
export function initializeReplayEdgeOrder(db: SqliteDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS main.${REPLAY_EDGE_ORDER_WINNERS} (
    edge_id INTEGER PRIMARY KEY CHECK (edge_id <> 0), phase TEXT NOT NULL, raw_id INTEGER, owner TEXT,
    attempt INTEGER NOT NULL CHECK (attempt >= 0),
    CHECK (phase IN ('prerequisite', 'dependent', 'conformance', 'this-member') AND raw_id IS NOT NULL AND raw_id > 0 AND owner IS NULL
      OR phase IN ('raw', 'post-extract', 'synthesis', 'parameter-flow') AND raw_id IS NULL AND owner IS NOT NULL)
  );
  CREATE TABLE IF NOT EXISTS main.${REPLAY_EDGE_ORDER_ANCHORS} (
    phase TEXT NOT NULL CHECK (phase IN ('raw', 'post-extract', 'synthesis', 'parameter-flow')), owner TEXT NOT NULL,
    anchor INTEGER NOT NULL CHECK (anchor > 0), position INTEGER NOT NULL CHECK (position < 0),
    PRIMARY KEY (phase, owner), UNIQUE (phase, anchor, position)
  ) WITHOUT ROWID;`);
}

/** Call inside the publication transaction after proving all visible edge owners. */
export function sealReplayEdgeOrder(db: SqliteDatabase): void {
  if (![REFERENCE_RECEIPT, REPLAY_EDGE_ORDER_WINNERS, REPLAY_EDGE_ORDER_ANCHORS].every(name => hasTable(db, name))) {
    throw new Error('Incomplete published edge order receipt');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS main.${REPLAY_EDGE_ORDER_RECEIPT} (version INTEGER PRIMARY KEY CHECK (version = 1));
    INSERT OR IGNORE INTO main.${REPLAY_EDGE_ORDER_RECEIPT} VALUES (1)`);
}

/** The owner records each derived failure at its exact cut in the native base append order. */
export function initializeReplayDerivedReferenceOrder(db: SqliteDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS main.${REPLAY_DERIVED_REFERENCE_ORDER} (
    ref_id INTEGER PRIMARY KEY CHECK (ref_id <> 0), anchor INTEGER NOT NULL CHECK (anchor > 0),
    position INTEGER NOT NULL CHECK (position < 0), UNIQUE (anchor, position)
  )`);
}

/** Seek staged and prior receipts before using the native rank of a marked base failure. */
export function openReplayDerivedReferenceOrder(db: SqliteDatabase, baseRaw: number,
  schemas: readonly OrderSchema[] = ['main'],
  flow?: FlowPosition,
): NonNullable<ReplayLogicalOrder['derivedReferences']>['position'] {
  if (!Number.isSafeInteger(baseRaw) || baseRaw < 0) throw new Error('Invalid base raw reference order population');
  const overrides = schemas.filter(schema => hasTable(db, REPLAY_DERIVED_REFERENCE_ORDER, schema)).map(schema =>
    db.prepare(`SELECT anchor, position FROM ${schema}.${REPLAY_DERIVED_REFERENCE_ORDER} WHERE ref_id = ?`));
  const baseFailure = db.prepare(`SELECT 1 FROM base.unresolved_refs
    WHERE id = ? AND status = 'failed' AND reference_kind = 'calls' AND candidates = ?`);
  return id => {
    if (Math.abs(id) <= baseRaw) return undefined;
    const placed = flow?.(id);
    if (placed) return placed;
    for (const override of overrides) {
      const row = override.get(id) as { anchor: number; position: number } | undefined;
      if (row) {
        if (Number.isSafeInteger(row.anchor) && row.anchor > 0 && Number.isSafeInteger(row.position) && row.position < 0) {
          return [row.anchor, row.position];
        }
        throw new Error(`Invalid derived reference order for ${id}`);
      }
    }
    return id < 0 && baseFailure.get(-id, FLOW_MARK) ? [-id, 0] : undefined;
  };
}

function hasTable(db: SqliteDatabase, name: string, schema: OrderSchema = 'main'): boolean {
  return !!db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(name);
}

/** Seek the current owner first, then stored winners, then the immutable base. */
export function openReplayEdgePositions(db: SqliteDatabase, ranks: Pick<BundleReferenceRanks, 'coordinate'>, {
  schemas, sourcePositions, owner, flow,
}: ReplayEdgePositionOptions): NonNullable<ReplayLogicalOrder['edgePosition']> {
  const receipts = schemas.filter(schema => hasTable(db, REPLAY_EDGE_ORDER_WINNERS, schema)).map(schema => ({
    winner: db.prepare(`SELECT phase, raw_id, owner, attempt FROM ${schema}.${REPLAY_EDGE_ORDER_WINNERS} WHERE edge_id = ?`),
    anchor: db.prepare(`SELECT anchor, position FROM ${schema}.${REPLAY_EDGE_ORDER_ANCHORS} WHERE phase = ? AND owner = ?`),
  }));
  const baseWinner = db.prepare(`SELECT phase, raw_id, batch, attempt
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_edge
    WHERE edge_id = ? AND uses_final_edge = 1 AND outcome = 'inserted' LIMIT 2`);
  const baseLocalAttempt = db.prepare(`SELECT count(*) AS n
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_reference
    WHERE raw_id = ? AND phase = ? AND batch = ? AND attempt < ?`);
  const otherBaseEdge = db.prepare('SELECT 1 FROM base.raw_edge_other_final WHERE id = ?');
  const raw = db.prepare('SELECT max_order FROM base.raw_edges_scope').get();
  const rawSource = sourcePositions && db.prepare(`SELECT n.file_path FROM base.edges e
    CROSS JOIN base.nodes n ON n.id = e.source WHERE e.id = ?`);
  const baseFlowEdge = db.prepare(`SELECT 1 FROM base.edges WHERE id = ? AND kind = 'calls'
    AND CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.parameterFlow') END = 'text'`);
  const synthesis = readBaseSynthesisEdgeSpan(db);
  const synthesisOrder = synthesis && synthesis.through > synthesis.after ? openSynthesisEdgeOrder(db) : undefined;
  const baseSynthesisRow = synthesisOrder && db.prepare(`SELECT source, target, kind, line, col, metadata, provenance
    FROM base.edges WHERE id = ?`);
  let lastSynthesisId = 0;
  let lastSynthesisPosition: ReplayEdgePosition | undefined;

  const validAttempt = (attempt: number): boolean => Number.isSafeInteger(attempt) && attempt >= 0;
  const rawPosition = (file: string, attempt: number): ReplayEdgePosition | undefined => {
    const position = sourcePositions?.get(file);
    if (position === undefined || !Number.isSafeInteger(position) || position < 0 || !validAttempt(attempt)) return undefined;
    return [REPLAY_EDGE_PHASE.raw, position, 0, attempt];
  };
  const referencePosition = (phase: ReferenceEdgePhase, rawId: number, attempt: number): ReplayEdgePosition | undefined => {
    if (!validAttempt(attempt)) return undefined;
    const rank = ranks.coordinate(rawId);
    const deferred = phase === 'conformance' || phase === 'this-member';
    if (rank.phase !== (deferred ? 'dependent' : phase)) return undefined;
    return [REPLAY_EDGE_PHASE[phase], deferred ? rank.coordinate.rawOrdinal : rank.coordinate.phaseOrdinal, 0, attempt];
  };

  return id => {
    const live = owner?.(id);
    if (live?.phase === 'raw') return rawPosition(live.file, live.attempt);
    if (live?.phase === 'synthesis') return [REPLAY_EDGE_PHASE.synthesis, live.position, 0, 0];
    if (live) return referencePosition(live.phase, live.rawId, live.attempt);
    const placed = flow?.(id);
    if (placed) return [REPLAY_EDGE_PHASE['parameter-flow'], placed[0], 0, placed[1]];

    for (const receipt of receipts) {
      const winner = receipt.winner.get(id) as EdgeWinner | undefined;
      if (!winner) continue;
      if (winner.raw_id !== null) return referencePosition(winner.phase, winner.raw_id, winner.attempt);
      if (winner.phase === 'raw' && sourcePositions) return rawPosition(winner.owner, winner.attempt);
      if (winner.phase === 'synthesis' && synthesisOwnerPhase(winner.owner)) {
        return [REPLAY_EDGE_PHASE.synthesis, winner.owner, 0, 0];
      }
      const phase = REPLAY_EDGE_PHASE[winner.phase];
      if (!Number.isInteger(phase) || !validAttempt(winner.attempt)) return undefined;
      const anchor = receipt.anchor.get(winner.phase, winner.owner);
      return anchor ? [phase, anchor.anchor, anchor.position, winner.attempt] : undefined;
    }

    if (id >= 0) return undefined;
    const baseId = -id;
    const admitted = baseWinner.all(baseId);
    if (admitted.length > 1) throw new Error(`Multiple published winners for base edge ${baseId}`);
    const base = admitted[0];
    if (base) {
      const local = baseLocalAttempt.get(base.raw_id, base.phase, base.batch, base.attempt).n;
      return referencePosition(base.phase, base.raw_id, local);
    }
    if (raw && baseId <= raw.max_order && !otherBaseEdge.get(baseId)) {
      if (!rawSource) return [REPLAY_EDGE_PHASE.raw, baseId, 0, 0];
      const source = rawSource.get(baseId);
      return source && rawPosition(source.file_path, baseId);
    }
    if (synthesis && baseId > synthesis.after && baseId <= synthesis.through) {
      if (lastSynthesisId === baseId) return lastSynthesisPosition;
      const row = baseSynthesisRow ? baseSynthesisRow.get(baseId) as AttemptRow | undefined : undefined;
      const position = row && synthesisOrder?.baseOwner(row)?.position;
      lastSynthesisPosition = [REPLAY_EDGE_PHASE.synthesis, position ?? baseId, 0, 0];
      lastSynthesisId = baseId;
      return lastSynthesisPosition;
    }
    if (baseFlowEdge.get(baseId)) return [REPLAY_EDGE_PHASE['parameter-flow'], baseId, 0, 0];
    return undefined;
  };
}

/** Open the attached, sealed receipts. Legacy overlays have neither projection. */
export function openPublishedReplayLogicalOrder(db: SqliteDatabase): ReplayLogicalOrder {
  const edgeReceipt = hasTable(db, REPLAY_EDGE_ORDER_RECEIPT);
  if (!hasTable(db, REFERENCE_RECEIPT)) {
    if (edgeReceipt) throw new IncompatibleOrDamaged('damaged-edge-order-receipt');
    return {};
  }
  // Attachment is also on the ordinary read path. Load these readers only
  // for a checkout with an overlay order receipt, after attaching its base.
  const coordinates = replayOrderReaders();
  const version = db.prepare(`SELECT baseRaw, batchSize FROM main.${REFERENCE_RECEIPT} WHERE version = 1`)
    .get() as { baseRaw: number; batchSize: number } | undefined;
  if (!version) throw new IncompatibleOrDamaged('incompatible-bundle-reference-order');
  const referenceOrder = coordinates.openBundleReferenceOrder(db, version.batchSize, 'main');
  // With the receipt row present, only a base without its dependency schedule opens no order.
  if (!referenceOrder) throw new IncompatibleOrDamaged('missing-base-dependency-schedule');
  const referenceOrdinal = (id: number): number => referenceOrder.coordinate(Math.abs(id)).coordinate.rawOrdinal;
  const flowMetadata = db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ? AND value = ?').get(REPLAY_FLOW_ORDER_KEY, '1');
  const effective = flowMetadata && priorDerivedReads(db, 'main');
  const flow = effective ? openReplayFlowOutputOrder(db, undefined,
    caller => readSharedFlowOutputOrders(effective, caller)) : undefined;
  const derivedReferences = {
    position: openReplayDerivedReferenceOrder(db, version.baseRaw, ['main'], flow?.reference),
    rawTotal: referenceOrder.totals.raw,
  };
  if (!edgeReceipt) return { referenceOrdinal, derivedReferences };
  if (!db.prepare(`SELECT 1 FROM main.${REPLAY_EDGE_ORDER_RECEIPT} WHERE version = 1`).get()) {
    throw new IncompatibleOrDamaged('damaged-edge-order-receipt');
  }
  if (![REPLAY_EDGE_ORDER_WINNERS, REPLAY_EDGE_ORDER_ANCHORS].every(name => hasTable(db, name))) {
    throw new IncompatibleOrDamaged('damaged-edge-order-receipt');
  }

  const coverage = hasTable(db, DEPENDENCY_COVERAGE) ?
    db.prepare(`SELECT * FROM main.${DEPENDENCY_COVERAGE} WHERE version = 1`).get() : undefined;
  const sourcePaths = coverage?.source_paths === undefined ? undefined : decodeSourcePaths(coverage.source_paths);
  const sourcePositions = sourcePaths && new Map(sourcePaths.map((path, position) => [path, position] as const));
  const edgePosition = openReplayEdgePositions(db, referenceOrder, { schemas: ['main'], sourcePositions, flow: flow?.edge });
  return { referenceOrdinal, derivedReferences, edgePosition };
}
