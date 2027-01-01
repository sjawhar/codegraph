import type { SqliteDatabase } from '../db/sqlite-adapter';
import { BUNDLE_REFERENCE_ORDER_TABLES, publishBundleOrder, seedBundleOrder } from './replay-bundle-coordinates';
import { DEPENDENCY_COVERAGE, DEPENDENCY_FILES, readBaseDependencySchedule,
  sealInitialOverlayDependencySchedule } from './replay-dependency-schedule';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { columns } from './replay-facts';
import { contributionKeys } from './replay-hierarchy-visibility';
import { requirePatch, UnprovedOverlayPatch } from './replay-patch-proof';
import { hasBaseReferenceBundleIndex, writeReferenceHighWaterMark,
  type RawReference, type ReferenceBundleReplacement } from './replay-reference-bundles';
import { UnprovedReplayReferenceOrder } from './replay-reference-order';
import { IncompatibleOrDamaged } from './replay-refusals';
import type { InitialSynthesisSeed } from './replay-initial-synthesis';
import { REFERENCE_FIELDS } from './replay-references';
import { movedSourcePaths, readBaseSourcePaths } from './replay-source-order';
import { DEPENDENCY_POSTINGS, HIERARCHY_VISIBILITY_KIND } from './resolution-dependencies';
import { DEFERRED_PRODUCERS } from './resolution-producers';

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
 * The exact overlay does not record deferred or Ruby parameter-flow producers, so their
 * effects cannot serve as ordinary outcomes in the next replay: the seed orders no checkout
 * with a Ruby file (repair plan D2 limit until b3, ruby-flow).
 */
export function hasRubyFile(db: SqliteDatabase): boolean {
  return db.prepare(`SELECT 1 FROM temp.files WHERE language = 'ruby' LIMIT 1`).get() !== undefined;
}

/**
 * Why the seed cannot order this exact replay (repair plan D2: the seed seals or ends typed).
 * The caller records it on the overlay, and the next edit names it as an edit-shape exit.
 */
export interface UnsealedInitialOrder { unsealed: string }

/**
 * Use the driver’s fresh ordinal for evidence and use the sealed or allocated ID for storage.
 * Returns why it cannot seal, or undefined for a checkout with a Ruby file (b3 lifts that limit).
 */
