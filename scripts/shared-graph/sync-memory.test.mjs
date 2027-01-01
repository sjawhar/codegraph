// Runbook row C26: every shared sync the acceptance harness runs must finish at
// Node's default heap. A shared sync or init that ends by a signal, or whose
// stderr holds V8's heap-exhaustion text, is FAIL SYNC_ABORTED
// (acceptance.shared-sync-finish), never UNKNOWN or ERROR, and the harness records
// the peak RSS of each one. Each test drives a real harness path with a fake
// candidate CLI: a shell script that runs the release CLI, except for the one
// command it replaces.
//
// CODEGRAPH_TEST_CLI names the release executable and CODEGRAPH_TEST_STOCK_CLI
// unmodified stock 1.6.7. The c-r3 case needs strace on PATH or C_R3_STRACE.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isCheckFailure } from './check-failure.mjs';
import { run } from './command.mjs';
import { runPerformance } from './performance.mjs';
import { processIoMeter } from './write-meter.mjs';

const require = createRequire(import.meta.url);
const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));
const MiB = 1024 * 1024;
const HELD_BYTES = 200 * MiB;
const init = ['init', '--yes', '--local-only'];
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

// The last lines V8 printed in the c-r6 Job before the sync aborted.
const V8_FATAL = [
  '<--- Last few GCs --->',
  '[738:0x13b3f000]  1850741 ms: Mark-Compact 3901.8 (4129.5) -> 3876.1 (4100.9) MB, pooled: 18 MB, 1406.00 / 0.00 ms',
  '<--- JS stacktrace --->',
  'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory',
];

function releaseClis() {
  assert(process.env.CODEGRAPH_TEST_CLI && process.env.CODEGRAPH_TEST_STOCK_CLI,
    'provide paths to the candidate and unmodified stock 1.6.7 executables');
  const cli = realpathSync(process.env.CODEGRAPH_TEST_CLI);
  const stockCli = realpathSync(process.env.CODEGRAPH_TEST_STOCK_CLI);
  assert.notEqual(cli, stockCli);
  return { cli, stockCli, dist: join(dirname(dirname(cli)), 'lib', 'dist') };
}

function scratchDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The fake decides shared or standalone the way the CLI does: by the shared
// configuration file under XDG_CONFIG_HOME (or HOME/.config).
const actions = {
  abort: [
    `printf '%s\\n' ${V8_FATAL.map(quote).join(' ')} >&2`,
    'ulimit -c 0',
    'kill -ABRT $$',
    'exit 99',
  ].join('; '),
  // A launcher that runs Node without exec reports the abort as exit status 134.
  abortExit: `printf '%s\\n' ${V8_FATAL.map(quote).join(' ')} >&2; exit 134`,
  // A child holds 200 MiB of touched pages and exits; then the real command runs.
  hold: `${quote(process.execPath)} -e ${quote('const b = Buffer.alloc(Number(process.argv[1]), 1); if (b[b.length - 1] !== 1) process.exit(1)')} ${HELD_BYTES} || exit 97`,
  stop: 'echo "fake CLI: stop after the measured stage" >&2; exit 3',
};

function fakeCli(dir, release, { sharedSync, sharedInit, standaloneInit } = {}) {
  const file = join(dir, 'fake-codegraph');
  const act = name => name ? actions[name] : ':';
  writeFileSync(file, [
    '#!/bin/sh',
    'if [ -f "${XDG_CONFIG_HOME:-$HOME/.config}/codegraph/shared.json" ]; then arm=shared; else arm=standalone; fi',
    'case "$arm:$1" in',
    `  shared:sync) ${act(sharedSync)} ;;`,
    `  shared:init) ${act(sharedInit)} ;;`,
    `  standalone:init) ${act(standaloneInit)} ;;`,
    'esac',
    `exec ${quote(release)} "$@"`,
    '',
  ].join('\n'), { mode: 0o700 });
  return file;
}

