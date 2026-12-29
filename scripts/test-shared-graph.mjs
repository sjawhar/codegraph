import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { checkRowControls, compareRows } from './shared-graph/rows.mjs';

const require = createRequire(import.meta.url);
const branch = 'shared-fixture';
const repo = 'example.invalid/codegraph/shared-fixture';
const anchor = ['fixtureAnchor', 'src/core.ts'];
const affected = 'src/caller.test.ts';
const ambiguous = ['src/caller.ts:3', 'src/core.ts:4'];
const json = (data) => JSON.parse(data.toString());
const storageFields = new Set(['indexPath', 'lastIndexed', 'dbSizeBytes', 'walSizeBytes', 'journalMode',
  'mode', 'repo', 'store', 'generation', 'differences', 'state']);

function run(command, args, options, expectedExit = 0) {
  const result = spawnSync(command, args, { ...options, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedExit,
    `${command} ${args.join(' ')} exited ${result.status ?? result.signal}\n${result.stdout}${result.stderr}`);
  return result;
}

function arm(scratch, name, cwd) {
  const home = join(scratch, `home-${name}`);
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    TMPDIR: join(home, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file', GIT_OPTIONAL_LOCKS: '0',
    LANG: 'C.UTF-8', NO_COLOR: '1', CI: '1',
    CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_DIR: `.codegraph-${name}`,
    ...(process.env.CODEGRAPH_KERNEL === '0' ? { CODEGRAPH_KERNEL: '0' } : {}),
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  return { cwd, env };
}

function configure(options, store, source) {
  const dir = join(options.env.XDG_CONFIG_HOME, 'codegraph');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'shared.json'), JSON.stringify({ store, repositories: [{ repo, defaultBranch: branch, sourceClone: source }] }));
}

function makeFixture(scratch, options) {
  const source = join(scratch, 'source');
  const checkout = join(scratch, 'checkout');
  const git = (cwd, ...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { ...options, cwd }).stdout.toString().trim();
  git(scratch, 'init', '--initial-branch', branch, source);
  mkdirSync(join(source, 'src'));
  writeFileSync(join(source, 'src/core.ts'), [
    'export function fixtureLeaf(value: number) { return value + 1; }',
    'export function fixtureAnchor() { return fixtureLeaf(2); }',
    'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
    'export function fixtureAmbiguous() { return fixtureAnchor(); }',
    'export interface FixtureTask { run(): number; }',
    'export class FixtureRunner implements FixtureTask { run() { return fixtureLeaf(2); } }',
    '',
  ].join('\n'));
  writeFileSync(join(source, 'src/caller.ts'), [
    'import { fixtureAnchor } from "./core";',
    'export function fixtureCaller() { return fixtureAnchor(); }',
    'export function fixtureAmbiguous() { return fixtureCaller(); }',
    '',
  ].join('\n'));
  writeFileSync(join(source, affected), [
    'import { fixtureCaller } from "./caller";',
    'export function fixtureTest() { return fixtureCaller() === 3; }',
    '',
  ].join('\n'));
  git(source, 'add', 'src');
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Public shared graph fixture');
  git(source, 'remote', 'add', 'origin', `https://${repo}.git`);
  const commit = git(source, 'rev-parse', 'HEAD');
  git(source, 'worktree', 'add', '--detach', checkout, commit);
  const gitDir = git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  writeFileSync(join(gitDir, 'info/exclude'), '/.codegraph-*/\n');
  const checkClean = () => assert.equal(git(checkout, 'status', '--porcelain', '--untracked-files=all'), '', 'fixture checkout is dirty');
  checkClean();
  return { source, checkout, commit, checkClean };
}

function init(cli, options, scratch, label) {
  const trace = join(scratch, `${label}.parse`);
  writeFileSync(trace, '', { flag: 'wx' });
  const result = run(cli, ['init', '--yes', '--local-only'], { ...options, env: { ...options.env, CODEGRAPH_TRACE_PARSE: trace } });
  assert(!result.stderr.includes('CODEGRAPH_TRACE_PARSE is incomplete'), `${label} has an incomplete parse trace`);
  const records = readFileSync(trace, 'utf8');
  assert(!records || records.endsWith('\n'), `${label} has a truncated parse trace`);
  return records.split('\n').filter(Boolean).map((record) => resolve(options.cwd, decodeURIComponent(record)));
}

