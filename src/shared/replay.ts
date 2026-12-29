import * as fs from 'node:fs';
import * as path from 'node:path';
import CodeGraph from '../index';
import { DatabaseConnection } from '../db';
import { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { ExtractionOrchestrator } from '../extraction';
import { kernelRoutes } from '../extraction/kernel';
import { ReferenceResolver } from '../resolution';
import type { Language } from '../types';
import { attachImmutableBase, OVERLAY_BASE_EDGE_ORDER } from './attachment';
import { observeSharedPhases, startSharedPhase } from './phases';
import { createReplayWork, EXTRACTION_CONTEXT, type ReplayWork } from './replay-facts';
import { attachPriorOverlay, replayExtractionSelection } from './replay-extraction';
import { sealReplay, seedReplay, snapshotReplay } from './replay-sparse';
import { authorizedSourceScan, digestSnapshotFile, snapshotFileDigest, type InputFile } from './snapshot';
import { SharedIndexError } from './store';
import { ReplayInputChecks, type InputWitness } from './witnesses';
import { ReferenceWitnesses, type ReferenceReuseStats } from './reference-witnesses';
import { admitReplayReferenceGroup } from './replay-edges';
import { ReplayGroupAdmission } from './replay-reference-groups';
import { registerSourceReceiptCheck } from './reference-source-receipts';
import { ReplayReferences, type ReplayReferenceWrites } from './replay-references';
import { replayGoFuncFieldSynthesis } from './go-func-field-replay';
import { OverlayReferenceCapture } from './overlay-reference-dependencies';
import { planAffectedExecution, sealAffectedExecution, type AffectedExecution, type PriorInputDiscovery } from './replay-affected-references';
import { planTransitiveExecution, UnprovedPhaseReplay, type TransitiveReplayPlan } from './replay-transitive-references';
import { sealGoOverlayPatchProof, tryPatchOverlay, type PatchPublication } from './replay-patch';
import { dependencyReceipt, ResolutionDependencyCapture } from './resolution-dependencies';
import { matchingBaseReferencePopulation, seekChangedReferenceDependencies } from './replay-dependency-selection';
import { ReplayDependencyOutcomes } from './replay-dependency-outcomes';
import { DEPENDENCY_COVERAGE, planDependencyFeed, UnprovedDependencyFeed, type DependencyFeedPlan } from './replay-dependency-feed';
import { DEPENDENCY_OVERLAY_EXTRACTION, DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_OUTCOMES,
  sealInitialOverlayDependencySchedule } from './replay-dependency-schedule';
import { tryDependencyPatch, UnprovedDependencyPatch } from './replay-dependency-patch';

class UnprovedDependencyReplay extends Error {}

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
  measureReplayWork?: boolean;
}

export interface OverlayReplay {
  stageDbPath: string;
  changedPaths: string[];
  sourcePaths: readonly string[];
  witnesses: InputWitness[];
  referenceReuse: ReferenceReuseStats;
  referenceWrites: ReplayReferenceWrites;
  replayWork: ReplayWork;
  publication?: PatchPublication;
}

export function admitSourceReads(root: string, inputs: readonly InputFile[]) {
  return verifySourceReads(root, new Map(inputs));
}

function verifySourceReads(root: string, admitted: ReadonlyMap<string, string>) {
  return (file: string, bytes: Buffer | null, indexed?: boolean, expectedSize?: number): boolean => {
    const expected = admitted.get(file);
    if (expected === undefined && indexed === undefined) return false;
    const absolute = path.join(root, file);
    const stat = fs.lstatSync(absolute);
    const target = stat.isSymbolicLink() ? fs.readlinkSync(absolute, { encoding: 'buffer' }) : undefined;
    const flags = indexed === undefined ? [true, false] : [indexed];
    if (!flags.some((inScope) => expected === (bytes === null
      ? snapshotFileDigest(root, file, inScope, expectedSize)
      : digestSnapshotFile(bytes, inScope, target)))) {
      throw new Error(`Source input changed before parsing or resolution: ${file}`);
    }
    return true;
  };
}

export function verifyReplayWitnesses(
  checkoutRoot: string, db: SqliteDatabase, witnesses: readonly InputWitness[], queries = new QueryBuilder(db),
): void {
  const resolver = new ReferenceResolver(checkoutRoot, queries);
  resolver.initialize();
  for (const witness of witnesses) {
    if (resolver.replayInput(witness) !== witness.answer) {
      throw new Error(`Resolver input changed during replay: ${witness.input}`);
    }
  }
}

