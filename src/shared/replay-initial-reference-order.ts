import type { SqliteDatabase } from '../db/sqlite-adapter';
import { BUNDLE_REFERENCE_ORDER_TABLES, publishBundleOrder, seedBundleOrder } from './replay-bundle-coordinates';
import { DEPENDENCY_COVERAGE, DEPENDENCY_FILES, readBaseDependencySchedule,
  sealInitialOverlayDependencySchedule } from './replay-dependency-schedule';
import { publishDerivedPartitions, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { columns } from './replay-facts';
import { REPLAY_FLOW_ORDER_KEY, RUBY_FLOW_BOUNDARY } from './replay-flow-output-order';
import { contributionKeys } from './replay-hierarchy-visibility';
import { requirePatch, UnprovedOverlayPatch } from './replay-patch-proof';
import { hasBaseReferenceBundleIndex, writeReferenceHighWaterMark,
  type RawReference, type ReferenceBundleReplacement } from './replay-reference-bundles';
import { UnprovedReplayReferenceOrder } from './replay-reference-order';
import { IncompatibleOrDamaged } from './replay-refusals';
import { REFERENCE_FIELDS } from './replay-references';
import { initializeReplayEdgeOrder, REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_RECEIPT, REPLAY_EDGE_ORDER_WINNERS,
  sealReplayEdgeOrder } from './replay-logical-order';
import { movedSourcePaths, readBaseSourcePaths } from './replay-source-order';
import { DEPENDENCY_POSTINGS, HIERARCHY_VISIBILITY_KIND, listDerivedPartitions, seekDerivedReadsByPartition,
  type DerivedRead } from './resolution-dependencies';
import { RUBY_FLOW_PASSES } from './scoped-parameter-flow';

const PRODUCERS = 'resolution_reference_producers';
const ATTEMPTS = 'resolution_edge_attempts';
const REPLAY_ORDER = 'temp.replay_ref_order';
const FAILURES = 'temp.initial_reference_failures';

function seedHierarchyContributions(db: SqliteDatabase): void {
  const attempts = db.prepare(`SELECT raw_id, source, target, kind, line, col AS column FROM main.${ATTEMPTS}
    WHERE phase = 'prerequisite' AND kind IN ('extends', 'implements')`);
  const node = db.prepare(`SELECT name, kind, language FROM main.nodes WHERE id = @id
    UNION ALL SELECT name, kind, language FROM base.nodes b WHERE b.id = @id
      AND NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = b.id) LIMIT 1`);
  const put = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, 0, 0)`);
  for (const edge of attempts.iterate()) {
    const source = node.get({ id: edge.source });
    const target = node.get({ id: edge.target });
    if (!source || !target) continue;
    for (const key of contributionKeys(edge.raw_id, edge, source, target)) put.run(HIERARCHY_VISIBILITY_KIND, key);
  }
}

export interface InitialReferenceOrder {
  /**
   * Publish only after the exact graph has been sealed; return the additional tables to protect,
   * or undefined when the derived edges cannot close over the base's synthesis span: the seed
   * does not seal, and the exact replay publishes no keyed receipts. Any other refusal raises
   * IncompatibleOrDamaged: the overlay is never published without bundle order.
   */
  publish(): readonly string[] | undefined;
}

/** The seed's derived edges do not close: an edit shape on a healthy base, so the seed rolls back. */
class UnclosedDerivedEdges extends Error {}

/**
 * The exact overlay's Ruby flow partitions replace the base's: publish each one whose reads
 * differ and an empty replacement for each base partition that the overlay no longer has.
 */
function publishInitialFlowPartitions(db: SqliteDatabase, partitions: readonly DerivedPartitionUpdate[]): void {
  const address = (pass: string, partition: string) => JSON.stringify([pass, partition]);
  const lookups = (reads: Iterable<DerivedRead>) => {
    const empty = new Map<string, boolean>();
    for (const read of reads) {
      const lookup = JSON.stringify([read.lookupKind, read.lookupKey]);
      empty.set(lookup, (empty.get(lookup) ?? false) || read.empty);
    }
    return JSON.stringify([...empty].sort());
  };
  const current = new Map<string, DerivedPartitionUpdate>();
  for (const update of partitions) {
    requirePatch(update.boundary === RUBY_FLOW_BOUNDARY, 'unproved-initial-flow-partition');
    const key = address(update.pass, update.partition);
    const previous = current.get(key);
    current.set(key, previous ? { ...update, reads: [...previous.reads, ...update.reads] } : update);
  }
  const updates = [...current.values()].filter(update => lookups(update.reads) !==
    lookups(seekDerivedReadsByPartition(db, 'base', RUBY_FLOW_BOUNDARY, update.pass, update.partition)));
  for (const pass of RUBY_FLOW_PASSES) {
    for (const partition of [...listDerivedPartitions(db, 'base', RUBY_FLOW_BOUNDARY, pass)]) {
      if (!current.has(address(pass, partition))) updates.push({ boundary: RUBY_FLOW_BOUNDARY, pass, partition, reads: [] });
    }
  }
  publishDerivedPartitions(db, updates);
}

const FLOW_EDGE = `e.kind = 'calls' AND CASE WHEN json_valid(e.metadata) THEN json_type(e.metadata, '$.parameterFlow') END = 'text'`;

/**
 * Record a winner for each overlay edge, as a keyed publication does, so that a keyed successor
 * puts an edge it replaces at its logical place (without the receipt it publishes in physical
 * edge order, a replaced edge last), and in a Ruby checkout an ordinary call that flow gives back.
 * A raw edge is owned by its extracted row and a reference edge by its first attempt in phase,
 * batch and attempt order; a flow edge (`flow`: the seed published flow partitions) is placed by
 * the flow output partitions. An edge with no such owner leaves the receipt unsealed, and the
 * successor keeps its physical edge order. A base edge needs no winner, also where exact replay gave
 * it another ordinal (overlay_base_edge_order): with the receipt, readers show it at its base ID
 * and place it by its base owner (attachment.ts, openReplayEdgePositions).
 */
function sealInitialEdgeOrder(db: SqliteDatabase, flow: boolean): readonly string[] {
  const identity = (alias: string) => `${alias}.source = e.source AND ${alias}.target = e.target AND ${alias}.kind = e.kind
    AND ifnull(${alias}.line, -1) = ifnull(e.line, -1) AND ifnull(${alias}.col, -1) = ifnull(e.col, -1)`;
  const payload = (alias: string) => `${alias}.metadata IS e.metadata AND ${alias}.provenance IS e.provenance`;
  const rows = db.prepare(`SELECT e.id AS edge_id, ${FLOW_EDGE} AS flow,
      (SELECT json_array(r.id, coalesce(n.file_path, b.file_path), ${payload('r')}) FROM main.raw_edges r
        LEFT JOIN main.nodes n ON n.id = r.source LEFT JOIN base.nodes b ON b.id = r.source
        WHERE ${identity('r')} ORDER BY r.id LIMIT 1) AS raw,
      (SELECT json_array(a.phase, a.raw_id, (SELECT count(*) FROM main.${ATTEMPTS} p
          WHERE p.raw_id = a.raw_id AND p.phase = a.phase AND p.batch = a.batch AND p.attempt < a.attempt), ${payload('a')})
        FROM main.${ATTEMPTS} a INDEXED BY resolution_attempts_identity WHERE ${identity('a')}
        ORDER BY CASE a.phase WHEN 'prerequisite' THEN 0 WHEN 'dependent' THEN 1 WHEN 'conformance' THEN 2 ELSE 3 END,
          a.batch, a.attempt LIMIT 1) AS reference
    FROM main.edges e WHERE e.id > 0 ORDER BY e.id`).all() as Array<{
      edge_id: number; flow: number | null; raw: string | null; reference: string | null;
    }>;
  const winners: Array<readonly [number, string, number | null, string | null, number]> = [];
  for (const row of rows) {
    if (row.flow) continue;
    if (row.raw !== null) {
      const [id, file, same] = JSON.parse(row.raw) as [number, string | null, number];
      if (!same || typeof file !== 'string' || !Number.isSafeInteger(id)) return [];
      winners.push([row.edge_id, 'raw', null, file, Math.abs(id)]);
    } else if (row.reference !== null) {
      const [phase, rawId, attempt, same] = JSON.parse(row.reference) as [string, number, number, number];
      if (!same || !Number.isSafeInteger(rawId) || rawId <= 0) return [];
      winners.push([row.edge_id, phase, rawId, null, attempt]);
    } else {
      return [];
    }
  }
  initializeReplayEdgeOrder(db);
  const put = db.prepare(`INSERT INTO main.${REPLAY_EDGE_ORDER_WINNERS} (edge_id, phase, raw_id, owner, attempt) VALUES (?, ?, ?, ?, ?)`);
  for (const winner of winners) put.run(...winner);
  // Published readers place flow edges by the flow output partitions only under this key.
  if (flow) {
    db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)').run(REPLAY_FLOW_ORDER_KEY, '1', Date.now());
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const matched = (side: 'OLD' | 'NEW') => `${side}.key = '${REPLAY_FLOW_ORDER_KEY}'`;
      const when = operation === 'UPDATE' ? `${matched('OLD')} OR ${matched('NEW')}` :
        matched(operation === 'DELETE' ? 'OLD' : 'NEW');
      db.exec(`CREATE TRIGGER IF NOT EXISTS main.dependency_flow_order_${operation.toLowerCase()}
        AFTER ${operation} ON project_metadata WHEN ${when} BEGIN DELETE FROM resolution_dependency_seal; END`);
    }
  }
  sealReplayEdgeOrder(db);
  return [REPLAY_EDGE_ORDER_WINNERS, REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_RECEIPT];
}

/** Use the driver’s fresh ordinal for evidence and use the sealed or allocated ID for storage. */
export function prepareInitialReferenceOrder(
  db: SqliteDatabase, sourcePaths: readonly string[], batchSize: number, expectedPopulation: number,
  flowPartitions?: readonly DerivedPartitionUpdate[],
): InitialReferenceOrder | undefined {
  const base = readBaseDependencySchedule(db);
  if (!base || base.version !== 1 || !hasBaseReferenceBundleIndex(db)) return undefined;
  if (db.prepare(`SELECT 1 FROM main.${ATTEMPTS}
      WHERE phase <> 'prerequisite' AND kind IN ('extends', 'implements') LIMIT 1`).get()) return undefined;
  const proof = db.prepare(`SELECT count(*) AS population,
      coalesce(sum(p.outcome = 'failed'), 0) AS failed,
      coalesce(sum(p.outcome NOT IN ('failed', 'resolved') OR p.phase NOT IN ('prerequisite', 'dependent')
        OR (r.prerequisite = 1) <> (p.phase = 'prerequisite')), 0) AS unproved
    FROM ${REPLAY_ORDER} r CROSS JOIN main.${PRODUCERS} p ON p.raw_id = r.id`).get();
  if (proof.population !== expectedPopulation || proof.unproved || proof.population !==
      db.prepare(`SELECT count(*) AS n FROM main.${PRODUCERS}`).get().n || proof.population !==
      db.prepare(`SELECT count(*) AS n FROM ${REPLAY_ORDER}`).get().n) return undefined;
  if (db.prepare(`SELECT 1 FROM temp.replay_ref_input r WHERE NOT EXISTS (
      SELECT 1 FROM main.${DEPENDENCY_POSTINGS} p
      WHERE p.kind = 'node' AND p.key = r.from_node_id AND p.producer = r.id
    ) LIMIT 1`).get()) return undefined;
  const sameRaw = REFERENCE_FIELDS.split(', ').map(field => `f.${field} IS r.${field}`).join(' AND ');
  if (db.prepare(`SELECT 1 FROM temp.replay_visible_refs f
      LEFT JOIN main.${PRODUCERS} p ON p.raw_id = f.id
      LEFT JOIN temp.replay_ref_input r ON r.id = f.id
      WHERE f.status <> 'failed' OR p.outcome IS NOT 'failed' OR NOT (${sameRaw}) LIMIT 1`).get() || proof.failed !==
      db.prepare('SELECT count(*) AS n FROM temp.replay_visible_refs').get().n) return undefined;

  const offset = db.prepare(`SELECT max(?, ?,
    coalesce((SELECT seq FROM base.sqlite_sequence WHERE name = 'unresolved_refs'), 0),
    coalesce((SELECT seq FROM main.sqlite_sequence WHERE name = 'unresolved_refs'), 0),
    coalesce((SELECT max(id) FROM base.unresolved_refs), 0),
    coalesce((SELECT max(id) FROM main.raw_unresolved_refs), 0)) AS id`).get(base.population, expectedPopulation).id as number;
  const localMax = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_unresolved_refs').get().id as number;
  const highWaterMark = offset + localMax;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(highWaterMark)) return undefined;
  const fields = columns(db, 'unresolved_refs').filter(field => field !== 'id');
  const csv = fields.join(', ');
  const storageId = `CASE r.local WHEN 1 THEN r.fact + ${offset} ELSE r.fact END`;
  db.exec(`CREATE TEMP TABLE initial_reference_failures (id INTEGER PRIMARY KEY, ${csv});
    INSERT INTO ${FAILURES} SELECT ${storageId}, ${fields.map(field => `f.${field}`).join(', ')}
      FROM temp.replay_visible_refs f CROSS JOIN ${REPLAY_ORDER} r ON r.id = f.id;`);
  // Preserve observed multiplicity and keep retired base failures masked even
  // when a replacement emitted an identical payload under a different ID.
  if (db.prepare(`SELECT count(*) AS n FROM ${FAILURES}`).get().n !== proof.failed) return undefined;

  return {
    publish() {
      try {
        return db.transaction(() => {
          const pathRows = db.prepare('SELECT path FROM main.mask_path UNION SELECT path FROM main.raw_files');
          const paths = new Set<string>(pathRows.all().map(row => row.path));
          const sourcePositions = new Map(sourcePaths.map((path, position) => [path, position] as const));
          requirePatch(sourcePositions.size === sourcePaths.length, 'duplicate-initial-source-path');
          const baseSources = readBaseSourcePaths(db) ?? db.prepare(`SELECT path FROM base.${DEPENDENCY_FILES} ORDER BY first_raw`).all()
            .map(row => row.path as string);
          const moved = movedSourcePaths(baseSources, sourcePositions, paths);
          const localFile = db.prepare('SELECT 1 FROM main.raw_files WHERE path = ?');
          const bounds = db.prepare(`SELECT unresolved_refs_after AS after, unresolved_refs_through AS through
            FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`);
          const localRefs = db.prepare(`SELECT id + ? AS id, ${REFERENCE_FIELDS} FROM main.raw_unresolved_refs
            WHERE id > ? AND id <= ? ORDER BY id`);
          const baseRefs = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs
            INDEXED BY raw_unresolved_refs_file WHERE file_path = ? ORDER BY id`);
          const changes: ReferenceBundleReplacement[] = [];
          const withdrawn = new Set<number>();
          const inserted: RawReference[] = [];
          for (const path of paths) {
            const receipt = bounds.get(path);
            requirePatch(receipt || !localFile.get(path), 'missing-initial-extraction-receipt');
            const before = baseRefs.all(path) as RawReference[];
            const after = receipt ? localRefs.all(offset, receipt.after, receipt.through) as RawReference[] : [];
            for (const ref of before) withdrawn.add(ref.id);
            for (const ref of after) inserted.push(ref);
            changes.push({ path, before, after });
          }
          requirePatch(inserted.length === db.prepare('SELECT count(*) AS n FROM main.raw_unresolved_refs').get().n,
            'uncovered-initial-extraction-references');
          const order = seedBundleOrder(db, { changes, withdrawn, inserted, highWaterMark }, sourcePositions, batchSize, moved);
          requirePatch(base.population - withdrawn.size + inserted.length === expectedPopulation, 'wrong-initial-reference-population');

          db.prepare('UPDATE main.raw_unresolved_refs SET id = id + ?').run(offset);
          db.prepare(`UPDATE main.${EXTRACTION_RECEIPT} SET unresolved_refs_after = unresolved_refs_after + ?,
            unresolved_refs_through = unresolved_refs_through + ?`).run(offset, offset);
          // A fresh ordinal can coincide with a different retained storage ID.
          // Stage both keyed tables before replacing rows to avoid collisions.
          db.exec(`CREATE TEMP TABLE initial_normalized_producers AS
              SELECT ${storageId} AS raw_id, p.phase, p.batch, p.outcome
              FROM main.${PRODUCERS} p CROSS JOIN ${REPLAY_ORDER} r ON r.id = p.raw_id;
            CREATE TEMP TABLE initial_normalized_postings AS
              SELECT p.kind, p.key, ${storageId} AS producer, p.empty
              FROM main.${DEPENDENCY_POSTINGS} p CROSS JOIN ${REPLAY_ORDER} r ON r.id = p.producer;
            DELETE FROM main.${PRODUCERS};
            INSERT INTO main.${PRODUCERS} SELECT * FROM temp.initial_normalized_producers;
            DELETE FROM main.${DEPENDENCY_POSTINGS} WHERE producer > 0;
            INSERT INTO main.${DEPENDENCY_POSTINGS} SELECT * FROM temp.initial_normalized_postings;
            UPDATE main.${ATTEMPTS}
              SET raw_id = (SELECT ${storageId} FROM ${REPLAY_ORDER} r WHERE r.id = main.${ATTEMPTS}.raw_id);
            DROP TABLE temp.initial_normalized_producers;
            DROP TABLE temp.initial_normalized_postings;`);
          // Use the parked rows witnessed before payload-based legacy sealing.
          // A base row may be kept only for its own still-visible producer.
          const inherits = fields.map(field => `f.${field} IS b.${field}`).join(' AND ');
          const unmasked = 'NOT EXISTS (SELECT 1 FROM main.mask_node n WHERE n.node_id = b.from_node_id)';
          db.exec(`DELETE FROM main.mask_ref;
            INSERT INTO main.mask_ref SELECT b.id FROM base.unresolved_refs b
              WHERE NOT EXISTS (SELECT 1 FROM ${FAILURES} f WHERE f.id = b.id AND ${inherits} AND ${unmasked});
            DELETE FROM main.unresolved_refs;
            INSERT INTO main.unresolved_refs (id, ${csv}) SELECT id, ${csv} FROM ${FAILURES} f
              WHERE NOT EXISTS (SELECT 1 FROM base.unresolved_refs b WHERE b.id = f.id AND ${inherits} AND ${unmasked});`);
          seedHierarchyContributions(db);
          sealInitialOverlayDependencySchedule(db, sourcePaths);
          // The derived edges close over the base's synthesis span unless the edit masks or repeats a
          // base synthesis edge (or hides a deferred producer): the edit's shape on a healthy base,
          // not damage (review MEDIUM-4). The seed does not seal; the transaction rolls it back.
          if (!db.prepare(`SELECT 1 FROM main.${DEPENDENCY_COVERAGE} WHERE version = 1 AND edge_closure = 1`).get()) {
            throw new UnclosedDerivedEdges('unproved-initial-derived-outputs');
          }
          if (flowPartitions) publishInitialFlowPartitions(db, flowPartitions);
          writeReferenceHighWaterMark(db, highWaterMark);
          publishBundleOrder(db, order);
          // Every seed seals the edge order receipt it can prove, so the keyed successor of an exact
          // rebuild keeps the logical edge order (repair plan 4.3), not only in a Ruby checkout.
          return [...BUNDLE_REFERENCE_ORDER_TABLES, ...sealInitialEdgeOrder(db, flowPartitions !== undefined)];
        })();
      } catch (error) {
        if (error instanceof UnclosedDerivedEdges) return undefined;
        // The seed runs only in exact replay from a sealed version 1 base. Each other check compares
        // a sealed receipt with the facts this replay has just read, so a refusal is verified damage.
        if (error instanceof UnprovedOverlayPatch || error instanceof UnprovedReplayReferenceOrder) {
          throw Object.assign(new IncompatibleOrDamaged('unproved-initial-reference-order'), { cause: error });
        }
        throw error;
      }
    },
  };
}
