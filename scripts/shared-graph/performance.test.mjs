import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isCheckFailure } from './check-failure.mjs';
import { run } from './command.mjs';
import { pinned } from './fixtures.mjs';
import { runPerformance } from './performance.mjs';
import { runHarness } from './run.mjs';

const require = createRequire(import.meta.url);
const fileRows = (db, schema) => new Map(db.prepare(`SELECT path, content_hash FROM ${schema}.files`).all()
  .map(({ path, content_hash }) => [path, content_hash]));
const hashFile = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const median = times => [...times].sort((a, b) => a - b)[2];

// `editSizes` adds one c-r9 sample edit per size: a commit off the fixture
// base whose tree changes that many indexed files, in the shape
// `loadEditSample` returns (edit-sample.mjs).
function performanceFixture(t, { editSizes = [] } = {}) {
  assert(process.env.CODEGRAPH_TEST_CLI && process.env.CODEGRAPH_TEST_STOCK_CLI,
    'provide paths to the candidate and unmodified stock 1.6.7 executables');
  const cli = realpathSync(process.env.CODEGRAPH_TEST_CLI);
  const stockCli = realpathSync(process.env.CODEGRAPH_TEST_STOCK_CLI);
  assert.notEqual(cli, stockCli);
  const { DatabaseConnection } = require(join(dirname(dirname(cli)), 'lib', 'dist', 'db', 'index.js'));
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'codegraph-performance-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const checkout = join(scratch, 'checkout');
  mkdirSync(checkout);
  const env = {
    PATH: process.env.PATH, HOME: scratch, XDG_CONFIG_HOME: join(scratch, 'config'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
    CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CI: '1', NO_COLOR: '1',
  };
  const git = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: checkout, env })
    .stdout.toString().trimEnd();
  const repo = 'example.invalid/fixtures/performance';
  git('init', '-q', '--initial-branch=main');
  git('remote', 'add', 'origin', `https://${repo}.git`);
  writeFileSync(join(checkout, '.git', 'info', 'exclude'), '/.codegraph-*/\n');
  const priorPaths = Array.from({ length: 100 }, (_, i) => `prior-${String(i).padStart(2, '0')}.ts`);
  const trialPath = 'trial.ts';
  const paths = [...priorPaths, trialPath];
  paths.forEach((path, i) => writeFileSync(join(checkout, path), `export function fixture${i}() { return ${i}; }\n`));
  git('add', '--', ...paths);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Performance fixture');
  const from = git('rev-parse', 'HEAD');
  const sample = [];
  let nextPath = 0;
  for (const [i, size] of editSizes.entries()) {
    const edited = priorPaths.slice(nextPath, nextPath += size);
    git('switch', '-q', '-c', `sample-edit-${i}`);
    for (const path of edited) {
      const n = paths.indexOf(path);
      appendFileSync(join(checkout, path), `export function edited${n}() { return fixture${n}(); }\n`);
    }
    git('add', '--', ...edited);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', `Sample edit ${i}`);
    sample.push({ number: 1000 + i, parent: git('rev-parse', 'HEAD'), pullRequestPaths: edited, paths: edited,
      differences: edited.map(path => [path, 'M']) });
    git('switch', '-q', 'main');
  }
  assert.equal(git('rev-parse', 'HEAD'), from);
  const originalHashes = new Map(paths.map(path => [path, hashFile(join(checkout, path))]));
  const store = join(scratch, 'store');
  const config = join(env.XDG_CONFIG_HOME, 'codegraph');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, defaultBranch: 'main', sourceClone: checkout }],
  }));
  let base;
  const buildBase = commit => {
    assert.equal(commit, from);
    run(cli, ['base', 'build', '--repo', repo], { cwd: checkout, env });
    const repoDir = join(store, repo);
    const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
    const dir = join(repoDir, 'bases', generation);
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.commit, from);
    assert.deepEqual(manifest.files.map(({ path }) => path).sort(), paths);
    base = { store, database: join(dir, 'codegraph.db'), manifest };
    return base;
  };
  const arm = (label, sharedStore) => ({ cwd: checkout, env: {
    ...env, CODEGRAPH_DIR: `.codegraph-${label}`,
    XDG_CONFIG_HOME: sharedStore ? env.XDG_CONFIG_HOME : join(scratch, 'stock-config'),
  } });
  const readShared = options => {
    const status = JSON.parse(run(cli, ['status', '--json'], options).stdout.toString());
    assert.equal(status.mode, 'shared');
    assert.equal(status.state, 'ready');
    assert.equal(status.generation, base.manifest.generation);
    return status;
  };
  const indexedFiles = (options, stock) => {
    const stateDir = join(checkout, options.env.CODEGRAPH_DIR);
    if (stock) {
      const db = new DatabaseSync(join(stateDir, 'codegraph.db'), { readOnly: true });
      try { return fileRows(db, 'main'); } finally { db.close(); }
    }
    const overlays = readdirSync(stateDir).filter(name => /^overlay-.+\.db$/.test(name));
    assert.equal(overlays.length, 1);
    const connection = DatabaseConnection.openShared(join(stateDir, overlays[0]), base.database);
    try { return fileRows(connection.getDb(), 'temp'); } finally { connection.close(); }
  };
  const { compareSnapshot } = require(join(dirname(dirname(cli)), 'lib', 'dist', 'shared', 'snapshot.js'));
  const context = {
    run, cli, stockCli, DatabaseConnection, checkout, scratch, from, repo, arm, buildBase, readShared, git, compareSnapshot,
    blob: oid => run('git', ['cat-file', 'blob', oid], { cwd: checkout, env }).stdout,
    setRevision: commit => {
      assert.equal(commit, from);
      git('restore', '--source=HEAD', '--staged', '--worktree', '--', '.');
    },
    measureFirst: false, syncGeneration: 'newest',
  };
  return { context, git, indexedFiles, originalHashes, paths, trialPath, sample, baseFiles: () => base.manifest.files };
}

