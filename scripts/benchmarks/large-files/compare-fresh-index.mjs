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

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

const before = realpathSync(beforePath);
const after = realpathSync(afterPath);
const beforeStat = statSync(before, { bigint: true });
const afterStat = statSync(after, { bigint: true });
assert(beforeStat.isFile() && afterStat.isFile(), 'pass two launcher files');
assert(!sameFile(beforeStat, afterStat), 'baseline and candidate refer to the same launcher file');
function cliEntryPoint(cli) {
  return cli.endsWith('.js') ? cli : join(dirname(cli), '..', 'lib', 'dist', 'bin', 'codegraph.js');
}
const beforeEntry = cliEntryPoint(before);
const afterEntry = cliEntryPoint(after);
assert.notEqual(beforeEntry, afterEntry, 'baseline and candidate share the same bundle directory');

function resolveEntryPoint(path) {
  const identity = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!identity) return undefined;
  assert(identity.isFile(), `bundle entry point is not a file: ${path}`);
  return { path: realpathSync(path), identity };
}

const beforeResolved = resolveEntryPoint(beforeEntry);
const afterResolved = resolveEntryPoint(afterEntry);
if (beforeResolved && afterResolved) {
  assert(
    beforeResolved.path !== afterResolved.path && !sameFile(beforeResolved.identity, afterResolved.identity),
    'baseline and candidate share the same bundle entry point'
  );
}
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
const affected = reads.findIndex(([action]) => action === 'affected');
const dumpGraph = fileURLToPath(new URL('../../dump-graph.mjs', import.meta.url));
const indexDir = join(checkout, '.codegraph');

function fixtureFunction(rows, name, path) {
  const matches = rows.filter(row => row.kind === 'function' && row.name === name && row.file_path === path);
  assert.equal(matches.length, 1, `graph dump did not contain exactly one ${name} function in ${path}`);
  assert(rows.some(row => row.path === path && row.node_count > 0), `graph dump did not contain a populated file record for ${path}`);
  return matches[0].id;
}

function fixtureCallEdge(graphText) {
  const rows = graphText.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const source = fixtureFunction(rows, 'fixtureCaller', 'src/caller.ts');
  const target = fixtureFunction(rows, 'fixtureAnchor', 'src/core.ts');
  fixtureFunction(rows, 'fixtureTest', 'src/caller.test.ts');
  const calls = rows.filter(row => row.kind === 'calls' && row.source === source && row.target === target);
  assert(calls.length <= 1, 'graph dump contained duplicate fixture call edges');
  return calls[0];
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
  const graphText = graph.toString();
  for (const table of ['files', 'nodes', 'edges', 'refs']) {
    assert.match(graphText, new RegExp(`^== ${table} \\([1-9][0-9]*\\)$`, 'm'), `${name} returned no ${table}`);
  }
  const callEdge = fixtureCallEdge(graphText);
  assert.equal(callEdge !== undefined, expectCall, expectCall
    ? `${name} graph is missing fixture call edge fixtureCaller -> fixtureAnchor`
    : `${name} graph retained fixture call edge fixtureCaller -> fixtureAnchor`);
  const answers = reads.map(args => invoke(args));
  assert.equal(
    answers[callers].stdout.includes('fixtureCaller'),
    expectCall,
    `${name} callers output ${expectCall ? 'did not find' : 'retained'} the fixture caller`
  );
  assert(
    JSON.parse(answers[affected].stdout.toString()).affectedTests?.includes('src/caller.test.ts'),
    `${name} affected output did not include src/caller.test.ts`
  );
  for (const [i, { stdout, stderr }] of answers.entries()) {
    assert(stdout.length > 0, `${name} returned no output from ${reads[i].join(' ')}`);
    writeFileSync(join(scratch, `${name}-${i}.stdout`), stdout);
    writeFileSync(join(scratch, `${name}-${i}.stderr`), stderr);
  }
  writeFileSync(join(scratch, `${name}.graph`), graph);
  renameSync(indexDir, join(scratch, `${name}.index`));
  return { graph, graphText, callEdge, answers };
}

function assertSameGraph(a, b) {
  assert(a.equals(b), 'fresh graphs differ');
}

function checkEdgeOnlyControl(baseline, candidate) {
  const lines = candidate.graphText.split('\n');
  const edgeHeader = /^== edges \(([1-9][0-9]*)\)$/;
  const headerIndex = lines.findIndex(line => edgeHeader.test(line));
  const rowIndex = lines.indexOf(JSON.stringify(candidate.callEdge));
  assert(headerIndex !== -1 && rowIndex > headerIndex, 'could not remove the fixture call from the edge table');
  const [, edgeCount] = edgeHeader.exec(lines[headerIndex]);
  lines.splice(rowIndex, 1);
  lines[headerIndex] = `== edges (${Number(edgeCount) - 1})`;

  const control = Buffer.from(lines.join('\n'));
  writeFileSync(join(scratch, 'edge-only-control.graph'), control);
  assert.throws(() => assertSameGraph(baseline.graph, control), {
    code: 'ERR_ASSERTION',
    message: 'fresh graphs differ',
  }, 'whole-graph comparison accepted the edge-only control');
  console.log('Negative control: whole-graph comparison detected one removed call edge');
}

function sameAnswer(a, b) {
  return a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
}

console.log(`Fixture and output: ${scratch}`);
const baseline = capture(before, 'before', true);
const candidate = capture(after, 'after', true);
writeFileSync(callerPath, caller.replace('return fixtureAnchor();', 'return 3;'));
capture(before, 'missing-call', false);
capture(after, 'after-missing-call', false);
writeFileSync(callerPath, caller);
console.log('Negative control: both the graph and callers detected the removed call');
assertSameGraph(baseline.graph, candidate.graph);
checkEdgeOnlyControl(baseline, candidate);
for (const [i, args] of reads.entries()) {
  assert(sameAnswer(baseline.answers[i], candidate.answers[i]), `read output differs: ${args.join(' ')}`);
}
console.log(baseline.graphText.split('\n').filter(line => line.startsWith('== ')).join('\n'));
console.log(`${reads.length} read commands match in stdout, stderr and exit status`);
