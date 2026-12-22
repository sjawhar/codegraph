import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compareGraph, compareOutput, compareStatus, compareTable } from './shared-graph-compare.mjs';
import { checkSealedSearch } from './shared-graph-search.mjs';

const usage = `Usage (Linux): npm run test:shared-graph -- [options]
  --fixture sparse|full       Generated public sparse fixture (default), or a local repository
  --repo PATH --commit REF    Required for full; REF must already exist in PATH
  --from REF --to REF         Alias for --commit only when both resolve to the same commit
  --cli PATH                  Built dist/bin/codegraph.js or an unpacked release's bin/codegraph
  --sample SYMBOL=FILE        Repeatable; default is a cross-file caller and its callee
  --work-dir PATH             Parent for a private run directory (default: TMPDIR or system temp)
  --init-wrapper PATH         Execute PATH CLI [ARGS...] for shared init only (e.g. cgroup measurement)
  --build-wrapper PATH        Execute PATH CLI [ARGS...] for base build and fresh init
  --keep                      Keep databases, per-command stdout/stderr/timing, and traces on success
  --help                      Show this help

Environment: CODEGRAPH_HARNESS_CLI, CODEGRAPH_HARNESS_WORK_DIR, CODEGRAPH_HARNESS_KEEP=1
supply defaults for --cli, --work-dir, --keep. A failed run always retains its directory.
`;

const require = createRequire(import.meta.url);
const options = parseArgs({ options: {
  fixture: { type: 'string' }, repo: { type: 'string' }, commit: { type: 'string' },
  from: { type: 'string' }, to: { type: 'string' }, cli: { type: 'string' },
  sample: { type: 'string', multiple: true, default: [] }, 'work-dir': { type: 'string' },
  'init-wrapper': { type: 'string' }, keep: { type: 'boolean' }, help: { type: 'boolean' },
  'build-wrapper': { type: 'string' },
} }).values;
if (options.help) {
  console.log(usage);
  process.exit(0);
}
const fixture = options.fixture ?? (options.repo ? 'full' : 'sparse');
assert(['sparse', 'full'].includes(fixture), 'Expected --fixture sparse or --fixture full');
if (fixture === 'full') {
  assert(options.repo && (options.commit ? !options.from && !options.to : options.from && options.to),
    'Full fixture requires --repo and either --commit or both --from and --to');
} else {
  assert(!options.repo && !options.commit && !options.from && !options.to,
    'Repository and commit options require --fixture full');
}

const top = fileURLToPath(new URL('..', import.meta.url));
const cli = realpathSync(resolve(options.cli ?? process.env.CODEGRAPH_HARNESS_CLI ?? join(top, 'dist/bin/codegraph.js')));
const dist = cli.endsWith('.js') ? dirname(dirname(cli)) : join(dirname(dirname(cli)), 'lib/dist');
const cliCommand = cli.endsWith('.js') ? [process.execPath, cli] : [cli];
const initWrapper = options['init-wrapper'] && realpathSync(resolve(options['init-wrapper']));
const buildWrapper = options['build-wrapper'] && realpathSync(resolve(options['build-wrapper']));
const root = realpathSync(mkdtempSync(join(resolve(options['work-dir'] ?? process.env.CODEGRAPH_HARNESS_WORK_DIR ?? tmpdir()), 'shared-graph-')));
const logs = join(root, 'logs');
mkdirSync(logs);
console.log(`Shared graph harness workspace: ${root}`);

const branches = { shared: '.codegraph-shared', first: '.codegraph-fresh-1', second: '.codegraph-fresh-2' };
const repoId = 'example.invalid/codegraph/shared-graph-fixture';
const origin = `https://${repoId}.git`;
const branch = 'fixture-base';
const store = join(root, 'store');
const checkout = join(root, 'checkout');
const source = join(root, 'canonical');
const sharedHome = join(root, 'shared-home');
const freshHome = join(root, 'fresh-home');
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('GIT_') || ['CODEGRAPH_DIR', 'CODEGRAPH_SHARED_DIR', 'CODEGRAPH_TRACE_PARSE',
    'AGENTBOX_ID', 'AGENTBOX_BOX', 'AGENTBOX_PATH_MAP', 'FORCE_COLOR'].includes(key)) delete env[key];
}
Object.assign(env, {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: 'file', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1', LC_ALL: 'C', TZ: 'UTC',
});
const traces = {
  base: join(logs, 'base.parse'), shared: join(logs, 'shared.parse'),
  first: join(logs, 'fresh-1.parse'), second: join(logs, 'fresh-2.parse'),
};
const isolated = (arm, trace) => {
  const home = arm === 'shared' ? sharedHome : freshHome;
  return {
    ...env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    CODEGRAPH_DIR: branches[arm],
    ...(arm === 'shared' && { CODEGRAPH_SHARED_DIR: store }),
    ...(trace && { CODEGRAPH_TRACE_PARSE: trace }),
  };
};

