// Tests of the c-r4-update harness additions (INFRA-6812, plan t3s): Job sizing, output sizes, row equality,
// the SIGTERM receipt and the quick_check phase. Run: node --test scripts/shared-graph/c-r4-update/harness.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { render } = require('./render.cjs');

const template = () => ({
  apiVersion: 'batch/v1', kind: 'Job',
  metadata: { namespace: 'builds', labels: { 'theorem.dev/omp-session': '01a295ab-538d-715a-b4b0-1aa259d4aec6' }, annotations: {} },
  spec: { template: { metadata: { labels: {}, annotations: {} }, spec: {
    volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { resources: { requests: {} } } } } }],
    containers: [{ name: 'build', command: ['/bin/bash', '-c'] }] } } },
});
const spec = (kind, memory, extra = {}) => ({
  kind, target: 'legion', head: 'a'.repeat(40), run: '6812-t3s-cr4-test', label: 'blg-test', session: '01a295ab-538d-715a-b4b0-1aa259d4aec6',
  title: 't', deadline: 36000, scratchGiB: 80, cpu: '4', memory, entry: '/bin/true',
  env: { CR4_SOURCE_URI: 'gs://x', ...extra }, files: {},
});

test('a base Job may take more memory than 16 GiB, so a parent build does not run out of memory', () => {
  const job = render(spec('base', '32Gi'), template());
  assert.equal(job.spec.template.spec.containers[0].resources.limits.memory, '32Gi');
  assert.equal(job.spec.template.spec.containers[0].resources.requests.memory, '32Gi');
});

test('an update Job still takes exactly 4 CPUs and 16 GiB', () => {
  const env = { CR4_UPDATE_DEADLINE: '2700', CODEGRAPH_TRACE_PARSE: '1', CODEGRAPH_TRACE_RESOLVE: '1', CODEGRAPH_TRACE_SHARED_PHASES: '1', CR4_NAMED: 'a.ts' };
  assert.throws(() => render(spec('update', '32Gi', env), template()), /16 GiB/);
  assert.equal(render(spec('update', '16Gi', env), template()).spec.template.spec.containers[0].resources.limits.memory, '16Gi');
});

test('an agent-infra update refuses a plaintext fresh build for row equality, as it refuses a plaintext parent', () => {
  const env = { CR4_UPDATE_DEADLINE: '2700', CODEGRAPH_TRACE_PARSE: '1', CODEGRAPH_TRACE_RESOLVE: '1', CODEGRAPH_TRACE_SHARED_PHASES: '1',
    CR4_PRIVATE: 'ciphertext', CR4_COLLECTOR_CERT: 'QUJD' };
  const privateSpec = (extra) => ({ ...spec('update', '16Gi', { ...env, ...extra }), target: 'agent-infra', env: { ...env, ...extra } });
  assert.doesNotThrow(() => render(privateSpec({ CR4_TARGET_GEN: 'g' }), template()));
  assert.throws(() => render(privateSpec({ CR4_TARGET_URI: 'gs://x' }), template()), /CR4_TARGET_URI cannot be a plaintext object/);
});

// ---------------------------------------------------------------- output sizes, row equality, SIGTERM, quick_check

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, openSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const scratch = () => mkdtempSync(join(process.env.CR4_TEST_TMP || tmpdir(), 'cr4-harness-'));

