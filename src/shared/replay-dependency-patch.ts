import * as fs from 'node:fs';
import * as path from 'node:path';
import CodeGraph from '../index';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { ExtractionOrchestrator } from '../extraction';
import { kernelRoutes } from '../extraction/kernel';
import { isStoredOverSourceLimit, MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { ReferenceResolver } from '../resolution';
import { getAllFrameworkResolvers, getApplicableFrameworks } from '../resolution/frameworks';
import { createSynthesisInputEvaluator, MAX_CALLBACKS_PER_CHANNEL, reactJsxChildEdges } from '../resolution/callback-synthesizer';
import { createYielder } from '../resolution/cooperative-yield';
import { goHeaderKeyOfBytes } from '../resolution/go-file-header';
import { settleGoImplements } from '../resolution/go-implements-synthesis';
import { readCheckoutInput } from '../resolution/manifest-scope';
import { createInputReader, readResolverSource } from '../resolution/input-reader';
import { REACT_ROUTER_LINK_PASS } from '../resolution/react-router-synthesizer';
import { REACT_TABLE_PASS } from '../resolution/frameworks/react-table-order';
import { stockParameterFlowRecords } from '../resolution/parameter-flow';
import { FLOW_MARK, FLOW_MARK_KEY } from '../db/parameter-flow-queries';
import type { Language } from '../types';
import { pythonRootsDigest } from '../resolution/import-resolver';
import type { PythonRoots } from '../resolution/types';
import { attachImmutableBase, initializeMasks } from './attachment';
import { contentClassReader, stageReplayContentClasses } from './content-class-stage';
import { detectionStale, parseDetectionRecord, SHARED_FRAMEWORK_DETECTION_KEY, type DetectionChanges,
  type DetectionPart } from './framework-detection';
import { encodePythonRoots, isPythonRootInput, PYTHON_ROOTS_ROW, stageReplayPythonRoots } from './python-roots-stage';
import { observeSharedPhases, startSharedPhase } from './phases';
import { BUNDLE_REFERENCE_ORDER_TABLES, bundleCoordinates, openBundleReferenceOrder,
  type BundleReferenceOrderPlan } from './replay-bundle-coordinates';
import { rubyFlowFiles, settleReplayParameterFlow } from './replay-bundle-parameter-flow';
import { prepareBundleSettlement, type BundleSettlement } from './replay-bundle-settlement';
import { settleBundleSynthesis, type BundleSynthesisResult } from './replay-bundle-synthesis';
import { ReplayDependencyOutcomes } from './replay-dependency-outcomes';
import { UnprovedDependencyFeed } from './replay-dependency-feed';
import { dependencyPublication } from './replay-dependency-publication';
import { DEPENDENCY_COVERAGE, DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_INPUTS,
  sealInitialOverlayDependencySchedule } from './replay-dependency-schedule';
import { matchingBaseReferencePopulation, seekChangedReferenceDependencies, type UnprovedInputOperation } from './replay-dependency-selection';
import { DEPENDENCY_POST_EXTRACT_NODES, DEPENDENCY_STAGE_EDGES, installDependencyStage,
  writeDependencySnapshot } from './replay-dependency-stage';
import { priorDerivedReads, type DerivedPartitionUpdate } from './replay-derived-dependencies';
import type { ReplayEdgeOwner } from './replay-edge-arbitration';
import { attachPriorOverlay, EXTRACTION_RECEIPT, replayExtractionSelection, seedReplayExtraction } from './replay-extraction';
import { openReplayFlowOutputOrder } from './replay-flow-output-order';
import { openReplayFlowWrites, type ReplayFlowWrites } from './replay-flow-writes';
import { planHierarchyVisibility, type HierarchyVisibilityPlan } from './replay-hierarchy-visibility';
import { initializeReplayDerivedReferenceOrder, installReplayLogicalOrder, openReplayDerivedReferenceOrder,
  openReplayEdgePositions, REPLAY_EDGE_ORDER_RECEIPT } from './replay-logical-order';
import { createReplayWork, EXTRACTION_CONTEXT } from './replay-facts';
import { patchWork, requirePatch } from './replay-patch-storage';
import { readProvenBaseSchedule, readProvenPriorCoverage, requireProvenPriorReceipts } from './replay-predecessor-proof';
import { requireIntact } from './replay-refusals';
import { frameworkReferenceClosure, hasBaseReferenceBundleIndex } from './replay-reference-bundles';
import type { ReplayReferenceWrites } from './replay-references';
import { movedSourcePaths, readBaseSourcePaths } from './replay-source-order';
import { bundleSynthesisInputs } from './replay-synthesis-inputs';
import { admitSourceReads, type OverlayReplay, type ReplayOverlayOptions } from './replay';
import { dependencyReceipt, INPUT_OPERATION_OWNERSHIP_KEY, ResolutionDependencyCapture } from './resolution-dependencies';
import { projectOrdinaryRubyFlowCheckpoint, readSharedFlowOutputOrders } from './scoped-parameter-flow';
import { planScopedCFnPtrSynthesis } from './scoped-c-fnptr-synthesis';
import { planScopedConstAliasSynthesis } from './scoped-const-alias-synthesis';
import { planScopedGoFuncFieldSynthesis } from './scoped-go-func-field-synthesis';
import { planScopedJsxSynthesis } from './scoped-jsx-synthesis';
import { canRetainReactRouterSynthesis } from './scoped-react-router-synthesis';
import { planScopedObjectRegistrySynthesis } from './scoped-object-registry-synthesis';
import { planScopedSynthesisAdmission } from './scoped-synthesis-admission';
import { planScopedSynthesisMembership } from './scoped-synthesis-membership';
import { planScopedVuexDispatchSynthesis } from './scoped-vuex-dispatch-synthesis';
import { runScopedPostExtract, type ScopedPostExtractResult } from './scoped-post-extract';
import { authorizedSourceScan } from './snapshot';
import { asUnreadableInput, EditShapeRefusal } from './edit-shape-exit';
import { ReplayInputChecks } from './witnesses';

const BATCH_SIZE = 5000;
const MODULE_CONFIG_KEY = 'module_config_snapshot';

export class UnprovedDependencyPatch extends UnprovedDependencyFeed {
  constructor(reason: string, readonly verifiedExtractionPath?: string, cause?: unknown) {
    super(reason, { cause });
  }
}

// Errors the predecessor proof raised. Such a refusal is the predecessor's, whatever the edit:
// the prior overlay is damaged, older or recorded as unsealed (repair plan D2).
const predecessorRefusals = new WeakSet<Error>();

/** Run one check of the predecessor proof, marking what it raises as the predecessor's refusal. */
function provePredecessor<T>(check: () => T): T {
  try { return check(); } catch (error) {
    if (error instanceof Error) predecessorRefusals.add(error);
    throw error;
  }
}

/**
 * True when the predecessor proof raised `error` or the refusal it wraps (tryDependencyPatch wraps
 * an edit-shape refusal in UnprovedDependencyPatch): replayOverlay then drops the prior overlay
 * and rebuilds from the base on the keyed route instead of taking exact replay.
 */
export function isPredecessorRefusal(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth++) {
    if (predecessorRefusals.has(current)) return true;
  }
  return false;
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

/** Whether a changed or removed file held a node of one of `kinds` in the predecessor graph. */
function predecessorHasKinds(db: SqliteDatabase, files: readonly string[], kinds: readonly string[]): boolean {
  const marks = kinds.map(() => '?').join(', ');
  const read = db.prepare(`SELECT 1 FROM base.nodes WHERE file_path = ? AND kind IN (${marks})
    UNION ALL SELECT 1 FROM prior_overlay.nodes WHERE file_path = ? AND kind IN (${marks}) LIMIT 1`);
  return files.some(file => read.get(file, ...kinds, file, ...kinds) !== undefined);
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
      // The base's raw reference files disagree with its own source order. A base with no
      // references proves its empty population there (repair plan 2.5 row 1).
      requireIntact(matchingBaseReferencePopulation(db, paths) !== undefined, 'damaged-base-reference-population');
      const capture = new ResolutionDependencyCapture(db);
      new ReplayDependencyOutcomes(db, () => undefined, () => false);
      sealInitialOverlayDependencySchedule(db, paths);
      capture.seal([...DEPENDENCY_OVERLAY_INPUTS, ...DEPENDENCY_OVERLAY_GRAPH]);
      // A private database in this sync's own directory: a journal that does not settle is a defect.
      if (db.prepare('PRAGMA main.journal_mode = DELETE').get().journal_mode !== 'delete') {
        throw new Error('Could not seal the first keyed predecessor in rollback-journal mode');
      }
      return true;
    } catch (error) {
      // An unreadable schedule refuses the sync; a refusal or a defect propagates (M5).
      throw asUnreadableInput(error);
    }
  } finally { connection.close(); }
}