export async function replayOverlay(options: ReplayOverlayOptions): Promise<OverlayReplay> {
  const patch = await tryPatchOverlay(options);
  if (patch && 'replay' in patch) return patch.replay;
  const sparsePublicationFallback = patch?.fallback ?? options.sparsePublicationFallback;
  let verifiedExtractionPath: string | undefined;
  let verifiedPriorExtractionPath: string | undefined;
  let firstEditFallback: string | undefined;
  try {
    try {
      const dependencyPatch = await tryDependencyPatch(options);
      if (dependencyPatch) return dependencyPatch;
    } catch (error) {
      if (!(error instanceof UnprovedDependencyPatch)) throw error;
      verifiedExtractionPath = error.verifiedExtractionPath;
      verifiedPriorExtractionPath = error.verifiedPriorExtractionPath;
      if (!options.basePredecessor) throw error;
      // The old builder can still prove group and witness reuse. It will see
      // only the verified extraction, never the sparse candidate's outputs.
      firstEditFallback = error.message;
    }
    return await buildReplayOverlay(options, { sparsePublicationFallback, verifiedExtractionPath, firstEditFallback });
  } catch (error) {
    const dependencyFallback = error instanceof UnprovedDependencyReplay || error instanceof UnprovedDependencyFeed;
    if (!(dependencyFallback || error instanceof UnprovedPhaseReplay)) throw error;
    // Discard any staged writes before using the exact-capable driver.
    return buildReplayOverlay({ ...options, forceExactReplay: true }, {
      sparsePublicationFallback,
      verifiedExtractionPath,
      verifiedPriorExtractionPath,
      ...(dependencyFallback ? { dependencyFallback: error.message } : { transitiveFallback: error.message }),
    });
  }
}

