import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { run } from './command.mjs';
import { runPerformance } from './performance.mjs';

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
  try {
    runPerformance({ ...context, run: observe });
  } catch (error) {
    // The full-tree speed threshold can fail on this sparse fixture with correct trial wiring.
    const medianFailure = /^newest (?:1|10|30|1 file over 100 differences): c-r9: shared median [\d.e+-]+s exceeds stock [\d.e+-]+s$/;
    timingFailures = error.message.split('\n');
    if (error.code !== 'ERR_ASSERTION' || !timingFailures.every(line => medianFailure.test(line))) throw error;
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
  assert(sourceChangeCounts.slice(trials[0].sync, trials.at(-1).sync + 1).every(count => count >= 100),
    'trial cleanup removed the 100 prior edits');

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
  const failure = timingFailures.filter(line => line.startsWith(`${label}: `));
  if (sharedMedian <= stockMedian) {
    assert.deepEqual(reports, [times, { stockMedian, sharedMedian }]);
    assert.deepEqual(failure, []);
  } else {
    assert.deepEqual(reports, [times]);
    assert.deepEqual(failure, [`${label}: c-r9: shared median ${sharedMedian}s exceeds stock ${stockMedian}s`]);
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
