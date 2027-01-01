import * as fs from 'node:fs';
import * as path from 'node:path';
import CodeGraph from '../index';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { detectLanguage } from '../extraction/grammars';
import { ExtractionOrchestrator } from '../extraction';
import { kernelRoutes } from '../extraction/kernel';
import { ReferenceResolver } from '../resolution';
import { getAllFrameworkResolvers } from '../resolution/frameworks';
import { createSynthesisInputEvaluator, MAX_CALLBACKS_PER_CHANNEL, reactJsxChildEdges } from '../resolution/callback-synthesizer';
import { createYielder } from '../resolution/cooperative-yield';
import { settleGoImplements } from '../resolution/go-implements-synthesis';
import { interfaceOverrideGate } from '../resolution/interface-override-synthesis';
import { REACT_ROUTER_LINK_PASS } from '../resolution/react-router-synthesizer';
import { replayInput } from '../resolution/input-reader';
import { pythonRootsDigest } from '../resolution/import-resolver';
import type { PythonRoots } from '../resolution/types';
import { attachImmutableBase, initializeMasks } from './attachment';
import { contentClassReader, stageReplayContentClasses } from './content-class-stage';
import { detectionKindsCondition, detectionStale, parseDetectionRecord, SHARED_FRAMEWORK_DETECTION_KEY,
  type DetectionChanges, type DetectionPart } from './framework-detection';
import { changesPythonRootInput, encodePythonRoots, PYTHON_ROOTS_ROW, stageReplayPythonRoots } from './python-roots-stage';
import { observeSharedPhases, startSharedPhase } from './phases';
import { BUNDLE_REFERENCE_ORDER_TABLES, bundleCoordinates, openBundleReferenceOrder } from './replay-bundle-coordinates';
import { settleReplayParameterFlow } from './replay-bundle-parameter-flow';
import { prepareBundleSettlement, type BundleSettlement } from './replay-bundle-settlement';
import { settleBundleSynthesis, type BundleSynthesisResult } from './replay-bundle-synthesis';
import { ReplayDependencyOutcomes } from './replay-dependency-outcomes';
import { planDependencyFeed, UnprovedDependencyFeed, type DependencyFeedPlan } from './replay-dependency-feed';
import { dependencyPublication } from './replay-dependency-publication';
import { stageGoReferenceReceipts, type StagedGoReferenceReceipts } from './replay-dependency-go-receipts';
import { DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_INPUTS,
  sealInitialOverlayDependencySchedule } from './replay-dependency-schedule';
import { matchingBaseReferencePopulation, movesPythonFolders, seekChangedReferenceDependencies } from './replay-dependency-selection';
import { DEPENDENCY_POST_EXTRACT_NODES, DEPENDENCY_STAGE_EDGES, installDependencyStage,
  writeDependencySnapshot } from './replay-dependency-stage';
