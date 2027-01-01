// Self-checks of check-repair.mjs on a scripted CLI. Each case plants the fault a
// class check exists to find in a stand-in for the product, runs the driver as a
// person would, and requires the driver to name that fault; a twin without the
// fault must pass, so the driver could have passed.
//
//   node --test scripts/shared-graph/check-repair.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dyingCli } from './dying-cli.mjs';

const driver = fileURLToPath(new URL('./check-repair.mjs', import.meta.url));
const cells = [];
const cell = () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'check-repair-test-'));
  cells.push(dir);
  return dir;
};
after(() => {
  if (process.env.CHECK_TOOLS_KEEP !== '1') {
    for (const dir of cells) {
      spawnSync('chmod', ['-R', 'u+rwX', dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// A stand-in CLI. It indexes the readable files of its checkout into
// .codegraph/stub-index.json (stub-shared.json when it finds a shared.json
// naming a repository) and answers `query <name> --json` from that file.
// `sync` meets an unreadable file the way `mode` says:
//   stale        refuses, and keeps the old index readable (the STALE_READ defect)
//   correct      refuses, and removes the index, so no read answers
//   silent       succeeds and drops the file (the missing refusal)
//   no-recovery  refuses as `correct` does, then refuses every later sync
//   garbled      as `correct`, but `query` prints text that is not JSON
// `base build` succeeds only in the class B fixture (a source with staleAnchor),
// so the driver's other fixtures stop early as UNKNOWN.
// `config` says how `status --json` finds shared.json:
//   opt-in    only CODEGRAPH_SHARED_CONFIG, shared only where it is set (plan v22)
//   fallback  CODEGRAPH_SHARED_CONFIG, else $XDG_CONFIG_HOME/codegraph/shared.json
//   xdg       $XDG_CONFIG_HOME/codegraph/shared.json always (the engine before s1 CLI 1)
function stubCli({ mode = 'correct', config = 'opt-in' } = {}) {
  const dir = cell();
  const cli = join(dir, 'codegraph');
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const mode = ${JSON.stringify(mode)};
const config = ${JSON.stringify(config)};
const args = process.argv.slice(2);
const cwd = process.cwd();
const broken = path.join(cwd, '.codegraph', 'stub-broken');
function scan() {
  const names = [];
  const unreadable = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name.startsWith('.codegraph')) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(file); continue; }
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch (error) { unreadable.push(path.relative(cwd, file)); continue; }
      for (const [, name] of text.matchAll(/function (\\w+)/g)) names.push(name);
    }
  };
  walk(cwd);
  return { names, unreadable };
}
const write = (names) => {
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.writeFileSync(index, JSON.stringify(names));
};
function sharedConfigPath() {
  const xdg = path.join(process.env.XDG_CONFIG_HOME || '/nonexistent', 'codegraph', 'shared.json');
  if (config === 'xdg') return xdg;
  if (process.env.CODEGRAPH_SHARED_CONFIG) return process.env.CODEGRAPH_SHARED_CONFIG;
  return config === 'fallback' && process.env.CODEGRAPH_SHARED_CONFIG === undefined ? xdg : null;
}
function shared() {
  const file = sharedConfigPath();
  if (file === null || !fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')).repositories[0].repo;
}
// A read in shared mode uses the shared index, else the checkout's own.
const index = path.join(cwd, '.codegraph', shared() ? 'stub-shared.json' : 'stub-index.json');
const [command, subcommand] = args;
if (command === 'base' && subcommand === 'build') {
  if (!scan().names.includes('staleAnchor')) { console.error('stub: not the class B fixture'); process.exit(1); }
  process.exit(0);
}
if (command === 'init') { write(scan().names); process.exit(0); }
if (command === 'sync') {
  if (fs.existsSync(broken)) process.exit(1);
  const { names, unreadable } = scan();
  if (unreadable.length === 0) { write(names); process.exit(0); }
  if (mode === 'silent') { write(names); process.exit(0); }
  if (mode !== 'stale') fs.rmSync(index, { force: true });
  if (mode === 'no-recovery') fs.writeFileSync(broken, '');
  console.error('stub: cannot read ' + unreadable.join(', '));
  process.exit(1);
}
if (command === 'status') {
  const repo = shared();
  console.log(JSON.stringify(repo ? { initialized: false, mode: 'shared', repo, state: 'base-missing' } : { initialized: fs.existsSync(index) }));
  process.exit(0);
}
if (command === 'query') {
  if (!fs.existsSync(index)) { console.error('stub: not indexed'); process.exit(1); }
  if (mode === 'garbled') { console.log('not json'); process.exit(0); }
  const names = JSON.parse(fs.readFileSync(index, 'utf8')).filter((name) => name === subcommand);
  console.log(JSON.stringify(names.map((name) => ({ node: { name } })), null, 2));
  process.exit(0);
}
console.error('stub: unsupported ' + args.join(' '));
process.exit(64);
`);
  chmodSync(cli, 0o755);
  return cli;
}

// The driver prints one pretty JSON object per case.
function driverRun(cls, cli, { caseName, env, source } = {}) {
  const scratch = join(cell(), 'scratch');
  const run = spawnSync(process.execPath, [driver, '--class', cls, '--cli', cli, '--scratch', scratch,
    ...(caseName ? ['--case', caseName] : []), ...(source ? ['--source', source] : [])],
  { encoding: 'utf8', timeout: 300_000, env: { ...process.env, ...env } });
  assert.equal(run.error, undefined);
  const results = run.stdout.split(/\n(?=\{)/).filter((chunk) => chunk.trim()).map((chunk) => JSON.parse(chunk));
  return { status: run.status, results, stderr: run.stderr, byCase: Object.fromEntries(results.map((entry) => [entry.case, entry])) };
}

const nonRoot = process.getuid?.() !== 0;

test('--class B without --case runs both unreadable-source cases and names a planted stale read', { skip: !nonRoot && 'mode 000 needs a non-root identity' }, () => {
  const planted = driverRun('B', stubCli({ mode: 'stale' }));
  const twin = driverRun('B', stubCli({ mode: 'correct' }));
  for (const name of ['symlink-loop', 'mode-000']) {
    const result = planted.byCase[name];
    assert.equal(result?.result, 'fail', `${name} did not run or did not fail: ${JSON.stringify(result ?? Object.keys(planted.byCase))}`);
    assert.equal(result.code, 'STALE_READ');
    assert.equal(result.detail.subject, name);
    assert.equal(twin.byCase[name]?.result, 'pass', `twin ${name}: ${JSON.stringify(twin.byCase[name])}`);
  }
});

test('each class default runs every case runCase handles, except a census', async () => {
  const { DEFAULT_CASES, runCaseGroups, uncoveredDefaults } = await import('./check-repair.mjs');
  const groups = runCaseGroups();
  assert(groups.length > 0, 'read no case label from runCase');
  for (const { labels } of groups) for (const label of labels) assert(label[0] in DEFAULT_CASES, `${label} names no class`);
  assert.deepEqual(uncoveredDefaults(), []);
});

test('the class A default runs every case of the input-controls table', async () => {
  const { DEFAULT_CASES } = await import('./check-repair.mjs');
  const inputControls = await import('./input-controls.mjs');
  const names = inputControls.INPUT_CONTROL_CASES;
  assert(Array.isArray(names) && names.length > 0, 'input-controls.mjs exports no case table (INPUT_CONTROL_CASES)');
  assert.deepEqual(names.filter((name) => !DEFAULT_CASES.A.includes(name)), []);
});

test('the default self-check names a planted case, follows an alias and excepts a census', async () => {
  const { DEFAULT_CASES, runCaseGroups, uncoveredDefaults } = await import('./check-repair.mjs');
  const source = readFileSync(driver, 'utf8');
  const anchor = "    case 'C:order':";
  assert(source.includes(anchor));
  assert.deepEqual(uncoveredDefaults(DEFAULT_CASES, runCaseGroups(source)), []);
  const planted = source.replace(anchor, `    case 'B:planted': return plantedCase(options);\n${anchor}`);
  assert.deepEqual(uncoveredDefaults(DEFAULT_CASES, runCaseGroups(planted)), ['B:planted']);
  const alias = source.replace(anchor, `    case 'C:planted-alias':\n${anchor}`);
  assert.deepEqual(uncoveredDefaults(DEFAULT_CASES, runCaseGroups(alias)), []);
  const census = source.replace(anchor,
    `    case 'B:planted-census': return delegated('sync-controls.mjs', 'runOrdinalSweep', options, 'fault-sweep-census');\n${anchor}`);
  assert.deepEqual(uncoveredDefaults(DEFAULT_CASES, runCaseGroups(census)), []);
  assert.throws(() => runCaseGroups('async function runCase() {}'), /no case switch/);
});

test('C:optin is UNKNOWN, naming s1 CLI 1, where the engine does not honour CODEGRAPH_SHARED_CONFIG', { skip: !nonRoot && 'mode 000 needs a non-root identity' }, () => {
  const run = driverRun('C', stubCli({ config: 'xdg' }), { caseName: 'optin' });
  const result = run.byCase.optin;
  assert.equal(result?.result, 'unknown', JSON.stringify(result));
  assert.match(result.reason, /s1 CLI 1 not in this engine/);
  assert.equal(run.status, 2);
});

test('C:optin fails a read that falls back to XDG shared.json with CODEGRAPH_SHARED_CONFIG unset, and passes the opt-in twin', { skip: !nonRoot && 'mode 000 needs a non-root identity' }, () => {
  const fallback = driverRun('C', stubCli({ config: 'fallback' }), { caseName: 'optin' });
  assert.equal(fallback.byCase.optin?.result, 'fail', JSON.stringify(fallback.byCase.optin));
  assert.equal(fallback.byCase.optin.code, 'CONFIG_ACCESS');
  assert.equal(fallback.status, 1);
  const twin = driverRun('C', stubCli({ config: 'opt-in' }), { caseName: 'optin' });
  assert.equal(twin.byCase.optin?.result, 'pass', JSON.stringify(twin.byCase.optin));
  assert.equal(twin.status, 0);
});

test('a sync that accepts an unreadable source is a missing refusal, not a false one', () => {
  const run = driverRun('B', stubCli({ mode: 'silent' }), { caseName: 'symlink-loop' });
  assert.equal(run.byCase['symlink-loop']?.result, 'fail', JSON.stringify(run.byCase['symlink-loop']));
  assert.equal(run.byCase['symlink-loop'].code, 'MISSING_REFUSAL');
  assert.equal(run.status, 1);
});

test('a restored source that does not recover the read is a named failure, not UNKNOWN', () => {
  const run = driverRun('B', stubCli({ mode: 'no-recovery' }), { caseName: 'symlink-loop' });
  const result = run.byCase['symlink-loop'];
  assert.equal(result?.result, 'fail', JSON.stringify(result));
  assert.equal(result.code, 'FALSE_REFUSAL');
  assert.equal(result.detail.subject, 'symlink-loop-recovery');
  assert.equal(run.status, 1);
});

test('a named failure keeps exit 1 when another case of the run is UNKNOWN', { skip: !nonRoot && 'mode 000 needs a non-root identity' }, () => {
  // C:order without --baseline is UNKNOWN; C:optin on a CLI that falls back to XDG fails.
  const run = driverRun('C', stubCli({ config: 'fallback' }));
  assert.equal(run.byCase.order?.result, 'unknown', JSON.stringify(run.byCase.order));
  assert.equal(run.byCase.optin?.result, 'fail', JSON.stringify(run.byCase.optin));
  assert.equal(run.status, 1);
});

test('an instrument error in one case prints that case as UNKNOWN with exit 2, not a crash', () => {
  const run = driverRun('B', stubCli({ mode: 'garbled' }), { caseName: 'symlink-loop' });
  const result = run.byCase['symlink-loop'];
  assert.equal(result?.result, 'unknown', `${JSON.stringify(result)} ${run.stderr}`);
  assert.match(result.reason, /SyntaxError/);
  assert.equal(run.status, 2);
});

// Runbook row C26: a shared sync that dies (a signal, or V8's heap-exhaustion
// text) is FAIL SYNC_ABORTED from acceptance.shared-sync-finish, not the case's
// UNKNOWN.
test('a shared sync that dies with V8 heap exhaustion is FAIL SYNC_ABORTED, not UNKNOWN', () => {
  const run = driverRun('B', dyingCli(cell(), stubCli(), { command: 'sync' }), { caseName: 'symlink-loop' });
  const result = run.byCase['symlink-loop'];
  assert.equal(result?.result, 'fail', `${JSON.stringify(result)} ${run.stderr}`);
  assert.equal(result.code, 'SYNC_ABORTED');
  assert.deepEqual(result.detail, { subject: 'sync in arm shared at shared-sync' });
  assert.equal(run.status, 1);
});

// test-shared-graph.mjs ends a failed run with reportHarnessStop, which names
// the failed check on stderr. A stand-in harness stops through the same
// writer; D and E must report the check it named, and a stop that names no
// check stays UNKNOWN.
const checkFailureModule = new URL('./check-failure.mjs', import.meta.url).href;
function stoppingHarness(stop) {
  const source = cell();
  mkdirSync(join(source, 'scripts'));
  writeFileSync(join(source, 'scripts', 'test-shared-graph.mjs'), [
    `import { CheckFailure, reportHarnessStop } from ${JSON.stringify(checkFailureModule)};`,
    `const stop = ${JSON.stringify(stop)};`,
    "process.exitCode = reportHarnessStop(stop ? new CheckFailure(stop.code, stop.detail, 'planted stop', { check: stop.check })",
    "  : new Error('planted crash'));",
    '',
  ].join('\n'));
  return source;
}

test('D and E report the check a harness names on stderr, and an unnamed stop stays UNKNOWN', () => {
  const stop = { code: 'ROW_MISMATCH', check: 'rows.payload', detail: { subject: 'planted' } };
  for (const [cls, caseName] of [['D', 'harness-codes'], ['E', 'physical-ids']]) {
    const named = driverRun(cls, stubCli(), { source: stoppingHarness(stop) });
    const result = named.byCase[caseName];
    assert.equal(result?.result, 'fail', `${cls}: ${JSON.stringify(result)}`);
    assert.equal(result.code, stop.code);
    assert.deepEqual(result.detail, { subject: stop.check });
    assert.deepEqual(result.evidence.named, stop);
    assert.equal(named.status, 1);
    const unnamed = driverRun(cls, stubCli(), { source: stoppingHarness(null) });
    assert.equal(unnamed.byCase[caseName]?.result, 'unknown', `${cls}: ${JSON.stringify(unnamed.byCase[caseName])}`);
    assert.equal(unnamed.status, 2);
  }
});
