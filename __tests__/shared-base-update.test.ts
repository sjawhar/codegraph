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
// A test that builds a base and runs several commands against it.
const CHAINED_COMMANDS_MS = 120_000;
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

/** Write each file, or delete it where the content is null. */
function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, content] of Object.entries(files)) {
    const filename = path.join(root, file);
    if (content === null) {
      fs.unlinkSync(filename);
    } else {
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, content);
    }
  }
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

function fixture(files?: Record<string, string>): Fixture {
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
  if (files) {
    writeFiles(source, files);
  } else {
    fs.writeFileSync(path.join(source, 'caller.ts'),
      "import { run } from './barrel';\nexport function caller() { return run() + hostSupplied(); }\n");
    fs.writeFileSync(path.join(source, 'first.ts'), 'export function run() { return 1; }\n');
    fs.writeFileSync(path.join(source, 'second.ts'), 'export function run() { return 2; }\n');
    fs.writeFileSync(path.join(source, 'obsolete.ts'), 'export function obsolete() {}\n');
    route(source, 'first');
  }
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
      CODEGRAPH_TRACE_RESOLVE: '',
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

function calleesNamed(db: GraphReader, caller: string, callee: string) {
  return db.prepare(`SELECT target.file_path AS path FROM edges
    JOIN nodes source ON source.id = edges.source JOIN nodes target ON target.id = edges.target
    WHERE edges.kind = 'calls' AND source.name = ? AND target.name = ? ORDER BY target.file_path`).all(caller, callee);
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
  // A phase writes a start line and, once it completes, a complete line; checks that failed did not complete.
  const phases = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.event === 'complete').map(row => row.phase);
  expect(phases.at(-1)).toBe('base-materialize');
  expect(phases).not.toContain('base-invariants');
}

function registrationFilename(f: Fixture, checkout: string): string {
  return path.join(f.repoDir, 'overlays', `${sha256(checkout)}.json`);
}

function register(f: Fixture, checkout: string, generation: string, lastCommand: number): void {
  fs.writeFileSync(registrationFilename(f, checkout), JSON.stringify({ checkout, generation, engine: engineHash, lastCommand }));
}

type MarkKind = 'own withdrawal mark' | 'repository tombstone' | 'both withdrawal marks';

function withdrawalMarks(f: Fixture, generation: string, kind: MarkKind): string[] {
  const tombstone = path.join(f.repoDir, 'withdrawn', generation);
  const local = path.join(f.bases, generation, 'withdrawn');
  if (kind === 'own withdrawal mark') return [local];
  return kind === 'repository tombstone' ? [tombstone] : [tombstone, local];
}

/** The environment that loads the fault preload with these hooks, and reports the verification windows to it. */
function faults(hooks: Record<string, unknown>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, CODEGRAPH_HARNESS_FAULT: '{}' };
  for (const [name, value] of Object.entries(hooks)) env[name] = typeof value === 'string' ? value : JSON.stringify(value);
  return env;
}

function readJson(filename: string) {
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}

function overlayFile(checkout: string): string {
  return path.join(checkout, '.codegraph', `overlay-${engineHash}.db`);
}

