'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const {
  Unsupported, requireRoute, loadChanges, loadPrior, withdrawPrior, reopenPrior, restoreOwnershipSeed,
  plantOldOnlyOutputs, trackFinalization, assertOrdinaryGraphVisibility, projectPath,
} = require('./e1-cold-state.cjs');

const usage = 'node scripts/e1-cold-replay.cjs EDITED_ROOT CHANGES_JSON SELECTED_BASE_ROWS.ndjson';
const CONFIG_FILE = /^(?:codegraph\.json|\.git(?:ignore|modules|attributes)|go\.(?:mod|work|sum)|package\.json|[jt]sconfig(?:\..+)?\.json|Cargo\.toml|compile_commands\.json)$/;
const status = { version: 1, status: 'error', selectiveUpdate: false, published: false, timingsMs: {} };
let phase = 'arguments';

async function measure(name, callback) {
  phase = name;
  const started = performance.now();
  try {
    return await callback();
  } finally {
    status.timingsMs[name] = Math.round(performance.now() - started);
  }
}

function sameNames(stored, names) {
  if (stored === null) return false;
  const parsed = JSON.parse(stored);
  return Array.isArray(parsed) && JSON.stringify([...parsed].sort()) === JSON.stringify([...names].sort());
}

function moduleConfigsMatch(was, now, changedModuleConfigs) {
  return changedModuleConfigs(was, now).length === 0 && changedModuleConfigs(now, was).length === 0;
}

function fileInventory(root, scanned, queries, changed) {
  const prior = new Set(queries.getAllFilePaths());
  const current = new Set();
  for (const file of scanned) {
    requireRoute(projectPath(file), 'unsupported-index-path');
    // The Git discovery path may still list a tracked file removed in the
    // edited tree. Distinguish this from a silently missed file on either side.
    if (fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()) current.add(file);
  }
  requireRoute(current.size > 0, 'empty-edited-index-inventory');
  for (const file of prior) requireRoute(current.has(file) || changed.has(file), 'unlisted-index-removal');
  for (const file of current) requireRoute(prior.has(file) || changed.has(file), 'unlisted-index-addition-or-base-skip');
  const affected = new Set([...changed].filter(file => prior.has(file) || current.has(file)));
  const present = [...current].filter(file => affected.has(file));
  requireRoute(affected.size > 0, 'no-changed-indexed-files');
  return { current, affected, present };
}

