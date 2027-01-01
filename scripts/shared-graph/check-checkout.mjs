#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  cli: { type: 'string' }, scratch: { type: 'string' }, case: { type: 'string' },
} });
const cli = resolve(values.cli);
const repo = 'example.invalid/codegraph/checkout-checks';
const original = 'export function equalHit() { return 100; }\n';
const init = ['init', '--yes', '--local-only'];
const query = ['query', 'equalHit', '--limit', '1', '--json'];
const build = ['base', 'build', '--repo', repo];
const fault = fileURLToPath(new URL('./checkout-faults.cjs', import.meta.url));

function fixture(name) {
  const root = mkdtempSync(join(values.scratch ?? tmpdir(), `${name}-`));
  const source = join(root, 'source');
  const checkout = join(root, 'checkout');
  const fresh = join(root, 'fresh');
  const store = join(root, 'store');
  const home = join(root, 'home');
  const config = join(root, 'shared.json');
  mkdirSync(home);
  writeFileSync(config, JSON.stringify({ store, repositories: [{ repo, sourceClone: source, defaultBranch: 'main' }] }));
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1',
    ...(process.env.CODEGRAPH_KERNEL === '0' ? { CODEGRAPH_KERNEL: '0' } : {}) };
  function call(bin, cwd, args, extra = {}) {
    const result = spawnSync(bin, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
    if (result.error) throw result.error;
    return result;
  }
  function git(cwd, ...args) {
    const result = call('git', cwd, ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.invalid', ...args]);
    checked(result);
    return result.stdout;
  }
  function run(cwd, args, extra = {}) {
    return call(cli, cwd, args, { ...(cwd === fresh ? {} : { CODEGRAPH_SHARED_CONFIG: config }), ...extra });
  }
  git(root, 'init', '--initial-branch=main', source);
  for (const file of ['a.ts', 'z.ts']) writeFileSync(join(source, file), original);
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'Equal-hit files');
  git(source, 'remote', 'add', 'origin', `https://${repo}.git`);
  for (const tree of [checkout, fresh]) git(source, 'worktree', 'add', '--detach', tree, 'HEAD');
  return { checkout, fresh, source, git, run, root };
}

