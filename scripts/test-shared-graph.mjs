import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { comparePhysicalIds, compareRows } from './shared-graph/rows.mjs';
import { defineCheck, expectCheckFailure } from './shared-graph/check-failure.mjs';
import { removeNodeUpdatedAt } from './shared-graph/project-query-json.mjs';

const parseCount = defineCheck('fixture.zero-parses', 'PARSED_FILES');
const missingDefinition = defineCheck('fixture.ambiguous-definition', 'MISSING_DEFINITION');
const readBytes = defineCheck('fixture.read-bytes', 'BYTE_MISMATCH');
const indexed = defineCheck('fixture.indexed-lookup', 'NOT_INDEXED');
const baseOnly = defineCheck('fixture.base-lookup', 'WRONG_DATABASE');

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
  const config = join(dir, 'shared.json');
  writeFileSync(config, JSON.stringify({ store, repositories: [{ repo, defaultBranch: branch, sourceClone: source }] }));
  options.env.CODEGRAPH_SHARED_CONFIG = config;
}

function makeFixture(scratch, options) {
  const source = join(scratch, 'source');
  const checkout = join(scratch, 'checkout');
  const clone = join(scratch, 'clone');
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
  git(scratch, 'clone', '--local', source, clone);
  git(clone, 'remote', 'set-url', 'origin', `https://${repo}.git`);
  const gitDir = git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  writeFileSync(join(gitDir, 'info/exclude'), '/.codegraph-*/\n');
  const checkClean = () => assert.equal(git(checkout, 'status', '--porcelain', '--untracked-files=all'), '', 'fixture checkout is dirty');
  checkClean();
  return { source, checkout, clone, commit, checkClean };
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
  parseCount.assert(paths.length === 0, {}, `parse trace recorded ${paths.length} files`);
}

function equalBytes(expected, actual, label, scratch) {
  if (expected.status !== actual.status || !expected.stdout.equals(actual.stdout) || !expected.stderr.equals(actual.stderr)) {
    for (const [name, result] of [['expected', expected], ['actual', actual]]) {
      writeFileSync(join(scratch, `${name}.stdout`), result.stdout);
      writeFileSync(join(scratch, `${name}.stderr`), result.stderr);
      writeFileSync(join(scratch, `${name}.exit`), `${result.status}\n`);
    }
    throw readBytes.fail({ subject: label }, `CLI byte mismatch (streams in ${scratch})`);
  }
}

function checkAmbiguous(output) {
  const result = json(output);
  assert.equal(result.symbol, 'fixtureAmbiguous');
  assert.equal(result.ambiguous, true);
  const definitions = result.definitions.map(({ definition }) => `${definition.filePath}:${definition.startLine}`).sort();
  missingDefinition.assert(JSON.stringify(definitions) === JSON.stringify(ambiguous), {}, 'impact did not show both definitions');
}

function auditReadTrace(trace, label, baseDb) {
  const records = existsSync(trace) ? readFileSync(trace, 'utf8').trimEnd().split('\n').map(JSON.parse) : [];
  const pages = records.flatMap(({ reads }) => reads);
  for (const record of records) {
    for (const { table, database, file } of record.graphReads) {
      baseOnly.assert(database === 'base' && file === baseDb, { subject: label, table, path: file ?? '' },
        `Unexpected ${database}.${table} in ${file || '(in-memory or unknown)'}`);
    }
    for (const read of record.reads.filter(({ page }) => page > 1)) {
      baseOnly.assert(read.database === 'base' && read.file === baseDb && read.name !== null,
        { subject: label }, `Wrong OpenRead database for ${record.sql}`);
    }
  }
  const graphTables = new Set(['nodes', 'edges', 'files', 'object_members', 'unresolved_refs']);
  baseOnly.assert(pages.length > 0 && records.some(({ graphReads }) => graphReads.some(({ table }) => graphTables.has(table))),
    { subject: label }, 'No graph lookup observed');
  return pages;
}

