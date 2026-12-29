import * as fs from 'node:fs';
import * as path from 'node:path';
import CodeGraph from '../index';
import { DatabaseConnection } from '../db';
import { QueryBuilder } from '../db/queries';
import { ExtractionOrchestrator } from '../extraction';
import { kernelRoutes } from '../extraction/kernel';
import { ReferenceResolver } from '../resolution';
import { attachImmutableBase } from './attachment';
import { observeSharedPhases, startSharedPhase } from './phases';
import { ReplayDependencyOutcomes } from './replay-dependency-outcomes';
import { DEPENDENCY_COVERAGE, planDependencyFeed, UnprovedDependencyFeed } from './replay-dependency-feed';
import { dependencyPublication } from './replay-dependency-publication';
import { seekChangedReferenceDependencies } from './replay-dependency-selection';
import { installDependencyStage, writeDependencySnapshot } from './replay-dependency-stage';
import { attachPriorOverlay, replayExtractionSelection } from './replay-extraction';
import { createReplayWork } from './replay-facts';
import { patchWork, requirePatch, UnprovedOverlayPatch } from './replay-patch-storage';
import { ReplayGroupAdmission } from './replay-reference-groups';
import type { ReplayReferenceWrites } from './replay-references';
import { admitSourceReads, type OverlayReplay, type ReplayOverlayOptions } from './replay';
import { dependencyReceipt, ResolutionDependencyCapture } from './resolution-dependencies';
import { authorizedSourceScan } from './snapshot';
import { ReplayInputChecks } from './witnesses';

const BATCH_SIZE = 5000;

