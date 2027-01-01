import * as fs from 'node:fs';
import * as path from 'node:path';
import CodeGraph from '../index';
import { DatabaseConnection } from '../db';
import { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { ExtractionOrchestrator } from '../extraction';
import { kernelRoutes } from '../extraction/kernel';
import { ReferenceResolver } from '../resolution';
import { replayInput } from '../resolution/input-reader';
import type { Language } from '../types';
import { attachImmutableBase, OVERLAY_BASE_EDGE_ORDER } from './attachment';
import { observeSharedPhases, startSharedPhase } from './phases';
import { createReplayWork, EXTRACTION_CONTEXT, type ReplayWork } from './replay-facts';
import { replayExtractionSelection } from './replay-extraction';
import { sealReplay, seedReplay, snapshotReplay } from './replay-sparse';
import { authorizedSourceScan, verifySourceReads, type InputFile } from './snapshot';
import { SharedIndexError } from './store';
import { ReplayInputChecks, type InputWitness } from './witnesses';
import { ReferenceWitnesses, type ReferenceReuseStats } from './reference-witnesses';
import { ReplayReferences, type ReplayReferenceWrites } from './replay-references';
import type { PriorInputDiscovery } from './replay-affected-references';
import type { PatchPublication } from './replay-patch-storage';
import { DEPENDENCY_POSTINGS, dependencyReceipt, ResolutionDependencyCapture } from './resolution-dependencies';
import { ReplayDependencyOutcomes } from './replay-dependency-outcomes';
import { DEFERRED_PRODUCERS } from './resolution-producers';
import { DEPENDENCY_OVERLAY_EXTRACTION, DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_OUTCOMES,
  readBaseDependencySchedule } from './replay-dependency-schedule';
import { isPredecessorRefusal, tryDependencyPatch, UnprovedDependencyPatch } from './replay-dependency-patch';
import { hasBaseReferenceBundleIndex } from './replay-reference-bundles';
import { IncompatibleOrDamaged, requireIntact, RetryOrRefuse } from './replay-refusals';
import { hasRubyFile, prepareInitialReferenceOrder, type InitialReferenceOrder,
  UNPROVED_INITIAL_DERIVED_OUTPUTS } from './replay-initial-reference-order';
import { UNORDERED_PREDECESSOR_KEY, UNSUPPORTED_RUBY_REFERENCE_ORDER } from './replay-predecessor-proof';
import type { UnsealedCause } from './replay-unsealed-cause';
import { captureInitialSynthesis } from './replay-initial-synthesis';
import { changedFromBasePartitions, matchBaseFrameworkSuffix, stageBaseFrameworkSuffix,
  withRetiredBasePartitions } from './replay-initial-post-extract';
import { publishDerivedPartitions, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import { countSyncWork } from './sync-record';
import { asUnreadableInput, leaveKeyedRoute, repeatsExit } from './edit-shape-exit';

/**
 * The prior overlay cannot be the keyed predecessor of this edit. The sync drops it and
 * rebuilds from the base (publishOverlay), which writes a keyed-capable predecessor.
 * `refusal` is the recorded refusal that dropped it: the rebuild records it once.
 */
export class PriorOverlayRefused extends Error {
  constructor(readonly reason: string, readonly refusal?: unknown) { super(reason); }
}

export interface ReplayOverlayOptions {
  checkoutRoot: string;
  baseDbPath: string;
  added: readonly string[];
  changed: readonly string[];
  deleted: readonly string[];
  workArea: string;
  verificationInputs: readonly InputFile[];
  reuseSourceScan?: boolean;
  /** The published overlay on this base, under the checkout lock and base lease. */
  previousOverlayPath?: string;
  /** External resolver inputs of a clean predecessor whose graph is entirely inherited. */
  basePredecessor?: readonly InputWitness[];
  publicationPageSize?: number;
  discovery?: PriorInputDiscovery;
  onlyAddedInputs?: boolean;
  onParse?: (file: string) => void;
  forceExactReplay?: boolean;
  sparsePublicationFallback?: string;
  /** Why the sync dropped its prior overlay; the rebuild from the base reports this reason. */
  rebuildReason?: string;
  /** The refusal that dropped the prior overlay: a rebuild from the base that meets it again records it once. */
  rebuildRefusal?: unknown;
  measureReplayWork?: boolean;
}

export interface OverlayReplay {
  stageDbPath: string;
  changedPaths: string[];
  /** Base-relative count from full replay, including re-extracted and deleted paths. */
  effectiveDifferences?: number;
  sourcePaths: readonly string[];
  witnesses: InputWitness[];
  referenceReuse: ReferenceReuseStats;
  referenceWrites: ReplayReferenceWrites;
  replayWork: ReplayWork;
  publication?: PatchPublication;
}

export { admitSourceReads } from './snapshot';

export function verifyReplayWitnesses(checkoutRoot: string, witnesses: readonly InputWitness[]): void {
  for (const witness of witnesses) {
    if (!replayInput(checkoutRoot, witness)) {
      throw new SharedIndexError('needs-rebase', `input ${witness.op.op} ${witness.op.path}`);
    }
  }
}

export async function replayOverlay(options: ReplayOverlayOptions): Promise<OverlayReplay> {
  countSyncWork('replayRuns');
  const { sparsePublicationFallback } = options;
  // Exact replay from the base: a rebuild a sync asked for, or the test oracle. A sync always
  // names its predecessor (a published overlay or the base); only a caller outside a sync names
  // neither, and it gets the oracle.
  if (options.forceExactReplay || (!options.previousOverlayPath && !options.basePredecessor)) {
    return buildReplayOverlay({ ...options, forceExactReplay: true }, { sparsePublicationFallback });
  }
  let refusal: { reason: string; verifiedExtractionPath?: string; error?: unknown };
  try {
    const keyed = await tryDependencyPatch(options);
    if (keyed) return options.rebuildReason === undefined ? keyed : reportRebuild(keyed, options.rebuildReason);
    // tryDependencyPatch noted the edit-shape exit at the condition that returned nothing.
    refusal = { reason: 'unaligned-predecessor-edit' };
  } catch (raised) {
    // The rebuild from the base that meets the refusal which dropped the prior overlay raises that
    // one exit again: it is recorded once (B1Lead decision D-a).
    const error = repeatsExit(raised, options.rebuildRefusal) ? options.rebuildRefusal : raised;
    // A refusal of one of the three kinds leaves the keyed route; any other error is a defect (M5).
    const exit = leaveKeyedRoute(error);
    // Ruling 136 §5: a sync that cannot read or hold its inputs publishes nothing.
    if (exit.kind === 'RetryOrRefuse') throw error;
    // Repair plan D2: a prior overlay that the predecessor proof refuses is damaged, older or
    // recorded as unsealed, and no edit causes damage. The sync drops it: publishOverlay rebuilds
    // from the base on the keyed route, which seals a keyed predecessor (ruling 136 section 5).
    if (options.previousOverlayPath && (exit.kind === 'IncompatibleOrDamaged' || isPredecessorRefusal(raised))) {
      throw new PriorOverlayRefused(exit.reason, error);
    }
    refusal = {
      reason: exit.reason, error,
      verifiedExtractionPath: raised instanceof UnprovedDependencyPatch ? raised.verifiedExtractionPath : undefined,
    };
  }
  // The keyed route refused the edit itself: exact replay from the base, once, seals what it can.
  // The sync reports the refusal that took it off the keyed edit: a dropped prior overlay's reason
  // when this is its rebuild, not the later refusal from the base.
  return buildReplayOverlay({ ...options, forceExactReplay: true }, {
    sparsePublicationFallback, dependencyFallback: options.rebuildReason ?? refusal.reason,
    verifiedExtractionPath: refusal.verifiedExtractionPath, keyedExit: refusal.error,
  });
}

/** A keyed rebuild from the base after the prior overlay was dropped reports the reason it was dropped. */
function reportRebuild(replay: OverlayReplay, reason: string): OverlayReplay {
  const execution = replay.replayWork.dependencyExecution;
  if (execution) replay.replayWork.dependencyExecution = { ...execution, route: 'fallback', reason };
  return replay;
}

/**
 * Exact replay from the base: every changed file is extracted again and every reference is
 * resolved again. It never reuses a prior overlay's rows, and it seals the keyed receipts
 * (bundle order, schedule coverage, dependency seal) when the base allows it.
 */
async function buildReplayOverlay(options: ReplayOverlayOptions & { forceExactReplay: true }, fallbacks: {
  sparsePublicationFallback?: string;
  dependencyFallback?: string;
  verifiedExtractionPath?: string;
  /** The refusal the keyed route left on before this rebuild from the base (D-a). */
  keyedExit?: unknown;
}): Promise<OverlayReplay> {
  // Every exact replay counts, whatever route label the sync ends with (ruling 191a).
  countSyncWork('exactReplays');
  const { checkoutRoot, baseDbPath, workArea } = options;
  const directory = fs.mkdtempSync(path.join(workArea, '.replay-'));
  const stageDbPath = path.join(directory, 'stage.db');
  const extractedPath = path.join(directory, 'extracted.db');
  const connection = DatabaseConnection.initialize(stageDbPath, { pageSize: options.publicationPageSize });
  const db = connection.getDb();
  let verificationError: unknown;
  try {
    // Only a sealed base can be attached without opening its journal.
    attachImmutableBase(db, baseDbPath);
    const baseDependencyReceipt = dependencyReceipt(db, 'base');
    let postExtractReferencesStreamed = false;
    const phases = observeSharedPhases(db, [stageDbPath, extractedPath], (file, phase) => {
      snapshotReplay(db, file, phase === 'raw' ? 'raw' : phase === 'post-extract' && postExtractReferencesStreamed
        ? 'streamed' : 'stored');
    });
    const extracted = DatabaseConnection.initialize(extractedPath);
    const extractedDb = extracted.getDb();
    const extractedQueries = new QueryBuilder(extractedDb);
    const differing = new Set([...options.added, ...options.changed]);
    const changed = new Set(differing);
    const deleted = new Set(options.deleted);
    const digests = new Map(options.verificationInputs);
    const verify = verifySourceReads(checkoutRoot, digests);
    const checks = new ReplayInputChecks(checkoutRoot, verify);
    const work = createReplayWork(false, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    if (fallbacks.sparsePublicationFallback !== undefined) work.sparsePublicationFallback = fallbacks.sparsePublicationFallback;
    // A sync's exact replay always reports its route and the reason it left the keyed route.
    const dependencyFallback = fallbacks.dependencyFallback ??
      (options.discovery ? fallbacks.sparsePublicationFallback : undefined);
    if (dependencyFallback !== undefined) {
      work.dependencyExecution = { route: 'fallback', reason: dependencyFallback,
        producerVisits: 0, postingReads: 0, exactAttempts: 0, donorBytes: 0 };
    }
    const orchestrator = new ExtractionOrchestrator(checkoutRoot, extractedQueries, checks);
    let scanned: string[] = [];
    try {
      const baseFiles = new Map<string, { language: Language; signature: string }>();
      for (const { path, language, signature } of db.prepare(`SELECT f.path, f.language, x.signature
        FROM base.files f JOIN base.${EXTRACTION_CONTEXT} x ON x.path = f.path`).iterate()) {
        baseFiles.set(path, { language, signature });
      }
      const extraction = replayExtractionSelection(extractedDb, differing, digests, (file, language) =>
        JSON.stringify([language, orchestrator.extractionSignature(file, language), kernelRoutes(language),
          process.env.CODEGRAPH_KERNEL_PATH ?? null]),
      // Exact replay rebuilds from the base: it never reuses a prior overlay's extraction rows.
      undefined, fallbacks.verifiedExtractionPath);
      const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined, {
        ...extraction,
        sourceScan: options.reuseSourceScan ? authorizedSourceScan(checkoutRoot, options.verificationInputs) : undefined,
        selectFiles: (paths) => {
          scanned = paths;
          return paths.filter((file) => {
            if (deleted.has(file)) return false;
            const old = baseFiles.get(file);
            if (old && old.signature !== orchestrator.extractionSignature(file, old.language)) changed.add(file);
            return changed.has(file);
          });
        },
        verifyRead: (file, bytes, stats) => {
          try { verify(file, bytes, true, stats.size); }
          catch (error) { verificationError ??= error; throw error; }
        },
        onParse: options.onParse,
      });
      if (verificationError !== undefined) throw verificationError;
      if (!result.success || result.filesErrored > 0 || result.filesIndexed + result.filesSkipped !== result.filesDiscovered) {
        throw new SharedIndexError('needs-rebase', `Changed files could not be extracted: ${result.errors[0]?.message ?? 'incomplete parse'}`);
      }
      if (extractedDb.prepare('PRAGMA main.journal_mode = DELETE').get().journal_mode !== 'delete') {
        throw new Error('Could not close changed extraction facts in rollback-journal mode');
      }
    } finally {
      extracted.close();
    }
    phases?.enter('seed-replay');
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    let logicalDb: SqliteDatabase;
    try {
      db.pragma('journal_mode = MEMORY');
      db.pragma('synchronous = OFF');
      connection.beginBulkNodeLoad();
      logicalDb = seedReplay(db, scanned, changed, deleted, work);
      phases?.sample();
    } finally {
      db.exec('DETACH DATABASE extracted');
      fs.unlinkSync(extractedPath);
    }
    const references = new ReplayReferences(logicalDb, work);
    const batchSize = 5000;
    const queries = new QueryBuilder(logicalDb, false, true);
    phases?.checkpoint('raw');
    const resolver = new ReferenceResolver(checkoutRoot, queries, checks);
    const referenceWitnesses = new ReferenceWitnesses(logicalDb, 'reuse', undefined, false);
    let captureInitialOrder = false;
    // Repair plan D2: an exact replay that seeds no keyed receipts records why on the overlay (a closed list).
    let unsealed: UnsealedCause | undefined;
    // S-e (repair plan 1.3 D3): every base this engine seals has the raw reference bundle index,
    // and the keyed route refuses a base without it. A sync's exact rebuild cannot order bundles on
    // it either, so it refuses as an incompatible base instead of publishing without bundle order.
    if (options.discovery !== undefined) requireIntact(hasBaseReferenceBundleIndex(db), 'missing-base-reference-bundle-index');
    // Exact replay rebuilds from the base whether or not a prior overlay exists, so it seeds the
    // keyed receipts (bundle order, schedule coverage, dependency seal) in both cases.
    const baseScheduleVersion = readBaseDependencySchedule(db)?.version;
    // A sealed version 2 schedule is a base with deferred producers: the seed records them too.
    const initialOrderEligible = options.discovery !== undefined &&
      baseDependencyReceipt === 'sealed' && (baseScheduleVersion === 1 || baseScheduleVersion === 2);
    // Post-extract takes the base build's path, so the seed records its derived partitions (family 3).
    const postExtractPartitions: DerivedPartitionUpdate[] | undefined = initialOrderEligible ? [] : undefined;
    resolver.postExtractPartitions = postExtractPartitions;
    const baseFrameworks = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get('resolver_frameworks_at_index')?.value;
    const dependencyCapture = initialOrderEligible ? new ResolutionDependencyCapture(logicalDb, () => false) : undefined;
    let outcomes: ReplayDependencyOutcomes | undefined;
    if (dependencyCapture) {
      const exact = () => captureInitialOrder;
      const producer = (ref: Parameters<ReplayReferences['overlayInput']>[0]) => {
        if (exact()) return ref.rowId;
        const input = references.overlayInput(ref);
        // Local occurrence IDs live in the overlay's raw extraction table.
        return input && (input.local ? -input.rawId : input.rawId);
      };
      // The seed records deferred producers (their reads, outcomes and attempts) as keyed replay does.
      outcomes = new ReplayDependencyOutcomes(logicalDb, producer, () => false, initialOrderEligible, exact);
      resolver.referenceDependencies = { capture: dependencyCapture, producer, exact, outcomes };
    }
    // The seed captures synthesis through the base build's own path (family 1 of the D2 seal).
    const synthesisCapture = dependencyCapture ? captureInitialSynthesis(logicalDb) : undefined;
    const finishReferences = startSharedPhase('reference-replay');
    let referenceBatchPopulation: number | undefined;
    await resolver.resolveFullIndex(
      undefined,
      async (resolve, link, feed, pendingPopulation) => {
        referenceBatchPopulation = pendingPopulation;
        resolver.goFuncFieldSynthesis = captureInitialOrder ? synthesisCapture?.synthesis : undefined;
        const result = await resolver.resolveAndPersistBatched(resolve, undefined, link, undefined, true, feed, references.writes);
        referenceWitnesses.stats.resolved = result.stats.total;
        if (work.dependencyExecution?.route === 'fallback') work.dependencyExecution.exactAttempts = referenceWitnesses.stats.resolved;
        if (captureInitialOrder) {
          const stats = work.dependencyExecution ??= { route: 'fallback', reason: 'initial-exact-replay',
            producerVisits: 0, postingReads: 0, exactAttempts: 0, donorBytes: 0 };
          stats.producerVisits = stats.exactAttempts = result.stats.total;
        }
        return result;
      },
      undefined,
      phases,
      (canStream, appended) => {
        // Repair plan D2, family 3: the partitions above cover any post-extract change. Appended
        // references seal when they repeat the base's framework suffix. Another framework set stays
        // unsealed: keyed replay takes the base's set as its predecessor's (previousFrameworks in
        // replay-dependency-patch.ts), so it would keep extraction and hooks run under the other set.
        const frameworksUnchanged = JSON.stringify(resolver.getDetectedFrameworks().sort()) === baseFrameworks;
        const suffix = initialOrderEligible && canStream && frameworksUnchanged ? matchBaseFrameworkSuffix(db, appended) : undefined;
        if (suffix) {
          captureInitialOrder = true;
          // Every producer needs its exact outcome and reads to seed a predecessor.
          const feed = references.prepare(true, undefined, appended);
          stageBaseFrameworkSuffix(db, suffix, feed?.postExtractStart);
          postExtractReferencesStreamed = feed !== undefined;
          return feed;
        }
        if (initialOrderEligible) {
          unsealed = !frameworksUnchanged ? 'unsealed-exact-framework-change'
            : canStream ? 'unsealed-exact-appended-references' : 'unsealed-exact-post-extract-scope';
        }
        // Keep the exact control physical when a hook mutates the pending set.
        const feed = references.prepare(canStream && appended.length === 0, undefined, appended);
        postExtractReferencesStreamed = feed !== undefined;
        return feed;
      },
    );
    finishReferences(undefined, { ...referenceWitnesses.stats, ...references.writes,
      ...(referenceBatchPopulation === undefined ? {} : { referenceBatchPopulation }),
      rawReferencePopulation: work.rawReferencePopulation,
      groupReferencesAdmitted: work.groupReferencesAdmitted,
      groupRejectedNoProof: work.groupRejections.noProof,
      groupRejectedContactChanged: work.groupRejections.contactChanged,
      groupRejectedBatchChanged: work.groupRejections.batchChanged,
      groupRejectedProbeChanged: work.groupRejections.probeChanged,
      goFuncFieldReused: Number(work.goFuncField.result === 'reused'),
      goFuncFieldChecks: work.goFuncField.checks,
      goFuncFieldEdgeSeeks: work.goFuncField.edgeSeeks,
      goFuncFieldNodeSeeks: work.goFuncField.nodeSeeks,
      goFuncFieldProposals: work.goFuncField.proposals,
    });
    CodeGraph.stampReplayMetadata(connection, queries, checkoutRoot, orchestrator, resolver, scanned.length);
    phases?.enter('verify-replay-inputs');
    const witnesses = checks.observed();
    verifyReplayWitnesses(checkoutRoot, witnesses);
    phases?.enter('seal-replay');
    let initialOrder: InitialReferenceOrder | undefined;
    if (captureInitialOrder && dependencyCapture) {
      dependencyCapture.flush();
      // resolveFullIndex runs the batched pass, which sets the population, before it returns: a miss is a defect.
      if (referenceBatchPopulation === undefined) throw new Error('The batched reference pass did not run before the seal');
      // Synthesis outputs seed keyed replay through the receipts the capture wrote (family 1).
      const synthesis = synthesisCapture?.prepare();
      if (synthesis && 'unsealed' in synthesis) unsealed = synthesis.unsealed;
      else if (outcomes?.deferredIncomplete) unsealed = 'unproved-initial-deferred-producers';
      else {
        const prepared = prepareInitialReferenceOrder(db, scanned, batchSize, referenceBatchPopulation, synthesis);
        if (prepared && 'unsealed' in prepared) unsealed = prepared.unsealed;
        else initialOrder = prepared;
      }
    }
    // The overlay publishes only the post-extract partitions that differ from the base's (review finding 9).
    if (initialOrder) {
      publishDerivedPartitions(db, changedFromBasePartitions(db, withRetiredBasePartitions(db, postExtractPartitions ?? [])));
    }
    // The seed orders no checkout with a Ruby file until b3: the overlay records why it has no keyed receipts.
    const unordered = dependencyCapture !== undefined && hasRubyFile(db);
    sealReplay(logicalDb, work);
    let initialTables: readonly string[] | undefined;
    if (dependencyCapture) {
      initialTables = initialOrder?.publish();
      // The seed's derived edges did not close, so it rolled back (review MEDIUM-4): record why.
      if (initialOrder && !initialTables) unsealed = UNPROVED_INITIAL_DERIVED_OUTPUTS;
      if (captureInitialOrder && !initialTables) {
        db.exec(`DELETE FROM main.${DEPENDENCY_POSTINGS}`);
        synthesisCapture?.discard();
      }
      const tables: string[] = [...DEPENDENCY_OVERLAY_EXTRACTION];
      if (initialTables) {
        tables.push(...DEPENDENCY_OVERLAY_OUTCOMES, DEFERRED_PRODUCERS, ...initialTables, ...DEPENDENCY_OVERLAY_GRAPH);
        if (db.prepare('SELECT 1 FROM main.sqlite_schema WHERE type = ? AND name = ?')
          .get('table', OVERLAY_BASE_EDGE_ORDER)) tables.push(OVERLAY_BASE_EDGE_ORDER);
      } else {
        for (const table of [...DEPENDENCY_OVERLAY_OUTCOMES, DEFERRED_PRODUCERS]) db.exec(`DROP TABLE main.${table}`);
      }
      dependencyCapture.seal(tables);
      console.log(`R9_PROBE_CAUSE ${JSON.stringify({ unsealed: unsealed ?? null, unordered, sealed: initialTables !== undefined, capture: captureInitialOrder, eligible: initialOrderEligible, file: process.env.CODEGRAPH_EDIT_SHAPE_TEST_FILE ?? null, test: process.env.CODEGRAPH_EDIT_SHAPE_TEST_NAME ?? null })}`);
      if (!initialTables && unordered) {
        db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)')
          .run(UNORDERED_PREDECESSOR_KEY, UNSUPPORTED_RUBY_REFERENCE_ORDER, Date.now());
      }
    }
    // The overlay has no keyed receipts: the next edit's predecessor proof names this cause.
    if (unsealed !== undefined && !initialTables && !unordered) {
      db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)')
        .run(UNORDERED_PREDECESSOR_KEY, unsealed, Date.now());
    }
    connection.endBulkNodeLoad();
    if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
      throw new Error('Could not seal replay database in rollback-journal mode');
    }
    phases?.finish();
    return { stageDbPath, changedPaths: [...changed].sort(), effectiveDifferences: changed.size + deleted.size,
      sourcePaths: scanned, witnesses, referenceReuse: referenceWitnesses.stats, referenceWrites: references.writes, replayWork: work };
  } catch (error) {
    connection.close();
    fs.rmSync(directory, { recursive: true, force: true });
    // Exact replay is the last route: an unreadable base refuses (D-a); any other error is a defect.
    throw refuseUnreadableBase(error, fallbacks.keyedExit);
  } finally {
    if (db.open) connection.close();
  }
}

