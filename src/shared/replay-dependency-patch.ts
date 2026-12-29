import * as fs from 'node:fs';
import * as path from 'node:path';
import CodeGraph from '../index';
import { DatabaseConnection } from '../db';
import { createDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { ExtractionOrchestrator } from '../extraction';
import { kernelRoutes } from '../extraction/kernel';
import { ReferenceResolver } from '../resolution';
import { replayInput } from '../resolution/input-reader';
import { attachImmutableBase, initializeMasks, OVERLAY_BASE_EDGE_ORDER, OVERLAY_SPACED_EDGE_ORDINAL } from './attachment';
import { observeSharedPhases, startSharedPhase } from './phases';
import { ReplayDependencyOutcomes } from './replay-dependency-outcomes';
import { DEPENDENCY_COVERAGE, planDependencyFeed, UnprovedDependencyFeed } from './replay-dependency-feed';
import { dependencyPublication } from './replay-dependency-publication';
import { stageGoReferenceReceipts } from './replay-dependency-go-receipts';
import { DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_INPUTS, DEPENDENCY_SCHEDULE,
  readBaseSynthesisEdgeSpan, sealInitialOverlayDependencySchedule } from './replay-dependency-schedule';
import { matchingBaseReferencePopulation, seekChangedReferenceDependencies } from './replay-dependency-selection';
import { installDependencyStage, writeDependencySnapshot } from './replay-dependency-stage';
import { attachPriorOverlay, replayExtractionSelection, seedReplayExtraction } from './replay-extraction';
import { createReplayWork } from './replay-facts';
import { PatchRows, patchWork, requirePatch, UnprovedOverlayPatch } from './replay-patch-storage';
import { ReplayGroupAdmission } from './replay-reference-groups';
import type { ReplayReferenceWrites } from './replay-references';
import { admitSourceReads, type OverlayReplay, type ReplayOverlayOptions } from './replay';
import { dependencyReceipt, hasDependencySealTriggers, ResolutionDependencyCapture } from './resolution-dependencies';
import { authorizedSourceScan } from './snapshot';
import { ReplayInputChecks, type InputWitness } from './witnesses';

const BATCH_SIZE = 5000;

export class UnprovedDependencyPatch extends UnprovedDependencyFeed {
  constructor(reason: string, readonly verifiedExtractionPath?: string, readonly verifiedPriorExtractionPath?: string) { super(reason); }
}

function baseInputsMatch(root: string, inputs: readonly InputWitness[]): boolean {
  return inputs.every(witness => replayInput(root, witness));
}

/** An empty checkout's predecessor contains only metadata and inherits all graph rows. */
function stageBasePredecessor(filename: string, base: string, paths: readonly string[], pageSize?: number): boolean {
  const connection = DatabaseConnection.initialize(filename, { pageSize });
  try {
    const db = connection.getDb();
    attachImmutableBase(db, base);
    initializeMasks(db);
    seedReplayExtraction(db, 'main');
    try {
      if (matchingBaseReferencePopulation(db, paths) === undefined) return false;
      const capture = new ResolutionDependencyCapture(db);
      new ReplayDependencyOutcomes(db, () => undefined, () => false);
      sealInitialOverlayDependencySchedule(db, paths);
      capture.seal([...DEPENDENCY_OVERLAY_INPUTS, ...DEPENDENCY_OVERLAY_GRAPH]);
      return db.prepare('PRAGMA main.journal_mode = DELETE').get().journal_mode === 'delete';
    } catch {
      // An unreadable optional schedule cannot establish a keyed predecessor.
      return false;
    }
  } finally { connection.close(); }
}

/** Settle the affected occurrences against a private stage with no donor copy. */
export async function tryDependencyPatch(options: ReplayOverlayOptions): Promise<OverlayReplay | undefined> {
  const { checkoutRoot, baseDbPath, previousOverlayPath, discovery, verificationInputs } = options;
  if (options.forceExactReplay || (!previousOverlayPath && !options.basePredecessor) ||
      !discovery?.paths.length || options.deleted.length) return undefined;
  if (!previousOverlayPath && options.added.length) return undefined;
  const scan = options.reuseSourceScan && authorizedSourceScan(checkoutRoot, verificationInputs);
  if (!scan) return undefined;
  const files = discovery.paths;
  const offsets = new Map(scan.paths.map((file, order) => [file, order]));
  if (files.some(file => !offsets.has(file))) return undefined;
  const changed = [...files].sort((left, right) => offsets.get(left)! - offsets.get(right)!);
  const directory = fs.mkdtempSync(path.join(options.workArea, '.dependency-'));
  const stageDbPath = path.join(directory, 'stage.db');
  const extractedPath = path.join(directory, 'extracted.db');
  const fromBase = previousOverlayPath === undefined;
  const predecessor = previousOverlayPath ?? path.join(directory, 'first-overlay.db');
  const connection = DatabaseConnection.initialize(stageDbPath);
  const db = connection.getDb();
  const snapshots: string[] = [];
  const discardSnapshots = () => { for (const filename of snapshots) fs.unlinkSync(filename); };
  let verifiedExtractionPath: string | undefined;
  let verifiedPriorExtractionPath: string | undefined;
  try {
    attachImmutableBase(db, baseDbPath);
    if (fromBase) {
      if (!db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = ?`).get(DEPENDENCY_SCHEDULE)) return;
      const finishOrder = startSharedPhase('predecessor-raw-edge-order');
      const rawOrder = db.prepare('SELECT last_raw_id FROM base.raw_edge_group_meta WHERE version = 1').get();
      let previousPosition = -1;
      let groups = 0;
      for (const row of db.prepare('SELECT file_path FROM base.raw_edge_groups ORDER BY first_id').iterate()) {
        const position = offsets.get(row.file_path);
        requirePatch(position !== undefined && position >= previousPosition, 'unproved-predecessor-raw-edge-order');
        previousPosition = position;
        groups++;
      }
      requirePatch(rawOrder && ((groups > 0) === (rawOrder.last_raw_id > 0)), 'unproved-predecessor-raw-edge-order');
      finishOrder(undefined, { rawOrderGroups: groups });
      if (!stageBasePredecessor(predecessor, baseDbPath, scan.paths, options.publicationPageSize)) return;
    }
    const inheritedInputs = fromBase ? options.basePredecessor ?? [] : [];
    if (inheritedInputs.length && !baseInputsMatch(checkoutRoot, inheritedInputs)) return undefined;
    attachPriorOverlay(db, predecessor);
    const coverage = db.prepare('SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = ? AND name = ?')
      .get('table', DEPENDENCY_COVERAGE);
    if (!coverage || (!fromBase && db.prepare('PRAGMA prior_overlay.journal_mode').get().journal_mode !== 'wal')) return undefined;
    requirePatch(dependencyReceipt(db, 'base') === 'sealed', 'damaged-dependency-receipt');
    requirePatch(dependencyReceipt(db, 'prior_overlay') === 'sealed', 'damaged-prior-dependency-receipt');
    verifiedPriorExtractionPath = previousOverlayPath;
    requirePatch(hasDependencySealTriggers(db, 'prior_overlay', 'object_members'), 'unproved-predecessor-object-members');
    const alreadyIndexed = db.prepare(`SELECT 1 FROM prior_overlay.files WHERE path = @path
      UNION ALL SELECT 1 FROM base.files WHERE path = @path
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
    if (changed.some(file => !alreadyIndexed.get({ path: file }))) return undefined;
    const columns = new Set(db.prepare(`PRAGMA prior_overlay.table_info(${DEPENDENCY_COVERAGE})`).all().map(row => row.name));
    requirePatch(columns.has('edge_closure'), 'unproved-predecessor-derived-output');
    requirePatch(columns.has('edge_order'), 'unproved-predecessor-edge-order');
    const graph = db.prepare(`SELECT * FROM prior_overlay.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
    const synthesis = readBaseSynthesisEdgeSpan(db);
    requirePatch(graph?.edge_closure === 1 &&
      (graph.synthesis_after ?? null) === (synthesis?.after ?? null) &&
      (graph.synthesis_through ?? null) === (synthesis?.through ?? null), 'unproved-predecessor-derived-output');
    const hasTable = db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`);
    const spacedOrder = hasTable.get(OVERLAY_SPACED_EDGE_ORDINAL);
    requirePatch(!spacedOrder || hasDependencySealTriggers(db, 'prior_overlay', OVERLAY_SPACED_EDGE_ORDINAL),
      'unproved-predecessor-spaced-edge-order');
    requirePatch(graph.edge_order === (spacedOrder ? 3 : hasTable.get(OVERLAY_BASE_EDGE_ORDER) ? 2 : 1),
      'unproved-predecessor-edge-order');
    const work = createReplayWork(true, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    const publication = patchWork(0, fromBase ? 'new' : 'in-place');
    const verify = admitSourceReads(checkoutRoot, verificationInputs);
    const checks = new ReplayInputChecks(checkoutRoot, verify);
    const phases = observeSharedPhases(db, [stageDbPath, extractedPath], (filename, phase) => {
      fs.closeSync(fs.openSync(filename, 'wx'));
      snapshots.push(filename);
      writeDependencySnapshot(db, filename, phase);
    });
    const extracted = DatabaseConnection.initialize(extractedPath);
    const orchestrator = new ExtractionOrchestrator(checkoutRoot, new QueryBuilder(extracted.getDb()), checks);
    let inputError: unknown;
    try {
      const extraction = replayExtractionSelection(extracted.getDb(), new Set(changed), new Map(verificationInputs), (file, language) =>
        JSON.stringify([language, orchestrator.extractionSignature(file, language), kernelRoutes(language),
          process.env.CODEGRAPH_KERNEL_PATH ?? null]));
      const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined, {
        ...extraction,
        sourceScan: scan,
        selectFiles: () => changed,
        onParse: options.onParse,
        verifyRead: (file, bytes, stats) => {
          try {
            verify(file, bytes, true, stats.size);
            publication.source.verifiedReads++;
            publication.source.verifiedBytes += bytes?.length ?? 0;
          } catch (error) { inputError ??= error; throw error; }
        },
      });
      if (inputError !== undefined) throw inputError;
      requirePatch(result.success && result.filesErrored === 0 && result.filesIndexed === changed.length, 'unproved-touched-extraction');
      requirePatch(extracted.getDb().prepare('PRAGMA main.journal_mode = DELETE').get().journal_mode === 'delete', 'unsealed-touched-extraction');
      verifiedExtractionPath = extractedPath;
    } finally { extracted.close(); }
    phases?.enter('seed-replay');
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const stage = installDependencyStage(db, changed, scan.paths);
    db.exec('DETACH DATABASE extracted');
    const finishSelection = startSharedPhase('dependency-contact-selection');
    const selection = seekChangedReferenceDependencies(db, changed, !fromBase, { alignTouchedSlots: true });
    requirePatch(selection, 'missing-touched-dependency-reads');
    requirePatch(selection.alignedSlots, 'changed-dependency-slot-shape');
    finishSelection(undefined, { dependencyContactKeys: selection.keys,
      dependencyPostingReads: selection.basePostings + selection.overlayPostings, selectedProducers: selection.producers.length });
    work.dependencySelection = selection;
    const writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const finishClosure = startSharedPhase('dependency-window-closure');
    const plan = planDependencyFeed(db, selection, work, new ReplayGroupAdmission(work), writes, () => {
      throw new UnprovedDependencyFeed('in-place-dependency-carry');
    }, { hasPrior: true, batchSize: BATCH_SIZE, complete: selection.existingFiles,
      sourcePaths: scan.paths, changedPaths: changed, retainedInPlace: stage });
    requirePatch(plan && plan.previous, work.dependencyExecution?.reason ?? 'missing-in-place-dependency-proof');
    finishClosure(undefined, { scheduledProducers: plan.stats.producerVisits, postingReads: plan.stats.postingReads,
      selectedRegular: plan.stats.producerVisits - plan.stats.selectedDeferred, selectedDeferred: plan.stats.selectedDeferred,
      touchedSlotSeeks: plan.stats.touchedSlotSeeks });
    stage.select(plan.previous, selection.alignedSlots);
    const goReceipts = stageGoReferenceReceipts(db, selection.producers, discovery, work, !fromBase);
    const queries = new QueryBuilder(db, false, true);
    const resolver = new ReferenceResolver(checkoutRoot, queries, checks);
    resolver.goFuncFieldSynthesis = { captureEdgeSpan: stage.captureSynthesis };
    const capture = new ResolutionDependencyCapture(db);
    const producer = (ref: { rowId?: number }) => ref.rowId;
    resolver.referenceDependencies = { capture, producer, exact: () => true,
      outcomes: new ReplayDependencyOutcomes(db, producer, () => false, true, plan.settleDeferred),
      rejectDerivedReplay: (phase, cause) => {
        if (cause instanceof UnprovedOverlayPatch) throw cause;
        throw new UnprovedDependencyFeed(phase === 'parameter-flow'
          ? 'unsupported-derived-reference-mutation' : 'failed-derived-edge-synthesis', { cause });
      },
    };
    const frameworks = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get('resolver_frameworks_at_index')?.value;
    phases?.checkpoint('raw');
    const finish = startSharedPhase('reference-replay');
    await resolver.resolveFullIndex(undefined, (resolve, link, feed) =>
      resolver.resolveAndPersistBatched(resolve, BATCH_SIZE, link, undefined, true, feed, writes), undefined, phases,
    (canStream, appended, postExtractUnchanged) => {
      if (resolver.hasPostExtractFrameworkHooks()) {
        requirePatch(graph.raw_node_closure === 1, 'unproved-predecessor-post-extract-graph');
      }
      requirePatch(canStream && !appended.length && postExtractUnchanged &&
        JSON.stringify(resolver.getDetectedFrameworks().sort()) === frameworks, 'changed-post-extract-scope');
      return plan.prepare();
    });
    capture.flush();
    plan.seal();
    finish(undefined, { dependencyProducerVisits: plan.stats.producerVisits, dependencyPostingReads: plan.stats.postingReads,
      dependencyExactAttempts: plan.stats.exactAttempts, dependencyDonorBytes: plan.stats.donorBytes,
      dependencyDeferredAttempts: plan.stats.deferredAttempts,
      ...(work.overlayAffectedReferences ? { overlayReferencePostingsVisited: work.overlayAffectedReferences.postingsVisited,
        overlayReferenceProducers: work.overlayAffectedReferences.producers } : {}) });
    CodeGraph.stampReplayMetadata(connection, queries, checkoutRoot, orchestrator, resolver, scan.paths.length);
    const applyGraph = dependencyPublication(db, changed, plan.previous, publication, stage);
    const applyGoReceipts = goReceipts?.seal();
    const apply: typeof applyGraph = candidate => {
      applyGraph(candidate);
      applyGoReceipts?.(new PatchRows(candidate, publication));
    };
    const witnesses = [...inheritedInputs, ...checks.observed()];
    publication.source.witnesses = witnesses.length;
    publication.source.filePathVisits = scan.paths.length;
    phases?.finish();
    if (fromBase) {
      db.exec('DETACH DATABASE prior_overlay');
      const { db: candidate } = createDatabase(predecessor);
      try {
        candidate.pragma('foreign_keys = OFF');
        attachImmutableBase(candidate, baseDbPath);
        candidate.transaction(() => apply(candidate))();
      } finally { candidate.close(); }
    }
    return { stageDbPath: fromBase ? predecessor : stageDbPath, changedPaths: changed, sourcePaths: scan.paths, witnesses,
      referenceReuse: { reused: 0, invalidated: 0, resolved: plan.stats.exactAttempts, lineInputsDigested: 0 },
      referenceWrites: writes, replayWork: work,
      publication: { kind: 'patched', ...(fromBase ? {} : { apply }), validate(candidate) {
        requirePatch(dependencyReceipt(candidate, 'main') === 'sealed', 'unsealed-patched-overlay');
      }, discardSnapshots, work: publication } };
  } catch (error) {
    discardSnapshots();
    if (error instanceof UnprovedOverlayPatch || error instanceof UnprovedDependencyFeed) {
      throw new UnprovedDependencyPatch(error.message, verifiedExtractionPath, verifiedPriorExtractionPath);
    }
    throw error;
  } finally { connection.close(); }
}
