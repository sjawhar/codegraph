import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { ioMeasurement } from './shared-graph/cgroup.mjs';
import { checkRowControls, compareRows } from './shared-graph/rows.mjs';

const require = createRequire(import.meta.url);
const branch = 'shared-graph-fixture';
const publicOrigin = 'https://example.invalid/codegraph/shared-fixture.git';
const stateName = (label) => `.codegraph-${label}`;
const MiB = 1024 * 1024;
const stableStatus = (status) => Object.fromEntries(Object.entries(status).filter(([field]) => ![
  'projectPath', 'indexPath', 'lastIndexed', 'dbSizeBytes', 'walSizeBytes', 'journalMode',
  'mode', 'repo', 'store', 'generation', 'differences', 'state',
].includes(field)));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

function run(program, args, { cwd, env }, { permitFailure = false } = {}) {
  const start = performance.now();
  const result = spawnSync(program, args, { cwd, env, maxBuffer: 128 * MiB, stdio: ['ignore', 'pipe', 'pipe'] });
  const seconds = (performance.now() - start) / 1000;
  if (result.error) throw result.error;
  if (!permitFailure && result.status !== 0) {
    throw new Error(`${program} ${args.join(' ')} exited ${result.status ?? result.signal}\n${result.stdout}${result.stderr}`);
  }
  return { ...result, seconds };
}

function isolatedEnv(scratch, label) {
  const home = join(scratch, `home-${label}`);
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
    TMPDIR: join(home, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file', GIT_OPTIONAL_LOCKS: '0',
    LANG: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', CI: '1',
    CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1',
    CODEGRAPH_DIR: stateName(label),
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  return env;
}

function configure(env, store, repo, sourceClone) {
  const dir = join(env.XDG_CONFIG_HOME, 'codegraph');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, defaultBranch: branch, sourceClone }],
  }));
}

function fixture(scratch, options, env, normalizeOrigin) {
  const source = join(scratch, 'source');
  const checkout = join(scratch, 'checkout');
  const git = (cwd, ...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env }).stdout.toString().trim();
  let origin;
  let commit;
  if (options.fixture === 'full') {
    const supplied = realpathSync(options.repo);
    origin = git(supplied, 'config', '--local', '--get', 'remote.origin.url');
    commit = git(supplied, 'rev-parse', '--verify', `${options.from}^{commit}`);
    assert.equal(commit, options.from, '--from and --to must name the exact commit object');
    git(scratch, 'clone', '--shared', '--no-checkout', '--', supplied, source);
    git(source, 'remote', 'set-url', 'origin', origin);
    git(source, 'update-ref', `refs/heads/${branch}`, commit);
    git(source, 'update-ref', `refs/remotes/origin/${branch}`, commit);
  } else {
    git(scratch, 'init', '--initial-branch', branch, source);
    mkdirSync(join(source, 'src'));
    writeFileSync(join(source, 'src', 'core.ts'), [
      'export function fixtureLeaf(value: number) { return value + 1; }',
      'export function fixtureAnchor() { return fixtureLeaf(2); }',
      'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
      '',
    ].join('\n'));
    writeFileSync(join(source, 'src', 'caller.ts'), [
      'import { fixtureAnchor } from "./core";',
      'export function fixtureCaller() { return fixtureAnchor(); }',
      '',
    ].join('\n'));
    writeFileSync(join(source, 'src', 'caller.test.ts'), [
      'import { fixtureCaller } from "./caller";',
      'export function fixtureTest() { return fixtureCaller() === 3; }',
      '',
    ].join('\n'));
    git(source, 'add', '--all');
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Public shared graph fixture');
    origin = publicOrigin;
    git(source, 'remote', 'add', 'origin', origin);
    commit = git(source, 'rev-parse', 'HEAD');
  }
  const repo = normalizeOrigin(origin);
  assert(repo, 'origin must identify a canonical forge host/owner/repository');
  if (options.fixture === 'sparse') assert.equal(repo, 'example.invalid/codegraph/shared-fixture');
  // T1 fingerprints all tracked inputs, even files outside the parser's scope.
  // The sparse test corpus is intentionally small, not missing files from its base.
  git(source, '-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', checkout, commit);
  if (options.fixture === 'full' && git(checkout, 'ls-files', '-t', '-z').split('\0').some((row) => row.startsWith('S '))) {
    throw new Error('UNKNOWN: full checkout has sparse paths');
  }
  const gitDir = git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  mkdirSync(join(gitDir, 'info'), { recursive: true });
  writeFileSync(join(gitDir, 'info', 'exclude'), '/.codegraph-*/\n');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(checkout, 'status', '--porcelain', '--untracked-files=all'), '', 'checkout has differences before indexing');
  return { source, checkout: realpathSync(checkout), repo, commit, checkClean() {
    assert.equal(git(checkout, 'status', '--porcelain', '--untracked-files=all'), '', 'indexing changed the checkout inputs');
  } };
}