// Runs one per-check part of the harness on the public fixture with the fake CLI.
function runPart(t, part, fake, dist) {
  const scratch = scratchDir(t, `sync-memory-${part}-`);
  const result = spawnSync(process.execPath, [harness, '--cli', fake, '--dist', dist, '--scratch', scratch, '--part', part],
    { encoding: 'utf8', maxBuffer: 64 * MiB });
  assert.ifError(result.error);
  const [runScratch] = readdirSync(scratch).filter(name => name.startsWith('codegraph-shared-'));
  assert(runScratch, `the harness made no scratch directory:\n${result.stderr}`);
  const ledger = JSON.parse(readFileSync(join(scratch, runScratch, `${part}-stages.json`), 'utf8'));
  const failure = /^Harness check failure: (.*)$/m.exec(result.stderr)?.[1];
  return { ...result, stages: ledger.stages, failure: failure && JSON.parse(failure) };
}

const stageNamed = (stages, name) => stages.find(stage => stage.name === name);
const describeStage = stage => JSON.stringify(stage);

function expectAbortedStage(part, result, name, subject) {
  const stage = stageNamed(result.stages, name);
  assert.equal(stage?.status, 'FAIL', `${part} stage ${name} must fail: ${describeStage(stage)}\n${result.stderr.slice(-3000)}`);
  assert.equal(stage.code, 'SYNC_ABORTED', describeStage(stage));
  assert.equal(stage.check, 'acceptance.shared-sync-finish', describeStage(stage));
  assert.equal(result.status, 1, `a check failure exits 1:\n${result.stderr.slice(-3000)}`);
  assert.deepEqual(result.failure, { code: 'SYNC_ABORTED', check: 'acceptance.shared-sync-finish', detail: { subject } });
  const later = result.stages.slice(result.stages.indexOf(stage) + 1);
  assert(later.length > 0);
  for (const next of later) {
    assert.deepEqual(next, { name: next.name, status: 'UNKNOWN', reason: `not run: ${name} did not pass` });
  }
  const measured = stage.peakRss?.find(entry => entry.shared && entry.signal === 'SIGABRT');
  assert(measured && measured.maxRssBytes > 0, `the aborted run has no peak RSS in the stage record: ${describeStage(stage)}`);
}

for (const part of ['read-timing', 'c-r2']) {
  test(`${part} reports a shared sync that exhausts the heap as FAIL SYNC_ABORTED at the overlay stage`, t => {
    const { cli, dist } = releaseClis();
    const fake = fakeCli(scratchDir(t, 'sync-memory-fake-'), cli, { sharedSync: 'abort' });
    expectAbortedStage(part, runPart(t, part, fake, dist), 'overlay', 'sync in arm shared at stage overlay');
  });
}

test('read-timing reports a shared sync whose launcher exits 134 after V8 heap exhaustion as FAIL SYNC_ABORTED', t => {
  const { cli, dist } = releaseClis();
  const fake = fakeCli(scratchDir(t, 'sync-memory-fake-'), cli, { sharedSync: 'abortExit' });
  const result = runPart(t, 'read-timing', fake, dist);
  const stage = stageNamed(result.stages, 'overlay');
  assert.equal(stage?.status, 'FAIL', `read-timing stage overlay must fail: ${describeStage(stage)}\n${result.stderr.slice(-3000)}`);
  assert.equal(stage.code, 'SYNC_ABORTED', describeStage(stage));
  assert.deepEqual(result.failure,
    { code: 'SYNC_ABORTED', check: 'acceptance.shared-sync-finish', detail: { subject: 'sync in arm shared at stage overlay' } });
});

test('allocation reports a shared init that exhausts the heap as FAIL SYNC_ABORTED at the unchanged stage', t => {
  const { cli, dist } = releaseClis();
  const fake = fakeCli(scratchDir(t, 'sync-memory-fake-'), cli, { sharedInit: 'abort' });
  expectAbortedStage('allocation', runPart(t, 'allocation', fake, dist), 'unchanged', 'init in arm unchanged at stage unchanged');
});

