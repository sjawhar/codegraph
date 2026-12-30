import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CodeGraph, DatabaseConnection } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { holdLegacyDatabaseLock } from '../src/directory';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { holdLock } from '../src/shared/files';

const dist = path.resolve(__dirname, '../dist');
const cli = path.join(dist, 'bin/codegraph.js');
const repo = 'github.com/example/legacy-lock';
const symbol = 'walOnlySymbol';
const query = [cli, 'query', symbol, '--json'];
const temps: string[] = [];

interface Checkout {
  root: string;
  store: string;
  dbPath: string;
  lock: string;
  env: NodeJS.ProcessEnv;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface NodeRun {
  child: ChildProcess;
  done: Promise<RunResult>;
  output: () => string;
}

function checkout(indexName = '.codegraph'): Checkout {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-legacy-lock-')));
  temps.push(root);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', `https://${repo}.git`]);
  const config = path.join(root, 'shared.json');
  const store = path.join(root, 'store');
  fs.writeFileSync(config, JSON.stringify({ store, listRevision: 1, repositories: [] }));
  const dbPath = path.join(root, indexName, 'codegraph.db');
  DatabaseConnection.initialize(dbPath).close();
  // A pre-fork index has no advisory lock file.
  fs.rmSync(`${dbPath}.flock`, { force: true });
  return {
    root,
    store,
    dbPath,
    lock: `${dbPath}.flock`,
    env: {
      ...process.env,
      CODEGRAPH_SHARED_CONFIG: config,
      CODEGRAPH_BASES_IMAGE_LIST: path.join(root, 'missing-image-list.json'),
      CODEGRAPH_SHARED_DIR: '',
      CODEGRAPH_DIR: indexName,
      CODEGRAPH_TEST_HOLD_AFTER_OPEN: '',
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_WASM_RELAUNCHED: '1',
      NO_COLOR: '1',
    },
  };
}

function lockProbe(lock: string, mode: '-s' | '-x'): number | null {
  const result = spawnSync('flock', [mode, '-n', lock, 'true'], { encoding: 'utf8', timeout: 5_000 });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe('');
  return result.status;
}

// Model an independent pre-fork SQLite client, leaving first sidecar creation
// and the new reader's inode lease to the CLI under test.
function independentSqlitePath(dbPath: string): string {
  const uri = pathToFileURL(dbPath);
  uri.searchParams.set('vfs', 'unix');
  return uri.href;
}

function openWalWriter(dbPath: string) {
  const { db } = createDatabase(independentSqlitePath(dbPath));
  db.exec('PRAGMA wal_autocheckpoint = 0');
  db.prepare(`INSERT INTO nodes
    (id, kind, name, qualified_name, file_path, language, start_line, end_line,
     start_column, end_column, updated_at)
    VALUES (?, 'function', ?, ?, 'main.ts', 'typescript', 1, 1, 0, 32, 1)`)
    .run(symbol, symbol, symbol);
  return db;
}

function spawnNode(cwd: string, env: NodeJS.ProcessEnv, args: string[]): NodeRun {
  const child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, ...args], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 12_000, killSignal: 'SIGKILL',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const { promise, resolve } = Promise.withResolvers<RunResult>();
  child.once('error', error => { stderr += String(error); });
  child.once('close', code => resolve({ code, stdout, stderr }));
  return { child, done: promise, output: () => stdout + stderr };
}

interface SqliteEvent {
  connection: number;
  event: 'open' | 'prepare' | 'exec' | 'execute' | 'close';
  sql?: string;
}