// The graph tables of the engine's schema that the equality reads (src/db/schema.sql and
// src/shared/base-read-statistics.ts at t3s 35023b9a), with rows a fresh build could hold.
function graphDb(path, { edgeOrder = 'forward' } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, language TEXT NOT NULL, size INTEGER NOT NULL,
      modified_at INTEGER NOT NULL, indexed_at INTEGER NOT NULL, node_count INTEGER DEFAULT 0, errors TEXT, generated INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL, file_path TEXT NOT NULL,
      language TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_column INTEGER NOT NULL,
      docstring TEXT, signature TEXT, visibility TEXT, is_exported INTEGER DEFAULT 0, is_async INTEGER DEFAULT 0, is_static INTEGER DEFAULT 0,
      is_abstract INTEGER DEFAULT 0, decorators TEXT, type_parameters TEXT, return_type TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
      metadata TEXT, line INTEGER, col INTEGER, provenance TEXT DEFAULT NULL);
    CREATE TABLE unresolved_refs (id INTEGER PRIMARY KEY AUTOINCREMENT, from_node_id TEXT NOT NULL, reference_name TEXT NOT NULL,
      reference_kind TEXT NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL, candidates TEXT, file_path TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT 'unknown', status TEXT NOT NULL DEFAULT 'pending', name_tail TEXT NOT NULL DEFAULT '');
    CREATE TABLE shared_file_edge_totals (file_path TEXT PRIMARY KEY, edge_count INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE shared_node_fts_tokens (node_id TEXT PRIMARY KEY, tokens INTEGER NOT NULL) WITHOUT ROWID;
  `);
  const stamp = edgeOrder === 'forward' ? 1000 : 2000; // timestamps differ between two correct builds
  db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('a.ts', 'h1', 'typescript', 10, stamp, stamp, 2, null, 0);
  db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('b.ts', 'h2', 'typescript', 20, stamp, stamp, 1, null, 0);
  const node = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column,
    end_column, updated_at) VALUES (?, ?, ?, ?, ?, 'typescript', ?, ?, 0, 1, ?)`);
  node.run('n1', 'function', 'f', 'a.ts::f', 'a.ts', 1, 2, stamp);
  node.run('n2', 'function', 'g', 'a.ts::g', 'a.ts', 3, 4, stamp);
  node.run('n3', 'function', 'h', 'b.ts::h', 'b.ts', 1, 2, stamp);
  const edges = [['n1', 'n2', 'calls', 1], ['n2', 'n3', 'calls', 3], ['n1', 'n3', 'references', 2]];
  const edge = db.prepare('INSERT INTO edges (source, target, kind, line, col) VALUES (?, ?, ?, ?, 0)');
  for (const row of edgeOrder === 'forward' ? edges : [...edges].reverse()) edge.run(...row);
  db.prepare(`INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, status)
    VALUES ('n3', 'missing', 'calls', 2, 0, 'b.ts', 'failed')`).run();
  db.prepare('INSERT INTO shared_file_edge_totals VALUES (?, ?)').run('a.ts', 1);
  db.prepare('INSERT INTO shared_node_fts_tokens VALUES (?, ?)').run('n1', 3);
  db.prepare('INSERT INTO shared_node_fts_tokens VALUES (?, ?)').run('n2', 3);
  db.prepare('INSERT INTO shared_node_fts_tokens VALUES (?, ?)').run('n3', 4);
  db.close();
  return path;
}