test('c-r9 rejects a same-count wrong-path overlay in the first ordinary pair', t => {
  const { context, git, indexedFiles, originalHashes, paths } = performanceFixture(t);
  const { cli, stockCli, checkout, readShared, setRevision } = context;
  const [edited, wrong] = paths;
  const editedFile = join(checkout, edited);
  const wrongFile = join(checkout, wrong);
  let stockSynced = false;
  const publishWrongPath = (program, args, options, flags) => {
    if (args[0] !== 'sync') return run(program, args, options, flags);
    assert.equal(git('diff', '--name-only'), edited);
    if (program === stockCli) {
      const result = run(program, args, options, flags);
      assert.deepEqual(indexedFiles(options, true), new Map(originalHashes).set(edited, hashFile(editedFile)));
      stockSynced = true;
      return result;
    }
    assert.equal(program, cli);
    const intendedBytes = readFileSync(editedFile);
    const wrongBytes = readFileSync(wrongFile);
    try {
      git('restore', '--source=HEAD', '--worktree', '--', edited);
      appendFileSync(wrongFile, '\n// wrong-path control\n');
      const result = run(program, args, options, flags);
      assert.equal(readShared(options).differences, 1);
      assert.deepEqual(indexedFiles(options, false), new Map(originalHashes).set(wrong, hashFile(wrongFile)));
      return result;
    } finally {
      writeFileSync(wrongFile, wrongBytes);
      writeFileSync(editedFile, intendedBytes);
    }
  };
  assert.throws(() => runPerformance({ ...context, run: publishWrongPath, setRevision: commit => {
    assert(!stockSynced, 'wrong-path shared overlay reached the first trial reset');
    setRevision(commit);
  } }), {
    code: 'ERR_ASSERTION',
    message: /^shared indexed the wrong edits for newest\b/,
    actual: new Map([[wrong, 'M']]),
    expected: new Map([[edited, 'M']]),
  });
  assert(stockSynced, 'the stock command must index the intended edit');
});

