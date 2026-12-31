import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { isCheckFailure } from './check-failure.mjs';
import { run } from './command.mjs';
import { pinned } from './fixtures.mjs';
import { openLegacyIndex } from './legacy-index.mjs';
import { runPerformance } from './performance.mjs';
import { runHarness } from './run.mjs';

const require = createRequire(import.meta.url);
const fileRows = (db, schema) => new Map(db.prepare(`SELECT path, content_hash FROM ${schema}.files`).all()
  .map(({ path, content_hash }) => [path, content_hash]));
const hashFile = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const median = times => [...times].sort((a, b) => a - b)[2];

function performanceFixture(t) {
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
  const originalHashes = new Map(paths.map(path => [path, hashFile(join(checkout, path))]));
  const store = join(scratch, 'store');
  const config = join(env.XDG_CONFIG_HOME, 'codegraph');
  const sharedConfig = join(config, 'shared.json');
  mkdirSync(config, { recursive: true });
  writeFileSync(sharedConfig, JSON.stringify({
    store, repositories: [{ repo, defaultBranch: 'main', sourceClone: checkout }],
  }));
  let base;
  const buildBase = commit => {
    assert.equal(commit, from);
    run(cli, ['base', 'build', '--repo', repo], { cwd: checkout, env: { ...env, CODEGRAPH_SHARED_CONFIG: sharedConfig } });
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
    ...(sharedStore ? { CODEGRAPH_SHARED_CONFIG: sharedConfig } : {}),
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
      const db = openLegacyIndex(DatabaseConnection, join(stateDir, 'codegraph.db'));
      try { return fileRows(db, 'main'); } finally { db.close(); }
    }
    const overlays = readdirSync(stateDir).filter(name => /^overlay-.+\.db$/.test(name));
    assert.equal(overlays.length, 1);
    const connection = DatabaseConnection.openShared(join(stateDir, overlays[0]), base.database);
    try { return fileRows(connection.getDb(), 'temp'); } finally { connection.close(); }
  };
  const context = {
    run, cli, stockCli, DatabaseConnection, checkout, scratch, from, repo, arm, buildBase, readShared,
    setRevision: commit => {
      assert.equal(commit, from);
      git('restore', '--source=HEAD', '--worktree', '--', '.');
    },
    measureFirst: false, syncGeneration: 'newest',
  };
  return { context, git, indexedFiles, originalHashes, paths, trialPath };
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
  for (const { name, delay, seconds } of delayed) {
    assert.equal(delay, name === 'shared' ? Number(stockMedian.toFixed(6)) : null);
    if (delay !== null) assert(seconds >= delay, 'the command timer did not see the added delay');
  }
  const control = samples(delayed);
  assert.deepEqual(caseReports(`c-r9 ${label} measured delay control: `), [{ delaySeconds: stockMedian, ...control }]);
  assert(logs.includes(`c-r9 ${label}: measured added-stock-median control rejected`));
  assert(median(control.shared) > median(control.stock), 'the added-stock-median control must exceed the stock median');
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
  const observeNewestInit = (observer, init, target) => {
    const { store: targetStore } = JSON.parse(readFileSync(target.env.CODEGRAPH_SHARED_CONFIG, 'utf8'));
    const pointer = join(targetStore, repo, 'newest');
    observer.before?.(join(targetStore, repo));
    observer.newestBefore = readFileSync(pointer);
    try {
      return init();
    } finally {
      observer.newestAfter = readFileSync(pointer);
      try { observer.status = readStatus(target); } catch (error) { observer.status = { error }; }
    }
  };
  // `newestInit` observes the newer checkout's init: `before(repoDir)` runs first with the store's
  // repository directory, then the observer records `newest` around init and the status init left.
  const benchmark = async ({ allowTiming = true, newestInit } = {}) => {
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
          return { ...env, CODEGRAPH_DIR: `.codegraph-${label}`, XDG_CONFIG_HOME: join(runScratch, `config-${label}`),
            CODEGRAPH_SHARED_CONFIG: undefined };
        },
        configure(targetEnv, targetStore) {
          const config = join(targetEnv.XDG_CONFIG_HOME, 'codegraph');
          mkdirSync(config, { recursive: true });
          targetEnv.CODEGRAPH_SHARED_CONFIG = join(config, 'shared.json');
          writeFileSync(targetEnv.CODEGRAPH_SHARED_CONFIG, JSON.stringify({
            store: targetStore, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
          }));
        },
        readStatus: (_program, target) => ({ status: readStatus(target) }),
        run(program, args, target, flags) {
          const sync = target.cwd === checkout && args[0] === 'sync' && [cli, stockCli].includes(program);
          assert(!sync || allowTiming, 'timed sync started before the newer generation was verified');
          const observed = newestInit && program === cli && args[0] === 'init' && target.cwd !== checkout;
          const result = observed ? observeNewestInit(newestInit, () => run(program, args, target, flags), target)
            : run(program, args, target, flags);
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
  return { benchmark, checkGenerations, checkSealedOld, database, newManifestPath, manifestBytes, repoDir, newReceipt,
    oldGeneration: old.manifest.generation, newGeneration };
}