async function buildReplayOverlay(options: ReplayOverlayOptions, fallbacks: {
  sparsePublicationFallback?: string;
  transitiveFallback?: string;
  dependencyFallback?: string;
  firstEditFallback?: string;
  verifiedExtractionPath?: string;
  verifiedPriorExtractionPath?: string;
}): Promise<OverlayReplay> {
  const { checkoutRoot, baseDbPath, workArea } = options;
  const directory = fs.mkdtempSync(path.join(workArea, '.replay-'));
  const stageDbPath = path.join(directory, 'stage.db');
  const extractedPath = path.join(directory, 'extracted.db');
  const connection = DatabaseConnection.initialize(stageDbPath, { pageSize: options.publicationPageSize });
  const db = connection.getDb();
  let verificationError: unknown;
  const snapshotsWritten: string[] = [];
  try {
    // Only a sealed base can be attached without opening its journal.
    attachImmutableBase(db, baseDbPath);
    const baseDependencyReceipt = dependencyReceipt(db, 'base');
    if (!options.forceExactReplay && baseDependencyReceipt === 'damaged') {
      throw new UnprovedDependencyReplay('damaged-dependency-receipt');
    }
    let postExtractReferencesStreamed = false;
    const phases = observeSharedPhases(db, [stageDbPath, extractedPath], (file, phase) => {
      snapshotReplay(db, file, phase === 'raw' ? 'raw' : phase === 'post-extract' && postExtractReferencesStreamed
        ? 'streamed' : 'stored');
      snapshotsWritten.push(file);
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
    const work = createReplayWork(!options.forceExactReplay, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    if (fallbacks.sparsePublicationFallback !== undefined) work.sparsePublicationFallback = fallbacks.sparsePublicationFallback;
    if (fallbacks.transitiveFallback !== undefined) work.transitiveExecution = { result: 'fallback', reason: fallbacks.transitiveFallback };
    const dependencyFallback = fallbacks.dependencyFallback ?? fallbacks.firstEditFallback;
    if (dependencyFallback !== undefined) {
      work.dependencyExecution = { route: 'fallback', reason: dependencyFallback,
        producerVisits: 0, postingReads: 0, exactAttempts: 0, donorBytes: 0 };
    }
    const groups = work.grouped ? new ReplayGroupAdmission(work) : undefined;
    if (groups) registerSourceReceiptCheck(db, digests);
    const orchestrator = new ExtractionOrchestrator(checkoutRoot, extractedQueries, checks);
    const discoveredPaths = new Set(options.discovery?.paths);
    let extractionChangedOutsideDiscovery = false;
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
      options.forceExactReplay ? fallbacks.verifiedPriorExtractionPath : options.previousOverlayPath, fallbacks.verifiedExtractionPath);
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
        onParse: (file) => {
          if (options.previousOverlayPath && !discoveredPaths.has(file)) extractionChangedOutsideDiscovery = true;
          options.onParse?.(file);
        },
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
      logicalDb = seedReplay(db, scanned, changed, deleted, work, groups);
      phases?.sample();
    } finally {
      db.exec('DETACH DATABASE extracted');
      fs.unlinkSync(extractedPath);
    }
    const references = new ReplayReferences(logicalDb, work, groups);
    const overlayCapture = options.forceExactReplay ? undefined
      : new OverlayReferenceCapture(logicalDb, ref => references.overlayInput(ref));
    const hasPrior = options.previousOverlayPath !== undefined;
    const batchSize = 5000;
    let affected: AffectedExecution | undefined;
    let transitive: TransitiveReplayPlan | undefined;
    let dependencyFeed: DependencyFeedPlan | undefined;
    const admit = (group: Parameters<typeof admitReplayReferenceGroup>[1]) => admitReplayReferenceGroup(logicalDb, group);
    if (work.grouped && (options.discovery || hasPrior)) {
      if (hasPrior) attachPriorOverlay(db, options.previousOverlayPath!);
      try {
        const discovery = options.discovery;
        const priorCovered = hasPrior && db.prepare('SELECT 1 FROM prior_overlay.sqlite_schema WHERE name = ?')
          .get(DEPENDENCY_COVERAGE) !== undefined;
        if (priorCovered && dependencyReceipt(db, 'prior_overlay') === 'damaged') {
          throw new UnprovedDependencyReplay('damaged-prior-dependency-receipt');
        }
        if ((priorCovered || work.measured) && discovery && !extractionChangedOutsideDiscovery) {
          const selection = seekChangedReferenceDependencies(logicalDb, discovery.paths, hasPrior);
          work.dependencySelection = selection;
          if (priorCovered && selection && groups) {
            dependencyFeed = planDependencyFeed(logicalDb, selection, work, groups, references.writes, admit, {
              hasPrior, batchSize, sourcePaths: scanned, changedPaths: discovery.paths,
              complete: selection.existingFiles && deleted.size === 0 && changed.size === differing.size,
            });
          }
        }
        if (!dependencyFeed) {
          try {
            affected = planAffectedExecution(logicalDb, work, discovery, hasPrior,
              options.onlyAddedInputs === true && !extractionChangedOutsideDiscovery && options.changed.length === 0 &&
              options.deleted.length === 0 && changed.size === options.added.length, batchSize, scanned);
          } catch {
            work.affectedExecution = { result: 'fallback', reason: 'unreadable-execution-proof' };
          }
          try {
            if (!affected && groups) {
              transitive = planTransitiveExecution(logicalDb, work, groups, references.writes, admit, {
                discovery, hasPrior, modified: options.changed, added: options.added, sourcePaths: scanned,
                complete: !extractionChangedOutsideDiscovery && deleted.size === 0 && changed.size === differing.size,
              });
            }
          } catch (error) {
            work.transitiveExecution = { result: 'fallback',
              reason: error instanceof UnprovedPhaseReplay ? error.message : 'unreadable-phase-proof' };
          }
        }
      } finally {
        if (hasPrior && !dependencyFeed) db.exec('DETACH DATABASE prior_overlay');
      }
    }
    const queries = new QueryBuilder(logicalDb, false, true);
    phases?.checkpoint('raw');
    const resolver = new ReferenceResolver(checkoutRoot, queries, checks);
    const referenceWitnesses = new ReferenceWitnesses(logicalDb, 'reuse', undefined, false, overlayCapture);
    let captureBaseSlots = false;
    const basePopulation = !hasPrior && work.grouped && options.onlyAddedInputs &&
      options.changed.length === 0 && options.deleted.length === 0 && !extractionChangedOutsideDiscovery &&
      changed.size === differing.size ? matchingBaseReferencePopulation(logicalDb, scanned) : undefined;
    const baseFrameworks = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get('resolver_frameworks_at_index')?.value;
    const referenceScopeHeld = () => !resolver.hasPostExtractFrameworkHooks() &&
      JSON.stringify(resolver.getDetectedFrameworks().sort()) === baseFrameworks;
    const dependencyCapture = work.grouped && baseDependencyReceipt === 'sealed'
      ? new ResolutionDependencyCapture(logicalDb, () => captureBaseSlots) : undefined;
    const mightProveOutcomes = basePopulation !== undefined || dependencyFeed !== undefined;
    if (dependencyCapture) {
      const exact = () => captureBaseSlots || dependencyFeed !== undefined;
      const producer = (ref: Parameters<ReplayReferences['overlayInput']>[0]) => {
        if (exact()) return ref.rowId;
        const input = references.overlayInput(ref);
        // Local occurrence IDs live in the overlay's raw extraction table.
        return input && (input.local ? -input.rawId : input.rawId);
      };
      resolver.referenceDependencies = {
        capture: dependencyCapture, producer, exact,
        outcomes: new ReplayDependencyOutcomes(logicalDb, producer, () => captureBaseSlots, mightProveOutcomes),
      };
    }
    if (!options.forceExactReplay) {
      resolver.referenceWitnesses = referenceWitnesses;
      resolver.goFuncFieldSynthesis = replayGoFuncFieldSynthesis(logicalDb, work.goFuncField);
    }
    const finishReferences = startSharedPhase('reference-replay');
    let referenceBatchPopulation: number | undefined;
    await resolver.resolveFullIndex(
      undefined,
      async (resolve, link, feed, pendingPopulation) => {
        referenceBatchPopulation = pendingPopulation;
        const result = await resolver.resolveAndPersistBatched(resolve, undefined, link, undefined, true, feed, references.writes);
        if (options.forceExactReplay) referenceWitnesses.stats.resolved = result.stats.total;
        if (work.dependencyExecution?.route === 'fallback') work.dependencyExecution.exactAttempts = referenceWitnesses.stats.resolved;
        return result;
      },
      undefined,
      phases,
      (canStream, appended) => {
        if (dependencyFeed) {
          if (!canStream || appended.length || !referenceScopeHeld()) throw new UnprovedDependencyFeed('changed-post-extract-scope');
          const feed = dependencyFeed.prepare();
          postExtractReferencesStreamed = true;
          return feed;
        }
        captureBaseSlots = basePopulation !== undefined && canStream && appended.length === 0 && referenceScopeHeld();
        if (!captureBaseSlots && transitive) {
          if (canStream && appended.length === 0 && resolver.canExecuteTransitiveReferences()) {
            const feed = transitive.prepare((probe, expected) => resolver.verifyReferenceGroupProbe(probe, expected));
            if (feed) {
              postExtractReferencesStreamed = true;
              return feed;
            }
          } else {
            work.transitiveExecution = { result: 'fallback', reason: 'post-extract-or-resolver-scope' };
          }
        }
        if (!captureBaseSlots && affected) {
          if (canStream && appended.length === 0 && resolver.canExecuteAffectedReferences()) {
            const feed = references.prepareAffected(affected, admit, (probe, expected) => resolver.verifyReferenceGroupProbe(probe, expected));
            if (feed) {
              postExtractReferencesStreamed = true;
              return feed;
            }
          } else {
            work.affectedExecution = { result: 'fallback', reason: 'post-extract-or-resolver-scope' };
          }
        }
        // Keep the exact control physical when a hook mutates the pending set.
        const stream = canStream && !(options.forceExactReplay && appended.length > 0);
        const feed = references.prepare(stream, stream && groups && resolver.canAdmitReferenceGroups() ? {
          batchSize,
          verify: (probe, expected) => resolver.verifyReferenceGroupProbe(probe, expected),
          admit,
          hasPriorOverlay: hasPrior,
        } : undefined, appended);
        postExtractReferencesStreamed = feed !== undefined;
        return feed;
      },
    );
    if (dependencyFeed) {
      dependencyFeed.seal();
      db.exec('DETACH DATABASE prior_overlay');
    }
    if (work.transitiveExecution?.result === 'used') transitive!.seal();
    if (work.affectedExecution?.result === 'used') {
      sealAffectedExecution(logicalDb, work.affectedExecution.producers, referenceWitnesses.stats.reused);
    }
    finishReferences(undefined, { ...referenceWitnesses.stats, ...references.writes,
      ...(referenceBatchPopulation === undefined ? {} : { referenceBatchPopulation }),
      rawReferencePopulation: work.rawReferencePopulation,
      groupReferencesAdmitted: work.groupReferencesAdmitted,
      groupRejectedNoProof: work.groupRejections.noProof,
      groupRejectedContactChanged: work.groupRejections.contactChanged,
      groupRejectedBatchChanged: work.groupRejections.batchChanged,
      groupRejectedProbeChanged: work.groupRejections.probeChanged,
      ...(work.affectedReferences ? {
        affectedReferencePostingsVisited: work.affectedReferences.postingsVisited,
        affectedReferenceProducers: work.affectedReferences.producers,
        affectedReferenceFallback: Number(work.affectedReferences.fallback !== null),
      } : {}),
      ...(work.overlayAffectedReferences ? {
        overlayReferencePostingsVisited: work.overlayAffectedReferences.postingsVisited,
        overlayReferenceProducers: work.overlayAffectedReferences.producers,
      } : {}),
      ...(work.affectedExecution ? {
        affectedExecution: Number(work.affectedExecution.result === 'used'),
        overlayReferencePathsCompared: work.overlayAffectedReferences?.pathsCompared ?? 0,
        overlayReferencePathsVisited: work.overlayAffectedReferences?.pathsVisited ?? 0,
      } : {}),
      ...(work.affectedExecution?.result === 'used' ? {
        retainedProducersCopied: work.affectedExecution.retainedProducersCopied,
        retainedPostingsCopied: work.affectedExecution.retainedPostingsCopied,
        retainedEdgePayloadsCopied: work.affectedExecution.retainedEdgePayloadsCopied,
      } : {}),
      ...(work.transitiveExecution ? { transitiveExecution: Number(work.transitiveExecution.result === 'used') } : {}),
      ...(work.transitiveExecution?.result === 'used' ? {
        transitiveDirectProducers: work.transitiveExecution.directProducers.length,
        transitiveEdgeProducers: work.transitiveExecution.edgeProducers.length,
        transitiveDirectPostingsVisited: work.transitiveExecution.directPostingsVisited,
        transitiveEdgePostingsVisited: work.transitiveExecution.edgePostingsVisited,
        transitiveProducerRowsVisited: work.transitiveExecution.producerRowsVisited,
        transitiveEdgeKeysVisited: work.transitiveExecution.edgeKeysVisited,
        transitiveEdgeQueries: work.transitiveExecution.edgeQueries,
        transitiveEdgeRowsVisited: work.transitiveExecution.edgeRowsVisited,
      } : {}),
      goFuncFieldReused: Number(work.goFuncField.result === 'reused'),
      goFuncFieldChecks: work.goFuncField.checks,
      goFuncFieldEdgeSeeks: work.goFuncField.edgeSeeks,
      goFuncFieldNodeSeeks: work.goFuncField.nodeSeeks,
      goFuncFieldProposals: work.goFuncField.proposals,
    });
    CodeGraph.stampReplayMetadata(connection, queries, checkoutRoot, orchestrator, resolver, scanned.length);
    phases?.enter('verify-replay-inputs');
    const witnesses = checks.observed();
    verifyReplayWitnesses(checkoutRoot, logicalDb, witnesses);
    phases?.enter('seal-replay');
    sealReplay(logicalDb, work, groups);
    if (dependencyCapture) {
      const covered = captureBaseSlots && referenceBatchPopulation === basePopulation &&
        resolver.referenceDependencies?.outcomes.coversDeferredPopulation();
      const tables: string[] = [...DEPENDENCY_OVERLAY_EXTRACTION];
      if (covered || dependencyFeed) {
        tables.push(...DEPENDENCY_OVERLAY_OUTCOMES);
      } else if (mightProveOutcomes) {
        for (const table of DEPENDENCY_OVERLAY_OUTCOMES) db.exec(`DROP TABLE main.${table}`);
      }
      if (covered) {
        sealInitialOverlayDependencySchedule(db, scanned);
        tables.push(...DEPENDENCY_OVERLAY_GRAPH);
        if (db.prepare('SELECT 1 FROM main.sqlite_schema WHERE type = ? AND name = ?')
          .get('table', OVERLAY_BASE_EDGE_ORDER)) tables.push(OVERLAY_BASE_EDGE_ORDER);
      }
      if (dependencyFeed) tables.push(DEPENDENCY_COVERAGE);
      dependencyCapture.seal(tables);
    }
    connection.endBulkNodeLoad();
    sealGoOverlayPatchProof(db, options, scanned, witnesses);
    if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
      throw new Error('Could not seal replay database in rollback-journal mode');
    }
    phases?.finish();
    return { stageDbPath, changedPaths: [...changed].sort(), sourcePaths: scanned, witnesses,
      referenceReuse: referenceWitnesses.stats, referenceWrites: references.writes, replayWork: work };
  } catch (error) {
    connection.close();
    fs.rmSync(directory, { recursive: true, force: true });
    if (error instanceof UnprovedPhaseReplay || error instanceof UnprovedDependencyFeed) {
      for (const file of snapshotsWritten) fs.unlinkSync(file);
    }
    throw error;
  } finally {
    if (db.open) connection.close();
  }
}