function checked(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

function firstHit(result) {
  return JSON.parse(checked(result).stdout)[0]?.node.filePath;
}

function requireRefusal(result, reason) {
  assert(result.status === 1 && !result.stdout && result.stderr.includes(reason),
    `Expected ${reason}; got exit ${result.status}, stdout ${result.stdout.trim()}, stderr ${result.stderr.trim()}`);
}

function staleRead() {
  const { checkout, run, source, root } = fixture('stale-read');
  checked(run(source, build));
  checked(run(checkout, init));
  assert.equal(firstHit(run(checkout, query)), 'a.ts');
  const file = join(checkout, 'a.ts');
  writeFileSync(file, original.replace('equalHit', 'renamedHit'));
  requireRefusal(run(checkout, query), 'needs-rebase: Checkout input differs from the base: a.ts');
  writeFileSync(file, original);
  assert.equal(firstHit(run(checkout, query)), 'a.ts');
  console.log(`Changed checkout refused before sync: ${root}`);
}

function verificationRace() {
  const { checkout, run, source, root } = fixture('verification-race');
  checked(run(source, build));
  checked(run(checkout, init));
  const file = join(checkout, 'a.ts');
  const receipt = join(root, 'edit.reached');
  const result = run(checkout, ['sync'], { NODE_OPTIONS: `--require=${fault}`,
    CODEGRAPH_HARNESS_FAULT: JSON.stringify({ edit: file, receipt }) });
  assert.equal(readFileSync(receipt, 'utf8'), 'attachment/late-revalidation/end');
  assert.notEqual(readFileSync(file, 'utf8'), original);
  assert(result.status === 0 || result.status === 1 && result.stderr.includes('needs-rebase'), result.stderr);
  requireRefusal(run(checkout, query), 'needs-rebase: Checkout input differs from the base: a.ts');
  writeFileSync(file, original);
  checked(run(checkout, ['sync']));
  assert.equal(firstHit(run(checkout, query)), 'a.ts');
  console.log(`Edit after the last sync snapshot refused (sync exit ${result.status}): ${root}`);
}

function discoveryOrder() {
  const { checkout, fresh, run, source, git, root } = fixture('discovery-order');
  checked(run(source, build));
  checked(run(checkout, init));
  assert.equal(firstHit(run(checkout, query)), 'a.ts');
  for (const tree of [checkout, fresh]) {
    git(tree, 'rm', '--cached', 'a.ts');
    assert.equal(readFileSync(join(tree, 'a.ts'), 'utf8'), original);
  }
  checked(run(fresh, init));
  assert.equal(firstHit(run(fresh, query)), 'z.ts');
  const reason = 'needs-rebase: Source discovery order differs from the base';
  requireRefusal(run(checkout, query), reason);
  const sync = run(checkout, ['sync']);
  assert(sync.status === 1 && sync.stderr.includes(reason), `Expected order mismatch on sync; got exit ${sync.status}: ${sync.stdout || sync.stderr}`);
  git(checkout, 'add', 'a.ts');
  checked(run(checkout, ['sync']));
  assert.equal(firstHit(run(checkout, query)), 'a.ts');
  console.log(`Same bytes, changed discovery order refused: ${root}`);
}

function interruptedBuild(lockInitializing = false) {
  const { checkout, run, source, git, root } = fixture(lockInitializing ? 'interrupted-locked-build' : 'interrupted-build');
  const receipt = join(root, 'partial-checkout');
  const result = run(source, build, { NODE_OPTIONS: `--require=${fault}`,
    CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipt, lockInitializing }) });
  assert(result.signal === 'SIGKILL' || result.status === 137, 'Git worktree fault did not kill the builder');
  const partial = readFileSync(receipt, 'utf8');
  assert(existsSync(join(partial, '.git')) && !existsSync(join(partial, 'a.ts')));
  const registration = git(source, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    .find(entry => entry.split('\0')[0] === `worktree ${partial}`);
  assert(registration, 'Git did not retain the interrupted worktree');
  assert.equal(registration.split('\0').includes('locked initializing'), lockInitializing);
  const retry = run(source, build);
  assert.equal(retry.status, 0, `Build retry after interrupted checkout failed: ${retry.stderr}`);
  const remaining = git(source, 'worktree', 'list', '--porcelain', '-z').split('\0').filter(entry => entry.startsWith('worktree '));
  assert.deepEqual(new Set(remaining), new Set([source, checkout, join(root, 'fresh')].map(tree => `worktree ${tree}`)));
  assert(!existsSync(partial));
  checked(run(checkout, init));
  assert.equal(firstHit(run(checkout, query)), 'a.ts');
  console.log(`Build retry removed the interrupted Git worktree and published a base: ${root}`);
}

function repinBase() {
  const { checkout, fresh, run, source, git, root } = fixture('repin-base');
  const status = ['status', '--strict', '--json'];
  checked(run(source, build));
  checked(run(checkout, init));
  checked(run(fresh, init));
  assert.equal(JSON.parse(checked(run(fresh, status)).stdout).journalMode, 'wal');
  assert.equal(JSON.parse(checked(run(checkout, status)).stdout).journalMode, 'delete');
  writeFileSync(join(source, 'a.ts'), original.replace('equalHit', 'newBaseHit'));
  git(source, 'commit', '-am', 'Publish new input');
  checked(run(source, build));
  assert.equal(firstHit(run(checkout, query)), 'a.ts');
  git(checkout, 'checkout', '--detach', git(source, 'rev-parse', 'HEAD').trim());
  requireRefusal(run(checkout, query), 'needs-rebase: Checkout input differs from the base: a.ts');
  checked(run(checkout, ['uninit', '--force']));
  checked(run(checkout, init));
  assert.equal(firstHit(run(checkout, ['query', 'newBaseHit', '--json'])), 'a.ts');
  console.log(`Shared journal mode and reattachment to a new base verified: ${root}`);
}

const checks = new Map([
  ['stale', staleRead], ['race', verificationRace], ['order', discoveryOrder],
  ['interrupted', interruptedBuild], ['interrupted-locked', () => interruptedBuild(true)], ['repin', repinBase],
]);
if (values.case) {
  assert(checks.has(values.case), `Unknown case ${values.case}`);
  checks.get(values.case)();
} else {
  for (const check of checks.values()) check();
}