test('c-r9 times one new edit on an overlay with 100 indexed differences', t => {
  const { context, git, indexedFiles, originalHashes, paths, trialPath } = performanceFixture(t);
  const { cli, stockCli, checkout } = context;
  const label = 'newest 1 file over 100 differences';
  const trials = [];
  const sourceChangeCounts = [];
  let priorHashes;
  const observe = (program, args, options, flags) => {
    const delayed = program === 'sh' && args.at(-2) === cli && args.at(-1) === 'sync';
    const stock = program === stockCli;
    if (!delayed && !((stock || program === cli) && args[0] === 'sync')) return run(program, args, options, flags);
    assert.equal(options.cwd, checkout);
    const edits = git('status', '--porcelain=v1', '-z', '--untracked-files=all').split('\0').filter(Boolean).sort();
    const sync = sourceChangeCounts.push(edits.length) - 1;
    if (!edits.includes(` M ${trialPath}`)) return run(program, args, options, flags);
    assert.deepEqual(edits, paths.map(path => ` M ${path}`));
    const expected = new Map(paths.map(path => [path, hashFile(join(checkout, path))]));
    for (const [path, hash] of expected) {
      assert.notEqual(hash, originalHashes.get(path), `the source edit must change bytes in ${path}`);
    }
    const trialHash = expected.get(trialPath);
    const before = new Map(expected).set(trialPath, originalHashes.get(trialPath));
    if (priorHashes === undefined) priorHashes = before;
    assert.deepEqual(before, priorHashes, 'the prior 100 edits changed between trials');
    assert.deepEqual(indexedFiles(options, stock), before, 'the indexes must already hold the 100 prior edits');
    const result = run(program, args, options, flags);
    assert.deepEqual(indexedFiles(options, stock), expected, 'the timed sync did not index the one new edit');
    trials.push({ sync, name: stock ? 'stock' : 'shared', trialHash, seconds: result.seconds,
      delay: delayed ? Number(args.at(-3)) : null });
    return result;
  };
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  let timingFailures = [];
  let timingDiagnostics = [];
  try {
    runPerformance({ ...context, run: observe });
  } catch (error) {
    // The full-tree speed threshold can fail on this sparse fixture with correct trial wiring.
    if (!isCheckFailure(error, 'SYNC_BUDGET') || error.check !== 'performance.sync-budget' || !error.detail.subject) throw error;
    timingFailures = error.detail.subject.split('\n');
    assert(timingFailures.every(failed => /^newest (?:1|10|30|1 file over 100 differences)$/.test(failed)));
    timingDiagnostics = error.message.split('\n');
  }

  assert.equal(trials.length, 20, 'c-r9 must time five ordinary and five delayed pairs on an established 100-difference overlay');
  const ordinary = trials.slice(0, 10);
  const delayed = trials.slice(10);
  for (const group of [ordinary, delayed]) {
    for (let i = 0; i < group.length; i += 2) {
      const [first, second] = [group[i], group[i + 1]];
      assert.notEqual(first.name, second.name, 'each pair must run both commands');
      assert.equal(first.trialHash, second.trialHash, 'each pair must index the same edited bytes');
      if (i > 0) assert.notEqual(first.name, group[i - 2].name, 'alternate which command runs first');
    }
  }
  assert(sourceChangeCounts.slice(trials[0].sync, trials.at(-1).sync + 1).every(count => count === paths.length),
    'trial cleanup ran sync instead of restoring the established indexes');
  assert.equal(new Set(trials.map(({ trialHash }) => trialHash)).size, 1, 'trials must repeat the same new edit');

  const samples = entries => ({
    stock: entries.filter(({ name }) => name === 'stock').map(({ seconds }) => seconds),
    shared: entries.filter(({ name }) => name === 'shared').map(({ seconds }) => seconds),
  });
  const caseReports = prefix => logs.filter(line => line.startsWith(prefix + '{'))
    .map(line => JSON.parse(line.slice(prefix.length)));
  const times = samples(ordinary);
  assert(ordinary.every(({ delay }) => delay === null));
  const reports = caseReports(`c-r9 ${label}: `);
  const stockMedian = median(times.stock);
  const sharedMedian = median(times.shared);
  const failure = timingFailures.filter(failed => failed === label);
  if (sharedMedian <= stockMedian) {
    assert.deepEqual(reports, [times, { stockMedian, sharedMedian }]);
    assert.deepEqual(failure, []);
  } else {
    assert.deepEqual(reports, [times]);
    assert.deepEqual(failure, [label]);
    assert(timingDiagnostics.includes(`${label}: c-r9: shared median ${sharedMedian}s exceeds stock ${stockMedian}s`));
  }
  const delaySeconds = Math.max(0, stockMedian - sharedMedian) + 0.1 * stockMedian;
  for (const { name, delay, seconds } of delayed) {
    assert.equal(delay, name === 'shared' ? Number(delaySeconds.toFixed(6)) : null);
    if (delay !== null) assert(seconds >= delay, 'the command timer did not see the added delay');
  }
  const control = samples(delayed);
  assert.deepEqual(caseReports(`c-r9 ${label} measured delay control: `), [{ delaySeconds, ...control }]);
  assert(logs.includes(`c-r9 ${label}: margin control rejected`));
  assert(median(control.shared) > median(control.stock), 'the margin control must exceed the stock median');
});

// The c-r9 acceptance timings come only from the pinned edit sample
// (`measureEditSample`). These tests drive it on the fixture with a small
// sample shape and the real candidate and stock 1.6.7 executables.
const sampleShape = { sizes: [1, 2], perSize: 1 };
const decisions = logs => logs.filter(line => line.startsWith('performance decision '))
  .map(line => JSON.parse(line.slice('performance decision '.length)));

function editSampleRun(fixture, { shape = sampleShape, plant } = {}) {
  const { context, git, indexedFiles, originalHashes, sample } = fixture;
  const { cli, stockCli, checkout } = context;
  const logs = [];
  const syncs = [];
  const finished = new Error('the edit sample finished its delay control');
  const observe = (program, args, options, flags) => {
    const delayed = program === 'sh' && args.at(-2) === cli && args.at(-1) === 'sync';
    const stock = program === stockCli && args[0] === 'sync';
    if (!delayed && !stock && !(program === cli && args[0] === 'sync')) return run(program, args, options, flags);
    // The sample ends with its delay control; the next sync belongs to the
    // 100-difference case, which other tests cover.
    if (decisions(logs).some(({ controlRejected }) => controlRejected)) throw finished;
    assert.equal(options.cwd, checkout);
    const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all').split('\0').filter(Boolean).sort();
    const edit = sample.find(({ paths }) => isDeepStrictEqual(status, paths.map(path => `M  ${path}`)));
    assert(edit, `a timed sync ran without exactly one sample edit in the checkout: ${JSON.stringify(status)}`);
    assert.deepEqual(indexedFiles(options, stock), originalHashes, 'a timed sync did not start from the restored indexes');
    const bytes = edit.paths.map(path => hashFile(join(checkout, path))).join(',');
    const sync = { name: stock ? 'stock' : 'shared', number: edit.number, bytes, delay: delayed ? Number(args.at(-3)) : null };
    const result = plant ? plant(sync, () => run(program, args, options, flags), options) : run(program, args, options, flags);
    syncs.push({ ...sync, seconds: result.seconds });
    return result;
  };
  const ctx = { ...context, run: observe, selectedEdits: { newest: sample }, sampleShape: shape };
  return { ctx, logs, syncs, finished };
}