/** A digest of every row of the overlay's ordinary tables, whatever journal or sidecar holds them. */
function overlayRows(overlay: string): string {
  const db = new DatabaseSync(overlay);
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name`).all() as { name: string }[];
    return sha256(JSON.stringify(tables.map(({ name }) =>
      [name, db.prepare(`SELECT * FROM "${name}"`).all().map((row: unknown) => JSON.stringify(row)).sort()])));
  } finally { db.close(); }
}

function stagingDirectories(directory: string, prefix: string): string[] {
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.startsWith(prefix)) : [];
}

type Operation = { type: string; path: string };

const readers = ['update parent', 'first init replay', 'status', 'query', 'sync verification'] as const;

/** A command that attaches an installed base, ready to run; `after` is the operation after which it attaches next. */
function readerCase(f: Fixture, reader: typeof readers[number]) {
  const { generation } = legacyBuild(f);
  const baseDir = path.join(f.bases, generation);
  const manifest: Operation = { type: 'read', path: path.join(baseDir, 'manifest.json') };
  if (reader === 'update parent') {
    advance(f.source);
    return { generation, baseDir, args: ['base', 'update', '--repo', repo, '--parent', generation], cwd: f.tmp, after: manifest };
  }
  if (reader === 'first init replay') {
    fs.writeFileSync(path.join(f.source, 'local.ts'), 'export function localOnly() { return 3; }\n');
    return { generation, baseDir, args: ['init', '--yes'], cwd: f.source, after: manifest };
  }
  succeeded(f.run(['init', '--yes'], {}, f.source));
  register(f, f.source, generation, Date.now() - 8 * dayMs);
  const args = reader === 'status' ? ['status', '--json'] : reader === 'query' ? ['query', 'caller', '--json'] : ['sync'];
  return { generation, baseDir, args, cwd: f.source, after: undefined };
}

const overlayRoutes = [
  'private-swap rename', 'WAL commit', 'private-swap backup', 'verification-only readiness', 'no-change init',
] as const;

/**
 * A command on an initialized checkout that publishes by one route. `window` is the verification window it reports
 * last before the publication, and `publication` the operation that makes the new overlay or its readiness visible.
 */
function routeCase(f: Fixture, route: typeof overlayRoutes[number]) {
  const { generation } = legacyBuild(f);
  const overlay = overlayFile(f.source);
  const write = (file: string, text: string) => fs.writeFileSync(path.join(f.source, file), text);
  succeeded(f.run(['init', '--yes'], {}, f.source));
  if (route !== 'no-change init') {
    write('first.ts', 'export function run() { return 11; }\n');
    if (route !== 'private-swap rename') succeeded(f.run(['sync'], {}, f.source));
  }
  if (route === 'WAL commit') write('caller.ts', "import { run } from './barrel';\nexport function caller() { return run() + 5; }\n");
  if (route === 'private-swap backup') write('package.json', '{"name": "fixture", "type": "module"}\n');
  if (route === 'no-change init') {
    const db = new DatabaseSync(overlay);
    try {
      db.prepare(`INSERT INTO project_metadata (key, value, updated_at) VALUES ('shared_refusal', 'fixture refusal', 0)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
    } finally { db.close(); }
  }
  register(f, f.source, generation, Date.now() - 8 * dayMs);
  const marker: Operation = { type: 'unlink', path: `${overlay}.refusal` };
  const routes = {
    'private-swap rename': ['publication:private-swap:start:rename', { type: 'rename', path: overlay }],
    'WAL commit': ['late-revalidation:wal:end:commit', { type: 'commit', path: overlay }],
    'private-swap backup': ['publication:private-swap:start:backup', { type: 'backup', path: overlay }],
    'verification-only readiness': ['initial-verification::end:', marker],
    'no-change init': ['initial-verification::end:', marker],
  } as const;
  const [window, publication] = routes[route];
  return { generation, args: route === 'no-change init' ? ['init', '--yes'] : ['sync'], window, publication };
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

  test('writes a complete resolver trace for a shared base update', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    const target = advance(f.source);
    const trace = path.join(f.tmp, 'resolved-files.log');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_RESOLVE: trace,
    }));
    expect(updated.commit).toBe(target);
    expect(fs.existsSync(trace)).toBe(true);
    const text = fs.readFileSync(trace, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    const lines = text.slice(0, -1).split('\n');
    const completion = lines.pop();
    const paths = new Set(lines);
    expect(paths.has('caller.ts')).toBe(true);
    expect(paths.has('added.ts')).toBe(true);
    expect(paths.has('obsolete.ts')).toBe(false);
    expect(completion).toBe(`#complete ${paths.size}`);
  });

  test('fails a shared base update whose resolver trace already exists and keeps the old trace', () => {
    const f = fixture();
    const parent = legacyBuild(f);
    advance(f.source);
    const trace = path.join(f.tmp, 'resolved-files.log');
    const stale = Buffer.from('stale.ts\n#complete 1\n');
    fs.writeFileSync(trace, stale);
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_RESOLVE: trace,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain('CODEGRAPH_TRACE_RESOLVE');
    expect(result.stderr).toContain(trace);
    expect(fs.readFileSync(trace)).toEqual(stale);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent.generation);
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
    // The record names the Git difference, not the two paths whose index membership it moved.
    expect(updated.resolutionScope?.filesChanged).toEqual(['.gitignore']);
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
    const resolutionTrace = path.join(f.tmp, 'resolved-files.log');
    fs.writeFileSync(trace, '');
    const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
      CODEGRAPH_TRACE_RESOLVE: resolutionTrace,
    }));
    const oracle = freshTarget(f, target);
    expect(updated).toMatchObject({ parent: parent.generation, commit: target, files: [] });
    expect(updated.resolutionScope).toEqual({
      filesChanged: ['.gitignore'], resolutionInputs: [], expectedFiles: [], resolvedFiles: [], inScopeFileCount: 0, referenceFileCount: 0,
    });
    expect(oracle.manifest.files).toEqual([]);
    expect(fs.readFileSync(trace, 'utf8')).toBe('');
    expect(fs.existsSync(resolutionTrace)).toBe(true);
    expect(fs.readFileSync(resolutionTrace, 'utf8')).toBe('#complete 0\n');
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
    const rows: Array<{ phase: string; event: string; wallMs: number; cpuMicros: number }> =
      fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    // Each phase writes a start line and a complete line; the timings are on the complete line.
    const completed = rows.filter(row => row.event === 'complete');
    const names = completed.map(row => row.phase);
    expect(names.filter(name => name === 'base-invariants')).toHaveLength(1);
    expect(names.slice(names.indexOf('base-materialize'))).toEqual(['base-materialize', 'base-invariants']);
    // The held quick_check lands in this phase, so the phase encloses the seal's checks.
    const invariants = completed.at(-1)!;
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

  test.each([
    ['own withdrawal mark', 'base-withdrawn'],
    ['repository tombstone', 'base-withdrawn'],
    ['no withdrawal mark', 'not-initialized'],
  ])('status of a checkout with no overlay, while base gc runs on a generation with %s, reports %s', (kind, state) => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const baseDir = path.join(f.bases, generation);
    const tombstone = path.join(f.repoDir, 'withdrawn', generation);
    const local = path.join(baseDir, 'withdrawn');
    const withdrawn = kind !== 'no withdrawal mark';
    if (withdrawn) {
      const mark = kind === 'repository tombstone' ? tombstone : local;
      fs.mkdirSync(path.dirname(mark), { recursive: true });
      fs.writeFileSync(mark, '', { flag: 'wx' });
    }
    const receipt = path.join(f.tmp, 'collect-receipt.json');
    // The real gc runs just after status's first lookup of a withdrawal mark returns. For a generation with only its
    // own mark, gc writes the tombstone, then removes the generation directory with the mark in it.
    const status = f.run(['status', '--json'], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_COLLECT_AFTER_PROBE: JSON.stringify({ probes: [tombstone, local], baseDir, tombstone, repo, receipt }),
    }, f.source);
    expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toMatchObject({ tombstone: withdrawn, retained: !withdrawn });
    expect(fs.existsSync(f.newest)).toBe(!withdrawn);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state, generation });
  }, CHAINED_COMMANDS_MS);

  test.each([
    ['update', 'own withdrawal mark'],
    ['update', 'repository tombstone'],
    ['first init', 'own withdrawal mark'],
    ['first init', 'repository tombstone'],
  ] as const)('%s refuses a generation whose withdrawal (%s) appears just before it reads the manifest', (command, kind) => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const baseDir = path.join(f.bases, generation);
    const manifest = path.join(baseDir, 'manifest.json');
    const marks = withdrawalMarks(f, generation, kind);
    const receipt = path.join(f.tmp, 'mark-receipt.json');
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const update = command === 'update';
    if (update) advance(f.source);
    // With the generation leased, a writer marks it at the last instant it can before the command reads the manifest:
    // as the command opens the repository fetch lock for that read, or else at the read itself.
    const result = f.run(update ? ['base', 'update', '--repo', repo, '--parent', generation] : ['init', '--yes'], {
      CODEGRAPH_TRACE_PARSE: trace,
      ...faults({ BASE_TEST_MARK_AT: {
        at: { type: 'read', path: manifest }, lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), marks, receipt,
        count: [{ step: 'manifest', at: { type: 'read', path: manifest } }, { step: 'attached', at: { type: 'attached', path: baseDir } }],
      } }),
    }, update ? f.tmp : f.source);
    expect(readJson(receipt)).toEqual({
      at: 'fetch-lock', leaseHeld: true, fetchLockFree: true, marked: marks.length, counts: { manifest: 0, attached: 0 },
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toMatch(new RegExp(`base-withdrawn\\b[\\s\\S]*${generation} was withdrawn`));
    expect(fs.readFileSync(trace, 'utf8')).toBe('');
    expect(fs.readdirSync(f.bases)).toEqual([generation]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(generation);
    if (update) expect(result.stdout).toBe('');
    else {
      // A refused first init creates no checkout index directory.
      expect(fs.existsSync(path.join(f.source, '.codegraph'))).toBe(false);
      expect(fs.existsSync(registrationFilename(f, f.source))).toBe(false);
    }
  }, CHAINED_COMMANDS_MS);

  test.each(['update', 'first init'] as const)('%s holds the repository fetch lock while it reads the manifest', command => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const baseDir = path.join(f.bases, generation);
    const receipt = path.join(f.tmp, 'fetch-lock-probe.json');
    const update = command === 'update';
    if (update) advance(f.source);
    // An independent writer tries the lock without waiting as the command reads the manifest, and must find it busy.
    const result = f.run(update ? ['base', 'update', '--repo', repo, '--parent', generation] : ['init', '--yes'], faults({
      BASE_TEST_FETCH_LOCK_PROBE: {
        lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), receipt,
        steps: [{ step: 'manifest', at: { type: 'read', path: path.join(baseDir, 'manifest.json') } }],
      },
    }), update ? f.tmp : f.source);
    succeeded(result);
    expect(readJson(receipt)).toEqual([{ step: 'manifest', leaseHeld: true, fetchLockFree: false }]);
  }, CHAINED_COMMANDS_MS);

  test.each([
    ['update', 'withdrawn and collected'],
    ['update', 'removed without a mark'],
    ['first init', 'withdrawn and collected'],
    ['first init', 'removed without a mark'],
  ] as const)('%s reports a selected generation %s before it takes the lease truthfully', (command, race) => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const baseDir = path.join(f.bases, generation);
    const tombstone = path.join(f.repoDir, 'withdrawn', generation);
    const receipt = path.join(f.tmp, 'mark-receipt.json');
    const attachments = path.join(f.tmp, 'attachments.log');
    fs.writeFileSync(attachments, '');
    const update = command === 'update';
    if (update) advance(f.source);
    const withdrawn = race === 'withdrawn and collected';
    // After the command's first check, as it opens the generation lease: a writer marks the generation and the real
    // gc collects it, or the generation directory goes away with no mark.
    const result = f.run(update ? ['base', 'update', '--repo', repo, '--parent', generation] : ['init', '--yes'], faults({
      BASE_TEST_ATTACH_REPORT: attachments, BASE_TEST_ATTACH_MATCH: baseDir,
      BASE_TEST_MARK_AT: {
        at: { type: 'open', path: path.join(baseDir, 'lease') }, operationOnly: true, fetchLock: path.join(f.repoDir, 'fetch.lock'),
        marks: withdrawn ? [path.join(baseDir, 'withdrawn')] : [], receipt,
        ...(withdrawn ? { collect: { repo, baseDir, tombstone } } : { remove: baseDir }),
      },
    }), update ? f.tmp : f.source);
    expect(readJson(receipt)).toMatchObject({
      at: 'operation', fetchLockFree: true, marked: withdrawn ? 1 : 0, ...(withdrawn ? { collected: 0, tombstone: true, retained: false } : {}),
    });
    expect(fs.existsSync(baseDir)).toBe(false);
    expect(fs.existsSync(tombstone)).toBe(withdrawn);
    expect(fs.readFileSync(attachments, 'utf8')).toBe('');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    if (withdrawn) expect(result.stdout + result.stderr).toMatch(new RegExp(`base-withdrawn\\b[\\s\\S]*${generation} was withdrawn`));
    else expect(result.stdout + result.stderr).not.toContain('base-withdrawn');
  }, CHAINED_COMMANDS_MS);

  test.each([
    ['own withdrawal mark', 'before it attaches the base'],
    ['both withdrawal marks', 'before it attaches the base'],
    ['own withdrawal mark', 'before it installs the overlay'],
    ['both withdrawal marks', 'before it installs the overlay'],
  ] as const)('first init refuses a generation whose %s appears just %s', (kind, when) => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const baseDir = path.join(f.bases, generation);
    const marks = withdrawalMarks(f, generation, kind);
    const overlay = overlayFile(f.source);
    const receipt = path.join(f.tmp, 'mark-receipt.json');
    const attachments = path.join(f.tmp, 'attachments.log');
    fs.writeFileSync(attachments, '');
    const beforeAttach = when === 'before it attaches the base';
    // With init holding the generation lease, a writer marks the generation at the last instant it can: once init has
    // read the manifest, before its SQLite attachment of the base; or, once init has attached it, before it installs
    // the overlay. It marks as init opens the repository fetch lock for that step, or else at the step itself.
    const result = f.run(['init', '--yes'], faults({
      BASE_TEST_ATTACH_REPORT: attachments, BASE_TEST_ATTACH_MATCH: baseDir,
      BASE_TEST_MARK_AT: {
        after: beforeAttach ? { type: 'read', path: path.join(baseDir, 'manifest.json') } : { type: 'attached', path: baseDir },
        at: beforeAttach ? { type: 'attach', path: baseDir } : { type: 'rename', path: overlay },
        lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), marks, receipt,
        count: [{ step: 'attached', at: { type: 'attached', path: baseDir } }, { step: 'install', at: { type: 'rename', path: overlay } }],
      },
    }), f.source);
    expect(readJson(receipt)).toEqual({
      at: 'fetch-lock', leaseHeld: true, fetchLockFree: true, marked: marks.length, counts: { attached: 0, install: 0 },
    });
    for (const mark of marks) expect(fs.statSync(mark).size).toBe(0);
    // Refused before attaching the marked base, or after a real attachment and before publishing anything.
    expect(fs.readFileSync(attachments, 'utf8').split('\n').filter(Boolean)).toHaveLength(beforeAttach ? 0 : 1);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toMatch(new RegExp(`base-withdrawn\\b[\\s\\S]*${generation}`));
    expect(result.stdout + result.stderr).not.toContain('Ready on shared base');
    expect(fs.existsSync(overlay)).toBe(false);
    expect(stagingDirectories(path.dirname(overlay), '.overlay-')).toEqual([]);
    expect(fs.existsSync(registrationFilename(f, f.source))).toBe(false);
    const status = f.run(['status', '--json'], {}, f.source);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
  }, CHAINED_COMMANDS_MS);

  test('first init holds the repository fetch lock across its manifest read, base attachment, overlay install and registration', () => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    const baseDir = path.join(f.bases, generation);
    const overlay = overlayFile(f.source);
    const receipt = path.join(f.tmp, 'fetch-lock-probe.json');
    // An independent writer tries the lock without waiting at each actual operation, and must find it busy.
    const result = f.run(['init', '--yes'], faults({
      BASE_TEST_FETCH_LOCK_PROBE: {
        lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), receipt, steps: [
          { step: 'manifest', at: { type: 'read', path: path.join(baseDir, 'manifest.json') } },
          { step: 'attachment', at: { type: 'attach', path: baseDir } },
          { step: 'install', at: { type: 'rename', path: overlay } },
          { step: 'registration', at: { type: 'rename', path: registrationFilename(f, f.source) } },
        ],
      },
    }), f.source);
    succeeded(result);
    expect(result.stdout + result.stderr).toContain(`Ready on shared base ${generation}`);
    expect(readJson(receipt)).toEqual(['manifest', 'attachment', 'install', 'registration'].map(step => ({
      step, leaseHeld: true, fetchLockFree: false,
    })));
    expect(fs.existsSync(overlay)).toBe(true);
    expect(readJson(registrationFilename(f, f.source))).toMatchObject({ generation });
    expect(fs.existsSync(path.join(f.repoDir, 'withdrawn'))).toBe(false);
    expect(fs.existsSync(path.join(baseDir, 'withdrawn'))).toBe(false);
  }, CHAINED_COMMANDS_MS);

  test.each(readers.flatMap(reader => (['own withdrawal mark', 'both withdrawal marks'] as const).map(kind => [reader, kind] as const)))(
    '%s refuses a generation whose %s appears just before it attaches the base', (reader, kind) => {
      const f = fixture();
      const { generation, baseDir, args, cwd, after } = readerCase(f, reader);
      const marks = withdrawalMarks(f, generation, kind);
      const receipt = path.join(f.tmp, 'mark-receipt.json');
      const trace = path.join(f.tmp, 'parse.log');
      fs.writeFileSync(trace, '');
      const registration = registrationFilename(f, f.source);
      const savedRegistration = fs.existsSync(registration) ? fs.readFileSync(registration, 'utf8') : null;
      const overlay = overlayFile(f.source);
      const savedRows = fs.existsSync(overlay) ? overlayRows(overlay) : null;
      // With the generation leased, a writer marks it at the last instant it can before the command's SQLite
      // attachment of the base: as the command opens the repository fetch lock for it, or else at the attachment.
      const result = f.run(args, {
        CODEGRAPH_TRACE_PARSE: trace,
        ...faults({ BASE_TEST_MARK_AT: {
          after, at: { type: 'attach', path: baseDir }, lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'),
          marks, receipt, count: [{ step: 'attached', at: { type: 'attached', path: baseDir } }],
        } }),
      }, cwd);
      expect(readJson(receipt)).toEqual({
        at: 'fetch-lock', leaseHeld: true, fetchLockFree: true, marked: marks.length, counts: { attached: 0 },
      });
      const output = result.stdout + result.stderr;
      if (reader === 'status') {
        succeeded(result);
        expect(JSON.parse(result.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
      } else {
        expect(result.status, output).toBe(1);
        expect(output).toMatch(new RegExp(`base-withdrawn\\b[\\s\\S]*${generation}`));
      }
      if (reader === 'query' || reader === 'update parent') expect(result.stdout).toBe('');
      expect(output).not.toMatch(/Ready on shared base|Up to date on shared base/);
      expect(fs.readFileSync(trace, 'utf8')).toBe('');
      expect(fs.existsSync(registration) ? fs.readFileSync(registration, 'utf8') : null).toBe(savedRegistration);
      expect(fs.existsSync(overlay) ? overlayRows(overlay) : null).toBe(savedRows);
      expect(stagingDirectories(path.dirname(overlay), '.overlay-')).toEqual([]);
      expect(fs.readdirSync(f.bases)).toEqual([generation]);
      expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(generation);
    }, CHAINED_COMMANDS_MS);

  test.each(readers)('%s attaches the base and registers only while it holds the repository fetch lock', reader => {
    const f = fixture();
    const { baseDir, args, cwd } = readerCase(f, reader);
    const receipt = path.join(f.tmp, 'fetch-lock-probe.json');
    // An independent writer tries the lock without waiting at each SQLite attachment of the base and at the
    // registration's rename, and must find it busy every time.
    const result = f.run(args, faults({
      BASE_TEST_FETCH_LOCK_PROBE: {
        lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), receipt, steps: [
          { step: 'attachment', at: { type: 'attach', path: baseDir } },
          { step: 'registration', at: { type: 'rename', path: registrationFilename(f, f.source) } },
        ],
      },
    }), cwd);
    succeeded(result);
    const observed: { step: string }[] = readJson(receipt);
    expect([...new Set(observed.map(({ step }) => step))]).toEqual(reader === 'update parent' ? ['attachment'] : ['attachment', 'registration']);
    expect(observed).toEqual(observed.map(({ step }) => ({ step, leaseHeld: true, fetchLockFree: false })));
  }, CHAINED_COMMANDS_MS);

  test.each(['own withdrawal mark', 'both withdrawal marks'] as const)(
    'status keeps the registration and refuses Ready when a %s appears after it attached the base', kind => {
      const f = fixture();
      const { generation } = legacyBuild(f);
      succeeded(f.run(['init', '--yes'], {}, f.source));
      const baseDir = path.join(f.bases, generation);
      const tombstone = path.join(f.repoDir, 'withdrawn', generation);
      register(f, f.source, generation, Date.now() - 8 * dayMs);
      const registration = registrationFilename(f, f.source);
      const saved = fs.readFileSync(registration, 'utf8');
      const marks = withdrawalMarks(f, generation, kind);
      const receipt = path.join(f.tmp, 'mark-receipt.json');
      // Once status has attached the base, a writer marks the generation as status opens the repository fetch lock
      // to refresh the registration, or else at the registration's rename. The real gc then runs while status holds
      // the lease.
      const status = f.run(['status', '--json'], faults({
        BASE_TEST_MARK_AT: {
          after: { type: 'attached', path: baseDir }, at: { type: 'rename', path: registration },
          lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), marks, receipt,
          collect: { repo, baseDir, tombstone }, count: [{ step: 'registration', at: { type: 'rename', path: registration } }],
        },
      }), f.source);
      expect(readJson(receipt)).toMatchObject({
        at: 'fetch-lock', leaseHeld: true, fetchLockFree: true, marked: marks.length,
        collected: 0, retained: true, tombstone: kind === 'both withdrawal marks', counts: { registration: 0 },
      });
      succeeded(status);
      expect(JSON.parse(status.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
      expect(fs.readFileSync(registration, 'utf8')).toBe(saved);
      succeeded(f.run(['base', 'gc', '--repo', repo]));
      expect(fs.existsSync(baseDir)).toBe(false);
      expect(fs.existsSync(tombstone)).toBe(true);
      const after = f.run(['status', '--json'], {}, f.source);
      succeeded(after);
      expect(JSON.parse(after.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
    }, CHAINED_COMMANDS_MS);

  test('gc skips a withdrawn generation that a reader holds while the reader waits for the repository fetch lock, and collects it after', () => {
    const f = fixture();
    const { generation } = legacyBuild(f);
    succeeded(f.run(['init', '--yes'], {}, f.source));
    const baseDir = path.join(f.bases, generation);
    const tombstone = path.join(f.repoDir, 'withdrawn', generation);
    const receipt = path.join(f.tmp, 'mark-receipt.json');
    // Holding the lease, status is about to take the repository fetch lock to attach the base. First a writer marks
    // the generation under that lock, then the real gc takes the lock and tries the lease; status waits for both.
    // A gc that waited for the lease would wait for status, which waits for gc, until the gc times out.
    const status = f.run(['status', '--json'], faults({
      BASE_TEST_MARK_AT: {
        at: { type: 'attach', path: baseDir }, lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'),
        marks: [path.join(baseDir, 'withdrawn')], receipt, collect: { repo, baseDir, tombstone },
        count: [{ step: 'attached', at: { type: 'attached', path: baseDir } }],
      },
    }), f.source);
    const observed = readJson(receipt);
    expect(observed).toMatchObject({
      at: 'fetch-lock', leaseHeld: true, fetchLockFree: true, marked: 1, collected: 0, tombstone: false, retained: true, counts: { attached: 0 },
    });
    expect(observed.collectMs).toBeLessThan(15_000);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
    succeeded(f.run(['base', 'gc', '--repo', repo]));
    expect(fs.existsSync(baseDir)).toBe(false);
    expect(fs.statSync(tombstone).size).toBe(0);
    const after = f.run(['status', '--json'], {}, f.source);
    succeeded(after);
    expect(JSON.parse(after.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
  }, CHAINED_COMMANDS_MS);

  test.each([
    ['build', 'repository tombstone', 'the new generation'],
    ['update', 'own withdrawal mark', 'the parent'],
    ['update', 'repository tombstone', 'the parent'],
  ] as const)('%s publishes nothing when a withdrawal (%s) of %s appears just before it installs the generation', (command, kind, target) => {
    const f = fixture();
    const parent = legacyBuild(f).generation;
    advance(f.source);
    const child = generationId;
    const marks = withdrawalMarks(f, target === 'the parent' ? parent : child, kind);
    const receipt = path.join(f.tmp, 'mark-receipt.json');
    const trace = path.join(f.tmp, 'parse.log');
    fs.writeFileSync(trace, '');
    const update = command === 'update';
    const parentDir = path.join(f.bases, parent);
    // A writer marks at the last instant it can before installation: as the command opens the repository fetch lock
    // to install, or else as it renames the generation into place. An update arms once it has attached its parent.
    const result = f.run(update
      ? ['base', 'update', '--repo', repo, '--parent', parent, '--generation', child]
      : ['base', 'build', '--repo', repo, '--generation', child], {
      CODEGRAPH_TRACE_PARSE: trace,
      ...faults({ BASE_TEST_MARK_AT: {
        ...(update ? { after: { type: 'attached', path: parentDir } } : {}),
        at: { type: 'rename', path: path.join(f.bases, child) }, fetchLock: path.join(f.repoDir, 'fetch.lock'), marks, receipt,
        count: [{ step: 'install', at: { type: 'rename', path: path.join(f.bases, child) } }, { step: 'newest', at: { type: 'rename', path: f.newest } }],
      } }),
    });
    expect(readJson(receipt)).toEqual({ at: 'fetch-lock', fetchLockFree: true, marked: marks.length, counts: { install: 0, newest: 0 } });
    // An update attached its parent and parsed only its differences before installation refused it.
    const parsed = fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).sort();
    expect(parsed).toEqual(update ? ['added.ts', 'barrel.ts'] : expect.arrayContaining(['caller.ts', 'second.ts']));
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(new RegExp(`base-withdrawn: (?:Parent base|Base) ${target === 'the parent' ? parent : child} was withdrawn`));
    expect(fs.readdirSync(f.bases)).toEqual([parent]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(parent);
  }, CHAINED_COMMANDS_MS);

  test.each(['build', 'update'] as const)('%s installs the generation and advances newest only while it holds the repository fetch lock', command => {
    const f = fixture();
    const parent = legacyBuild(f).generation;
    advance(f.source);
    const child = generationId;
    const receipt = path.join(f.tmp, 'fetch-lock-probe.json');
    // An independent writer tries the lock without waiting at both renames, and must find it busy at each.
    const result = f.run(command === 'update'
      ? ['base', 'update', '--repo', repo, '--parent', parent, '--generation', child]
      : ['base', 'build', '--repo', repo, '--generation', child], faults({
      BASE_TEST_FETCH_LOCK_PROBE: {
        fetchLock: path.join(f.repoDir, 'fetch.lock'), receipt, steps: [
          { step: 'generation', at: { type: 'rename', path: path.join(f.bases, child) } },
          { step: 'newest', at: { type: 'rename', path: f.newest } },
        ],
      },
    }));
    succeeded(result);
    expect(readJson(receipt)).toEqual([{ step: 'generation', fetchLockFree: false }, { step: 'newest', fetchLockFree: false }]);
    expect(fs.readFileSync(f.newest, 'utf8').trim()).toBe(child);
  }, CHAINED_COMMANDS_MS);

  test.each(overlayRoutes)('%s publishes nothing for a generation withdrawn just before it publishes', route => {
    const f = fixture();
    const { generation, args, window, publication } = routeCase(f, route);
    const overlay = overlayFile(f.source);
    const baseDir = path.join(f.bases, generation);
    const registration = registrationFilename(f, f.source);
    const savedRows = overlayRows(overlay);
    const savedRegistration = fs.readFileSync(registration, 'utf8');
    const receipt = path.join(f.tmp, 'mark-receipt.json');
    // Once the command reports its last step before publication, a writer marks the generation as the command opens
    // the repository fetch lock, or else at the publication itself.
    const result = f.run(args, faults({
      BASE_TEST_MARK_AT: {
        after: { type: 'window', path: window }, at: publication,
        lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), marks: [path.join(baseDir, 'withdrawn')], receipt,
        count: [{ step: 'publication', at: publication }, { step: 'registration', at: { type: 'rename', path: registration } }],
      },
    }), f.source);
    expect(readJson(receipt)).toEqual({
      at: 'fetch-lock', leaseHeld: true, fetchLockFree: true, marked: 1, counts: { publication: 0, registration: 0 },
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toMatch(new RegExp(`base-withdrawn\\b[\\s\\S]*${generation}`));
    expect(result.stdout + result.stderr).not.toMatch(/Ready on shared base|Up to date on shared base/);
    expect(overlayRows(overlay)).toBe(savedRows);
    expect(fs.readFileSync(registration, 'utf8')).toBe(savedRegistration);
    expect(stagingDirectories(path.dirname(overlay), '.overlay-')).toEqual([]);
    const status = f.run(['status', '--json'], {}, f.source);
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
  }, CHAINED_COMMANDS_MS);

  test.each(overlayRoutes)('%s publishes and registers only while it holds the repository fetch lock', route => {
    const f = fixture();
    const { generation, args, publication } = routeCase(f, route);
    const receipt = path.join(f.tmp, 'fetch-lock-probe.json');
    const baseDir = path.join(f.bases, generation);
    // An independent writer tries the lock without waiting at each SQLite attachment of the base, at the
    // publication and at the registration's rename, and must find it busy every time.
    const result = f.run(args, faults({
      BASE_TEST_FETCH_LOCK_PROBE: {
        lease: path.join(baseDir, 'lease'), fetchLock: path.join(f.repoDir, 'fetch.lock'), receipt, steps: [
          { step: 'attachment', at: { type: 'attach', path: baseDir } },
          { step: 'publication', at: publication },
          { step: 'registration', at: { type: 'rename', path: registrationFilename(f, f.source) } },
        ],
      },
    }), f.source);
    succeeded(result);
    const observed: { step: string }[] = readJson(receipt);
    expect(observed.filter(({ step }) => step !== 'attachment').map(({ step }) => step)).toEqual(['publication', 'registration']);
    expect(observed.filter(({ step }) => step === 'attachment').length).toBeGreaterThan(0);
    expect(observed).toEqual(observed.map(({ step }) => ({ step, leaseHeld: true, fetchLockFree: false })));
  }, CHAINED_COMMANDS_MS);

  test('a failed overlay replacement releases the withdrawal writers\' repository fetch lock', () => {
    const f = fixture();
    const { args } = routeCase(f, 'private-swap rename');
    const overlay = overlayFile(f.source);
    const receipt = path.join(f.tmp, 'failure-receipt.json');
    const failed = f.run(args, faults({
      BASE_TEST_FAIL_AT: { at: { type: 'rename', path: overlay }, fetchLock: path.join(f.repoDir, 'fetch.lock'), receipt },
    }), f.source);
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    expect(failed.stdout + failed.stderr).toContain('EIO: injected failure');
    // At exit, before the process closes its descriptors, an independent writer can take the lock.
    expect(readJson(receipt)).toEqual({ failed: true, fetchLockFree: true });
    succeeded(f.run(args, {}, f.source));
  }, CHAINED_COMMANDS_MS);

  test('a managed store orders init and status with withdrawal writers on the repository fetch lock beside its configuration', () => {
    const f = fixture();
    const config = path.join(f.storeRoot, 'shared.json');
    fs.mkdirSync(f.repoDir, { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ store: f.store }));
    const managed = { CODEGRAPH_SHARED_CONFIG: config, CODEGRAPH_SHARED_DIR: f.store };
    succeeded(f.run(['base', 'build', '--repo', repo], managed));
    const generation = fs.readFileSync(f.newest, 'utf8').trim();
    const baseDir = path.join(f.bases, generation);
    const fetchLock = path.join(f.storeRoot, repo, 'fetch.lock');
    expect(fs.existsSync(fetchLock)).toBe(true);
    expect(fs.existsSync(path.join(f.repoDir, 'fetch.lock'))).toBe(false);
    const probe = path.join(f.tmp, 'fetch-lock-probe.json');
    succeeded(f.run(['init', '--yes'], { ...managed, ...faults({
      BASE_TEST_FETCH_LOCK_PROBE: { lease: path.join(baseDir, 'lease'), fetchLock, receipt: probe, steps: [
        { step: 'attachment', at: { type: 'attach', path: baseDir } },
        { step: 'install', at: { type: 'rename', path: overlayFile(f.source) } },
        { step: 'registration', at: { type: 'rename', path: registrationFilename(f, f.source) } },
      ] },
    }) }, f.source));
    expect(readJson(probe)).toEqual(['attachment', 'install', 'registration'].map(step => ({ step, leaseHeld: true, fetchLockFree: false })));
    expect(fs.existsSync(path.join(f.repoDir, 'fetch.lock'))).toBe(false);
    const receipt = path.join(f.tmp, 'mark-receipt.json');
    const status = f.run(['status', '--json'], { ...managed, ...faults({
      BASE_TEST_MARK_AT: {
        at: { type: 'attach', path: baseDir }, lease: path.join(baseDir, 'lease'), fetchLock, marks: [path.join(baseDir, 'withdrawn')], receipt,
        count: [{ step: 'attached', at: { type: 'attached', path: baseDir } }],
      },
    }) }, f.source);
    expect(readJson(receipt)).toEqual({ at: 'fetch-lock', leaseHeld: true, fetchLockFree: true, marked: 1, counts: { attached: 0 } });
    succeeded(status);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: 'base-withdrawn', generation });
  }, CHAINED_COMMANDS_MS);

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
    ['own withdrawal mark', 'at-staging'],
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
    // at-staging: the mark appears as the update, holding its parent, stages the child, before it attaches the parent.
    const result = f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
      CODEGRAPH_TRACE_PARSE: trace,
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      BASE_TEST_ATTACH_REPORT: attachments, BASE_TEST_ATTACH_MATCH: parentDir,
      ...(when === 'at-lease' ? { BASE_TEST_LEASE_MARK: JSON.stringify(writer) } : {}),
      ...(when === 'after-recheck' ? { BASE_TEST_RECHECK_MARK: JSON.stringify(writer) } : {}),
      ...(when === 'at-staging' ? { BASE_TEST_BASES: f.bases, BASE_TEST_STAGE_MARK: mark } : {}),
    });
    expect(fs.statSync(mark).size).toBe(0);
    // Refused before it attached or parsed anything. A mark after the attachment is refused at installation, in
    // 'update publishes nothing when a withdrawal ... appears just before it installs the generation'.
    expect(fs.readFileSync(attachments, 'utf8').split('\n').filter(Boolean)).toHaveLength(0);
    expect(fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean)).toEqual([]);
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

// Plan t3s: `base update` resolves only its changed scope. Every expected file
// list below is written from the fixture's text, and each update is compared
// with a fresh full build of the same commit on its edge rows.
const unrelatedFile = { 'unrelated.ts': 'function isolated() {}\nexport function reader() { isolated(); }\n' };
const provider = 'function leaf() {}\nfunction twig() {}\nexport function oldName() { leaf(); }\n';
const providerReader = "import { oldName } from './provider';\nexport function read() { oldName(); }\n";
const hierarchyBase = 'export class Base {\n  greet() { return 1; }\n}\n';
const hierarchyDerived = "import { Base } from './base';\nimport { Other } from './other';\nexport class Derived extends Base {}\nexport const keep = Other;\n";
const hierarchyUser = "import { Derived } from './derived';\nexport function use() { return new Derived().greet(); }\n";
const aliasMap = (directory: string) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': [`${directory}/*`] } } });
const aliasTree = {
  'tsconfig.json': aliasMap('lib1'),
  'lib1/u.ts': 'export function foo() { return 1; }\n',
  'lib2/u.ts': 'export function foo() { return 2; }\n',
  'c.ts': "import { foo } from '@lib/u';\nexport function bar() { return foo(); }\n",
  'independent.go': 'package independent\nfunc main() { helper() }\nfunc helper() {}\n',
};
const firstSide = "import { helper } from './b';\nexport function foo() { helper(); }\n";
const secondSide = "import { foo } from './a';\nexport function helper() { foo(); }\n";
const dartReaders = {
  'pubspec.yaml': 'name: app1\n',
  'lib/a.dart': 'void foo() {}\n',
  'lib/b.dart': "import 'package:app1/a.dart';\nvoid bar() { foo(); }\n",
  'lib/c.dart': "import 'package:app1/a.dart';\nvoid baz() { foo(); }\n",
  'lib/d.dart': 'void qux() { quux(); }\nvoid quux() {}\n',
};

interface ScopeRecord {
  filesChanged: string[];
  resolutionInputs: Array<{ path: string; files: string[] }>;
  expectedFiles: string[];
  resolvedFiles: string[];
  inScopeFileCount: number;
  referenceFileCount: number;
  wholeProjectReason?: 'expected-scope-covers-project' | 'resolution-input-forces-project';
  forcingInputs?: string[];
}

/** Make the parent's sealed read statistics stale, and show the comparison catches it. */
function staleStatistics(database: string): void {
  expect(readValue(database, readStatistics)).toEqual(readValue(database, countStatisticsFromGraph));
  fs.chmodSync(database, 0o600);
  const stale = new DatabaseSync(database);
  try {
    expect(stale.prepare('UPDATE shared_file_edge_totals SET edge_count = edge_count + 7').run().changes).toBeGreaterThan(0);
    expect(stale.prepare('UPDATE shared_node_fts_tokens SET tokens = tokens + 5').run().changes).toBeGreaterThan(0);
  } finally { stale.close(); }
  fs.chmodSync(database, 0o400);
  expect(readValue(database, readStatistics)).not.toEqual(readValue(database, countStatisticsFromGraph));
}

/** The distinct paths of a complete resolve trace; a trace without its final line, or whose final line has no newline, fails. */
function resolvedPaths(trace: string): string[] {
  const text = fs.readFileSync(trace, 'utf8');
  expect(text.endsWith('\n'), JSON.stringify(text)).toBe(true);
  const lines = text.slice(0, -1).split('\n');
  const completion = lines.pop();
  const paths = [...new Set(lines)].sort();
  expect(lines).toHaveLength(paths.length);
  expect(completion).toBe(`#complete ${paths.length}`);
  return paths;
}

interface ScopedUpdate {
  f: Fixture;
  parent: BaseManifest;
  updated: BaseManifest & { resolutionScope?: ScopeRecord };
  fresh: { manifest: BaseManifest; database: string };
  resolved: string[];
  parsed: string[];
}

function scopedUpdate(before: Record<string, string>, change: Record<string, string | null>): ScopedUpdate {
  const f = fixture(before);
  const parent = legacyBuild(f);
  staleStatistics(f.database(parent.generation));
  writeFiles(f.source, change);
  const target = commit(f.source, 'Change the scoped fixture');
  const trace = path.join(f.tmp, 'resolved-files.log');
  const parseTrace = path.join(f.tmp, 'parsed-files.log');
  fs.writeFileSync(parseTrace, '');
  const updated = manifestLine(f.run(['base', 'update', '--repo', repo, '--parent', parent.generation], {
    CODEGRAPH_TRACE_RESOLVE: trace, CODEGRAPH_TRACE_PARSE: parseTrace,
  }));
  const fresh = freshTarget(f, target);
  const parsed = fs.readFileSync(parseTrace, 'utf8').split('\n').filter(line => line !== '').sort();
  return { f, parent, updated, fresh, resolved: resolvedPaths(trace), parsed };
}

/** Edge rows first: control (b) must fail the unchanged importer here, not on the record. */
function expectFreshGraph({ f, updated, fresh }: ScopedUpdate): void {
  const freshRows = readValue(fresh.database, graphRows);
  expect(freshRows.edges.length).toBeGreaterThan(0);
  expect(readValue(f.database(updated.generation), graphRows)).toEqual(freshRows);
  // Ruling 184b: both summary tables equal a fresh full build's, from a parent with stale totals.
  const statistics = readValue(f.database(updated.generation), readStatistics);
  expect(statistics).toEqual(readValue(fresh.database, readStatistics));
  expect(statistics).toEqual(readValue(f.database(updated.generation), countStatisticsFromGraph));
}

function freshFileCount(fresh: { database: string }): number {
  return readValue(fresh.database, db => Number(db.prepare('SELECT count(*) AS count FROM files').get()?.count));
}

// `references`: the target's files that hold a reference (lib1/u.ts and lib2/u.ts, __init__.py and tools.py hold none).
const scopeFixtures: Array<{ name: string; before: Record<string, string>; change: Record<string, string | null>;
  expected: string[]; inScope: number; references: number; inputs?: Array<{ path: string; files: string[] }> }> = [
  {
    name: 'one changed file whose declarations no other file reads',
    before: { ...unrelatedFile, 'local.ts': 'function one() {}\nfunction two() {}\nexport function start() { one(); }\n' },
    change: { 'local.ts': 'function one() {}\nfunction two() {}\nexport function start() { two(); }\n' },
    expected: ['local.ts'], inScope: 2, references: 2,
  }, {
    name: 'a renamed declaration and its reader',
    before: { ...unrelatedFile, 'provider.ts': provider, 'reader.ts': providerReader },
    change: { 'provider.ts': provider.replace('oldName', 'newName') },
    expected: ['provider.ts', 'reader.ts'], inScope: 3, references: 3,
  }, {
    name: 'a deleted file and its former reader',
    before: { ...unrelatedFile, 'provider.ts': provider, 'reader.ts': providerReader },
    change: { 'provider.ts': null },
    expected: ['reader.ts'], inScope: 2, references: 2,
  }, {
    name: 'a retained Python importer of an added module',
    before: { ...unrelatedFile, 'main.py': 'import helpers.tools\n\ndef main():\n    helpers.tools.tool()\n', 'helpers/__init__.py': '' },
    change: { 'helpers/tools.py': 'def tool():\n    return 1\n' },
    expected: ['main.py'], inScope: 4, references: 2,
  }, {
    name: 'the unchanged importer of a changed path alias',
    before: aliasTree,
    change: { 'tsconfig.json': aliasMap('lib2') },
    expected: ['c.ts'], inScope: 4, references: 2, inputs: [{ path: 'tsconfig.json', files: ['c.ts'] }],
  },
];

// Each case runs three CLI builds: the parent, the update and the fresh oracle.
const SCOPED_TIMEOUT = 180_000;

describe.runIf(process.platform === 'linux')('scoped resolution in base update', () => {
  test.each(scopeFixtures)('resolves exactly the affected files: $name', ({ before, change, expected, inScope, references, inputs }) => {
    const run = scopedUpdate(before, change);
    expectFreshGraph(run);
    if (inputs) {
      expect(readValue(run.f.database(run.parent.generation), db => calleesNamed(db, 'bar', 'foo'))).toEqual([{ path: 'lib1/u.ts' }]);
      expect(readValue(run.f.database(run.updated.generation), db => calleesNamed(db, 'bar', 'foo'))).toEqual([{ path: 'lib2/u.ts' }]);
    }
    expect(run.resolved).toEqual(expected);
    expect(freshFileCount(run.fresh)).toBe(inScope);
    expect(run.updated.resolutionScope).toEqual({
      filesChanged: Object.keys(change).sort(), resolutionInputs: inputs ?? [],
      expectedFiles: expected, resolvedFiles: expected, inScopeFileCount: inScope, referenceFileCount: references,
    });
  }, SCOPED_TIMEOUT);

  // Section 6's hierarchy kinds (`extends`, `supertype`, `supertype-name`, `hierarchy-visibility`):
  // user.ts reaches greet only through Derived's supertype, in a file it does not import.
  test.each([
    { name: 'a renamed superclass member', change: { 'base.ts': hierarchyBase.replace('greet', 'wave') }, callee: [] },
    { name: 'a changed extends clause', change: { 'derived.ts': hierarchyDerived.replace('extends Base', 'extends Other') },
      callee: [{ path: 'other.ts' }] },
  ])('re-resolves a reader that reaches the change only through a supertype: $name', ({ change, callee }) => {
    const run = scopedUpdate({
      ...unrelatedFile, 'base.ts': hierarchyBase, 'other.ts': hierarchyBase.replace('Base', 'Other').replace('1', '2'),
      'derived.ts': hierarchyDerived, 'user.ts': hierarchyUser,
    }, change);
    // The shape is live: the parent resolves greet to Base's member, and the change moves that answer.
    expect(readValue(run.f.database(run.parent.generation), db => calleesNamed(db, 'use', 'greet'))).toEqual([{ path: 'base.ts' }]);
    expect(readValue(run.fresh.database, db => calleesNamed(db, 'use', 'greet'))).toEqual(callee);
    expectFreshGraph(run);
    expect(run.resolved).toContain('user.ts');
    expect(run.resolved).not.toContain('unrelated.ts');
  }, SCOPED_TIMEOUT);

  test('a body-only edit selects no reader whose answer facts are unchanged (S-f)', () => {
    // The edit keeps every line and column of every declaration: only a call inside oldName changes.
    const run = scopedUpdate({ ...unrelatedFile, 'provider.ts': provider, 'reader.ts': providerReader },
      { 'provider.ts': provider.replace('{ leaf(); }', '{ twig(); }') });
    expectFreshGraph(run);
    // reader.ts reads oldName, whose answer facts are unchanged. Its reads keyed by provider.ts are
    // compared kinds (the path exists, the file's nodes) whose answers are unchanged; none is `source`.
    expect(readValue(run.f.database(run.parent.generation), db => db.prepare(`SELECT DISTINCT p.kind
      FROM resolution_dependency_posting p JOIN raw_unresolved_refs r ON r.id = p.producer
      WHERE r.file_path = 'reader.ts' AND p.key = 'provider.ts' ORDER BY p.kind`).all().map(row => String(row.kind))))
      .toEqual(['graph-file', 'path-exists']);
    expect(run.resolved).toEqual(['provider.ts']);
    expect(run.updated.resolutionScope?.expectedFiles).toEqual(['provider.ts']);
  }, SCOPED_TIMEOUT);

  test.each([
    {
      name: 'both files edited',
      change: { 'a.ts': firstSide.replace('foo()', 'foo(x?: number)'), 'b.ts': secondSide + '\n' }, moved: false,
    }, {
      // a.ts alone changes, but b.ts reads foo, whose declaration moves down a line and gains a parameter.
      name: 'one file edited whose declaration every other file reads',
      change: { 'a.ts': '\n' + firstSide.replace('foo()', 'foo(x?: number)') }, moved: true,
    },
  ])('records that the expected scope covers the project: $name', ({ change, moved }) => {
    const run = scopedUpdate({ 'a.ts': firstSide, 'b.ts': secondSide }, change);
    expectFreshGraph(run);
    const fooId = (database: string) => readValue(database, db =>
      String(db.prepare("SELECT id FROM nodes WHERE name = 'foo' AND kind = 'function'").get()?.id));
    const helperCallsFoo = (database: string) => readValue(database, db => db.prepare(`SELECT e.target FROM edges e
      JOIN nodes s ON s.id = e.source WHERE e.kind = 'calls' AND s.name = 'helper'`).all());
    const newFoo = fooId(run.fresh.database);
    // A node ID hashes its declaration's line: a reader left out keeps an edge to the old ID.
    if (moved) expect(newFoo).not.toBe(fooId(run.f.database(run.parent.generation)));
    expect(helperCallsFoo(run.f.database(run.updated.generation))).toEqual([{ target: newFoo }]);
    expect(run.resolved).toEqual(['a.ts', 'b.ts']);
    expect(run.updated.resolutionScope).toEqual({
      filesChanged: Object.keys(change).sort(), resolutionInputs: [],
      expectedFiles: ['a.ts', 'b.ts'], resolvedFiles: ['a.ts', 'b.ts'], inScopeFileCount: 2, referenceFileCount: 2,
      wholeProjectReason: 'expected-scope-covers-project',
    });
  }, SCOPED_TIMEOUT);

  test('records the changed input that forces the whole project when the engine cannot narrow it', () => {
    // A new composer.json changes framework detection (PHP), a read that no single reference owns.
    const run = scopedUpdate(aliasTree, { 'composer.json': '{"require":{}}\n' });
    expectFreshGraph(run);
    const referenceFiles = readValue(run.fresh.database, db => db.prepare(
      'SELECT DISTINCT file_path AS path FROM raw_unresolved_refs ORDER BY file_path').all().map(row => String(row.path)));
    expect(referenceFiles).toEqual(['c.ts', 'independent.go']);
    expect(run.resolved).toEqual(referenceFiles);
    expect(run.updated.resolutionScope).toEqual({
      filesChanged: ['composer.json'], resolutionInputs: [{ path: 'composer.json', files: referenceFiles }],
      expectedFiles: referenceFiles, resolvedFiles: referenceFiles,
      inScopeFileCount: freshFileCount(run.fresh), referenceFileCount: 2,
      wholeProjectReason: 'resolution-input-forces-project', forcingInputs: ['composer.json'],
    });
  }, SCOPED_TIMEOUT);

  test.each([
    { name: 'dart-two-readers', before: dartReaders },
    {
      // The first reader in source order fills the package memo and keeps its own failed outcome.
      name: 'dart-first-reader-unchanged',
      before: { ...dartReaders, 'lib/b.dart': "import 'package:app1/missing.dart';\nvoid bar() {}\n" },
    },
  ])('re-resolves both readers of a Dart package rename: $name', ({ before }) => {
    const run = scopedUpdate(before, { 'pubspec.yaml': 'name: app2\n' });
    expectFreshGraph(run);
    // R11: the parse trace names no path but the changed one.
    expect(run.parsed.filter(file => file !== 'pubspec.yaml')).toEqual([]);
    expect(run.resolved).toEqual(['lib/b.dart', 'lib/c.dart']);
    expect(run.updated.resolutionScope).toMatchObject({
      filesChanged: ['pubspec.yaml'], expectedFiles: ['lib/b.dart', 'lib/c.dart'],
      resolvedFiles: ['lib/b.dart', 'lib/c.dart'], inScopeFileCount: freshFileCount(run.fresh),
    });
    expect(run.updated.resolutionScope?.wholeProjectReason).toBeUndefined();
  }, SCOPED_TIMEOUT);

  test('resolves nothing when the only changed file holds no reference', () => {
    const run = scopedUpdate({ ...unrelatedFile, 'local.ts': 'export function start() { return 1; }\n' },
      { 'local.ts': 'export function start() { return 2; }\n' });
    expectFreshGraph(run);
    // local.ts holds no reference, so the scope is empty and nothing is resolved.
    expect(run.resolved).toEqual([]);
    expect(run.updated.resolutionScope).toEqual({
      filesChanged: ['local.ts'], resolutionInputs: [], expectedFiles: [], resolvedFiles: [], inScopeFileCount: 2,
      referenceFileCount: 1,
    });
  }, SCOPED_TIMEOUT);
});
