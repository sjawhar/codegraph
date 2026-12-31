import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { NODE_RUNTIME_FLAGS, WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { holdLock } from '../src/shared/files';
import { engine, openSharedIndex, readManifest, type BaseManifest } from '../src/shared/store';

const cli = path.resolve('dist/bin/codegraph.js');
const preload = path.resolve('__tests__/fixtures/shared-base-faults.cjs');
const repo = 'github.com/example/shared-base-fixture';
const repositoryId = 123456789;
const generationId = '19dc80e3-bbb8-41df-8ba5-1ad3d04df039';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const engineHash = sha256(JSON.stringify(engine));
const dayMs = 24 * 60 * 60 * 1000;
const scratch: string[] = [];

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(cwd: string, message: string): string {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function route(root: string, target: 'first' | 'second'): void {
  fs.writeFileSync(path.join(root, 'barrel.ts'), `export { run } from './${target}';\n`);
}

function advance(root: string): string {
  route(root, 'second');
  fs.writeFileSync(path.join(root, 'added.ts'), "import { run } from './barrel';\nexport function extra() { return run(); }\n");
  fs.unlinkSync(path.join(root, 'obsolete.ts'));
  return commit(root, 'Route callers to the second implementation');
}

interface Fixture {
  tmp: string;
  source: string;
  storeRoot: string;
  store: string;
  repoDir: string;
  bases: string;
  newest: string;
  initial: string;
  configure(sourceClone: string | undefined, id?: unknown): void;
  run(args: string[], env?: NodeJS.ProcessEnv, cwd?: string, fd?: number): SpawnSyncReturns<string>;
  database(generation: string): string;
}

function fixture(): Fixture {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-base-update-')));
  scratch.push(tmp);
  const source = path.join(tmp, 'source');
  const storeRoot = path.join(tmp, 'store');
  const store = path.join(storeRoot, engineHash);
  const repoDir = path.join(store, repo);
  const bases = path.join(repoDir, 'bases');
  const newest = path.join(repoDir, 'newest');
  const xdg = path.join(tmp, 'config');
  const config = path.join(xdg, 'codegraph', 'shared.json');
  fs.mkdirSync(source);
  fs.mkdirSync(path.dirname(config), { recursive: true });
  git(source, 'init', '-q', '--initial-branch=main');
  git(source, 'remote', 'add', 'origin', `https://${repo}.git`);
  fs.writeFileSync(path.join(source, 'caller.ts'),
    "import { run } from './barrel';\nexport function caller() { return run() + hostSupplied(); }\n");
  fs.writeFileSync(path.join(source, 'first.ts'), 'export function run() { return 1; }\n');
  fs.writeFileSync(path.join(source, 'second.ts'), 'export function run() { return 2; }\n');
  fs.writeFileSync(path.join(source, 'obsolete.ts'), 'export function obsolete() {}\n');
  route(source, 'first');
  const initial = commit(source, 'Add caller and two implementations');
  const configure = (sourceClone: string | undefined, id?: unknown) => fs.writeFileSync(config, JSON.stringify({
    store, repositories: [{ repo, repositoryId: id, defaultBranch: 'main', sourceClone }],
  }));
  configure(source);

  const run = (args: string[], env: NodeJS.ProcessEnv = {}, cwd = tmp, fd?: number) => spawnSync(process.execPath, [
    ...NODE_RUNTIME_FLAGS, ...WASM_RUNTIME_FLAGS, cli, ...args,
  ], {
    cwd, encoding: 'utf8', timeout: 25_000,
    stdio: fd === undefined ? 'pipe' : ['ignore', 'pipe', 'pipe', fd],
    env: {
      ...process.env, XDG_CONFIG_HOME: xdg, CODEGRAPH_SHARED_CONFIG: '', CODEGRAPH_SHARED_DIR: '',
      CODEGRAPH_FETCH_LOCK_FD: undefined, CODEGRAPH_DIR: '.codegraph', CODEGRAPH_TRACE_PARSE: '', CODEGRAPH_TRACE_SHARED_PHASES: '',
      CODEGRAPH_SHARED_PHASE_SNAPSHOTS: '', CODEGRAPH_TELEMETRY: '0', NODE_OPTIONS: '', NO_COLOR: '1', ...env,
    },
  });
  const database = (generation: string) => path.join(bases, generation, 'codegraph.db');
  return { tmp, source, storeRoot, store, repoDir, bases, newest, initial, configure, run, database };
}

function succeeded(result: SpawnSyncReturns<string>): void {
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

function manifestLine(result: SpawnSyncReturns<string>): BaseManifest {
  succeeded(result);
  expect(result.stdout.trim().split('\n')).toHaveLength(1);
  const manifest: BaseManifest = JSON.parse(result.stdout);
  expect(manifest.generation).toMatch(uuid);
  return manifest;
}

function legacyBuild(f: Fixture, store = f.store): BaseManifest {
  const result = f.run(['base', 'build', '--repo', repo], { CODEGRAPH_SHARED_DIR: store });
  succeeded(result);
  const repoDir = path.join(store, repo);
  const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
  const manifest: BaseManifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'bases', generation, 'manifest.json'), 'utf8'));
  expect(result.stdout.trim().split('\n')).toHaveLength(1);
  expect(result.stdout).toContain(`Shared base ${generation} for ${repo} at ${manifest.commit}`);
  return manifest;
}

function freshTarget(f: Fixture, commit: string): { manifest: BaseManifest; database: string } {
  const store = fs.mkdtempSync(path.join(f.tmp, 'fresh-'));
  const manifest = manifestLine(f.run(['base', 'build', '--repo', repo, '--commit', commit], { CODEGRAPH_SHARED_DIR: store }));
  return { manifest, database: path.join(store, repo, 'bases', manifest.generation, 'codegraph.db') };
}

function shallowClone(f: Fixture, name: string, target: string, missingParent: string): string {
  const checkout = path.join(f.tmp, name);
  git(f.tmp, 'clone', '-q', '--depth=1', '--branch=main', pathToFileURL(f.source).href, checkout);
  git(checkout, 'remote', 'set-url', 'origin', `https://${repo}.git`);
  git(checkout, 'checkout', '-q', '--detach', target);
  git(checkout, 'update-ref', '-d', 'refs/heads/main');
  git(checkout, 'update-ref', '-d', 'refs/remotes/origin/main');
  expect(git(checkout, 'rev-parse', '--is-shallow-repository')).toBe('true');
  expect(git(checkout, 'rev-parse', 'HEAD')).toBe(target);
  expect(git(f.source, 'cat-file', '-t', missingParent)).toBe('commit');
  const parentType = execFileSync('git', ['cat-file', '--batch-check=%(objecttype)'], {
    cwd: checkout, input: `${missingParent}\n`, encoding: 'utf8',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  });
  expect(parentType.trim()).toBe(`${missingParent} missing`);
  return checkout;
}

// A `.ts` file that is an MPEG transport stream: 188-byte packets that each open with the
// sync byte 0x47, then binary payload. The scope scan lists it; the parser skips it.
function transportStream(): Buffer {
  const packets = Buffer.alloc(188 * 20);
  for (let offset = 0; offset < packets.length; offset += 188) packets[offset] = 0x47;
  return packets;
}

function readValue<T>(database: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(database, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

interface GraphReader {
  prepare(sql: string): { all(...args: string[]): Array<Record<string, unknown>> };
}

// Timestamps and surrogate SQL IDs can differ between two correct builds.
function graphRows(db: GraphReader) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['updated_at'], edges: ['id'], unresolved_refs: ['id'],
  }).map(([table, ignored]) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => String(name))
      .filter(name => !ignored.includes(name)).join(', ');
    expect(columns, table).not.toBe('');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

function callees(db: GraphReader, caller: string) {
  return db.prepare(`SELECT target.file_path AS path FROM edges
    JOIN nodes source ON source.id = edges.source JOIN nodes target ON target.id = edges.target
    WHERE edges.kind = 'calls' AND source.name = ? AND target.name = 'run' ORDER BY target.file_path`).all(caller);
}

interface ReadStatistics {
  totals: Array<{ file_path: string; edge_count: number }>;
  tokens: Array<{ node_id: string; tokens: number }>;
}