function noParses(paths) {
  assert.equal(paths.length, 0, `parse trace recorded ${paths.length} files`);
}

function equalBytes(expected, actual, label, scratch) {
  if (expected.status !== actual.status || !expected.stdout.equals(actual.stdout) || !expected.stderr.equals(actual.stderr)) {
    for (const [name, result] of [['expected', expected], ['actual', actual]]) {
      writeFileSync(join(scratch, `${name}.stdout`), result.stdout);
      writeFileSync(join(scratch, `${name}.stderr`), result.stderr);
      writeFileSync(join(scratch, `${name}.exit`), `${result.status}\n`);
    }
    assert.fail(`${label}: CLI byte mismatch (streams in ${scratch})`);
  }
}

function checkAmbiguous(output) {
  const result = json(output);
  assert.equal(result.symbol, 'fixtureAmbiguous');
  assert.equal(result.ambiguous, true);
  assert.deepEqual(result.definitions.map(({ definition }) => `${definition.filePath}:${definition.startLine}`).sort(), ambiguous,
    'impact did not show both definitions');
}

function checkReads(cli, freshA, freshB, shared, scratch) {
  const [name, file] = anchor;
  const cases = [
    [['files', '--format', 'flat'], (stdout) => assert(stdout.includes(file), 'files omitted the indexed source')],
    [['node', '--file', file, '--limit', '20'], (stdout) => assert(stdout.includes(name))],
    [['query', name]],
    [['query', name, '--json'], (stdout) => assert(json(stdout).some(({ node }) => node.name === name && node.filePath === file))],
    [['explore', name], (stdout) => assert(stdout.includes(name))],
    [['context', name, '--format', 'json'], (stdout) => assert(stdout.includes(name))],
    [['node', name, '--file', file]],
    [['callers', name, '--file', file], (stdout) => assert(stdout.includes('fixtureCaller'))],
    [['callees', name, '--file', file], (stdout) => assert(stdout.includes('fixtureLeaf'))],
    [['impact', name, '--file', file]],
    [['affected', file, '--json'], (stdout) => assert(json(stdout).affectedTests.includes(affected))],
    [['implementations', 'FixtureTask', '--json'], (stdout) => assert(stdout.includes('FixtureRunner'))],
    [['cycles', '--json']],
    [['impact', 'fixtureAmbiguous', '--json'], checkAmbiguous],
  ];
  const args = cases.at(-1)[0];
  const sample = run(cli, args, freshA);
  const missing = json(sample.stdout);
  missing.definitions.pop();
  const withoutDefinition = { ...sample, stdout: Buffer.from(`${JSON.stringify(missing, null, 2)}\n`) };
  assert.throws(() => checkAmbiguous(withoutDefinition.stdout), /impact did not show both definitions/);
  assert.throws(() => equalBytes(sample, withoutDefinition, 'missing definition control', scratch), {
    message: /^missing definition control: CLI byte mismatch/,
  });
  for (const [args, inspect] of cases) {
    const label = args.join(' ');
    const expected = run(cli, args, freshA);
    assert(expected.stdout.length, `${label} returned no stdout`);
    inspect?.(expected.stdout);
    equalBytes(expected, run(cli, args, freshB), `fresh versus fresh: ${label}`, scratch);
    equalBytes(expected, run(cli, args, shared), `shared versus fresh: ${label}`, scratch);
  }
  console.log(`Read parity: ${cases.length} CLI cases, including exact scores and both ambiguous definitions`);
}

function checkStatus(cli, options) {
  const status = json(run(cli, ['status', '--strict', '--json'], options).stdout);
  assert.equal(status.initialized, true);
  assert.equal(status.projectPath, options.cwd);
  assert.equal(status.indexPath, join(options.cwd, options.env.CODEGRAPH_DIR));
  assert.deepEqual(status.pendingChanges, { added: 0, modified: 0, removed: 0 });
  assert.equal(status.index.state, 'complete');
  return status;
}