let commandNumber = 0;
function run(label, command, args, cwd, commandEnv) {
  const log = join(logs, `${String(++commandNumber).padStart(3, '0')}-${label}`);
  const stdout = openSync(`${log}.stdout`, 'w');
  const stderr = openSync(`${log}.stderr`, 'w');
  const load1 = Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
  const start = performance.now();
  let result;
  try {
    result = spawnSync(command, args, { cwd, env: commandEnv, stdio: ['ignore', stdout, stderr] });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const elapsedMs = performance.now() - start;
  writeFileSync(`${log}.json`, JSON.stringify({ command, args, cwd, elapsedMs, load1,
    status: result.status, signal: result.signal }, null, 2) + '\n');
  if (result.error) throw result.error;
  assert(Number.isInteger(result.status), `${label} terminated by ${result.signal}; see ${log}.stderr`);
  return { status: result.status, stdout: readFileSync(`${log}.stdout`), stderr: readFileSync(`${log}.stderr`), log, elapsedMs, load1 };
}
function ok(result) {
  assert.equal(result.status, 0, `Command failed; see ${result.log}.stderr and ${result.log}.stdout`);
  return result;
}
function git(cwd, ...args) {
  return ok(run(`git-${args[0]}`, 'git', args, cwd, env)).stdout.toString().trim();
}
function tool(arm, label, args, { trace, cwd = checkout, wrapper, overrides } = {}) {
  const [program, ...prefix] = wrapper ? [wrapper, ...cliCommand] : cliCommand;
  return run(`${arm}-${label}`, program, [...prefix, ...args], cwd, { ...isolated(arm, trace), ...overrides });
}
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
function traceCount(path) {
  const text = readFileSync(path, 'utf8');
  return text ? text.trimEnd().split('\n').length : 0;
}
function flock(path, mode, ...command) {
  return run(`lease-${mode}`, 'flock', ['-n', '-E', '75', mode, path, ...command], checkout, env);
}

function prepareCheckout() {
  let commit;
  if (fixture === 'sparse') {
    mkdirSync(source);
    git(source, 'init', '--initial-branch', branch);
    mkdirSync(join(source, 'included'));
    mkdirSync(join(source, 'excluded'));
    writeFileSync(join(source, '.gitignore'), '/tsconfig.json\n');
    writeFileSync(join(source, 'excluded/not-source.txt'), 'This tracked file stays outside the sparse cone.\n');
    writeFileSync(join(source, 'included/rate.ts'), `export function computeFixtureRate(units: number) { return units * 7; }\n`);
    writeFileSync(join(source, 'included/quote.ts'), `import { computeFixtureRate } from './rate';
import { unavailableFixtureFormatter } from './unknown-fixture-module';
export function quoteFixtureOrder(units: number) { return computeFixtureRate(units); }
export function formatFixtureOrder(units: number) { return unavailableFixtureFormatter(quoteFixtureOrder(units)); }
`);
    writeFileSync(join(source, 'included/quote.test.ts'), `import { quoteFixtureOrder } from './quote';
export function testFixtureOrder() { return quoteFixtureOrder(2) === 14; }
`);
    git(source, 'add', '.');
    git(source, '-c', 'user.name=CodeGraph Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-m', 'Add public shared graph fixture');
    commit = git(source, 'rev-parse', 'HEAD');
    git(source, 'remote', 'add', 'origin', origin);
  } else {
    const input = realpathSync(resolve(options.repo));
    const commitAt = (ref) => git(input, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
    commit = commitAt(options.commit ?? options.from);
    if (options.to) assert.equal(commitAt(options.to), commit, 'This harness requires identical base and checkout commits');
    // Only the disposable clone gets refs or worktrees; the supplied repository is read-only input.
    git(root, 'clone', '--shared', '--no-checkout', '--', input, source);
    git(source, 'switch', '--force-create', branch, commit);
    git(source, 'remote', 'set-url', 'origin', origin);
  }
  git(root, 'clone', '--shared', '--branch', branch, ...(fixture === 'sparse' ? ['--sparse'] : []), '--', source, checkout);
  git(checkout, 'remote', 'set-url', 'origin', origin);
  if (fixture === 'sparse') {
    git(checkout, 'sparse-checkout', 'set', 'included');
    assert(git(checkout, 'ls-files', 'excluded/not-source.txt'));
    assert(!existsSync(join(checkout, 'excluded/not-source.txt')), 'Sparse checkout materialized the excluded file');
  }
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), commit);
  writeFileSync(join(checkout, '.git/info/exclude'), '\n/.codegraph-*\n', { flag: 'a' });
  assert.equal(git(checkout, 'status', '--porcelain'), '');
  return commit;
}

