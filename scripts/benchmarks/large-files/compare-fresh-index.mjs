#!/usr/bin/env node
// Compare two fresh indexes. Build both Linux x64 bundles in separate checkouts:
//   npm ci && npm run build:kernel && bash scripts/build-bundle.sh linux-x64 v24.22.1
// Extract each release/codegraph-linux-x64.tar.gz into a different directory.
// Set before and after to their respective extracted codegraph-linux-x64 roots.
// From the candidate checkout:
//   "$after/node" scripts/benchmarks/large-files/compare-fresh-index.mjs "$before/bin/codegraph" "$after/bin/codegraph"
// Add --wasm to exercise WebAssembly extraction. Built dist/bin/codegraph.js paths also work.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [beforePath, afterPath, mode, extra] = process.argv.slice(2);
if (!beforePath || !afterPath || (mode !== undefined && mode !== '--wasm') || extra !== undefined) {
  console.error('usage: compare-fresh-index.mjs <baseline CLI> <candidate CLI> [--wasm]');
  process.exit(2);
}

const before = realpathSync(beforePath);
const after = realpathSync(afterPath);
const beforeStat = statSync(before, { bigint: true });
const afterStat = statSync(after, { bigint: true });
assert(beforeStat.isFile() && afterStat.isFile(), 'pass two launcher files');
assert(
  beforeStat.dev !== afterStat.dev || beforeStat.ino !== afterStat.ino,
  'baseline and candidate refer to the same launcher file'
);
function cliEntryPoint(cli) {
  return cli.endsWith('.js') ? cli : join(dirname(cli), '..', 'lib', 'dist', 'bin', 'codegraph.js');
}
assert.notEqual(cliEntryPoint(before), cliEntryPoint(after), 'baseline and candidate share the same bundle directory');
const wasm = mode === '--wasm';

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
  CODEGRAPH_KERNEL: wasm ? '0' : '1',
  CODEGRAPH_NO_DAEMON: '1',
  CODEGRAPH_TELEMETRY: '0',
  DO_NOT_TRACK: '1',
  NO_COLOR: '1',
};

function run(command, args, label, childEnv = env) {
  const result = spawnSync(command, args, { cwd: checkout, env: childEnv });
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

function hasFixtureCall(graph) {
  const rows = graph.toString().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const source = rows.find(row => row.name === 'fixtureCaller' && row.file_path === 'src/caller.ts');
  const target = rows.find(row => row.name === 'fixtureAnchor' && row.file_path === 'src/core.ts');
  assert(source?.id && target?.id, 'graph dump did not contain both endpoints of the fixture call');
  return rows.some(row => row.kind === 'calls' && row.source === source.id && row.target === target.id);
}

function capture(cli, name, expectCall) {
  function invoke(args, childEnv = env) {
    const label = `${name} ${args.join(' ')}`;
    return cli.endsWith('.js')
      ? run(process.execPath, ['--liftoff-only', '--disable-warning=ExperimentalWarning', cli, ...args], label, childEnv)
      : run(cli, args, label, childEnv);
  }
  const init = invoke(['init', '--yes', '--local-only'], { ...env, CODEGRAPH_SYNTH_TIMINGS: '1' });
  writeFileSync(join(scratch, `${name}.init.stderr`), init.stderr);
  const evidence = init.stderr.toString().match(/^\[store-timing\] bundles=(\d+) \(kernel=(\d+)\)(?: |$)/m);
  assert(evidence, `${name} init returned no parser evidence`);
  const bundles = Number(evidence[1]);
  const nativeBundles = Number(evidence[2]);
  assert.equal(bundles, 3, `${name} init did not store all three fixture files`);
  const expectedNative = wasm ? 0 : bundles;
  assert.equal(nativeBundles, expectedNative, `${name} init expected ${expectedNative} native bundles, observed ${nativeBundles}`);
  console.log(`${name} init: ${bundles} bundles, ${nativeBundles} native`);
  const graph = run(process.execPath, [dumpGraph, join(indexDir, 'codegraph.db')], name).stdout;
  for (const table of ['files', 'nodes', 'edges', 'refs']) {
    assert.match(graph.toString(), new RegExp(`^== ${table} \\([1-9][0-9]*\\)$`, 'm'), `${name} returned no ${table}`);
  }
  assert.equal(hasFixtureCall(graph), expectCall, expectCall
    ? `${name} graph is missing fixture call edge fixtureCaller -> fixtureAnchor`
    : `${name} graph retained fixture call edge fixtureCaller -> fixtureAnchor`);
  const answers = reads.map(args => invoke(args));
  assert.equal(
    answers[callers].stdout.includes('fixtureCaller'),
    expectCall,
    `${name} callers output ${expectCall ? 'did not find' : 'retained'} the fixture caller`
  );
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
const baseline = capture(before, 'before', true);
const candidate = capture(after, 'after', true);
writeFileSync(callerPath, caller.replace('return fixtureAnchor();', 'return 3;'));
capture(before, 'missing-call', false);
capture(after, 'after-missing-call', false);
writeFileSync(callerPath, caller);
console.log('Negative control: both the graph and callers detected the removed call');
assert(baseline.graph.equals(candidate.graph), 'fresh graphs differ');
for (const [i, args] of reads.entries()) {
  assert(sameAnswer(baseline.answers[i], candidate.answers[i]), `read output differs: ${args.join(' ')}`);
}
console.log(baseline.graph.toString().split('\n').filter(line => line.startsWith('== ')).join('\n'));
console.log(`${reads.length} read commands match in stdout, stderr and exit status`);