test('c-r9 times the pinned edit sample in alternating pairs from restored indexes', t => {
  const fixture = performanceFixture(t, { editSizes: sampleShape.sizes });
  const { ctx, logs, syncs, finished } = editSampleRun(fixture);
  t.mock.method(console, 'log', line => logs.push(line));
  assert.throws(() => runPerformance(ctx), error => error === finished);

  const { sample } = fixture;
  const pairsPerPass = sample.length * 5;
  assert.equal(syncs.length, 2 * 2 * pairsPerPass, 'c-r9 must time five pairs per edit, then the same pairs with the delay');
  const passes = [syncs.slice(0, 2 * pairsPerPass), syncs.slice(2 * pairsPerPass)];
  for (const pass of passes) {
    for (let i = 0; i < pass.length; i += 2) {
      const [first, second] = pass.slice(i, i + 2);
      assert.notEqual(first.name, second.name, 'each pair must run both commands');
      assert.equal(first.number, second.number, 'each pair must sync the same edit');
      assert.equal(first.bytes, second.bytes, 'each pair must index the same edited bytes');
      assert.equal(first.number, sample[Math.floor(i / 10)].number, 'each edit must be timed five times in sample order');
      if (i > 0) assert.notEqual(first.name, pass[i - 2].name, 'alternate which command runs first');
    }
  }
  const seconds = (entries, name) => entries.filter(sync => sync.name === name).map(sync => sync.seconds);
  const middle = values => {
    const ordered = values.toSorted((a, b) => a - b);
    return (ordered[ordered.length / 2 - 1] + ordered[ordered.length / 2]) / 2;
  };
  const [ordinary, delayed] = passes;
  assert(ordinary.every(({ delay }) => delay === null), 'the ordinary pass must not delay a command');
  const [summary] = decisions(logs).filter(decision => decision.trialsPerArm !== undefined);
  const stockMedian = middle(seconds(ordinary, 'stock'));
  const sharedMedian = middle(seconds(ordinary, 'shared'));
  assert.deepEqual({ trialsPerArm: summary.trialsPerArm, stockMedian: summary.stockMedian, sharedMedian: summary.sharedMedian },
    { trialsPerArm: pairsPerPass, stockMedian, sharedMedian });
  assert.deepEqual(Object.keys(summary.bySize), sampleShape.sizes.map(String));
  // The margin control (a-F12): the shared arm made slower than stock by a
  // tenth of the stock median, whatever the measured margin was.
  const delaySeconds = Math.max(0, stockMedian - sharedMedian) + 0.1 * stockMedian;
  for (const { name, delay, seconds: elapsed } of delayed) {
    assert.equal(delay, name === 'shared' ? Number(delaySeconds.toFixed(6)) : null);
    if (delay !== null) assert(elapsed >= delay, 'the command timer did not see the added delay');
  }
  assert(decisions(logs).some(decision => decision.controlRejected && decision.delaySeconds === delaySeconds));
});