/** Parse a sorted JSON name list from project metadata; undefined when absent or not a list of names. */
function nameList(value: unknown): string[] | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(name => typeof name === 'string') ? parsed : undefined;
  } catch { return undefined; }
}

/**
 * The unchanged files whose extraction a framework-set change alters: each file the predecessor
 * stored in a language that an added or removed framework's `extract` applies to. The predecessor
 * records the frameworks every file was extracted with (`frameworks_at_index`) and any change a sync
 * recorded since (`frameworks_since_index`); each framework named there counts as changed too.
 */
function frameworkChangeFiles(db: SqliteDatabase, detected: readonly string[], paths: readonly string[],
  candidates: ReadonlySet<string>): string[] {
  const metadata = db.prepare(`SELECT value FROM prior_overlay.project_metadata WHERE key = @key
    UNION ALL SELECT value FROM base.project_metadata WHERE key = @key LIMIT 1`);
  const atIndex = nameList(metadata.get({ key: 'frameworks_at_index' })?.value);
  // Every publication stamps the frameworks its extraction ran with (CodeGraph.stampIndexedFrameworks),
  // so a predecessor without them has an older format or is damaged.
  requireIntact(atIndex, 'missing-predecessor-extraction-frameworks');
  const changedNames = new Set([...atIndex.filter(name => !detected.includes(name)),
    ...detected.filter(name => !atIndex.includes(name))]);
  const since = metadata.get({ key: 'frameworks_since_index' })?.value;
  if (typeof since === 'string' && since) {
    let recorded: { added?: unknown; removed?: unknown } | undefined;
    try { recorded = JSON.parse(since); } catch { recorded = undefined; }
    requireIntact(recorded, 'damaged-predecessor-extraction-frameworks');
    for (const list of [recorded.added, recorded.removed]) {
      for (const name of Array.isArray(list) ? list : []) if (typeof name === 'string') changedNames.add(name);
    }
  }
  const extractors = getAllFrameworkResolvers().filter(framework => framework.extract && changedNames.has(framework.name));
  if (!extractors.length) return [];
  const language = db.prepare(`SELECT language FROM prior_overlay.files WHERE path = @path
    UNION ALL SELECT language FROM base.files WHERE path = @path
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
  return paths.filter(file => {
    if (candidates.has(file)) return false;
    const stored = language.get({ path: file })?.language;
    return typeof stored === 'string' && getApplicableFrameworks(extractors, stored as Language).length > 0;
  });
}

/** The directory whose files a `package.json` decides app gating for ('' for the root), or undefined for any other path. */
function manifestDirectory(file: string): string | undefined {
  if (path.isAbsolute(file) || file === '..' || file.startsWith('../')) return undefined;
  if (file === 'package.json') return '';
  return file.endsWith('/package.json') ? file.slice(0, -'/package.json'.length) : undefined;
}

/**
 * The unchanged files whose extraction a manifest edit changes with no framework entering or leaving
 * the set (ExtractionOrchestrator.frameworksForFile): a framework with `appDependencies` runs its
 * `extract` only in files whose nearest manifest naming a gated framework declares it. Two causes:
 * - an edited or probed `<dir>/package.json` (a changed input path or detection input) can change
 *   the answer for the files under `<dir>`;
 * - a framework entering or leaving the gate (the predecessor records `app_gated_frameworks_at_index`)
 *   changes it for the files of its languages anywhere.
 * Each such file is re-extracted only when its extraction signature differs from the predecessor's
 * (a prior overlay's receipt, else the base's extraction context); one with no stored signature is.
 */
function appGatingChangeFiles(db: SqliteDatabase, orchestrator: ExtractionOrchestrator, detected: readonly string[],
  manifestInputs: readonly string[], paths: readonly string[], candidates: ReadonlySet<string>): string[] {
  const metadata = db.prepare(`SELECT value FROM prior_overlay.project_metadata WHERE key = @key
    UNION ALL SELECT value FROM base.project_metadata WHERE key = @key LIMIT 1`);
  const recorded = nameList(metadata.get({ key: 'app_gated_frameworks_at_index' })?.value);
  const atIndex = nameList(metadata.get({ key: 'frameworks_at_index' })?.value) ?? [];
  const gatedExtractors = getAllFrameworkResolvers().filter(framework => framework.extract && framework.appDependencies &&
    (detected.includes(framework.name) || atIndex.includes(framework.name)));
  if (!gatedExtractors.length) return [];
  // Every publication stamps the gate with the frameworks (CodeGraph.stampFullExtraction).
  requireIntact(recorded, 'missing-predecessor-extraction-frameworks');
  const current = orchestrator.getAppGatedFrameworkNames() ?? [];
  const flipped = gatedExtractors.filter(framework => recorded.includes(framework.name) !== current.includes(framework.name));
  const directories = [...new Set(manifestInputs.flatMap(file => {
    const directory = manifestDirectory(file);
    return directory === undefined ? [] : [directory];
  }))];
  if (!flipped.length && !directories.length) return [];
  const language = db.prepare(`SELECT language FROM prior_overlay.files WHERE path = @path
    UNION ALL SELECT language FROM base.files WHERE path = @path
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
  const hasTable = (schema: string, table: string) =>
    db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(table) !== undefined;
  const priorSignature = hasTable('prior_overlay', EXTRACTION_RECEIPT)
    ? db.prepare(`SELECT signature FROM prior_overlay.${EXTRACTION_RECEIPT} WHERE path = ?`) : undefined;
  const baseSignature = hasTable('base', EXTRACTION_CONTEXT) ? db.prepare(`SELECT signature FROM base.${EXTRACTION_CONTEXT}
    WHERE path = @path AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path)`) : undefined;
  const stored = (file: string): string | undefined => {
    const receipt = priorSignature?.get(file)?.signature;
    if (typeof receipt === 'string') {
      // A receipt holds [language, signature, kernel routes, kernel path] (replayExtractionSelection).
      try {
        const parsed: unknown = JSON.parse(receipt);
        return Array.isArray(parsed) && typeof parsed[1] === 'string' ? parsed[1] : undefined;
      } catch { return undefined; }
    }
    const context = baseSignature?.get({ path: file })?.signature;
    return typeof context === 'string' ? context : undefined;
  };
  return paths.filter(file => {
    if (candidates.has(file)) return false;
    const fileLanguage = language.get({ path: file })?.language;
    if (typeof fileLanguage !== 'string') return false;
    const reached = directories.some(directory => directory === '' || file.startsWith(`${directory}/`)) ||
      getApplicableFrameworks(flipped, fileLanguage as Language).length > 0;
    return reached && stored(file) !== orchestrator.extractionSignature(file, fileLanguage as Language);
  });
}

/** Settle the affected occurrences against a private stage with no donor copy. */

export async function tryDependencyPatch(options: ReplayOverlayOptions): Promise<OverlayReplay | undefined> {
  const { checkoutRoot, baseDbPath, previousOverlayPath, discovery, verificationInputs } = options;
  // A sync always supplies discovery and the source scan (init.ts); a caller
  // without them does not ask for keyed replay. A sync whose discovery could
  // not be read was refused or rebuilt where the read failed.
  if (options.forceExactReplay || !discovery || !options.reuseSourceScan) return undefined;
  // A sync always names its predecessor (publishOverlay passes the base when no overlay
  // exists), so only a missing base is left here.
  requireIntact(previousOverlayPath || options.basePredecessor, 'missing-predecessor');
  const scan = authorizedSourceScan(checkoutRoot, verificationInputs);
  if (!scan) throw new Error('Keyed replay has no source scan authorized for its verification inputs');
  const inputPaths = discovery.paths;
  // Changed inherited resolver inputs (D5): each operation's `input-operation` key
  // selects its readers, and its path reaches the derived passes as a changed input.
  const changedInputOperations = options.inheritedInputChanges?.changedOperations ?? [];
  const inheritedInputPaths = options.inheritedInputChanges?.currentOperations.flatMap(({ op }) =>
    path.isAbsolute(op.path) ? [] : [op.path]) ?? [];
  const derivedInputPaths = [...new Set([...inputPaths, ...inheritedInputPaths])];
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
  try {
    attachImmutableBase(db, baseDbPath);
    const schedule = readProvenBaseSchedule(db);
    if (fromBase) {
      // The base build seals both receipts; a base without them has an older format.
      requireIntact(schedule, 'missing-base-dependency-schedule');
      const baseSourcePaths = readBaseSourcePaths(db);
      requireIntact(baseSourcePaths, 'missing-base-source-paths');
      if (!stageBasePredecessor(predecessor, baseDbPath, baseSourcePaths, options.publicationPageSize)) return undefined;
    }
    // A base build records that its unowned input operations are posted with producer 0;
    // an older base cannot prove which readers own a changed resolver input.
    if (changedInputOperations.length) {
      requireIntact(db.prepare('SELECT 1 FROM base.project_metadata WHERE key = ? AND value = ?')
        .get(INPUT_OPERATION_OWNERSHIP_KEY, '1'), 'missing-base-input-operation-ownership');
    }
    attachPriorOverlay(db, predecessor);
    // Every publication route seals these receipts, so a predecessor without them is damaged or older.
    const previousPaths = provePredecessor(() =>
      requireProvenPriorReceipts(db, 'prior_overlay', { inPlace: !fromBase, sourcePaths: scan.paths }));
    provePredecessor(() => readProvenPriorCoverage(db, 'prior_overlay'));
    const alreadyIndexed = db.prepare(`SELECT 1 FROM prior_overlay.files WHERE path = @path
      UNION ALL SELECT 1 FROM base.files WHERE path = @path
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
    const indexedSize = db.prepare(`SELECT size FROM prior_overlay.files WHERE path = @path
      UNION ALL SELECT size FROM base.files WHERE path = @path
        AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path WHERE path = @path) LIMIT 1`);
    requirePatch(offsets.size === scan.paths.length, 'duplicate-source-scan-path');
    const previousSources = new Set(previousPaths);
    const candidates = new Set(inputPaths);
    // Sources that entered or left the indexed list: by an edit, or by an ignore rule or config change.
    // Git's index keeps a tracked source deleted from the working tree, so the scan (and the list the
    // predecessor published) can name a path that is not indexed: a changed path is in the list when
    // it is a file now, and was in it when the predecessor indexed it (ruling 206 item 3).
    const listedNow = (file: string) => offsets.has(file) && (!candidates.has(file) ||
      fs.statSync(path.join(checkoutRoot, file), { throwIfNoEntry: false })?.isFile() === true);
    const listedBefore = (file: string) => candidates.has(file) ? !!alreadyIndexed.get({ path: file }) : previousSources.has(file);
    const enteredOrLeft = [...new Set([...scan.paths, ...previousPaths, ...candidates])]
      .filter(file => listedNow(file) !== listedBefore(file));
    for (const file of enteredOrLeft) candidates.add(file);
    const selectChanged = () => {
      const extractedFiles = scan.paths.filter(file => candidates.has(file) &&
        fs.statSync(path.join(checkoutRoot, file), { throwIfNoEntry: false })?.isFile());
      const indexedReplacements = new Set(extractedFiles);
      const changed = [...extractedFiles, ...[...candidates].filter(file =>
        !indexedReplacements.has(file) && alreadyIndexed.get({ path: file }))];
      return { extractedFiles, indexedReplacements, changed, moved: movedSourcePaths(previousPaths, offsets, new Set(changed)) };
    };
    let { extractedFiles, indexedReplacements, changed, moved } = selectChanged();
    // Bundle replacement is the only edit route (ruling 136 item 1, S-e). A prior overlay
    // without the bundle reference order, or a base without the raw reference bundle index,
    // has an older receipt format. A staged first predecessor uses the base's order.
    requireIntact(fromBase || db.prepare("SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?")
      .get(BUNDLE_REFERENCE_ORDER_TABLES[3]), 'missing-predecessor-bundle-order');
    requireIntact(hasBaseReferenceBundleIndex(db), 'missing-base-reference-bundle-index');
    const work = createReplayWork(true, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    const publication = patchWork(0, fromBase ? 'new' : 'in-place');
    // A changed detection input needs the framework detection below, even with no resolver input changed.
    if (!inputPaths.length && !changed.length && !moved.size && !changedInputOperations.length &&
        !options.inheritedInputChanges?.changedDetectionOperations.length) {
      // The unchanged route: the proven predecessor is current, so the publication changes no graph row.
      work.dependencyExecution = { route: 'keyed', producerVisits: 0, postingReads: 0, exactAttempts: 0, donorBytes: 0 };
      if (fromBase) db.exec('DETACH DATABASE prior_overlay');
      return { stageDbPath: fromBase ? predecessor : stageDbPath, changedPaths: [], sourcePaths: scan.paths,
        witnesses: [], referenceReuse: { reused: 0, invalidated: 0, resolved: 0, lineInputsDigested: 0 },
        referenceWrites: { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 }, replayWork: work,
        publication: { kind: 'patched', ...(fromBase ? {} : { apply: () => undefined }), validate(candidate) {
          requirePatch(dependencyReceipt(candidate, 'main') === 'sealed', 'unsealed-patched-overlay');
        }, discardSnapshots, work: publication } };
    }
    const verify = admitSourceReads(checkoutRoot, verificationInputs);
    const touchedClasses = contentClassReader(checkoutRoot, verify);
    const detection = reusableDetection(db, fromBase, {
      touched: [...candidates],
      listed: [...enteredOrLeft, ...inputPaths.filter(file => !offsets.has(file) && !previousSources.has(file))],
      fileList: enteredOrLeft.length > 0 || moved.size > 0,
      // Only a source indexed now is a member; one that left was a source detection read, or unused.
      classesOf: file => offsets.has(file) ? touchedClasses(file) : [],
    });
    const checks = new ReplayInputChecks(checkoutRoot, verify);
    // The header a changed Go file's snapshot text gives (go-file-header.ts), read as the
    // resolver reads it and verified against the snapshot. A path outside it has none.
    const snapshotPaths = new Set(verificationInputs.map(([file]) => file));
    const headerReader = createInputReader(checkoutRoot, undefined, { replayed: true });
    const goHeaderKey = (file: string): string | undefined => {
      if (!snapshotPaths.has(file)) return undefined;
      const { bytes, size } = readResolverSource(headerReader, file, MAX_SOURCE_FILE_SIZE_BYTES);
      return verify(file, bytes, undefined, size) ? goHeaderKeyOfBytes(file, bytes) : undefined;
    };
    const checkpointFlowOwners = new Map<number, ReplayEdgeOwner>();
    const phases = observeSharedPhases(db, [stageDbPath, extractedPath], (filename, phase) => {
      fs.closeSync(fs.openSync(filename, 'wx'));
      snapshots.push(filename);
      const projectOrdinaryFlow = phase === 'resolve-and-link' && queries.hasFilesOfLanguage('ruby')
        ? () => projectOrdinaryRubyFlowCheckpoint(db, checkpointFlowOwners) : undefined;
      try { writeDependencySnapshot(db, filename, phase, projectOrdinaryFlow); }
      finally { checkpointFlowOwners.clear(); }
    });
    const extracted = DatabaseConnection.initialize(extractedPath);
    const orchestrator = new ExtractionOrchestrator(checkoutRoot, new QueryBuilder(extracted.getDb()), checks);
    if (detection.extraction) orchestrator.useDetection(detection.extraction);
    let inputError: unknown;
    try {
      // A framework's `extract` runs only for the detected frameworks (extraction/tree-sitter.ts), so an
      // edit that adds or removes one changes the extraction of files it did not change (review H1).
      // Detect first, over the same scan extraction reads, and replace the bundle of every file an
      // added or removed framework's `extract` applies to; the extraction below keeps this detection.
      const detected = orchestrator.redetectFrameworkNames([...scan.paths]);
      // A manifest edit can also move a file into or out of a gated framework's app (same framework set).
      const manifestInputs = [...inputPaths, ...options.inheritedInputChanges?.currentOperations
        .filter(({ op }) => op.profile === 'detection').map(({ op }) => op.path) ?? []];
      const reextracted = [...new Set([...frameworkChangeFiles(db, detected, scan.paths, candidates),
        ...appGatingChangeFiles(db, orchestrator, detected, manifestInputs, scan.paths, candidates)])];
      if (reextracted.length) {
        for (const file of reextracted) candidates.add(file);
        ({ extractedFiles, indexedReplacements, changed, moved } = selectChanged());
      }
      const extraction = replayExtractionSelection(extracted.getDb(), indexedReplacements, new Map(verificationInputs), (file, language) =>
        JSON.stringify([language, orchestrator.extractionSignature(file, language), kernelRoutes(language),
          process.env.CODEGRAPH_KERNEL_PATH ?? null]));
      if (extractedFiles.length) {
        const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined, {
          ...extraction,
          sourceScan: scan,
          keepFrameworkDetection: true,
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
        // A file over the source limit is stored with no facts and counts as
        // skipped; the stage still proves each touched file's receipt.
        requirePatch(result.success && result.filesErrored === 0 &&
          result.filesIndexed + result.filesSkipped === extractedFiles.length, 'unproved-touched-extraction');
      }
      // This sync's own private extraction database: a journal that does not settle is a defect.
      if (extracted.getDb().prepare('PRAGMA main.journal_mode = DELETE').get().journal_mode !== 'delete') {
        throw new Error('Could not seal the keyed extraction database in rollback-journal mode');
      }
      // The kinds trigger: a row of a kind the resolver's detection read, written by this
      // sync's extraction or held by a changed or removed file in the predecessor graph.
      const kinds = detection.resolver?.kinds ?? [];
      if (kinds.length && (extracted.getDb().prepare(`SELECT 1 FROM nodes WHERE kind IN (${kinds.map(() => '?').join(', ')})
        LIMIT 1`).get(...kinds) || predecessorHasKinds(db, changed, kinds))) detection.resolver = null;
      verifiedExtractionPath = extractedPath;
      // Go's resolver reads the bytes of a package file stored over the source
      // limit to tell whether a type declares a method (`witnessGoUnreadMethod`)
      // and posts no dependency on them yet (plan 2.4: c2), so no keyed patch can
      // select the calls a change to such a file moves. Until it does, a change
      // that stores or drops such a file takes the edit-shape fallback.
      const storedSize = extracted.getDb().prepare('SELECT size FROM files WHERE path = ?');
      requirePatch(!changed.some(file => file.endsWith('.go') && !file.endsWith('_test.go') && (
        isStoredOverSourceLimit(storedSize.get(file) as { size: number } | undefined) ||
        isStoredOverSourceLimit(indexedSize.get({ path: file }) as { size: number } | undefined))),
      'unproved-go-unread-file-change');
    } finally { extracted.close(); }
    phases?.enter('seed-replay');
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const stage = installDependencyStage(db, changed, indexedReplacements);
    db.exec('DETACH DATABASE extracted');
    const contentClassesOf = contentClassReader(checkoutRoot, verify);
    const writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const queries = new QueryBuilder(db, false, true);
    const resolver = new ReferenceResolver(checkoutRoot, queries, checks);
    if (detection.resolver) resolver.useDetection(detection.resolver);
    // Content-class members from the base's row and the files changed since it, not a scan (ruling 199).
    const contentClasses = stageReplayContentClasses(db, contentClassesOf);
    if (contentClasses) resolver.setReplayContentClasses(contentClasses);
    // The Python root set (ruling 202), staged when this change cannot move a
    // root, before any reference is resolved: no root input changed by its
    // name, and the selection left ('python-root-set','') untouched. The
    // bundle path's selection comes after scoped post-extract has run
    // (resolveScopedExtraction), so there the set is staged up front when no
    // Python source entered or left the list either, which a folder's first
    // or last Python file needs; the selection must then leave it untouched.
    let pythonRoots: PythonRoots | undefined;
    // A changed config read outside the discovered paths (an ignored one) moves the roots too.
    const rootInputChanged = changed.some(isPythonRootInput) || derivedInputPaths.some(isPythonRootInput);
    const touchesRoots = (selection: NonNullable<typeof work.dependencySelection>) =>
      selection.changedLookups.some(([kind]) => kind === 'python-root-set');
    const stagePythonRoots = () => {
      pythonRoots = stageReplayPythonRoots(db, fromBase ? 'base' : 'prior_overlay');
      if (pythonRoots) resolver.setReplayPythonRoots(pythonRoots);
    };
    const rootsStagedFirst = !rootInputChanged && !enteredOrLeft.some(file => file.endsWith('.py'));
    if (rootsStagedFirst) stagePythonRoots();
    const capture = new ResolutionDependencyCapture(db);
    const producer = (ref: { rowId?: number }) => ref.rowId;
    resolver.referenceDependencies = { capture, producer, exact: () => true,
      captureDeferred: true,
      outcomes: new ReplayDependencyOutcomes(db, producer, () => false),
      // A refusal keeps its own reason and site; any other error is a defect (M5).
      rejectDerivedReplay: (_phase, cause) => { throw cause; },
    };
    const frameworks = db.prepare(`SELECT value FROM prior_overlay.project_metadata WHERE key = @key
      UNION ALL SELECT value FROM base.project_metadata WHERE key = @key LIMIT 1`).get({ key: 'resolver_frameworks_at_index' })?.value;
    const bundleRun: { settlement?: BundleSettlement; visibility?: HierarchyVisibilityPlan } = {};
    const derivedPartitions: DerivedPartitionUpdate[] = [];
    let synthesisSettlement: BundleSynthesisResult | undefined;
    let synthesisInputUpdates: ReadonlyMap<string, boolean> | undefined;
    let flowWrites: ReplayFlowWrites | undefined;
    let flowOrder: ReturnType<typeof openReplayFlowOutputOrder> | undefined;
    /** The stock parameter-flow records planned before this sync's flow outputs show; set only when a Ruby file changed. */
    let flowRecords: ReadonlyMap<Language, string> | undefined;
    /** Whether this sync planned Ruby parameter flows, so its flow outputs may differ from the predecessor's. */
    let flowPlanned = false;
    let postExtract: ScopedPostExtractResult | undefined;
    function installRanks(ranks: BundleReferenceOrderPlan) {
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
            const checkpointOwner = checkpointFlowOwners.get(id);
            if (checkpointOwner) return checkpointOwner;
            const flowOwner = flowWrites?.insertedEdges.get(id);
            if (flowOwner) return flowOwner === 'parameter-flow' ? undefined : flowOwner;
            return bundleRun.settlement?.edgeOwners.get(id) ?? stage.rawEdgeOwner(id);
          },
          flow: id => flowOrder?.edge(id),
        }),
      });
    }
    // The framework suffix delta is known only after post-extract reconciles it, so the
    // ranks are installed in the feed below; the raw checkpoint needs them earlier.
    if (process.env.CODEGRAPH_SHARED_PHASE_SNAPSHOTS) installRanks(bundleCoordinates(db, stage.bundles, offsets, BATCH_SIZE, moved));
    phases?.checkpoint('raw');
    if (process.env.CODEGRAPH_SHARED_PHASE_SNAPSHOTS) db.exec('DROP VIEW temp.logical_reference_order; DROP VIEW temp.logical_edge_order');
    const finish = startSharedPhase('reference-replay');
    await resolver.resolveFullIndex(undefined, (resolve, link, feed) =>
      resolver.resolveAndPersistBatched(resolve, BATCH_SIZE, link, undefined, true, feed, writes), undefined, phases,
    (canStream, appended, postExtractUnchanged) => {
      requirePatch(canStream && !appended.length && postExtractUnchanged, 'changed-post-extract-scope');
      const ranks = bundleCoordinates(db, stage.bundles, offsets, BATCH_SIZE, moved);
      installRanks(ranks);
      let unprovedInputOperation: UnprovedInputOperation | undefined;
      const selection = seekChangedReferenceDependencies(db, changed, !fromBase,
        { bundles: stage.bundles, inputPaths, sourceOrderChanged: moved.size > 0, frameworks: resolver.getDetectedFrameworks(),
          targetPythonRoots: () => resolver.pythonRootSetKey(),
          changedInputOperations, onUnprovedInputOperation: reason => { unprovedInputOperation ??= reason; },
          liveBaseFrameworkReference: stage.liveBaseFrameworkReference,
          contentClassesOf,
          readInput: file => readCheckoutInput(checkoutRoot, file),
          goModulePath: dir => resolver.goModulePathAt(dir),
          goHeaderKey,
          postExtractIds: db.prepare(`SELECT id FROM temp.${DEPENDENCY_POST_EXTRACT_NODES}`).all().map(row => row.id) });
      requirePatch(selection, unprovedInputOperation ?? 'missing-touched-dependency-reads');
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
          const inputs = bundleSynthesisInputs(db, bundle, selection, new Set([...changed, ...moved]), derivedInputPaths);
          // Some linked passes record the alias map lookup rather than each config read.
          if (inheritedInputPaths.some(file => /\.jsonc?$/i.test(file))) {
            inputs.changedLookups = [...inputs.changedLookups, { kind: 'alias-config', key: '' }];
          }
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
              const admission = await planScopedSynthesisAdmission({
                ...provider,
                // A file over the source size limit reads as null by design, and every pass reads
                // it as no content: admit it as an empty file, as the base capture does.
                context: {
                  getNodesInFile: file => provider.context.getNodesInFile(file),
                  readFile: file => provider.context.readFile(file) ??
                    (isStoredOverSourceLimit(queries.getFileByPath(file)) ? '' : null),
                },
                changedFiles: new Set([
                  ...provider.changedFiles, ...provider.changedNodes.map(node => node.filePath),
                  ...provider.changedLookups.filter(({ kind }) => kind === 'graph-file' || kind === 'source').map(({ key }) => key),
                ]),
                isIndexedFile: file => queries.getFileByPath(file) !== null,
              });
              const registry = await planScopedObjectRegistrySynthesis(provider);
              const goFuncField = await planScopedGoFuncFieldSynthesis({ ...provider, maxPerChannel: MAX_CALLBACKS_PER_CHANNEL });
              const jsx = await planScopedJsxSynthesis({
                ...provider, previousJsxActive: hasJsFamily(inputs.previousLanguages), jsxActive,
              }, reactJsxChildEdges);
              const constAlias = await planScopedConstAliasSynthesis(provider);
              const vuex = await planScopedVuexDispatchSynthesis({
                ...provider,
                previousVuexActive: inputs.previousLanguages.has('vue') || hasJsFamily(inputs.previousLanguages),
                vuexActive: inputs.nextLanguages.has('vue') || jsxActive,
              });
              const cFnPtr = await planScopedCFnPtrSynthesis({
                ...provider, cFnPtrActive: inputs.nextLanguages.has('c') || inputs.nextLanguages.has('cpp'),
                changedFilesFromBase: [...options.added, ...options.changed, ...options.deleted],
                changedSourcePaths: changed,
              });
              work.cFnPtr = cFnPtr.work;
              const writers = [registry, goFuncField, jsx, constAlias, vuex, cFnPtr];
              const settledPasses = new Set([...writers.flatMap(writer => writer.settledPasses), ...admission.settledPasses]);
              // The changed files' own React Router reads, re-derived; published only with the retained pass.
              const reactRouterPartitions: DerivedPartitionUpdate[] = [];
              if (jsxActive && hasJsFamily(inputs.previousLanguages) && provider.activePasses.has(REACT_ROUTER_LINK_PASS) &&
                  await canRetainReactRouterSynthesis({ ...provider, collect: update => reactRouterPartitions.push(update) })) {
                settledPasses.add(REACT_ROUTER_LINK_PASS);
              } else {
                reactRouterPartitions.length = 0;
              }
              return {
                settledPasses: [...settledPasses],
                derivedPartitions: [...writers.flatMap(writer => writer.derivedPartitions), ...admission.derivedPartitions,
                  ...reactRouterPartitions],
                proposalReplacements: writers.flatMap(writer => writer.proposalReplacements),
                registryUpdates: writers.flatMap(writer => [...writer.registryUpdates]),
                globalPasses: [...goFuncField.globalPasses, ...jsx.globalPasses,
                  ...constAlias.globalPasses, ...vuex.globalPasses],
                constAliasWork: constAlias.work,
              };
            },
          });
          work.synthesis = result.work.synthesis;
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
          // A fresh index stamps the record its stock pass plans on the graph before any flow write. A changed
          // Ruby file can move it, so plan it here, before this sync's flow outputs show.
          if (rubyFlowFiles(db, changed).length) flowRecords = await stockParameterFlowRecords(queries, context);
          stage.showParameterFlowOutputs();
          if (!queries.hasFilesOfLanguage('ruby') && !rubyFlowFiles(db, changed).length) return;
          const output = openReplayFlowWrites(db, stage);
          flowPlanned = await settleReplayParameterFlow(db, queries, context, {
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
    }, (active, context, invalidate) => {
      if (!active.some(framework => framework.postExtract || framework.crossFileNodes) &&
          JSON.stringify(active.map(framework => framework.name).sort()) === frameworks) return;
      requirePatch(typeof frameworks === 'string', 'unproved-predecessor-frameworks');
      postExtract = runScopedPostExtract(active, context, {
        previous: priorDerivedReads(db),
        changedPaths: [...new Set([...changed, ...moved])],
        changedInputPaths: derivedInputPaths,
        changedNodePaths: new Set(changed),
        changedNodeIds: new Set(db.prepare(`SELECT id FROM temp.dependency_touched_node UNION SELECT id FROM main.nodes`)
          .all().map(row => row.id)),
        orderedPaths: scan.paths,
        previousFrameworks: JSON.parse(frameworks),
        sourceOrderChanged: moved.size > 0 || enteredOrLeft.length > 0,
        enteredOrLeftPaths: enteredOrLeft,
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
          if (changes?.referenceOrder?.pass === REACT_TABLE_PASS) {
            stage.reconcileFramework(result, changes, BATCH_SIZE);
            if (result.nodes.length || changes.removedNodeIds.length) invalidate();
          } else {
            // Edit shape (D1, review M3): a post-extract pass other than the React route table has no
            // keyed reference order, so a reference delta from it needs the full route.
            requirePatch(changes && !changes.appended.length && !changes.removed.length && !changes.removedNodeIds.length,
              'unproved-post-extract-reference-delta');

          }
        },
      });
      derivedPartitions.push(...postExtract.updates);
    });
    const bundle = bundleRun.settlement;
    requirePatch(bundle, 'missing-bundle-settlement');
    const stats = work.dependencyExecution;
    requirePatch(stats, 'missing-dependency-execution');
    work.sealEdgesVisited = bundle.arbitration.candidateRows;
    stats.producerVisits = stats.exactAttempts = bundle.exactProducers;
    work.rawReferencesVisited = bundle.exactProducers;
    finish(undefined, { dependencyProducerVisits: stats.producerVisits, dependencyPostingReads: stats.postingReads,
      dependencyExactAttempts: stats.exactAttempts, dependencyDonorBytes: stats.donorBytes,
      referenceOrderRowsRead: bundle.orderWork.indexRowsRead, referenceOrderRowsWritten: bundle.orderWork.indexRowsWritten,
      referenceOrderBaseFileSeeks: bundle.orderWork.baseFileSeeks, referenceCutAllocationSeeks: bundle.orderWork.cutAllocationSeeks,
      referenceOrderBaseFrameworkSeeks: bundle.orderWork.baseFrameworkSeeks,
      referenceCutOffsetProbes: bundle.orderWork.cutOffsetProbes,
      edgeCandidateRows: bundle.arbitration.candidateRows, previousAttemptsRead: bundle.oldAttemptsRead,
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
    const moduleConfigs = (db.prepare(`SELECT value FROM ${fromBase ? 'base' : 'prior_overlay'}.project_metadata WHERE key = ?`)
      .get(MODULE_CONFIG_KEY) as { value: string } | undefined)?.value ?? null;
    CodeGraph.stampReplayMetadata(connection, queries, checkoutRoot, orchestrator, resolver, scan.paths.length,
      pythonFiles, scan.paths, pythonFingerprint, scan.manifestEvidence, moduleConfigs);
    if (publishedRoots) queries.setMetadata(PYTHON_ROOTS_ROW, encodePythonRoots(publishedRoots));
    const retiredMetadataKeys = stampParameterFlowMetadata(db, queries, fromBase ? 'base' : 'prior_overlay', flowRecords, flowPlanned);
    // The metadata stamp reads resolver inputs too: flush their postings after it.
    capture.flush();
    const owners = new Map(bundle.edgeOwners);
    const settledEdges = new Set(bundle.settledEdges);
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
    const apply = dependencyPublication(db, changed, publication, {
      bundles: bundle.bundles, orderPatch: bundle.orderPatch, settledEdges, derivedPartitions,
      touchedKeys: work.dependencySelection?.changedLookups,
      synthesisProposals: synthesisSettlement?.proposalReplacements,
      synthesisInputUpdates,
      referenceHighWaterMark: flowWrites?.highWaterMark,
      derivedFlowEdges,
      retiredContributionKeys: bundleRun.visibility?.retiredContributionKeys,
      sourcePaths: scan.paths,
      retiredMetadataKeys,
      logicalEdges: { owners, complete: (!queries.hasFilesOfLanguage('ruby') || !!flowOrder) &&
        (fromBase || !!db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`)
          .get(REPLAY_EDGE_ORDER_RECEIPT)) },
    });
    const witnesses = checks.observed();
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
        // This sync wrote the candidate under the writer lock: a lost seal or order receipt is a defect.
        if (dependencyReceipt(candidate, 'main') !== 'sealed') throw new Error('The patched overlay lost its dependency seal');
        if (!openBundleReferenceOrder(candidate, BATCH_SIZE, 'main')) {
          throw new Error('The patched overlay lost its bundle order receipt');
        }
        const coverage = candidate.prepare(`SELECT edge_closure FROM main.${DEPENDENCY_COVERAGE} WHERE version = 1`).get();
        const closure = frameworkReferenceClosure(candidate, 'main');
        // This sync wrote the candidate's framework reference table and sealed it: a missing trigger
        // is a defect of the publication, not an edit shape (review M2).
        if (closure === undefined) throw new Error('Keyed publication left its framework reference table without a seal trigger');
        // This sync wrote the coverage row and the table (invariant, review M3).
        if (coverage?.edge_closure !== closure) throw new Error('Keyed publication recorded another framework reference closure');

      }, discardSnapshots, work: publication } };
  } catch (error) {
    discardSnapshots();
    // replayOverlay routes an edit-shape refusal; a typed refusal or a defect passes unchanged.
    if (error instanceof EditShapeRefusal) {
      throw new UnprovedDependencyPatch(error.message, verifiedExtractionPath, error);
    }
    throw error;
  } finally { connection.close(); }
}