/** Settle the affected occurrences against a private stage with no donor copy. */
export async function tryDependencyPatch(options: ReplayOverlayOptions): Promise<OverlayReplay | undefined> {
  const { checkoutRoot, baseDbPath, previousOverlayPath, discovery, verificationInputs } = options;
  if (options.forceExactReplay || !previousOverlayPath || !discovery?.paths.length || options.deleted.length) return undefined;
  const scan = options.reuseSourceScan && authorizedSourceScan(checkoutRoot, verificationInputs);
  if (!scan) return undefined;
  const files = discovery.paths;
  const offsets = new Map(scan.paths.map((file, order) => [file, order]));
  if (files.some(file => !offsets.has(file))) return undefined;
  const changed = [...files].sort((left, right) => offsets.get(left)! - offsets.get(right)!);
  const directory = fs.mkdtempSync(path.join(options.workArea, '.dependency-'));
  const stageDbPath = path.join(directory, 'stage.db');
  const extractedPath = path.join(directory, 'extracted.db');
  const connection = DatabaseConnection.initialize(stageDbPath);
  const db = connection.getDb();
  const snapshots: string[] = [];
  const discardSnapshots = () => { for (const filename of snapshots) fs.unlinkSync(filename); };
  try {
    attachImmutableBase(db, baseDbPath);
    attachPriorOverlay(db, previousOverlayPath);
    const coverage = db.prepare('SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = ? AND name = ?')
      .get('table', DEPENDENCY_COVERAGE);
    if (!coverage || db.prepare('PRAGMA prior_overlay.journal_mode').get().journal_mode !== 'wal') return undefined;
    requirePatch(dependencyReceipt(db, 'base') === 'sealed', 'damaged-dependency-receipt');
    requirePatch(dependencyReceipt(db, 'prior_overlay') === 'sealed', 'damaged-prior-dependency-receipt');
    const alreadyIndexed = db.prepare(`SELECT 1 FROM prior_overlay.files WHERE path = @path
      UNION ALL SELECT 1 FROM base.files WHERE path = @path
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
    if (changed.some(file => !alreadyIndexed.get({ path: file }))) return undefined;
    requirePatch(db.prepare(`PRAGMA prior_overlay.table_info(${DEPENDENCY_COVERAGE})`).all().some(row => row.name === 'edge_closure') &&
      db.prepare(`SELECT edge_closure FROM prior_overlay.${DEPENDENCY_COVERAGE} WHERE version = 1`).get()?.edge_closure === 1,
    'unproved-predecessor-derived-output');
    const work = createReplayWork(true, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    const publication = patchWork(0, 'in-place');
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
    } finally { extracted.close(); }
    phases?.enter('seed-replay');
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const stage = installDependencyStage(db, changed);
    db.exec('DETACH DATABASE extracted');
    const selection = seekChangedReferenceDependencies(db, changed, true, { alignTouchedSlots: true });
    requirePatch(selection, 'missing-touched-dependency-reads');
    requirePatch(selection.alignedSlots, 'changed-dependency-slot-shape');
    work.dependencySelection = selection;
    const writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const plan = planDependencyFeed(db, selection, work, new ReplayGroupAdmission(work), writes, () => {
      throw new UnprovedDependencyFeed('in-place-dependency-carry');
    }, { hasPrior: true, batchSize: BATCH_SIZE, complete: selection.existingFiles,
      sourcePaths: scan.paths, changedPaths: changed, retainedInPlace: stage });
    requirePatch(plan && plan.previous, work.dependencyExecution?.reason ?? 'missing-in-place-dependency-proof');
    stage.select(plan.previous, selection.alignedSlots);
    const queries = new QueryBuilder(db, false, true);
    const resolver = new ReferenceResolver(checkoutRoot, queries, checks);
    const capture = new ResolutionDependencyCapture(db);
    const producer = (ref: { rowId?: number }) => ref.rowId;
    resolver.referenceDependencies = { capture, producer, exact: () => true,
      outcomes: new ReplayDependencyOutcomes(db, producer, () => false),
      rejectDerivedReplay: (phase, cause) => {
        throw new UnprovedDependencyFeed(phase === 'parameter-flow'
          ? 'unsupported-derived-reference-mutation' : 'failed-derived-edge-synthesis', { cause });
      },
    };
    const frameworks = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get('resolver_frameworks_at_index')?.value;
    phases?.checkpoint('raw');
    const finish = startSharedPhase('reference-replay');
    await resolver.resolveFullIndex(undefined, (resolve, link, feed) =>
      resolver.resolveAndPersistBatched(resolve, BATCH_SIZE, link, undefined, true, feed, writes), undefined, phases,
    (canStream, appended) => {
      requirePatch(canStream && !appended.length && !resolver.hasPostExtractFrameworkHooks() &&
        JSON.stringify(resolver.getDetectedFrameworks().sort()) === frameworks, 'changed-post-extract-scope');
      return plan.prepare();
    });
    plan.seal();
    finish(undefined, { dependencyProducerVisits: plan.stats.producerVisits, dependencyPostingReads: plan.stats.postingReads,
      dependencyExactAttempts: plan.stats.exactAttempts, dependencyDonorBytes: plan.stats.donorBytes });
    CodeGraph.stampReplayMetadata(connection, queries, checkoutRoot, orchestrator, resolver, scan.paths.length);
    const apply = dependencyPublication(db, changed, plan.previous, publication);
    const witnesses = checks.observed();
    publication.source.witnesses = witnesses.length;
    publication.source.filePathVisits = scan.paths.length;
    phases?.finish();
    return { stageDbPath, changedPaths: changed, sourcePaths: scan.paths, witnesses,
      referenceReuse: { reused: 0, invalidated: 0, resolved: plan.stats.exactAttempts, lineInputsDigested: 0 },
      referenceWrites: writes, replayWork: work,
      publication: { kind: 'patched', apply, validate(candidate) {
        requirePatch(dependencyReceipt(candidate, 'main') === 'sealed', 'unsealed-patched-overlay');
      }, discardSnapshots, work: publication } };
  } catch (error) {
    discardSnapshots();
    if (error instanceof UnprovedOverlayPatch) throw new UnprovedDependencyFeed(error.message);
    throw error;
  } finally { connection.close(); }
}