// Census mode (L9Probe2 scratch harness, never for landing): one pair per edit of the shard, every
// edit recorded even when its shared sync dies, and no c-r9 verdict.
test('census records each edit of its shard, goes on after a dying shared sync, and judges nothing', t => {
  const fixture = performanceFixture(t, { editSizes: sampleShape.sizes });
  const { sample } = fixture;
  const died = [];
  const plant = (sync, real, options) => {
    if (sync.name !== 'shared' || sync.number !== sample[1].number) return real();
    died.push(sync.number);
    return run('sh', ['-c', 'kill -ABRT $$'], options, { permitFailure: true, peakRss: plantedPeakRss });
  };
  let plantedPeakRss;
  const { ctx, logs, syncs } = editSampleRun(fixture, { plant: (sync, real, options) => plant(sync, real, options) });
  const observe = ctx.run;
  ctx.run = (program, args, options, flags) => {
    plantedPeakRss = flags?.peakRss;
    return observe(program, args, options, flags);
  };
  t.mock.method(console, 'log', line => logs.push(line));
  process.env.CG_CENSUS = '1';
  process.env.CG_CENSUS_SHARD = '0/1';
  t.after(() => { delete process.env.CG_CENSUS; delete process.env.CG_CENSUS_SHARD; });
  assert.throws(() => runPerformance(ctx), /UNKNOWN: census mode \(CG_CENSUS=1\) makes no c-r9 verdict/);
  assert.deepEqual(died, [sample[1].number], 'the planted shared sync must run once');
  assert.deepEqual(syncs.map(({ name, number }) => [name, number]),
    [['shared', sample[0].number], ['stock', sample[0].number], ['stock', sample[1].number], ['shared', sample[1].number]],
    'one pair per edit, the order alternating by sample index');
  const rows = readFileSync(join(ctx.scratch, 'census-newest-0of1.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows, logs.filter(line => line.startsWith('census {')).map(line => JSON.parse(line.slice('census '.length))));
  assert.deepEqual(rows.map(({ number, size, index }) => [number, size, index]), sample.map((edit, index) => [edit.number, edit.paths.length, index]));
  const [first, second] = rows;
  assert(first.sharedSeconds > 0 && first.stockSeconds > 0 && first.sharedExit === 0 && first.stockExit === 0, JSON.stringify(first));
  assert.equal(first.sampleMatches, true);
  assert.equal(first.syncRecord?.complete, true, 'the shared sync wrote its sync record');
  assert.equal(first.route, first.syncRecord.route);
  assert.notEqual(first.route, null, 'the sync record names a route');
  assert.equal(first.selectionWrapped, true, 'the selection probe wrapped selectChangedReaders');
  assert.deepEqual(first.errors, [{ kind: 'wrapped' }], 'the error probe wrapped syncShared and the sync did not throw');
  assert(first.phases?.some(({ phase }) => phase === 'publication'), JSON.stringify(first.phases));
  assert.equal(typeof first.sharedStderrTail, 'string');
  if (first.route === 'keyed') {
    assert(first.selection.length > 0 && first.selection.every(({ kind, producers, work }) => kind === 'selection'
      && Number.isSafeInteger(producers) && Number.isSafeInteger(work?.postingRows)), JSON.stringify(first.selection));
  }
  assert.deepEqual(first.indexedEdits, { stock: 'PASS', generation: 'PASS', shared: 'PASS' });
  assert.equal(first.peakRss.length, 2);
  assert.equal(second.sharedSeconds, null);
  assert.match(second.sharedError, /ended by SIGABRT/);
  assert(second.stockSeconds > 0 && second.stockExit === 0, JSON.stringify(second));
  assert.equal(second.noReason, true, 'a shared sync that left no record counts as no reason');
  const [summary] = decisions(logs).filter(decision => decision.census);
  assert.deepEqual({ edits: summary.edits, timed: summary.timed }, { edits: 2, timed: 1 });
  assert.equal(summary.all.sharedMedian, first.sharedSeconds);
  assert(!decisions(logs).some(decision => decision.trialsPerArm !== undefined || decision.controlRejected), 'a census times no c-r9 sample');
});

test('c-r9 edit sample rejects a same-count wrong-path shared overlay', t => {
  const fixture = performanceFixture(t, { editSizes: sampleShape.sizes });
  const { context, git, sample, paths } = fixture;
  const { checkout, readShared } = context;
  const [edited] = sample[0].paths;
  const wrong = paths.find(path => !sample.some(edit => edit.paths.includes(path)));
  let planted = 0;
  const { ctx, logs } = editSampleRun(fixture, { plant(sync, runSync, options) {
    if (sync.name !== 'shared' || planted++) return runSync();
    const editedFile = join(checkout, edited);
    const wrongFile = join(checkout, wrong);
    const intendedBytes = readFileSync(editedFile);
    const wrongBytes = readFileSync(wrongFile);
    try {
      git('restore', '--source=HEAD', '--worktree', '--', edited);
      appendFileSync(wrongFile, '\n// wrong-path control\n');
      const result = runSync();
      assert.equal(readShared(options).differences, 1);
      return result;
    } finally {
      writeFileSync(wrongFile, wrongBytes);
      writeFileSync(editedFile, intendedBytes);
    }
  } });
  t.mock.method(console, 'log', line => logs.push(line));
  assert.throws(() => runPerformance(ctx), {
    code: 'ERR_ASSERTION',
    message: new RegExp(`^newest PR ${sample[0].number}: shared indexed the wrong edits`),
    actual: new Map([[wrong, 'M']]),
    expected: new Map([[edited, 'M']]),
  });
  assert.equal(planted, 1);
});

function plantInOverlay(options, change) {
  const stateDir = join(options.cwd, options.env.CODEGRAPH_DIR);
  const overlays = readdirSync(stateDir).filter(name => /^overlay-.+\.db$/.test(name));
  assert.equal(overlays.length, 1);
  const db = new DatabaseSync(join(stateDir, overlays[0]));
  try { return change(db); } finally { db.close(); }
}

test('c-r9 edit sample rejects a shared graph that lost one edge', t => {
  const fixture = performanceFixture(t, { editSizes: sampleShape.sizes });
  const { sample } = fixture;
  let removed;
  const { ctx, logs } = editSampleRun(fixture, { plant(sync, runSync, options) {
    const result = runSync();
    if (sync.name === 'shared' && !removed) {
      removed = plantInOverlay(options, db => {
        const edge = db.prepare(`SELECT e.rowid AS rowid, e.kind FROM edges e JOIN nodes n ON n.id = e.source
          WHERE n.file_path = ? AND e.kind = 'calls' ORDER BY e.rowid LIMIT 1`).get(sample[0].paths[0]);
        assert(edge, 'the sample edit must add a calls edge to the overlay');
        assert.equal(db.prepare('DELETE FROM edges WHERE rowid = ?').run(edge.rowid).changes, 1);
        return edge;
      });
    }
    return result;
  } });
  t.mock.method(console, 'log', line => logs.push(line));
  assert.throws(() => runPerformance(ctx), error => isCheckFailure(error, 'ROW_MISMATCH') && error.check === 'rows.payload' &&
    error.detail.table === 'edges' && error.message.startsWith(`newest PR ${sample[0].number}: shared vs fresh: `));
  assert(removed);
});

// Plants a fault in the shared overlay after the first timed shared sync. The
// harness checks a trial after both of its syncs, so a third sync means the
// planted graph passed those checks.
function plantAfterFirstSharedSync(context, change) {
  const accepted = new Error('the planted shared graph passed its trial checks');
  const planted = [];
  let later = 0;
  const observe = (program, args, options, flags) => {
    const shared = program === context.cli && args[0] === 'sync';
    if (!shared && !(program === context.stockCli && args[0] === 'sync')) return run(program, args, options, flags);
    if (planted.length && ++later > 1) throw accepted;
    const result = run(program, args, options, flags);
    if (shared && !planted.length) planted.push(plantInOverlay(options, change));
    return result;
  };
  return { observe, accepted, planted };
}

const removeOneEdge = file => db => {
  const edge = db.prepare(`SELECT e.rowid AS rowid, e.kind FROM edges e JOIN nodes n ON n.id = e.source
    WHERE n.file_path = ? ORDER BY e.rowid LIMIT 1`).get(file);
  assert(edge, `the overlay must hold an edge from ${file}`);
  assert.equal(db.prepare('DELETE FROM edges WHERE rowid = ?').run(edge.rowid).changes, 1);
  return edge;
};

// A vocabulary row for a name the graph still holds, under a segment a fresh
// index does not derive from it: the shape a stale shared vocabulary leaves.
const staleVocabulary = db => {
  assert(db.prepare("SELECT 1 FROM nodes WHERE name = 'fixture50'").get() === undefined, 'fixture50 must come from the base');
  assert.equal(db.prepare("INSERT INTO name_segment_vocab (segment, name) VALUES ('stalevocab', 'fixture50')").run().changes, 1);
  return 'stalevocab';
};

test('c-r9 synthetic timed trials compare the shared graph with a fresh index', t => {
  const { context, git } = performanceFixture(t);
  let edited;
  const { observe, accepted, planted } = plantAfterFirstSharedSync(context, db => {
    edited = git('diff', '--name-only');
    return removeOneEdge(edited)(db);
  });
  t.mock.method(console, 'log', () => {});
  assert.throws(() => runPerformance({ ...context, run: observe }), error => {
    if (error === accepted) return false;
    return isCheckFailure(error, 'ROW_MISMATCH') && error.check === 'rows.payload' && error.detail.table === 'edges' &&
      error.message.startsWith('newest 1 files: shared vs fresh: ');
  });
  assert.equal(planted.length, 1);
  assert.match(edited, /^prior-\d+\.ts$/);
});

test('c-r9 edit sample compares the shared search vocabulary with a fresh index', t => {
  const fixture = performanceFixture(t, { editSizes: sampleShape.sizes });
  const { context, sample } = fixture;
  const { observe, accepted, planted } = plantAfterFirstSharedSync(context, staleVocabulary);
  t.mock.method(console, 'log', () => {});
  assert.throws(() => runPerformance({ ...context, run: observe, selectedEdits: { newest: sample }, sampleShape }), error => {
    if (error === accepted) return false;
    return isCheckFailure(error, 'ROW_MISMATCH') && error.check === 'rows.search-index' &&
      error.detail.table === 'name_segment_vocab' && error.message.startsWith(`newest PR ${sample[0].number}: shared vs fresh: `);
  });
  assert.deepEqual(planted, ['stalevocab']);
});

test('c-r9 synthetic timed trials compare the shared search vocabulary with a fresh index', t => {
  const { context } = performanceFixture(t);
  const { observe, accepted, planted } = plantAfterFirstSharedSync(context, staleVocabulary);
  t.mock.method(console, 'log', () => {});
  assert.throws(() => runPerformance({ ...context, run: observe }), error => {
    if (error === accepted) return false;
    return isCheckFailure(error, 'ROW_MISMATCH') && error.check === 'rows.search-index' &&
      error.detail.table === 'name_segment_vocab' && error.message.startsWith('newest 1 files: shared vs fresh: ');
  });
  assert.deepEqual(planted, ['stalevocab']);
});

// A timer that reads whole multiples of `step` seconds cannot resolve a
// margin smaller than `step`; every sync below reads as `step`. A control
// that adds a whole stock median still sees that delay (a-F12).
const coarse = (result, step) => ({ ...result, seconds: Math.ceil(result.seconds / step) * step });
const coarseStep = 20;

test('c-r9 edit sample reports UNKNOWN when the timer cannot resolve the margin', t => {
  const fixture = performanceFixture(t, { editSizes: sampleShape.sizes });
  const { ctx, logs, syncs, finished } = editSampleRun(fixture, { plant(sync, runSync) {
    const result = runSync();
    if (sync.delay === null) assert(result.seconds < 0.9 * coarseStep, `a sync took ${result.seconds}s; the coarse timer needs a larger step`);
    return coarse(result, coarseStep);
  } });
  t.mock.method(console, 'log', line => logs.push(line));
  assert.throws(() => runPerformance(ctx), error => error !== finished && error.code === 'ERR_ASSERTION' &&
    error.message.startsWith('UNKNOWN: c-r9 newest all edits: '));
  assert(syncs.every(({ seconds }) => seconds === coarseStep), 'every sync, delayed or not, must read as one step');
});

test('c-r9 synthetic trials report UNKNOWN when the timer cannot resolve the margin', t => {
  const { context, git } = performanceFixture(t);
  const nextCase = new Error('the 1-file case finished its delay control');
  const observe = (program, args, options, flags) => {
    const delayed = program === 'sh' && args.at(-2) === context.cli && args.at(-1) === 'sync';
    if (!delayed && !([context.cli, context.stockCli].includes(program) && args[0] === 'sync')) return run(program, args, options, flags);
    if (git('diff', '--name-only').split('\n').filter(Boolean).length > 1) throw nextCase;
    const result = run(program, args, options, flags);
    if (!delayed) assert(result.seconds < 0.9 * coarseStep, `a sync took ${result.seconds}s; the coarse timer needs a larger step`);
    return coarse(result, coarseStep);
  };
  t.mock.method(console, 'log', () => {});
  assert.throws(() => runPerformance({ ...context, run: observe }), error => error !== nextCase && error.code === 'ERR_ASSERTION' &&
    error.message.startsWith('UNKNOWN: c-r9 newest 1: '));
});

function oldPinnedFixture(t) {
  const { context, git, paths } = performanceFixture(t);
  const { cli, stockCli, checkout: source, scratch, from: oldCommit, repo } = context;
  const { env } = context.arm('seal', true);
  const old = context.buildBase(oldCommit);
  const newPath = 'newest-only.ts';
  writeFileSync(join(source, newPath), 'import { fixture0 } from "./prior-00";\nexport function added() { return fixture0(); }\n');
  git('add', '--', newPath);
  const oldSeconds = Number(git('show', '-s', '--format=%ct', oldCommit));
  assert(oldSeconds > 0);
  const newDate = `@${oldSeconds + 2 * 86400} +0000`;
  run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'New base'],
    { cwd: source, env: { ...env, GIT_AUTHOR_DATE: newDate, GIT_COMMITTER_DATE: newDate } });
  const newCommit = git('rev-parse', 'HEAD');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Fixture endpoint');
  const to = git('rev-parse', 'HEAD');
  assert.equal(git('diff', '--name-status', oldCommit, newCommit), `A\t${newPath}`);

  const store = join(scratch, 'new-store');
  git('update-ref', 'refs/remotes/origin/main', newCommit);
  run(cli, ['base', 'build', '--repo', repo], { cwd: source, env: { ...env, CODEGRAPH_SHARED_DIR: store } });
  const repoDir = join(store, repo);
  const newGeneration = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
  const newDir = join(repoDir, 'bases', newGeneration);
  const newManifestPath = join(newDir, 'manifest.json');
  const manifestBytes = readFileSync(newManifestPath);
  const manifest = JSON.parse(manifestBytes);
  const database = join(newDir, 'codegraph.db');
  assert.equal(manifest.commit, newCommit);
  assert.notEqual(newGeneration, old.manifest.generation);
  assert.deepEqual(manifest.files.map(({ path }) => path).sort(), [...paths, newPath].sort());

  const oldRepoDir = join(old.store, repo);
  const releaseSha = 'a'.repeat(64);
  const receipt = (commit, generation) => JSON.stringify({ releaseSha, repo, commit, generation });
  const oldReceipt = receipt(oldCommit, old.manifest.generation);
  const newReceipt = receipt(newCommit, newGeneration);
  writeFileSync(join(oldRepoDir, 'sealed-receipt.json'), oldReceipt);
  writeFileSync(join(repoDir, 'sealed-receipt.json'), newReceipt);
  assert.equal(pinned[repo], undefined);
  pinned[repo] = [newCommit, to];
  t.after(() => { delete pinned[repo]; });

  const readStatus = target => JSON.parse(run(cli, ['status', '--json'], target).stdout.toString());
  const benchmark = async ({ allowTiming = true } = {}) => {
    const argv = process.argv;
    const sqliteTmp = process.env.SQLITE_TMPDIR;
    const firstPair = new Error('old-pinned completed the first timing pair');
    const initialized = [];
    const sampled = [];
    let checkout;
    process.argv = [...argv.slice(0, 2), '--fixture', 'full', '--performance', '--sync-generation', 'old-pinned',
      '--repo', source, '--from', newCommit, '--to', to, '--cli', cli, '--stock-cli', stockCli, '--scratch', scratch,
      '--sealed-store', store, '--sealed-old-store', old.store, '--sealed-release-sha', releaseSha];
    try {
      await assert.rejects(runHarness({
        loadPerformanceSample: () => undefined,
        fixture(runScratch) {
          checkout = join(runScratch, 'checkout');
          git('worktree', 'add', '--detach', checkout, newCommit);
          return { checkout, source, repo, commit: newCommit,
            git: (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: checkout, env })
              .stdout.toString().trimEnd() };
        },
        branch: 'main',
        isolatedEnv(runScratch, label) {
          return { ...env, CODEGRAPH_DIR: `.codegraph-${label}`, XDG_CONFIG_HOME: join(runScratch, `config-${label}`) };
        },
        configure(targetEnv, targetStore) {
          const config = join(targetEnv.XDG_CONFIG_HOME, 'codegraph');
          mkdirSync(config, { recursive: true });
          writeFileSync(join(config, 'shared.json'), JSON.stringify({
            store: targetStore, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
          }));
        },
        readStatus: (_program, target) => ({ status: readStatus(target) }),
        run(program, args, target, flags) {
          const sync = target.cwd === checkout && args[0] === 'sync' && [cli, stockCli].includes(program);
          assert(!sync || allowTiming, 'timed sync started before the newer generation was verified');
          const result = run(program, args, target, flags);
          if (program === cli && args[0] === 'init') initialized.push(target);
          if (sync) {
            sampled.push(program);
            // This test needs one real pair and does not judge its timing.
            if (sampled.length === 2) throw firstPair;
          }
          return result;
        },
      }), error => {
        if (error !== firstPair) throw error;
        return true;
      });
    } finally {
      process.argv = argv;
      if (sqliteTmp === undefined) delete process.env.SQLITE_TMPDIR;
      else process.env.SQLITE_TMPDIR = sqliteTmp;
    }
    assert.deepEqual(sampled, [cli, stockCli]);
    return { checkout, statuses: initialized.map(readStatus) };
  };
  const checkGenerations = ({ checkout, statuses }) => {
    assert.equal(statuses.length, 2, 'the timed checkout and a separate checkout must both initialize');
    const oldStatus = statuses.find(status => status.projectPath === checkout);
    const newStatus = statuses.find(status => status.projectPath !== checkout);
    assert(oldStatus && newStatus);
    assert.equal(oldStatus.store, newStatus.store);
    assert.equal(readFileSync(join(oldStatus.store, repo, 'newest'), 'utf8').trim(), newGeneration);
    for (const [status, generation, differences, fileCount] of [
      [oldStatus, old.manifest.generation, 1, paths.length],
      [newStatus, newGeneration, 0, paths.length + 1],
    ]) {
      assert.equal(status.mode, 'shared');
      assert.equal(status.state, 'ready');
      assert.equal(status.generation, generation);
      assert.equal(status.differences, differences);
      assert.equal(status.fileCount, fileCount);
    }
  };
  const checkSealedOld = () => {
    assert.equal(readFileSync(join(oldRepoDir, 'newest'), 'utf8').trim(), old.manifest.generation);
    assert.equal(readFileSync(join(oldRepoDir, 'sealed-receipt.json'), 'utf8'), oldReceipt);
    assert.deepEqual(readdirSync(join(oldRepoDir, 'bases')), [old.manifest.generation]);
  };
  return { benchmark, checkGenerations, checkSealedOld, database, newManifestPath, manifestBytes, repoDir, newReceipt };
}

test('old-pinned preflight rejects a published newer generation with a missing database', async t => {
  const { benchmark, checkGenerations, database, newManifestPath, manifestBytes, repoDir, newReceipt } = oldPinnedFixture(t);
  const backup = `${database}.saved`;
  renameSync(database, backup);
  try {
    assert(!existsSync(database));
    assert.deepEqual(readFileSync(newManifestPath), manifestBytes);
    assert.equal(readFileSync(join(repoDir, 'sealed-receipt.json'), 'utf8'), newReceipt);
    await assert.rejects(() => benchmark({ allowTiming: false }), /(?:ENOENT|missing|not found)[^\n]*codegraph\.db/i);
  } finally {
    renameSync(backup, database);
  }
  checkGenerations(await benchmark());
});

test('old-pinned preflight is repeatable with the same sealed input stores', async t => {
  const { benchmark, checkGenerations, checkSealedOld } = oldPinnedFixture(t);
  const first = await benchmark();
  const second = await benchmark();
  assert.notEqual(first.checkout, second.checkout);
  checkGenerations(first);
  checkGenerations(second);
  checkSealedOld();
});