function outOfRoot(root, pathname) {
  const relative = path.relative(root, pathname);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function sidecarsAreSealed(file) {
  return !fs.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size &&
    !fs.existsSync(`${file}-journal`) && !fs.existsSync(`${file}-shm`);
}

function closeAndPublish(file, target) {
  requireRoute(sidecarsAreSealed(file) && sidecarsAreSealed(target), 'index-sidecar-open-at-publication');
  const opened = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(opened);
  } finally {
    fs.closeSync(opened);
  }
  const directory = fs.openSync(path.dirname(target), 'r');
  try {
    fs.renameSync(file, target);
    status.published = true;
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
}

async function update(root, file, changes, selected, capture, controls) {
  const { DatabaseConnection, QueryBuilder } = require('../dist/index.js');
  const { ExtractionOrchestrator, scanDirectoryAsync, preloadLanguagesForFiles } = require('../dist/extraction/index.js');
  const { initGrammars, loadGrammarsForLanguages, isFileLevelOnlyLanguage } = require('../dist/extraction/grammars.js');
  const { EXTRACTION_VERSION } = require('../dist/extraction/extraction-version.js');
  const { CodeGraphPackageVersion } = require('../dist/mcp/version.js');
  const { loadExtensionOverrides } = require('../dist/project-config.js');
  const { ReferenceResolver, changedModuleConfigs, parseModuleConfigSnapshot } = require('../dist/resolution/index.js');
  const { manifestStamp } = require('../dist/resolution/workspace-packages.js');
  const { synthesizeCallbackEdges } = require('../dist/resolution/callback-synthesizer.js');
  const { prepareE1GoOwnershipReplay } = require('../dist/resolution/e1-synthesis-ownership.js');
  const { createYielder } = require('../dist/resolution/cooperative-yield.js');
  const { SynthesisStage } = require('../dist/db/synthesis-stage.js');
  const { setLogger } = require('../dist/errors.js');
  let postExtractFailed = false;
  let parameterFlowFailed = false;
  setLogger({
    debug(message) {
      if (/^Framework '.+' (?:postExtract|crossFileNodes) failed$/.test(message)) postExtractFailed = true;
      if (message === 'Parameter flows failed') parameterFlowFailed = true;
    },
    warn() {},
    error() {},
  });

  await initGrammars();
  const connection = DatabaseConnection.open(file, { deferIndexRecovery: true });
  try {
    await connection.recoverIndexesOffThread();
    const db = connection.getDb();
    db.pragma('temp_store = FILE');
    const queries = new QueryBuilder(db);
    const orchestrator = new ExtractionOrchestrator(root, queries);
    const resolver = new ReferenceResolver(root, queries);
    requireRoute(queries.getMetadata('index_state') === 'complete' &&
      queries.getMetadata('indexed_with_extraction_version') === String(EXTRACTION_VERSION) &&
      queries.getMetadata('indexed_with_version') === CodeGraphPackageVersion &&
      queries.getUnresolvedReferencesCount() === 0, 'prior-index-not-complete-at-engine-version');
    const oldLanguages = queries.getDistinctFileLanguages();
    requireRoute(!oldLanguages.has('ruby'), 'prior-parameter-flow-ownership-unobserved');
    status.priorNonGoReaders = [...oldLanguages].some(language => language !== 'go') ? 'unobserved' : 'absent';
    const oldConfig = queries.getMetadata('module_config_snapshot');
    const oldModules = parseModuleConfigSnapshot(oldConfig);
    requireRoute(oldConfig !== null && Object.hasOwn(oldModules, 'go.mod'), 'prior-module-snapshot-missing');
    requireRoute([...changes.paths].every(relative => !CONFIG_FILE.test(path.posix.basename(relative)) &&
      !Object.hasOwn(oldModules, relative)), 'changed-extraction-or-module-config');

    const gitState = orchestrator.beginGitIndexState(true);
    let manifestEvidence = null;
    const inventory = await measure('scanAndDetect', async () => {
      const scan = await scanDirectoryAsync(root, undefined, undefined, evidence => { manifestEvidence = evidence; });
      const result = fileInventory(root, scan, queries, changes.paths);
      const detected = orchestrator.ensureDetectedFrameworks([...result.current]);
      requireRoute(sameNames(queries.getMetadata('frameworks_at_index'), detected), 'extraction-frameworks-changed');
      requireRoute(moduleConfigsMatch(oldModules, resolver.getModuleConfigSnapshot(oldConfig), changedModuleConfigs),
        'module-config-digest-changed');
      return result;
    });
    const { current, affected, present } = inventory;
    status.files = { discovered: current.size, replaced: affected.size, extracted: present.length,
      removed: affected.size - present.length, retained: current.size - present.length };

    await measure('withdraw', async () => {
      status.references = await loadPrior(db, selected, affected);
      status.withdrawal = db.transaction(() => withdrawPrior(db, controls.keepOldOutput))();
    });

    const changedNodes = [];
    await measure('extract', async () => {
      await loadGrammarsForLanguages(preloadLanguagesForFiles(present, loadExtensionOverrides(root), root));
      for (const relative of affected) {
        for (const node of queries.getNodesByFile(relative)) {
          if (node.language === 'go') changedNodes.push(node);
        }
        queries.deleteFile(relative);
      }
      for (const relative of present) {
        requireRoute(!outOfRoot(root, fs.realpathSync(path.join(root, relative))), 'source-escapes-edited-checkout');
        const result = await orchestrator.indexFile(relative);
        const stored = queries.getFileByPath(relative);
        requireRoute(stored && result.errors.length === 0 &&
          (stored.nodeCount > 0 || isFileLevelOnlyLanguage(stored.language)), 'changed-extraction-incomplete');
      }
      requireRoute(!queries.getDistinctFileLanguages().has('ruby'), 'target-parameter-flow-ownership-unobserved');
      db.transaction(() => reopenPrior(db))();
    });

    const finishFinalization = trackFinalization(db);
    await measure('resolutionAndDerived', async () => {
      await resolver.resolveFullIndex(undefined, async (onResolution, onLinking) => {
        requireRoute(!postExtractFailed, 'cross-file-finalization-failed');
        const finalizedFiles = finishFinalization();
        requireRoute(sameNames(queries.getMetadata('resolver_frameworks_at_index'), resolver.getDetectedFrameworks()),
          'resolver-frameworks-changed');
        for (const relative of present) {
          for (const node of queries.getNodesByFile(relative)) {
            if (node.language === 'go') changedNodes.push(node);
          }
        }
        const pending = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE language = 'go') AS go
          FROM unresolved_refs WHERE status = 'pending'`).get();
        status.references.pending = pending.total;
        status.references.pendingGo = pending.go;
        requireRoute(pending.go > 0, 'no-go-reference-admission');
        // The recorder revisits Go chains, but the stock this-member pass
        // does not wrap its lookup in the recorder's deferred observation.
        requireRoute(!db.prepare(`SELECT 1 FROM unresolved_refs WHERE status = 'pending' AND language = 'go'
          AND reference_kind = 'function_ref' AND reference_name GLOB 'this.*' LIMIT 1`).get(),
        'go-this-member-deferred-capture-unqualified');
        assertOrdinaryGraphVisibility(db, pending.go !== pending.total);
        const result = await measure('ordinaryResolution', () => resolver.resolveAndPersistBatched(
          onResolution, undefined, onLinking, { dbPath: file, shareFrameworks: true }, false));
        requireRoute(result.stats.total === pending.total, 'ordinary-admission-count-mismatch');
        // Go can read resolved supertypes during ordinary resolution. The
        // sparse queue cannot reproduce a prerequisite edge's batch of origin.
        assertOrdinaryGraphVisibility(db, pending.go !== pending.total);
        await measure('synthesis', async () => {
          restoreOwnershipSeed(db);
          const stage = new SynthesisStage(file);
          try {
            const ownership = await prepareE1GoOwnershipReplay(stage, changedNodes, createYielder(), {
              omitAffectedChannels: controls.omitOwnershipChannels,
            });
            const synthResolver = new ReferenceResolver(root, stage.queries);
            synthResolver.initialize(resolver.getDetectedFrameworks());
            let completed = 0;
            let expected = 0;
            const synthesized = await synthesizeCallbackEdges(stage.queries, synthResolver.getResolutionContext(), (done, total) => {
              completed = done;
              expected = total;
            }, null, undefined, undefined, ownership);
            requireRoute(expected > 0 && completed === expected, 'synthesis-coverage-incomplete');
            await stage.publish();
            status.synthesis = { synthesized, completed, expected, finalizedFiles, stagedAndPublished: true,
              selectedChannels: ownership.selectedChannels, retainedEdges: ownership.retainedEdges,
              methodsEvaluated: ownership.methodsEvaluated };
          } finally {
            stage.close();
          }
        });
        phase = 'deferred-and-parameter-flow';
        return result;
      });
      requireRoute(!parameterFlowFailed, 'parameter-flow-failed');
    });

    await measure('finish', async () => {
      const stats = JSON.parse(fs.readFileSync(`${capture}.stats.json`, 'utf8'));
      requireRoute(stats.complete === true && stats.inventory === status.references.pendingGo &&
        stats.rows === status.references.pendingGo && queries.getUnresolvedReferencesCount() === 0,
      'reference-capture-or-deferred-coverage-incomplete');
      status.references.captured = stats.rows;
      status.references.deferred = stats.deferredRows;
      status.references.unsupportedReads = stats.unsupportedReads;
      status.postings = stats.unsupportedReads === 0 ? 'captured-admitted-go-rows' : 'unsupported-go-reads';
      if (controls.keepOldOutput) {
        status.plantedOldOnlyEdges = plantOldOnlyOutputs(db);
        requireRoute(status.plantedOldOnlyEdges > 0, 'withdrawal-control-had-no-old-only-edge');
      }
      const newModules = resolver.getModuleConfigSnapshot(oldConfig, true);
      requireRoute(moduleConfigsMatch(oldModules, newModules, changedModuleConfigs), 'module-layout-or-reader-config-moved');
      queries.setMetadata('js_workspace_fingerprint', resolver.getWorkspaceFingerprint());
      const discovery = resolver.getWorkspaceDiscovery();
      const manifest = discovery ? manifestStamp(manifestEvidence, discovery) : null;
      queries.setMetadata('js_workspace_manifests', manifest ? JSON.stringify(manifest) : '');
      queries.setMetadata('python_root_fingerprint', resolver.getPythonRootFingerprint());
      queries.setMetadata('php_web_roots', resolver.getPhpWebRootSnapshot());
      queries.setMetadata('module_config_snapshot', JSON.stringify(newModules));
      queries.setMetadata('index_files_discovered', String(current.size));
      queries.setMetadata('index_files_accounted', String(current.size));
      orchestrator.finishGitIndexState(gitState, true);
      const checkpoint = await connection.checkpointWalTruncate();
      requireRoute(checkpoint && checkpoint.busy === 0, 'candidate-checkpoint-failed');
    });
  } finally {
    connection.close();
  }
}

async function replay(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  requireRoute(args.length === 3, 'expected-three-arguments');
  process.env.GIT_NO_LAZY_FETCH = '1';
  const root = fs.realpathSync(args[0]);
  const changes = loadChanges(args[1]);
  const capture = process.env.CODEGRAPH_E1_DEPENDENCIES;
  requireRoute(capture && outOfRoot(root, path.join(fs.realpathSync(path.dirname(capture)), path.basename(capture))) &&
    ['', '.stats.json', '.deferred.sqlite', '.memos-0.sqlite'].every(suffix => !fs.existsSync(`${capture}${suffix}`)),
  'missing-or-nonprivate-reference-capture-path');
  requireRoute(!process.env.CODEGRAPH_E1_SYNTHESIS_CAPTURE, 'fresh-synthesis-capture-enabled-during-replay');
  const controls = {
    keepOldOutput: process.env.CODEGRAPH_E1_COLD_KEEP_OLD_OUTPUT === '1',
    omitOwnershipChannels: process.env.CODEGRAPH_E1_COLD_OMIT_OWNERSHIP_CHANNELS === '1',
  };
  requireRoute(!(controls.keepOldOutput && controls.omitOwnershipChannels), 'multiple-fault-controls');
  status.control = controls.keepOldOutput ? 'retain-old-only-edges' : controls.omitOwnershipChannels ? 'omit-go-ownership-channels' : null;
  const { getDatabasePath } = require('../dist/index.js');
  const { sharedCheckout } = require('../dist/shared/config.js');
  const { FileLock } = require('../dist/utils.js');
  requireRoute(!sharedCheckout(root), 'edited-root-not-a-private-index');
  const target = getDatabasePath(root);
  requireRoute(!outOfRoot(root, fs.realpathSync(target)) && fs.lstatSync(target).isFile(), 'edited-index-path-not-private');
  const lock = new FileLock(path.join(path.dirname(target), 'codegraph.lock'));
  lock.acquire();
  try {
    requireRoute(sidecarsAreSealed(target), 'prior-index-wal-not-sealed');
    const directory = fs.mkdtempSync(path.join(path.dirname(target), '.e1-cold-'));
    const file = path.join(directory, path.basename(target));
    try {
      await measure('copyPrior', async () => {
        await fs.promises.copyFile(target, file, fs.constants.COPYFILE_FICLONE);
        await fs.promises.chmod(file, 0o600);
      });
      await update(root, file, changes, args[2], capture, controls);
      await measure('publish', () => closeAndPublish(file, target));
    } finally {
      for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${file}${suffix}`, { force: true });
      fs.rmdirSync(directory);
    }
  } finally {
    lock.release();
  }
  status.status = 'candidate';
  status.selectiveUpdate = status.files.retained > 0;
  status.parity = 'requires-independent-fresh-oracle';
  console.log(JSON.stringify(status));
}

replay(process.argv.slice(2)).catch(error => {
  status.status = error instanceof Unsupported ? 'unsupported' : 'error';
  status.reason = error instanceof Unsupported ? error.message : 'replay-execution-error';
  status.phase = phase;
  console.log(JSON.stringify(status));
  process.exitCode = error instanceof Unsupported ? 2 : 1;
});
