#!/usr/bin/env node
// Compare two built CLIs on the same checkout. From the repository root:
// node scripts/benchmarks/large-files/compare-fresh-index.mjs <baseline CLI> <candidate CLI>
// Supply paths to the bundle launchers or to dist/bin/codegraph.js.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [before, after] = process.argv.slice(2).map(path => resolve(path));
if (!before || !after) {
  console.error('usage: compare-fresh-index.mjs <baseline CLI> <candidate CLI>');
  process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), 'codegraph-fresh-index-'));
const checkout = join(scratch, 'checkout');
const home = join(scratch, 'home');
mkdirSync(join(checkout, 'src'), { recursive: true });
mkdirSync(home);
const env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  CODEGRAPH_KERNEL: process.env.CODEGRAPH_KERNEL,
  CODEGRAPH_NO_DAEMON: '1',
  CODEGRAPH_TELEMETRY: '0',
  DO_NOT_TRACK: '1',
  NO_COLOR: '1',
};

function run(command, args, label) {
  const result = spawnSync(command, args, { cwd: checkout, env });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${label}: ${result.stderr}\n${result.stdout}`);
  return result;
}

const caller = [
  'import { fixtureAnchor } from "./core";',
  'export function fixtureCaller() { return fixtureAnchor(); }',
  'export function fixtureAmbiguous() { return fixtureCaller(); }',
  '',
].join('\n');
const callerPath = join(checkout, 'src', 'caller.ts');
writeFileSync(callerPath, caller);
writeFileSync(join(checkout, 'src', 'core.ts'), [
  'export function fixtureLeaf(value: number) { return value + 1; }',
  'export function fixtureAnchor() { return fixtureLeaf(2); }',
  'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
  'export function fixtureAmbiguous() { return fixtureAnchor(); }',
  '',
].join('\n'));
writeFileSync(join(checkout, 'src', 'caller.test.ts'), [
  'import { fixtureCaller } from "./caller";',
  'export function fixtureTest() { return fixtureCaller() === 3; }',
  '',
].join('\n'));
run('git', ['init', '-q'], 'git init');
run('git', ['add', 'src'], 'git add');

const reads = [
  ['files', '--format', 'flat'],
  ['query', 'fixtureAnchor'],
  ['explore', 'fixtureCaller fixtureAnchor'],
  ['node', 'fixtureAnchor', '--file', 'src/core.ts'],
  ['callers', 'fixtureAnchor', '--file', 'src/core.ts'],
  ['callees', 'fixtureCaller', '--file', 'src/caller.ts'],
  ['impact', 'fixtureAmbiguous', '--json'],
  ['affected', 'src/caller.ts', '--json'],
];
const callers = reads.findIndex(([action]) => action === 'callers');
const dumpGraph = fileURLToPath(new URL('../../dump-graph.mjs', import.meta.url));
const indexDir = join(checkout, '.codegraph');

function capture(cli, name) {
  function invoke(args) {
    const label = `${name} ${args.join(' ')}`;
    return cli.endsWith('.js')
      ? run(process.execPath, ['--liftoff-only', cli, ...args], label)
      : run(cli, args, label);
  }
  invoke(['init', '--yes', '--local-only']);
  const graph = run(process.execPath, [dumpGraph, join(indexDir, 'codegraph.db')], name).stdout;
  for (const table of ['files', 'nodes', 'edges', 'refs']) {
    assert.match(graph.toString(), new RegExp(`^== ${table} \\([1-9][0-9]*\\)$`, 'm'), `${name} returned no ${table}`);
  }
  const answers = reads.map(args => invoke(args));
  for (const [i, { stdout, stderr }] of answers.entries()) {
    assert(stdout.length > 0, `${name} returned no output from ${reads[i].join(' ')}`);
    writeFileSync(join(scratch, `${name}-${i}.stdout`), stdout);
    writeFileSync(join(scratch, `${name}-${i}.stderr`), stderr);
  }
  writeFileSync(join(scratch, `${name}.graph`), graph);
  renameSync(indexDir, join(scratch, `${name}.index`));
  return { graph, answers };
}

function sameAnswer(a, b) {
  return a.status === b.status && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
}

console.log(`Fixture and output: ${scratch}`);
writeFileSync(callerPath, caller.replace('return fixtureAnchor();', 'return 3;'));
const control = capture(before, 'missing-call');
writeFileSync(callerPath, caller);
const baseline = capture(before, 'before');
assert(baseline.answers[callers].stdout.includes('fixtureCaller'), 'baseline did not find the fixture caller');
assert(!control.answers[callers].stdout.includes('fixtureCaller'), 'control retained the removed caller');
assert(!baseline.graph.equals(control.graph), 'graph comparison missed a removed call');
assert(!sameAnswer(baseline.answers[callers], control.answers[callers]), 'callers comparison missed a removed call');
console.log('Negative control: both the graph and callers detected the removed call');

const candidate = capture(after, 'after');
assert(baseline.graph.equals(candidate.graph), 'fresh graphs differ');
for (const [i, args] of reads.entries()) {
  assert(sameAnswer(baseline.answers[i], candidate.answers[i]), `read output differs: ${args.join(' ')}`);
}
console.log(baseline.graph.toString().split('\n').filter(line => line.startsWith('== ')).join('\n'));
console.log(`${reads.length} read commands match in stdout, stderr and exit status`);