test('read-timing records the peak RSS of the shared sync in the overlay stage record', t => {
  const { cli, dist } = releaseClis();
  // The fresh oracle stops the part once the overlay stage has passed.
  const fake = fakeCli(scratchDir(t, 'sync-memory-fake-'), cli, { sharedSync: 'hold', standaloneInit: 'stop' });
  const result = runPart(t, 'read-timing', fake, dist);
  const overlay = stageNamed(result.stages, 'overlay');
  assert.equal(overlay?.status, 'PASS', `${describeStage(overlay)}\n${result.stderr.slice(-3000)}`);
  assert.equal(stageNamed(result.stages, 'fresh-a')?.status, 'ERROR', 'the planted stop did not end the part after the overlay');
  const sync = overlay.peakRss?.find(entry => entry.command === 'sync' && entry.shared);
  assert(sync, `the overlay stage recorded no peak RSS for the shared sync: ${describeStage(overlay)}`);
  assert.equal(sync.exit, 0);
  assert.equal(sync.signal, null);
  assert(sync.maxRssBytes >= HELD_BYTES, `peak RSS ${sync.maxRssBytes} is below the ${HELD_BYTES} bytes a child held`);
  assert(Number.isSafeInteger(sync.heapLimitBytes) && sync.heapLimitBytes > 0, `no heap limit: ${JSON.stringify(sync)}`);
  assert.match(result.stdout, /^peak-rss \{.*"command":"sync".*\}$/m, 'the log has no peak RSS line for the sync');
});

// A c-r9 fixture: a pinned base of 101 files, one side commit that the sampled
// edit reverses onto it, and the real release and stock CLIs.
function performanceContext(t, fakeOptions) {
  const { cli: release, stockCli, dist } = releaseClis();
  const { DatabaseConnection } = require(join(dist, 'db', 'index.js'));
  const { compareSnapshot } = require(join(dist, 'shared', 'snapshot.js'));
  const scratch = scratchDir(t, 'sync-memory-performance-');
  const cli = fakeOptions === 'missing' ? join(scratch, 'missing-codegraph') : fakeCli(scratch, release, fakeOptions);
  const checkout = join(scratch, 'checkout');
  mkdirSync(checkout);
  const env = {
    PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, XDG_CONFIG_HOME: join(scratch, 'config'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
    CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CI: '1', NO_COLOR: '1',
  };
  const gitRun = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: checkout, env });
  const git = (...args) => gitRun(...args).stdout.toString().trimEnd();
  const commit = message => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
  const repo = 'example.invalid/fixtures/sync-memory';
  git('init', '-q', '--initial-branch=main');
  git('remote', 'add', 'origin', `https://${repo}.git`);
  writeFileSync(join(checkout, '.git', 'info', 'exclude'), '/.codegraph-*/\n');
  const paths = Array.from({ length: 101 }, (_, i) => `file-${String(i).padStart(3, '0')}.ts`);
  paths.forEach((path, i) => writeFileSync(join(checkout, path), `export function fixture${i}() { return ${i}; }\n`));
  git('add', '--', ...paths);
  commit('Sync memory fixture');
  const from = git('rev-parse', 'HEAD');
  const edited = paths[0];
  writeFileSync(join(checkout, edited), 'export function fixture0() { return 1000; }\n');
  git('add', '--', edited);
  commit('Sampled edit parent');
  const parent = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/heads/sampled-parent', parent);
  git('reset', '-q', '--hard', from);
  const store = join(scratch, 'store');
  const config = join(env.XDG_CONFIG_HOME, 'codegraph');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, defaultBranch: 'main', sourceClone: checkout }],
  }));
  let base;
  const buildBase = revision => {
    assert.equal(revision, from);
    run(release, ['base', 'build', '--repo', repo], { cwd: checkout, env });
    const repoDir = join(store, repo);
    const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
    const dir = join(repoDir, 'bases', generation);
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    base = { store, repoDir, dir, database: join(dir, 'codegraph.db'), manifest };
    return base;
  };
  const arm = (label, sharedStore) => ({ cwd: checkout, env: {
    ...env, CODEGRAPH_DIR: `.codegraph-${label}`,
    XDG_CONFIG_HOME: sharedStore ? env.XDG_CONFIG_HOME : join(scratch, `config-${label}`),
  } });
  const readShared = target => {
    const status = JSON.parse(run(release, ['status', '--json'], target).stdout.toString());
    assert.equal(status.mode, 'shared');
    assert.equal(status.state, 'ready');
    return status;
  };
  const edit = { number: 7, parent, pullRequestPaths: [edited], paths: [edited], differences: [[edited, 'M']] };
  const context = {
    run, cli, stockCli, dist, DatabaseConnection, compareSnapshot, checkout, scratch, from, repo, arm, buildBase, readShared,
    git, blob: oid => gitRun('cat-file', 'blob', oid).stdout,
    compareCli: () => assert.fail('the newest generation needs no age witness'),
    setRevision: revision => {
      assert.equal(revision, from);
      git('restore', '--staged', '--worktree', '--source=HEAD', '--', '.');
      assert.equal(git('rev-parse', 'HEAD'), from);
    },
    measureFirst: false, syncGeneration: 'newest',
  };
  return { context, edit };
}

