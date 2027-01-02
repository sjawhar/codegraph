import assert from 'node:assert/strict';
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { checkChangedFileEdgeControl, checkOrigins, checkPhysicalIds, checkRowControls, checkSealedReceiptControls,
  comparePhaseSnapshots, comparePhysicalIds, compareRows, compareSealedReceipts } from './rows.mjs';
import { loadEditSample, prepareEditSample } from './edit-sample.mjs';
import { fileDifferences, freshFileDifferenceCensus, fullScenario, performanceRevisions, pinnedPair, sourcePath } from './fixtures.mjs';
import { checkAllocationAndParsing, checkInitWithSealedBase, checkOlderEngineOverlay, expectParses,
  historicalControl } from './acceptance.mjs';
import { observeBaseReferenceCapacity, runPerformance } from './performance.mjs';
import { checkCliControls, checkSampleRoles, runPublicControls } from './controls.mjs';
import { checkSealStage } from './seal.mjs';
import { declaredStages, stageLedger } from './stages.mjs';
import { syncMemory } from './sync-memory.mjs';
import { processIoMeter } from './write-meter.mjs';
import { assertEffectiveSharedStatus, assertSharedStatus, checkStatusControls } from './status.mjs';
import { runCases } from './cases.mjs';
import { withReadTimingProbe } from './read-timing-probe.mjs';

const require = createRequire(import.meta.url);
const json = file => JSON.parse(readFileSync(file, 'utf8'));
// The draft spec's Terms put status outside c-r2's byte comparison and
// require pending changes to agree. That field stays in this comparison.
const stableStatus = status => Object.fromEntries(Object.entries(status).filter(([field]) => ![
  // The draft spec names these fields explicitly.
  'projectPath', // Absolute path of the checkout.
  'indexPath', // Directory of the index selected for this arm.
  'lastIndexed', // The time this arm wrote its index.
  'dbSizeBytes', // The bytes used by this arm's database layout.
  // The harness also omits two SQLite storage details.
  'walSizeBytes', // Size of this arm's write-ahead log, if present.
  'journalMode', // A sealed base uses rollback journaling. The harness checks it directly.
  // The draft spec permits fields naming the mode and the base. The harness
  // verifies these shared values against the fixture and the selected base.
  'mode', // Mode of the shared arm. Standalone status omits this field.
  'repo', // Repository that owns the selected base.
  'store', // Local store that supplied the selected base.
  'generation', // Identifier of the selected base.
  // The harness checks these shared-only fields separately.
  'differences', // Indexed paths that differ from the selected base.
  'state', // Readiness of the shared checkout.
].includes(field)));

// Per-check parts run one acceptance check alone. Each declares its stages, so
// a failure reports every later stage as UNKNOWN instead of hiding it.
const perCheckParts = ['c-r2', 'allocation', 'read-timing', 'seal'];

export async function runHarness(deps) {
  const ledger = {};
  try {
    await runPart(deps, ledger);
  } catch (error) {
    ledger.current?.fail(error);
    throw error;
  }
  ledger.current?.complete();
}