/**
 * B1Lead decision D-a: the forced exact build is the rebuild from the base
 * (ruling 136 §5, "rebuild or rebase"). It reads no prior overlay and writes
 * its own stage, so the base is the one sealed database it reads. When it
 * cannot read the base, no route is left: an unreadable read refuses as every
 * RetryOrRefuse does, and a damaged or incompatible base needs a rebase, which
 * init.ts stores as the checkout's refusal (nothing is published). Each is a
 * census exit at this sink; the sync's first exit keeps its route. The
 * refusal the keyed route left on (`keyedExit`), raised again because the
 * rebuild reached the same check, is that one exit, so it writes no second
 * census line. Any other error, including an edit-shape refusal, propagates
 * unchanged (M5).
 */
function refuseUnreadableBase(error: unknown, keyedExit: unknown): unknown {
  const typed = asUnreadableInput(error);
  if (!(typed instanceof IncompatibleOrDamaged || typed instanceof RetryOrRefuse)) return error;
  if (!repeatsExit(typed, keyedExit)) leaveKeyedRoute(typed);
  if (typed instanceof RetryOrRefuse) return typed;
  const cause = typed.cause instanceof Error ? `: ${typed.cause.message}` : '';
  const refusal = new SharedIndexError('needs-rebase', `The base cannot be rebuilt from (${typed.reason})${cause}`);
  refusal.cause = typed;
  return refusal;
}