function observeSqlite(root: string, dbPath: string) {
  const preload = path.join(root, 'observe-sqlite.cjs');
  const trace = path.join(root, 'sqlite.jsonl');
  fs.writeFileSync(preload, `
    const { appendFileSync, realpathSync } = require('node:fs');
    const { channel } = require('node:diagnostics_channel');
    const { fileURLToPath } = require('node:url');
    const sqlite = require('node:sqlite');
    const connections = new WeakMap();
    let sequence = 0;
    function record(db, event, sql) {
      const connection = connections.get(db);
      if (connection) appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ connection, event, sql }) + '\\n');
    }
    channel('sqlite.db.query').subscribe(({ database, sql }) => record(database, 'execute', sql));
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(filename, options) {
        super(filename, options);
        const file = String(filename);
        const opened = file.startsWith('file:') ? fileURLToPath(file) : file;
        if (opened === ${JSON.stringify(dbPath)} ||
            (opened.startsWith('/proc/self/fd/') && realpathSync.native(opened) === ${JSON.stringify(dbPath)})) {
          connections.set(this, ++sequence);
          record(this, 'open');
        }
      }
      prepare(sql, ...options) {
        const statement = super.prepare(sql, ...options);
        record(this, 'prepare', sql);
        return statement;
      }
      exec(sql) {
        super.exec(sql);
        record(this, 'exec', sql);
      }
      close() {
        super.close();
        record(this, 'close');
      }
    };
  `);
  return {
    preload,
    read: (): SqliteEvent[] => fs.readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)),
  };
}

function openPaths(pid: number): string[] {
  const dir = `/proc/${pid}/fd`;
  return fs.readdirSync(dir).flatMap(fd => {
    try { return [fs.readlinkSync(path.join(dir, fd))]; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  });
}

async function waitForFd(run: NodeRun, filename: string) {
  await vi.waitFor(() => {
    expect(run.child.exitCode, run.output()).toBeNull();
    expect(openPaths(run.child.pid!), run.output()).toContain(filename);
  }, { timeout: 6_000, interval: 15 });
}

function stubSources(fixture: Checkout): NodeJS.ProcessEnv {
  const bin = path.join(fixture.root, 'bin');
  fs.mkdirSync(bin);
  const newer = path.join(fixture.root, 'updated.json');
  fs.writeFileSync(newer, JSON.stringify({
    store: fixture.store, listRevision: 2, repositories: [{ repo, defaultBranch: 'main' }],
  }));
  fs.writeFileSync(path.join(bin, 'codegraph-bases'), `#!/bin/sh
[ "$1" = sources ] || exit 2
cp "$FIXTURE_SOURCES" "$CODEGRAPH_SHARED_CONFIG.tmp" && mv "$CODEGRAPH_SHARED_CONFIG.tmp" "$CODEGRAPH_SHARED_CONFIG"
`, { mode: 0o700 });
  return { ...fixture.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_SOURCES: newer };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const temp of temps.splice(0)) fs.rmSync(temp, { recursive: true, force: true });
});