export function prepareInitialReferenceOrder(
  db: SqliteDatabase, sourcePaths: readonly string[], batchSize: number, expectedPopulation: number,
  synthesis?: InitialSynthesisSeed,
): InitialReferenceOrder | UnsealedInitialOrder | undefined {
  const base = readBaseDependencySchedule(db);
  // The caller seeds only from a sealed version 1 or 2 schedule on a base with the bundle index.
  if (!base || (base.version !== 1 && base.version !== 2) || !hasBaseReferenceBundleIndex(db)) {
    throw new Error('The initial reference order needs a version 1 or 2 base schedule and the raw reference bundle index');
  }
  if (hasRubyFile(db)) return undefined;
  if (db.prepare(`SELECT 1 FROM main.${ATTEMPTS}
      WHERE phase <> 'prerequisite' AND kind IN ('extends', 'implements') LIMIT 1`).get()) {
    return { unsealed: 'unproved-initial-hierarchy-phase' };
  }
  // A dependent producer the ordinary pass deferred settles in one deferred pass; its final
  // outcome is the deferred row's (the rows keyed replay's settlement writes).
  const proof = db.prepare(`SELECT count(*) AS population,
      coalesce(sum(coalesce(d.outcome, p.outcome) = 'failed'), 0) AS failed,
      coalesce(sum(p.phase NOT IN ('prerequisite', 'dependent') OR (r.prerequisite = 1) <> (p.phase = 'prerequisite')
        OR CASE p.outcome WHEN 'deferred' THEN d.raw_id IS NULL OR p.phase <> 'dependent'
            OR d.phase NOT IN ('conformance', 'this-member') OR d.outcome NOT IN ('failed', 'resolved')
          ELSE p.outcome NOT IN ('failed', 'resolved') OR d.raw_id IS NOT NULL END), 0) AS unproved
    FROM ${REPLAY_ORDER} r CROSS JOIN main.${PRODUCERS} p ON p.raw_id = r.id
    LEFT JOIN main.${DEFERRED_PRODUCERS} d ON d.raw_id = p.raw_id`).get();
  if (proof.population !== expectedPopulation || proof.unproved || proof.population !==
      db.prepare(`SELECT count(*) AS n FROM main.${PRODUCERS}`).get().n || proof.population !==
      db.prepare(`SELECT count(*) AS n FROM ${REPLAY_ORDER}`).get().n || db.prepare(`SELECT count(*) AS n
        FROM main.${DEFERRED_PRODUCERS}`).get().n !== db.prepare(`SELECT count(*) AS n FROM main.${PRODUCERS}
        WHERE outcome = 'deferred'`).get().n) {
    // A deferred-phase producer has no ordinary outcome the seed can order.
    const deferred = db.prepare(`SELECT 1 FROM main.${PRODUCERS} WHERE outcome = 'deferred' LIMIT 1`).get();
    return { unsealed: deferred ? 'unsealed-exact-deferred-producers' : 'unproved-initial-reference-population' };
  }
  if (db.prepare(`SELECT 1 FROM temp.replay_ref_input r WHERE NOT EXISTS (
      SELECT 1 FROM main.${DEPENDENCY_POSTINGS} p
      WHERE p.kind = 'node' AND p.key = r.from_node_id AND p.producer = r.id
    ) LIMIT 1`).get()) return { unsealed: 'missing-initial-node-posting' };
  const sameRaw = REFERENCE_FIELDS.split(', ').map(field => `f.${field} IS r.${field}`).join(' AND ');
  if (db.prepare(`SELECT 1 FROM temp.replay_visible_refs f
      LEFT JOIN main.${PRODUCERS} p ON p.raw_id = f.id
      LEFT JOIN main.${DEFERRED_PRODUCERS} d ON d.raw_id = f.id
      LEFT JOIN temp.replay_ref_input r ON r.id = f.id
      WHERE f.status <> 'failed' OR coalesce(d.outcome, p.outcome) IS NOT 'failed' OR NOT (${sameRaw}) LIMIT 1`).get() || proof.failed !==
      db.prepare('SELECT count(*) AS n FROM temp.replay_visible_refs').get().n) return { unsealed: 'unproved-initial-visible-references' };

  const offset = db.prepare(`SELECT max(?, ?,
    coalesce((SELECT seq FROM base.sqlite_sequence WHERE name = 'unresolved_refs'), 0),
    coalesce((SELECT seq FROM main.sqlite_sequence WHERE name = 'unresolved_refs'), 0),
    coalesce((SELECT max(id) FROM base.unresolved_refs), 0),
    coalesce((SELECT max(id) FROM main.raw_unresolved_refs), 0)) AS id`).get(base.population, expectedPopulation).id as number;
  const localMax = db.prepare('SELECT coalesce(max(id), 0) AS id FROM main.raw_unresolved_refs').get().id as number;
  const highWaterMark = offset + localMax;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(highWaterMark)) return { unsealed: 'unsafe-initial-reference-id' };
  const fields = columns(db, 'unresolved_refs').filter(field => field !== 'id');
  const csv = fields.join(', ');
  const storageId = `CASE r.local WHEN 1 THEN r.fact + ${offset} ELSE r.fact END`;
  db.exec(`CREATE TEMP TABLE initial_reference_failures (id INTEGER PRIMARY KEY, ${csv});
    INSERT INTO ${FAILURES} SELECT ${storageId}, ${fields.map(field => `f.${field}`).join(', ')}
      FROM temp.replay_visible_refs f CROSS JOIN ${REPLAY_ORDER} r ON r.id = f.id;`);
  // Preserve observed multiplicity and keep retired base failures masked even
  // when a replacement emitted an identical payload under a different ID.
  if (db.prepare(`SELECT count(*) AS n FROM ${FAILURES}`).get().n !== proof.failed) return { unsealed: 'unproved-initial-failure-count' };
  const inherits = fields.map(field => `f.${field} IS b.${field}`).join(' AND ');
  const unmasked = 'NOT EXISTS (SELECT 1 FROM main.mask_node n WHERE n.node_id = b.from_node_id)';
  // A version 2 base: the schedule seal (sealInitialOverlayDependencySchedule, hiddenDeferred) gives
  // no edge closure when the overlay hides a base deferred producer's output. publish() masks a base
  // failure that this replay did not observe again; the other arms read masks seedReplay wrote.
  if (base.version === 2 && db.prepare(`SELECT 1 FROM base.${DEFERRED_PRODUCERS} d
      CROSS JOIN base.unresolved_refs b ON b.id = d.raw_id
      WHERE NOT EXISTS (SELECT 1 FROM ${FAILURES} f WHERE f.id = b.id AND ${inherits} AND ${unmasked})
    UNION ALL SELECT 1 FROM main.mask_node m
      CROSS JOIN base.${DEPENDENCY_POSTINGS} p ON p.kind = 'node' AND p.key = m.node_id
      CROSS JOIN base.${DEFERRED_PRODUCERS} d ON d.raw_id = p.producer
    UNION ALL SELECT 1 FROM main.mask_edge m
      CROSS JOIN base.resolution_edge_admission a INDEXED BY resolution_admission_edge ON a.edge_id = m.base_id
      WHERE a.uses_final_edge = 1 AND a.phase IN ('conformance', 'this-member') LIMIT 1`).get()) {
    return { unsealed: 'unsealed-exact-hidden-deferred-outputs' };
  }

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
            CREATE TEMP TABLE initial_normalized_deferred AS
              SELECT ${storageId} AS raw_id, d.phase, d.outcome
              FROM main.${DEFERRED_PRODUCERS} d CROSS JOIN ${REPLAY_ORDER} r ON r.id = d.raw_id;
            CREATE TEMP TABLE initial_normalized_postings AS
              SELECT p.kind, p.key, ${storageId} AS producer, p.empty
              FROM main.${DEPENDENCY_POSTINGS} p CROSS JOIN ${REPLAY_ORDER} r ON r.id = p.producer;
            DELETE FROM main.${PRODUCERS};
            INSERT INTO main.${PRODUCERS} SELECT * FROM temp.initial_normalized_producers;
            DELETE FROM main.${DEFERRED_PRODUCERS};
            INSERT INTO main.${DEFERRED_PRODUCERS} SELECT * FROM temp.initial_normalized_deferred;
            DELETE FROM main.${DEPENDENCY_POSTINGS} WHERE producer > 0;
            INSERT INTO main.${DEPENDENCY_POSTINGS} SELECT * FROM temp.initial_normalized_postings;
            UPDATE main.${ATTEMPTS}
              SET raw_id = (SELECT ${storageId} FROM ${REPLAY_ORDER} r WHERE r.id = main.${ATTEMPTS}.raw_id);
            DROP TABLE temp.initial_normalized_producers;
            DROP TABLE temp.initial_normalized_postings;
            DROP TABLE temp.initial_normalized_deferred;`);
          // Use the parked rows witnessed before payload-based legacy sealing.
          // A base row may be kept only for its own still-visible producer (inherits, unmasked above).
          db.exec(`DELETE FROM main.mask_ref;
            INSERT INTO main.mask_ref SELECT b.id FROM base.unresolved_refs b
              WHERE NOT EXISTS (SELECT 1 FROM ${FAILURES} f WHERE f.id = b.id AND ${inherits} AND ${unmasked});
            DELETE FROM main.unresolved_refs;
            INSERT INTO main.unresolved_refs (id, ${csv}) SELECT id, ${csv} FROM ${FAILURES} f
              WHERE NOT EXISTS (SELECT 1 FROM base.unresolved_refs b WHERE b.id = f.id AND ${inherits} AND ${unmasked});`);
          seedHierarchyContributions(db);
          const seeded = synthesis?.publish();
          sealInitialOverlayDependencySchedule(db, sourcePaths, seeded?.explainedBaseEdges);
          // The derived edges close over the base's synthesis span unless the edit masks or repeats a
          // base synthesis edge (or hides a deferred producer): the edit's shape on a healthy base,
          // not damage (review MEDIUM-4). The seed does not seal; the transaction rolls it back.
          if (!db.prepare(`SELECT 1 FROM main.${DEPENDENCY_COVERAGE} WHERE version = 1 AND edge_closure = 1`).get()) {
            throw new UnclosedDerivedEdges('unproved-initial-derived-outputs');
          }
          writeReferenceHighWaterMark(db, highWaterMark);
          publishBundleOrder(db, order);
          return [...BUNDLE_REFERENCE_ORDER_TABLES, ...seeded?.tables ?? []];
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
