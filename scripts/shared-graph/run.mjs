import assert from 'node:assert/strict';
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ioMeasurement } from './cgroup.mjs';
import { checkOrigins, checkPhysicalIds, checkRowControls, checkSealedReceiptControls, comparePhaseSnapshots,
  comparePhysicalIds, compareRows, compareSealedReceipts } from './rows.mjs';
import { loadEditSample, prepareEditSample } from './edit-sample.mjs';
import { fileDifferences, freshFileDifferenceCensus, fullScenario, hasObservedManifestFiles, performanceRevisions, pinned,
  sourcePath } from './fixtures.mjs';
import { checkAllocationAndParsing, checkInitWithSealedBase, expectParses, historicalControl } from './acceptance.mjs';
import { observeBaseReferenceCapacity, runPerformance } from './performance.mjs';
import { checkCliControls, runPublicControls } from './controls.mjs';
import { assertEffectiveSharedStatus, assertSharedStatus, checkStatusControls } from './status.mjs';
import { publishedBase, runBaseControls, runLeaseProbe, updateArgs, updateWriteBytes } from './base-controls.mjs';
import { runUpdateChain } from './base-chain.mjs';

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

export async function runHarness(deps) {
  const { run, isolatedEnv, configure, fixture, allocated, parsePaths, readStatus, selectedSamples,
    checkPointPlans, compareCli, timeReads, branch } = deps;
  const loadPerformanceSample = deps.loadPerformanceSample ?? loadEditSample;
  const { values: options } = parseArgs({ options: {
    cli: { type: 'string' }, dist: { type: 'string' }, scratch: { type: 'string' },
    fixture: { type: 'string', default: 'sparse' }, repo: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
    quick: { type: 'boolean' }, 'c-r6': { type: 'boolean' }, 'cgroup-parent': { type: 'string' }, help: { type: 'boolean' },
    scenario: { type: 'string' }, performance: { type: 'boolean' }, 'stock-cli': { type: 'string' }, 'legacy-cli': { type: 'string' },
    part: { type: 'string', default: 'all' }, 'sealed-store': { type: 'string' }, 'measure-first': { type: 'boolean' },
    'sealed-release-sha': { type: 'string' }, 'sealed-old-store': { type: 'string' },
    'sync-generation': { type: 'string' }, 'require-reuse': { type: 'boolean' },
    'repository-id': { type: 'string' },
    'edit-sample': { type: 'string' }, 'edit-sample-history': { type: 'string' }, 'prepare-edit-sample': { type: 'string' },
    'edit-sample-history-sha': { type: 'string' },
    'old-edit-sample': { type: 'string' },
  } });
  if (options.help) {
    console.log('Usage: npm run test:shared-graph -- --cli PATH [--dist PATH] [--scratch DIR]\n'
      + '  --quick [--c-r6]\n'
      + '  --part lease-probe|update-smoke|update-controls\n'
      + '  --part physical-ids\n'
      + '  --part status\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --scenario JSON --stock-cli PATH\n'
      + '    [--cgroup-parent DELEGATED_V2_DIR | --part graph | --part parity] [--legacy-cli PATH]\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --scenario JSON --part update-chain\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --part init --sealed-store DIR --cgroup-parent DIR\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --performance --stock-cli PATH\n'
      + '    [--measure-first [--require-reuse] | --sync-generation newest|old-pinned] [--edit-sample PRIVATE_JSON] [--old-edit-sample PRIVATE_JSON]\n'
      + '  --fixture full --repo LOCAL_CLONE --from SHA --to SHA --performance\n'
      + '    --edit-sample-history MERGED_PRS_JSON --prepare-edit-sample OUTPUT [--sync-generation old-pinned]\n'
      + '    --edit-sample-history-sha SHA256\n'
      + '    --sealed-store DIR --sealed-release-sha SHA256\n'
      + '  --repository-id ID seals and checks a verified numeric repository ID for a full fixture.\n'
      + '  Full graph and timing checks can reuse the --from base with --sealed-store DIR --sealed-release-sha SHA256.\n'
      + '  Performance acceptance can reuse the 24-hour-old base with --sealed-old-store DIR.');
    return;
  }
  assert(options.cli, '--cli must name the executable from the extracted release archive');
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
  const suppliedRepositoryId = options['repository-id'];
  const repositoryId = suppliedRepositoryId === undefined ? undefined : Number(suppliedRepositoryId);
  if (suppliedRepositoryId !== undefined) {
    assert(full && /^[1-9][0-9]*$/.test(suppliedRepositoryId) && Number.isSafeInteger(repositoryId),
      '--repository-id requires a positive safe integer and --fixture full');
  }
  assert(!full || !options.quick, '--quick cannot be combined with --fixture full');
  const publicParts = ['physical-ids', 'status', 'lease-probe', 'update-smoke', 'update-controls'];
  assert(['all', 'graph', 'init', 'parity', 'update-chain', ...publicParts].includes(options.part), 'unknown --part');
  const physicalOnly = options.part === 'physical-ids';
  const statusOnly = options.part === 'status';
  const initOnly = options.part === 'init';
  const parityOnly = full && options.part === 'parity';
  const updateSmoke = options.part === 'update-smoke';
  const updateChain = options.part === 'update-chain';
  assert(!full || !publicParts.includes(options.part), `--part ${options.part} uses the public fixture`);
  assert(!physicalOnly || !options['c-r6'], '--part physical-ids uses the unchanged public fixture');
  assert(!statusOnly || !options['c-r6'], '--part status uses the public fixture');
  const graph = full && !initOnly && !updateChain && !options.performance;
  assert(full || (!options.performance && ['all', 'parity', ...publicParts].includes(options.part)),
    'split and performance modes require --fixture full');
  assert(!options.performance || options.part === 'all', '--part and --performance are separate modes');
  if (full) {
    if (graph) {
      assert(options.scenario, 'UNKNOWN: full acceptance requires --scenario');
      assert(options['stock-cli'], 'UNKNOWN: full acceptance requires --stock-cli for the same-stat control');
    }
    if (updateChain) assert(options.scenario, 'UNKNOWN: update-chain requires --scenario with fixed read samples');
    assert(options.repo && /^[0-9a-f]{40}$/.test(options.from ?? '') &&
      (initOnly || (/^[0-9a-f]{40}$/.test(options.to ?? '') && options.from !== options.to)),
    'UNKNOWN: full acceptance requires --repo LOCAL_CLONE --from FULL_SHA and (unless --part init) --to DISTINCT_FULL_SHA');
    if (initOnly || (graph && options.part === 'all')) assert(options['cgroup-parent'], 'UNKNOWN: full c-r3 requires --cgroup-parent');
    if (initOnly) assert(options['sealed-store'], 'UNKNOWN: init-only requires --sealed-store from the exact candidate build');
    if (options['sealed-release-sha'] || options['sealed-store'] && !initOnly) {
      assert(options['sealed-store'] && /^[0-9a-f]{64}$/.test(options['sealed-release-sha'] ?? ''),
        'UNKNOWN: full sealed store requires --sealed-release-sha and --sealed-store');
    }
  } else {
    assert(!options.repo && !options.from && !options.to && !options.scenario && !options['sealed-store'] && !options['sealed-release-sha'],
      'private fixture arguments require --fixture full');
  }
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
  const measure = options['cgroup-parent'] ? ioMeasurement(options['cgroup-parent'], scratch, run, { cwd: scratch, env }) : null;
  const { checkout, repo, source, commit: from, git, blob } = fixture(scratch, options, env, normalizeOrigin);
  const to = options.to ?? from;
  if (full) {
    assert(initOnly ? pinned[repo]?.[0] === from : JSON.stringify([from, to]) === JSON.stringify(pinned[repo]),
      'UNKNOWN: checkout is not one of the full pinned repository pairs');
    if (!initOnly) assert.equal(git('rev-parse', '--verify', `${to}^{commit}`), to);
  }
  const scenario = graph ? fullScenario(json(options.scenario), git, from) : updateChain ? json(options.scenario) : null;
  if (updateChain) {
    assert(Array.isArray(scenario.samples) && scenario.samples.length > 0, 'UNKNOWN: update-chain has no fixed read samples');
    for (const { file, symbol } of scenario.samples) {
      sourcePath(file);
      assert(typeof symbol === 'string' && symbol && !symbol.startsWith('-'), 'invalid fixed sample symbol');
    }
  }
  const historical = graph && repo === 'github.com/theorem-labs/agent-infra';
  if (historical) assert(options['legacy-cli'], 'UNKNOWN: c-r2 requires --legacy-cli for the historical Agent Infrastructure control');
  const legacyCli = options['legacy-cli'] && executable(options['legacy-cli']);
  const stockCli = options['stock-cli'] && executable(options['stock-cli']);
  if (stockCli) assert(stockCli !== cli, 'stock and candidate CLI must be distinct');
  console.log(`Fixture: ${options.fixture}; repo=${repo}; from=${from}; to=${to}; checkout=${checkout}`);
  const arm = (label, store) => {
    const environment = isolatedEnv(scratch, label);
    environment.SQLITE_TMPDIR = scratch;
    if (store) configure(environment, store, repo, source, repositoryId);
    return { cwd: checkout, env: environment };
  };
  const decoy = join(scratch, 'config-store-decoy');
  configure(env, decoy, repo, source, repositoryId);
  const loadBase = (store, commit) => {
    const repoDir = join(store, repo);
    const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
    assert.match(generation, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    const dir = join(repoDir, 'bases', generation);
    const database = join(dir, 'codegraph.db');
    let manifest;
    try { manifest = json(join(dir, 'manifest.json')); }
    catch (cause) { throw new Error(`UNKNOWN: could not read base manifest for ${generation}: ${cause.message}`, { cause }); }
    assert(hasObservedManifestFiles(manifest, database), 'UNKNOWN: base manifest has no verified file population');
    assert.equal(manifest.commit, commit, 'base built from the wrong commit');
    assert.equal(manifest.generation, generation, 'base manifest did not match the published generation');
    assert.equal(manifest.repo, repo, 'base manifest belongs to the wrong repository');
    assert.equal(manifest.repositoryId, repositoryId, 'base manifest has a different GitHub repository ID');
    assert(!existsSync(`${database}-wal`) && !existsSync(`${database}-shm`), 'published base has WAL sidecars');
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
  const buildBase = (commit, label, { cold = false } = {}) => {
    const store = join(scratch, `store-${label}`);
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
      const buildEnv = trace ? { ...env, CODEGRAPH_TRACE_REFERENCE_WITNESS: '1' } : env;
      const build = run(cli, ['base', 'build', '--repo', repo],
        { cwd: checkout, env: { ...buildEnv, CODEGRAPH_SHARED_DIR: store } }, { liveStderr: trace });
      console.log(`Base ${label}: ${commit}; ${build.seconds.toFixed(3)} s`);
      assert(!existsSync(decoy), 'base build used config store despite CODEGRAPH_SHARED_DIR');
      loaded = loadBase(store, commit);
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
    const result = io ? measure(label, cli, args, opts) : run(cli, args, opts);
    assert(!result.stderr.includes('CODEGRAPH_TRACE_PARSE is incomplete'), `UNKNOWN: ${label} parser trace is incomplete`);
    const paths = parsePaths(trace, target.cwd);
    console.log(`${label} ${args[0]}: ${result.seconds.toFixed(3)} s; ${paths.length} parses`
      + (io ? `; io.stat ${result.device} wbytes=${result.writes}` : ''));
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
    arm, checkout, scratch, source, from, to, repo, repositoryId, git, blob, env, scenario, init, allocated, measure, setRevision, dist,
    buildBase, readShared, publishNewest, run, cli, stockCli, legacyCli, DatabaseConnection, fixture: options.fixture, branch, configure,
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
  if (options.part === 'lease-probe') return runLeaseProbe(ctx);
  if (options.part === 'update-controls') return runBaseControls(ctx);
  if (updateChain) return runUpdateChain(ctx, { index, selectedSamples, compareCli, readStatus, stableStatus, options });
  if (updateSmoke) {
    const base = buildBase(from, 'update-smoke');
    const target = { ...arm('update-smoke', base.store), cwd: source };
    const sourceGit = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], target).stdout.toString().trim();
    const changed = join('src', 'core.ts');
    writeFileSync(join(source, changed), 'export function fixtureAnchor() { return 42; }\n');
    sourceGit('add', '--', changed);
    sourceGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Update public fixture');
    const commit = sourceGit('rev-parse', 'HEAD');
    const shallow = join(scratch, 'update-smoke-depth-one');
    sourceGit('init', shallow);
    const updateTarget = { ...arm('update-smoke-depth-one', base.store), cwd: shallow };
    const shallowGit = (...args) => run('git', args, updateTarget).stdout.toString().trim();
    shallowGit('fetch', '--depth=1', pathToFileURL(source).href, commit);
    shallowGit('checkout', '--detach', 'FETCH_HEAD');
    shallowGit('remote', 'add', 'origin', `https://${repo}.git`);
    assert.equal(shallowGit('rev-parse', 'HEAD'), commit);
    assert.equal(shallowGit('rev-parse', '--is-shallow-repository'), 'true');
    assert.notEqual(run('git', ['cat-file', '-e', `${from}^{commit}`], updateTarget, { permitFailure: true }).status, 0,
      'UNKNOWN: the depth-one builder already holds the parent commit');
    configure(updateTarget.env, base.store, repo, shallow);
    rmSync(join(base.repoDir, 'newest'));
    const updated = index(updateArgs(repo, base.manifest.generation), updateTarget, 'update-smoke', false);
    publishedBase(updated, base.repoDir, commit, base.manifest.generation);
    expectParses(shallow, updated.paths, [changed], 'public base update');
    const bytes = updateWriteBytes(updated);
    console.log(`Public base update: depth-one target, installed parent without Git history or newest, and parser entry matched; write_bytes=${bytes ?? 'UNKNOWN'}`);
    return;
  }

  const base = buildBase(from, physicalOnly ? 'physical-ids' : 'parity');
  if (physicalOnly) return checkUnchangedPhysicalIds(ctx, base);
  const zero = arm('unchanged', base.store);
  if (!statusOnly) {
    const receiptOracle = buildBase(from, 'receipt-oracle', { cold: true });
    assert.notEqual(receiptOracle.manifest.generation, base.manifest.generation, 'receipt oracle reused the base under test');
    assert.notEqual(receiptOracle.database, base.database, 'receipt oracle reused the database under test');
    const baseReceipts = new DatabaseSync(base.database, { readOnly: true });
    try {
      const oracleReceipts = new DatabaseSync(receiptOracle.database, { readOnly: true });
      try {
        const receipts = compareSealedReceipts(oracleReceipts, baseReceipts, [receiptOracle.manifest, base.manifest],
          'independently built sealed bases');
        for (const [table, count] of Object.entries(receipts)) {
          assert(count > 0, `UNKNOWN: cold and selected sealed bases enumerated zero ${table} rows`);
        }
        console.log(`Sealed base receipt parity, rows in each base: ${JSON.stringify(receipts)}`);
        const controls = checkSealedReceiptControls(oracleReceipts, base.database,
          [receiptOracle.manifest, base.manifest], scratch);
        console.log(`Sealed base receipt controls rejected: ${controls.join('; ')}`);
      } finally { oracleReceipts.close(); }
    } finally { baseReceipts.close(); }
    if (parityOnly) {
      init(zero, 'unchanged');
      const status = readShared(zero);
      assert.equal(status.generation, base.manifest.generation);
      assert.equal(status.differences, 0);
    } else checkAllocationAndParsing(ctx, base, zero);
    if (historical) historicalControl(ctx, to);
  }
  setRevision(from);
  const sharedArm = arm('shared', base.store);
  init(sharedArm, 'shared-base');
  const sharedStatusExpected = { repo, store: base.store, generation: base.manifest.generation };
  const sharedBase = readStatus(cli, sharedArm, checkout, 'shared-base');
  assertSharedStatus(sharedBase.stdout, { ...sharedStatusExpected, differences: 0 });
  const stockArm = graph && arm('stock-diagnostic');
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
  const arms = [arm('fresh-a'), arm('fresh-b'), sharedArm];
  const snapshots = ['fresh', 'overlay'].map(label => join(scratch, `${label}-phases`));
  const sharedSync = index(['sync'], sharedArm, 'shared', false, statusOnly ? undefined : snapshots[1]);
  if (stockArm) {
    const diagnostic = run(stockCli, ['sync'], stockArm);
    console.log(`Stock A→B sync: ${diagnostic.seconds.toFixed(3)} s`);
    writeFileSync(join(scratch, 'stock-diagnostic.stdout'), diagnostic.stdout);
    writeFileSync(join(scratch, 'stock-diagnostic.stderr'), diagnostic.stderr);
  }
  const freshA = init(arms[0], 'fresh-a', false, snapshots[0]);
  assert(freshA.paths.length, 'UNKNOWN: first fresh parser trace did not witness parsing');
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
  const freshB = init(arms[1], 'fresh-b');
  assert(freshB.paths.length, 'UNKNOWN: second fresh parser trace did not witness parsing');
  const [a, b] = arms.slice(0, 2).map((target, i) => readStatus(cli, target, checkout, ['fresh-a', 'fresh-b'][i]));
  for (const { status } of [a, b]) assert.equal(status.mode, undefined, 'fresh oracle used shared mode');
  for (const [other, label] of [[b, 'fresh oracles'], [shared, 'shared vs fresh']]) {
    assert.deepEqual(stableStatus(a.status), stableStatus(other.status), `${label}: status differs outside known exceptions`);
    assert(a.stderr.equals(other.stderr), `${label}: status stderr differs`);
  }
  const overlayDir = shared.status.indexPath;
  const overlayNames = readdirSync(overlayDir).filter((name) => /^overlay-.+\.db$/.test(name));
  assert.equal(overlayNames.length, 1, 'shared checkout must have exactly one overlay database');
  assert(!existsSync(join(overlayDir, 'codegraph.db')), 'shared checkout left a standalone database');
  const expected = new DatabaseSync(join(a.status.indexPath, 'codegraph.db'), { readOnly: true });
  const second = new DatabaseSync(join(b.status.indexPath, 'codegraph.db'));
  const attached = DatabaseConnection.openShared(join(overlayDir, overlayNames[0]), base.database);
  const sharedDb = attached.getDb();
  let readCases;
  try {
    const schema = (db, name) => db.prepare(`SELECT version, description FROM ${name}.schema_versions ORDER BY version`).all();
    assert.equal(sharedDb.prepare('PRAGMA base.journal_mode').get().journal_mode, 'delete', 'published base must use rollback journaling');
    assert.deepEqual(schema(expected, 'main'), schema(second, 'main'), 'fresh oracle schema version mismatch');
    assert.deepEqual(schema(expected, 'main'), schema(sharedDb, 'base'), 'base schema version mismatch');
    const differences = fileDifferences(base.manifest.files, expected);
    assert(differences.size, 'UNKNOWN: parity fixture has no indexed differences');
    writeFileSync(join(scratch, 'parity-differences.json'), JSON.stringify([...differences].sort()));
    checkRowControls(expected, second);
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
    const counts = compareRows(expected, sharedDb, 'temp', 'shared vs fresh', published);
    if (!full) {
      for (const [shard, member] of [['base', 'fixture AND held AND member'], ['main', 'fixture AND new AND member']]) {
        assert(sharedDb.prepare(`SELECT 1 FROM ${shard}.object_members_fts WHERE object_members_fts MATCH ?`).get(member),
          `UNKNOWN: public fixture has no ${shard} object-member posting for ${member}`);
      }
    }
    checkOrigins(sharedDb, 'temp', 'shared graph');
    comparePhaseSnapshots(...snapshots, { requireSearchPopulation: published.requireSearchPopulation });
    for (const [field, table] of [['fileCount', 'files'], ['nodeCount', 'nodes'], ['edgeCount', 'edges']]) {
      assert.equal(shared.status[field], counts[table], `status ${field} differs from compared rows`);
    }
    console.log(`Logical row parity: ${JSON.stringify(counts)}`);
    const samples = selectedSamples(options, scenario, expected);
    if (!parityOnly) {
      const point = full ? scenario.samples.find(sample => sample.role === 'unchanged') : samples[0];
      checkPointPlans(sharedDb, QueryBuilder, point, base.database);
    }
    checkCliControls(ctx, expected, second, arms, zero, differences, samples);
    const members = full ? [] : [
      { name: 'fixtureHeldMember', file: 'src/caller.ts', line: 6 },
      { name: 'fixtureNewMember', file: 'src/core.ts', line: 7 },
    ];
    readCases = compareCli(cli, scratch, arms, samples, members);
  } finally {
    attached.close();
    second.close();
    expected.close();
  }
  await runPublicControls(ctx);
  if (!parityOnly && (full || options['c-r6'])) timeReads(cli, arms, readCases);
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