async function runPart(deps, ledger) {
  const { run, isolatedEnv, configure, fixture, allocated, parsePaths, readStatus, selectedSamples,
    checkPointPlans, compareCli, timeReads, branch } = deps;
  const loadPerformanceSample = deps.loadPerformanceSample ?? loadEditSample;
  const { values: options } = parseArgs({ options: {
    cli: { type: 'string' }, dist: { type: 'string' }, scratch: { type: 'string' },
    fixture: { type: 'string', default: 'sparse' }, repo: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
    quick: { type: 'boolean' }, 'c-r6': { type: 'boolean' }, strace: { type: 'string' }, 'init-deadline': { type: 'string' },
    help: { type: 'boolean' },
    scenario: { type: 'string' }, performance: { type: 'boolean' }, 'stock-cli': { type: 'string' }, 'legacy-cli': { type: 'string' },
    part: { type: 'string', default: 'all' }, 'sealed-store': { type: 'string' }, 'measure-first': { type: 'boolean' },
    'sealed-release-sha': { type: 'string' }, 'sealed-old-store': { type: 'string' }, 'seal-output': { type: 'string' },
    'sync-generation': { type: 'string' }, 'require-reuse': { type: 'boolean' },
    'edit-sample': { type: 'string' }, 'edit-sample-history': { type: 'string' }, 'prepare-edit-sample': { type: 'string' },
    'edit-sample-history-sha': { type: 'string' },
    'old-edit-sample': { type: 'string' },
    cases: { type: 'string' },
  } });
  if (options.help) {
    console.log('Usage: npm run test:shared-graph -- --cli PATH [--dist PATH] [--scratch DIR]\n'
      + '  --quick [--c-r6]\n'
      + '  --part physical-ids\n'
      + '  --part status\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --scenario JSON --stock-cli PATH\n'
      + '    [--strace PATH --init-deadline SECONDS | --part graph] [--legacy-cli PATH]\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --scenario JSON --stock-cli PATH --part c-r2 [--legacy-cli PATH]\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --scenario JSON --part allocation | --part read-timing\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --part seal [--seal-output NEW_DIR [--sealed-release-sha SHA256]]\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --part init --sealed-store DIR --strace PATH --init-deadline SECONDS\n'
      + '  --init-deadline: seconds from the start that the measured inits other than unchanged may use\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --performance --stock-cli PATH\n'
      + '    [--measure-first [--require-reuse] | --sync-generation newest|old-pinned] [--edit-sample PRIVATE_JSON] [--old-edit-sample PRIVATE_JSON]\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --performance\n'
      + '    --edit-sample-history MERGED_PRS_JSON --prepare-edit-sample OUTPUT [--sync-generation old-pinned]\n'
      + '    --edit-sample-history-sha SHA256\n'
      + '    --sealed-store DIR --sealed-release-sha SHA256\n'
      + '  --part cases --repo LOCAL_CLONE --cases CASES_JSON [--stock-cli PATH]\n'
      + '  Full graph and timing checks can reuse the --from base with --sealed-store DIR --sealed-release-sha SHA256.\n'
      + '  Performance acceptance can reuse the 24-hour-old base with --sealed-old-store DIR.');
    return;
  }
  assert(options.cli, '--cli must name the executable from the extracted release archive');
  // Ruling 136 (a) and (e) on listed merges; cases.mjs reads the commits from the case list.
  if (options.part === 'cases') return runCases(deps, options);
  assert(!options.cases, '--cases requires --part cases');
  const sampleOutput = options['prepare-edit-sample'];
  const sampleHistory = options['edit-sample-history'];
  const historySha = options['edit-sample-history-sha'];
  if (options.performance && !sampleOutput) assert(options['stock-cli'], 'UNKNOWN: performance requires --stock-cli');
  if (sampleOutput || sampleHistory || historySha) {
    assert(sampleOutput && sampleHistory && /^[0-9a-f]{64}$/.test(historySha ?? '') && options.performance &&
      options['sealed-store'] && !options['measure-first'] && !options['edit-sample'] && !options['old-edit-sample'],
    'sample preparation requires --performance, --edit-sample-history, --edit-sample-history-sha, --prepare-edit-sample and a sealed base');
  }
  assert(!(options['edit-sample'] || options['old-edit-sample']) || options.performance && !options['measure-first'],
    'edit sample options require performance acceptance');
  assert(!options['measure-first'] || options.performance, '--measure-first requires --performance');
  assert(!options['require-reuse'] || options['measure-first'], '--require-reuse requires --measure-first');
  const syncGeneration = options['sync-generation'];
  if (syncGeneration !== undefined) {
    assert(options.performance && !options['measure-first'], '--sync-generation requires --performance without --measure-first');
    assert(['newest', 'old-pinned'].includes(syncGeneration), '--sync-generation must be newest or old-pinned');
  }
  assert(!options['old-edit-sample'] || syncGeneration !== 'newest',
    '--old-edit-sample requires performance acceptance with the old generation');
  assert(syncGeneration !== 'old-pinned' || !(options['edit-sample'] && options['old-edit-sample']),
    'provide one edit sample when measuring only the old generation');
  if (options['sealed-old-store']) {
    assert(options.performance && !sampleOutput && !options['measure-first'] && syncGeneration !== 'newest',
      '--sealed-old-store requires performance acceptance with the old generation');
    assert(options['sealed-store'] && /^[0-9a-f]{64}$/.test(options['sealed-release-sha'] ?? ''),
      'UNKNOWN: old sealed generation requires a verified newest generation');
  }
  assert(['sparse', 'full'].includes(options.fixture), '--fixture must be sparse or full');
  const full = options.fixture === 'full';
  assert(!full || !options.quick, '--quick cannot be combined with --fixture full');
  const part = options.part === 'seal-input' ? 'seal' : options.part;
  const perCheck = perCheckParts.includes(part);
  assert(perCheck || ['all', 'graph', 'init', 'parity', 'physical-ids', 'status'].includes(part),
    '--part must be all, graph, init, parity, physical-ids, status, c-r2, allocation, read-timing or seal (alias seal-input)');
  assert(!perCheck || !options.performance && !options['c-r6'], `--part ${part} runs one check alone`);
  assert(!options.strace || ['all', 'init'].includes(part), '--strace measures c-r3 writes in --part init or all');
  assert(!options.strace || /^[1-9][0-9]*$/.test(options['init-deadline'] ?? ''),
    'UNKNOWN: c-r3 requires --init-deadline SECONDS with --strace: a measured init that is not unchanged gets the time left of it');
  assert(!options['init-deadline'] || options.strace, '--init-deadline bounds the c-r3 measured inits: it needs --strace');
  const initDeadlineEnd = options.strace ? Date.now() / 1000 + Number(options['init-deadline']) : null;
  const sealOnly = part === 'seal';
  assert(!options['seal-output'] || sealOnly, '--seal-output requires --part seal');
  if (sealOnly) {
    assert(!options['sealed-store'] && !options['sealed-old-store'], '--part seal builds its own base');
    assert(!options['sealed-release-sha'] || options['seal-output'], '--sealed-release-sha with --part seal requires --seal-output');
  }
  const physicalOnly = part === 'physical-ids';
  assert(!physicalOnly || !full && !options.performance && !options['c-r6'], '--part physical-ids uses the unchanged public fixture');
  const statusOnly = part === 'status';
  assert(!statusOnly || !full && !options.performance && !options['c-r6'], '--part status uses the public fixture');
  const initOnly = part === 'init';
  const fromOnly = initOnly || sealOnly;
  const graph = full && !fromOnly && !options.performance;
  // Only the graph comparison runs the stock diagnostic and the historical control.
  const graphPart = ['all', 'graph', 'c-r2'].includes(part);
  assert(full || (!options.performance && (perCheck || ['all', 'parity', 'physical-ids', 'status'].includes(part))),
    'split and performance modes require --fixture full');
  assert(!options.performance || part === 'all', '--part and --performance are separate modes');
  if (full) {
    if (graph) {
      assert(options.scenario, 'UNKNOWN: full acceptance requires --scenario');
      if (graphPart) assert(options['stock-cli'], 'UNKNOWN: full acceptance requires --stock-cli for the same-stat control');
    }
    assert(options.repo && /^[0-9a-f]{40}$/.test(options.from ?? '') &&
      (fromOnly || (/^[0-9a-f]{40}$/.test(options.to ?? '') && options.from !== options.to)),
    'UNKNOWN: full acceptance requires --repo LOCAL_CLONE --from FULL_SHA and (unless --part init or seal) --to DISTINCT_FULL_SHA');
    if (initOnly || (graph && part === 'all')) assert(options.strace, 'UNKNOWN: c-r3 requires --strace PATH for the mapping trace');
    if (initOnly) assert(options['sealed-store'], 'UNKNOWN: init-only requires --sealed-store from the exact candidate build');
    if (sealOnly) {
      assert(!options['sealed-release-sha'] || /^[0-9a-f]{64}$/.test(options['sealed-release-sha']),
        'UNKNOWN: --sealed-release-sha must be the SHA-256 of the release archive');
    } else if (options['sealed-release-sha'] || options['sealed-store'] && !initOnly) {
      assert(options['sealed-store'] && /^[0-9a-f]{64}$/.test(options['sealed-release-sha'] ?? ''),
        'UNKNOWN: full sealed store requires --sealed-release-sha and --sealed-store');
    }
  } else {
    assert(!options.repo && !options.from && !options.to && !options.scenario && !options['sealed-store'] && !options['sealed-release-sha'],
      'private fixture arguments require --fixture full');
  }
  const sealOutput = options['seal-output'] && resolve(options['seal-output']);
  if (sealOutput) assert(!existsSync(sealOutput), '--seal-output must name a directory that does not exist yet');
  const executable = (file) => {
    const path = realpathSync(file);
    accessSync(path, constants.X_OK);
    return path;
  };
  const cli = executable(options.cli);
  const dist = options.dist ? realpathSync(options.dist) : join(dirname(dirname(cli)), 'lib', 'dist');
  const { DatabaseConnection } = require(join(dist, 'db', 'index.js'));
  const { QueryBuilder } = require(join(dist, 'db', 'queries.js'));
  const { normalizeOrigin } = require(join(dist, 'shared', 'config.js'));
  assert.equal(typeof DatabaseConnection.openShared, 'function', 'bundle does not contain the shared database attachment');

  const scratch = mkdtempSync(join(realpathSync(options.scratch ?? tmpdir()), 'codegraph-shared-'));
  console.log(`Private scratch retained at ${scratch}`);
  process.env.SQLITE_TMPDIR = scratch;
  const env = isolatedEnv(scratch, 'builder');
  const meter = options.strace ? processIoMeter({ strace: executable(options.strace), scratch, run, env }) : null;
  const { checkout, repo, source, commit: from, git, blob } = fixture(scratch, options, env, normalizeOrigin);
  const to = options.to ?? from;
  if (full) {
    const pair = pinnedPair(repo);
    assert(fromOnly ? pair?.[0] === from : JSON.stringify([from, to]) === JSON.stringify(pair),
      'UNKNOWN: checkout is not one of the full pinned repository pairs');
    if (!fromOnly) assert.equal(git('rev-parse', '--verify', `${to}^{commit}`), to);
  }
  const scenario = graph ? fullScenario(json(options.scenario), git, from) : null;
  const historical = graph && graphPart && repo === 'github.com/theorem-labs/agent-infra';
  if (historical) assert(options['legacy-cli'], 'UNKNOWN: c-r2 requires --legacy-cli for the historical Agent Infrastructure control');
  const declared = declaredStages(part, { full, historical, pullRequests: scenario?.pullRequests });
  if (declared) ledger.current = stageLedger(part, declared, { file: join(scratch, `${part}-stages.json`) });
  let currentStage = null;
  const stage = name => {
    ledger.current?.enter(name);
    currentStage = name;
  };
  const legacyCli = options['legacy-cli'] && executable(options['legacy-cli']);
  const stockCli = options['stock-cli'] && executable(options['stock-cli']);
  if (stockCli) assert(stockCli !== cli, 'stock and candidate CLI must be distinct');
  // Each candidate and stock sync and init runs under the peak RSS wrapper (C26).
  const memory = syncMemory({ run, cli, stockCli, stage: () => currentStage, note: entry => ledger.current?.note(entry) });
  console.log(`Fixture: ${options.fixture}; repo=${repo}; from=${from}; to=${to}; checkout=${checkout}`);
  const arm = (label, store) => {
    const environment = isolatedEnv(scratch, label);
    environment.SQLITE_TMPDIR = scratch;
    if (store) configure(environment, store, repo, source);
    return { cwd: checkout, env: environment };
  };
  const decoy = join(scratch, 'config-store-decoy');
  configure(env, decoy, repo, source);
  const loadBase = (store, commit) => {
    const repoDir = join(store, repo);
    const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
    assert.match(generation, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    const dir = join(repoDir, 'bases', generation);
    const manifest = json(join(dir, 'manifest.json'));
    assert.equal(manifest.commit, commit, 'base built from the wrong commit');
    assert.equal(manifest.generation, generation, 'base manifest did not match the published generation');
    assert.equal(manifest.repo, repo, 'base manifest belongs to the wrong repository');
    const database = join(dir, 'codegraph.db');
    assert(!existsSync(`${database}-wal`) && !existsSync(`${database}-shm`), 'published base has WAL sidecars');
    assert(manifest.files.length, 'UNKNOWN: base enumerated no files');
    return { store, repoDir, dir, database, manifest };
  };
  const loadSealedBase = (root, commit) => {
    const base = loadBase(realpathSync(root), commit);
    if (options['sealed-release-sha']) {
      const receipt = json(join(base.repoDir, 'sealed-receipt.json'));
      assert.equal(receipt.releaseSha, options['sealed-release-sha'], 'sealed store belongs to a different release archive');
      assert.equal(receipt.repo, repo, 'sealed receipt belongs to a different repository');
      assert.equal(receipt.commit, commit, 'sealed receipt belongs to a different commit');
      assert.equal(receipt.generation, base.manifest.generation, 'sealed receipt belongs to a different generation');
    }
    return base;
  };
  const measureFirst = Boolean(options['measure-first']);
  const prepareOld = sampleOutput && syncGeneration === 'old-pinned';
  const performanceCommits = options.performance && (!sampleOutput || prepareOld)
    ? performanceRevisions(git, from, measureFirst, syncGeneration) : null;
  const restored = options['sealed-store']
    ? loadSealedBase(options['sealed-store'], prepareOld ? performanceCommits.old : from) : null;
  const restoredOld = options['sealed-old-store'] ? loadSealedBase(options['sealed-old-store'], performanceCommits.old) : null;
  const buildBase = (commit, label, { cold = false, store = join(scratch, `store-${label}`), captureTrace = false } = {}) => {
    run('git', ['update-ref', `refs/remotes/origin/${branch}`, commit], { cwd: source, env });
    const trace = options['require-reuse'];
    const sealed = cold ? null : commit === from ? restored : commit === performanceCommits?.old ? restoredOld : null;
    let loaded;
    if (sealed) {
      loaded = sealed;
      if (sealed === restoredOld) {
        const repoDir = join(store, repo);
        const bases = join(repoDir, 'bases');
        mkdirSync(bases, { recursive: true });
        cpSync(sealed.dir, join(bases, sealed.manifest.generation), { recursive: true, errorOnExist: true, force: false });
        cpSync(join(sealed.repoDir, 'sealed-receipt.json'), join(repoDir, 'sealed-receipt.json'));
        writeFileSync(join(repoDir, 'newest'), `${sealed.manifest.generation}\n`, { flag: 'wx' });
        loaded = loadSealedBase(store, commit);
      }
      console.log(`Restored base ${label}: ${commit}; generation=${loaded.manifest.generation}`);
    } else {
      // The stage records reach stderr only with the trace variable; a captured
      // build keeps them for the seal check and copies them to the log after.
      const buildEnv = trace || captureTrace ? { ...env, CODEGRAPH_TRACE_REFERENCE_WITNESS: '1' } : env;
      const build = run(cli, ['base', 'build', '--repo', repo],
        { cwd: checkout, env: { ...buildEnv, CODEGRAPH_SHARED_DIR: store } }, { liveStderr: trace && !captureTrace });
      console.log(`Base ${label}: ${commit}; ${build.seconds.toFixed(3)} s`);
      assert(!existsSync(decoy), 'base build used config store despite CODEGRAPH_SHARED_DIR');
      loaded = loadBase(store, commit);
      if (captureTrace) {
        writeFileSync(join(scratch, `${label}-base-build.stderr`), build.stderr);
        for (const line of build.stderr.toString().split('\n')) {
          if (/^\[base-build-(?:progress|memory)\] /.test(line)) console.log(line);
        }
        loaded = { ...loaded, buildStderr: build.stderr, buildSeconds: build.seconds };
      }
    }
    if (trace) {
      const db = new DatabaseSync(loaded.database, { readOnly: true });
      try {
        console.log(`Base ${label} reference capacity: ${JSON.stringify(observeBaseReferenceCapacity(db))}`);
      } finally { db.close(); }
    }
    return loaded;
  };
  const setRevision = (commit, { clean = false } = {}) => {
    if (clean) for (const path of git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) {
      rmSync(join(checkout, sourcePath(path)));
    }
    git('restore', '--staged', '--worktree', '--source=HEAD', '--', '.');
    if (git('rev-parse', 'HEAD') !== commit) git('checkout', '--detach', '--no-overwrite-ignore', commit);
    assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'fixture restoration left changes');
  };
  const index = (args, target, label, io, snapshotDir) => {
    const trace = join(scratch, `${label}.parse`);
    writeFileSync(trace, '', { flag: 'wx' });
    const opts = { ...target, env: { ...target.env, CODEGRAPH_TRACE_PARSE: trace } };
    if (snapshotDir) {
      mkdirSync(snapshotDir);
      opts.env.CODEGRAPH_SHARED_PHASE_SNAPSHOTS = snapshotDir;
    }
    const result = io ? meter.measure(label, cli, args, opts, { deadline: io }) : memory.run(cli, args, opts);
    assert(!result.stderr.includes('CODEGRAPH_TRACE_PARSE is incomplete'), `UNKNOWN: ${label} parser trace is incomplete`);
    const paths = parsePaths(trace, target.cwd);
    console.log(`${label} ${args[0]}: ${result.seconds.toFixed(3)} s; ${paths.length} parses`
      + (io ? `; wchar=${result.wchar} write_bytes=${result.writeBytes} mapping allowance=${result.mappingAllowance}`
        + ` write bound=${result.writes}` : ''));
    return { paths, ...result };
  };
  const init = (target, label, io = false, snapshotDir) =>
    index(['init', '--yes', '--local-only'], target, label, io, snapshotDir);
  const readShared = (target) => {
    const { status } = readStatus(cli, target, target.cwd, target.env.CODEGRAPH_DIR);
    assert.equal(status.mode, 'shared');
    assert.equal(status.state, 'ready');
    assert.equal(status.repo, repo);
    return status;
  };
  const publishNewest = (old, newer) => {
    cpSync(newer.dir, join(old.repoDir, 'bases', newer.manifest.generation), { recursive: true, errorOnExist: true, force: false });
    writeFileSync(join(old.repoDir, 'newest.next'), `${newer.manifest.generation}\n`, { flag: 'wx' });
    renameSync(join(old.repoDir, 'newest.next'), join(old.repoDir, 'newest'));
  };
  const ctx = {
    arm, checkout, scratch, source, from, to, repo, git, blob, env, scenario, init, allocated, meter, setRevision,
    buildBase, readShared, publishNewest, run: memory.run, cli, dist, stockCli, legacyCli, DatabaseConnection, fixture: options.fixture, branch, configure,
    stage, syncMemory: memory,
    changedInitDeadline() {
      const left = Math.floor(initDeadlineEnd - Date.now() / 1000);
      assert(left > 0, 'UNKNOWN: c-r3 --init-deadline passed before a changed init started');
      return left;
    },
  };
  if (options.performance) {
    if (sampleOutput || !measureFirst) {
      const { compareSnapshot } = require(join(dist, 'shared', 'snapshot.js'));
      if (sampleOutput) {
        return prepareEditSample({ ...ctx, compareSnapshot }, restored, sampleHistory, historySha, sampleOutput);
      }
      const selectedEdits = {};
      if (syncGeneration !== 'old-pinned') {
        selectedEdits.newest = loadPerformanceSample(repo, from, git, options['edit-sample']);
      }
      if (syncGeneration !== 'newest') {
        const oldSample = options['old-edit-sample'] ?? (syncGeneration === 'old-pinned' ? options['edit-sample'] : undefined);
        selectedEdits['old-pinned'] = loadPerformanceSample(repo, performanceCommits.old, git, oldSample);
      }
      return runPerformance({ ...ctx, compareSnapshot, compareCli, selectedEdits, measureFirst, syncGeneration, scenario: performanceCommits });
    }
    return runPerformance({ ...ctx, measureFirst, requireReuse: Boolean(options['require-reuse']), syncGeneration,
      scenario: performanceCommits });
  }
  if (initOnly) return checkInitWithSealedBase(ctx, restored);
  if (sealOnly) {
    stage('base-build');
    const base = buildBase(from, 'seal', { cold: true, store: sealOutput || undefined, captureTrace: true });
    const sealed = checkSealStage({ stderr: base.buildStderr, database: base.database, scratch, stage });
    if (sealOutput && options['sealed-release-sha']) {
      writeFileSync(join(base.repoDir, 'sealed-receipt.json'), `${JSON.stringify({ releaseSha: options['sealed-release-sha'],
        repo, commit: from, generation: base.manifest.generation })}\n`, { flag: 'wx' });
      console.log(`Sealed store ${sealOutput}: generation=${base.manifest.generation}; receipt names the release archive`);
    }
    console.log(`seal: ${sealed.stage} ${sealed.wallMs.toFixed(1)} ms for ${Object.keys(sealed.tables).join(' and ')}; `
      + `base build ${base.buildSeconds.toFixed(3)} s`);
    return;
  }

  stage('base-build');
  const base = buildBase(from, physicalOnly ? 'physical-ids' : 'parity');
  if (physicalOnly) return checkUnchangedPhysicalIds(ctx, base);
  const zero = arm('unchanged', base.store);
  if (part === 'allocation') {
    stage('unchanged');
    checkAllocationAndParsing(ctx, base, zero);
    stage('older-engine-overlay');
    checkOlderEngineOverlay(ctx, base);
    return;
  }
  const readTiming = part === 'read-timing';
  if (!statusOnly && !readTiming) {
    stage('receipt-oracle-build');
    const receiptOracle = buildBase(from, 'receipt-oracle', { cold: true });
    assert.notEqual(receiptOracle.manifest.generation, base.manifest.generation, 'receipt oracle reused the base under test');
    assert.notEqual(receiptOracle.database, base.database, 'receipt oracle reused the database under test');
    const baseReceipts = new DatabaseSync(base.database, { readOnly: true });
    try {
      const oracleReceipts = new DatabaseSync(receiptOracle.database, { readOnly: true });
      try {
        stage('sealed-receipts');
        const receipts = compareSealedReceipts(oracleReceipts, baseReceipts, [receiptOracle.manifest, base.manifest],
          'independently built sealed bases');
        for (const [table, count] of Object.entries(receipts)) {
          assert(count > 0, `UNKNOWN: cold and selected sealed bases enumerated zero ${table} rows`);
        }
        console.log(`Sealed base receipt parity, rows in each base: ${JSON.stringify(receipts)}`);
        stage('sealed-receipt-controls');
        const controls = checkSealedReceiptControls(oracleReceipts, base.database,
          [receiptOracle.manifest, base.manifest], scratch);
        console.log(`Sealed base receipt controls rejected: ${controls.join('; ')}`);
      } finally { oracleReceipts.close(); }
    } finally { baseReceipts.close(); }
    if (part === 'c-r2') {
      // c-r2 needs the unchanged arm for its mask control, not the c-r1 fixtures.
      stage('unchanged-arm');
      init(zero, 'unchanged');
      const zeroStatus = readShared(zero);
      assert.equal(zeroStatus.differences, 0, 'UNKNOWN: the unchanged arm differs from the base');
      if (full) assert.equal(zeroStatus.generation, base.manifest.generation);
    } else {
      checkAllocationAndParsing(ctx, base, zero);
    }
    if (historical) {
      stage('historical-control');
      historicalControl(ctx, to);
    }
  }
  setRevision(from);
  stage('overlay');
  const sharedArm = arm('shared', base.store);
  init(sharedArm, 'shared-base');
  const sharedStatusExpected = { repo, store: base.store, generation: base.manifest.generation };
  const sharedBase = readStatus(cli, sharedArm, checkout, 'shared-base');
  assertSharedStatus(sharedBase.stdout, { ...sharedStatusExpected, differences: 0 });
  const stockArm = graph && graphPart && arm('stock-diagnostic');
  if (stockArm) {
    assert.match(run(stockCli, ['--version'], stockArm).stdout.toString().trim(), /^(?:codegraph(?: version)?\s+)?v?1\.6\.7$/i,
      'the stock diagnostic requires upstream 1.6.7');
    run(stockCli, ['init', '--yes', '--local-only'], stockArm);
  }
  setRevision(to);
  if (!full) {
    const file = join(checkout, 'src', 'core.ts');
    writeFileSync(file, readFileSync(file, 'utf8').replace('return value + 1', 'return value + 2')
      .replace('fixtureOldMember', 'fixtureNewMember'));
    writeFileSync(join(checkout, 'src', 'untracked.ts'), 'export function fixtureUntracked() { return unresolvedFixtureAddition(); }\n');
    writeFileSync(join(checkout, 'codegraph.json'), '{"extensions":{".mjs":"typescript"}}\n');
  }
  const inputs = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
  // c-r6 times fresh against shared; it needs no second fresh oracle.
  const arms = readTiming ? [arm('fresh-a'), sharedArm] : [arm('fresh-a'), arm('fresh-b'), sharedArm];
  const snapshots = ['fresh', 'overlay'].map(label => join(scratch, `${label}-phases`));
  // c-r6 (L9Heap2, scratch): the read-timing sync carries the route, exit, selection, phase and heap probes.
  const sharedSync = withReadTimingProbe(readTiming, sharedArm, scratch,
    target => index(['sync'], target, 'shared', false, statusOnly || readTiming ? undefined : snapshots[1]));
  if (stockArm) {
    const diagnostic = run(stockCli, ['sync'], stockArm);
    console.log(`Stock A→B sync: ${diagnostic.seconds.toFixed(3)} s`);
    writeFileSync(join(scratch, 'stock-diagnostic.stdout'), diagnostic.stdout);
    writeFileSync(join(scratch, 'stock-diagnostic.stderr'), diagnostic.stderr);
  }
  stage('fresh-a');
  const freshA = init(arms[0], 'fresh-a', false, snapshots[0]);
  assert(freshA.paths.length, 'UNKNOWN: first fresh parser trace did not witness parsing');
  stage('effective-status');
  const shared = readStatus(cli, sharedArm, checkout, 'shared');
  const freshRawPath = join(snapshots[0], '0-raw.db');
  const census = freshFileDifferenceCensus(ctx, base, freshRawPath, arms[0]);
  const { content, effective } = census;
  assert(effective.size, 'UNKNOWN: parity fixture has no effective indexed differences');
  if (!full) {
    assert.deepEqual(content, new Map([['src/core.ts', 'M'], ['src/untracked.ts', 'A']]));
    assert.deepEqual(effective, new Map([...content, ['src/context.mjs', 'M']]));
    const before = base.manifest.files.find(({ path }) => path === 'src/context.mjs');
    const freshRaw = new DatabaseSync(freshRawPath, { readOnly: true });
    try {
      const after = freshRaw.prepare('SELECT content_hash, language FROM main.files WHERE path = ?').get('src/context.mjs');
      assert.equal(after.content_hash, before.contentHash, 'status control changed held source bytes');
      assert.equal(after.language, 'typescript', 'status control did not change the held parser');
    } finally { freshRaw.close(); }
    expectParses(checkout, sharedSync.paths, [...effective.keys()], 'public divergent sync');
    checkStatusControls(shared.stdout, sharedStatusExpected, census);
  }
  assertEffectiveSharedStatus(shared.stdout, sharedStatusExpected, census);
  if (statusOnly) {
    assert.equal(git('status', '--porcelain=v1', '-z', '--untracked-files=all'), inputs, 'indexing changed the checkout inputs');
    console.log('Shared status matched the first emitted JSON sample');
    return;
  }
  if (!readTiming) {
    stage('fresh-b');
    const freshB = init(arms[1], 'fresh-b');
    assert(freshB.paths.length, 'UNKNOWN: second fresh parser trace did not witness parsing');
  }
  stage('oracle-status');
  const a = readStatus(cli, arms[0], checkout, 'fresh-a');
  const b = readTiming ? null : readStatus(cli, arms[1], checkout, 'fresh-b');
  for (const { status } of [a, b].filter(Boolean)) assert.equal(status.mode, undefined, 'fresh oracle used shared mode');
  for (const [other, label] of [[b, 'fresh oracles'], [shared, 'shared vs fresh']].filter(([other]) => other)) {
    assert.deepEqual(stableStatus(a.status), stableStatus(other.status), `${label}: status differs outside known exceptions`);
    assert(a.stderr.equals(other.stderr), `${label}: status stderr differs`);
  }
  const overlayDir = shared.status.indexPath;
  const overlayNames = readdirSync(overlayDir).filter((name) => /^overlay-.+\.db$/.test(name));
  assert.equal(overlayNames.length, 1, 'shared checkout must have exactly one overlay database');
  assert(!existsSync(join(overlayDir, 'codegraph.db')), 'shared checkout left a standalone database');
  const expected = new DatabaseSync(join(a.status.indexPath, 'codegraph.db'), { readOnly: true });
  const second = b && new DatabaseSync(join(b.status.indexPath, 'codegraph.db'));
  const attached = DatabaseConnection.openShared(join(overlayDir, overlayNames[0]), base.database);
  const sharedDb = attached.getDb();
  let readCases;
  let timingFixture;
  try {
    const schema = (db, name) => db.prepare(`SELECT version, description FROM ${name}.schema_versions ORDER BY version`).all();
    assert.equal(sharedDb.prepare('PRAGMA base.journal_mode').get().journal_mode, 'delete', 'published base must use rollback journaling');
    if (second) assert.deepEqual(schema(expected, 'main'), schema(second, 'main'), 'fresh oracle schema version mismatch');
    assert.deepEqual(schema(expected, 'main'), schema(sharedDb, 'base'), 'base schema version mismatch');
    const differences = fileDifferences(base.manifest.files, expected);
    assert(differences.size, 'UNKNOWN: parity fixture has no indexed differences');
    writeFileSync(join(scratch, 'parity-differences.json'), JSON.stringify([...differences].sort()));
    if (!readTiming) {
      stage('row-controls');
      checkRowControls(expected, second);
      if (part === 'c-r2') {
        stage('changed-file-edge-control');
        const edge = checkChangedFileEdgeControl(expected, second, differences);
        console.log(`c-r2 changed-file edge control: edge ${edge.id} from ${edge.path} removed and rejected`);
      }
      stage('fresh-rows');
      const published = { published: true, requireSearchPopulation: full ? 'verify-empty' : true };
      const freshCounts = compareRows(expected, second, 'main', 'fresh oracles', published);
      console.log(`Fresh search rows by database: ${JSON.stringify(freshCounts.searchRowsByShard)}`);
      if (stockArm) {
        const stock = new DatabaseSync(join(checkout, stockArm.env.CODEGRAPH_DIR, 'codegraph.db'), { readOnly: true });
        try {
          for (const table of ['files', 'nodes', 'edges', 'unresolved_refs']) {
            try {
              console.log(`Stock A→B ${JSON.stringify(compareRows(expected, stock, 'main', 'stock diagnostic', { only: [table] }))}`);
            } catch (error) {
              console.log(error.message);
            }
          }
        } finally { stock.close(); }
      }
      stage('graph-rows');
      const counts = compareRows(expected, sharedDb, 'temp', 'shared vs fresh', published);
      if (!full) {
        for (const [shard, member] of [['base', 'fixture AND held AND member'], ['main', 'fixture AND new AND member']]) {
          assert(sharedDb.prepare(`SELECT 1 FROM ${shard}.object_members_fts WHERE object_members_fts MATCH ?`).get(member),
            `UNKNOWN: public fixture has no ${shard} object-member posting for ${member}`);
        }
      }
      for (const [field, table] of [['fileCount', 'files'], ['nodeCount', 'nodes'], ['edgeCount', 'edges']]) {
        assert.equal(shared.status[field], counts[table], `status ${field} differs from compared rows`);
      }
      stage('origins');
      checkOrigins(sharedDb, 'temp', 'shared graph');
      stage('phases');
      comparePhaseSnapshots(...snapshots, { requireSearchPopulation: published.requireSearchPopulation });
      console.log(`Logical row parity: ${JSON.stringify(counts)}`);
    }
    const samples = selectedSamples(options, scenario, expected);
    const point = full ? scenario.samples.find(sample => sample.role === 'unchanged') : samples[0];
    if (part !== 'c-r2') {
      stage('point-plans');
      checkPointPlans(sharedDb, QueryBuilder, point, base.database);
    }
    if (readTiming) {
      if (full) {
        stage('sample-roles');
        checkSampleRoles(ctx, expected, differences);
      }
      timingFixture = { repo, from, to, generation: base.manifest.generation, baseSource: restored ? 'restored' : 'cold',
        indexedDifferences: effective.size, parsedFresh: freshA.paths.length, point, samples };
    } else {
      stage('cli-controls');
      checkCliControls(ctx, expected, second, arms, zero, differences, samples);
    }
    const members = full ? [] : [
      { name: 'fixtureHeldMember', file: 'src/caller.ts', line: 6 },
      { name: 'fixtureNewMember', file: 'src/core.ts', line: 7 },
    ];
    stage('cli-bytes');
    readCases = compareCli(cli, scratch, arms, samples, members);
  } finally {
    attached.close();
    second?.close();
    expected.close();
  }
  if (readTiming) {
    stage('timing');
    // Timed status reads must keep the fields the comparison above checked.
    const normalizeStatus = (result, which) => {
      const actual = JSON.parse(result.stdout.toString());
      const previous = (which === 'fresh' ? a : shared).status;
      for (const field of ['projectPath', 'indexPath', 'mode', 'repo', 'store', 'generation', 'state', 'differences']) {
        assert.deepEqual(actual[field], previous[field], `c-r6 timed ${which} status ${field} changed`);
      }
      const stable = stableStatus(actual);
      assert.deepEqual(stable, stableStatus(previous), `c-r6 timed ${which} status changed outside known exceptions`);
      return Buffer.from(JSON.stringify(stable, (_key, value) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
      }));
    };
    timeReads(cli, arms, readCases, { scratch, fixture: timingFixture, normalizeStatus });
  } else {
    stage('public-controls');
    await runPublicControls(ctx);
    if (part !== 'c-r2' && (full || options['c-r6'])) timeReads(cli, arms, readCases);
  }
  stage('inputs-unchanged');
  assert.equal(git('status', '--porcelain=v1', '-z', '--untracked-files=all'), inputs, 'indexing changed the checkout inputs');
}

function checkUnchangedPhysicalIds({ arm, checkout, git, init, scratch }, base) {
  const compare = (label, check) => {
    const fresh = arm(label);
    const result = init(fresh, label);
    assert(result.paths.length > 0, `UNKNOWN: ${label} did not build a fresh index`);
    const db = new DatabaseSync(join(checkout, fresh.env.CODEGRAPH_DIR, 'codegraph.db'), { readOnly: true });
    try {
      assert.equal(fileDifferences(base.manifest.files, db).size, 0, `${label} differs from the base inputs`);
      return check(db);
    } finally {
      db.close();
    }
  };
  const freshB = compare('physical-fresh-b', db => comparePhysicalIds(db, base.database));
  const { mutants, ...freshA } = compare('physical-fresh-a',
    db => checkPhysicalIds(db, base.database, scratch, 'fixtureAmbiguous'));
  assert.equal(git('status', '--porcelain=v1', '--untracked-files=all'), '', 'physical ID check changed the public fixture');
  console.log(`Physical ID parity: ${JSON.stringify({ freshA, freshB, mutants })}`);
}