function readStatistics(db: DatabaseSync): ReadStatistics {
  return {
    totals: db.prepare('SELECT file_path, edge_count FROM shared_file_edge_totals ORDER BY file_path').all() as ReadStatistics['totals'],
    tokens: db.prepare('SELECT node_id, tokens FROM shared_node_fts_tokens ORDER BY node_id').all() as ReadStatistics['tokens'],
  };
}

// Counts the same quantities from the graph's own rows, without the seal's SQL or its FTS5 size decoder.
function countStatisticsFromGraph(db: DatabaseSync): ReadStatistics {
  const fileOf = new Map((db.prepare('SELECT id, file_path FROM nodes').all() as Array<{ id: string; file_path: string }>)
    .map(({ id, file_path }) => [id, file_path]));
  const totals = new Map<string, number>();
  for (const { source, target } of db.prepare('SELECT source, target FROM edges').all() as Array<{ source: string; target: string }>) {
    const file = fileOf.get(source);
    if (file !== undefined && file === fileOf.get(target)) totals.set(file, (totals.get(file) ?? 0) + 1);
  }
  db.exec('CREATE VIRTUAL TABLE temp.node_token_instances USING fts5vocab(main, nodes_fts, instance)');
  const instances = new Map((db.prepare(`SELECT n.id AS node_id, count(i.doc) AS tokens FROM nodes n
    LEFT JOIN temp.node_token_instances i ON i.doc = n.rowid GROUP BY n.id`).all() as ReadStatistics['tokens'])
    .map(({ node_id, tokens }) => [node_id, tokens]));
  return {
    totals: [...totals].map(([file_path, edge_count]) => ({ file_path, edge_count }))
      .sort((a, b) => (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0)),
    tokens: [...instances].map(([node_id, tokens]) => ({ node_id, tokens }))
      .sort((a, b) => (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0)),
  };
}

function expectSealed(f: Fixture, manifest: BaseManifest): void {
  const database = f.database(manifest.generation);
  const directory = path.dirname(database);
  const files = ['codegraph.db', 'lease', 'manifest.json'];
  expect(fs.readdirSync(directory).sort()).toEqual(files);
  expect(fs.statSync(database).mode & 0o777).toBe(0o400);
  expect(fs.statSync(path.join(directory, 'lease')).size).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'))).toEqual(manifest);
  readValue(database, db => {
    expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'delete' });
    expect(db.prepare('PRAGMA quick_check').all()).toEqual([{ quick_check: 'ok' }]);
    expect(db.prepare('SELECT count(*) AS count FROM main.nodes').get()?.count).toBeGreaterThan(0);
    expect(db.prepare("SELECT name FROM nodes_fts WHERE nodes_fts MATCH 'caller' AND name = 'caller'").all())
      .toEqual([{ name: 'caller' }]);
  });
  expect(fs.readdirSync(directory).sort()).toEqual(files);
}

function writeBytes(result: SpawnSyncReturns<string>): number | null {
  const lines = result.stderr.split(/\r?\n/).filter(line => line.startsWith('{"write_bytes":'));
  expect(lines, result.stderr).toHaveLength(1);
  return JSON.parse(lines[0]!).write_bytes;
}

function expectInvariantFailure(f: Fixture, args: string[], fault: string, invariant: string): void {
  const report = path.join(f.tmp, 'fault-applied');
  const trace = path.join(f.tmp, 'phases.jsonl');
  const result = f.run(args, {
    NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
    CODEGRAPH_TRACE_SHARED_PHASES: trace,
    BASE_TEST_BASES: f.bases, BASE_TEST_FAULT: fault, BASE_TEST_FAULT_REPORT: report,
  });
  expect(result.status, result.stdout + result.stderr).toBe(4);
  expect(fs.readFileSync(report, 'utf8')).toBe(fault);
  expect(result.stdout.trim().split('\n')).toHaveLength(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ invariant });
  // A phase line records a completed phase; checks that failed did not complete.
  const phases = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line).phase);
  expect(phases.at(-1)).toBe('base-materialize');
  expect(phases).not.toContain('base-invariants');
}

function registrationFilename(f: Fixture, checkout: string): string {
  return path.join(f.repoDir, 'overlays', `${sha256(checkout)}.json`);
}

function register(f: Fixture, checkout: string, generation: string, lastCommand: number): void {
  fs.writeFileSync(registrationFilename(f, checkout), JSON.stringify({ checkout, generation, engine: engineHash, lastCommand }));
}

function install(f: Fixture, name: string): BaseManifest {
  const store = path.join(f.tmp, name);
  const manifest = legacyBuild(f, store);
  fs.renameSync(path.join(store, repo, 'bases', manifest.generation), path.join(f.bases, manifest.generation));
  return manifest;
}