function allocated(path, options) {
  const output = run('du', ['-s', '-B1', '--', path], options).stdout.toString();
  const bytes = /^([1-9]\d*)\s/.exec(output)?.[1];
  assert(bytes, `UNKNOWN: du did not report positive allocated bytes for ${path}`);
  return Number(bytes);
}

function parsePaths(file, checkout) {
  const contents = readFileSync(file, 'utf8');
  assert(!contents || contents.endsWith('\n'), `UNKNOWN: incomplete parser trace ${file}`);
  if (!contents) return [];
  return contents.slice(0, -1).split('\n').map((record) => {
    const path = decodeURIComponent(record);
    assert(path && existsSync(resolve(checkout, path)), `UNKNOWN: parser trace did not name a checkout file: ${record}`);
    return resolve(checkout, path);
  });
}

function assertNoParses(paths, label) {
  assert.equal(paths.length, 0, `${label} parsed ${paths.length} files`);
}

function readStatus(cli, opts, checkout, label) {
  const result = run(cli, ['status', '--json'], opts);
  const status = JSON.parse(result.stdout.toString());
  assert.equal(status.initialized, true, `${label} status: uninitialized`);
  assert.equal(status.projectPath, checkout, `${label} status: wrong project root`);
  assert.equal(status.indexPath, join(checkout, opts.env.CODEGRAPH_DIR), `${label} status: wrong state directory`);
  for (const field of ['fileCount', 'nodeCount', 'edgeCount']) {
    assert(Number.isSafeInteger(status[field]) && status[field] > 0, `UNKNOWN: ${label} status has no ${field}`);
  }
  assert.deepEqual(status.pendingChanges, { added: 0, modified: 0, removed: 0 }, `${label} status: checkout not fresh`);
  assert.equal(status.index?.state, 'complete', `${label} status: index not complete`);
  assert.equal(status.index.pendingRefs, 0, `${label} status: unresolved work pending`);
  return { ...result, status };
}

function readSamples(options, db) {
  const samples = options.samples ? json(options.samples) : options.fixture === 'sparse' ? [
    { symbol: 'fixtureAnchor', file: 'src/core.ts', affected: 'src/caller.test.ts' },
  ] : db.prepare(`
    SELECT n.name AS symbol, n.file_path AS file
    FROM nodes n JOIN files f ON f.path = n.file_path
    WHERE n.kind IN ('function', 'method') AND n.name GLOB '[a-zA-Z]*'
      AND n.name NOT GLOB '*[^a-zA-Z0-9_]*' AND length(n.name) >= 12 AND f.generated = 0
      AND (SELECT count(*) FROM nodes same WHERE same.name = n.name) = 1
      AND EXISTS (SELECT 1 FROM edges WHERE target = n.id AND kind = 'calls' AND source <> n.id)
      AND EXISTS (SELECT 1 FROM edges WHERE source = n.id AND kind = 'calls' AND target <> n.id)
    ORDER BY n.file_path, n.start_line, n.id LIMIT 3
  `).all();
  assert(Array.isArray(samples) && samples.length > 0, 'UNKNOWN: no CLI samples selected');
  for (const { symbol, file } of samples) {
    assert(typeof symbol === 'string' && symbol && !symbol.startsWith('-'), 'invalid sample symbol');
    assert(typeof file === 'string' && file && !isAbsolute(file) && !file.startsWith('-') && posix.normalize(file) === file && !file.startsWith('../'), 'invalid sample file');
    assert(db.prepare('SELECT 1 FROM nodes WHERE name = ? AND file_path = ? LIMIT 1').get(symbol, file),
      `UNKNOWN: sample ${symbol} is not indexed in ${file}`);
  }
  return samples;
}

