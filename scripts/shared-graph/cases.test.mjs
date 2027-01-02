// Self-test of `run.mjs --part cases` (cases.mjs): ruling 136 (a) and (e) on one
// merge of a small Git fixture, with the real release CLI.
//
// CODEGRAPH_TEST_CLI names the linux-x64 release executable and
// CODEGRAPH_TEST_STOCK_CLI unmodified stock 1.6.7. Each control wraps the
// candidate in a shell script that breaks one thing the part must catch:
// (1) one row of one phase snapshot, (3) a shared sync that dies with V8's heap
// text, (4) a replay forced onto the fallback route; (2) is an empty case list.
// The unit tests at the end judge recorded counters and timings without a CLI.
// Run: node --test scripts/shared-graph/cases.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Loaded per test, so the tests that run the harness reach it even where the
// part is missing.
const cases = () => import('./cases.mjs');
const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));
const clusterJob = fileURLToPath(new URL('./cluster-job.cjs', import.meta.url));
const origin = 'https://example.invalid/codegraph/cases-fixture.git';
const repository = 'example.invalid/codegraph/cases-fixture';
const boundaries = ['raw', 'post-extract', 'resolve-and-link', 'final', 'reopened', 'cli'];

function releaseClis() {
  assert(process.env.CODEGRAPH_TEST_CLI && process.env.CODEGRAPH_TEST_STOCK_CLI,
    'provide paths to the candidate and unmodified stock 1.6.7 executables');
  const cli = realpathSync(process.env.CODEGRAPH_TEST_CLI);
  const stockCli = realpathSync(process.env.CODEGRAPH_TEST_STOCK_CLI);
  assert.notEqual(cli, stockCli);
  return { cli, stockCli, dist: join(dirname(dirname(cli)), 'lib', 'dist') };
}

function scratch(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codegraph-cases-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

// A base commit and a merge commit: the merged branch changes what one function
// calls, and unrelated modules keep references the merge does not reach. The
// base also holds what each boundary's row comparator refuses to find empty: a
// call that never resolves (unresolved_refs after linking) and an object literal
// whose members are indexed by name (object_members_fts), as in the public
// fixture of test-shared-graph.mjs.
function fixture(root, { cycle = false, namesakes = 0, namesakeConstants = 0, crowd = 0 } = {}) {
  const repo = join(root, 'fixture');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(root, 'init', '--quiet', '--initial-branch', 'main', repo);
  const write = (path, lines) => writeFileSync(join(repo, path), `${lines.join('\n')}\n`);
  write('src/core.ts', [
    'export function leaf(value: number) { return value + 1; }',
    'export function branchLeaf(value: number) { return value * 2; }',
    'export function anchor() { return leaf(2); }',
  ]);
  write('src/caller.ts', [
    'import { anchor } from "./core";',
    'export function caller() { return anchor(); }',
  ]);
  write('src/settings.ts', [
    'export function unresolvedCall() { return unknownCasesTarget(); }',
    'export const caseSettings = {',
    '  caseFiller: "This fixture literal exceeds the initializer signature budget and is indexed by member name.",',
    '  caseMember: 1,',
    '};',
  ]);
  for (let i = 0; i < 6; i++) {
    write(`src/module${i}.ts`, [
      `import { leaf } from "./core";`,
      `export function first${i}(value: number) { return leaf(value) + second${i}(value); }`,
      `export function second${i}(value: number) { return third${i}(value) * 2; }`,
      `export function third${i}(value: number) { return value - ${i}; }`,
    ]);
  }
  // Files listed before src/core.ts, each with a function, or a constant, of the name of its first function, `leaf`.
  for (let i = 0; i < namesakes; i++) write(`src/aaa-leaf-${i}.ts`, ['export function leaf() { return 1; }']);
  for (let i = 0; i < namesakeConstants; i++) write(`src/aab-leaf-${i}.ts`, [`export const leaf = ${i};`]);
  // One file listed before src/core.ts of `crowd` functions leaf0, leaf1, ...: each name has `leaf` as its prefix.
  if (crowd) write('src/aac-crowd.ts', Array.from({ length: crowd }, (_, i) => `export function leaf${i}() { return ${i}; }`));
  if (cycle) {
    // Two modules that import each other: a circular import the merge does not touch.
    write('src/ring-a.ts', ['import { ringB } from "./ring-b";', 'export function ringA(): number { return ringB() + 1; }']);
    write('src/ring-b.ts', ['import { ringA } from "./ring-a";', 'export function ringB(): number { return ringA() - 1; }']);
  }
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', 'Cases fixture base');
  git(repo, 'checkout', '--quiet', '-b', 'feature');
  write('src/core.ts', [
    'export function leaf(value: number) { return value + 1; }',
    'export function branchLeaf(value: number) { return value * 2; }',
    'export function anchor() { return branchLeaf(leaf(2)); }',
  ]);
  git(repo, 'commit', '--quiet', '-am', 'Call branchLeaf from anchor');
  git(repo, 'checkout', '--quiet', 'main');
  git(repo, 'merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature');
  git(repo, 'remote', 'add', 'origin', origin);
  return { repo, base: git(repo, 'rev-parse', 'HEAD^1'), merge: git(repo, 'rev-parse', 'HEAD') };
}

// The case list sits in its own folder, as the Job keeps it outside the harness scratch.
function caseList(root, cases) {
  const file = join(root, 'input', 'cases.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, repo: repository, cases }));
  return file;
}

// A candidate CLI that runs `body` before it execs the real one.
function wrapper(root, name, cli, body) {
  const bin = join(root, name, 'bin');
  mkdirSync(bin, { recursive: true });
  const file = join(bin, 'codegraph');
  writeFileSync(file, `#!/bin/sh\nREAL=${JSON.stringify(cli)}\nNODE=${JSON.stringify(process.execPath)}\n${body}\nexec "$REAL" "$@"\n`, { mode: 0o755 });
  return file;
}

function runCases(root, { cli, dist, stockCli }, file, repo) {
  const result = spawnSync(process.execPath, [harness, '--part', 'cases', '--cli', cli, '--dist', dist, '--repo', repo,
    '--cases', file, '--scratch', root, ...(stockCli ? ['--stock-cli', stockCli] : [])], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, TMPDIR: root },
  });
  assert.ifError(result.error);
  const output = `${result.stdout}${result.stderr}`;
  const retained = /Private scratch retained at (\S+)/.exec(output)?.[1];
  assert(retained, `the part printed no scratch\n${output}`);
  const read = name => existsSync(join(retained, name)) ? JSON.parse(readFileSync(join(retained, name), 'utf8')) : null;
  return { status: result.status, output, summary: read('cases.json'), record: read('case-1.json'), retained };
}

const describe = run => `exit ${run.status}\n${JSON.stringify(run.record ?? run.summary, null, 2)}\n${run.output.slice(-4000)}`;

// The members the cases Job's observation archive takes from `root` when `root`
// is its harness scratch: cluster-job.cjs's own find and tar, listed instead of uploaded.
function casesJobScript() {
  const head = 'a'.repeat(40);
  const template = {
    kind: 'Job',
    metadata: { namespace: 'builds', annotations: { 'theorem.dev/head': head },
      labels: { 'theorem.dev/omp-session': '12345678-0000-0000-0000-000000000000' } },
    spec: { template: { metadata: { labels: {}, annotations: {} }, spec: {
      containers: [{ name: 'build', command: ['/bin/bash', '-c'] }],
      volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { resources: { requests: { storage: '1Gi' } } } } } }],
    } } },
  };
  const generated = spawnSync(process.execPath, [clusterJob, 'legion', 'cases', head, 'b'.repeat(64), '16'], {
    input: JSON.stringify(template), encoding: 'utf8',
  });
  assert.equal(generated.status, 0, generated.stderr);
  return JSON.parse(generated.stdout).spec.template.spec.containers[0].args[0];
}

