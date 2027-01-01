import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import type { BundleReferenceRanks } from './replay-bundle-coordinates';
import { requirePatch } from './replay-patch-storage';
import { IncompatibleOrDamaged, requireIntact } from './replay-refusals';
import {
  DEPENDENCY_POSTINGS, HIERARCHY_LOOKUP_SEPARATOR as separator, HIERARCHY_VISIBILITY_KIND as kind, hierarchyLookupKey,
} from './resolution-dependencies';
import type { ReferencePhase } from './resolution-producers';

const formatKey = '1';
const SUPERTYPE_BEARING_KINDS: Readonly<Record<string, true>> = {
  class: true, struct: true, interface: true, trait: true, protocol: true, enum: true,
};

type HierarchyEdge = Pick<Edge, 'source' | 'target' | 'kind'> & { line?: number | null; column?: number | null };
type HierarchyNode = { name: string; language: string; kind: string };

export function* contributionKeys(producer: number, edge: HierarchyEdge, source: HierarchyNode,
  target: HierarchyNode): IterableIterator<string> {
  // The attempt identity includes its location, so distinct edges to the same
  // target still occupy distinct positions in the resolver's ordered answer.
  // CONTROL: ruling 142's 5-element member; the producer is not in the key.
  void producer;
  const member = JSON.stringify([edge.source, edge.target, edge.kind, edge.line ?? -1, edge.column ?? -1]);
  const suffix = `${separator}c${member}`;
  yield hierarchyLookupKey('supertype', edge.source) + suffix;
  if (edge.kind === 'extends') yield hierarchyLookupKey('extends', edge.source) + suffix;
  if (target.name && source.name !== target.name &&
      (Object.hasOwn(SUPERTYPE_BEARING_KINDS, source.kind) || source.language === 'scala' && source.kind === 'module')) {
    yield hierarchyLookupKey('supertype-name', source.name, source.language) + suffix;
  }
}