function compareCli(cli, scratch, arms, samples) {
  const cases = [
    [['files', '--format', 'flat'], (stdout) => {
      assert(stdout.includes(samples[0].file), `UNKNOWN: files did not list ${samples[0].file}`);
    }],
    ...samples.flatMap(({ symbol, file, affected }) => [
      [['query', symbol]],
      [['query', symbol, '--json'], (stdout) => {
        const hits = JSON.parse(stdout.toString());
        assert(hits.some(({ node }) => node.name === symbol && node.filePath === file), `UNKNOWN: query missed ${symbol} in ${file}`);
      }],
      [['explore', symbol]],
      [['node', symbol, '--file', file]],
      [['node', '--file', file, '--limit', '20']],
      [['callers', symbol, '--file', file]],
      [['callees', symbol, '--file', file]],
      [['impact', symbol, '--file', file]],
      [['affected', file, '--json'], affected && ((stdout) => {
        assert(JSON.parse(stdout.toString()).affectedTests.includes(affected), `UNKNOWN: affected did not find ${affected}`);
      })],
    ]),
  ];
  function equalBytes(a, b, label, index) {
    const same = a.status === b.status && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
    if (!same) {
      for (const [i, result] of [a, b].entries()) {
        writeFileSync(join(scratch, `read-${index}-${i}.stdout`), result.stdout);
        writeFileSync(join(scratch, `read-${index}-${i}.stderr`), result.stderr);
      }
    }
    assert(same, `${label}; exits ${a.status}/${b.status}; byte streams saved under ${scratch}`);
  }
  for (const [i, [args, checkHit]] of cases.entries()) {
    const label = args.join(' ');
    const first = run(cli, args, arms[0]);
    assert(first.stdout.length > 0, `UNKNOWN: no stdout from ${label}`);
    if (checkHit) checkHit(first.stdout);
    if (i === 0) {
      const changed = { ...first, stdout: Buffer.concat([first.stdout, Buffer.from('\n')]) };
      assert.throws(() => equalBytes(first, changed, 'CLI byte comparator control', 'control'), { message: /^CLI byte comparator control/ });
    }
    equalBytes(first, run(cli, args, arms[1], { permitFailure: true }), `fresh oracles disagree: ${label}`, i);
    equalBytes(first, run(cli, args, arms[2], { permitFailure: true }), `shared differs from fresh: ${label}`, i);
  }
  console.log(`Read parity: ${cases.length} cases; stdout, stderr and exit matched both fresh oracles`);
}