function assertStatus(status, arm, counts) {
  assert.equal(status.initialized, true);
  assert.equal(status.projectPath, checkout);
  assert.equal(status.indexPath, join(checkout, branches[arm]));
  assert.equal(status.fileCount, counts.files);
  assert.equal(status.nodeCount, counts.nodes);
  assert.equal(status.edgeCount, counts.edges);
  assert.deepEqual(status.pendingChanges, { added: 0, modified: 0, removed: 0 });
  assert.equal(status.worktreeMismatch, null);
  assert.equal(status.rebuildInProgress, false);
  assert.equal(status.index.state, 'complete');
  assert.equal(status.index.pendingRefs, 0);
}

function openShared(CodeGraph) {
  // The library reads the same environment as a CLI process. Do not change it during a live command.
  const overrides = isolated('shared');
  const keys = ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'CODEGRAPH_DIR', 'CODEGRAPH_SHARED_DIR', 'AGENTBOX_ID', 'AGENTBOX_PATH_MAP'];
  const saved = keys.map((key) => [key, process.env[key]]);
  try {
    for (const key of keys) {
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    }
    return CodeGraph.openSync(checkout, { readOnly: true });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function selectSamples(db) {
  const edge = db.prepare(`SELECT e.id, src.name AS caller, src.file_path AS callerFile,
      dst.name AS callee, dst.file_path AS calleeFile, dst.id AS calleeId
    FROM edges e JOIN nodes src ON src.id = e.source JOIN nodes dst ON dst.id = e.target
    WHERE e.kind = 'calls' AND src.file_path <> dst.file_path
      AND src.kind IN ('function','method') AND dst.kind IN ('function','method')
      AND src.name NOT GLOB '*[^a-zA-Z0-9_]*' AND dst.name NOT GLOB '*[^a-zA-Z0-9_]*'
      AND (? IS NULL OR dst.name = ?)
    ORDER BY src.file_path, src.start_line, dst.file_path, dst.start_line, e.line, e.col, src.id, dst.id
    LIMIT 1`).get(...(fixture === 'sparse' ? ['computeFixtureRate', 'computeFixtureRate'] : [null, null]));
  assert(edge, 'UNKNOWN: the fresh graph has no suitable cross-file call for the removal control');
  const samples = options.sample.length ? options.sample.map((sample) => {
    const p = sample.indexOf('=');
    assert(p > 0 && p < sample.length - 1, `Expected --sample SYMBOL=FILE, got ${sample}`);
    return [sample.slice(0, p), sample.slice(p + 1)];
  }) : [[edge.callee, edge.calleeFile], [edge.caller, edge.callerFile]];
  for (const [symbol, file] of samples) {
    assert(db.prepare('SELECT id FROM nodes WHERE name = ? AND file_path = ? LIMIT 1').get(symbol, file),
      `UNKNOWN: sample ${symbol} is not indexed in ${file}`);
  }
  return { edge, samples };
}

function cliCases(samples) {
  const cases = [];
  for (const [symbol, file] of samples) {
    cases.push(['query', symbol], ['query', symbol, '--json'], ['explore', symbol],
      ['node', symbol, '--file', file], ['node', '--file', file, '--limit', '20'],
      ['callers', symbol, '--file', file], ['callees', symbol, '--file', file],
      ['impact', symbol, '--file', file], ['affected', file, '--json']);
  }
  cases.push(['files'], ['files', '--format', 'flat', '--json'], ['query', 'noSuchSharedGraphSymbolQz7', '--json']);
  return cases;
}

function negativeControls(left, right, edge, missingCallerArgs) {
  const before = ok(tool('second', 'control-before', missingCallerArgs));
  const beforeCallers = JSON.parse(before.stdout);
  assert(beforeCallers.callers.some((node) => node.name === edge.caller && node.filePath === edge.callerFile),
    'UNKNOWN: the chosen caller was not returned by the CLI');

  right.exec('BEGIN');
  try {
    assert.equal(right.prepare("UPDATE nodes SET docstring = 'fixture changes payload, not identity' WHERE id = ?").run(edge.calleeId).changes, 1);
    assert.throws(() => compareTable('payload control', 'nodes', left, right), /payload control: nodes differs/);
    const refCount = right.prepare('SELECT count(*) AS n FROM unresolved_refs').get().n;
    assert.equal(right.prepare("UPDATE unresolved_refs SET candidates = '[\"fixture altered candidate\"]' WHERE id = (SELECT min(id) FROM unresolved_refs)").run().changes, 1);
    assert.equal(right.prepare('SELECT count(*) AS n FROM unresolved_refs').get().n, refCount);
    assert.throws(() => compareTable('reference payload control', 'unresolved_refs', left, right),
      /reference payload control: unresolved_refs differs/);
    right.prepare(`INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col,
      file_path, language, status, name_tail)
      SELECT e.source, dst.name, e.kind, coalesce(e.line, src.start_line), coalesce(e.col, src.start_column),
        src.file_path, src.language, 'failed', dst.name
      FROM main.edges e JOIN nodes src ON src.id = e.source JOIN nodes dst ON dst.id = e.target WHERE e.id = ?`).run(edge.id);
    assert.equal(right.prepare('DELETE FROM edges WHERE id = ?').run(edge.id).changes, 1);
    assert.throws(() => compareTable('missing call control', 'edges', left, right), /missing call control: edges differs/);
  } finally {
    right.exec('ROLLBACK');
  }

  const edgeRow = right.prepare('SELECT * FROM edges WHERE id = ?').get(edge.id);
  assert.equal(right.prepare('DELETE FROM edges WHERE id = ?').run(edge.id).changes, 1);
  try {
    const after = ok(tool('second', 'control-missing-caller', missingCallerArgs));
    assert.throws(() => compareOutput('caller control', before, after), /caller control: stdout differs/);
    assert.throws(() => compareOutput('stderr control', before,
      { ...before, stderr: Buffer.concat([before.stderr, Buffer.from('wrong stderr')]) }), /stderr control: stderr differs/);
    assert.throws(() => compareOutput('exit control', before, { ...before, status: 1 }), /exit control: exit status/);
  } finally {
    const fields = Object.keys(edgeRow);
    right.prepare(`INSERT INTO edges (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`)
      .run(...Object.values(edgeRow));
  }
  right.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}

async function main() {
  const commit = prepareCheckout();
  mkdirSync(join(sharedHome, '.config/codegraph'), { recursive: true });
  mkdirSync(freshHome);
  writeFileSync(join(sharedHome, '.config/codegraph/shared.json'), JSON.stringify({
    store: join(root, 'not-the-store'), repositories: [{ repo: repoId, defaultBranch: branch, sourceClone: source }],
  }));
  for (const trace of Object.values(traces)) writeFileSync(trace, '', { flag: 'wx' });
  const build = ok(tool('shared', 'base-build', ['base', 'build', '--repo', repoId], {
    trace: traces.base, cwd: source, wrapper: buildWrapper,
  }));
  assert(!existsSync(join(root, 'not-the-store')), 'CODEGRAPH_SHARED_DIR did not override shared.json');

  const repo = join(store, repoId);
  const bases = readdirSync(join(repo, 'bases')).filter((name) => existsSync(join(repo, 'bases', name, 'manifest.json')));
  assert.equal(bases.length, 1, 'Expected one published base generation');
  const [generation] = bases;
  assert.equal(readFileSync(join(repo, 'newest'), 'utf8').trim(), generation);
  const base = join(repo, 'bases', generation, 'codegraph.db');
  const lease = join(dirname(base), 'lease');
  const manifest = readJson(join(dirname(base), 'manifest.json'));
  assert.equal(manifest.repo, repoId);
  assert.equal(manifest.generation, generation);
  assert.equal(manifest.parent, null);
  assert.equal(manifest.commit, commit);
  for (const field of ['cli', 'extraction', 'schema', 'search']) assert(manifest.engine[field] != null, `Manifest engine missing ${field}`);
  assert(Array.isArray(manifest.files) && manifest.files.length > 0, 'UNKNOWN: base has no manifest files');
  if (fixture === 'sparse') {
    const file = manifest.files.find((entry) => entry.path === 'included/rate.ts');
    assert.equal(file?.blobId, git(checkout, 'rev-parse', `${commit}:included/rate.ts`));
  }
  assert.equal(statSync(lease).size, 0);
  const baseBefore = statSync(base, { bigint: true });
  assert(baseBefore.size > 0n);
  ok(tool('first', 'init', ['init', '--yes', '--local-only'], { trace: traces.first, wrapper: buildWrapper }));
  const sharedInit = ok(tool('shared', 'init', ['init', '--yes', '--local-only'], { trace: traces.shared, wrapper: initWrapper }));
  ok(tool('second', 'init', ['init', '--yes', '--local-only'], { trace: traces.second, wrapper: buildWrapper }));
  for (const arm of ['first', 'second']) {
    assert(traceCount(traces[arm]) > 0, `UNKNOWN: no parser-entry trace for the ${arm} fresh index`);
  }
  assert(traceCount(traces.base) > 0, 'UNKNOWN: base build never emitted a parser-entry trace');
  assert(!sharedInit.stderr.includes(Buffer.from('CODEGRAPH_TRACE_PARSE is incomplete')),
    'UNKNOWN: shared init could not write the parser-entry trace');
  assert.equal(traceCount(traces.shared), 0, 'Unchanged shared init parsed files');
  assert(sharedInit.elapsedMs <= 60_000, `Unchanged shared init took ${sharedInit.elapsedMs} ms (limit 60000)`);
  const sharedDir = join(checkout, branches.shared);
  const dbNames = readdirSync(sharedDir).filter((name) => name.endsWith('.db'));
  assert.equal(dbNames.length, 1);
  assert.match(dbNames[0], /^overlay-[a-z0-9]+\.db$/i);
  const overlay = join(sharedDir, dbNames[0]);
  const overlayDb = new DatabaseSync(overlay, { readOnly: true });
  try {
    for (const table of ['files', 'nodes', 'edges', 'unresolved_refs', 'object_members',
      'mask_path', 'mask_node', 'mask_edge', 'mask_ref']) {
      assert.equal(overlayDb.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, `Unchanged overlay holds ${table} rows`);
    }
    const metadata = Object.fromEntries(overlayDb.prepare(`SELECT key, value FROM project_metadata
      WHERE key IN ('repo', 'generation', 'engine', 'differences')`).all().map(({ key, value }) => [key, value]));
    assert.deepEqual(metadata, { repo: repoId, generation, engine: JSON.stringify(manifest.engine), differences: '0' });
  } finally {
    overlayDb.close();
  }
  const allocated = Number(ok(run('overlay-allocated', 'du', ['-s', '-B1', sharedDir], checkout, env)).stdout.toString().split(/\s/, 1)[0]);
  assert(allocated > 0 && allocated <= 8 * 1024 ** 2, `Unchanged overlay occupies ${allocated} bytes (limit 8 MiB)`);
  const registrations = readdirSync(join(repo, 'overlays')).filter((name) => name.endsWith('.json'));
  assert.equal(registrations.length, 1);
  const record = readJson(join(repo, 'overlays', registrations[0]));
  assert.equal(record.checkoutRoot, checkout);
  assert.equal(record.generation, generation);
  assert.deepEqual(record.engine, manifest.engine);
  assert.equal(record.agentboxId, null);
  assert(Number.isFinite(record.lastCommandAt) && record.lastCommandAt > 0);

  const fresh1 = new DatabaseSync(join(checkout, branches.first, 'codegraph.db'), { readOnly: true });
  const fresh2 = new DatabaseSync(join(checkout, branches.second, 'codegraph.db'));
  try {
    const { edge, samples } = selectSamples(fresh2);
    negativeControls(fresh1, fresh2, edge, ['callers', edge.callee, '--file', edge.calleeFile, '--json', '--limit', '10000']);
    const counts = compareGraph('independent fresh indexes', fresh1, fresh2);
    assert.equal(manifest.files.length, counts.files);
    console.log(`Stable graph rows: ${JSON.stringify(counts)}; sample: ${JSON.stringify(samples)}`);
    for (const [i, args] of cliCases(samples).entries()) {
      const tag = `${i}-${args[0]}`;
      const a = ok(tool('first', tag, args));
      compareOutput(`fresh determinism ${tag}`, a, ok(tool('second', tag, args)));
      if (args[0] === 'query' && args.includes('--json') && args[1] !== 'noSuchSharedGraphSymbolQz7') {
        const hits = JSON.parse(a.stdout);
        assert(hits.some(({ node }) => node.name === args[1]), `UNKNOWN: query did not return ${args[1]}`);
        assert(hits.every(({ node }) => !Object.hasOwn(node, 'updatedAt')), 'Query JSON exposes index-local timestamps');
      }
      if (fixture === 'sparse' && args[0] === 'affected') {
        assert.deepEqual(JSON.parse(a.stdout).affectedTests, ['included/quote.test.ts']);
      }
      compareOutput(`shared parity ${tag}`, a, ok(tool('shared', tag, args)));
    }
    const failure = tool('first', 'missing-node-argument', ['node']);
    assert.equal(failure.status, 1, 'CLI accepted node without a symbol or file');
    assert(failure.stderr.length, 'CLI did not explain the missing argument');
    for (const arm of ['second', 'shared']) {
      compareOutput(`${arm} usage error`, failure, tool(arm, 'missing-node-argument', ['node']));
    }
    const a = ok(tool('first', 'status', ['status', '--json', '--strict']));
    const b = ok(tool('second', 'status', ['status', '--json', '--strict']));
    const c = ok(tool('shared', 'status', ['status', '--json', '--strict']));
    assertStatus(JSON.parse(a.stdout), 'first', counts);
    assertStatus(compareStatus('fresh status determinism', a, b), 'second', counts);
    const ready = compareStatus('shared status parity', a, c);
    assertStatus(ready, 'shared', counts);
    assert.deepEqual({ mode: ready.mode, repo: ready.repo, store: ready.store, generation: ready.generation,
      differences: ready.differences, state: ready.state },
    { mode: 'shared', repo: repoId, store, generation, differences: 0, state: 'ready' });

    ok(flock(lease, '-x', 'true'));
    const held = run('lease-with-exclusive-reader-control', 'flock',
      ['-n', '-E', '75', '-x', lease, ...cliCommand, 'query', edge.callee, '--json'], checkout, isolated('shared'));
    assert.notEqual(held.status, 0, 'Shared CLI read succeeded while an exclusive generation lease was held');
    assert.notEqual(held.status, 75, 'Exclusive control could not acquire the generation lease');
    assert.match(held.stderr.toString(), /lease|busy|lock/i);

    const { default: CodeGraph } = require(join(dist, 'index.js'));
    const graph = openShared(CodeGraph);
    try {
      assert.equal(flock(lease, '-x', 'true').status, 75, 'Reader does not block an exclusive lease');
      ok(flock(lease, '-s', 'true'));
      const db = graph.db.getDb();
      assert.equal(realpathSync(db.prepare('PRAGMA database_list').all().find((row) => row.name === 'base').file), base);
      assert.equal(db.prepare('PRAGMA base.journal_mode').get().journal_mode, 'delete');
      assert.deepEqual(compareGraph('logical shared graph', fresh1, db), counts);
      if (fixture === 'sparse') {
        const { QueryPool } = require(join(dist, 'mcp/query-pool.js'));
        const pool = new QueryPool({ root: null, size: 1 });
        const recordFile = join(repo, 'overlays', registrations[0]);
        writeFileSync(recordFile, JSON.stringify({ ...record, generation: 'deliberately-missing' }));
        try {
          const wrong = tool('shared', 'root-only-generation-control', ['query', edge.callee]);
          assert.notEqual(wrong.status, 0, 'The control did not change generation selection');
          const answer = await pool.run('codegraph_search', { query: edge.callee }, graph.getSharedReadTarget());
          assert(!answer.isError && answer.content.some(({ text }) => text?.includes(edge.callee)),
            `Worker did not answer from the selected generation: ${JSON.stringify(answer)}`);
        } finally {
          await pool.destroy();
          writeFileSync(recordFile, JSON.stringify(record));
        }
      }
    } finally {
      graph.destroy();
    }
    ok(flock(lease, '-x', 'true'));
  } finally {
    fresh2.close();
    fresh1.close();
  }

  const newPath = join(checkout, 'shared-graph-divergence-control.ts');
  writeFileSync(newPath, 'export function newUntrackedFixtureSymbol() { return 1; }\n', { flag: 'wx' });
  try {
    const refused = tool('shared', 'diverged-init', ['init', '--yes', '--local-only'], {
      overrides: { CODEGRAPH_DIR: '.codegraph-diverged-control' },
    });
    assert.notEqual(refused.status, 0, 'Production shared init accepted a divergent checkout');
    assert(!existsSync(join(checkout, '.codegraph-diverged-control/codegraph.db')), 'Divergent init fell back to a full index');
  } finally {
    rmSync(newPath);
  }
  if (fixture === 'sparse') {
    const config = join(checkout, 'tsconfig.json');
    writeFileSync(config, '{"compilerOptions":{"paths":{"*":["./unavailable/*"]}}}\n', { flag: 'wx' });
    try {
      assert.equal(git(checkout, 'status', '--porcelain'), '', 'Resolver input control must be invisible to Git status');
      const refused = tool('shared', 'ignored-resolver-input', ['sync']);
      assert.notEqual(refused.status, 0, 'Shared sync accepted an ignored resolver input change');
      assert.match(refused.stderr.toString(), /needs-rebase.*tsconfig\.json/);
    } finally { rmSync(config); }
    const nested = join(checkout, 'nested-checkout');
    mkdirSync(nested);
    git(nested, 'init', '--initial-branch', branch);
    try {
      const read = tool('shared', 'nested-repo-query', ['query', edge.callee], { cwd: nested });
      assert.notEqual(read.status, 0, 'An unrelated nested repository borrowed the shared index');
      ok(tool('shared', 'nested-repo-uninit', ['uninit', '--force'], { cwd: nested }));
      assert(existsSync(overlay), 'Uninitializing a nested repository removed its parent overlay');
    } finally { rmSync(nested, { recursive: true }); }
  }
  const baseAfter = statSync(base, { bigint: true });
  for (const field of ['ino', 'dev', 'size', 'mtimeNs', 'ctimeNs']) assert.equal(baseBefore[field], baseAfter[field], `Base changed: ${field}`);
  for (const suffix of ['-shm', '-wal', '-journal']) assert(!existsSync(base + suffix), `Unexpected base sidecar: ${base + suffix}`);
  assert.equal(git(checkout, 'status', '--porcelain'), '', 'Harness changed the checkout inputs');
  checkSealedSearch(dist, join(root, 'sealed-search'));
  console.log(`base build ${Math.round(build.elapsedMs)} ms (load ${build.load1}); ` +
    `shared init ${Math.round(sharedInit.elapsedMs)} ms (load ${sharedInit.load1}); ` +
    `overlay ${allocated} allocated bytes; ${traceCount(traces.shared)} shared parses`);
  console.log(`Shared/fresh graph and CLI parity: ${fixture}`);
}

try {
  await main();
  if (!options.keep && process.env.CODEGRAPH_HARNESS_KEEP !== '1') rmSync(root, { recursive: true });
} catch (error) {
  console.error(error);
  console.error(`Shared graph harness failed; retained ${root}`);
  process.exitCode = 1;
}