function capture(t) {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(String(line)));
  return lines;
}

const decisions = lines => lines.filter(line => line.startsWith('performance decision '))
  .map(line => JSON.parse(line.slice('performance decision '.length)));

function expectAborted(action, subject) {
  let error;
  try { action(); } catch (caught) { error = caught; }
  assert(error, 'the harness returned after the shared sync aborted');
  assert(isCheckFailure(error) && error.code === 'SYNC_ABORTED' && error.check === 'acceptance.shared-sync-finish',
    `expected CheckFailure SYNC_ABORTED from acceptance.shared-sync-finish; got ${error?.name}: ${error?.message?.slice(0, 600)}`);
  assert.deepEqual(error.detail, { subject });
}

test('c-r9 reports a sampled-edit shared sync that exhausts the heap as FAIL SYNC_ABORTED', t => {
  const { context, edit } = performanceContext(t, { sharedSync: 'abort' });
  capture(t);
  expectAborted(() => runPerformance({ ...context, selectedEdits: { newest: [edit] } }),
    'sync in arm performance-newest-shared at newest PR 7 trial 1');
});

test('c-r9 reports a generated-edit shared sync that exhausts the heap as FAIL SYNC_ABORTED', t => {
  const { context } = performanceContext(t, { sharedSync: 'abort' });
  capture(t);
  expectAborted(() => runPerformance(context), 'sync in arm performance-newest-shared at newest 1 trial 1');
});

test('measure-first reports a profiled shared sync that exhausts the heap as FAIL SYNC_ABORTED', t => {
  const { context } = performanceContext(t, { sharedSync: 'abort' });
  capture(t);
  expectAborted(() => runPerformance({ ...context, measureFirst: true }),
    'sync in arm performance-newest-shared at newest-1-shared');
});