function observationMembers(root) {
  const script = casesJobScript();
  const start = script.indexOf('find /scratch/results');
  const end = script.indexOf('| gcloud storage cp -', start);
  assert(start > 0 && end > start && script.slice(end, script.indexOf('\n', end)).endsWith("/observations.tgz'"), script);
  const listed = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${script.slice(start, end).replaceAll('/scratch/results', root)}| tar -tzf -`], {
    encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(listed.status, 0, listed.stderr);
  const prefix = `${root.replace(/^\//, '')}/`;
  return listed.stdout.split('\n').filter(Boolean).map(member => {
    assert(member.startsWith(prefix), member);
    return member.slice(prefix.length);
  });
}

// The planted label, each commit and each commit's 7-character prefix, searched
// in the part's stdout and stderr and in the bytes of every member of the Job's
// observation archive (rulings 102 and 145; L1).
function assertNoCaseIdentity(run, root, members, [label, ...commits]) {
  const secrets = [label, ...commits, ...commits.map(commit => commit.slice(0, 7))];
  assert(members.length > 0, 'the observation archive lists no member to search');
  const found = [['stdout and stderr', run.output], ...members.map(member => [member, readFileSync(join(root, member), 'utf8')])]
    .flatMap(([where, text]) => secrets.filter(secret => text.includes(secret)).map(secret => `${where}: ${secret}`));
  assert.deepEqual(found, [], `a case label or commit ID left the private case folder\n${run.output.slice(-3000)}`);
}

test('a clean merge is parity at every boundary with positive incremental work, and never PASS without a 191a record', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const label = 'Planted-L1-case-label';
  const run = runCases(root, clis, caseList(root, [{ label, base: fx.base, merge: fx.merge }]), fx.repo);
  const { record, summary } = run;
  assert(record, describe(run));
  for (const name of boundaries) assert.equal(record.boundaries[name].state, 'PASS', `${name}: ${describe(run)}`);
  assert.equal(record.work.state, 'PASS', describe(run));
  assert(record.work.keyedWork > 0 && record.work.fallback.length === 0 && record.work.wholePopulation.length === 0, describe(run));
  // The real engine's records classify, and the case record keeps them whole (M1).
  assert.deepEqual(record.work.unclassified, [], describe(run));
  assert(record.work.replayWork.length === record.work.attempts && record.work.replayWork.every(work => work?.measured === true), describe(run));
  assert.equal(record.timing.state, 'MEASURED', describe(run));
  assert.equal(record.timing.samples.length, 5);
  assert.deepEqual(record.timing.samples.map(({ order }) => order[0]), ['shared', 'stock', 'shared', 'stock', 'shared'], 'pairs interleave');
  assert(record.timing.samples.every(({ checked, arms }) => checked && arms.shared.exit === 0 && arms.stock.exit === 0), describe(run));
  assert(['PASS', 'FAIL'].includes(record.ratio.state) && record.ratio.value > 0 && record.ratio.limit === 1.5, describe(run));
  assert.deepEqual(record.ratio.pairs.map(({ trial }) => trial), [1, 2, 3, 4, 5], describe(run));
  assert(['MET', 'MISSED'].includes(record.estimate.state) && record.estimate.limitSeconds === 20, describe(run));
  // M2 (a): a shared sync delayed past 1.5 times a fresh stock sync was judged
  // FAIL by the same 1.5x judgment, so this run shows the clause can fail.
  const control = record.timingControl;
  assert(control?.rejected === true && control.sharedSeconds >= control.delay && control.delay > 1.5 * control.stockSeconds
    && control.judged.state === 'FAIL', describe(run));
  // M2 (b): each boundary's control went through the check's own comparison.
  for (const name of boundaries.slice(0, 5)) {
    assert.deepEqual(record.boundaries[name].control, { schema: name === 'reopened' ? 'temp' : 'main', published: true, rejected: true },
      `${name}: ${describe(run)}`);
  }
  assert.equal(record.estimate.sharedMedianSeconds, record.timing.sharedMedianSeconds);
  // Ruling 191a item 2: this harness carries no record scorer and the release
  // writes no record, so each timed run's record is missing: FAIL, never PASS.
  assert.equal(record.syncRecord.state, 'FAIL', describe(run));
  assert.match(record.syncRecord.reason, /ruling 191a item 2/);
  assert.equal(record.state, 'FAIL', describe(run));
  assert.equal(summary.state, 'FAIL');
  assert.equal(run.status, 1);
  t.diagnostic(`work ${JSON.stringify({ state: record.work.state, reason: record.work.reason, replayWork: record.work.replayWork, synthesis: record.work.synthesis })}`);
  t.diagnostic(`timing ${JSON.stringify({ shared: record.timing.sharedMedianSeconds, stock: record.timing.stockMedianSeconds })}`);
  t.diagnostic(`ratio ${record.ratio.state}: ${record.ratio.reason}`);
  t.diagnostic(`estimate ${record.estimate.state}; syncRecord ${record.syncRecord.state}: ${record.syncRecord.reason}`);
  // What a collector reads, cases.json and each case record it names, leaves in
  // the Job's observation archive; the case's private folder does not.
  const scratchName = run.retained.slice(root.length + 1);
  const members = observationMembers(root);
  const read = ['cases.json', ...summary.cases.map(({ file }) => file)].map(file => `${scratchName}/${file}`);
  assert.deepEqual(summary.cases.map(({ file }) => file), ['case-1.json']);
  assert.deepEqual(read.filter(file => !members.includes(file)), [], `files a collector reads are missing from the archive: ${members.join(', ')}`);
  const leaked = members.filter(member => member.startsWith(`${scratchName}/case-1/`) || !member.startsWith(`${scratchName}/`));
  assert.deepEqual(leaked, [], 'private case files or inputs in the observation archive');
  assert(existsSync(join(run.retained, 'case-1', 'replay-work.jsonl')) && existsSync(join(run.retained, 'case-1', 'cli')),
    'the private case folder the archive must leave out was not written');
  t.diagnostic(`observation archive ${JSON.stringify(members)}`);
  // L1: stdout, stderr and every archive member hold no case label or commit ID;
  // the private case folder keeps them.
  assertNoCaseIdentity(run, root, members, [label, fx.base, fx.merge]);
  assert.deepEqual(JSON.parse(readFileSync(join(run.retained, 'case-1', 'identity.json'), 'utf8')),
    { index: 1, label, base: fx.base, merge: fx.merge });
});

test('control 1: one changed row at one boundary is FAIL naming that boundary', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const cli = wrapper(root, 'row-change', clis.cli, `if [ "$1" = sync ] && [ "$CODEGRAPH_DIR" = .codegraph-shared ] && [ -n "$CODEGRAPH_SHARED_PHASE_SNAPSHOTS" ]; then
  "$REAL" "$@" || exit $?
  "$NODE" -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
process.exit(db.prepare("UPDATE nodes SET signature = ? WHERE rowid = (SELECT min(rowid) FROM nodes)").run("planted row change").changes === 1 ? 0 : 98);' \\
    "$CODEGRAPH_SHARED_PHASE_SNAPSHOTS/2-resolve-and-link.db" || exit 97
  exit 0
fi`);
  const run = runCases(root, { ...clis, cli, stockCli: null }, caseList(root, [{ label: 'row-change', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record, describe(run));
  assert.equal(record.boundaries['resolve-and-link'].state, 'FAIL', describe(run));
  assert.equal(record.boundaries['resolve-and-link'].code, 'ROW_MISMATCH');
  for (const name of boundaries.filter(name => name !== 'resolve-and-link')) {
    assert.equal(record.boundaries[name].state, 'PASS', `${name}: ${describe(run)}`);
  }
  assert.equal(record.state, 'FAIL');
  assert(record.reasons.some(reason => reason.startsWith('resolve-and-link: FAIL')), describe(run));
  assert.equal(run.summary.state, 'FAIL');
  assert.equal(run.status, 1);
});

// Ruling 112: a CLI command's bytes count only when the fresh arm answered it. The wrapper makes `implementations`
// print the same error and exit 1 on both arms, as a CLI without the command does: identical bytes must not pass.
// It makes `callees` fail on the fresh arm only, while the shared arm answers: those bytes differ, but with no fresh
// answer they are no evidence either way, so the boundary is UNKNOWN, not FAIL. The fixture's circular import makes
// the real `cycles --json` exit 1 with its cycles, the one exit 1 that is an answer (src/bin/codegraph.ts cycles),
// so that command must count.
test('control 5: a CLI command the fresh arm did not answer leaves the cli boundary UNKNOWN, alike or not on the shared arm, and cycles exit 1 is an answer', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root, { cycle: true });
  const cli = wrapper(root, 'unanswered-command', clis.cli, `if [ "$1" = implementations ]; then
  echo "error: unknown command 'implementations'" >&2
  exit 1
fi
if [ "$1" = callees ] && [ "$CODEGRAPH_DIR" = .codegraph-fresh ]; then
  echo "error: callees failed on the fresh arm" >&2
  exit 1
fi`);
  const run = runCases(root, { ...clis, cli, stockCli: null }, caseList(root, [{ label: 'unanswered', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record, describe(run));
  const boundary = record.boundaries.cli;
  assert.equal(boundary.state, 'UNKNOWN', describe(run));
  assert.notEqual(boundary.code, 'BYTE_MISMATCH', describe(run));
  assert.equal(boundary.check, null, describe(run));
  assert.match(boundary.reason, /\(implementations\)/, describe(run));
  assert.match(boundary.reason, /\(callees\)/, describe(run));
  assert.doesNotMatch(boundary.reason, /cycles/, describe(run));
  for (const name of boundaries.filter(name => name !== 'cli')) assert.equal(record.boundaries[name].state, 'PASS', `${name}: ${describe(run)}`);
  // Controls: the fresh `cycles --json` exited 1 with the fixture's cycle; `implementations` failed alike on both
  // arms; `callees` failed on the fresh arm and answered on the shared one.
  const streams = join(run.retained, 'case-1', 'cli');
  const saved = (i, side, stream) => readFileSync(join(streams, `${i}-${side}.${stream}`), 'utf8');
  const commandIndex = name => readdirSync(streams).map(file => /^([0-9]+)-fresh\.argv$/.exec(file)?.[1]).filter(Boolean)
    .map(Number).find(i => JSON.parse(saved(i, 'fresh', 'argv'))[0] === name);
  const [cycles, alike, freshOnly] = ['cycles', 'implementations', 'callees'].map(commandIndex);
  assert(![cycles, alike, freshOnly].includes(undefined), `the cli streams lack a cycles, implementations or callees command\n${describe(run)}`);
  assert.equal(saved(cycles, 'fresh', 'status'), '1');
  assert(JSON.parse(saved(cycles, 'fresh', 'stdout')).count > 0, 'the fixture has no circular import');
  for (const side of ['fresh', 'shared']) {
    assert.equal(saved(alike, side, 'status'), '1');
    assert.match(saved(alike, side, 'stderr'), /unknown command 'implementations'/);
  }
  assert.equal(saved(alike, 'fresh', 'stdout'), saved(alike, 'shared', 'stdout'));
  assert.equal(saved(freshOnly, 'fresh', 'status'), '1');
  assert.equal(saved(freshOnly, 'shared', 'status'), '0');
  assert(saved(freshOnly, 'shared', 'stdout').length > 0, 'the shared callees printed nothing');
  // The case names the unanswered boundary; its state is the harness's fold of every part.
  assert(record.reasons.some(reason => reason.startsWith('cli: UNKNOWN')), describe(run));
});

test('control 6: a JSON query for the case\'s fresh symbol that answers without it leaves the cli boundary UNKNOWN, even alike on both arms', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const cli = wrapper(root, 'empty-query', clis.cli, `if [ "$1" = query ] && [ "$3" = --json ]; then printf '[]\n'; exit 0; fi`);
  const run = runCases(root, { ...clis, cli, stockCli: null }, caseList(root, [{ label: 'empty-query', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record, describe(run));
  const boundary = record.boundaries.cli;
  assert.equal(boundary.state, 'UNKNOWN', describe(run));
  assert.notEqual(boundary.code, 'BYTE_MISMATCH', describe(run));
  assert.match(boundary.reason, /\(query\)/, describe(run));
  for (const name of boundaries.filter(name => name !== 'cli')) assert.equal(record.boundaries[name].state, 'PASS', `${name}: ${describe(run)}`);
  // Control: the JSON query printed an empty list on both arms, for the symbol the case read from the fresh index.
  const streams = join(run.retained, 'case-1', 'cli');
  const saved = (i, side, stream) => readFileSync(join(streams, `${i}-${side}.${stream}`), 'utf8');
  const query = readdirSync(streams).map(file => /^([0-9]+)-fresh\.argv$/.exec(file)?.[1]).filter(Boolean).map(Number)
    .find(i => { const args = JSON.parse(saved(i, 'fresh', 'argv')); return args[0] === 'query' && args.includes('--json'); });
  assert.notEqual(query, undefined, `the cli streams lack a JSON query\n${describe(run)}`);
  for (const side of ['fresh', 'shared']) {
    assert.equal(saved(query, side, 'stdout'), '[]\n');
    assert.equal(saved(query, side, 'status'), '0');
  }
  assert(record.reasons.some(reason => reason.startsWith('cli: UNKNOWN')), describe(run));
});
// The reviewer's probe (review 3 finding D): both arms answer the JSON query with a node of the case's symbol name
// from another file. That is not the node the case read from the fresh index, so the command is no answer.
test('control 7: a JSON query that answers with a namesake from another file leaves the cli boundary UNKNOWN, even alike on both arms', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const cli = wrapper(root, 'namesake-query', clis.cli, `if [ "$1" = query ] && [ "$3" = --json ]; then
  "$NODE" -e 'const name = process.argv[1]; console.log(JSON.stringify([{ node: { id: "synthetic-namesake", kind: "function", name, filePath: "src/not-the-changed-file.ts", startLine: 1 }, score: 1 }]));' "$2"
  exit 0
fi`);
  const run = runCases(root, { ...clis, cli, stockCli: null }, caseList(root, [{ label: 'namesake-query', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record, describe(run));
  const boundary = record.boundaries.cli;
  assert.equal(boundary.state, 'UNKNOWN', describe(run));
  assert.notEqual(boundary.code, 'BYTE_MISMATCH', describe(run));
  assert.match(boundary.reason, /\(query\)/, describe(run));
  for (const name of boundaries.filter(name => name !== 'cli')) assert.equal(record.boundaries[name].state, 'PASS', `${name}: ${describe(run)}`);
  // Control: the case selected a function of src/core.ts, and both arms answered its JSON query with exit 0 and a
  // node of that name from another file.
  const streams = join(run.retained, 'case-1', 'cli');
  const saved = (i, side, stream) => readFileSync(join(streams, `${i}-${side}.${stream}`), 'utf8');
  const commands = readdirSync(streams).map(file => /^([0-9]+)-fresh\.argv$/.exec(file)?.[1]).filter(Boolean).map(Number)
    .map(i => [i, JSON.parse(saved(i, 'fresh', 'argv'))]);
  const [query, args] = commands.find(([, argv]) => argv[0] === 'query' && argv.includes('--json')) ?? [];
  assert.notEqual(query, undefined, `the cli streams lack a JSON query\n${describe(run)}`);
  const scoped = commands.find(([, argv]) => argv[0] === 'node' && argv[1] === args[1])?.[1];
  assert.deepEqual(scoped?.slice(2), ['--file', 'src/core.ts'], describe(run));
  for (const side of ['fresh', 'shared']) {
    assert.deepEqual(JSON.parse(saved(query, side, 'stdout')).map(({ node }) => [node.name, node.filePath]),
      [[args[1], 'src/not-the-changed-file.ts']]);
    assert.equal(saved(query, side, 'status'), '0');
  }
  assert(record.reasons.some(reason => reason.startsWith('cli: UNKNOWN')), describe(run));
});

// Review 4 finding D2: the case reads the first function of the changed file, `leaf` of src/core.ts, and 60 files
// listed before it each hold a function `leaf`, and 30 more a constant `leaf`; the CLI ranks each of them above the
// selected node (their file names hold the name). The CLI's JSON query at its default limit lists 10 of them and
// leaves the selected node out. The query the cli boundary compares must answer with the selected node, the same
// command on both arms, so that identical bytes on both arms are parity. Its limit is the bound of 1,000 matches
// (review 5), which the 61 functions named leaf are within.
test('control 8: a JSON query for a name 60 other functions share answers with the selected node, and the cli boundary compares it', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root, { namesakes: 60, namesakeConstants: 30 });
  const run = runCases(root, { ...clis, stockCli: null }, caseList(root, [{ label: 'crowded-name', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record, describe(run));
  for (const name of boundaries) assert.equal(record.boundaries[name].state, 'PASS', `${name}: ${describe(run)}`);
  const streams = join(run.retained, 'case-1', 'cli');
  const saved = (i, side, stream) => readFileSync(join(streams, `${i}-${side}.${stream}`), 'utf8');
  const commands = readdirSync(streams).map(file => /^([0-9]+)-fresh\.argv$/.exec(file)?.[1]).filter(Boolean).map(Number)
    .map(i => [i, JSON.parse(saved(i, 'fresh', 'argv'))]);
  assert.equal(commands.length, 13, describe(run));
  const [query, args] = commands.find(([, argv]) => argv[0] === 'query' && argv.includes('--json')) ?? [];
  assert.notEqual(query, undefined, `the cli streams lack a JSON query\n${describe(run)}`);
  assert.deepEqual(args, ['query', 'leaf', '--json', '--kind', 'function', '--limit', '1000'], describe(run));
  assert.deepEqual(commands.find(([, argv]) => argv[0] === 'node' && argv[1] === 'leaf')?.[1], ['node', 'leaf', '--file', 'src/core.ts']);
  // The fresh answer holds the selected node (src/core.ts line 1) among all 61 functions named leaf.
  assert.equal(saved(query, 'fresh', 'status'), '0');
  const answer = JSON.parse(saved(query, 'fresh', 'stdout')).map(({ node }) => node);
  assert(answer.some(node => node.name === 'leaf' && node.kind === 'function' && node.filePath === 'src/core.ts' && node.startLine === 1),
    `the fresh JSON query lacks leaf of src/core.ts\n${describe(run)}`);
  assert.equal(answer.filter(node => node.name === 'leaf').length, 61);
  for (const [i] of commands) {
    for (const stream of ['stdout', 'stderr', 'status']) assert.equal(saved(i, 'fresh', stream), saved(i, 'shared', stream), `command ${i} ${stream}`);
  }
  // Controls, on the same fresh index: the CLI's default JSON query for the name lists 10 matches without the selected
  // node, and the case's query at a limit of 60, one under the 61 functions named leaf, lists 60 without it: the
  // answer holds the selected node because the limit covers every match of its kind.
  const fresh = args => spawnSync(clis.cli, args, { cwd: join(run.retained, 'case-1', 'checkout'), encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, CODEGRAPH_DIR: '.codegraph-fresh', CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1' } });
  for (const [what, argv, count] of [['the default query', ['query', 'leaf', '--json'], '10'],
    ['the case\'s query at a limit of 60', ['query', 'leaf', '--json', '--kind', 'function', '--limit', '60'], '60']]) {
    const result = fresh(argv);
    assert.equal(result.status, 0, result.stderr);
    const nodes = JSON.parse(result.stdout).map(({ node }) => node);
    assert.equal(String(nodes.length), count, what);
    assert(!nodes.some(node => node.filePath === 'src/core.ts'), `${what} lists the selected node: the fixture is not crowded`);
    assert(result.stderr.includes(`truncated at ${count}`), what);
  }
});

// Review 5 (unbounded query): the CLI's JSON query reads up to five times its limit in full-text rows and spreads
// their scores into one Math.max call, which the release runtime refuses past about 125,000 arguments (exit 1,
// "Maximum call stack size exceeded"); at e21f27f2 the case's limit was every node of the kind in the fresh index.
// Here 1,001 functions leaf0 to leaf1000 crowd `leaf`, the changed file's first function, past the 1,000 matches the
// case's query asks for at most: the case reads the next function of the changed file, branchLeaf, whose matches
// its query lists in full, and every command reads that node.
test('control 10: a name crowded past the query bound gives way to the next function of the changed file, and the JSON query stays bounded', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root, { crowd: 1001 });
  const run = runCases(root, { ...clis, stockCli: null }, caseList(root, [{ label: 'crowded-past-bound', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record, describe(run));
  for (const name of boundaries) assert.equal(record.boundaries[name].state, 'PASS', `${name}: ${describe(run)}`);
  const streams = join(run.retained, 'case-1', 'cli');
  const saved = (i, side, stream) => readFileSync(join(streams, `${i}-${side}.${stream}`), 'utf8');
  const commands = readdirSync(streams).map(file => /^([0-9]+)-fresh\.argv$/.exec(file)?.[1]).filter(Boolean).map(Number)
    .map(i => [i, JSON.parse(saved(i, 'fresh', 'argv'))]);
  assert.equal(commands.length, 13, describe(run));
  const [query, args] = commands.find(([, argv]) => argv[0] === 'query' && argv.includes('--json')) ?? [];
  assert.notEqual(query, undefined, `the cli streams lack a JSON query\n${describe(run)}`);
  assert.deepEqual(args, ['query', 'branchLeaf', '--json', '--kind', 'function', '--limit', '1000'], describe(run));
  assert.deepEqual(commands.find(([, argv]) => argv[0] === 'node' && argv[1] === 'branchLeaf')?.[1],
    ['node', 'branchLeaf', '--file', 'src/core.ts'], describe(run));
  // The fresh answer is branchLeaf of src/core.ts, line 2, alone, with nothing cut.
  assert.equal(saved(query, 'fresh', 'status'), '0');
  assert.equal(saved(query, 'fresh', 'stderr'), '');
  assert.deepEqual(JSON.parse(saved(query, 'fresh', 'stdout')).map(({ node }) => [node.name, node.kind, node.filePath, node.startLine]),
    [['branchLeaf', 'function', 'src/core.ts', 2]]);
  for (const [i] of commands) {
    for (const stream of ['stdout', 'stderr', 'status']) assert.equal(saved(i, 'fresh', stream), saved(i, 'shared', stream), `command ${i} ${stream}`);
  }
  // Controls, on the same fresh index: leaf's query at the bound lists 1,000 of its 1,002 matches and says it cut
  // them; at e21f27f2's limit, the 1,024 functions of the index, it lists all 1,002: that answer grows with the crowd.
  const fresh = argv => spawnSync(clis.cli, argv, { cwd: join(run.retained, 'case-1', 'checkout'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, CODEGRAPH_DIR: '.codegraph-fresh', CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1' } });
  for (const [what, argv, rows, cut] of [
    ['leaf at the bound', ['query', 'leaf', '--json', '--kind', 'function', '--limit', '1000'], 1000, true],
    ['leaf at every function of the index', ['query', 'leaf', '--json', '--kind', 'function', '--limit', '1024'], 1002, false]]) {
    const result = fresh(argv);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).length, rows, what);
    assert.equal(result.stderr.includes('Results truncated at 1000;'), cut, what);
  }
});

// Review 4 finding A, runCase: the wrapper makes the sixth plain shared sync, the red control's delayed one (after
// the five timed pairs), exit 1. That control measured nothing, so its judged state is UNKNOWN with no pair, it
// rejects nothing, and the ratio is UNKNOWN. The route summary of the same record agrees with it and is not PASS.
test('control 9: a red control whose delayed shared sync exited 1 judges no pair: UNKNOWN, never PASS, in the record and the summary', async t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const count = join(root, 'plain-shared-syncs');
  const cli = wrapper(root, 'failed-control', clis.cli, `if [ "$1" = sync ] && [ "$CODEGRAPH_DIR" = .codegraph-shared ] && [ -z "$CODEGRAPH_TRACE_REPLAY_WORK" ] && [ -z "$CODEGRAPH_SHARED_PHASE_SNAPSHOTS" ]; then
  n=$(( $(cat ${JSON.stringify(count)} 2>/dev/null || echo 0) + 1 ))
  echo "$n" > ${JSON.stringify(count)}
  if [ "$n" = 6 ]; then echo "error: planted failure of the sixth plain shared sync" >&2; exit 1; fi
fi`);
  const run = runCases(root, { ...clis, cli }, caseList(root, [{ label: 'failed-control', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record, summary: list } = run;
  assert(record && list, describe(run));
  // Control: the five timed pairs were measured, and the control's delayed shared sync is the one that exited 1.
  assert.equal(record.timing.state, 'MEASURED', describe(run));
  assert(record.timing.samples.every(({ arms }) => arms.shared.exit === 0 && arms.stock.exit === 0), describe(run));
  const control = record.timingControl;
  assert(control, describe(run));
  assert.deepEqual(control.exits, { stock: 0, shared: 1 }, describe(run));
  assert(control.sharedSeconds >= control.delay, describe(run));
  assert.deepEqual(control.judged, { state: 'UNKNOWN', pair: null }, describe(run));
  assert.equal(control.rejected, false);
  assert.deepEqual(control.signals, { stock: null, shared: null }, describe(run));
  assert.equal(record.ratio.state, 'UNKNOWN', describe(run));
  assert.equal(list.cases[0].ratio.state, 'UNKNOWN');
  // The route summary of the two result files the Job archive takes.
  const results = join(root, 'route-results');
  mkdirSync(results);
  writeFileSync(join(results, 'receipt.json'), JSON.stringify({ route: 't2b-private-route-v1', run: 'failed-control', mode: 'cases',
    harnessExit: run.status, failedStep: null }));
  const scratchName = run.retained.slice(root.length + 1);
  const tar = spawnSync('tar', ['-czf', join(results, 'observations.tgz'), '-C', root, `${scratchName}/cases.json`, `${scratchName}/case-1.json`],
    { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const { buildSummary } = createRequire(import.meta.url)('./route-canary.cjs');
  const summary = await buildSummary({ mode: 'cases', results });
  assert.notEqual(summary.status, 'PASS');
  assert.deepEqual(summary.reasons, [], JSON.stringify(summary));
  assert.equal(summary.cases['case-1.timingControl.judged.state'], 'UNKNOWN');
  assert.equal(summary.cases['case-1.ratio.state'], 'UNKNOWN');
});

test('control 2: an empty case list is UNKNOWN, never PASS', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const run = runCases(root, clis, caseList(root, []), fx.repo);
  assert.equal(run.summary.state, 'UNKNOWN', describe(run));
  assert.match(run.summary.reason, /holds no cases/);
  assert.deepEqual(run.summary.cases, []);
  assert.equal(run.record, null);
  assert.equal(run.status, 2);
});

// L1 on the paths that fail before any sync: an unreadable case list quoting a
// label, a label whose commits are not full IDs, and a merge commit the clone
// lacks (Git's own error names it).
test('a failing case names itself by index only: no label or commit in stdout, stderr or the archive', t => {
  const clis = releaseClis();
  const label = 'Planted-L1-error-label';
  const absent = 'c0ffee1'.padEnd(40, '9');
  for (const [name, text, reason] of [
    ['unreadable list', fx => `{"version":1,"repo":"${repository}","cases":[{"label":"${label}","base":"${fx.base}"} oops]}`, /not readable JSON/],
    ['short commit', fx => JSON.stringify({ version: 1, repo: repository, cases: [{ label, base: fx.base.slice(0, 12), merge: fx.merge }] }),
      /case 1 needs distinct full base and merge/],
    ['absent merge', fx => JSON.stringify({ version: 1, repo: repository, cases: [{ label, base: fx.base, merge: absent }] }), /./],
  ]) {
    const root = scratch(t);
    const fx = fixture(root);
    const file = join(root, 'input', 'cases.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text(fx));
    const run = runCases(root, clis, file, fx.repo);
    assert.equal(run.summary?.state, 'UNKNOWN', `${name}: ${describe(run)}`);
    assert.match(run.record?.error?.reason ?? run.summary.reason, reason, `${name}: ${describe(run)}`);
    if (name === 'absent merge') assert.equal(run.record.error.stage, 'fixture', describe(run));
    assertNoCaseIdentity(run, root, observationMembers(root), [label, fx.base, fx.merge, absent]);
  }
});

// The cases Job reads its commits from the case list: its header names the
// candidate, and the list it downloaded by digest, not the fixture's pins.
test('the cases Job prints the case list digest, not the fixture pins', t => {
  const root = scratch(t);
  const lines = casesJobScript().split('\n');
  const header = lines.find(line => line.startsWith("printf 'Candidate "));
  const download = lines.findIndex(line => line.startsWith('gcloud storage cp ') && line.endsWith(' ./cases.json'));
  assert(header && download > 0, lines.join('\n'));
  const list = '{"planted":"case list"}\n';
  writeFileSync(join(root, 'cases.json'), list);
  const printed = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${header}\n${lines[download + 1]}`], {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(printed.status, 0, printed.stderr);
  const digest = createHash('sha256').update(list).digest('hex');
  assert.deepEqual(printed.stdout.match(/[0-9a-f]{40,}/g), ['a'.repeat(40), digest], printed.stdout);
});

test('ruling 191a: a missing record or scorer fails the gate, and the record gate passes only after its controls reject', async t => {
  const { judgeSyncRecords } = await cases();
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const run = runCases(root, clis, caseList(root, []), fx.repo);
  // The harness carries the scorer (timed-run-gate.mjs, from b2 70d00f18), so the run-level gate defers to each
  // case's timed syncs: it names the scorer and is not the missing-scorer FAIL.
  assert(existsSync(fileURLToPath(new URL('./timed-run-gate.mjs', import.meta.url))), 'the harness carries no timed-run-gate.mjs');
  assert.equal(run.summary.syncRecord?.scorer, 'timed-run-gate.mjs', describe(run));
  assert.notEqual(run.summary.syncRecord?.state, 'FAIL', describe(run));
  // Where a harness has no scorer, the gate fails (ruling 191a item 2), whether or not the engine writes records.
  for (const engineNamesRecord of [true, false]) {
    const missing = judgeSyncRecords({ gate: null, engineNamesRecord });
    assert.equal(missing.state, 'FAIL', JSON.stringify(missing));
    assert.match(missing.reason, /ruling 191a item 2/);
    assert.match(missing.reason, /no ruling 191a scorer/);
  }
  // Verdicts in the shape b1's syncRecordLedger(...).verdict() returns (timed-run-gate.mjs at f397d53a).
  const verdict = (state, failures = [], unknowns = []) => ({ state, failures, unknowns, syncs: [] });
  const rejected = ['a whole-graph evaluation injected', 'one record removed', 'one record corrupted'].map(name => ({ name, rejected: true }));
  for (const [name, input, state, reason] of [
    ['a missing record', { verdict: verdict('UNKNOWN', [], ['trial-1: missing']) }, 'FAIL', /191a item 2: .*trial-1: missing/],
    ['a refused route', { verdict: verdict('UNKNOWN', [], ['trial-2: refused:budget']) }, 'FAIL', /refused:budget/],
    ['a whole-graph evaluation', { verdict: verdict('FAIL', ['trial-3: wholeGraphSynthesisCalls']) }, 'FAIL', /wholeGraphSynthesisCalls/],
    ['no control ran', { verdict: verdict('PASS'), controls: [] }, 'UNKNOWN', /item 3/],
    ['a control the scorer did not reject', { verdict: verdict('PASS'), controls: rejected.map((control, i) => ({ ...control, rejected: i !== 1 })) },
      'UNKNOWN', /did not reject one record removed/],
    ['every record clean and every control rejected', { verdict: verdict('PASS'), controls: rejected }, 'PASS', /one record corrupted/],
  ]) {
    const judged = judgeSyncRecords({ gate: {}, engineNamesRecord: true, controls: rejected, ...input });
    assert.equal(judged.state, state, `${name}: ${JSON.stringify(judged)}`);
    assert.match(judged.reason, reason, name);
  }
});

test('control 3: a shared sync that dies with V8 heap text is FAIL SYNC_ABORTED', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const cli = wrapper(root, 'heap-abort', clis.cli, `if [ "$1" = sync ] && [ "$CODEGRAPH_DIR" = .codegraph-shared ]; then
  printf '\\n<--- Last few GCs --->\\n\\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n' >&2
  kill -ABRT $$
fi`);
  const run = runCases(root, { ...clis, cli, stockCli: null }, caseList(root, [{ label: 'heap-abort', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record?.aborted, describe(run));
  assert.equal(record.aborted.stage, 'timing');
  assert.match(record.aborted.reason, /ended by SIGABRT with V8 heap exhaustion/);
  assert.equal(record.state, 'FAIL');
  assert(record.reasons[0].startsWith('SYNC_ABORTED at timing'), describe(run));
  assert.equal(run.summary.state, 'FAIL');
  assert.equal(run.status, 1);
});

test('control 4: a replay forced onto the fallback route is FAIL naming the fallback reason', t => {
  const clis = releaseClis();
  const root = scratch(t);
  const fx = fixture(root);
  const force = join(root, 'force-fallback.cjs');
  writeFileSync(force, `const { join } = require('node:path');
if (require('node:worker_threads').isMainThread) {
  const replay = require(join(${JSON.stringify(clis.dist)}, 'shared', 'replay.js'));
  const original = replay.replayOverlay;
  replay.replayOverlay = function (options, ...rest) {
    return original.call(this, { ...options, forceExactReplay: true, sparsePublicationFallback: 'planted-forced-fallback' }, ...rest);
  };
}
`);
  const cli = wrapper(root, 'forced-fallback', clis.cli, `if [ "$1" = sync ] && [ "$CODEGRAPH_DIR" = .codegraph-shared ]; then
  NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--require ${force}"
  export NODE_OPTIONS
fi`);
  const run = runCases(root, { ...clis, cli, stockCli: null }, caseList(root, [{ label: 'forced-fallback', base: fx.base, merge: fx.merge }]), fx.repo);
  const { record } = run;
  assert(record, describe(run));
  assert.equal(record.work.state, 'FAIL', describe(run));
  assert(record.work.fallback.some(reason => reason.includes('sparsePublicationFallback (planted-forced-fallback)')), describe(run));
  assert.equal(record.state, 'FAIL');
  assert(record.reasons.some(reason => reason.startsWith('work: FAIL') && reason.includes('planted-forced-fallback')), describe(run));
  assert.equal(run.status, 1);
});

test('replay counters that were never recorded are UNKNOWN, not a pass or a fail', async () => {
  const { judgeWork } = await cases();
  assert.equal(judgeWork([], 0).state, 'UNKNOWN');
  assert.match(judgeWork([], 0).reason, /preload did not run/);
  assert.equal(judgeWork([{ type: 'preload' }], 0).state, 'UNKNOWN');
  assert.match(judgeWork([{ type: 'preload' }], 0).reason, /no replay attempt recorded/);
  assert.equal(judgeWork([{ type: 'preload' }, { type: 'replayOverlay', work: null }], 0).state, 'UNKNOWN');
  assert.equal(judgeWork([{ type: 'preload' }, { type: 'missing-export', module: 'shared/replay.js', key: 'replayOverlay' }], 0).state, 'UNKNOWN');
  assert.equal(judgeWork([{ type: 'preload' }, { type: 'replayOverlay-error', message: 'boom' }], 0).state, 'UNKNOWN');
  assert.equal(judgeWork([{ type: 'preload' }], 134).state, 'UNKNOWN');
});

// One attempt in the shape the clean fixture merge recorded (measured, keyed
// route, part of the raw references visited); each case changes one counter the
// way an engine fallback or a whole-population pass would.
const keyedAttempt = {
  measured: true,
  dependencyExecution: { route: 'keyed', producerVisits: 23, postingReads: 29, exactAttempts: 23, donorBytes: 0 },
  rawReferencePopulation: 35, rawReferencesVisited: 23, sealReferencesVisited: 0,
};
const attempt = (change = {}, extra = []) => [{ type: 'preload' }, { type: 'replayOverlay', work: { ...keyedAttempt, ...change } }, ...extra];
// settleBundleSynthesis's result (src/shared/replay-bundle-synthesis.ts at
// 14dd3352, its return statement), recorded by case-work.cjs's own function.
const engineSynthesis = {
  derivedPartitions: [{ boundary: 'b', pass: 'p', partition: 'x', reads: [] }], proposalReplacements: [], writes: 2,
  unscopedPasses: [], globalPasses: [],
  work: { priorProposals: {}, derivedPostings: { postingRowsRead: 1, maskReads: 0 }, goOwnership: {}, emitter: {},
    goFuncFieldReuse: 'not-checked', constAlias: undefined },
};
const settled = (change = {}) => ({ type: 'settleBundleSynthesis',
  ...createRequire(import.meta.url)('./case-work.cjs').synthesisRecord({ ...engineSynthesis, ...change }) });

// The delta review's probe (H1): without a measured population the check cannot
// tell keyed work from a whole-population pass, so it must not pass.
test('replay work that was not measured or has no reference population is UNKNOWN, never PASS', async () => {
  const { judgeWork } = await cases();
  const { rawReferencePopulation, rawReferencesVisited, sealReferencesVisited, ...countersAbsent } = keyedAttempt;
  const { measured, ...measuredAbsent } = keyedAttempt;
  const zero = { rawReferencePopulation: 0, rawReferencesVisited: 0, sealReferencesVisited: 0 };
  const probes = [
    ['population counters absent', countersAbsent, /rawReferencePopulation/],
    ['not measured, counters zero', { ...keyedAttempt, measured: false, ...zero }, /not measured/],
    ['not measured', { ...keyedAttempt, measured: false }, /not measured/],
    ['measured absent', measuredAbsent, /not measured/],
    ['measured, population zero', { ...keyedAttempt, ...zero }, /population 0/],
    ['a visited counter that is not a count', { ...keyedAttempt, rawReferencesVisited: '23' }, /rawReferencesVisited/],
  ].map(([name, work, reason]) => ({ name, reason, verdict: judgeWork([{ type: 'preload' }, { type: 'replayOverlay', work }], 0) }));
  assert.deepEqual(probes.map(({ name, verdict }) => `${name}: ${verdict.state}`), probes.map(({ name }) => `${name}: UNKNOWN`),
    JSON.stringify(probes.map(({ name, verdict }) => ({ name, state: verdict.state, reason: verdict.reason }))));
  for (const { name, reason, verdict } of probes) assert.match(verdict.reason, reason, name);
  // Control: the measured whole-population attempt of the probe stays FAIL.
  const every = judgeWork(attempt({ rawReferencesVisited: 35 }), 0);
  assert.equal(every.state, 'FAIL', JSON.stringify(every));
  assert.match(every.reason, /visited 35 of 35 raw references/);
});

test('each fallback route and each whole-population pass the engine records is FAIL naming it', async () => {
  const { judgeWork } = await cases();
  assert.equal(judgeWork(attempt(), 0).state, 'PASS');
  assert.equal(judgeWork(attempt({ affectedExecution: { result: 'used', producers: 3 } }), 0).state, 'PASS', 'a used affected route is incremental work');
  assert.equal(judgeWork(attempt({}, [settled()]), 0).state, 'PASS');
  for (const [name, records, reason] of [
    ['dependency fallback', attempt({ dependencyExecution: { ...keyedAttempt.dependencyExecution, route: 'fallback', reason: 'changed-dependency-slot-shape' } }),
      /dependencyExecution fallback \(changed-dependency-slot-shape\)/],
    ['sparse publication fallback', attempt({ sparsePublicationFallback: 'unsealed-candidate' }), /sparsePublicationFallback \(unsealed-candidate\)/],
    ['transitive fallback', attempt({ transitiveExecution: { result: 'fallback', reason: 'unreadable-phase-proof' } }),
      /transitiveExecution fallback \(unreadable-phase-proof\)/],
    ['affected fallback', attempt({ affectedExecution: { result: 'fallback', reason: 'post-extract-or-resolver-scope' } }),
      /affectedExecution fallback \(post-extract-or-resolver-scope\)/],
    ['every raw reference visited', attempt({ rawReferencesVisited: 35 }), /visited 35 of 35 raw references/],
    ['every raw reference sealed', attempt({ sealReferencesVisited: 35 }), /visited 35 of 35 raw references/],
    ['whole-graph callback synthesis', attempt({}, [{ type: 'synthesizeCallbackEdges', wholeGraphEvaluator: true }]), /whole-graph callback synthesis/],
    ['global synthesis pass', attempt({}, [settled({ globalPasses: ['callbacks'] })]), /global passes \["callbacks"\]/],
    ['no keyed work', attempt({ dependencyExecution: { route: 'keyed', producerVisits: 0, postingReads: 0, exactAttempts: 0, donorBytes: 0 } }),
      /no positive incremental work/],
  ]) {
    const verdict = judgeWork(records, 0);
    assert.equal(verdict.state, 'FAIL', `${name}: ${JSON.stringify(verdict)}`);
    assert.match(verdict.reason, reason, name);
  }
});

// The engine's ReplayWork record (src/shared/replay-facts.ts createReplayWork at
// composition 14dd3352) with the keyed route the clean fixture merge takes. The
// check reads every field the engine writes: a field or value it cannot
// classify is UNKNOWN (M1), and each field that can carry a fallback or a
// whole-population pass, planted in the engine's own shape, is FAIL naming it.
test('an unclassified replay work field or value is UNKNOWN, and each engine fallback field is FAIL naming it', async () => {
  const { judgeWork } = await cases();
  const engineWork = {
    grouped: true, measured: true, groupsAdmitted: 0, groupReferencesAdmitted: 0, rawEdgeGroupsAdmitted: 0,
    rawReferencePopulation: 35, rawReferencesVisited: 23, tempReferencesWritten: 0, mainReferencesWritten: 0,
    edgeInsertAttempts: 0, baseEdgesActivated: 0, mainEdgesWritten: 0, sealReferencesVisited: 0, sealEdgesVisited: 0,
    groupRejections: { noProof: 0, contactChanged: 0, batchChanged: 0, probeChanged: 0 },
    goFuncField: { result: 'not-attempted', checks: 0, edgeSeeks: 0, nodeSeeks: 0, proposals: 0 },
    dependencyExecution: keyedAttempt.dependencyExecution,
  };
  const { groupsAdmitted, groupReferencesAdmitted, groupRejections, ...withoutGroups } = engineWork;
  const judged = work => judgeWork([{ type: 'preload' }, { type: 'replayOverlay', work }], 0);
  const probes = [
    // Fields that classify as route accounting, not a fallback.
    ['the engine record on the keyed route', engineWork, 'PASS', /keyed incremental work 75/],
    ['no group counters (b2 deletes them)', withoutGroups, 'PASS', /keyed incremental work/],
    ['references rejected from group reuse', { ...engineWork, groupRejections: { ...groupRejections, contactChanged: 2 } }, 'PASS', /keyed/],
    ['a successful overlay producer seek', { ...engineWork, overlayAffectedReferences: { postingsVisited: 4, producers: 2,
      pathsCompared: 1, pathsVisited: 1, fallback: 'incomplete-overlay-proof' } }, 'PASS', /keyed/],
    ['Go func-field reuse', { ...engineWork, goFuncField: { ...engineWork.goFuncField, result: 'reused', checks: 3 } }, 'PASS', /keyed/],
    // A field or value the check cannot classify.
    ['a planted field', { ...engineWork, plantedField: 1 }, 'UNKNOWN', /plantedField/],
    ['a planted dependency route', { ...engineWork, dependencyExecution: { ...engineWork.dependencyExecution, route: 'planted' } },
      'UNKNOWN', /dependencyExecution\.route "planted"/],
    ['a planted dependency field', { ...engineWork, dependencyExecution: { ...engineWork.dependencyExecution, plantedCount: 1 } },
      'UNKNOWN', /dependencyExecution\.plantedCount/],
    ['a planted Go func-field result', { ...engineWork, goFuncField: { ...engineWork.goFuncField, result: 'planted' } },
      'UNKNOWN', /goFuncField\.result "planted"/],
    ['a planted overlay seek word', { ...engineWork, overlayAffectedReferences: { postingsVisited: 0, producers: 0, fallback: 'planted' } },
      'UNKNOWN', /overlayAffectedReferences\.fallback "planted"/],
    ['a counter that is not a count', { ...engineWork, mainEdgesWritten: -1 }, 'UNKNOWN', /mainEdgesWritten/],
    // Each engine field that carries a fallback or a whole-population pass.
    ['affected references without a proof (replay-reference-groups.ts AffectedReferenceFallback)',
      { ...engineWork, affectedReferences: { postingsVisited: 4, producers: 0, fallback: 'missing-base-proof' } },
      'FAIL', /affectedReferences fallback \(missing-base-proof\)/],
    ['Go func-field pass unavailable (go-func-field-replay.ts)', { ...engineWork, goFuncField: { ...engineWork.goFuncField, result: 'unavailable' } },
      'FAIL', /goFuncField unavailable/],
    ['Go func-field pass mismatch', { ...engineWork, goFuncField: { ...engineWork.goFuncField, result: 'mismatch', changedInput: 'method' } },
      'FAIL', /goFuncField mismatch/],
    ['C/C++ language gate flip (scoped-c-fnptr-synthesis.ts CFnPtrReplayWork)', { ...engineWork, cFnPtr: { evaluatedFiles: 3,
      evaluationRounds: 1, postingRows: 0, externalProbeRevalidations: 0, languageGateMembers: 12, proposalsReplaced: 0 } },
      'FAIL', /cFnPtr languageGateMembers 12/],
    ['a whole-domain synthesis partition (c4 replay-facts.ts SynthesisWork)', { ...engineWork, synthesis: { activitySeeks: 2,
      passes: { cFnPtr: { active: true, partitionsSelected: ['#domain'], partitionsEvaluated: ['#domain'], evaluatorCalls: 1 } } } },
      'FAIL', /synthesis pass cFnPtr partition "#domain"/],
  ].map(([name, work, state, reason]) => ({ name, state, reason, verdict: judged(work) }));
  assert.deepEqual(probes.map(({ name, verdict }) => `${name}: ${verdict.state}`), probes.map(({ name, state }) => `${name}: ${state}`),
    JSON.stringify(probes.map(({ name, verdict }) => ({ name, state: verdict.state, reason: verdict.reason }))));
  for (const { name, reason, verdict } of probes) assert.match(verdict.reason, reason, name);
  // The case record keeps each attempt's whole work record, planted field included.
  assert.deepEqual(probes[5].verdict.replayWork, [{ ...engineWork, plantedField: 1 }]);
});

test('a bundle synthesis that leaves a pass unscoped or returns a key the check does not know is not PASS', async () => {
  const { judgeWork } = await cases();
  const result = engineSynthesis;
  const judged = change => judgeWork(attempt({}, [settled(change)]), 0);
  const probes = [
    ['the engine result, every pass scoped', {}, 'PASS', /keyed/],
    ['an unscoped pass', { unscopedPasses: ['goFuncField'] }, 'FAIL', /unscoped passes \["goFuncField"\]/],
    ['a global pass', { globalPasses: ['emitterEdges'] }, 'FAIL', /global passes \["emitterEdges"\]/],
    ['a whole-domain partition (c4 work.synthesis)', { work: { ...result.work, synthesis: { activitySeeks: 0,
      passes: { callbacks: { active: true, partitionsSelected: [''], partitionsEvaluated: [], evaluatorCalls: 1 } } } } },
      'FAIL', /synthesis pass callbacks partition ""/],
    ['a planted result key', { plantedResult: true }, 'UNKNOWN', /plantedResult/],
    ['a planted work key', { work: { ...result.work, plantedWork: 1 } }, 'UNKNOWN', /work\.plantedWork/],
  ].map(([name, change, state, reason]) => ({ name, state, reason, verdict: judged(change) }));
  assert.deepEqual(probes.map(({ name, verdict }) => `${name}: ${verdict.state}`), probes.map(({ name, state }) => `${name}: ${state}`),
    JSON.stringify(probes.map(({ name, verdict }) => ({ name, state: verdict.state, reason: verdict.reason }))));
  for (const { name, reason, verdict } of probes) assert.match(verdict.reason, reason, name);
  assert.equal(judgeWork(attempt({}, [{ type: 'settleBundleSynthesis', work: result.work, globalPasses: [], unscopedPasses: [] }]), 0).state,
    'UNKNOWN', 'a synthesis record without its result keys cannot be read closed-world');
});

// Timed pairs as runCase writes finished ones: each arm's sync exited 0.
const pairs = (shared, stock) => shared.map((seconds, i) => ({ trial: i + 1, checked: true,
  arms: { shared: { seconds, exit: 0 }, ...(stock ? { stock: { seconds: stock[i], exit: 0 } } : {}) } }));

test('each shared time must be under 1.5 times its paired stock, and a shared median above 20 s misses the estimate', async () => {
  const { judgeTiming } = await cases();
  const stock = [10, 10, 10, 10, 10];
  const clean = judgeTiming(pairs([12, 13, 14, 11, 14.5], stock), true);
  assert.equal(clean.ratio.state, 'PASS', JSON.stringify(clean.ratio));
  assert.equal(clean.timing.sharedMedianSeconds, 13);
  assert.equal(clean.ratio.value, 1.3);
  assert.equal(clean.estimate.state, 'MET');
  // The medians are 1.2 times apart, but trial 3's shared time is 1.6 times its stock.
  const onePair = judgeTiming(pairs([12, 12, 16, 12, 12], stock), true);
  assert.equal(onePair.ratio.state, 'FAIL', JSON.stringify(onePair.ratio));
  assert.match(onePair.ratio.reason, /^trial 3 shared is 1\.600 times its paired stock/);
  assert.equal(judgeTiming(pairs([12, 12, 15, 12, 12], stock), true).ratio.state, 'FAIL', 'under 1.5, not at it');
  const noStock = judgeTiming(pairs([12, 13, 14, 11, 14.5]), null);
  assert.equal(noStock.ratio.state, 'UNKNOWN');
  assert.match(noStock.ratio.reason, /no stock CLI/);
  assert.equal(noStock.estimate.state, 'MET');
  assert.equal(judgeTiming(pairs([20, 20, 20, 30, 30]), null).estimate.state, 'MET', 'a median of 20 s is not above 20 s');
  assert.equal(judgeTiming(pairs([20, 21, 21, 30, 30]), null).estimate.state, 'MISSED');
  const unchecked = pairs([12, 13, 14, 11, 14.5], stock);
  unchecked[4].checked = false;
  for (const samples of [unchecked, pairs([12, 13, 14, 11], stock.slice(0, 4))]) {
    const verdict = judgeTiming(samples, true);
    assert.deepEqual([verdict.timing.state, verdict.ratio.state, verdict.estimate.state], ['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
  }
});

// cases.mjs header: the 1.5x clause's red control is a shared sync delayed to 1.5 times a fresh stock sync plus 1 s,
// judged by judgeTiming in place of trial 1, and it must FAIL.
test('the 1.5x red control rejects its delayed shared sync only when both syncs exited 0 and the shared one took the delay', async () => {
  const { judgeTimingControl } = await cases();
  const stock = [10, 10, 10, 10, 10];
  const samples = pairs([12, 13, 14, 11, 14.5], stock);
  // A stock sync of 8 s sets a delay of 1.5 * 8 + 1 = 13 s.
  const control = judgeTimingControl(samples, { seconds: 8, status: 0 }, { seconds: 13, status: 0 });
  assert.equal(control.delay, 13);
  assert.deepEqual([control.stockSeconds, control.sharedSeconds, control.exits], [8, 13, { stock: 0, shared: 0 }]);
  assert.deepEqual([control.judged.state, control.judged.pair], ['FAIL', { trial: 1, value: 13 / 8 }]);
  assert.equal(control.rejected, true);
  const notRejected = [
    ['the delayed shared sync exited 1', samples, { seconds: 8, status: 0 }, { seconds: 13, status: 1 }],
    ['the stock sync exited 1', samples, { seconds: 8, status: 1 }, { seconds: 13, status: 0 }],
    // 12.5 s is over 1.5 times 8 s, so the clause FAILs the pair, but short of the 13 s delay.
    ['the shared sync ended before its delay', samples, { seconds: 8, status: 0 }, { seconds: 12.5, status: 0 }],
    ['one timed pair fewer', samples.slice(1), { seconds: 8, status: 0 }, { seconds: 13, status: 0 }],
    ['no stock time', samples, { status: 0 }, { seconds: 13, status: 0 }],
  ].filter(([, pairsOf, stockRun, sharedRun]) => judgeTimingControl(pairsOf, stockRun, sharedRun).rejected !== false)
    .map(([what]) => what);
  assert.deepEqual(notRejected, []);
});

// cases.mjs cliUnanswered: a command's fresh result is an answer only when it exited 0 with output, or, for
// `cycles --json`, exited 1 with its cycles (src/bin/codegraph.ts: `exits 1 when there are any`).
test('a CLI command counts only when the fresh arm answered it: exit 0 with output, or cycles exit 1 with its cycles', async () => {
  const { cliUnanswered } = await cases();
  const result = (status, stdout = '', stderr = '') => ({ status, signal: status === null ? 'SIGKILL' : null,
    stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) });
  const cyclesJson = count => JSON.stringify({ count, cycles: Array.from({ length: count }, (_, i) => [`src/a${i}.ts`, `src/b${i}.ts`]) });
  const callers = ['callers', 'anchor', '--file', 'src/core.ts'];
  const cycles = ['cycles', '--json'];
  const answered = [
    ['callers exit 0 with output', callers, result(0, 'Callers of anchor\n')],
    ['cycles exit 0 with no cycle', cycles, result(0, cyclesJson(0))],
    ['cycles exit 1 with two cycles', cycles, result(1, cyclesJson(2))],
  ];
  const unanswered = [
    ['callers exit 1 with an error', callers, result(1, '', "error: unknown command 'callers'\n")],
    ['callers exit 1 with output', callers, result(1, 'Callers of anchor\n')],
    ['callers exit 0 with no output', callers, result(0)],
    ['callers killed', callers, result(null, 'Callers of anchor\n')],
    ['cycles exit 1 with an error', cycles, result(1, '', 'cycles failed: database is locked\n')],
    ['cycles exit 1 with no cycle', cycles, result(1, cyclesJson(0))],
    ['cycles exit 0 with two cycles', cycles, result(0, cyclesJson(2))],
    ['cycles exit 2 with two cycles', cycles, result(2, cyclesJson(2))],
    ['cycles exit 0 with JSON that has no count', cycles, result(0, JSON.stringify({ error: 'no index' }))],
    ['cycles exit 1 with a count its cycles do not hold', cycles, result(1, JSON.stringify({ count: 2, cycles: [] }))],
  ];
  const problems = [
    ...answered.filter(([, args, value]) => cliUnanswered(args, value) !== null).map(([what]) => `${what}: not an answer`),
    ...unanswered.filter(([, args, value]) => typeof cliUnanswered(args, value) !== 'string').map(([what]) => `${what}: an answer`),
  ];
  assert.deepEqual(problems, []);
});

// The case reads its symbol from the fresh index, so `query <symbol> --json` must name it. Its answer is a JSON array
// of matches, each `{ node, ...match }` with the node's `name` (src/bin/codegraph.ts query), and `[]` when nothing
// matches. Other commands keep their empty answers: no callers, no cycles.
test('a JSON query counts only when its answer names the symbol it looked up', async () => {
  const { cliUnanswered } = await cases();
  const result = (status, stdout = '') => ({ status, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.from('') });
  const match = name => ({ node: { id: `function:src/core.ts:${name}:3`, kind: 'function', name, filePath: 'src/core.ts', startLine: 3 },
    score: 12.5 });
  const query = ['query', 'anchor', '--json'];
  // The node the case selected from the fresh index (cases.mjs runCase, the cli boundary).
  const selected = { id: 'function:src/core.ts:anchor:3', name: 'anchor', kind: 'function', file: 'src/core.ts', line: 3 };
  const answered = [
    ['a JSON query that names the symbol', query, result(0, JSON.stringify([match('anchor')], null, 2))],
    ['a JSON query that names the symbol among others', query, result(0, JSON.stringify([match('anchorage'), match('anchor')]))],
    ['a text query with no match', ['query', 'anchor'], result(0, 'No results found for "anchor"\n')],
    ['callers with no caller', ['callers', 'anchor', '--file', 'src/core.ts'], result(0, 'No callers found for "anchor"\n')],
  ];
  const unanswered = [
    ['a JSON query with no match', query, result(0, '[]\n')],
    ['a JSON query that names another symbol', query, result(0, JSON.stringify([match('anchorage')]))],
    ['a JSON query whose matches have no node', query, result(0, JSON.stringify([{ name: 'anchor' }]))],
    ['a JSON query that is not a list', query, result(0, JSON.stringify(match('anchor')))],
    ['a JSON query that is not JSON', query, result(0, 'anchor\n')],
  ];
  const problems = [
    ...answered.filter(([, args, value]) => cliUnanswered(args, value, selected) !== null).map(([what]) => `${what}: not an answer`),
    ...unanswered.filter(([, args, value]) => typeof cliUnanswered(args, value, selected) !== 'string').map(([what]) => `${what}: an answer`),
  ];
  assert.deepEqual(problems, []);
});

// What runCase writes for a finished timed pair: trial n at place n, `checked` true, and each arm's sync exited 0
// in a finite positive time (pair.arms[name] = { seconds, exit, ... }). judgeTiming takes nothing else as a
// measurement: with any other pair, the timing, the ratio and the estimate are all UNKNOWN.
test('a timed pair counts only as trial n at place n, checked, with each arm exited 0 in a finite positive time', async () => {
  const { judgeTiming } = await cases();
  const timed = ({ stock = true } = {}) => [12, 13, 14, 11, 14.5].map((seconds, i) => ({ trial: i + 1, checked: true,
    arms: { shared: { seconds, exit: 0, signal: null }, ...(stock ? { stock: { seconds: 10, exit: 0, signal: null } } : {}) } }));
  const at = (index, change, options) => { const samples = timed(options); change(samples[index], samples); return samples; };
  // Controls: the same pairs as runCase writes them are measured, with and without a stock arm.
  assert.equal(judgeTiming(timed(), true).ratio.state, 'PASS');
  assert.equal(judgeTiming(timed({ stock: false }), null).timing.state, 'MEASURED');
  const variants = [
    ['a shared sync that exited 137', at(2, pair => { pair.arms.shared.exit = 137; }), true],
    ['a stock sync that exited 1', at(2, pair => { pair.arms.stock.exit = 1; }), true],
    ['a pair without its exits', at(2, pair => { delete pair.arms.shared.exit; delete pair.arms.stock.exit; }), true],
    ['a shared sync killed by a signal', at(1, pair => { pair.arms.shared.exit = null; pair.arms.shared.signal = 'SIGKILL'; }), true],
    ['negative times', at(0, pair => { pair.arms.shared.seconds = -2; pair.arms.stock.seconds = -3; }), true],
    ['a stock sync that took no time', at(0, pair => { pair.arms.stock.seconds = 0; }), true],
    ['a shared time given as text', at(0, pair => { pair.arms.shared.seconds = '12'; }), true],
    ['a shared sync without a time', at(0, pair => { pair.arms.shared.seconds = null; }), true],
    ['an infinite shared time', at(0, pair => { pair.arms.shared.seconds = Infinity; }), true],
    ['a pair checked as text', at(3, pair => { pair.checked = 'true'; }), true],
    ['a pair without its arms', at(3, pair => { delete pair.arms; }), true],
    ['trial 4 timed twice, trial 5 never', at(4, pair => { pair.trial = 4; }), true],
    ['trials 1 and 2 out of place', at(0, (pair, samples) => { [samples[0].trial, samples[1].trial] = [2, 1]; }), true],
    ['trials numbered from 0', at(0, (pair, samples) => samples.forEach((each, i) => { each.trial = i; })), true],
    ['no list of pairs', undefined, true],
    ['a shared sync that exited 137 with no stock arm', at(2, pair => { pair.arms.shared.exit = 137; }, { stock: false }), null],
    ['a shared sync without a time with no stock arm', at(2, pair => { pair.arms.shared.seconds = null; }, { stock: false }), null],
  ];
  const problems = [];
  for (const [what, samples, stock] of variants) {
    let verdict;
    try {
      verdict = judgeTiming(samples, stock);
    } catch (error) {
      problems.push(`${what}: threw ${error.message}`);
      continue;
    }
    const states = [verdict.timing.state, verdict.ratio.state, verdict.estimate.state];
    if (!states.every(state => state === 'UNKNOWN')) problems.push(`${what}: ${states.join(' ')}`);
  }
  assert.deepEqual(problems, []);
});

// The red control measured what it judges only when its stock and delayed shared syncs each exited 0 in a finite
// positive time: it sets no delay from a stock time it did not measure, and rejects nothing it did not measure.
test('the 1.5x red control rejects nothing it did not measure: each of its syncs exited 0 in a finite positive time', async () => {
  const { judgeTimingControl } = await cases();
  const samples = pairs([12, 13, 14, 11, 14.5], [10, 10, 10, 10, 10]);
  // Control: a stock sync of 8 s sets a delay of 13 s, and a shared sync of 13 s is rejected.
  assert.equal(judgeTimingControl(samples, { seconds: 8, status: 0 }, { seconds: 13, status: 0 }).rejected, true);
  const variants = [
    ['a stock sync that took no time', { seconds: 0, status: 0 }, { seconds: 2, status: 0 }],
    ['a stock sync with a negative time', { seconds: -2, status: 0 }, { seconds: 2, status: 0 }],
    ['times given as text', { seconds: '8', status: 0 }, { seconds: '13', status: 0 }],
    ['a shared time given as text', { seconds: 8, status: 0 }, { seconds: '13', status: 0 }],
    ['an infinite shared time', { seconds: 8, status: 0 }, { seconds: Infinity, status: 0 }],
    ['a stock sync without its exit', { seconds: 8 }, { seconds: 13, status: 0 }],
    ['a shared sync killed by a signal', { seconds: 8, status: 0 }, { seconds: 13, status: null }],
  ];
  const problems = [];
  for (const [what, stockRun, sharedRun] of variants) {
    const control = judgeTimingControl(samples, stockRun, sharedRun);
    if (control.rejected !== false) problems.push(`${what}: rejected ${control.rejected}`);
    if (what.startsWith('a stock sync') && control.delay !== null) problems.push(`${what}: a delay of ${control.delay}`);
  }
  assert.deepEqual(problems, []);
});

// The case reads the node it queries from the fresh index (its id, name, kind, file and first line), so the JSON
// query's answer must hold that node. A node of the same name in another file, or at another line, or with another
// id, kind or name, is another symbol: no answer. Without the node the case selected, a JSON query has no answer.
test('a JSON query counts only when its answer holds the node the case selected, not a namesake', async () => {
  const { cliUnanswered } = await cases();
  const result = stdout => ({ status: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.from('') });
  const selected = { id: 'function:0123456789abcdef', name: 'anchor', kind: 'function', file: 'src/core.ts', line: 3 };
  const node = change => ({ node: { id: selected.id, kind: 'function', name: 'anchor', qualifiedName: 'anchor', filePath: 'src/core.ts',
    language: 'typescript', startLine: 3, endLine: 3, ...change }, score: 12.5 });
  const namesake = { id: 'function:fedcba9876543210', filePath: 'src/not-the-changed-file.ts', startLine: 1 };
  const query = ['query', 'anchor', '--json'];
  const answered = [
    ['the selected node', [node({})]],
    ['the selected node after a namesake', [node(namesake), node({})]],
  ];
  const unanswered = [
    ['a namesake in another file', [node(namesake)]],
    ['a namesake in the same file at another line', [node({ id: 'function:00000000000000ff', startLine: 9 })]],
    ['the selected file, name and line under another id', [node({ id: 'synthetic-namesake' })]],
    ['the selected id under another file', [node({ filePath: 'src/not-the-changed-file.ts' })]],
    ['the selected id under another line', [node({ startLine: 4 })]],
    ['the selected id under another kind', [node({ kind: 'method' })]],
    ['the selected id under another name', [node({ name: 'anchorage' })]],
  ];
  const problems = [
    ...answered.filter(([, matches]) => cliUnanswered(query, result(JSON.stringify(matches)), selected) !== null)
      .map(([what]) => `${what}: not an answer`),
    ...unanswered.filter(([, matches]) => typeof cliUnanswered(query, result(JSON.stringify(matches)), selected) !== 'string')
      .map(([what]) => `${what}: an answer`),
  ];
  if (typeof cliUnanswered(query, result(JSON.stringify([node({})]))) !== 'string') problems.push('no selected node: an answer');
  assert.deepEqual(problems, []);
});

// cases.mjs cliSymbol picks the node the cli boundary reads, and jsonQuery the JSON query for it. A node the case can
// read is a function or method of a changed file whose name starts with a letter. Of those, in the order of the
// changed files and then by line, it is the first whose full-text matches of its kind number at most the 1,000 the
// query asks for (review 5: the query stays bounded), so that the query lists every match and with them the node;
// else the first, whose bounded answer the exact-node check (cliUnanswered) judges. The CLI's full-text query takes
// each word of the name as a prefix in a node's id, name, qualified name, docstring and signature, and drops the
// words AND, OR, NOT and NEAR (src/db/queries.ts searchNodesFTS): a name of only those has no full-text query, no
// count, and is passed over. Each database here is made with the release's own schema.
test('the cli boundary reads the first changed function or method its bounded JSON query lists in full, else the first', async () => {
  const { cliSymbol, jsonQuery } = await cases();
  const schema = readFileSync(join(releaseClis().dist, 'db', 'schema.sql'), 'utf8');
  // src/a.ts holds _hidden (line 1), crowded (line 2) and roomy (line 3), src/b.ts the method other (line 1), src/c.ts
  // the method not (line 1) and the function next (line 2), and src/crowd.ts the crowd, each [kind, name, docstring].
  const pick = (paths, crowd) => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schema);
      const insert = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line,
        start_column, end_column, docstring, updated_at) VALUES (?, ?, ?, ?, ?, 'typescript', ?, ?, 0, 1, ?, 1)`);
      const add = (id, kind, name, file, line, docstring = null) => insert.run(id, kind, name, name, file, line, line, docstring);
      add('function:a-hidden', 'function', '_hidden', 'src/a.ts', 1);
      add('function:a-crowded', 'function', 'crowded', 'src/a.ts', 2);
      add('function:a-roomy', 'function', 'roomy', 'src/a.ts', 3);
      add('method:b-other', 'method', 'other', 'src/b.ts', 1);
      add('method:c-not', 'method', 'not', 'src/c.ts', 1);
      add('function:c-next', 'function', 'next', 'src/c.ts', 2);
      crowd.forEach(([kind, name, docstring], i) => add(`crowd:${i}`, kind, name, 'src/crowd.ts', i + 1, docstring));
      const symbol = cliSymbol(db, paths);
      return symbol && { ...symbol };
    } finally { db.close(); }
  };
  const many = (count, kind, name, docstring = null) => Array.from({ length: count }, (_, i) => [kind, name(i), docstring]);
  const crowded = { id: 'function:a-crowded', name: 'crowded', kind: 'function', file: 'src/a.ts', line: 2 };
  const roomy = { id: 'function:a-roomy', name: 'roomy', kind: 'function', file: 'src/a.ts', line: 3 };
  const other = { id: 'method:b-other', name: 'other', kind: 'method', file: 'src/b.ts', line: 1 };
  const next = { id: 'function:c-next', name: 'next', kind: 'function', file: 'src/c.ts', line: 2 };
  const choices = [
    ['no crowd: the first function by line whose name starts with a letter', ['src/a.ts'], [], crowded],
    ['999 functions crowded0 to crowded998: 1,000 matches, at the bound', ['src/a.ts'], many(999, 'function', i => `crowded${i}`), crowded],
    ['1,000 functions crowded0 to crowded999: 1,001 matches, past the bound', ['src/a.ts'], many(1000, 'function', i => `crowded${i}`), roomy],
    ['1,000 functions whose docstring says crowded: past the bound', ['src/a.ts'], many(1000, 'function', i => `filler${i}`, 'crowded'), roomy],
    ['1,000 constants crowded0 to crowded999: another kind, no crowd', ['src/a.ts'], many(1000, 'constant', i => `crowded${i}`), crowded],
    ['both functions of the changed file past the bound: the first', ['src/a.ts'],
      [...many(1000, 'function', i => `crowded${i}`), ...many(1000, 'function', i => `roomy${i}`)], crowded],
    ['the changed files in their order: the method of the first', ['src/b.ts', 'src/a.ts'], [], other],
    ['1,000 methods other0 to other999: the next changed file', ['src/b.ts', 'src/a.ts'], many(1000, 'method', i => `other${i}`), crowded],
    ['the method not, a name with no full-text query: the next function', ['src/c.ts'], [], next],
    ['no function or method in the changed files', ['src/none.ts'], [], undefined],
  ];
  const problems = choices.map(([what, paths, crowd, want]) => [what, pick(paths, crowd), want])
    .filter(([, got, want]) => JSON.stringify(got) !== JSON.stringify(want))
    .map(([what, got, want]) => `${what}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  assert.deepEqual(problems, []);
  assert.deepEqual(jsonQuery(roomy), ['query', 'roomy', '--json', '--kind', 'function', '--limit', '1000']);
  assert.deepEqual(jsonQuery(other), ['query', 'other', '--json', '--kind', 'method', '--limit', '1000']);
});

// Review 4 finding A: the timer (peak-rss.py) records how a sync ended as an exit status or as the signal that ended
// it, never both. A timed sync, or a red control sync, that states a signal measured nothing, beside exit 0 or not,
// and one that states neither an exit nor a signal measured nothing. Each input of the rule: the shared and stock
// arm of a timed pair (judgeTiming), and the stock and delayed shared sync of the red control (judgeTimingControl).
test('a timed or red control sync that states a terminating signal measured nothing, even beside exit 0, and neither is no measurement', async () => {
  const { judgeTiming, judgeTimingControl } = await cases();
  const timed = () => [12, 13, 14, 11, 14.5].map((seconds, i) => ({ trial: i + 1, checked: true,
    arms: { shared: { seconds, exit: 0, signal: null }, stock: { seconds: 10, exit: 0, signal: null } } }));
  const runs = () => ({ stock: { seconds: 8, status: 0, signal: null }, shared: { seconds: 13, status: 0, signal: null } });
  // Controls: the pairs as runCase writes them are measured, and the control over its two finished syncs rejects.
  assert.equal(judgeTiming(timed(), true).ratio.state, 'PASS');
  const clean = judgeTimingControl(timed(), runs().stock, runs().shared);
  assert.deepEqual([clean.judged, clean.rejected], [{ state: 'FAIL', pair: { trial: 1, value: 1.625 } }, true]);
  const ends = [
    ['SIGKILL beside exit 0', { exit: 0, signal: 'SIGKILL' }],
    ['SIGTERM beside exit 0', { exit: 0, signal: 'SIGTERM' }],
    ['an empty signal name beside exit 0', { exit: 0, signal: '' }],
    ['signal number 9 beside exit 0', { exit: 0, signal: 9 }],
    ['SIGKILL and no exit', { exit: null, signal: 'SIGKILL' }],
    ['neither an exit nor a signal', { exit: null, signal: null }],
  ];
  const problems = [];
  if (JSON.stringify(clean.signals) !== JSON.stringify({ stock: null, shared: null })) problems.push(`the record keeps signals ${JSON.stringify(clean.signals)}`);
  for (const [end, { exit, signal }] of ends) {
    for (const arm of ['shared', 'stock']) {
      const samples = timed();
      Object.assign(samples[2].arms[arm], { exit, signal });
      const verdict = judgeTiming(samples, true);
      const states = [verdict.timing.state, verdict.ratio.state, verdict.estimate.state];
      if (!states.every(state => state === 'UNKNOWN')) problems.push(`a timed ${arm} sync, ${end}: ${states.join(' ')}`);
      const control = runs();
      control[arm] = { ...control[arm], status: exit, signal };
      const judged = judgeTimingControl(timed(), control.stock, control.shared);
      if (judged.rejected !== false || judged.judged.state !== 'UNKNOWN' || judged.judged.pair !== null) {
        problems.push(`a red control ${arm} sync, ${end}: ${JSON.stringify(judged.judged)} rejected ${judged.rejected}`);
      }
      if (judged.signals?.[arm] !== signal) problems.push(`a red control ${arm} sync, ${end}: the record keeps signal ${judged.signals?.[arm]}`);
    }
  }
  assert.deepEqual(problems, []);
});

// Review 4 finding A: the red control judges pair 1 with its own stock and delayed shared syncs. Over a sync that
// failed or measured nothing it has no verdict and no pair: judged UNKNOWN, never PASS, and it rejects nothing.
test('the 1.5x red control over a sync that failed or measured nothing judges no pair: UNKNOWN, never PASS, and rejects nothing', async () => {
  const { judgeTimingControl } = await cases();
  const samples = pairs([12, 13, 14, 11, 14.5], [10, 10, 10, 10, 10]);
  const stock = { seconds: 8, status: 0, signal: null };
  // Controls: a delayed shared sync of 13 s that finished is FAIL on pair 1 (13 / 8 s) and rejected; one of 10 s is
  // PASS on pair 1 (10 / 8 s) and not rejected, a verdict on two measured syncs.
  const rejected = judgeTimingControl(samples, stock, { seconds: 13, status: 0, signal: null });
  assert.deepEqual([rejected.judged, rejected.rejected], [{ state: 'FAIL', pair: { trial: 1, value: 1.625 } }, true]);
  const short = judgeTimingControl(samples, stock, { seconds: 10, status: 0, signal: null });
  assert.deepEqual([short.judged, short.rejected], [{ state: 'PASS', pair: { trial: 1, value: 1.25 } }, false]);
  const failed = [
    // The reviewer's: each pair 2 s shared and 3 s stock, and a delayed shared sync that exited 137 after 2 s.
    ['a delayed shared sync that exited 137 in 2 s against stock 3 s', pairs([2, 2, 2, 2, 2], [3, 3, 3, 3, 3]),
      { seconds: 3, status: 0 }, { seconds: 2, status: 137 }],
    ['a delayed shared sync that exited 137 after its delay', samples, stock, { seconds: 13, status: 137, signal: null }],
    ['a delayed shared sync that exited 1 before its delay', samples, stock, { seconds: 10, status: 1, signal: null }],
    ['a stock sync that exited 1', samples, { ...stock, status: 1 }, { seconds: 13, status: 0, signal: null }],
    ['a stock sync that a signal ended', samples, { seconds: 8, status: null, signal: 'SIGKILL' }, { seconds: 13, status: 0, signal: null }],
    ['a delayed shared sync that a signal ended', samples, stock, { seconds: 13, status: null, signal: 'SIGKILL' }],
    ['a delayed shared sync without its exit', samples, stock, { seconds: 13 }],
    ['a delayed shared sync that took no time', samples, stock, { seconds: 0, status: 0, signal: null }],
    ['a delayed shared time given as text', samples, stock, { seconds: '13', status: 0, signal: null }],
    ['a stock time that is not a number', samples, { ...stock, seconds: Number.NaN }, { seconds: 13, status: 0, signal: null }],
    ['no delayed shared sync', samples, stock, undefined],
  ];
  const problems = [];
  for (const [what, pairsOf, stockRun, sharedRun] of failed) {
    const control = judgeTimingControl(pairsOf, stockRun, sharedRun);
    if (JSON.stringify(control.judged) !== JSON.stringify({ state: 'UNKNOWN', pair: null }) || control.rejected !== false) {
      problems.push(`${what}: judged ${JSON.stringify(control.judged)}, rejected ${control.rejected}`);
    }
  }
  assert.deepEqual(problems, []);
});