test('output sizes: the raw size and the zstd level 9 size of a generation database', async () => {
  const { databaseSizes } = await import('./measure.mjs');
  const dir = scratch();
  try {
    const file = join(dir, 'codegraph.db');
    // Compressible but not trivial: repeated text with a counter.
    writeFileSync(file, Array.from({ length: 200_000 }, (_, i) => `row ${i % 977} name_${i % 131} kind_${i % 7}\n`).join(''));
    const sizes = await databaseSizes(file);
    assert.equal(sizes.rawBytes, statSync(file).size);
    assert.equal(sizes.zstdLevel, 9);
    const cli = spawnSync('zstd', ['-9', '-c', '-q', '--single-thread', file], { maxBuffer: 1 << 28 });
    if (cli.status === 0) {
      // libzstd at level 9 in one thread, as the zstd tool does it; the frame headers may differ by a few bytes.
      assert(Math.abs(sizes.zstdBytes - cli.stdout.length) <= 64, `${sizes.zstdBytes} against zstd -9 ${cli.stdout.length}`);
    } else {
      assert(sizes.zstdBytes > 0 && sizes.zstdBytes < sizes.rawBytes / 4);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('row equality: equal graphs pass, also with other surrogate IDs and timestamps', async () => {
  const { compareGraphs } = await import('./equality.mjs');
  const dir = scratch();
  try {
    const result = compareGraphs(graphDb(join(dir, 'update.db')), graphDb(join(dir, 'fresh.db'), { edgeOrder: 'reverse' }));
    assert.equal(result.verdict, 'EQUAL', JSON.stringify(result));
    assert.deepEqual(Object.keys(result.tables).sort(),
      ['edges', 'files', 'nodes', 'shared_file_edge_totals', 'shared_node_fts_tokens', 'unresolved_refs']);
    assert.equal(result.tables.edges.update.rows, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('row equality: a planted stale total fails the comparison, naming its table', async () => {
  const { compareGraphs } = await import('./equality.mjs');
  const dir = scratch();
  try {
    const update = graphDb(join(dir, 'update.db'));
    const db = new DatabaseSync(update);
    assert.equal(db.prepare('UPDATE shared_file_edge_totals SET edge_count = edge_count + 7').run().changes, 1);
    db.close();
    const result = compareGraphs(update, graphDb(join(dir, 'fresh.db')));
    assert.equal(result.verdict, 'DIFFERENT');
    assert.deepEqual(result.different, ['shared_file_edge_totals']);
    assert.equal(result.tables.shared_file_edge_totals.onlyInUpdate, 1);
    assert.equal(result.tables.shared_file_edge_totals.onlyInFresh, 1);
    assert.equal(result.detail.shared_file_edge_totals.onlyInUpdate.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('row equality: a dropped edge fails the comparison; so does a stale FTS token count', async () => {
  const { compareGraphs } = await import('./equality.mjs');
  const dir = scratch();
  try {
    const update = graphDb(join(dir, 'update.db'));
    const db = new DatabaseSync(update);
    assert.equal(db.prepare("DELETE FROM edges WHERE kind = 'references'").run().changes, 1);
    assert.equal(db.prepare("UPDATE shared_node_fts_tokens SET tokens = 9 WHERE node_id = 'n3'").run().changes, 1);
    db.close();
    const result = compareGraphs(update, graphDb(join(dir, 'fresh.db')));
    assert.equal(result.verdict, 'DIFFERENT');
    assert.deepEqual(result.different, ['edges', 'shared_node_fts_tokens']);
    assert.equal(result.tables.edges.update.rows, 2);
    assert.equal(result.tables.edges.onlyInFresh, 1);
    assert.equal(result.tables.edges.onlyInUpdate, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('row equality: a duplicated row is a difference although the distinct rows match', async () => {
  const { compareGraphs } = await import('./equality.mjs');
  const dir = scratch();
  try {
    const update = graphDb(join(dir, 'update.db'));
    const db = new DatabaseSync(update);
    db.prepare("INSERT INTO edges (source, target, kind, line, col) VALUES ('n1', 'n2', 'calls', 1, 0)").run();
    db.close();
    const result = compareGraphs(update, graphDb(join(dir, 'fresh.db')));
    assert.deepEqual(result.different, ['edges']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the update Job end to end (job.sh, update-driver.mjs and the preload) with a stand-in CLI and a local store

const FAKE_CLI = String.raw`
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
const args = process.argv.slice(2);
// A large base's quick_check is long work inside SQLite's own step. Stand in for it below the preload's layer:
// a quick_check statement's get spins 400 ms before the real step runs.
const step = StatementSync.prototype.get;
StatementSync.prototype.get = function slowQuickCheckStep(...rest) {
  if (/quick_check/.test(this.sourceSQL)) { const end = Date.now() + 400; while (Date.now() < end) { /* busy */ } }
  return step.apply(this, rest);
};
const option = (name) => args[args.indexOf(name) + 1];
const phase = (p, e, ms = 0) => appendFileSync(process.env.CODEGRAPH_TRACE_SHARED_PHASES, JSON.stringify({ phase: p, event: e, wallMs: ms }) + '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const store = join(process.env.CODEGRAPH_SHARED_DIR, option('--repo'));
phase('parse', 'start'); phase('parse', 'complete', 5);
phase('resolve-and-link', 'start');
appendFileSync(process.env.CODEGRAPH_TRACE_RESOLVE, 'src/changed.ts\n');
await sleep(Number(process.env.FAKE_RESOLVE_MS || 0));
appendFileSync(process.env.CODEGRAPH_TRACE_RESOLVE, '#complete 1\n');
phase('resolve-and-link', 'complete', 7);
const generation = option('--generation');
const staged = join(store, 'bases', '.building-x');
mkdirSync(staged, { recursive: true });
copyFileSync(process.env.FAKE_OUTPUT_DB, join(staged, 'codegraph.db'));
const db = new DatabaseSync(join(staged, 'codegraph.db'));
// The engine's seal, with its frame names: verifyBaseInvariants (src/shared/base-invariants.ts) reads
// db.pragma('main.quick_check', { simple: true }), and the adapter's pragma prepares the statement and gets its row.
class Adapter {
  constructor(handle) { this.handle = handle; }
  prepare(sql) { return this.handle.prepare(sql); }
  pragma(text, options) { const row = this.prepare('PRAGMA ' + text).get(); return options?.simple ? Object.values(row)[0] : row; }
}
function verifyBaseInvariants(adapter) { return adapter.pragma('main.quick_check', { simple: true }); }
if (verifyBaseInvariants(new Adapter(db)) !== 'ok') process.exit(9);
db.close();
const manifest = { generation, commit: process.env.CR4_COMMIT, resolutionScope: { filesChanged: ['src/changed.ts', 'README.md'],
  resolutionInputs: [], expectedFiles: ['src/changed.ts'], resolvedFiles: ['src/changed.ts'], inScopeFileCount: 3, referenceFileCount: 2 } };
writeFileSync(join(staged, 'manifest.json'), JSON.stringify(manifest));
const { renameSync } = await import('node:fs');
renameSync(staged, join(store, 'bases', generation));
writeFileSync(join(store, 'newest'), generation + '\n');
console.log(JSON.stringify(manifest));
`;

const FAKE_POD = String.raw`#!/usr/bin/env python3
# Stand-in for cr4pod.py: inputs are local files, outputs go to CR4_FAKE_OUT/<name> (create-only).
import os, shutil, sys
from pathlib import Path
command, *args = sys.argv[1:]
out = Path(os.environ['CR4_FAKE_OUT'])
if command == 'fetch':
    shutil.copyfile(args[0], args[2])
elif command == 'put':
    name = args[1] + ('.sealed' if args[2:] == ['--seal'] else '')
    dest = out / name
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(Path(args[0]).read_bytes())
    print('{"object": "%s"}' % name)
else:
    raise SystemExit('fake pod: ' + command)
`;

function updateJob({ resolveMs = 0 } = {}) {
  const dir = scratch();
  const helpers = join(dir, 'helpers');
  mkdirSync(helpers);
  for (const name of ['job.sh', 'update-driver.mjs', 'watcher.mjs', 'measure.mjs', 'equality.mjs', 'phase-preload.cjs']) {
    copyFileSync(join(HERE, name), join(helpers, name));
  }
  writeFileSync(join(helpers, 'cr4pod.py'), FAKE_POD);
  // The CLI archive: codegraph-linux-x64/{node,bin/codegraph}.
  const pkg = join(dir, 'pkg', 'codegraph-linux-x64');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  symlinkSync(process.execPath, join(pkg, 'node'));
  writeFileSync(join(pkg, 'fake-cli.mjs'), FAKE_CLI);
  writeFileSync(join(pkg, 'bin', 'codegraph'), `#!/bin/bash\nexec "$(dirname "$0")/../node" "$(dirname "$0")/../fake-cli.mjs" "$@"\n`);
  chmodSync(join(pkg, 'bin', 'codegraph'), 0o755);
  spawnSync('tar', ['-czf', join(dir, 'cli.tgz'), '-C', join(dir, 'pkg'), 'codegraph-linux-x64']);
  // The source: a Git repository with one commit.
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'changed.ts'), 'export const x = 1;\n');
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'c');
  const commit = git('rev-parse', 'HEAD').stdout.trim();
  spawnSync('tar', ['-czf', join(dir, 'src.tgz'), '-C', repo, '.git']);
  // The parent generation and the fresh full build of the target.
  const parentGen = '11111111-1111-4111-8111-111111111111';
  const freshGen = '22222222-2222-4222-8222-222222222222';
  for (const [gen, name] of [[parentGen, 'parent'], [freshGen, 'fresh']]) {
    mkdirSync(join(dir, name, gen), { recursive: true });
    graphDb(join(dir, name, gen, 'codegraph.db'));
    writeFileSync(join(dir, name, gen, 'manifest.json'), JSON.stringify({ generation: gen }));
    spawnSync('tar', ['-czf', join(dir, `${name}.tgz`), '-C', join(dir, name), gen]);
  }
  const output = graphDb(join(dir, 'output.db'), { edgeOrder: 'reverse' });
  const out = join(dir, 'out');
  mkdirSync(out);
  const sha = (file) => spawnSync('sha256sum', [file], { encoding: 'utf8' }).stdout.split(' ')[0];
  const env = {
    PATH: process.env.PATH, CR4_HELPERS: helpers, CR4_WORK: join(dir, 'w'), CR4_FAKE_OUT: out, CR4_STORE_DIR: out,
    CR4_KIND: 'update', CR4_TARGET: 'legion', CR4_REPO: 'github.com/example/repo', CR4_COMMIT: commit, CR4_HEAD: 'c'.repeat(40),
    CR4_RUN: '6812-t3s-cr4-test', CR4_JOB: 'job-1', CR4_POD: 'pod-1', CR4_POD_UID: 'uid-1',
    CR4_CLI_URI: join(dir, 'cli.tgz'), CR4_CLI_SHA: sha(join(dir, 'cli.tgz')),
    CR4_SOURCE_URI: join(dir, 'src.tgz'), CR4_SOURCE_SHA: sha(join(dir, 'src.tgz')),
    CR4_PARENT_URI: join(dir, 'parent.tgz'), CR4_PARENT_SHA: sha(join(dir, 'parent.tgz')), CR4_PARENT_GEN: parentGen,
    CR4_TARGET_URI: join(dir, 'fresh.tgz'), CR4_TARGET_SHA: sha(join(dir, 'fresh.tgz')), CR4_TARGET_GEN: freshGen,
    CR4_NAMED: 'src/far.ts', CR4_UPDATE_DEADLINE: '2700', CR4_GENERATION: '33333333-3333-4333-8333-333333333333',
    CR4_CPU_PROFILE_US: '10000',
    CODEGRAPH_TRACE_PARSE: '1', CODEGRAPH_TRACE_RESOLVE: '1', CODEGRAPH_TRACE_SHARED_PHASES: '1',
    FAKE_OUTPUT_DB: output, FAKE_RESOLVE_MS: String(resolveMs),
  };
  return { dir, out, env };
}

// session.py score over the Job's outputs, with the bucket and the cluster replaced by the local store.
const SCORE_PROBE = String.raw`
import json, sys, types
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import session
out, state = Path(sys.argv[2]), Path(sys.argv[3])
session.collector = lambda state_dir: (None, None)
session.job_state = lambda cluster, record: 'Complete'
session.outputs = lambda record: ('', ['uid-1/' + p.name for p in out.iterdir()])
session.gcs_get = lambda uri, dest: Path(dest).write_bytes((out / uri.rsplit('/', 1)[-1]).read_bytes())
class Cluster:
    def job(self, name):
        return {'status': {'startTime': '2026-12-31T00:00:00Z'}}
session.score(types.SimpleNamespace(arm='candidate'), state, Cluster())
print(json.dumps(json.loads((state / 'private' / 'score' / 'summary-candidate.json').read_text())))
`;

function scoreOf(out, env, dir) {
  const state = join(dir, 'state');
  const update = `legion:${env.CR4_COMMIT.slice(0, 8)}`;
  const label = `ulg-${env.CR4_COMMIT.slice(0, 8)}-cccccc-can`;
  mkdirSync(join(state, label), { recursive: true });
  mkdirSync(join(state, 'private', 'scope', update.replace(':', '-')), { recursive: true });
  writeFileSync(join(state, label, 'launch.json'), JSON.stringify({ label, job: 'job-1', uid: 'u-1', target: 'legion', deadline: 10800, head: env.CR4_COMMIT }));
  writeFileSync(join(state, label, 'spec.json'), JSON.stringify({ update }));
  writeFileSync(join(state, 'private', 'named.json'), JSON.stringify({ [update]: { path: env.CR4_NAMED } }));
  writeFileSync(join(state, 'private', 'scope', update.replace(':', '-'), 'expected.json'), JSON.stringify(['src/changed.ts']));
  const run = spawnSync('python3', ['-c', SCORE_PROBE, HERE, out, state], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1))[label];
}

function receipts(out) {
  return readdirSync(out).filter((n) => /^phase-\d{4}\.json$/.test(n)).sort().map((n) => JSON.parse(readFileSync(join(out, n), 'utf8')));
}

test('update Job: sizes and row equality are measured after the update ends; quick_check is its own phase', async () => {
  const { dir, out, env } = updateJob();
  try {
    // The pod's stdout is a pipe or a file; job.sh writes to it through /dev/fd/3, which a socket cannot reopen.
    const stdout = openSync(join(dir, 'stdout.log'), 'w');
    const run = spawnSync('bash', [join(env.CR4_HELPERS, 'job.sh')], { env, stdio: ['ignore', stdout, stdout], timeout: 120_000 });
    closeSync(stdout);
    assert.equal(run.status, 0, readFileSync(join(dir, 'stdout.log'), 'utf8') + readFileSync(join(env.CR4_WORK, 'results', 'job.log'), 'utf8'));
    const result = JSON.parse(readFileSync(join(out, 'counts.json'), 'utf8'));
    const sizes = JSON.parse(readFileSync(join(out, 'sizes.json'), 'utf8'));
    assert.equal(sizes.generation, env.CR4_GENERATION);
    assert.equal(sizes.rawBytes, statSync(env.FAKE_OUTPUT_DB).size);
    assert(sizes.zstdBytes > 0 && sizes.zstdLevel === 9);
    assert(Date.parse(sizes.startedAt) >= Date.parse(result.endedAt), 'compression starts after the measured update ended');
    const equality = JSON.parse(readFileSync(join(out, 'equality.json'), 'utf8'));
    assert.equal(equality.verdict, 'EQUAL', JSON.stringify(equality));
    assert.equal(equality.freshGeneration, env.CR4_TARGET_GEN);
    assert(Date.parse(equality.startedAt) >= Date.parse(result.endedAt));
    const scope = JSON.parse(readFileSync(join(out, 'scope.json'), 'utf8'));
    assert.deepEqual(scope, { generation: env.CR4_GENERATION, filesChanged: 2, expectedFiles: 1, resolvedFiles: 1, resolutionInputs: 0,
      inScopeFileCount: 3, referenceFileCount: 2, wholeProjectReason: null, forcingInputs: 0 });
    const phases = receipts(out).map((r) => `${r.phase}:${r.event}`);
    assert(phases.includes('quick_check:start') && phases.includes('quick_check:complete'), phases.join(' '));
    const quickCheck = receipts(out).find((r) => r.phase === 'quick_check' && r.event === 'complete');
    assert(quickCheck.wallSeconds >= 0.35 && quickCheck.wallSeconds < 5, `quick_check receipt ${quickCheck.wallSeconds} s`);
    assert(existsSync(join(out, 'cpu-main.cpuprofile.gz')), 'the main-thread CPU profile is kept');
    // The score reads the same time from the CPU profile: the samples under verifyBaseInvariants > pragma.
    const scored = spawnSync('python3', ['-c', 'import json, sys; sys.path.insert(0, sys.argv[1]); import session; '
      + 'print(json.dumps(session.profile_times(sys.argv[2])))', HERE, join(out, 'cpu-main.cpuprofile.gz')],
      { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(scored.status, 0, scored.stderr);
    const profile = JSON.parse(scored.stdout);
    assert.equal(profile.status, 'ok', scored.stdout);
    assert(profile.quickCheckSeconds >= 0.3 && profile.quickCheckSeconds <= 0.6, scored.stdout);
    assert(profile.verifyBaseInvariantsSeconds >= profile.quickCheckSeconds, scored.stdout);
    assert(!existsSync(join(out, 'incomplete.json')));
    // The score carries every measure of the run report from these outputs.
    const row = scoreOf(out, env, dir);
    assert.equal(row.comparison.comparison, 'PASS', JSON.stringify(row));
    assert.deepEqual(row.phaseSeconds.map(([phase]) => phase), ['parse', 'resolve-and-link', 'quick_check']);
    assert.equal(row.quickCheckSeconds, quickCheck.wallSeconds);
    assert.equal(row.profile.status, 'ok');
    assert.deepEqual(row.sizes, { generation: sizes.generation, rawBytes: sizes.rawBytes, zstdBytes: sizes.zstdBytes, zstdLevel: 9,
      ...(sizes.seconds === undefined ? {} : { seconds: sizes.seconds }) });
    assert.equal(row.equality.verdict, 'EQUAL');
    assert.equal(row.equality.freshGeneration, env.CR4_TARGET_GEN);
    assert.equal(row.equality.tables.edges.updateRows, row.equality.tables.edges.freshRows);
    assert(row.equality.tables.edges.updateRows > 0, JSON.stringify(row.equality.tables.edges));
    assert.deepEqual(row.scope, scope);
    assert.equal(row.incomplete, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('update Job: SIGTERM flushes a partial receipt marked INCOMPLETE with the generation and phase reached', async () => {
  const { dir, out, env } = updateJob({ resolveMs: 60_000 });
  try {
    const stdout = openSync(join(dir, 'stdout.log'), 'w');
    const child = spawn('bash', [join(env.CR4_HELPERS, 'job.sh')], { env, stdio: ['ignore', stdout, stdout] });
    closeSync(stdout);
    const logOf = () => readFileSync(join(dir, 'stdout.log'), 'utf8');
    // Wait until the resolve phase has started, then stop the Job as the kubelet does (SIGTERM to the entry process).
    const deadline = Date.now() + 60_000;
    while (!receipts(out).some((r) => r.phase === 'resolve-and-link' && r.event === 'start')) {
      assert(Date.now() < deadline, 'the update never started resolving: ' + logOf());
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const killedAt = Date.now();
    child.kill('SIGTERM');
    const code = await new Promise((resolve) => child.on('exit', (c, s) => resolve(c ?? s)));
    assert(Date.now() - killedAt < 25_000, 'the Job ends within the pod\'s 30 s grace period');
    assert.equal(code, 143, logOf());
    const incomplete = JSON.parse(readFileSync(join(out, 'incomplete.json'), 'utf8'));
    assert.equal(incomplete.status, 'INCOMPLETE');
    assert.equal(incomplete.signal, 'SIGTERM');
    assert.equal(incomplete.generation, env.CR4_GENERATION);
    assert.equal(incomplete.published, false);
    assert.equal(incomplete.lastStartedPhase, 'resolve-and-link');
    assert.deepEqual(incomplete.completedPhases, ['parse']);
    assert.equal(incomplete.job, 'job-1');
    assert.equal(incomplete.podUid, 'uid-1');
    assert(!existsSync(join(out, 'sizes.json')));
    // The CPU profile of the stopped update is kept: it shows where the time went when the deadline does not hold.
    assert(existsSync(join(out, 'cpu-main.cpuprofile.gz')), 'the stopped update leaves its CPU profile: ' + logOf());
    const stopped = JSON.parse(gunzipSync(readFileSync(join(out, 'cpu-main.cpuprofile.gz'))));
    assert.equal(stopped.stopped.signal, 'SIGTERM');
    assert(stopped.profile.samples.length > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('update Job: SIGTERM after the update, while sizes or equality run, names the stage reached', async () => {
  const { dir, out, env } = updateJob();
  try {
    // A large, incompressible output keeps the size measurement busy long enough to be stopped in it.
    const big = join(dir, 'big.db');
    copyFileSync(env.FAKE_OUTPUT_DB, big);
    const { randomBytes } = await import('node:crypto');
    for (let i = 0; i < 32; i += 1) writeFileSync(big, randomBytes(1 << 24), { flag: 'a' });
    env.FAKE_OUTPUT_DB = big;
    const child = spawn('bash', [join(env.CR4_HELPERS, 'job.sh')], { env, stdio: 'ignore' });
    const deadline = Date.now() + 60_000;
    // scope.json is the last upload before the size stage starts.
    while (!existsSync(join(out, 'scope.json'))) {
      assert(Date.now() < deadline, 'the update never finished');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert(!existsSync(join(out, 'sizes.json')), 'the size stage is still running');
    child.kill('SIGTERM');
    const code = await new Promise((resolve) => child.on('exit', (c, s) => resolve(c ?? s)));
    assert.equal(code, 143);
    const incomplete = JSON.parse(readFileSync(join(out, 'incomplete.json'), 'utf8'));
    assert.equal(incomplete.status, 'INCOMPLETE');
    assert.equal(incomplete.stage, 'sizes');
    assert.equal(incomplete.generation, env.CR4_GENERATION);
    assert.equal(incomplete.published, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