const FLOW_RECORD_PREFIX = 'parameter_flow_record_';
const FLOW_EDGE = `e.kind = 'calls' AND CASE WHEN json_valid(e.metadata) THEN json_type(e.metadata, '$.parameterFlow') END = 'text'`;

/**
 * The parameter-flow keys of project_metadata as a fresh index of the tree writes them (c-r2 parity); a keyed
 * overlay holds only the metadata its replay stamps. Returns the keys the candidate must drop: an in-place
 * candidate is a copy of its predecessor, and a key the stage leaves out would keep the predecessor's value.
 * `predecessor` is the schema whose metadata the last publication left for this tree: the base for the first
 * overlay, else the prior overlay, whose keyed and exact publications both write every one of these keys. The base
 * is never read under a prior overlay: its key for a flow the prior overlay ended would come back.
 *
 * Each `parameter_flow_record_<language>`: a language's record reads only that language's files, so with none of
 * them changed the predecessor's record stands. With one changed, `planned` holds what a stock pass planned on the
 * graph before any flow write, and a language it lacks (no file left, or a failed pass) gets none, as in a fresh
 * index.
 *
 * `parameter_flows`: a fresh index writes '1' when its flow pass moves or drops a call, and no row otherwise. Each
 * move leaves a flow edge and each drop a flow-marked failure, and no later pass writes either, so a fresh index
 * writes the mark exactly when its graph holds one of them. Without a flow plan in this sync the graph's flow
 * outputs are the predecessor's, and so is the mark; with one, the staged graph shows every flow output.
 */