function checkPointPlans(db, QueryBuilder) {
  const [symbol, file] = anchor;
  const node = db.prepare('SELECT id FROM base.nodes WHERE file_path = ? AND name = ?').get(file, symbol);
  assert(node, 'point lookup sample is missing from the published base');
  const { id } = node;
  const databases = db.prepare('PRAGMA database_list').all();
  const base = databases.find(({ name }) => name === 'base');
  assert(base, 'base database is not attached');
  const explain = (sql, args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(({ detail }) => detail);
  const check = (sql, args, table, keys) => {
    const steps = explain(sql, args);
    const searches = (step) => new RegExp(`^SEARCH (?:\\w+\\.)?${table} USING `).test(step)
      && keys.some((key) => step.includes(`(${key}=?`) || step.includes(`AND ${key}=?`));
    if (!steps.some(searches) || steps.some((step) => step.startsWith('SCAN '))) {
      throw Object.assign(new Error(`expected indexed ${table} lookup by ${keys.join(' or ')}: ${steps.join('; ') || 'no plan steps'}`),
        { code: 'NOT_INDEXED' });
    }
    // OpenRead's P3 is the database number, even when the plan omits the schema.
    const reads = db.prepare(`EXPLAIN ${sql}`).all(...args).filter(({ opcode }) => opcode === 'OpenRead');
    if (!reads.length || reads.some(({ p3 }) => p3 !== base.seq)) {
      throw Object.assign(new Error(`expected ${table} lookup to read only the base`), { code: 'WRONG_DATABASE' });
    }
  };
  assert.throws(() => check('SELECT * FROM nodes WHERE +id = ?', [id], 'nodes', ['id']), { code: 'NOT_INDEXED' });
  assert.throws(() => check('SELECT * FROM main.nodes WHERE id = ?', [id], 'nodes', ['id']), { code: 'WRONG_DATABASE' });
  const prepared = [];
  const traced = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql) => {
        prepared.push(sql);
        return target.prepare(sql);
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const queries = new QueryBuilder(traced, true);
  const cases = [
    ['getFileByPath', 'files', ['path'], [file]],
    ['getNodeById', 'nodes', ['id'], [id]],
    ['getNodesByName', 'nodes', ['name'], [symbol]],
    ['getNodesByFile', 'nodes', ['file_path'], [file]],
    ['getNodesByFileAndName', 'nodes', ['file_path', 'name'], [file, symbol]],
    ['getIncomingEdges', 'edges', ['target'], [id]],
    ['getOutgoingEdges', 'edges', ['source'], [id]],
    ['getIncomingEdgesExceptContains', 'edges', ['target'], [id]],
  ];
  for (const [method, table, keys, args] of cases) {
    prepared.length = 0;
    queries[method](...args);
    assert.equal(prepared.length, 1, `${method} did not prepare exactly one lookup`);
    check(prepared[0], args, table, keys);
  }
}

function checkRows(dist, baseDb, shared, freshA, freshB) {
  const { DatabaseConnection } = require(join(dist, 'db/index.js'));
  const { QueryBuilder } = require(join(dist, 'db/queries.js'));
  const names = readdirSync(shared.indexPath).filter((name) => /^overlay-.+\.db$/.test(name));
  assert.equal(names.length, 1, 'expected exactly one shared overlay');
  assert(!existsSync(join(shared.indexPath, 'codegraph.db')), 'shared init built a standalone database');
  assert(!existsSync(`${baseDb}-wal`) && !existsSync(`${baseDb}-shm`), 'published base has WAL sidecars');
  const first = new DatabaseSync(join(freshA.indexPath, 'codegraph.db'), { readOnly: true });
  const second = new DatabaseSync(join(freshB.indexPath, 'codegraph.db'), { readOnly: true });
  const attached = DatabaseConnection.openShared(join(shared.indexPath, names[0]), baseDb);
  try {
    const db = attached.getDb();
    assert.equal(db.prepare('PRAGMA database_list').all().find(({ name }) => name === 'base')?.file, baseDb);
    assert.equal(db.prepare('PRAGMA base.journal_mode').get().journal_mode, 'delete');
    checkRowControls(first, db);
    compareRows(first, second, 'main', 'fresh versus fresh');
    const counts = compareRows(first, db, 'temp', 'shared versus fresh');
    for (const table of [...Object.keys(counts), 'mask_path', 'mask_node', 'mask_edge', 'mask_ref']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM main.${table}`).get().n, 0, `shared init wrote physical ${table} rows`);
    }
    for (const status of [freshA, freshB, shared]) {
      assert.deepEqual([status.fileCount, status.nodeCount, status.edgeCount], [counts.files, counts.nodes, counts.edges]);
    }
    checkPointPlans(db, QueryBuilder);
    console.log(`Logical row parity: ${JSON.stringify(counts)}`);
  } finally {
    attached.close();
    second.close();
    first.close();
  }
}

function checkRefusal(cli, shared, scratch) {
  const file = join(shared.cwd, anchor[1]);
  const original = readFileSync(file);
  const args = ['query', anchor[0], '--json'];
  const before = run(cli, args, shared);
  try {
    writeFileSync(file, original.toString().replaceAll(anchor[0], 'changedAnchor'));
    equalBytes(before, run(cli, args, shared), 'read before sync uses the last graph', scratch);
    const changedPath = anchor[1];
    for (const command of [['sync'], args]) {
      const refused = run(cli, command, shared, 1);
      assert(`${refused.stdout}${refused.stderr}`.includes('needs-rebase'));
      assert(`${refused.stdout}${refused.stderr}`.includes(changedPath));
    }
    assert.equal(json(run(cli, ['status', '--strict', '--json'], shared, 1).stdout).state, 'needs-rebase');
  } finally {
    writeFileSync(file, original);
  }
  run(cli, ['sync'], shared);
  equalBytes(before, run(cli, args, shared), 'restored input', scratch);
}

const { values } = parseArgs({ options: {
  cli: { type: 'string' }, dist: { type: 'string' }, scratch: { type: 'string' },
} });
assert(values.cli, 'Pass --cli with the source executable or release launcher');
const cli = realpathSync(values.cli);
const dist = realpathSync(values.dist ?? join(dirname(dirname(cli)), 'lib/dist'));
const scratch = mkdtempSync(join(realpathSync(values.scratch ?? tmpdir()), 'codegraph-shared-'));
console.log(`Fixture retained at ${scratch}`);
const builder = arm(scratch, 'builder', scratch);
const { source, checkout, commit, checkClean } = makeFixture(scratch, builder);
const [freshA, freshB, shared] = ['fresh-a', 'fresh-b', 'shared'].map((name) => arm(scratch, name, checkout));
const store = join(scratch, 'store');
const decoy = join(scratch, 'unused-store');
configure(builder, decoy, source);
builder.env.CODEGRAPH_SHARED_DIR = store;
configure(shared, store, source);
const absent = run(cli, ['init', '--yes', '--local-only'], shared, 1);
assert(`${absent.stdout}${absent.stderr}`.includes('base-missing'));
run(cli, ['base', 'build', '--repo', repo], builder);
assert(!existsSync(decoy), 'base build ignored the store override');
const sharedTrace = init(cli, shared, scratch, 'shared');
const traces = [init(cli, freshA, scratch, 'fresh-a'), init(cli, freshB, scratch, 'fresh-b')];
for (const paths of traces) assert(paths.includes(join(checkout, anchor[1])), 'fresh trace missed the fixture source');
assert.throws(() => noParses(traces[0]), /parse trace recorded [1-9]\d* files/);
noParses(sharedTrace);
const [a, b, s] = [freshA, freshB, shared].map((options) => checkStatus(cli, options));
assert.equal(a.mode, undefined);
assert.equal(b.mode, undefined);
assert.equal(s.mode, 'shared');
assert.equal(s.state, 'ready');
assert.equal(s.differences, 0);
assert.equal(s.store, store);
assert.equal(s.repo, repo);
const graphStatus = (status) => Object.fromEntries(Object.entries(status).filter(([field]) => !storageFields.has(field)));
assert.deepEqual(graphStatus(a), graphStatus(b), 'fresh status differs across indexes');
assert.deepEqual(graphStatus(a), graphStatus(s), 'shared status differs from fresh');
const repoStore = join(store, repo);
assert.equal(readFileSync(join(repoStore, 'newest'), 'utf8').trim(), s.generation);
const base = join(repoStore, 'bases', s.generation);
assert.equal(json(readFileSync(join(base, 'manifest.json'))).commit, commit);
checkRows(dist, join(base, 'codegraph.db'), s, a, b);
checkReads(cli, freshA, freshB, shared, scratch);
checkRefusal(cli, shared, scratch);
checkClean();
console.log(`Parse, row and CLI fault controls rejected the injected differences for ${commit}`);