function main() {
  const { values: options } = parseArgs({ options: {
    cli: { type: 'string' }, dist: { type: 'string' }, scratch: { type: 'string' }, samples: { type: 'string' },
    fixture: { type: 'string', default: 'sparse' }, repo: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
    'cgroup-parent': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (options.help) {
    console.log('Usage: npm run test:shared-graph -- --cli PATH [--dist PATH] [--scratch DIR]\n'
      + '  [--fixture full --repo LOCAL_CLONE --from SHA --to SHA [--samples JSON] --cgroup-parent DELEGATED_V2_DIR]\n'
      + 'Default fixture: public sparse worktree. --cgroup-parent explicitly enables io.stat measurement.');
    return;
  }
  assert(options.cli, '--cli must name the executable from the extracted release archive');
  assert(['sparse', 'full'].includes(options.fixture), '--fixture must be sparse or full');
  if (options.fixture === 'full') {
    assert(options.repo && /^[0-9a-f]{40}$/.test(options.from ?? '') && options.from === options.to,
      'T1 full mode requires --repo LOCAL_CLONE --from FULL_SHA --to THE_SAME_SHA');
  } else {
    assert(!options.repo && !options.from && !options.to && !options.samples, '--repo, --from, --to and --samples require --fixture full');
  }
  const cli = realpathSync(options.cli);
  accessSync(cli, constants.X_OK);
  const dist = options.dist ? realpathSync(options.dist) : join(dirname(dirname(cli)), 'lib', 'dist');
  const { DatabaseConnection } = require(join(dist, 'db', 'index.js'));
  const { normalizeOrigin } = require(join(dist, 'shared', 'config.js'));
  assert.equal(typeof DatabaseConnection.openShared, 'function', 'bundle does not contain the shared database attachment');

  const scratch = mkdtempSync(join(realpathSync(options.scratch ?? tmpdir()), 'codegraph-shared-'));
  console.log(`Private scratch retained at ${scratch}`);
  process.env.SQLITE_TMPDIR = scratch;
  const buildEnv = isolatedEnv(scratch, 'builder');
  const measure = options['cgroup-parent'] ? ioMeasurement(options['cgroup-parent'], scratch, run, { cwd: scratch, env: buildEnv }) : null;
  const { checkout, repo, source, commit, checkClean } = fixture(scratch, options, buildEnv, normalizeOrigin);
  console.log(`Fixture: ${options.fixture}; repo=${repo}; commit=${commit}; checkout=${checkout}`);
  const store = join(scratch, 'store');
  const decoy = join(scratch, 'config-store-decoy');
  configure(buildEnv, decoy, repo, source);
  buildEnv.CODEGRAPH_SHARED_DIR = store;
  const build = run(cli, ['base', 'build', '--repo', repo], { cwd: checkout, env: buildEnv });
  console.log(`Base build: exit 0; ${build.seconds.toFixed(3)} s`);
  assert(!existsSync(decoy), 'base build used config store despite CODEGRAPH_SHARED_DIR');

  const arms = ['fresh-a', 'fresh-b', 'shared'].map((label) => ({ cwd: checkout, env: isolatedEnv(scratch, label) }));
  configure(arms[2].env, store, repo, source);
  const init = (arm, label, io) => {
    const args = ['init', '--yes', '--local-only'];
    const trace = join(scratch, `${label}.parse`);
    writeFileSync(trace, '', { flag: 'wx' });
    const opts = { ...arm, env: { ...arm.env, CODEGRAPH_TRACE_PARSE: trace } };
    const result = io ? measure(label, cli, args, opts) : run(cli, args, opts);
    assert(!result.stderr.includes('CODEGRAPH_TRACE_PARSE is incomplete'), `UNKNOWN: ${label} parser trace is incomplete`);
    const paths = parsePaths(trace, checkout);
    console.log(`${label} init: exit 0; ${result.seconds.toFixed(3)} s; ${paths.length} parses`
      + (io ? `; io.stat ${result.device} wbytes=${result.writes}` : ''));
    return { paths, ...result };
  };
  // Publish the shared overlay before either fresh oracle exists.
  const sharedInit = init(arms[2], 'shared', Boolean(measure));
  const freshA = init(arms[0], 'fresh-a', Boolean(measure));
  if (measure) {
    assert(freshA.writes > 0n,
      `UNKNOWN: c-r3 fresh init reported no writes for mount device ${freshA.device}; cannot validate writeback accounting`);
  }
  const freshB = init(arms[1], 'fresh-b', false);
  assert(freshA.paths.length && freshB.paths.length, 'UNKNOWN: fresh parser trace did not witness parsing');
  if (options.fixture === 'sparse') {
    for (const arm of [freshA, freshB]) assert(arm.paths.includes(join(checkout, 'src', 'core.ts')), 'UNKNOWN: parser trace missed the fixture source file');
  }
  assert.throws(() => assertNoParses(freshA.paths, 'fresh control'), { message: /^fresh control parsed [1-9]\d* files/ });
  assertNoParses(sharedInit.paths, 'shared init');
  assert(sharedInit.seconds <= 60, `c-r3: init took ${sharedInit.seconds.toFixed(3)} s (limit 60 s)`);
  if (measure) {
    assert(sharedInit.writes <= BigInt(64 * MiB), `c-r3: ${sharedInit.writes} write bytes exceed 64 MiB`);
  } else {
    console.log('c-r3 write bytes not measured; use --cgroup-parent for full acceptance');
  }

  const [a, b, shared] = arms.map((arm, i) => readStatus(cli, arm, checkout, ['fresh-a', 'fresh-b', 'shared'][i]));
  for (const { status } of [a, b]) assert.equal(status.mode, undefined, 'fresh oracle used shared mode');
  for (const [field, expected] of Object.entries({ mode: 'shared', state: 'ready', repo, store, differences: 0 })) {
    assert.equal(shared.status[field], expected, `shared status: ${field}`);
  }
  const generation = shared.status.generation;
  assert(typeof generation === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(generation), 'shared status did not name a generation');
  for (const [other, label] of [[b, 'fresh oracles'], [shared, 'shared vs fresh']]) {
    assert.deepEqual(stableStatus(a.status), stableStatus(other.status), `${label}: status differs outside known exceptions`);
    assert(a.stderr.equals(other.stderr), `${label}: status stderr differs`);
  }
  checkClean();

  const repoStore = join(store, repo);
  assert.equal(readFileSync(join(repoStore, 'newest'), 'utf8').trim(), generation, 'checkout did not select the published base');
  const baseDir = join(repoStore, 'bases', generation);
  const manifest = json(join(baseDir, 'manifest.json'));
  assert.equal(manifest.commit, commit, 'base built from the wrong commit');
  assert.equal(manifest.generation, generation, 'base manifest did not match the published generation');
  assert.equal(manifest.repo, repo, 'base manifest belongs to the wrong repository');
  const baseDb = join(baseDir, 'codegraph.db');
  assert(!existsSync(`${baseDb}-wal`) && !existsSync(`${baseDb}-shm`), 'published base has WAL sidecars');
  const overlayDir = shared.status.indexPath;
  const overlayNames = readdirSync(overlayDir).filter((name) => /^overlay-.+\.db$/.test(name));
  assert.equal(overlayNames.length, 1, 'shared checkout must have exactly one overlay database');
  assert(!existsSync(join(overlayDir, 'codegraph.db')), 'shared checkout left a standalone database');
  const overlayAllocated = allocated(overlayDir, arms[2]);
  const baseAllocated = allocated(baseDb, arms[2]);
  const oracleDb = join(a.status.indexPath, 'codegraph.db');
  const withinAllocationBudget = (bytes) => assert(bytes <= 8 * MiB, `c-r1: ${bytes} local allocated bytes exceed 8 MiB`);
  if (options.fixture === 'full') {
    const freshAllocated = allocated(a.status.indexPath, arms[0]);
    assert.throws(() => withinAllocationBudget(freshAllocated), { message: /^c-r1:/ });
    console.log(`Standalone allocation control: ${freshAllocated} B exceeds the shared limit`);
  }
  withinAllocationBudget(overlayAllocated);
  console.log(`c-r1: overlay allocated=${overlayAllocated} B; base database allocated=${baseAllocated} B`);

  const expected = new DatabaseSync(oracleDb, { readOnly: true });
  const second = new DatabaseSync(join(b.status.indexPath, 'codegraph.db'), { readOnly: options.fixture === 'full' });
  const attached = DatabaseConnection.openShared(join(overlayDir, overlayNames[0]), baseDb);
  try {
    const schema = (db, name) => db.prepare(`SELECT version, description FROM ${name}.schema_versions ORDER BY version`).all();
    const sharedDb = attached.getDb();
    assert.equal(sharedDb.prepare('PRAGMA base.journal_mode').get().journal_mode, 'delete', 'published base must use rollback journaling');
    assert.deepEqual(schema(expected, 'main'), schema(second, 'main'), 'fresh oracle schema version mismatch');
    assert.deepEqual(schema(expected, 'main'), schema(sharedDb, 'base'), 'base schema version mismatch');
    if (options.fixture === 'sparse') checkRowControls(expected, second);
    compareRows(expected, second, 'main', 'fresh oracles');
    const counts = compareRows(expected, sharedDb, 'temp', 'shared vs fresh');
    for (const table of [...Object.keys(counts), 'mask_path', 'mask_node', 'mask_edge', 'mask_ref']) {
      assert.equal(sharedDb.prepare(`SELECT count(*) AS n FROM main.${table}`).get().n, 0, `shared init wrote physical ${table} rows`);
    }
    for (const [field, table] of [['fileCount', 'files'], ['nodeCount', 'nodes'], ['edgeCount', 'edges']]) {
      assert.equal(shared.status[field], counts[table], `status ${field} differs from compared rows`);
    }
    console.log(`Logical row parity: ${JSON.stringify(counts)}`);
    compareCli(cli, scratch, arms, readSamples(options, expected));
  } finally {
    attached.close();
    second.close();
    expected.close();
  }
  checkClean();
}

try {
  main();
} catch (error) {
  console.error(error.stack ?? error);
  process.exitCode = 1;
}