function checkReads(cli, freshA, freshB, shared, scratch, baseDb, dist, plant) {
  const [name, file] = anchor;
  const tracer = fileURLToPath(new URL('./shared-graph/open-read.cjs', import.meta.url));
  const observe = (trace) => {
    // Keep the trace settings with the preload when a child changes graph mode.
    const preload = `${trace}.cjs`;
    writeFileSync(preload, `require(${JSON.stringify(tracer)})(${JSON.stringify(trace)}, ${JSON.stringify(baseDb)});\n`,
      { flag: 'wx' });
    return (options) => ({ ...options, env: { ...options.env,
      NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, CODEGRAPH_TEST_OPEN_READ: trace } });
  };
  const compareQuery = (result) => ({ ...result, stdout: removeNodeUpdatedAt(result.stdout) });
  const secondConnection = () => {
    const query = ['query', name, '--json'];
    const trace = join(scratch, 'sql-second-connection.jsonl');
    const observed = observe(trace);
    const standalone = observed(shared);
    delete standalone.env.CODEGRAPH_SHARED_CONFIG;
    delete standalone.env.CODEGRAPH_TEST_OPEN_READ;
    standalone.env.CODEGRAPH_DIR = freshA.env.CODEGRAPH_DIR;
    const expected = run(cli, query, observed(shared));
    const actual = run(cli, query, standalone);
    equalBytes(compareQuery(expected), compareQuery(actual), 'standalone result substituted for shared query', scratch);
    auditReadTrace(trace, 'standalone second connection', baseDb);
  };
  if (plant) {
    secondConnection();
  } else {
    const failure = expectCheckFailure(secondConnection, 'WRONG_DATABASE', { check: baseOnly.check });
    assert.equal(failure.detail.path, join(shared.cwd, freshA.env.CODEGRAPH_DIR, 'codegraph.db'));
    console.log('WRONG_DATABASE rejected a separate standalone CLI query with matching output');
  }
  const control = join(scratch, 'sql-shadowed.jsonl');
  const shadow = `
    const { DatabaseConnection } = require(process.argv[1]);
    const connection = DatabaseConnection.openShared(process.argv[2]);
    const db = connection.getDb();
    db.exec('CREATE TABLE main.nodes (id TEXT PRIMARY KEY)');
    db.prepare('SELECT * FROM nodes WHERE id = ?').get('fixture');
    connection.close();
  `;
  run(process.execPath, ['-e', shadow, join(dist, 'db/index.js'), baseDb], observe(control)(shared));
  expectCheckFailure(() => auditReadTrace(control, 'shadowed nodes', baseDb), 'WRONG_DATABASE', { check: baseOnly.check });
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
  expectCheckFailure(() => checkAmbiguous(withoutDefinition.stdout), 'MISSING_DEFINITION', { check: missingDefinition.check });
  expectCheckFailure(() => equalBytes(sample, withoutDefinition, 'missing definition control', scratch),
    'BYTE_MISMATCH', { check: readBytes.check });
  for (const [args, inspect] of cases) {
    const label = args.join(' ');
    const compare = args[0] === 'query' && args.includes('--json') ? compareQuery : (result) => result;
    const expected = run(cli, args, freshA);
    assert(expected.stdout.length, `${label} returned no stdout`);
    inspect?.(expected.stdout);
    equalBytes(compare(expected), compare(run(cli, args, freshB)), `fresh versus fresh: ${label}`, scratch);
    const trace = join(scratch, `sql-${cases.findIndex(([candidate]) => candidate === args)}.jsonl`);
    equalBytes(compare(expected), compare(run(cli, args, observe(trace)(shared))), `shared versus fresh: ${label}`, scratch);
    const pages = auditReadTrace(trace, label, baseDb);
    console.log(`OpenRead ${label} ${pages.length} ${[...new Set(pages.map(({name}) => name).filter(Boolean))].sort().join(',')}`);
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
  const readLocations = (sql, args) => db.prepare(`EXPLAIN ${sql}`).all(...args)
    .filter(({ opcode }) => opcode === 'OpenRead');
  const checkBase = (sql, args, table) => {
    const reads = readLocations(sql, args);
    baseOnly.assert(reads.length > 0 && reads.every(({ p3 }) => p3 === base.seq), { table },
      `${table} expected every OpenRead on ${base.seq}, got ${JSON.stringify(reads.map(({ p3 }) => p3))}`);
  };
  const check = (sql, args, table, keys) => {
    const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(({ detail }) => detail);
    const searches = (step) => new RegExp(`^SEARCH (?:\\w+\\.)?${table} USING `).test(step)
      && keys.some((key) => step.includes(`(${key}=?`) || step.includes(`AND ${key}=?`));
    indexed.assert(steps.some(searches) && !steps.some((step) => step.startsWith('SCAN ')), { table },
      `expected indexed ${table} lookup: ${steps.join('; ')}`);
    checkBase(sql, args, table);
  };
  expectCheckFailure(() => check('SELECT * FROM nodes WHERE +id = ?', [id], 'nodes', ['id']), 'NOT_INDEXED', { check: indexed.check });
  db.exec('CREATE TABLE main.nodes (id TEXT PRIMARY KEY)');
  try {
    expectCheckFailure(() => checkBase('SELECT * FROM main.nodes WHERE id = ?', [id], 'nodes'),
      'WRONG_DATABASE', { check: baseOnly.check });
  } finally { db.exec('DROP TABLE main.nodes'); }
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
  const queries = new QueryBuilder(traced, 'base');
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

function checkRows(dist, baseDb, shared, freshA, freshB, scratch) {
  const { DatabaseConnection } = require(join(dist, 'db/index.js'));
  const { QueryBuilder } = require(join(dist, 'db/queries.js'));
  assert(existsSync(join(shared.indexPath, 'shared-base.json')), 'shared attachment state is missing');
  assert(!existsSync(join(shared.indexPath, 'codegraph.db')), 'shared init built a standalone database');
  assert(!existsSync(`${baseDb}-wal`) && !existsSync(`${baseDb}-shm`), 'published base has WAL sidecars');
  const first = new DatabaseSync(join(freshA.indexPath, 'codegraph.db'), { readOnly: true });
  const second = new DatabaseSync(join(freshB.indexPath, 'codegraph.db'), { readOnly: true });
  const attached = DatabaseConnection.openShared(baseDb);
  try {
    const db = attached.getDb();
    assert.equal(db.prepare('PRAGMA database_list').all().find(({ name }) => name === 'base')?.file, baseDb);
    assert.equal(db.prepare('PRAGMA base.journal_mode').get().journal_mode, 'delete');
    assert.deepEqual(db.prepare('SELECT name FROM main.sqlite_schema').all(), [], 'main holds database objects');
    compareRows(first, second, 'main', 'fresh versus fresh');
    const counts = compareRows(first, db, 'base', 'shared versus fresh');
    comparePhysicalIds(first, second, 'main', 'fresh versus fresh');
    comparePhysicalIds(first, db, 'base', 'shared versus fresh');
    const mutants = [
      ['nodes', "UPDATE nodes SET rowid = rowid + 1000000 WHERE rowid = (SELECT min(rowid) FROM nodes)"],
      ['edges', "UPDATE edges SET id = id + 1000000 WHERE id = (SELECT min(id) FROM edges)"],
    ];
    for (const [table, sql] of mutants) {
      const mutantPath = join(scratch, `mutated-${table}.db`);
      copyFileSync(baseDb, mutantPath);
      chmodSync(mutantPath, 0o600);
      const mutant = new DatabaseSync(mutantPath);
      try {
        assert.equal(Number(mutant.prepare(sql).run().changes), 1);
        compareRows(first, mutant, 'main', `logical ${table} control`);
        expectCheckFailure(() => comparePhysicalIds(first, mutant, 'main', table), 'PHYSICAL_ID_MISMATCH',
          { check: 'rows.physical-ids' });
        if (table === 'nodes') {
          mutant.prepare('UPDATE nodes SET name = ? WHERE name = ?').run('mutatedAnchor', anchor[0]);
          expectCheckFailure(() => compareRows(first, mutant, 'main', 'node name control'), 'ROW_MISMATCH',
            { check: 'rows.payload' });
        }
      } finally { mutant.close(); }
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
    const changedPath = anchor[1];
    for (const command of [args, ['sync'], args]) {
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
  plant: { type: 'boolean' },
} });
assert(values.cli, 'Pass --cli with the source executable or release launcher');
const cli = realpathSync(values.cli);
const dist = realpathSync(values.dist ?? join(dirname(dirname(cli)), 'lib/dist'));
const scratch = mkdtempSync(join(realpathSync(values.scratch ?? tmpdir()), 'codegraph-shared-'));
console.log(`Fixture retained at ${scratch}`);
const builder = arm(scratch, 'builder', scratch);
const { source, checkout, clone, commit, checkClean } = makeFixture(scratch, builder);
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
const secondCheckout = arm(scratch, 'clone', clone);
configure(secondCheckout, store, source);
const cloneTrace = init(cli, secondCheckout, scratch, 'clone');
const traces = [init(cli, freshA, scratch, 'fresh-a'), init(cli, freshB, scratch, 'fresh-b')];
for (const paths of traces) assert(paths.includes(join(checkout, anchor[1])), 'fresh trace missed the fixture source');
expectCheckFailure(() => noParses(traces[0]), 'PARSED_FILES', { check: parseCount.check });
for (const [plant, code, check] of [
  [() => noParses(traces[0]), 'NOT_INDEXED', parseCount.check],
  [() => noParses(traces[0]), 'PARSED_FILES', baseOnly.check],
  [() => { throw new Error('unrelated check'); }, 'PARSED_FILES', parseCount.check],
]) {
  assert.throws(() => expectCheckFailure(plant, code, { check }), { operator: 'expectCheckFailure' });
}
console.log('Harness failure matcher rejected a wrong code, a wrong check and an unrelated error.');
noParses(sharedTrace);
noParses(cloneTrace);
const [a, b, s] = [freshA, freshB, shared].map((options) => checkStatus(cli, options));
assert.equal(a.mode, undefined);
assert.equal(b.mode, undefined);
assert.equal(s.mode, 'shared');
assert.equal(s.state, 'ready');
assert.equal(s.differences, 0);
assert.equal(s.store, store);
assert.equal(s.repo, repo);
const independent = checkStatus(cli, secondCheckout);
assert.equal(independent.generation, s.generation);
assert.equal(independent.state, 'ready');
assert(!existsSync(join(independent.indexPath, 'codegraph.db')));
assert(existsSync(join(independent.indexPath, 'shared-base.json')));
const cloneArgs = ['query', anchor[0], '--json'];
const cloneRead = run(cli, cloneArgs, secondCheckout);
equalBytes(run(cli, cloneArgs, shared), cloneRead, 'worktree and clone', scratch);
const graphStatus = (status) => Object.fromEntries(Object.entries(status).filter(([field]) => !storageFields.has(field)));
assert.deepEqual(graphStatus(a), graphStatus(b), 'fresh status differs across indexes');
assert.deepEqual(graphStatus(a), graphStatus(s), 'shared status differs from fresh');
const repoStore = join(store, repo);
assert.equal(readFileSync(join(repoStore, 'newest'), 'utf8').trim(), s.generation);
const base = join(repoStore, 'bases', s.generation);
assert.equal(json(readFileSync(join(base, 'manifest.json'))).commit, commit);
checkRows(dist, join(base, 'codegraph.db'), s, a, b, scratch);
checkReads(cli, freshA, freshB, shared, scratch, join(base, 'codegraph.db'), dist, values.plant);
checkRefusal(cli, shared, scratch);
run(cli, ['uninit', '--force'], shared);
assert(!existsSync(join(s.indexPath, 'shared-base.json')));
assert(existsSync(join(base, 'codegraph.db')));
equalBytes(cloneRead, run(cli, cloneArgs, secondCheckout), 'clone after detaching the worktree', scratch);
checkClean();
console.log('A Git clone and linked worktree shared one base. The clone kept reading after the worktree detached.');
console.log('Controls rejected: PARSED_FILES, MISSING_DEFINITION, BYTE_MISMATCH, PHYSICAL_ID_MISMATCH, NOT_INDEXED, WRONG_DATABASE');
console.log(`Parse, row and CLI fault controls rejected the injected differences for ${commit}`);