afterEach(() => {
  for (const directory of scratch.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe.runIf(process.platform === 'linux')('shared base commands', () => {
  test('builds the exact requested commit even when the source branch has advanced', () => {
    const f = fixture();
    const target = advance(f.source);
    git(f.source, 'update-ref', 'refs/remotes/origin/main', target);
    const build = manifestLine(f.run(['base', 'build', '--repo', repo, '--commit', f.initial]));
    expect(build).toMatchObject({ repo, parent: null, commit: f.initial, tree: git(f.source, 'rev-parse', `${f.initial}^{tree}`) });
    expect(git(f.source, 'rev-parse', 'HEAD')).toBe(target);
    expect(build.files.map(file => file.path)).toEqual(['barrel.ts', 'caller.ts', 'first.ts', 'obsolete.ts', 'second.ts']);
    expect(readValue(f.database(build.generation), db => callees(db, 'caller'))).toEqual([{ path: 'first.ts' }]);
    expectSealed(f, build);
  });

  test('builds a fresh generation on every invocation while keeping legacy output', () => {
    const f = fixture();
    const first = legacyBuild(f);
    const second = legacyBuild(f);
    expect([first.generation, second.generation]).toEqual([expect.stringMatching(uuid), expect.stringMatching(uuid)]);
    expect(second.generation).not.toBe(first.generation);
    expect(second.commit).toBe(first.commit);
    expect(second.parent).toBeNull();
    expect(fs.readdirSync(f.bases).sort()).toEqual([first.generation, second.generation].sort());
    expectSealed(f, first);
    expectSealed(f, second);
  });

  test('builds with an explicit UUID and refuses to overwrite it', () => {
    const f = fixture();
    const args = ['base', 'build', '--repo', repo, '--generation', generationId];
    const built = manifestLine(f.run(args));
    expect(built).toMatchObject({ generation: generationId, commit: f.initial, parent: null });
    const bytes = fs.readFileSync(f.database(generationId));
    const manifestPath = path.join(path.dirname(f.database(generationId)), 'manifest.json');
    const savedManifest = fs.readFileSync(manifestPath);
    const target = advance(f.source);
    const lock = path.join(f.store, 'build.lock');
    fs.unlinkSync(lock);
    const home = path.join(f.tmp, 'telemetry-home');
    fs.mkdirSync(home);
    const env = { HOME: home, CODEGRAPH_TELEMETRY: '1', DO_NOT_TRACK: '0' };
    for (const command of [[...args, '--commit', target],
      ['base', 'update', '--repo', repo, '--parent', generationId, '--generation', generationId]]) {
      const repeat = f.run(command, env);
      expect(repeat.status, repeat.stdout + repeat.stderr).toBe(1);
      expect(repeat.stderr).toMatch(/generation.*already exists/i);
      expect(fs.existsSync(lock)).toBe(false);
      expect(fs.readdirSync(home)).toEqual([]);
    }
    expect(fs.readdirSync(f.bases)).toEqual([generationId]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(generationId);
    expect(fs.readFileSync(manifestPath)).toEqual(savedManifest);
    expect(fs.readFileSync(f.database(generationId))).toEqual(bytes);
    expectSealed(f, built);
  });

  test.each(['../outside', generationId.toUpperCase()])('rejects a noncanonical generation name %s without publishing', generation => {
    const f = fixture();
    const home = path.join(f.tmp, 'telemetry-home');
    fs.mkdirSync(home);
    const env = { HOME: home, CODEGRAPH_TELEMETRY: '1', DO_NOT_TRACK: '0' };
    for (const command of [['base', 'build', '--repo', repo, '--generation', generation],
      ['base', 'update', '--repo', repo, '--parent', generationId, '--generation', generation]]) {
      const rejected = f.run(command, env);
      expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
      expect(rejected.stderr).toMatch(/invalid.*generation|generation.*canonical/i);
      expect(fs.readdirSync(home)).toEqual([]);
    }
    expect(fs.existsSync(f.newest)).toBe(false);
    expect(fs.existsSync(f.store)).toBe(false);
    manifestLine(f.run(['base', 'build', '--repo', repo, '--generation', generationId], env));
    expect(fs.readFileSync(path.join(home, '.codegraph', 'telemetry-queue.jsonl'), 'utf8')).toContain('build');
  });

  test('rejects an absent explicit commit while preserving the published generation', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    const unknown = '1'.repeat(f.initial.length);
    const rejected = f.run(['base', 'build', '--repo', repo, '--commit', unknown]);
    expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
    expect(rejected.stderr).toContain(unknown);
    expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
    expectSealed(f, parent);
  });

  test('seals the configured repository ID and refuses to reuse a parent under a different ID', () => {
    const f = fixture();
    f.configure(f.source, repositoryId);
    const parent = manifestLine(f.run(['base', 'build', '--repo', repo, '--commit', f.initial]));
    expect(parent).toMatchObject({ repo, repositoryId });
    const sealed = path.join(path.dirname(f.database(parent.generation)), 'manifest.json');
    expect(JSON.parse(fs.readFileSync(sealed, 'utf8'))).toEqual(parent);
    advance(f.source);
    const args = ['base', 'update', '--repo', repo, '--parent', parent.generation];
    for (const id of [repositoryId + 1, undefined]) {
      f.configure(f.source, id);
      const rejected = f.run(args);
      expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
      expect(rejected.stderr).toMatch(/repository ID/i);
      expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
      expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
    }
    f.configure(f.source, repositoryId);
    expect(manifestLine(f.run(args))).toMatchObject({ repo, repositoryId, parent: parent.generation });
  });

  test.each([0, -1, '123456789', 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'refuses an invalid configured repository ID %s before publication', id => {
      const f = fixture();
      f.configure(f.source, id);
      const rejected = f.run(['base', 'build', '--repo', repo, '--commit', f.initial]);
      expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
      expect(rejected.stderr).toMatch(/repository ID/i);
      expect(fs.existsSync(f.store)).toBe(false);
    },
  );

  test('refuses a clean attached non-default branch but accepts its exact detached commit', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    git(f.source, 'switch', '-qc', 'topic');
    const target = advance(f.source);
    expect(git(f.source, 'status', '--porcelain')).toBe('');
    const args = ['base', 'update', '--repo', repo, '--parent', parent.generation];
    const rejected = f.run(args);
    expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
    expect(rejected.stderr).toMatch(/topic.*main/);
    expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
    git(f.source, 'switch', '-q', '--detach', target);
    expect(manifestLine(f.run(args))).toMatchObject({ commit: target, parent: parent.generation });
    git(f.source, 'switch', '-q', 'main');
    expect(manifestLine(f.run(args))).toMatchObject({ commit: f.initial, parent: parent.generation });
  });

  test('updates a shallow target by parsing only added and changed files', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    const parentBytes = fs.readFileSync(f.database(parent.generation));
    const target = advance(f.source);
    const checkout = shallowClone(f, 'target', target, f.initial);
    f.configure(checkout);
    fs.unlinkSync(f.newest);
    const trace = path.join(f.tmp, 'parse.log');
    const leaseReport = path.join(f.tmp, 'lease-probe.json');
    fs.writeFileSync(trace, '');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation, '--generation', generationId], {
      CODEGRAPH_TRACE_PARSE: trace, NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_PARENT: path.dirname(f.database(parent.generation)), BASE_TEST_LEASE_REPORT: leaseReport,
    }));
    expect(JSON.parse(fs.readFileSync(leaseReport, 'utf8'))).toEqual({ shared: 0, exclusive: 1 });
    f.configure(f.source);
    const oracle = freshTarget(f, target);
    expect(updated).toMatchObject({ generation: generationId, parent: parent.generation, commit: target, tree: oracle.manifest.tree });
    expect(updated.files).toEqual(oracle.manifest.files);
    expect(fs.readFileSync(trace, 'utf8').trim().split('\n').sort()).toEqual(['added.ts', 'barrel.ts']);
    const expected = readValue(oracle.database, graphRows);
    for (const table of Object.keys(expected)) expect(expected[table], table).not.toHaveLength(0);
    expect(readValue(f.database(updated.generation), graphRows)).toEqual(expected);
    expect(readValue(f.database(updated.generation), db => callees(db, 'caller'))).toEqual([{ path: 'second.ts' }]);
    expectSealed(f, updated);
    expect(fs.readFileSync(f.database(parent.generation))).toEqual(parentBytes);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(updated.generation);
  });

  test('uses an updated generation as the parent of another update and as an overlay base', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    const second = advance(f.source);
    f.configure(shallowClone(f, 'second', second, parent.commit));
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation]));
    route(f.source, 'first');
    const third = commit(f.source, 'Route callers back to the first implementation');
    f.configure(f.source);
    const oracle = freshTarget(f, third);
    const checkout = shallowClone(f, 'third', third, second);
    f.configure(checkout);
    const next = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', updated.generation]));
    expect(new Set([parent.generation, updated.generation, next.generation]).size).toBe(3);
    expect(next).toMatchObject({ parent: updated.generation, commit: third, files: oracle.manifest.files });
    expect(readValue(f.database(next.generation), db => callees(db, 'extra'))).toEqual([{ path: 'first.ts' }]);
    expect(readValue(f.database(next.generation), graphRows)).toEqual(readValue(oracle.database, graphRows));
    expectSealed(f, next);

    route(checkout, 'second');
    succeeded(f.run(['init', '--yes'], {}, checkout));
    const { connection, status } = openSharedIndex({
      root: checkout, store: f.store, repoDir: f.repoDir,
      repository: { repo, defaultBranch: 'main', sourceClone: checkout },
    }, 'verify');
    try {
      expect(status).toMatchObject({ state: 'ready', generation: next.generation, differences: 1 });
      expect(connection).not.toBeNull();
      expect(callees(connection!.getDb(), 'extra')).toEqual([{ path: 'second.ts' }]);
      expect(callees(connection!.getDb(), 'caller')).toEqual([{ path: 'second.ts' }]);
    } finally { connection?.close(); }
  });

  test('recomputes both read-statistics tables on update, even from a parent with stale totals', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    // Make the parent's sealed totals disagree with its own graph.
    const parentDatabase = f.database(parent.generation);
    // The independent count agrees with a fresh seal and must catch the stale one.
    expect(readValue(parentDatabase, readStatistics)).toEqual(readValue(parentDatabase, countStatisticsFromGraph));
    fs.chmodSync(parentDatabase, 0o600);
    const stale = new DatabaseSync(parentDatabase);
    try {
      expect(stale.prepare('UPDATE shared_file_edge_totals SET edge_count = edge_count + 7').run().changes).toBeGreaterThan(0);
      expect(stale.prepare('UPDATE shared_node_fts_tokens SET tokens = tokens + 5').run().changes).toBeGreaterThan(0);
    } finally { stale.close(); }
    fs.chmodSync(parentDatabase, 0o400);
    const staleParent = readValue(parentDatabase, readStatistics);
    const parentGraph = readValue(parentDatabase, countStatisticsFromGraph);
    expect(staleParent.totals).not.toEqual(parentGraph.totals);
    expect(staleParent.tokens).not.toEqual(parentGraph.tokens);
    const target = advance(f.source);
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation]));
    const oracle = freshTarget(f, target);
    const updatedStatistics = readValue(f.database(updated.generation), readStatistics);
    // The fresh full build is one oracle; the graph's own rows are another.
    expect(updatedStatistics).toEqual(readValue(oracle.database, readStatistics));
    expect(updatedStatistics).toEqual(readValue(f.database(updated.generation), countStatisticsFromGraph));
    expect(updatedStatistics.totals.length).toBeGreaterThan(0);
    expect(updatedStatistics.tokens.length).toBe(readValue(oracle.database, db =>
      Number(db.prepare('SELECT count(*) AS count FROM nodes').get()?.count)));
  });

  test('applies a scope-only ignore change without requiring a full build', () => {
    const f = fixture();
    const rules = path.join(f.source, '.gitignore');
    fs.writeFileSync(rules, '/revealed.ts\n');
    fs.writeFileSync(path.join(f.source, 'revealed.ts'), 'export function revealed() { return 3; }\n');
    fs.writeFileSync(path.join(f.source, 'retired.ts'), 'export function retired() { return 4; }\n');
    git(f.source, 'add', '-f', '--', 'revealed.ts');
    commit(f.source, 'Keep the excluded source in Git');
    const parent = legacyBuild(f);
    expect(parent.files.map(file => file.path)).toContain('retired.ts');
    expect(parent.files.map(file => file.path)).not.toContain('revealed.ts');

    fs.writeFileSync(rules, '/retired.ts\n');
    const target = commit(f.source, 'Admit one source file and hide another');
    expect(git(f.source, 'diff', '--name-only', parent.commit, target)).toBe('.gitignore');
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
    }));
    const oracle = freshTarget(f, target);
    expect(fs.readFileSync(trace, 'utf8').trim().split('\n')).toEqual(['revealed.ts']);
    expect(updated.files.map(file => file.path)).toContain('revealed.ts');
    expect(updated.files.map(file => file.path)).not.toContain('retired.ts');
    expect(updated.files).toEqual(oracle.manifest.files);
    expect(readValue(f.database(updated.generation), graphRows)).toEqual(readValue(oracle.database, graphRows));
  });

  test('publishes an empty base when a scope change excludes the last source file', () => {
    const f = fixture();
    git(f.source, 'rm', '--', 'barrel.ts', 'caller.ts', 'obsolete.ts', 'second.ts');
    commit(f.source, 'Keep one source file');
    const parent = legacyBuild(f);
    expect(parent.files.map(file => file.path)).toEqual(['first.ts']);

    const rules = path.join(f.source, '.gitignore');
    fs.writeFileSync(rules, '/first.ts\n');
    const target = commit(f.source, 'Exclude the last source file');
    expect(git(f.source, 'diff', '--name-only', parent.commit, target)).toBe('.gitignore');
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
    }));
    const oracle = freshTarget(f, target);
    expect(updated).toMatchObject({ parent: parent.generation, commit: target, files: [] });
    expect(oracle.manifest.files).toEqual([]);
    expect(fs.readFileSync(trace, 'utf8')).toBe('');
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(updated.generation);
    expect(fs.readdirSync(path.dirname(f.database(updated.generation))).sort()).toEqual(['codegraph.db', 'lease', 'manifest.json']);
    expect(fs.statSync(f.database(updated.generation)).mode & 0o777).toBe(0o400);
    readValue(f.database(updated.generation), db => {
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
      expect(graphRows(db)).toEqual({ files: [], nodes: [], edges: [], unresolved_refs: [] });
      expect(graphRows(db)).toEqual(readValue(oracle.database, graphRows));
    });

    succeeded(f.run(['init', '--yes'], {}, f.source));
    const { connection, status } = openSharedIndex({
      root: f.source, store: f.store, repoDir: f.repoDir,
      repository: { repo, defaultBranch: 'main', sourceClone: f.source },
    }, 'verify');
    try {
      expect(status).toMatchObject({ state: 'ready', generation: updated.generation, differences: 0 });
      expect(connection).not.toBeNull();
      expect(graphRows(connection!.getDb())).toEqual({ files: [], nodes: [], edges: [], unresolved_refs: [] });
    } finally { connection?.close(); }

    fs.writeFileSync(rules, '');
    const restored = commit(f.source, 'Admit the source again');
    const next = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', updated.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
    }));
    expect(next).toMatchObject({ parent: updated.generation, commit: restored });
    expect(next.files.map(file => file.path)).toEqual(['first.ts']);
    expect(fs.readFileSync(trace, 'utf8').trim().split('\n')).toEqual(['first.ts']);
  });

  test('publishes an empty base when the scope keeps only a .ts transport stream the parser skips', () => {
    const f = fixture();
    git(f.source, 'rm', '-q', '--', 'barrel.ts', 'caller.ts', 'obsolete.ts', 'second.ts');
    fs.writeFileSync(path.join(f.source, 'clip.ts'), transportStream());
    commit(f.source, 'Keep one source file beside a video clip');
    const parent = legacyBuild(f);
    expect(parent.files.map(file => file.path)).toEqual(['first.ts']);

    fs.writeFileSync(path.join(f.source, '.gitignore'), '/first.ts\n');
    const target = commit(f.source, 'Exclude the last source file');
    expect(git(f.source, 'diff', '--name-only', parent.commit, target)).toBe('.gitignore');
    expect(git(f.source, 'ls-files')).toBe('.gitignore\nclip.ts\nfirst.ts');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation]));
    const oracle = freshTarget(f, target);
    expect(updated).toMatchObject({ parent: parent.generation, commit: target, files: [], emptyScope: true });
    expect(oracle.manifest).toMatchObject({ commit: target, files: [], emptyScope: true });
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(updated.generation);
    expect(fs.statSync(f.database(updated.generation)).mode & 0o777).toBe(0o400);
    readValue(f.database(updated.generation), db => {
      expect(db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
      expect(graphRows(db)).toEqual({ files: [], nodes: [], edges: [], unresolved_refs: [] });
      expect(graphRows(db)).toEqual(readValue(oracle.database, graphRows));
    });
  });

  test.each(['missing', 'truncated', 'empty'])('refuses a %s manifest without verified scope', kind => {
    const f = fixture();
    const parent = legacyBuild(f);
    expect(parent.files.length).toBeGreaterThan(0);
    const filename = path.join(path.dirname(f.database(parent.generation)), 'manifest.json');
    if (kind === 'missing') fs.unlinkSync(filename);
    else fs.writeFileSync(filename, kind === 'truncated' ? '{"files":[' : JSON.stringify({ ...parent, files: [] }));

    expect(() => readManifest(f.repoDir, parent.generation)).toThrow();
    const init = f.run(['init', '--yes'], {}, f.source);
    expect(init.status, init.stdout + init.stderr).toBe(1);
    expect(fs.existsSync(path.join(f.source, '.codegraph'))).toBe(false);
  });

  test.each([
    { retainPage: false, legacySignature: false },
    { retainPage: true, legacySignature: false },
    { retainPage: false, legacySignature: true },
  ])('reparses only surviving files whose framework extraction changed (retainPage=$retainPage, legacySignature=$legacySignature)', ({
    retainPage, legacySignature,
  }) => {
    const f = fixture();
    fs.mkdirSync(path.join(f.source, 'app'));
    fs.writeFileSync(path.join(f.source, 'app/page.tsx'),
      'function title() { return "Example"; }\nexport default function Page() { return <main>{title()}</main>; }\n');
    fs.mkdirSync(path.join(f.source, 'lib'));
    fs.writeFileSync(path.join(f.source, 'lib/helper.tsx'),
      'export function helper() { return <aside>Help</aside>; }\n');
    fs.mkdirSync(path.join(f.source, 'src'));
    fs.writeFileSync(path.join(f.source, 'src/caller.ts'), 'export function scopeCaller() { return 1; }\n');
    fs.writeFileSync(path.join(f.source, 'src/other.ts'), 'export function scopeOther() { return 2; }\n');
    fs.writeFileSync(path.join(f.source, 'next.config.ts'), 'export default {};\n');
    fs.writeFileSync(path.join(f.source, 'stable.go'), 'package example\nfunc Stable() {}\n');
    commit(f.source, 'Add a Next.js route and unrelated source files');
    const parent = legacyBuild(f);
    expect(readValue(f.database(parent.generation), db =>
      db.prepare("SELECT 1 FROM nodes WHERE file_path = 'app/page.tsx' AND kind = 'route'").get())).toBeDefined();
    const unchanged = ['lib/helper.tsx', 'src/caller.ts', 'src/other.ts'];
    expect(parent.files.map(file => file.path)).toEqual(expect.arrayContaining(unchanged));
    if (legacySignature) {
      const filename = f.database(parent.generation);
      fs.chmodSync(filename, 0o600);
      try {
        const db = new DatabaseSync(filename);
        try {
          // Older bases recorded Next.js for every TypeScript file in scope.
          const read = db.prepare('SELECT signature FROM raw_extraction_context WHERE path = ?');
          const update = db.prepare('UPDATE raw_extraction_context SET signature = ? WHERE path = ?');
          for (const file of unchanged) {
            const stored = read.get(file)?.signature;
            if (typeof stored !== 'string') throw new Error(`Missing extraction signature for ${file}`);
            const [override, language, frameworks] = JSON.parse(stored);
            expect(frameworks).not.toContain('nextjs');
            const signature = JSON.stringify([override, language, [...frameworks, 'nextjs'].sort()]);
            expect(update.run(signature, file).changes).toBe(1);
          }
        } finally { db.close(); }
      } finally { fs.chmodSync(filename, 0o400); }
    }

    fs.writeFileSync(path.join(f.source, '.gitignore'), `/next.config.ts\n${retainPage ? '' : '/app/\n'}`);
    const target = commit(f.source, 'Change only the scope of the Next.js files');
    expect(git(f.source, 'diff', '--name-only', parent.commit, target)).toBe('.gitignore');
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
    }));
    const reparsed = retainPage ? ['app/page.tsx'] : [];
    expect(fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)).toEqual(reparsed);
    expect(updated.reparsedRetainedFiles).toBe(reparsed.length);
    expect(updated.files.map(file => file.path)).toEqual(parent.files.map(file => file.path)
      .filter(file => file !== 'next.config.ts' && (retainPage || file !== 'app/page.tsx')));
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(updated.generation);
    expect(readValue(f.database(updated.generation), db =>
      db.prepare("SELECT 1 FROM nodes WHERE file_path = 'app/page.tsx' AND kind = 'route'").get())).toBeUndefined();
    const oracle = freshTarget(f, target);
    expect(readValue(f.database(updated.generation), graphRows)).toEqual(readValue(oracle.database, graphRows));
  });

  test('indexes the committed scope despite an ignored local config on the source clone', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.source, '.gitignore'), '/codegraph.json\n');
    commit(f.source, 'Ignore a clone-local config');
    const parent = legacyBuild(f);
    const target = advance(f.source);
    fs.writeFileSync(path.join(f.source, 'codegraph.json'), JSON.stringify({ exclude: ['/second.ts'] }));
    expect(git(f.source, 'check-ignore', 'codegraph.json')).toBe('codegraph.json');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation]));
    const oracle = freshTarget(f, target);
    expect(oracle.manifest.files.some(file => file.path === 'second.ts')).toBe(true);
    expect(updated.files).toEqual(oracle.manifest.files);
    expect(readValue(f.database(updated.generation), graphRows)).toEqual(readValue(oracle.database, graphRows));
  });

  test('parses small source text that equals the old oversize marker', () => {
    const f = fixture();
    const size = 4 * 1024 * 1024 + 1;
    const file = path.join(f.source, 'entry.ts');
    fs.writeFileSync(file, Buffer.alloc(size, 'a'));
    commit(f.source, 'Add a TypeScript file above the parse limit');
    const parent = legacyBuild(f);
    const source = `codegraph:oversize:${size}`;
    fs.writeFileSync(file, source);
    const target = commit(f.source, 'Replace the oversized file with short source text');
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
    }));
    const oracle = freshTarget(f, target);
    expect(parent.files.find(file => file.path === 'entry.ts')).toMatchObject({ size, contentHash: sha256(source) });
    expect(oracle.manifest.files.find(file => file.path === 'entry.ts')).toMatchObject({ size: source.length, contentHash: sha256(source) });
    expect(fs.readFileSync(trace, 'utf8').trim().split('\n')).toEqual(['entry.ts']);
    expect(updated.files).toEqual(oracle.manifest.files);
    expect(readValue(f.database(updated.generation), graphRows)).toEqual(readValue(oracle.database, graphRows));
  });

  test.each(['changed', 'missing', 'unchanged'])('handles %s extraction context before parsing', context => {
    const f = fixture();
    const config = path.join(f.source, 'codegraph.json');
    fs.writeFileSync(config, JSON.stringify({ extensions: { '.srcfixture': 'javascript' } }));
    fs.writeFileSync(path.join(f.source, 'entry.srcfixture'), 'export function entry() { return 7; }\n');
    commit(f.source, 'Add a custom source extension');
    const parent = legacyBuild(f);
    expect(parent.files.find(file => file.path === 'entry.srcfixture')?.language).toBe('javascript');
    if (context === 'changed') {
      fs.writeFileSync(config, JSON.stringify({ extensions: { '.srcfixture': 'typescript' } }));
      const target = commit(f.source, 'Change the parser without touching the source');
      expect(git(f.source, 'diff', '--name-only', parent.commit, target)).toBe('codegraph.json');
    } else {
      advance(f.source);
    }
    if (context === 'missing') {
      const filename = path.join(path.dirname(f.database(parent.generation)), 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
      delete manifest.extractionContextDigest;
      fs.writeFileSync(filename, JSON.stringify(manifest));
    }
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], { CODEGRAPH_TRACE_PARSE: trace });
    if (context === 'unchanged') {
      const updated = manifestLine(result);
      expect(updated.files.find(file => file.path === 'entry.srcfixture')?.language).toBe('javascript');
      expect(fs.readFileSync(trace, 'utf8').trim().split('\n').sort()).toEqual(['added.ts', 'barrel.ts']);
    } else {
      expect(result.status, result.stdout + result.stderr).toBe(4);
      expect(result.stdout.trim().split('\n')).toHaveLength(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ invariant: 'extraction_context' });
      expect(fs.readFileSync(trace, 'utf8')).toBe('');
      expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
      expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
    }
  });

  test.each([
    { name: 'value references', variable: 'CODEGRAPH_VALUE_REFS', before: '1', after: '0' },
    { name: 'parse timeout', variable: 'CODEGRAPH_PARSE_TIMEOUT_MS', before: '10000', after: '12000' },
  ])('refuses an altered parser option before parsing ($name)', ({ variable, before, after }) => {
    const f = fixture();
    const parent = manifestLine(f.run(['base', 'build', '--repo', repo, '--commit', f.initial], { [variable]: before }));
    advance(f.source);
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      [variable]: after, CODEGRAPH_TRACE_PARSE: trace,
    });
    expect(result.status, result.stdout + result.stderr).toBe(4);
    expect(result.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({ invariant: 'extraction_context' });
    expect(fs.readFileSync(trace, 'utf8')).toBe('');
    expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
  });

  test.each(['../outside', generationId.toUpperCase(), 'installed'])('update rejects an invalid or existing generation (%s)', requested => {
    const f = fixture();
    const parent = legacyBuild(f);
    advance(f.source);
    const installed = fs.readFileSync(f.database(parent.generation));
    const manifestPath = path.join(path.dirname(f.database(parent.generation)), 'manifest.json');
    const savedManifest = fs.readFileSync(manifestPath);
    const generation = requested === 'installed' ? parent.generation : requested;
    const lock = path.join(f.store, 'build.lock');
    fs.unlinkSync(lock);
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation, '--generation', generation]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(fs.existsSync(lock)).toBe(false);
    expect(result.stderr).toMatch(requested === 'installed'
      ? /generation.*already exists/i : /invalid.*generation|generation.*canonical/i);
    expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
    expect(fs.readFileSync(manifestPath)).toEqual(savedManifest);
    expect(fs.readFileSync(f.database(parent.generation))).toEqual(installed);
  });

  test('leaves tracked files in a directory named like build scratch', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    const directory = `.codegraph-build-${generationId}`;
    const relative = path.join(directory, 'project-data.txt');
    const keep = path.join(f.source, relative);
    fs.mkdirSync(path.dirname(keep));
    fs.writeFileSync(keep, 'Keep this project file\n');
    git(f.source, 'add', '-f', '--', relative);
    const target = advance(f.source);

    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation]);
    expect(fs.readFileSync(keep, 'utf8')).toBe('Keep this project file\n');
    expect(manifestLine(result).commit).toBe(target);
  });

  test('reuses extraction when a changed symlink still resolves to the same source text', () => {
    const f = fixture();
    const first = path.join(f.source, 'one.txt');
    const second = path.join(f.source, 'two.txt');
    const link = path.join(f.source, 'alias.ts');
    const text = 'export function identicalTarget() { return 1; }\n';
    fs.writeFileSync(first, text);
    fs.writeFileSync(second, text);
    fs.symlinkSync('one.txt', link);
    commit(f.source, 'Track a TypeScript symlink and two identical targets');
    const parent = legacyBuild(f);
    fs.unlinkSync(link);
    fs.symlinkSync('two.txt', link);
    const target = commit(f.source, 'Retarget the symlink without changing the indexed content');
    expect(git(f.source, 'diff', '--name-only', parent.commit, target)).toBe('alias.ts');

    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
    }));
    const oracle = freshTarget(f, target);
    const row = (manifest: BaseManifest) => manifest.files.find(file => file.path === 'alias.ts');
    expect(row(parent)?.contentHash).toBe(sha256(text));
    expect(row(oracle.manifest)?.contentHash).toBe(sha256(text));
    expect(row(updated)).toEqual(row(oracle.manifest));
    expect(fs.readFileSync(trace, 'utf8')).toBe('');
    expect(readValue(f.database(updated.generation), graphRows)).toEqual(readValue(oracle.database, graphRows));
  });

  test('refuses source that changes after the initial clean check', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    advance(f.source);
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_BASES: f.bases,
      BASE_TEST_SOURCE_EDIT: path.join(f.source, 'caller.ts'),
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(fs.readFileSync(path.join(f.source, 'caller.ts'), 'utf8')).toContain('concurrentFixtureEdit');
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
    expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
  });

  test('refuses a build with a tracked source link outside the checkout', () => {
    const f = fixture();
    const external = path.join(f.tmp, 'outside.ts');
    fs.writeFileSync(external, 'export const privateFixtureValue = 1;\n');
    fs.symlinkSync(external, path.join(f.source, 'outside.ts'));
    const target = commit(f.source, 'Track a source link outside the repository');
    const result = f.run(['base', 'build', '--repo', repo, '--commit', target]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toMatch(/outside the checkout/);
    expect(fs.existsSync(f.newest)).toBe(false);
    expect(fs.readdirSync(f.bases)).toEqual([]);
  });

  test('reports invariant failure as JSON even on a legacy full-build invocation', () => {
    const f = fixture();
    expectInvariantFailure(f, ['base', 'build', '--repo', repo], 'quick_check', 'quick_check');
    expect(fs.existsSync(f.newest)).toBe(false);
    expect(fs.readdirSync(f.bases)).toEqual([]);
  });

  test.each([
    ['quick_check', 'quick_check'], ['edge', 'edge_endpoints'], ['fts', 'nodes_fts'], ['files', 'manifest_files'],
    ['files-schema', 'manifest_files'],
  ])('reports a %s fault before sealing or publishing', (fault, invariant) => {
    const f = fixture();
    const parent = legacyBuild(f);
    advance(f.source);
    expectInvariantFailure(f, ['base', 'update', '--repo', repo, '--parent', parent.generation], fault, invariant);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
    expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
    expectSealed(f, parent);
  });

  test.each(['build', 'update'])('times the seal invariant checks as their own phase after base-materialize on base %s', command => {
    const f = fixture();
    let args = ['base', 'build', '--repo', repo, '--commit', f.initial];
    if (command === 'update') {
      const parent = legacyBuild(f);
      advance(f.source);
      args = ['base', 'update', '--repo', repo, '--parent', parent.generation];
    }
    const trace = path.join(f.tmp, 'phases.jsonl');
    const slowQuickCheckMs = 400;
    const manifest = manifestLine(f.run(args, {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      CODEGRAPH_TRACE_SHARED_PHASES: trace, BASE_TEST_SLOW_QUICK_CHECK: String(slowQuickCheckMs),
    }));
    expectSealed(f, manifest);
    const rows: Array<{ phase: string; wallMs: number; cpuMicros: number }> =
      fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const names = rows.map(row => row.phase);
    expect(names.filter(name => name === 'base-invariants')).toHaveLength(1);
    expect(names.slice(names.indexOf('base-materialize'))).toEqual(['base-materialize', 'base-invariants']);
    // The held quick_check lands in this phase, so the phase encloses the seal's checks.
    const invariants = rows.at(-1)!;
    expect(invariants.wallMs).toBeGreaterThanOrEqual(slowQuickCheckMs);
    expect(Number.isSafeInteger(invariants.cpuMicros)).toBe(true);
  });

  test.each([false, true])('reports Linux process write bytes, unavailable=%s', unavailable => {
    const f = fixture();
    const parent = legacyBuild(f);
    advance(f.source);
    const ioReport = path.join(f.tmp, 'proc-io.json');
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_IO_REPORT: ioReport, BASE_TEST_IO_UNAVAILABLE: unavailable ? '1' : '',
    });
    const manifest = manifestLine(result);
    const measured = writeBytes(result);
    const observations: Array<number | null> = JSON.parse(fs.readFileSync(ioReport, 'utf8'));
    expect(observations.length).toBeGreaterThanOrEqual(unavailable ? 1 : 2);
    if (unavailable) {
      expect(observations.every(value => value === null)).toBe(true);
      expect(measured).toBeNull();
    } else {
      expect(Number.isSafeInteger(measured)).toBe(true);
      expect(measured).toBeGreaterThan(0);
      expect(measured).toBe(observations.at(-1)! - observations[0]!);
    }
    expectSealed(f, manifest);
  });

  test('registers a shared init and refreshes an old registration on sync', () => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const before = Date.now();
    succeeded(f.run(['init', '--yes'], {}, f.source));
    const file = registrationFilename(f, f.source);
    const readRegistration = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(readRegistration()).toMatchObject({ checkout: f.source, generation, engine: engineHash });
    expect(readRegistration().lastCommand).toBeGreaterThanOrEqual(before);
    expect(readRegistration().lastCommand).toBeLessThanOrEqual(Date.now());
    register(f, f.source, generation, before - 8 * dayMs);
    const syncStarted = Date.now();
    succeeded(f.run(['sync'], {}, f.source));
    expect(readRegistration()).toMatchObject({ checkout: f.source, generation, engine: engineHash });
    expect(readRegistration().lastCommand).toBeGreaterThanOrEqual(syncStarted);
    expect(readRegistration().lastCommand).toBeLessThanOrEqual(Date.now());
  });

  test('refreshes the registration during a real status read while holding the base lease', () => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    succeeded(f.run(['init', '--yes'], {}, f.source));
    const before = Date.now();
    register(f, f.source, generation, before - 8 * dayMs);
    const report = path.join(f.tmp, 'read-lease-probe.json');
    const registration = registrationFilename(f, f.source);
    const result = f.run(['status', '--json'], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_PARENT: path.dirname(f.database(generation)), BASE_TEST_LEASE_REPORT: report,
      BASE_TEST_REGISTRATION: registration,
    }, f.source);
    succeeded(result);
    expect(JSON.parse(result.stdout)).toMatchObject({ initialized: true, state: 'ready', generation });
    expect(JSON.parse(fs.readFileSync(report, 'utf8'))).toEqual({ shared: 0, exclusive: 1 });
    const saved = JSON.parse(fs.readFileSync(registration, 'utf8'));
    expect(saved).toMatchObject({ checkout: f.source, generation, engine: engineHash });
    expect(saved.lastCommand).toBeGreaterThanOrEqual(before);
    expect(saved.lastCommand).toBeLessThanOrEqual(Date.now());
  });

  test('reading the old overlay does not replace its separate prepare pin', () => {
    const f = fixture();
    const old = legacyBuild(f).generation;
    succeeded(f.run(['init', '--yes'], {}, f.source));
    const prepared = install(f, 'prepared').generation;
    const newest = legacyBuild(f).generation;
    const before = Date.now();
    const prepare = path.join(f.repoDir, 'overlays', `${sha256(`prepare\0${f.source}\0${prepared}`)}.json`);
    const pin = JSON.stringify({ checkout: f.source, generation: prepared, engine: engineHash, lastCommand: before });
    fs.writeFileSync(prepare, pin, { flag: 'wx' });
    register(f, f.source, old, before - 8 * dayMs);

    const result = f.run(['status', '--json'], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_PARENT: path.dirname(f.database(old)),
      BASE_TEST_REGISTRATION: registrationFilename(f, f.source),
      BASE_TEST_LEASE_REPORT: path.join(f.tmp, 'status-lease.json'),
    }, f.source);
    succeeded(result);
    expect(JSON.parse(result.stdout)).toMatchObject({ state: 'ready', generation: old });
    expect(JSON.parse(fs.readFileSync(registrationFilename(f, f.source), 'utf8')).lastCommand).toBeGreaterThanOrEqual(before);
    expect(fs.readFileSync(prepare, 'utf8')).toBe(pin);
    const lease = path.join(path.dirname(f.database(prepared)), 'lease');
    expect(spawnSync('flock', ['-xn', lease, 'true']).status).toBe(0);
    succeeded(f.run(['base', 'gc', '--repo', repo]));
    expect(fs.readdirSync(f.bases).sort()).toEqual([old, prepared, newest].sort());
    fs.unlinkSync(prepare);
    succeeded(f.run(['base', 'gc', '--repo', repo]));
    expect(fs.readdirSync(f.bases).sort()).toEqual([old, newest].sort());
  });

  test('reports a withdrawn base after its pointer and generation are gone', () => {
    const f = fixture();
    const healthy = legacyBuild(f).generation;
    succeeded(f.run(['init', '--yes'], {}, f.source));
    const withdrawn = legacyBuild(f).generation;
    const otherCheckout = path.join(f.tmp, 'withdrawn-checkout');
    git(f.source, 'worktree', 'add', '-q', '--detach', otherCheckout, f.initial);
    succeeded(f.run(['init', '--yes'], {}, otherCheckout));
    const query = () => f.run(['query', 'caller', '--json'], {}, otherCheckout);
    const before = query();
    succeeded(before);
    expect(before.stdout).toContain('caller');

    const tombstone = path.join(f.repoDir, 'withdrawn', withdrawn);
    fs.mkdirSync(path.dirname(tombstone));
    fs.writeFileSync(tombstone, '');
    succeeded(f.run(['base', 'gc', '--repo', repo]));
    expect(fs.existsSync(path.dirname(f.database(withdrawn)))).toBe(false);
    expect(fs.existsSync(f.newest)).toBe(false);
    expect(fs.existsSync(tombstone)).toBe(true);
    const stillReady = f.run(['status', '--json'], {}, f.source);
    succeeded(stillReady);
    expect(JSON.parse(stillReady.stdout)).toMatchObject({ state: 'ready', generation: healthy });
    const after = query();
    expect(after.status, after.stdout + after.stderr).toBe(1);
    expect(after.stdout).toBe('');
    expect(after.stderr).toContain('base-withdrawn');
  });

  test.each([
    ['own withdrawal mark', 'an initialized checkout'],
    ['repository tombstone', 'an initialized checkout'],
    ['own withdrawal mark', 'a checkout with no overlay'],
    ['repository tombstone', 'a checkout with no overlay'],
  ])('status reports base-withdrawn for a generation whose %s exists, from %s', (kind, checkout) => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const initialized = checkout === 'an initialized checkout';
    if (initialized) {
      succeeded(f.run(['init', '--yes'], {}, f.source));
      const before = f.run(['query', 'caller', '--json'], {}, f.source);
      succeeded(before);
      expect(before.stdout).toContain('caller');
    }
    const tombstones = path.join(f.repoDir, 'withdrawn');
    const mark = kind === 'repository tombstone' ? path.join(tombstones, generation) : path.join(f.bases, generation, 'withdrawn');
    fs.mkdirSync(path.dirname(mark), { recursive: true });
    fs.writeFileSync(mark, '', { flag: 'wx' });
    const status = f.run(['status', '--json'], {}, f.source);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
    if (initialized) {
      const query = f.run(['query', 'caller', '--json'], {}, f.source);
      expect(query.status, query.stdout + query.stderr).toBe(1);
      expect(query.stdout).toBe('');
      expect(query.stderr).toContain('base-withdrawn');
    }
    expect(fs.existsSync(tombstones)).toBe(kind === 'repository tombstone');
  });

  test.each(['own withdrawal mark', 'repository tombstone'])('init refuses a generation whose %s appears after it read the manifest', kind => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const baseDir = path.join(f.bases, generation);
    const tombstones = path.join(f.repoDir, 'withdrawn');
    const mark = kind === 'repository tombstone' ? path.join(tombstones, generation) : path.join(baseDir, 'withdrawn');
    // The writer marks the generation once init has read the manifest and asks for the lease again to publish.
    const result = f.run(['init', '--yes'], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_REOPEN_MARK: JSON.stringify({
        manifest: path.join(baseDir, 'manifest.json'), lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), mark,
      }),
    }, f.source);
    expect(fs.statSync(mark).size).toBe(0);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toMatch(new RegExp(`base-withdrawn\\b[\\s\\S]*${generation}`));
    expect(fs.existsSync(path.join(f.source, '.codegraph', `overlay-${engineHash}.db`))).toBe(false);
    expect(fs.existsSync(path.join(f.repoDir, 'overlays', `${sha256(f.source)}.json`))).toBe(false);
    const status = f.run(['status', '--json'], {}, f.source);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
    expect(fs.existsSync(tombstones)).toBe(kind === 'repository tombstone');
  });

  test.each(['path', 'lease', 'attachment'])('reader refuses a withdrawal at the %s boundary', boundary => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    succeeded(f.run(['init', '--yes'], {}, f.source));
    succeeded(f.run(['query', 'caller', '--json'], {}, f.source));
    const baseDir = path.dirname(f.database(generation));
    const tombstone = path.join(f.repoDir, 'withdrawn', generation);
    const receipt = path.join(f.tmp, 'withdrawal-receipt.json');
    const raced = f.run(['query', 'caller', '--json'], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_WITHDRAWAL: JSON.stringify({ baseDir, tombstone, receipt, boundary, repo }),
    }, f.source);
    expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toEqual({ retained: boundary === 'attachment' });
    expect(fs.existsSync(tombstone)).toBe(true);
    expect(raced.status, raced.stdout + raced.stderr).toBe(1);
    expect(raced.stdout).toBe('');
    expect(raced.stderr).toContain('base-withdrawn');
  });

  test.each([
    ['own withdrawal mark', 'before-open'],
    ['own withdrawal mark', 'at-lease'],
    ['own withdrawal mark', 'after-recheck'],
    ['repository tombstone', 'after-recheck'],
    ['own withdrawal mark', 'before-install'],
  ])('update refuses a parent whose %s appears %s', (kind, when) => {
    const f = fixture();
    const parent = legacyBuild(f);
    advance(f.source);
    const parentDir = path.dirname(f.database(parent.generation));
    const tombstones = path.join(f.repoDir, 'withdrawn');
    const mark = kind === 'repository tombstone' ? path.join(tombstones, parent.generation) : path.join(parentDir, 'withdrawn');
    if (when === 'before-open') fs.writeFileSync(mark, '');
    const trace = path.join(f.tmp, 'parse.log');
    const attachments = path.join(f.tmp, 'attachments.log');
    fs.writeFileSync(trace, '');
    fs.writeFileSync(attachments, '');
    const writer = { lease: path.join(parentDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), mark };
    // at-lease: a writer marks the parent under the repository fetch lock just as the update asks for
    // the parent lease. after-recheck: a writer takes that lock as soon as the update, holding the lease,
    // releases it after its check, and marks the parent before the update reads the parent manifest.
    // before-install: the mark appears once the update holds its parent and stages the child.
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_ATTACH_REPORT: attachments, BASE_TEST_ATTACH_MATCH: parentDir,
      ...(when === 'at-lease' ? { BASE_TEST_LEASE_MARK: JSON.stringify(writer) } : {}),
      ...(when === 'after-recheck' ? { BASE_TEST_RECHECK_MARK: JSON.stringify(writer) } : {}),
      ...(when === 'before-install' ? { BASE_TEST_BASES: f.bases, BASE_TEST_STAGE_MARK: mark } : {}),
    });
    expect(fs.statSync(mark).size).toBe(0);
    // Refused before it attached or parsed anything, or only at installation after parsing the differences.
    const opened = when === 'before-install';
    expect(fs.readFileSync(attachments, 'utf8').split('\n').filter(Boolean)).toHaveLength(opened ? 1 : 0);
    expect(fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).sort())
      .toEqual(opened ? ['added.ts', 'barrel.ts'] : []);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(new RegExp(`base-withdrawn: (?:Parent base|Base) ${parent.generation} was withdrawn`));
    expect(fs.existsSync(tombstones)).toBe(kind === 'repository tombstone');
    expect(fs.readdirSync(f.bases)).toEqual([parent.generation]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
  });

  test('garbage collection clears an already dangling newest pointer', () => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    succeeded(f.run(['init', '--yes'], {}, f.source));
    fs.writeFileSync(f.newest, `${generationId}\n`);
    expect(fs.existsSync(path.join(f.bases, generationId))).toBe(false);
    succeeded(f.run(['base', 'gc', '--repo', repo]));
    expect(fs.existsSync(f.newest)).toBe(false);
    const status = f.run(['status', '--json'], {}, f.source);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'ready', generation });
  });

  test.each(['standalone', 'a'.repeat(64)])('standalone store %s uses its repository fetch lock', name => {
    const f = fixture();
    const store = path.join(f.tmp, name);
    const { generation } = legacyBuild(f, store);
    const baseDir = path.join(store, repo, 'bases', generation);
    const fetchLock = path.join(store, repo, 'fetch.lock');
    expect(fs.statSync(fetchLock).isFile()).toBe(true);
    expect(fs.existsSync(path.join(f.tmp, repo, 'fetch.lock'))).toBe(false);
    const lock = fs.statSync(fetchLock);
    fs.writeFileSync(path.join(baseDir, 'withdrawn'), '');
    succeeded(f.run(['base', 'gc', '--repo', repo], { CODEGRAPH_SHARED_DIR: store }));
    expect(fs.statSync(fetchLock)).toMatchObject({ dev: lock.dev, ino: lock.ino });
    expect(fs.existsSync(path.join(f.tmp, repo, 'fetch.lock'))).toBe(false);
    expect(fs.existsSync(baseDir)).toBe(false);
  });

  test('a consumer configuration with no source clone reads and collects bases but refuses to build one', () => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const unused = install(f, 'unused').generation;
    f.configure(undefined);
    expect(JSON.parse(fs.readFileSync(path.join(f.tmp, 'config', 'codegraph', 'shared.json'), 'utf8')).repositories)
      .toEqual([{ repo, defaultBranch: 'main' }]);
    expect(fs.readdirSync(f.bases).sort()).toEqual([generation, unused].sort());
    succeeded(f.run(['base', 'gc', '--repo', repo]));
    expect(fs.readdirSync(f.bases)).toEqual([generation]);
    succeeded(f.run(['init', '--yes'], {}, f.source));
    const status = f.run(['status', '--json'], {}, f.source);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'ready', generation });
    for (const args of [['base', 'build', '--repo', repo], ['base', 'update', '--repo', repo, '--parent', generation]]) {
      const refused = f.run(args);
      expect(refused.status, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stderr).toContain(`No source clone is configured for shared CodeGraph repository ${repo}`);
    }
    expect(fs.readdirSync(f.bases)).toEqual([generation]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(generation);
  });

  test('collects unused bases from the store override while the consumer holds fetch.lock', () => {
    const f = fixture();
    const config = path.join(f.storeRoot, 'shared.json');
    const currentStore = path.join(f.storeRoot, 'f'.repeat(64));
    fs.mkdirSync(path.join(currentStore, repo), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ store: currentStore }));
    succeeded(f.run(['base', 'gc', '--repo', repo], { CODEGRAPH_SHARED_CONFIG: config }));
    const fetchLock = path.join(f.storeRoot, repo, 'fetch.lock');
    const lock = fs.statSync(fetchLock);
    const managed = { CODEGRAPH_SHARED_CONFIG: config, CODEGRAPH_SHARED_DIR: f.store };
    const newest = manifestLine(f.run(['base', 'build', '--repo', repo, '--commit', f.initial], managed)).generation;
    expect(fs.statSync(fetchLock)).toMatchObject({ dev: lock.dev, ino: lock.ino });
    succeeded(f.run(['base', 'gc', '--repo', repo], managed));
    expect(fs.statSync(fetchLock)).toMatchObject({ dev: lock.dev, ino: lock.ino });
    expect(fs.existsSync(path.join(f.repoDir, 'fetch.lock'))).toBe(false);
    const held = install(f, 'held').generation;
    const recent = install(f, 'recent').generation;
    const expired = install(f, 'expired').generation;
    const prepared = install(f, 'prepared').generation;
    const withdrawn = install(f, 'withdrawn').generation;
    const recentCheckout = path.join(f.tmp, 'recent-checkout');
    const expiredCheckout = path.join(f.tmp, 'expired-checkout');
    git(f.source, 'worktree', 'add', '-q', '--detach', recentCheckout, f.initial);
    git(f.source, 'worktree', 'add', '-q', '--detach', expiredCheckout, f.initial);
    const now = Date.now();
    register(f, recentCheckout, recent, now - 6 * dayMs);
    register(f, expiredCheckout, expired, now - 8 * dayMs);
    const prepareRegistration = path.join(f.repoDir, 'overlays', `${sha256(`prepare\0${expiredCheckout}\0${prepared}`)}.json`);
    fs.writeFileSync(prepareRegistration, JSON.stringify({
      checkout: expiredCheckout, generation: prepared, engine: engineHash, lastCommand: now,
    }));
    const gc = (fd: number, env: NodeJS.ProcessEnv = {}) => f.run(['base', 'gc', '--repo', repo], {
      ...managed, CODEGRAPH_FETCH_LOCK_FD: '3',
      XDG_CONFIG_HOME: path.join(f.tmp, 'empty-xdg'), ...env,
    }, f.tmp, fd);
    const installed = () => fs.readdirSync(f.bases).sort();
    const lease = path.join(f.bases, held, 'lease');
    const withdrawnLease = path.join(f.bases, withdrawn, 'lease');
    fs.writeFileSync(path.join(f.bases, withdrawn, 'withdrawn'), '');
    const tombstone = path.join(f.repoDir, 'withdrawn', withdrawn);
    fs.mkdirSync(path.dirname(tombstone));
    fs.writeFileSync(tombstone, '', { flag: 'wx' });
    const fetchFd = fs.openSync(fetchLock, 'r+');
    try {
      expect(spawnSync('flock', ['-xn', '3'], { stdio: ['ignore', 'pipe', 'pipe', fetchFd] }).status).toBe(0);
      expect(spawnSync('flock', ['-xn', fetchLock, 'true']).status).toBe(1);
      const missingConfig = path.join(f.storeRoot, 'missing.json');
      const missing = gc(fetchFd, { CODEGRAPH_SHARED_CONFIG: missingConfig });
      expect(missing.status, missing.stdout + missing.stderr).toBe(1);
      expect(missing.stderr).toContain(missingConfig);
      const missingVariable = gc(fetchFd, { CODEGRAPH_SHARED_CONFIG: '' });
      expect(missingVariable.status, missingVariable.stdout + missingVariable.stderr).toBe(1);
      expect(missingVariable.stderr).toContain(f.store);
      const otherRoot = path.join(f.tmp, 'other-root', engineHash);
      const mismatched = gc(fetchFd, { CODEGRAPH_SHARED_DIR: otherRoot });
      expect(mismatched.status, mismatched.stdout + mismatched.stderr).toBe(1);
      expect(mismatched.stderr).toContain(otherRoot);
      expect(installed()).toEqual([expired, held, newest, prepared, recent, withdrawn].sort());
      const wrongFd = fs.openSync(f.newest, 'r');
      try {
        const rejected = gc(wrongFd);
        expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
        expect(rejected.stderr).toMatch(/inherited descriptor.*fetch lock/i);
        expect(installed()).toEqual([expired, held, newest, prepared, recent, withdrawn].sort());
      } finally { fs.closeSync(wrongFd); }
      const release = holdLock(lease, 'shared');
      const releaseWithdrawn = holdLock(withdrawnLease, 'shared');
      try {
        expect(spawnSync('flock', ['-xn', lease, 'true']).status).toBe(1);
        succeeded(gc(fetchFd));
        expect(installed()).toEqual([held, newest, prepared, recent, withdrawn].sort());
        expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(newest);
        succeeded(gc(fetchFd, { CODEGRAPH_VALUE_REFS: engine.valueReferences ? '0' : '1' }));
        expect(installed()).toEqual([held, newest, prepared, recent, withdrawn].sort());
      } finally {
        releaseWithdrawn();
        release();
      }
      fs.writeFileSync(f.newest, `${withdrawn}\n`);
      register(f, f.source, withdrawn, now);
      succeeded(gc(fetchFd));
      expect(installed()).toEqual([prepared, recent].sort());
      expect(fs.existsSync(f.newest)).toBe(false);
      expect(fs.statSync(tombstone).size).toBe(0);
      register(f, recentCheckout, recent, now - 8 * dayMs);
      fs.unlinkSync(prepareRegistration);
      succeeded(gc(fetchFd));
      expect(installed()).toEqual([]);
      expect(spawnSync('flock', ['-xn', fetchLock, 'true']).status).toBe(1);
    } finally { fs.closeSync(fetchFd); }
  });
});