/** Seal all prerequisite contenders, including duplicates of an earlier admitted attempt. */
export function sealBaseHierarchyVisibility(db: SqliteDatabase): void {
  const attempts = db.prepare(`SELECT a.raw_id AS producer, e.source, e.target, e.kind, e.line, e.col AS column
    FROM main.edges e CROSS JOIN main.resolution_edge_admission a INDEXED BY resolution_admission_edge ON a.edge_id = e.id
    WHERE e.kind IN ('extends', 'implements') AND a.uses_final_edge = 1 AND a.phase = 'prerequisite'
      AND a.outcome IN ('inserted', 'duplicate')
    UNION ALL
    SELECT a.raw_id AS producer, x.source, x.target, x.kind, x.line, x.col AS column
    FROM main.resolution_edge_exceptions x CROSS JOIN main.resolution_edge_admission a INDEXED BY resolution_admission_rank
      ON a.phase = x.phase AND a.batch = x.batch AND a.attempt = x.attempt
    WHERE x.kind IN ('extends', 'implements') AND a.uses_final_edge = 0 AND a.phase = 'prerequisite'
      AND a.outcome IN ('inserted', 'duplicate')`);
  const put = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, 0, 0)`);
  const node = db.prepare('SELECT name, language, kind FROM main.nodes WHERE id = ?');
  db.transaction(() => {
    for (const edge of attempts.iterate() as Iterable<HierarchyEdge & { producer: number | null }>) {
      if (edge.producer === null) continue;
      const source = node.get(edge.source) as HierarchyNode | undefined;
      const target = node.get(edge.target) as HierarchyNode | undefined;
      if (source && target) for (const key of contributionKeys(edge.producer, edge, source, target)) put.run(kind, key);
    }
    put.run(kind, formatKey);
  })();
}

export interface HierarchyBatchChange {
  readonly producer: number;
  /** Complete hierarchy attempts of this producer, including an empty result. */
  readonly edges: readonly Edge[];
}

export interface HierarchyVisibilityWork {
  cutPostingRows: number;
  cutAttemptRows: number;
  cutRanges: number;
  cutLookupSeeks: number;
  directPostingRows: number;
  predecessorAttemptsRead: number;
  contributionSeeks: number;
  directLookupSeeks: number;
  nodeSeeks: number;
  producerSeeks: number;
  maskSeeks: number;
  readerChecks: number;
  visibilityChecks: number;
  contributionPostsWritten: number;
}

export interface HierarchyVisibilityPlan {
  readonly work: Readonly<HierarchyVisibilityWork>;
  readonly retiredContributionKeys: ReadonlySet<string>;
  /** Call once before the driver starts resolving the selected references. */
  select(): Iterable<number>;
  /** The just-resolved prerequisite batch is visible to later batches. */
  afterBatch(phase: ReferencePhase, freshBatch: number, changes: Iterable<HierarchyBatchChange>): Iterable<number>;
}

/** Inclusive storage-ID bounds covering retained prerequisites that may change batches. */
export interface HierarchyCutRange {
  readonly firstRawId: number;
  readonly lastRawId: number;
}

interface VisibilityInputs {
  readonly ranks: BundleReferenceRanks;
  readonly predecessor?: BundleReferenceRanks;
  readonly withdrawn: ReadonlySet<number>;
  readonly prerequisiteCutRanges: Iterable<HierarchyCutRange>;
}

interface Posting {
  key: string;
  producer: number;
  overlay: 0 | 1;
}

interface Contender extends Posting {
  identity: string;
}

type PredecessorAttempt = HierarchyEdge & { producer: number };

const lookupOf = (key: string) => key.slice(0, key.indexOf(separator));
const postingRole = (key: string) => key[key.indexOf(separator) + 1];

function decodeContender(key: string): { producer: number; identity: string } {
  const start = key.indexOf(separator) + 3;
  // CONTROL: a 5-element member names no producer; its identity is the whole member.
  if (!/^\d/.test(key.slice(start))) return { producer: 0, identity: key.slice(start - 1) };
  const end = key.indexOf(',', start);
  const producer = Number(key.slice(start, end));
  requireIntact(end > start && Number.isSafeInteger(producer) && producer > 0, 'damaged-hierarchy-visibility-receipt');
  return { producer, identity: `[${key.slice(end + 1)}` };
}

/** Plan at the same cutoff as the resolver. An attempt in batch b first contributes at b + 1. */
export function planHierarchyVisibility(db: SqliteDatabase, inputs: VisibilityInputs): HierarchyVisibilityPlan {
  const { ranks, predecessor, withdrawn, prerequisiteCutRanges } = inputs;
  // The base resolution seals this marker posting just before the dependency seal, which the keyed route proved.
  requireIntact(db.prepare(`SELECT 1 FROM base.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ? AND producer = 0`)
    .get(kind, formatKey), 'missing-hierarchy-visibility-receipt');
  const work: HierarchyVisibilityWork = { cutPostingRows: 0, cutAttemptRows: 0, cutRanges: 0, cutLookupSeeks: 0,
    directPostingRows: 0, predecessorAttemptsRead: 0,
    contributionSeeks: 0, directLookupSeeks: 0, nodeSeeks: 0, producerSeeks: 0, maskSeeks: 0,
    readerChecks: 0, visibilityChecks: 0, contributionPostsWritten: 0 };
  const retiredContributionKeys = new Set<string>();
  const priorProducer = db.prepare('SELECT 1 FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?');
  const priorRaw = db.prepare('SELECT 1 FROM prior_overlay.raw_unresolved_refs WHERE id = ?');
  const baseRaw = db.prepare(`SELECT EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path) AS masked
    FROM base.raw_unresolved_refs r WHERE r.rowid = ?`);
  const baseBatch = db.prepare('SELECT batch FROM base.resolution_reference_producers WHERE raw_id = ?');
  const origins = new Map<number, 0 | 1 | undefined>();
  function liveOrigin(id: number): 0 | 1 | undefined {
    if (origins.has(id)) return origins.get(id);
    const base = baseRaw.get(id);
    const origin = base ? (base.masked ? undefined : priorProducer.get(id) ? 1 : 0) : priorRaw.get(id) ? 1 : undefined;
    origins.set(id, origin);
    work.maskSeeks += base?.masked ? 1 : 2;
    return origin;
  }
  const previousBatches = new Map<number, number>();
  function previousBatch(id: number): number {
    const cached = previousBatches.get(id);
    if (cached !== undefined) return cached;
    const batch = predecessor ? predecessor.coordinate(id).coordinate.batch : baseBatch.get(id)?.batch;
    // A predecessor's batch is computed from its order; only the base's producer row is read here.
    requireIntact(typeof batch === 'number' && Number.isSafeInteger(batch) && batch >= 0, 'damaged-base-reference-schedule');
    previousBatches.set(id, batch);
    return batch;
  }

  const seekLookup = db.prepare(`SELECT p.key, p.producer, 0 AS overlay FROM base.${DEPENDENCY_POSTINGS} p
    WHERE p.kind = @kind AND p.key >= @start AND p.key < @end
    UNION ALL SELECT p.key, p.producer, 1 AS overlay FROM prior_overlay.${DEPENDENCY_POSTINGS} p
    WHERE p.kind = @kind AND p.key >= @start AND p.key < @end ORDER BY key, producer`);
  const seekReaders = (schema: 'base' | 'prior_overlay') => db.prepare(`SELECT key, producer
    FROM ${schema}.${DEPENDENCY_POSTINGS} INDEXED BY resolution_dependency_by_producer
    WHERE producer BETWEEN ? AND ? AND kind = ? AND substr(key, -2) = char(31) || 'r'`);
  const readersByProducer = [seekReaders('base'), seekReaders('prior_overlay')] as const;
  const attempts = [db.prepare(`SELECT a.raw_id AS producer, coalesce(x.source, e.source) AS source,
      coalesce(x.target, e.target) AS target,
      coalesce(x.kind, e.kind) AS kind, CASE a.uses_final_edge WHEN 1 THEN e.line ELSE x.line END AS line,
      CASE a.uses_final_edge WHEN 1 THEN e.col ELSE x.col END AS column
    FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
    LEFT JOIN base.edges e ON a.uses_final_edge = 1 AND e.id = a.edge_id
    LEFT JOIN base.resolution_edge_exceptions x
      ON a.uses_final_edge = 0 AND x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt
    WHERE a.raw_id BETWEEN ? AND ? AND a.phase = 'prerequisite' AND a.outcome IN ('inserted', 'duplicate')
      AND coalesce(x.kind, e.kind) IN ('extends', 'implements')`),
  db.prepare(`SELECT raw_id AS producer, source, target, kind, line, col AS column
    FROM prior_overlay.resolution_edge_attempts INDEXED BY resolution_attempts_producer
    WHERE raw_id BETWEEN ? AND ? AND phase = 'prerequisite' AND kind IN ('extends', 'implements')`)] as const;
  const findPredecessorNode = db.prepare(`SELECT name, language, kind FROM prior_overlay.nodes WHERE id = @id
    UNION ALL SELECT name, language, kind FROM base.nodes n WHERE n.id = @id
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_node m WHERE m.node_id = n.id) LIMIT 1`);
  const hasContribution = (schema: 'base' | 'prior_overlay') => db.prepare(`SELECT 1 FROM ${schema}.${DEPENDENCY_POSTINGS}
    WHERE kind = ? AND key = ? AND producer = 0`);
  const stored = [hasContribution('base'), hasContribution('prior_overlay')] as const;
  function* storedContributionKeys(attempt: PredecessorAttempt, origin: 0 | 1): IterableIterator<string> {
    work.nodeSeeks += 2;
    const source = findPredecessorNode.get({ id: attempt.source }) as HierarchyNode | undefined;
    const target = findPredecessorNode.get({ id: attempt.target }) as HierarchyNode | undefined;
    if (!source || !target) return;
    for (const key of contributionKeys(attempt.producer, attempt, source, target)) {
      work.contributionSeeks++;
      if (stored[origin].get(kind, key)) yield key;
    }
  }

  function oldContributionKeys(id: number): Set<string> {
    const keys = new Set<string>();
    const origin = liveOrigin(id);
    if (origin === undefined) return keys;
    work.producerSeeks++;
    for (const attempt of attempts[origin].iterate(id, id) as Iterable<PredecessorAttempt>) {
      work.predecessorAttemptsRead++;
      for (const key of storedContributionKeys(attempt, origin)) {
        keys.add(key);
        if (origin === 1) retiredContributionKeys.add(key);
      }
    }
    return keys;
  }

  const cutReaders = new Map<string, Posting[]>();
  function cutContributionLookups(): Set<string> {
    const lookups = new Set<string>();
    const moved = new Map<number, boolean>();
    function crossed(id: number, origin: 0 | 1): boolean {
      if (withdrawn.has(id) || liveOrigin(id) !== origin) return false;
      let result = moved.get(id);
      if (result === undefined) {
        const fresh = ranks.coordinate(id);
        result = fresh.phase === 'prerequisite' && fresh.coordinate.batch !== previousBatch(id);
        moved.set(id, result);
      }
      return result;
    }
    const collectReader = (key: string, producer: number, origin: 0 | 1) => {
      if (!crossed(producer, origin)) return;
      const lookup = lookupOf(key);
      let readers = cutReaders.get(lookup);
      if (!readers) cutReaders.set(lookup, readers = []);
      readers.push({ key, producer, overlay: origin });
    };
    for (const { firstRawId, lastRawId } of prerequisiteCutRanges) {
      requirePatch(Number.isSafeInteger(firstRawId) && Number.isSafeInteger(lastRawId) &&
        firstRawId > 0 && lastRawId >= firstRawId, 'invalid-hierarchy-cut-range');
      work.cutRanges++;
      for (const origin of [0, 1] as const) {
        for (const { key, producer } of readersByProducer[origin].iterate(firstRawId, lastRawId, kind)) {
          work.cutPostingRows++;
          collectReader(key, producer, origin);
        }
        for (const attempt of attempts[origin].iterate(firstRawId, lastRawId) as Iterable<PredecessorAttempt>) {
          work.cutAttemptRows++;
          work.predecessorAttemptsRead++;
          if (!crossed(attempt.producer, origin)) continue;
          for (const key of storedContributionKeys(attempt, origin)) lookups.add(lookupOf(key));
        }
      }
    }
    return lookups;
  }

  const settled = new Set<number>();
  const staged = new Map<string, Map<string, number>>();
  type Availability = { before: number; after: number };
  const unseen = Number.POSITIVE_INFINITY;
  function compare(readers: readonly Posting[], contributions: readonly Contender[], lookup: string,
    selected: Set<number>, afterBatch = -1): void {
    if (!readers.length || !contributions.length && !staged.has(lookup)) return;
    const edges = new Map<string, Availability>();
    const availability = (key: string) => {
      let edge = edges.get(key);
      if (!edge) edges.set(key, edge = { before: unseen, after: unseen });
      return edge;
    };
    for (const post of contributions) {
      if (liveOrigin(post.producer) !== post.overlay) continue;
      const edge = availability(post.identity);
      edge.before = Math.min(edge.before, previousBatch(post.producer));
      if (!withdrawn.has(post.producer) && !settled.has(post.producer)) {
        edge.after = Math.min(edge.after, ranks.coordinate(post.producer).coordinate.batch);
      }
    }
    for (const [key, batch] of staged.get(lookup) ?? []) {
      const edge = availability(key);
      edge.after = Math.min(edge.after, batch);
    }
    const all = [...edges.values()];
    const changed = all.filter(edge => edge.before !== edge.after);
    const candidatesAtLookup = changed.length ? readers : cutReaders.get(lookup);
    if (!candidatesAtLookup?.length || !all.length) return;
    // Outgoing hierarchy queries sort by kind, target, line, and column. An
    // unchanged visible identity set preserves that order and multiplicity.
    // Resolve affected readers through the original query and its own caps,
    // filters, and first-result behavior.
    const seen = new Map<string, boolean>();
    for (const post of candidatesAtLookup) {
      if (withdrawn.has(post.producer) || settled.has(post.producer) || selected.has(post.producer) ||
          liveOrigin(post.producer) !== post.overlay) continue;
      const fresh = ranks.coordinate(post.producer);
      if (fresh.coordinate.batch <= afterBatch) continue;
      work.readerChecks++;
      // Dependent and deferred readers see all ordinary prerequisite links.
      const linked = fresh.phase === 'dependent' || postingRole(post.key) === 'd';
      const before = linked ? unseen : previousBatch(post.producer);
      const after = linked ? unseen : fresh.coordinate.batch;
      const pair = linked ? 'linked' : `${before}:${after}`;
      let differs = seen.get(pair);
      if (differs === undefined) {
        // A reader can cross an unchanged contender's batch.
        const candidates = before === after ? changed : all;
        differs = candidates.some(edge => {
          work.visibilityChecks++;
          return (edge.before < before) !== (edge.after < after);
        });
        seen.set(pair, differs);
      }
      if (differs) selected.add(post.producer);
    }
  }

  function compareLookup(lookup: string, selected: Set<number>, scope: 'cut' | 'direct', afterBatch = -1,
    readerSubset?: readonly Posting[]): void {
    work[scope === 'cut' ? 'cutLookupSeeks' : 'directLookupSeeks']++;
    const prefix = lookup + separator;
    const rows = seekLookup.iterate({
      kind, start: readerSubset ? `${prefix}c` : prefix, end: readerSubset ? `${prefix}d` : `${lookup}\x20`,
    }) as Iterable<Posting>;
    const readers: Posting[] = [];
    const contributions: Contender[] = [];
    for (const post of rows) {
      work[scope === 'cut' ? 'cutPostingRows' : 'directPostingRows']++;
      const role = postingRole(post.key);
      // CONTROL: the planner uses only what the key holds; a contender whose key names no producer gives no batch.
      if (role === 'c' && post.producer === 0) {
        const contender = decodeContender(post.key);
        if (contender.producer > 0) contributions.push({ ...post, ...contender });
      }
      else if ((role === 'r' || role === 'd') && post.producer > 0) readers.push(post);
      else throw new IncompatibleOrDamaged('damaged-hierarchy-visibility-receipt');
    }
    compare(readerSubset ?? readers, contributions, lookup, selected, afterBatch);
  }

  function selectKeys(keys: ReadonlySet<string>, afterBatch = -1): Set<number> {
    const selected = new Set<number>();
    for (const lookup of keys) compareLookup(lookup, selected, 'direct', afterBatch);
    return selected;
  }

  const findNode = db.prepare('SELECT name, language, kind FROM nodes WHERE id = ?');
  const put = db.prepare(`INSERT OR IGNORE INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, 0, 0)`);
  return {
    work,
    retiredContributionKeys,
    select() {
      const cutLookups = cutContributionLookups();
      const directLookups = new Set<string>();
      for (const id of withdrawn) for (const key of oldContributionKeys(id)) directLookups.add(lookupOf(key));
      const selected = selectKeys(directLookups);
      // Contributor moves can change the answer of any reader of the key.
      for (const lookup of cutLookups) if (!directLookups.has(lookup)) compareLookup(lookup, selected, 'cut');
      // A moving reader by itself only needs the contenders for its own key.
      for (const [lookup, readers] of cutReaders) {
        if (!directLookups.has(lookup) && !cutLookups.has(lookup)) compareLookup(lookup, selected, 'cut', -1, readers);
      }
      return selected;
    },
    afterBatch(phase, freshBatch, changes) {
      const keys = new Set<string>();
      db.transaction(() => {
        for (const { producer, edges } of changes) {
          const hierarchy = edges.filter(edge => edge.kind === 'extends' || edge.kind === 'implements');
          requirePatch(phase === 'prerequisite' || hierarchy.length === 0, 'hierarchy-at-dependent-boundary');
          if (phase !== 'prerequisite') continue;
          if (withdrawn.has(producer)) {
            requirePatch(hierarchy.length === 0, 'retired-hierarchy-producer-emitted');
            continue;
          }
          requirePatch(!settled.has(producer), 'repeated-hierarchy-producer');
          const fresh = ranks.coordinate(producer);
          requirePatch(fresh.phase === phase && fresh.coordinate.batch === freshBatch, 'wrong-hierarchy-producer-boundary');
          const before = oldContributionKeys(producer);
          const after = new Set<string>();
          for (const edge of hierarchy) {
            work.nodeSeeks += 2;
            const source = findNode.get(edge.source) as HierarchyNode | undefined;
            const target = findNode.get(edge.target) as HierarchyNode | undefined;
            if (source && target) for (const key of contributionKeys(producer, edge, source, target)) after.add(key);
          }
          settled.add(producer);
          for (const key of before) if (!after.has(key)) keys.add(lookupOf(key));
          for (const key of after) {
            const lookup = lookupOf(key);
            if (!before.has(key)) keys.add(lookup);
            let entries = staged.get(lookup);
            if (!entries) staged.set(lookup, entries = new Map());
            const { identity } = decodeContender(key);
            entries.set(identity, Math.min(entries.get(identity) ?? unseen, freshBatch));
            work.contributionPostsWritten += put.run(kind, key).changes;
          }
        }
      })();
      return selectKeys(keys, freshBatch);
    },
  };
}