// Architect ruling 205: `init` with no `--base` falls back from a `newest` generation with no
// database to the newest usable one, and reports `base-missing` only when none is usable.
test('old-pinned preflight rejects a published newer generation with a missing database', async t => {
  const { benchmark, checkGenerations, database, newManifestPath, manifestBytes, repoDir, newReceipt, oldGeneration,
    newGeneration } = oldPinnedFixture(t);
  const backup = `${database}.saved`;
  renameSync(database, backup);
  // A withdrawal mark leaves the older generation unusable, so the newer checkout has no base to use.
  const newestInit = {
    before(targetRepoDir) {
      mkdirSync(join(targetRepoDir, 'withdrawn'), { recursive: true });
      writeFileSync(join(targetRepoDir, 'withdrawn', oldGeneration), '');
    },
  };
  try {
    assert(!existsSync(database));
    assert.deepEqual(readFileSync(newManifestPath), manifestBytes);
    assert.equal(readFileSync(join(repoDir, 'sealed-receipt.json'), 'utf8'), newReceipt);
    // The checkout state of spec v32 line 345, in the CLI's `<state>: <detail>` form, for the generation `newest` names.
    await assert.rejects(() => benchmark({ allowTiming: false, newestInit }),
      new RegExp(`\\bbase-missing: [^\\n]*\\b${newGeneration}\\b`));
    assert(newestInit.newestBefore, 'UNKNOWN: the newer checkout never ran init');
    assert.equal(newestInit.newestBefore.toString(), `${newGeneration}\n`);
    assert.deepEqual(newestInit.newestAfter, newestInit.newestBefore);
    assert.equal(newestInit.status.state, 'base-missing');
  } finally {
    renameSync(backup, database);
  }
  checkGenerations(await benchmark());
});

test('old-pinned preflight rejects a newer checkout that init moved to the older generation', async t => {
  const { benchmark, database, oldGeneration, newGeneration } = oldPinnedFixture(t);
  renameSync(database, `${database}.saved`);
  const newestInit = {};
  await assert.rejects(() => benchmark({ allowTiming: false, newestInit }),
    /newer checkout did not open the published generation/);
  // The newer checkout's init used the older usable generation and left `newest` as it was.
  assert(newestInit.newestBefore, 'UNKNOWN: the newer checkout never ran init');
  assert.equal(newestInit.newestBefore.toString(), `${newGeneration}\n`);
  assert.deepEqual(newestInit.newestAfter, newestInit.newestBefore);
  assert.equal(newestInit.status.state, 'ready');
  assert.equal(newestInit.status.generation, oldGeneration);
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