describe.runIf(process.platform === 'linux')('consumer legacy database flock', () => {
  test.each([
    ['wal', 'exchange'],
    ['wal', 'unchanged'],
    ['journal', 'exchange'],
    ['journal', 'unchanged'],
  ])('legacy SQLite resolves %s siblings through its directory lease (%s)', (kind, scenario) => {
    const script = path.join(__dirname, 'fixtures/legacy-directory-exchange.cjs');
    const result = spawnSync(process.execPath, [script, dist, kind, scenario, 'green'], { encoding: 'utf8', timeout: 25_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 30_000);

  test.each(['guarded', 'unix'])('the last SQLite closer removes its own SHM after descriptor reuse (%s)', secondVfs => {
    const script = path.join(__dirname, 'fixtures/legacy-shm-close.cjs');
    const result = spawnSync(process.execPath, [script, dist, 'green', secondVfs], { encoding: 'utf8', timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 15_000);

  test('worker connections open through the directory lease and close before release', async () => {
    const { root, dbPath, env } = checkout();
    const workerObserver = `{
      const { appendFileSync } = require('node:fs');
      const { workerData } = require('node:worker_threads');
      const sqlite = require('node:sqlite');
      const operation = workerData.mode ? 'checkpoint' : workerData.pragmas ? 'maintenance' : 'recovery';
      sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
        constructor(filename) {
          super(filename);
          const opened = this.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
          appendFileSync(workerData.receipt, JSON.stringify({ operation, opened }) + '\\n');
          if (workerData.mode === 'TRUNCATE') {
            const barrier = workerData.barrier;
            Atomics.store(barrier, 0, 1);
            Atomics.notify(barrier, 0);
            if (Atomics.wait(barrier, 1, 0, 5000) === 'timed-out') throw new Error('checkpoint did not resume');
          }
        }
        close() {
          super.close();
          appendFileSync(workerData.receipt, JSON.stringify({ operation, closed: true }) + '\\n');
        }
      };
    }`;
    const receipt = path.join(root, 'worker-sqlite.jsonl');
    const program = `
      const assert = require('node:assert/strict');
      const { readFileSync, realpathSync } = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const threads = require('node:worker_threads');
      const dbPath = ${JSON.stringify(dbPath)};
      const receipt = ${JSON.stringify(receipt)};
      const barrier = new Int32Array(new SharedArrayBuffer(8));
      const locks = [require('node:path').dirname(dbPath), dbPath + '.flock', dbPath];
      function lockStates() {
        return locks.map(filename => {
          const result = spawnSync('flock', ['-x', '-n', filename, 'true'], { encoding: 'utf8', timeout: 1000 });
          assert.ifError(result.error);
          assert.equal(result.stderr, '');
          return result.status;
        });
      }
      const { DatabaseConnection } = require(${JSON.stringify(path.join(dist, 'db/index.js'))});
      threads.Worker = class extends threads.Worker {
        constructor(source, options) {
          super(${JSON.stringify(workerObserver)} + source, {
            ...options, workerData: { ...options.workerData, receipt, barrier },
          });
        }
      };
      (async () => {
        const preparer = DatabaseConnection.open(dbPath);
        preparer.beginBulkRefLoad();
        preparer.close();
        const connection = DatabaseConnection.open(dbPath, { deferIndexRecovery: true });
        try {
          assert(connection.isVerifiedLegacyFile(dbPath));
          const db = connection.getDb();
          assert(connection.hasDeferredIndexRecovery());
          const filename = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
          assert.match(filename, /^\\/proc\\/self\\/fd\\/\\d+\\/codegraph\\.db$/);
          assert.equal(realpathSync.native(filename), dbPath);
          assert.equal(connection.getPath(), dbPath);
          await connection.recoverIndexesOffThread();
          assert.equal(connection.hasDeferredIndexRecovery(), false);
          assert(await connection.checkpointWalPassive());
          await connection.runMaintenance();
          const active = connection.checkpointWalTruncate();
          let during;
          try {
            await Atomics.waitAsync(barrier, 0, 0, 5000).value;
            assert.equal(Atomics.load(barrier, 0), 1);
            connection.close();
            assert.equal(realpathSync.native(filename), dbPath);
            during = lockStates();
            assert.deepEqual(during, [1, 1, 1]);
          } finally {
            Atomics.store(barrier, 1, 1);
            Atomics.notify(barrier, 1);
          }
          assert(await active);
          const after = lockStates();
          assert.deepEqual(after, [0, 0, 0]);
          const rows = readFileSync(receipt, 'utf8').trim().split('\\n').map(line => JSON.parse(line));
          assert.deepEqual(rows, ['recovery', 'checkpoint', 'maintenance', 'checkpoint'].flatMap(operation =>
            [{ operation, opened: filename }, { operation, closed: true }]));
          console.log(JSON.stringify({ filename, rows, during, after }));
        } finally {
          connection.close();
        }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const result = await spawnNode(root, env, ['-e', program]).done;
    expect(result.code, result.stdout + result.stderr).toBe(0);
    if (process.env.CODEGRAPH_R8_RECEIPT) console.log(result.stdout.trim());
    expect([path.dirname(dbPath), `${dbPath}.flock`, dbPath].map(filename => lockProbe(filename, '-x'))).toEqual([0, 0, 0]);
  });

  test('the paused CLI holds retirement locks before its first SQLite statement and resumes into the write-ahead log', async () => {
    const { root, dbPath, lock, env } = checkout('.codegraph-worktree');
    fs.writeFileSync(path.join(root, 'main.ts'), `export function ${symbol}() {}\n`);
    const writer = openWalWriter(dbPath);
    const fifo = path.join(root, 'resume');
    const sqlite = observeSqlite(root, dbPath);
    const lockPaths = [path.dirname(dbPath), lock, dbPath];
    let fifoFd: number | undefined;
    let reader: NodeRun | undefined;
    try {
      const mainOnly = path.join(root, 'main-only.db');
      fs.copyFileSync(dbPath, mainOnly);
      const { db } = createDatabase(mainOnly, { readOnly: true });
      try {
        expect(db.prepare('SELECT name FROM nodes WHERE name = ?').get(symbol)).toBeUndefined();
      } finally {
        db.close();
      }
      expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
      expect(lockPaths.map(filename => lockProbe(filename, '-x'))).toEqual([0, 0, 0]);

      execFileSync('mkfifo', [fifo]);
      fifoFd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
      reader = spawnNode(root, { ...env, CODEGRAPH_TEST_HOLD_AFTER_OPEN: fifo }, ['--require', sqlite.preload, ...query]);
      await waitForFd(reader, fifo);
      const pid = reader.child.pid!;
      const main = fs.readdirSync(`/proc/${pid}/fd`).find(fd => {
        try { return fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === dbPath; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      });
      const heldMain = fs.statSync(`/proc/${pid}/fd/${main}`, { bigint: true });
      const entry = fs.statSync(dbPath, { bigint: true });
      expect([heldMain.dev, heldMain.ino]).toEqual([entry.dev, entry.ino]);
      expect(lockPaths.map(filename => lockProbe(filename, '-s'))).toEqual([0, 0, 0]);
      const exclusiveWhilePaused = lockPaths.map(filename => lockProbe(filename, '-x'));
      expect(exclusiveWhilePaused).toEqual([1, 1, 1]);
      const beforeResume = sqlite.read();
      const live = beforeResume.filter(event => event.event === 'open' &&
        !beforeResume.some(other => other.connection === event.connection && other.event === 'close'));
      expect(live).toHaveLength(1);
      const [connection] = live.map(event => event.connection);

      fs.writeSync(fifoFd, Buffer.from([1]));
      const { code, stdout, stderr } = await reader.done;
      expect(code, stdout + stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual(
        expect.arrayContaining([expect.objectContaining({ node: expect.objectContaining({
          name: symbol,
          filePath: 'main.ts',
        }) })]),
      );
      const exclusiveAfterClose = lockPaths.map(filename => lockProbe(filename, '-x'));
      expect(exclusiveAfterClose).toEqual([0, 0, 0]);
      const afterResume = sqlite.read().slice(beforeResume.length).filter(event => event.connection === connection);
      const identitySql = 'SELECT codegraph_legacy_file_has_moved() AS moved';
      expect(afterResume.find(event => event.event === 'prepare' || event.event === 'exec'))
        .toEqual({ connection, event: 'prepare', sql: identitySql });
      const pausedConnection = beforeResume.filter(event => event.connection === connection);
      if (process.env.CODEGRAPH_R8_RECEIPT) {
        const executed = afterResume.find(event => event.event === 'execute');
        expect(executed).toEqual({ connection, event: 'execute', sql: identitySql });
        console.log(JSON.stringify({
          pausedConnection, firstNativeStatementAfterResume: executed, exclusiveWhilePaused, exclusiveAfterClose,
          mainDevice: String(heldMain.dev), mainInode: String(heldMain.ino), walOnlySymbol: symbol,
        }));
      }
      expect(pausedConnection).toEqual([{ connection, event: 'open' }]);

      const normal = await spawnNode(root, env, query).done;
      expect(normal.code, normal.stdout + normal.stderr).toBe(0);
      expect(JSON.parse(normal.stdout)).toEqual(JSON.parse(stdout));
    } finally {
      if (fifoFd !== undefined) fs.closeSync(fifoFd);
      reader?.child.kill('SIGKILL');
      await reader?.done;
      writer.close();
    }
  });

  test('closing the synchronous reader releases the lock while its process stays alive', () => {
    const { root, lock, env } = checkout();
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', env.CODEGRAPH_SHARED_CONFIG);
    vi.stubEnv('CODEGRAPH_DIR', env.CODEGRAPH_DIR);
    expect(lockProbe(lock, '-x')).toBe(0);
    // Exercise the synchronous API with the native file check the consumer requires.
    const { CodeGraph: BundledCodeGraph } = require(path.join(dist, 'index.js')) as typeof import('../src');
    const graph = BundledCodeGraph.openSync(root, { readOnly: true });
    try {
      expect(lockProbe(lock, '-x')).toBe(1);
    } finally {
      graph.close();
    }
    expect(lockProbe(lock, '-x')).toBe(0);
  });

  test('uninit removes a local index while an ordinary reader holds it open', async () => {
    const { root, dbPath, env } = checkout();
    const index = path.dirname(dbPath);
    const { DatabaseConnection: BundledConnection } = require(path.join(dist, 'db/index.js')) as typeof import('../src/db');
    const reader = BundledConnection.open(dbPath, { readOnly: true });
    try {
      expect(lockProbe(index, '-x')).toBe(1);
      const removed = await spawnNode(root, { ...env, CODEGRAPH_SHARED_CONFIG: '' }, [cli, 'uninit', '--force']).done;
      expect(removed.code, removed.stdout + removed.stderr).toBe(0);
      expect(fs.existsSync(index)).toBe(false);
    } finally {
      reader.close();
    }
  });

  test('uninit cannot discard a creator between schema creation and indexing', async () => {
    const { root, dbPath, env } = checkout();
    fs.unlinkSync(dbPath);
    fs.writeFileSync(path.join(root, 'main.ts'), `export function ${symbol}() {}\n`);
    const local = { ...env, CODEGRAPH_SHARED_CONFIG: '' };
    const fifo = path.join(root, 'resume-creator');
    execFileSync('mkfifo', [fifo]);
    const fd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    const creator = spawnNode(root, local, ['-e', `
      const fs = require('node:fs');
      const { CodeGraph } = require(process.argv[1]);
      (async () => {
        const graph = await CodeGraph.init(process.cwd());
        try {
          const gate = fs.openSync(process.argv[2], 'r');
          try { fs.readSync(gate, Buffer.alloc(1), 0, 1, null); }
          finally { fs.closeSync(gate); }
          if (!(await graph.indexAll()).success) process.exitCode = 1;
        } finally { graph.close(); }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, path.join(dist, 'index.js'), fifo]);
    try {
      await waitForFd(creator, fifo);
      expect(fs.statSync(dbPath).isFile()).toBe(true);
      const refused = await spawnNode(root, local, [cli, 'uninit', '--force']).done;
      expect(refused.code, refused.stdout + refused.stderr).toBe(1);
      expect(fs.statSync(dbPath).isFile()).toBe(true);
      fs.writeSync(fd, 'g');
      const created = await creator.done;
      expect(created.code, created.stdout + created.stderr).toBe(0);
      const read = await spawnNode(root, local, query).done;
      expect(read.code, read.stderr).toBe(0);
      expect(JSON.parse(read.stdout)).toEqual([expect.objectContaining({ node: expect.objectContaining({ name: symbol }) })]);
    } finally {
      fs.closeSync(fd);
      creator.child.kill('SIGKILL');
      await creator.done;
    }
  }, 20_000);

  test('deletion refuses a marked index if the held directory cannot be inspected', async () => {
    const { root, dbPath, env } = checkout();
    const marker = `${dbPath}.retirement`;
    fs.writeFileSync(marker, '{}');
    const result = await spawnNode(root, env, ['-e', `
      const fs = require('node:fs');
      for (const name of ['statSync', 'lstatSync']) {
        const stat = fs[name];
        fs[name] = function (file, options) {
          if (String(file).startsWith('/proc/self/fd/')) {
            if (options?.throwIfNoEntry === false) return undefined;
            throw Object.assign(new Error('Fixture proc descriptor path unavailable'), { code: 'ENOENT' });
          }
          return stat(file, options);
        };
      }
      try { require(process.argv[1]).removeDirectory(process.cwd()); }
      catch (error) { console.error(error.message); process.exitCode = 1; }
    `, path.join(dist, 'directory.js')]).done;
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(fs.readFileSync(marker, 'utf8')).toBe('{}');
    expect(fs.statSync(dbPath).isFile()).toBe(true);
  });

  test('a diagnostic inside the index can be locked while its reader is open', async () => {
    const { root, dbPath, env } = checkout();
    const target = path.join(path.dirname(dbPath), 'explore.jsonl');
    const diagnostics = path.join(dist, 'shared/explore-sidecar.js');
    const database = path.join(dist, 'db/index.js');
    const result = await spawnNode(root, env, ['-e', `
      const [database, diagnostics, dbPath, target] = process.argv.slice(1);
      const { appendFileSync } = require('node:fs');
      const reader = require(database).DatabaseConnection.open(dbPath, { readOnly: true });
      try {
        const lock = require(diagnostics).lockExploreSidecar(target);
        try { appendFileSync(lock.target, 'fixture\\n'); }
        finally { lock.unlock(); }
      } finally { reader.close(); }
    `, database, diagnostics, dbPath, target]).done;
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe('fixture\n');
  }, 16_000);

  test('a dangling legacy main does not capture discovery or report a successful init', async () => {
    const { root, dbPath, env } = checkout();
    const nested = path.join(root, 'nested');
    const alias = path.join(nested, '.codegraph', 'codegraph.db');
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(path.join(root, 'absent.db'), alias);
    const directory = path.join(dist, 'directory.js');
    const discovery = await spawnNode(nested, env, ['-e', `
      const { isInitialized, isInitializedWithoutWrites, findNearestCodeGraphRoot } = require(process.argv[1]);
      console.log(JSON.stringify([isInitialized(process.cwd()), isInitializedWithoutWrites(process.cwd()), findNearestCodeGraphRoot(process.cwd())]));
    `, directory]).done;
    expect(discovery.code, discovery.stderr).toBe(0);
    expect(JSON.parse(discovery.stdout)).toEqual([false, false, root]);
    const initialized = await spawnNode(nested, env, [cli, 'init', '--yes', '--local-only']).done;
    expect(initialized.code, initialized.stdout + initialized.stderr).toBe(1);
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.statSync(dbPath).isFile()).toBe(true);
    fs.unlinkSync(dbPath);
    const status = await spawnNode(nested, env, [cli, 'status', '--json']).done;
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ mode: 'local', state: 'unknown', initialized: false });
  });

  test.each(['probe', 'open'] as const)('a waiting %s treats post-lock disappearance as unknown', async operation => {
    const fixture = checkout();
    const { root, dbPath, lock } = fixture;
    const read = operation === 'probe'
      ? `console.log(require(process.argv[1]).isInitialized(process.cwd()))`
      : `const { CodeGraph } = require(process.argv[1]);
         try { CodeGraph.openSync(process.cwd(), { readOnly: true }).close(); }
         catch (error) { console.error(error.message); process.exitCode = 1; }`;
    const command = path.join(dist, operation === 'probe' ? 'directory.js' : 'index.js');
    const release = holdLock(lock, 'exclusive');
    const reader = spawnNode(root, stubSources(fixture), ['-e', read, command]);
    try {
      try {
        await waitForFd(reader, lock);
        expect(openPaths(reader.child.pid!)).not.toContain(dbPath);
        fs.unlinkSync(dbPath);
      } finally {
        release();
      }
      const { code, stdout, stderr } = await reader.done;
      if (operation === 'probe') {
        expect(code, stderr).toBe(0);
        // Discovery keeps an unknown database as a candidate.
        expect(stdout.trim()).toBe('true');
        const absent = await spawnNode(root, fixture.env, ['-e', read, command]).done;
        expect(absent.code, absent.stderr).toBe(0);
        expect(absent.stdout.trim()).toBe('false');
      } else {
        expect(code, stdout + stderr).toBe(1);
        expect(stderr).toContain('disappeared while acquiring the retirement lock');
        expect(JSON.parse(fs.readFileSync(fixture.env.CODEGRAPH_SHARED_CONFIG!, 'utf8')).listRevision).toBe(1);
        expect(fs.existsSync(dbPath)).toBe(false);
      }
    } finally {
      reader.child.kill('SIGKILL');
      await reader.done;
    }
  });

  test.each(['present', 'absent'] as const)('a retirement marker protects a %s legacy main until recovery', async main => {
    const fixture = checkout();
    const { root, dbPath } = fixture;
    const indexPath = path.dirname(dbPath);
    const marker = `${dbPath}.retirement`;
    const staged = path.join(root, 'staged.db');
    const env = stubSources(fixture);
    fs.writeFileSync(env.FIXTURE_SOURCES!, JSON.stringify({ store: fixture.store, listRevision: 2, repositories: [] }));
    fs.writeFileSync(marker, '{}');
    const original = fs.statSync(dbPath, { bigint: true }).ino;
    if (main === 'absent') fs.renameSync(dbPath, staged);
    const command = path.join(dist, 'db/index.js');
    for (const open of ['open', 'initialize'] as const) {
      const result = await spawnNode(root, env, ['-e', `
        const { DatabaseConnection } = require(process.argv[1]);
        try { DatabaseConnection.${open}(process.argv[2], { readOnly: true }).close(); }
        catch (error) { console.error(error.name + ': ' + error.message); process.exitCode = 1; }
      `, command, dbPath]).done;
      expect(result.code, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain('LegacyRetirementPendingError');
      expect(result.stdout).toBe('');
      expect(fs.existsSync(dbPath)).toBe(main === 'present');
      expect(fs.readFileSync(marker, 'utf8')).toBe('{}');
    }
    const status = await spawnNode(root, env, [cli, 'status', '--json']).done;
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      mode: 'local', state: 'unknown', initialized: false, indexPath,
    });
    const refusedInit = await spawnNode(root, env, [cli, 'init', '--yes', '--local-only']).done;
    expect(refusedInit.code, refusedInit.stdout + refusedInit.stderr).toBe(1);
    expect(refusedInit.stdout + refusedInit.stderr).toContain('retirement rollback is incomplete');
    expect(fs.existsSync(dbPath)).toBe(main === 'present');
    if (main === 'absent') fs.renameSync(staged, dbPath);
    expect(fs.statSync(dbPath, { bigint: true }).ino).toBe(original);
    fs.unlinkSync(marker);
    const restored = await spawnNode(root, env, [cli, 'status', '--json']).done;
    expect(restored.code, restored.stderr).toBe(0);
    expect(JSON.parse(restored.stdout)).toMatchObject({ initialized: true, indexPath });
  }, 20_000);

  test('content verification stays UNKNOWN for an unlisted checkout under the retirement lock', async () => {
    const fixture = checkout();
    const { root, store, dbPath, lock } = fixture;
    const env = stubSources(fixture);
    fs.writeFileSync(env.FIXTURE_SOURCES!, JSON.stringify({ store, listRevision: 2, repositories: [] }));
    const unlockDirectory = holdLock(path.dirname(dbPath), 'exclusive', { directory: true });
    const unlockSidecar = holdLock(lock, 'exclusive');
    try {
      const { code, stdout, stderr } = await spawnNode(root, env, [cli, 'status', '--json', '--verify-content']).done;
      expect(code, stdout + stderr).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        indexPath: path.dirname(dbPath),
        mode: 'local',
        state: 'unknown',
        contentCheck: 'unknown',
      });
      expect(lockProbe(lock, '-x')).toBe(1);
      expect(fs.existsSync(dbPath)).toBe(true);
    } finally {
      try { unlockSidecar(); } finally { unlockDirectory(); }
    }
  }, 20_000);

  test.each([
    ['002', 0o664],
    ['077', 0o600],
  ] as const)('a non-consumer Linux CLI creates a legacy lock with umask %s', (umask, expectedMode) => {
    const { root, dbPath, lock, env } = checkout();
    const writer = openWalWriter(dbPath);
    try {
      const args = ['-c', 'umask "$1" && shift && exec "$@"', 'sh', umask, process.execPath, ...WASM_RUNTIME_FLAGS, ...query];
      const result = spawnSync('/bin/sh', args, {
        cwd: root, env: { ...env, CODEGRAPH_SHARED_CONFIG: '' }, encoding: 'utf8', timeout: 10_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(symbol);
      expect(fs.statSync(lock).mode & 0o777).toBe(expectedMode);
    } finally {
      writer.close();
    }
  });

  test('a legacy reader can hold a hard-linked lock that the shared store refuses', () => {
    const { root, lock, env } = checkout();
    const original = path.join(root, 'original-lock');
    fs.writeFileSync(original, '', { mode: 0o444 });
    fs.linkSync(original, lock);
    expect(() => holdLock(lock, 'shared')()).toThrow(/Unsafe shared index lock/);
    expect(lockProbe(original, '-x')).toBe(0);

    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', '');
    vi.stubEnv('CODEGRAPH_DIR', env.CODEGRAPH_DIR);
    const graph = CodeGraph.openSync(root, { readOnly: true });
    try {
      expect(lockProbe(original, '-x')).toBe(1);
    } finally {
      graph.close();
    }
    expect(lockProbe(original, '-x')).toBe(0);
  });

  test('a legacy reader refuses a symlink at the lock path', () => {
    const { root, dbPath, lock } = checkout();
    const target = path.join(root, 'target-lock');
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, lock);
    expect(() => holdLegacyDatabaseLock(dbPath)?.()).toThrow(/ELOOP/);
  });

  test('a legacy reader explains the dependency when flock is unavailable', () => {
    const { root, dbPath, lock } = checkout();
    fs.writeFileSync(lock, '');
    vi.stubEnv('PATH', root);
    expect(() => holdLegacyDatabaseLock(dbPath)?.()).toThrow(/\blegacy\b.*\bflock\b/i);
  });

  test.runIf(process.getuid?.() !== 0)('Linux CLI refuses a readable SQLite index if its lock cannot be created', async () => {
    const { root, dbPath, lock, env } = checkout();
    const writer = openWalWriter(dbPath);
    try {
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    } finally {
      writer.close();
    }
    const directory = path.dirname(dbPath);
    fs.writeFileSync(path.join(directory, '.gitignore'), '*\n');
    fs.chmodSync(directory, 0o555);
    try {
      expect(() => fs.accessSync(directory, fs.constants.W_OK)).toThrow(/EACCES/);
      const { db } = createDatabase(independentSqlitePath(dbPath), { readOnly: true });
      try {
        expect(db.prepare('SELECT name FROM nodes WHERE name = ?').get(symbol)).toMatchObject({ name: symbol });
      } finally {
        db.close();
      }
      for (const config of ['', env.CODEGRAPH_SHARED_CONFIG]) {
        const result = await spawnNode(root, { ...env, CODEGRAPH_SHARED_CONFIG: config }, query).done;
        expect(result.code, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toContain(lock);
      }
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.chmodSync(directory, 0o755);
    }
  });
});