function stampParameterFlowMetadata(db: SqliteDatabase, queries: QueryBuilder, predecessor: 'base' | 'prior_overlay',
  planned: ReadonlyMap<Language, string> | undefined, flowPlanned: boolean): string[] {
  const flowKeys = (schema: string) => new Map((db.prepare(`SELECT key, value FROM ${schema}.project_metadata
    WHERE key = ? OR (key >= ? AND key < ?)`).all(FLOW_MARK_KEY, FLOW_RECORD_PREFIX, `${FLOW_RECORD_PREFIX}\u{10FFFF}`) as
    Array<{ key: string; value: string }>).map(({ key, value }) => [key, value]));
  const previous = flowKeys(predecessor);
  const written = new Map<string, string>();
  const planning = new Set([...(planned?.keys() ?? [])].map(language => `${FLOW_RECORD_PREFIX}${language}`));
  // Planned only for Ruby, the one language with a flow pass; its key is replaced or left out, never carried.
  if (planned) planning.add(`${FLOW_RECORD_PREFIX}ruby`);
  for (const [key, value] of previous) if (key !== FLOW_MARK_KEY && !planning.has(key)) written.set(key, value);
  for (const [language, record] of planned ?? []) written.set(`${FLOW_RECORD_PREFIX}${language}`, record);
  // The stage is linked and every step shown, so its edges are the staged and the inherited ones it did not withdraw.
  const mark = !flowPlanned ? previous.get(FLOW_MARK_KEY)
    : db.prepare(`SELECT 1 FROM main.${DEPENDENCY_STAGE_EDGES} e WHERE ${FLOW_EDGE}
        UNION ALL SELECT 1 FROM temp.dependency_old_edges e WHERE ${FLOW_EDGE}
          AND NOT EXISTS (SELECT 1 FROM temp.dependency_withdrawn_edge w WHERE w.id = e.id)
        UNION ALL SELECT 1 FROM temp.unresolved_refs r
          WHERE r.status = 'failed' AND r.reference_kind = 'calls' AND r.candidates = ?
        LIMIT 1`).get(FLOW_MARK) !== undefined ? '1' : undefined;
  if (mark !== undefined) written.set(FLOW_MARK_KEY, mark);
  for (const [key, value] of written) queries.setMetadata(key, value);
  return [...flowKeys('prior_overlay').keys()].filter(key => !written.has(key));
}