import { priorDerivedReads, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import { attachPriorOverlay, replayExtractionSelection, seedReplayExtraction } from './replay-extraction';
import { openReplayFlowOutputOrder } from './replay-flow-output-order';
import { openReplayFlowWrites, type ReplayFlowWrites } from './replay-flow-writes';
import { planHierarchyVisibility, type HierarchyVisibilityPlan } from './replay-hierarchy-visibility';
import { initializeReplayDerivedReferenceOrder, installReplayLogicalOrder, openReplayDerivedReferenceOrder,
  openReplayEdgePositions, REPLAY_EDGE_ORDER_RECEIPT } from './replay-logical-order';
import { createReplayWork } from './replay-facts';
import { PatchRows, patchWork, requirePatch, UnprovedOverlayPatch } from './replay-patch-storage';
import { readProvenBaseSchedule, readProvenPriorCoverage, requireProvenPriorReceipts } from './replay-predecessor-proof';
import { IncompatibleOrDamaged } from './replay-refusals';
import { hasBaseReferenceBundleIndex } from './replay-reference-bundles';
import { ReplayGroupAdmission } from './replay-reference-groups';
import type { ReplayReferenceWrites } from './replay-references';
import { movedSourcePaths, readBaseSourcePaths } from './replay-source-order';
import { bundleSynthesisInputs } from './replay-synthesis-inputs';
import { admitSourceReads, type OverlayReplay, type ReplayOverlayOptions } from './replay';
import { dependencyReceipt, ResolutionDependencyCapture } from './resolution-dependencies';
import { readSharedFlowOutputOrders } from './scoped-parameter-flow';
import { planScopedCFnPtrSynthesis } from './scoped-c-fnptr-synthesis';
import { planScopedConstAliasSynthesis } from './scoped-const-alias-synthesis';
import { planScopedFieldChannelSynthesis } from './scoped-field-channel-synthesis';
import { planScopedGoFuncFieldSynthesis } from './scoped-go-func-field-synthesis';
import { planScopedInterfaceOverride } from './scoped-interface-override';
import { planScopedJsxSynthesis } from './scoped-jsx-synthesis';
import { planScopedReactRenderSynthesis } from './scoped-react-render-synthesis';
import { canRetainReactRouterSynthesis } from './scoped-react-router-synthesis';
import { planScopedObjectRegistrySynthesis } from './scoped-object-registry-synthesis';
import { planScopedSynthesisAdmission } from './scoped-synthesis-admission';
import { planScopedSynthesisMembership } from './scoped-synthesis-membership';
import { planScopedTierSynthesis } from './scoped-tier-synthesis';
import { planScopedVuexDispatchSynthesis } from './scoped-vuex-dispatch-synthesis';
import { runScopedPostExtract, type ScopedPostExtractResult } from './scoped-post-extract';
import { authorizedSourceScan } from './snapshot';
import { ReplayInputChecks, type InputWitness } from './witnesses';

const BATCH_SIZE = 5000;

export class UnprovedDependencyPatch extends UnprovedDependencyFeed {
  constructor(reason: string, readonly verifiedExtractionPath?: string, readonly verifiedPriorExtractionPath?: string) { super(reason); }
}

function baseInputsMatch(root: string, inputs: readonly InputWitness[]): boolean {
  return inputs.every(witness => replayInput(root, witness));
}

interface ReusableDetection { extraction: DetectionPart | null; resolver: DetectionPart | null }

/**
 * The predecessor's framework detection, each part null when this sync changed
 * something it read (src/shared/framework-detection.ts) and it must detect
 * again. The resolver part's kinds trigger waits for the touched extraction.
 */
function reusableDetection(db: SqliteDatabase, fromBase: boolean, changes: DetectionChanges): ReusableDetection {
  const record = parseDetectionRecord(db.prepare(`SELECT value FROM ${fromBase ? 'base' : 'prior_overlay'}.project_metadata
    WHERE key = ?`).get(SHARED_FRAMEWORK_DETECTION_KEY)?.value);
  const registered = new Set(getAllFrameworkResolvers().map(framework => framework.name));
  const reuse = (part: DetectionPart | null) => detectionStale(part, changes, registered) === undefined ? part : null;
  return { extraction: reuse(record?.extraction ?? null), resolver: reuse(record?.resolver ?? null) };
}

/** Whether a changed or removed file held a node of one of the `kinds` entries in the predecessor graph. */
function predecessorHasKinds(db: SqliteDatabase, files: readonly string[], kinds: readonly string[]): boolean {
  const { sql, args } = detectionKindsCondition(kinds);
  const read = db.prepare(`SELECT 1 FROM base.nodes WHERE file_path = ? AND ${sql}
    UNION ALL SELECT 1 FROM prior_overlay.nodes WHERE file_path = ? AND ${sql} LIMIT 1`);
  return files.some(file => read.get(file, ...args, file, ...args) !== undefined);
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
  if (options.forceExactReplay || (!previousOverlayPath && !options.basePredecessor) || !discovery) return undefined;
  const scan = options.reuseSourceScan && authorizedSourceScan(checkoutRoot, verificationInputs);
  if (!scan) return undefined;
  const inputPaths = discovery.paths;
  const offsets = new Map(scan.paths.map((file, order) => [file, order]));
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
    const schedule = readProvenBaseSchedule(db);
    if (fromBase && (!schedule || !stageBasePredecessor(predecessor, baseDbPath,
        readBaseSourcePaths(db) ?? scan.paths, options.publicationPageSize))) return undefined;
    const inheritedInputs = fromBase ? options.basePredecessor ?? [] : [];
    if (inheritedInputs.length && !baseInputsMatch(checkoutRoot, inheritedInputs)) return undefined;
    attachPriorOverlay(db, predecessor);
    const previousPaths = requireProvenPriorReceipts(db, 'prior_overlay', { inPlace: !fromBase, sourcePaths: scan.paths });
    if (!previousPaths) return undefined;
    verifiedPriorExtractionPath = previousOverlayPath;
    const graph = readProvenPriorCoverage(db, 'prior_overlay');
    const alreadyIndexed = db.prepare(`SELECT 1 FROM prior_overlay.files WHERE path = @path
      UNION ALL SELECT 1 FROM base.files WHERE path = @path
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
    requirePatch(offsets.size === scan.paths.length, 'duplicate-source-scan-path');
    const previousSources = new Set(previousPaths);
    const candidates = new Set(inputPaths);
    // Sources that entered or left the indexed list: by an edit or by an ignore rule. A codegraph.json
    // change never reaches this patch: the base read the file as a resolver input, so its changed
    // witness forces the exact replay (init.ts 'changed-inherited-resolver-input'). A keyed route for
    // it must first add these lookups (shared-keyed-deleted-sources.test.ts pins the fallback).
    // Git's index keeps a tracked source deleted from the working tree, so the scan (and the list the
    // predecessor published) can name a path that is not indexed: a changed path is in the list when
    // it is a file now, and was in it when the predecessor indexed it (ruling 206 item 3).
    const listedNow = (file: string) => offsets.has(file) && (!candidates.has(file) ||
      fs.statSync(path.join(checkoutRoot, file), { throwIfNoEntry: false })?.isFile() === true);
    const listedBefore = (file: string) => candidates.has(file) ? !!alreadyIndexed.get({ path: file }) : previousSources.has(file);
    const enteredOrLeft = [...new Set([...scan.paths, ...previousPaths, ...candidates])]
      .filter(file => listedNow(file) !== listedBefore(file));
    for (const file of enteredOrLeft) candidates.add(file);
    const extractedFiles = scan.paths.filter(file => candidates.has(file) &&
      fs.statSync(path.join(checkoutRoot, file), { throwIfNoEntry: false })?.isFile());
    const indexedReplacements = new Set(extractedFiles);
    const changed = [...extractedFiles, ...[...candidates].filter(file =>
      !indexedReplacements.has(file) && alreadyIndexed.get({ path: file }))];
    const moved = movedSourcePaths(previousPaths, offsets, new Set(changed));
    const verify = admitSourceReads(checkoutRoot, verificationInputs);
    const touchedClasses = contentClassReader(checkoutRoot, verify);
    const detection = reusableDetection(db, fromBase, {
      touched: [...candidates],
      listed: [...enteredOrLeft, ...inputPaths.filter(file => !offsets.has(file) && !previousSources.has(file))],
      fileList: enteredOrLeft.length > 0 || moved.size > 0,
      // Only a source indexed now is a member; one that left was a source detection read, or unused.
      classesOf: file => offsets.has(file) ? touchedClasses(file) : [],
    });
    const hasBundleOrder = db.prepare("SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?")
      .get(BUNDLE_REFERENCE_ORDER_TABLES[3]);
    // An older aligned overlay must first acquire an order receipt.
    const useBundles = !!hasBundleOrder || (fromBase && !!schedule);
    if (useBundles) requirePatch(hasBaseReferenceBundleIndex(db), 'missing-base-reference-bundle-index');
    if (!useBundles && (moved.size || changed.length !== inputPaths.length ||
        changed.some(file => !indexedReplacements.has(file) || !alreadyIndexed.get({ path: file })))) return undefined;
    if (!inputPaths.length && !changed.length && !moved.size) return undefined;
    const work = createReplayWork(true, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    const publication = patchWork(0, fromBase ? 'new' : 'in-place');
    const checks = new ReplayInputChecks(checkoutRoot, verify);
    const phases = observeSharedPhases(db, [stageDbPath, extractedPath], (filename, phase) => {
      fs.closeSync(fs.openSync(filename, 'wx'));
      snapshots.push(filename);
      writeDependencySnapshot(db, filename, phase);
    });
    const extracted = DatabaseConnection.initialize(extractedPath);
    const orchestrator = new ExtractionOrchestrator(checkoutRoot, new QueryBuilder(extracted.getDb()), checks);
    if (detection.extraction) orchestrator.useDetection(detection.extraction);
    let inputError: unknown;
    try {
      const extraction = replayExtractionSelection(extracted.getDb(), indexedReplacements, new Map(verificationInputs), (file, language) =>
        JSON.stringify([language, orchestrator.extractionSignature(file, language), kernelRoutes(language),
          process.env.CODEGRAPH_KERNEL_PATH ?? null]));
      if (extractedFiles.length) {
        const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined, {
          ...extraction,
          sourceScan: scan,
          selectFiles: () => extractedFiles,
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
        requirePatch(result.success && result.filesErrored === 0 && result.filesIndexed === extractedFiles.length, 'unproved-touched-extraction');
      }
      // The kinds trigger: a row of a kind the resolver's detection read (of one language, for a
      // `<language>:<kind>` entry), written by this sync's extraction or held by a changed or
      // removed file in the predecessor graph.
      const kinds = detection.resolver?.kinds ?? [];
      const kindRows = detectionKindsCondition(kinds);
      if (kinds.length && (extracted.getDb().prepare(`SELECT 1 FROM nodes WHERE ${kindRows.sql} LIMIT 1`).get(...kindRows.args) ||
        predecessorHasKinds(db, changed, kinds))) detection.resolver = null;
      requirePatch(extracted.getDb().prepare('PRAGMA main.journal_mode = DELETE').get().journal_mode === 'delete', 'unsealed-touched-extraction');
      verifiedExtractionPath = extractedPath;
    } finally { extracted.close(); }
    phases?.enter('seed-replay');
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const stage = installDependencyStage(db, changed, useBundles ? indexedReplacements : undefined);
    db.exec('DETACH DATABASE extracted');
    const contentClassesOf = contentClassReader(checkoutRoot, verify);
    const writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    let plan: DependencyFeedPlan | undefined;
    let goReceipts: StagedGoReferenceReceipts | undefined;
    if (!stage.bundles) {
      const selection = seekChangedReferenceDependencies(db, changed, !fromBase, { alignTouchedSlots: true, contentClassesOf });
      requirePatch(selection, 'missing-touched-dependency-reads');
      requirePatch(selection.alignedSlots, 'changed-dependency-slot-shape');
      work.dependencySelection = selection;
      plan = planDependencyFeed(db, selection, work, new ReplayGroupAdmission(work), writes, () => {
        throw new UnprovedDependencyFeed('in-place-dependency-carry');
      }, { hasPrior: true, batchSize: BATCH_SIZE, complete: selection.existingFiles,
        sourcePaths: scan.paths, changedPaths: changed, retainedInPlace: stage });
      requirePatch(plan && plan.previous, work.dependencyExecution?.reason ?? 'missing-in-place-dependency-proof');
      stage.select(plan.previous, selection.alignedSlots);
      goReceipts = stageGoReferenceReceipts(db, selection.producers, discovery, work, !fromBase);
    }
    const queries = new QueryBuilder(db, false, true);
    const resolver = new ReferenceResolver(checkoutRoot, queries, checks);
    if (detection.resolver) resolver.useDetection(detection.resolver);
    // Content-class members from the base's row and the files changed since it, not a scan (ruling 199).
    const contentClasses = stageReplayContentClasses(db, contentClassesOf);
    if (contentClasses) resolver.setReplayContentClasses(contentClasses);
    // The Python root set (ruling 202), staged when this change cannot move a
    // root, before any reference is resolved: no root input changed (a config
    // by its text, an `__init__.py` or `setup.py` by entering or leaving the
    // list), no folder gained its first Python source or lost its last (the
    // selection's own probe, movesPythonFolders), and the selection left
    // ('python-root-set','') untouched. The bundle path's selection comes
    // after scoped post-extract has run (resolveScopedExtraction), so there
    // the set is staged up front on the first two tests, and the selection
    // must then leave it untouched (C2Review3 finding 1).
    let pythonRoots: PythonRoots | undefined;
    const rootInputChanged = changesPythonRootInput([...changed, ...inputPaths], enteredOrLeft);
    const rootsMayMove = rootInputChanged || movesPythonFolders(db, enteredOrLeft, !fromBase);
    const touchesRoots = (selection: NonNullable<typeof work.dependencySelection>) =>
      selection.changedLookups.some(([kind]) => kind === 'python-root-set');
    const stagePythonRoots = () => {
      pythonRoots = stageReplayPythonRoots(db, fromBase ? 'base' : 'prior_overlay');
      if (pythonRoots) resolver.setReplayPythonRoots(pythonRoots);
    };
    const rootsStagedFirst = !rootsMayMove && (!!stage.bundles ||
      (!!work.dependencySelection && !touchesRoots(work.dependencySelection)));
    if (rootsStagedFirst) stagePythonRoots();
    if (!stage.bundles) resolver.goFuncFieldSynthesis = { captureEdgeSpan: stage.captureSynthesis };
    const capture = new ResolutionDependencyCapture(db);
    const producer = (ref: { rowId?: number }) => ref.rowId;
    resolver.referenceDependencies = { capture, producer, exact: () => true,
      captureDeferred: !!stage.bundles,
      outcomes: new ReplayDependencyOutcomes(db, producer, () => false),
      rejectDerivedReplay: (phase, cause) => {
        if (cause instanceof UnprovedOverlayPatch) throw cause;
        throw new UnprovedDependencyFeed(phase === 'parameter-flow'
          ? 'unsupported-derived-reference-mutation' : 'failed-derived-edge-synthesis', { cause });
      },
    };
    const frameworks = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get('resolver_frameworks_at_index')?.value;
    const bundleRun: { settlement?: BundleSettlement; visibility?: HierarchyVisibilityPlan } = {};
    const derivedPartitions: DerivedPartitionUpdate[] = [];
    let synthesisSettlement: BundleSynthesisResult | undefined;
    let synthesisInputUpdates: ReadonlyMap<string, boolean> | undefined;
    let flowWrites: ReplayFlowWrites | undefined;
    let flowOrder: ReturnType<typeof openReplayFlowOutputOrder> | undefined;
    let postExtract: ScopedPostExtractResult | undefined;
    const ranks = stage.bundles && bundleCoordinates(db, stage.bundles, offsets, BATCH_SIZE, moved);
    if (ranks) {
      initializeReplayDerivedReferenceOrder(db);
      installReplayLogicalOrder(db, {
        referenceOrdinal: id => ranks.coordinate(Math.abs(id)).coordinate.rawOrdinal,
        derivedReferences: {
          position: openReplayDerivedReferenceOrder(db, ranks.orderPatch.after.baseRaw, ['main', 'prior_overlay'],
            id => flowOrder?.reference(id)),
          rawTotal: ranks.totals.raw,
        },
        edgePosition: openReplayEdgePositions(db, ranks, {
          schemas: ['prior_overlay'], sourcePositions: offsets,
          owner: id => {
            const flowOwner = flowWrites?.insertedEdges.get(id);
            if (flowOwner) return flowOwner === 'parameter-flow' ? undefined : flowOwner;
            return bundleRun.settlement?.edgeOwners.get(id) ?? stage.rawEdgeOwner(id);
          },
          flow: id => flowOrder?.edge(id),
        }),
      });
    }
    phases?.checkpoint('raw');
    const finish = startSharedPhase('reference-replay');
    await resolver.resolveFullIndex(undefined, (resolve, link, feed) =>
      resolver.resolveAndPersistBatched(resolve, BATCH_SIZE, link, undefined, true, feed, writes), undefined, phases,
    (canStream, appended, postExtractUnchanged) => {
      if (!ranks && resolver.hasPostExtractFrameworkHooks()) {
        requirePatch(graph.raw_node_closure === 1, 'unproved-predecessor-post-extract-graph');
      }
      requirePatch(canStream && !appended.length && postExtractUnchanged &&
        JSON.stringify(resolver.getDetectedFrameworks().sort()) === frameworks, 'changed-post-extract-scope');
      if (!stage.bundles || !ranks) return plan?.prepare();
      const selection = seekChangedReferenceDependencies(db, changed, !fromBase,
        { bundles: stage.bundles, inputPaths, sourceOrderChanged: moved.size > 0, contentClassesOf,
          postExtractIds: db.prepare(`SELECT id FROM temp.${DEPENDENCY_POST_EXTRACT_NODES}`).all().map(row => row.id) });
      requirePatch(selection, 'missing-touched-dependency-reads');
      work.dependencySelection = selection;
      if (rootsStagedFirst) requirePatch(!touchesRoots(selection), 'python-roots-staged-before-a-root-move');
      else if (!rootInputChanged && !touchesRoots(selection)) stagePythonRoots();
      const visibility = planHierarchyVisibility(db, {
        ranks, predecessor: openBundleReferenceOrder(db, BATCH_SIZE, 'prior_overlay'),
        withdrawn: stage.bundles.withdrawn,
        prerequisiteCutRanges: ranks.prerequisiteCutRanges(),
      });
      const bundle = prepareBundleSettlement(db, stage, selection, offsets, BATCH_SIZE, writes, {
        order: ranks, initialVisibilityReaders: visibility.select(), afterBatch: visibility.afterBatch,
        async settleSynthesis(context) {
          const inputs = bundleSynthesisInputs(db, bundle, selection, new Set([...changed, ...moved]), inputPaths);
          const result = await settleBundleSynthesis(db, queries, context, {
            ...inputs,
            onYield: createYielder(),
            apply(phase, pairs) {
              const settled = bundle.applySynthesis(phase, pairs);
              if (phase === 'goImplements' && (inputs.previousLanguages.has('go') || inputs.nextLanguages.has('go'))) {
                resolver.advanceSupertypeGeneration();
              }
              return settled;
            },
            settleGoImplements,
            async settleRegistry(provider) {
              const hasJsFamily = (languages: ReadonlySet<string>) =>
                ['typescript', 'javascript', 'tsx', 'jsx'].some(language => languages.has(language));
              const jsxActive = hasJsFamily(inputs.nextLanguages);
              const tier = await planScopedTierSynthesis({
                ...provider,
                tierActive: jsxActive,
              });
              const admission = await planScopedSynthesisAdmission({
                ...provider,
                changedFiles: new Set([
                  ...provider.changedFiles, ...provider.changedNodes.map(node => node.filePath),
                  ...provider.changedLookups.filter(({ kind }) => kind === 'graph-file' || kind === 'source').map(({ key }) => key),
                ]),
                isIndexedFile: file => queries.getFileByPath(file) !== null,
              });
              const registry = await planScopedObjectRegistrySynthesis(provider);
              const overrides = await planScopedInterfaceOverride({
                ...provider,
                ifaceActive: interfaceOverrideGate((...languages) => languages.some(language => inputs.nextLanguages.has(language))),
              });
              const goFuncField = await planScopedGoFuncFieldSynthesis({ ...provider, maxPerChannel: MAX_CALLBACKS_PER_CHANNEL });
              const jsx = await planScopedJsxSynthesis({
                ...provider, previousJsxActive: hasJsFamily(inputs.previousLanguages), jsxActive,
              }, reactJsxChildEdges);
              const constAlias = await planScopedConstAliasSynthesis(provider);
              const fieldChannel = await planScopedFieldChannelSynthesis(provider);
              const vuex = await planScopedVuexDispatchSynthesis({
                ...provider,
                previousVuexActive: inputs.previousLanguages.has('vue') || hasJsFamily(inputs.previousLanguages),
                vuexActive: inputs.nextLanguages.has('vue') || jsxActive,
              });
              const render = await planScopedReactRenderSynthesis({ ...provider, maxPerChannel: MAX_CALLBACKS_PER_CHANNEL });
              const cFnPtr = await planScopedCFnPtrSynthesis({
                ...provider, cFnPtrActive: inputs.nextLanguages.has('c') || inputs.nextLanguages.has('cpp'),
                changedFilesFromBase: [...options.added, ...options.changed, ...options.deleted],
                changedSourcePaths: changed,
              });
              work.cFnPtr = cFnPtr.work;
              const writers = [tier, registry, overrides, goFuncField, jsx, constAlias, fieldChannel, vuex, render, cFnPtr];
              const settledPasses = new Set([...writers.flatMap(writer => writer.settledPasses), ...admission.settledPasses]);
              if (jsxActive && hasJsFamily(inputs.previousLanguages) && provider.activePasses.has(REACT_ROUTER_LINK_PASS) &&
                  await canRetainReactRouterSynthesis(provider)) {
                settledPasses.add(REACT_ROUTER_LINK_PASS);
              }
              return {
                settledPasses: [...settledPasses],
                derivedPartitions: [...writers.flatMap(writer => writer.derivedPartitions), ...admission.derivedPartitions],
                proposalReplacements: writers.flatMap(writer => writer.proposalReplacements),
                registryUpdates: writers.flatMap(writer => [...writer.registryUpdates]),
                globalPasses: [...tier.globalPasses, ...goFuncField.globalPasses, ...jsx.globalPasses,
                  ...constAlias.globalPasses, ...vuex.globalPasses],
                constAliasWork: constAlias.work,
              };
            },
          });
          requirePatch(!result.unscopedPasses.length, `unproved-synthesis-passes: ${result.unscopedPasses.join(', ')}`);
          requirePatch(!result.globalPasses.length, `global-synthesis-reads: ${result.globalPasses.join(', ')}`);
          const membership = await planScopedSynthesisMembership({
            ...inputs, queries, context, priorReads: priorDerivedReads(db), onYield: createYielder(),
          }, createSynthesisInputEvaluator(context, true));
          derivedPartitions.push(...result.derivedPartitions, ...membership.partitions);
          synthesisSettlement = result;
          synthesisInputUpdates = membership.updates;
          return result.writes;
        },
        async settleParameterFlow(context) {
          stage.showParameterFlowOutputs();
          if (!queries.hasFilesOfLanguage('ruby') && !changed.some(file => detectLanguage(file) === 'ruby')) return;
          const output = openReplayFlowWrites(db, stage);
          await settleReplayParameterFlow(db, queries, context, {
            selectedIds: bundle.selected, retiredIds: bundle.bundles.withdrawn, replacedFiles: changed,
            rawOrdinal: id => ranks.coordinate(id).coordinate.rawOrdinal,
            stagedOrdinaryEdgeOwner: id => bundle.edgeOwners.get(id),
            withdrawPredecessor: output.withdrawPredecessor,
            apply: plan => output.apply(plan, resolver.createEdges(plan.retarget)),
            collect: updates => { for (const update of updates) derivedPartitions.push(update); },
          });
          const current = new Map(derivedPartitions.map(update =>
            [JSON.stringify([update.boundary, update.pass, update.partition]), update.reads]));
          const prior = priorDerivedReads(db);
          flowOrder = openReplayFlowOutputOrder(db, DEPENDENCY_STAGE_EDGES, caller => readSharedFlowOutputOrders({
            byPartition(boundary, pass, partition) {
              return current.get(JSON.stringify([boundary, pass, partition])) ?? prior.byPartition(boundary, pass, partition);
            },
          }, caller));
          for (const [id, owner] of output.insertedEdges) {
            if (owner === 'parameter-flow') requirePatch(flowOrder.edge(id), 'missing-staged-flow-edge-order');
          }
          for (const id of output.insertedFailureIds) requirePatch(flowOrder.reference(id), 'missing-staged-flow-failure-order');
          flowWrites = output;
        },
      });
      bundleRun.visibility = visibility;
      bundleRun.settlement = bundle;
      work.rawReferencePopulation = bundle.population;
      work.rawReferencesVisited = bundle.exactProducers;
      work.dependencyExecution = {
        route: 'keyed', producerVisits: bundle.exactProducers, postingReads: selection.basePostings + selection.overlayPostings,
        exactAttempts: bundle.exactProducers, donorBytes: 0,
      };
      return bundle.feed;
    }, ranks ? (active, context, invalidate) => {
      if (!active.some(framework => framework.postExtract || framework.crossFileNodes)) return;
      requirePatch(typeof frameworks === 'string', 'unproved-predecessor-frameworks');
      postExtract = runScopedPostExtract(active, context, {
        previous: priorDerivedReads(db),
        changedPaths: [...new Set([...changed, ...moved])],
        changedInputPaths: inputPaths,
        changedNodePaths: new Set(changed),
        changedNodeIds: new Set(db.prepare(`SELECT id FROM temp.dependency_touched_node UNION SELECT id FROM main.nodes`)
          .all().map(row => row.id)),
        orderedPaths: scan.paths,
        previousFrameworks: JSON.parse(frameworks),
        sourceOrderChanged: moved.size > 0 || enteredOrLeft.length > 0,
        enteredOrLeftPaths: enteredOrLeft,
        pythonRootsMayMove: rootsMayMove,
        // The classes each changed source indexed now is in (ruling 199), read as the selection reads them.
        changedContentClasses: [...new Set(changed.filter(file => offsets.has(file)).flatMap(file => contentClassesOf(file)))],
        readRawNodes: stage.readRawNodes,
      }, {
        applyNodes(nodes) {
          for (const node of nodes) {
            resolver.noteCrossFileKind(node.kind);
            stage.renamePostExtractNode(node);
          }
          if (nodes.length) invalidate();
        },
        reconcile(result, _paths, changes) {
          resolver.noteCrossFileKind(result.kind);
          requirePatch(changes && !changes.appended.length && !changes.removed.length && !changes.removedNodeIds.length,
            'unproved-post-extract-reference-delta');
        },
      });
      derivedPartitions.push(...postExtract.updates);
    } : undefined);
    plan?.seal();
    const bundle = bundleRun.settlement;
    requirePatch(!ranks || bundle, 'missing-bundle-settlement');
    const stats = work.dependencyExecution;
    requirePatch(stats, 'missing-dependency-execution');
    if (bundle) {
      capture.flush();
      work.sealEdgesVisited = bundle.arbitration.candidateRows;
      stats.producerVisits = stats.exactAttempts = bundle.exactProducers;
      work.rawReferencesVisited = bundle.exactProducers;
    }
    finish(undefined, { dependencyProducerVisits: stats.producerVisits, dependencyPostingReads: stats.postingReads,
      dependencyExactAttempts: stats.exactAttempts, dependencyDonorBytes: stats.donorBytes,
      ...(bundle ? { referenceOrderRowsRead: bundle.orderWork.indexRowsRead, referenceOrderRowsWritten: bundle.orderWork.indexRowsWritten,
        referenceOrderBaseFileSeeks: bundle.orderWork.baseFileSeeks, referenceCutAllocationSeeks: bundle.orderWork.cutAllocationSeeks,
        referenceCutOffsetProbes: bundle.orderWork.cutOffsetProbes,
        edgeCandidateRows: bundle.arbitration.candidateRows, previousAttemptsRead: bundle.oldAttemptsRead } : {}),
      ...(postExtract ? { postExtractVisits: postExtract.visits, postExtractPostingRows: postExtract.postingReads,
        postExtractDetectorVisits: postExtract.detectorVisits } : {}),
      ...(bundleRun.visibility ? {
        hierarchyCutPostingRows: bundleRun.visibility.work.cutPostingRows,
        hierarchyCutAttemptRows: bundleRun.visibility.work.cutAttemptRows,
        hierarchyCutRanges: bundleRun.visibility.work.cutRanges,
        hierarchyCutLookupSeeks: bundleRun.visibility.work.cutLookupSeeks,
        hierarchyDirectPostingRows: bundleRun.visibility.work.directPostingRows,
        hierarchyDirectLookupSeeks: bundleRun.visibility.work.directLookupSeeks,
        hierarchyPredecessorAttemptsRead: bundleRun.visibility.work.predecessorAttemptsRead,
        hierarchyContributionSeeks: bundleRun.visibility.work.contributionSeeks,
        hierarchyProducerSeeks: bundleRun.visibility.work.producerSeeks,
        hierarchyMaskSeeks: bundleRun.visibility.work.maskSeeks,
        hierarchyNodeSeeks: bundleRun.visibility.work.nodeSeeks,
        hierarchyReaderChecks: bundleRun.visibility.work.readerChecks,
        hierarchyVisibilityChecks: bundleRun.visibility.work.visibilityChecks,
        hierarchyContributionPostsWritten: bundleRun.visibility.work.contributionPostsWritten,
      } : {}),
      ...(work.overlayAffectedReferences ? { overlayReferencePostingsVisited: work.overlayAffectedReferences.postingsVisited,
        overlayReferenceProducers: work.overlayAffectedReferences.producers } : {}) });
    // M2: the root digest is a digest of the root set (pythonRootFingerprint),
    // and computing it reads every Python file. With the set staged from a
    // row that digests to the predecessor's stamp, the digest is that stamp,
    // or '' when no Python file is left. Otherwise it is computed once, as a
    // fresh index does. The overlay keeps the set for the next sync. The scan
    // keeps a tracked source deleted from the working tree but not staged, so
    // a candidate counts only when the index holds it, as getPythonRootFingerprint
    // filters its candidates: the first one held ends the search.
    const pythonFiles = scan.paths.filter(file => file.endsWith('.py'));
    let publishedRoots = pythonRoots;
    const pythonFingerprint = publishedRoots
      ? (pythonFiles.some(file => queries.getFileByPath(file) !== null) ? pythonRootsDigest(publishedRoots) : '')
      : resolver.getPythonRootFingerprint(pythonFiles, roots => { publishedRoots = roots; });
    CodeGraph.stampReplayMetadata(connection, queries, checkoutRoot, orchestrator, resolver, scan.paths.length,
      pythonFiles, scan.paths, pythonFingerprint);
    if (publishedRoots) queries.setMetadata(PYTHON_ROOTS_ROW, encodePythonRoots(publishedRoots));
    const owners = new Map(bundle?.edgeOwners);
    const settledEdges = new Set(bundle?.settledEdges);
    const derivedFlowEdges = flowWrites && new Set<number>();
    for (const id of flowWrites?.removedEdgeIds ?? []) {
      owners.delete(id);
      settledEdges.delete(id);
    }
    for (const [id, owner] of flowWrites?.insertedEdges ?? []) {
      settledEdges.add(id);
      if (owner === 'parameter-flow') derivedFlowEdges?.add(id);
      else owners.set(id, owner);
    }
    const applyGraph = dependencyPublication(db, changed, plan?.previous ?? new Map(), publication, bundle && {
      bundles: bundle.bundles, orderPatch: bundle.orderPatch, settledEdges, derivedPartitions,
      synthesisProposals: synthesisSettlement?.proposalReplacements,
      synthesisInputUpdates,
      referenceHighWaterMark: flowWrites?.highWaterMark,
      derivedFlowEdges,
      retiredContributionKeys: bundleRun.visibility?.retiredContributionKeys,
      sourcePaths: scan.paths,
      logicalEdges: { owners, complete: (!queries.hasFilesOfLanguage('ruby') || !!flowOrder) &&
        (fromBase || !!db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`)
          .get(REPLAY_EDGE_ORDER_RECEIPT)) },
    });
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
      referenceReuse: { reused: 0, invalidated: 0, resolved: stats.exactAttempts, lineInputsDigested: 0 },
      referenceWrites: writes, replayWork: work,
      publication: { kind: 'patched', ...(fromBase ? {} : { apply }), validate(candidate) {
        requirePatch(dependencyReceipt(candidate, 'main') === 'sealed', 'unsealed-patched-overlay');
        if (bundle) requirePatch(openBundleReferenceOrder(candidate, BATCH_SIZE, 'main'), 'unsealed-published-bundle-order');
      }, discardSnapshots, work: publication } };
  } catch (error) {
    discardSnapshots();
    if (error instanceof UnprovedOverlayPatch || error instanceof UnprovedDependencyFeed ||
        error instanceof IncompatibleOrDamaged) {
      throw new UnprovedDependencyPatch(error.message, verifiedExtractionPath, verifiedPriorExtractionPath);
    }
    throw error;
  } finally { connection.close(); }
}