test('c-r9 records the peak RSS of each timed sync of both arms in the edit decision', t => {
  const { context, edit } = performanceContext(t, { sharedSync: 'hold' });
  const lines = capture(t);
  // One sampled edit is too few for the overall median: the part stops after the edit's decision.
  assert.throws(() => runPerformance({ ...context, selectedEdits: { newest: [edit] } }),
    /UNKNOWN: c-r9 timing sample count differs/);
  const decision = decisions(lines).find(entry => entry.number === edit.number);
  assert(decision, `no decision for PR ${edit.number}:\n${lines.join('\n').slice(-3000)}`);
  const timed = arm => (decision.peakRss ?? []).filter(entry => entry.command === 'sync' && entry.arm === arm);
  const shared = timed('performance-newest-shared');
  const stock = timed('performance-newest-stock');
  assert.equal(shared.length, 5, `the decision lacks the five shared syncs' peak RSS: ${JSON.stringify(decision)}`);
  assert.equal(stock.length, 5, `the decision lacks the five stock syncs' peak RSS: ${JSON.stringify(decision)}`);
  for (const entry of shared) {
    assert(entry.shared && entry.maxRssBytes >= HELD_BYTES, `shared peak RSS below the held ${HELD_BYTES} bytes: ${JSON.stringify(entry)}`);
    assert(Number.isSafeInteger(entry.heapLimitBytes) && entry.heapLimitBytes > 0, JSON.stringify(entry));
  }
  for (const entry of stock) assert(!entry.shared && entry.maxRssBytes > 0, JSON.stringify(entry));
  assert.deepEqual(shared.map(({ at }) => at), [1, 2, 3, 4, 5].map(trial => `newest PR 7 trial ${trial}`));
});

test('measure-first records the peak RSS of the profiled shared sync in its decision', t => {
  const { context } = performanceContext(t, { sharedSync: 'hold' });
  const lines = capture(t);
  runPerformance({ ...context, measureFirst: true });
  const decision = decisions(lines).find(entry => entry.kind === '1-file');
  assert(decision, `no 1-file decision:\n${lines.join('\n').slice(-3000)}`);
  const profiled = (decision.peakRss ?? []).filter(entry => entry.command === 'sync' && entry.at === 'newest-1-shared');
  assert.equal(profiled.length, 1, `the 1-file decision lacks the profiled shared sync: ${JSON.stringify(decision)}`);
  assert(profiled[0].shared && profiled[0].maxRssBytes >= HELD_BYTES, JSON.stringify(profiled[0]));
});

test('a harness sync whose candidate binary is missing stays UNKNOWN, not a check failure', t => {
  const { context } = performanceContext(t, 'missing');
  capture(t);
  let error;
  try { runPerformance(context); } catch (caught) { error = caught; }
  assert(error, 'the harness returned without its candidate binary');
  assert(!isCheckFailure(error), `a missing binary is not a check failure: ${error.message}`);
  assert.match(error.message, /^UNKNOWN: /, `a missing binary must read UNKNOWN: ${error.message}`);
  assert.match(error.message, /missing-codegraph/);
});

test('c-r3 reports a traced shared init that exhausts the heap as FAIL SYNC_ABORTED', t => {
  const strace = process.env.C_R3_STRACE || spawnSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' }).stdout.trim();
  assert(strace, 'the c-r3 meter needs strace: put it on PATH or set C_R3_STRACE');
  const scratch = scratchDir(t, 'sync-memory-c-r3-');
  // This init never reaches a real CLI, so no release is needed.
  const fake = fakeCli(scratch, '/nonexistent-release', { sharedInit: 'abort' });
  const config = join(scratch, 'config', 'codegraph');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'shared.json'), '{}');
  const parse = join(scratch, 'sealed-thirty.parse');
  writeFileSync(parse, '');
  const meter = processIoMeter({ strace, scratch, run, env: { PATH: process.env.PATH }, log() {} });
  const target = { cwd: scratch, env: { PATH: process.env.PATH, HOME: scratch, XDG_CONFIG_HOME: join(scratch, 'config'),
    CODEGRAPH_DIR: '.codegraph-sealed-thirty', CODEGRAPH_TRACE_PARSE: parse } };
  expectAborted(() => meter.measure('sealed-thirty', fake, init, target, { deadline: 600 }), 'init in arm sealed-thirty at c-r3 sealed-thirty');
});
