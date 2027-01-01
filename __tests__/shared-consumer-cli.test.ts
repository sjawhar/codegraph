import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { checkoutOrigin, normalizeOrigin, sharedCheckout } from '../src/shared/config';
import { holdLock } from '../src/shared/files';

const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const repo = 'github.com/example/shared-consumer';
const absent = '00000000-0000-4000-8000-000000000000';
const olderEngine = 'a'.repeat(64);
const temporary: string[] = [];

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function ownerOf(index: string): string {
  const record = fs.readFileSync(path.join(index, '.shared-overlay-owner'), 'utf8');
  return record.startsWith('v5 ') ? JSON.parse(record.slice(3)).id : hash(record);
}

function readyRegistration(index: string, repoDir: string): string {
  return path.join(repoDir, 'overlays', `${hash(`overlay\0${ownerOf(index)}`)}.json`);
}

function publicationRegistration(index: string, registration: string, generation: string): string {
  const key = hash(`publication\0${ownerOf(index)}\0${generation}`);
  return path.join(path.dirname(registration), `${key}.json`);
}

function jsonFile(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value));
}

function cliArgs(preload: string, args: string[]): string[] {
  return [...WASM_RUNTIME_FLAGS, '--require', preload, cli, ...args];
}

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-consumer-')));
  temporary.push(root);
  const source = path.join(root, 'checkout');
  const tools = path.join(root, 'bin');
  const consumer = path.join(root, 'consumer');
  const shared = path.join(consumer, 'shared.json');
  const imageList = path.join(root, 'image-sources.json');
  const latest = path.join(root, 'latest.json');
  const commands = path.join(root, 'commands');
  const trace = path.join(root, 'parse-trace');
  const index = path.join(source, '.codegraph');
  const preload = path.join(root, 'source-scorer.cjs');
  // The source test build omits the bundled extension. The pause test checks
  // that a matching row is returned, independently of its ranking.
  const scorer = path.resolve(path.dirname(cli), '../db');
  fs.writeFileSync(preload, `
if (!require('node:fs').existsSync(${JSON.stringify(path.join(scorer, 'codegraph-fts-scorer.so'))})) {
  require(${JSON.stringify(path.join(scorer, 'fts-scorer.js'))}).loadFtsScorer = db => {
    if (process.env.FIXTURE_QUERY_PAUSE) db.function('codegraph_bm25', { varargs: true }, () => 0);
    db.enableLoadExtension(false);
  };
}
const killOnOverlay = process.env.FIXTURE_KILL_ON_OVERLAY_RENAME;
const failRegistration = process.env.FIXTURE_FAIL_ON_REGISTRATION_RENAME;
const failRollback = process.env.FIXTURE_FAIL_ROLLBACK_REGISTRATION;
const failFsync = process.env.FIXTURE_FAIL_FSYNC_AFTER_RECORD_RENAME;
const failOverlayFsync = process.env.FIXTURE_FAIL_FSYNC_AFTER_OVERLAY_RENAME;
const killBeforeOverlay = process.env.FIXTURE_KILL_BEFORE_OVERLAY_RENAME;
const failRefusalRestore = process.env.FIXTURE_FAIL_REFUSAL_RESTORE;
if (killOnOverlay || failRegistration || failRollback || failFsync || failOverlayFsync || killBeforeOverlay || failRefusalRestore) {
  const fs = require('node:fs');
  const rename = fs.renameSync;
  const fsync = fs.fsyncSync;
  let fsyncPending = false;
  let fsyncFailed = false;
  fs.fsyncSync = fd => {
    if (fsyncPending) {
      fsyncPending = false;
      fsyncFailed = true;
      expectDirectory(fd);
      throw new Error('fixture record directory fsync failed after rename');
    }
    return fsync(fd);
  };
  function expectDirectory(fd) {
    if (!fs.fstatSync(fd).isDirectory()) throw new Error('fixture did not reach the record directory fsync');
  }
  let published = false;
  fs.renameSync = (from, to) => {
    if (to === failRegistration) throw new Error('fixture registration rename failed');
    if (to === failRollback) {
      if (published) throw new Error('fixture checkout record restore failed');
      rename(from, to);
      published = true;
      throw new Error('fixture publication failed after registration rename');
    }
    if ((failRollback || failRefusalRestore) && from.endsWith('/previous.db.refusal')) {
      throw new Error('fixture refusal marker restore failed');
    }
    if (killBeforeOverlay && to.endsWith('/' + killBeforeOverlay) && from.endsWith('/overlay.db')) process.kill(process.pid, 'SIGKILL');
    rename(from, to);
    if (to === failFsync && !fsyncFailed) fsyncPending = true;
    if (failOverlayFsync && to.endsWith('/' + failOverlayFsync) && from.endsWith('/overlay.db')) fsyncPending = true;
    if (killOnOverlay) {
      const path = require('node:path');
      const canonical = file => path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
      if (canonical(from) === killOnOverlay || canonical(to) === killOnOverlay) process.kill(process.pid, 'SIGKILL');
    }
  };
}
const cleanup = process.env.FIXTURE_OLDER_OVERLAY_CLEANUP;
if (cleanup) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { index, overlay, registration, trace, fail } = JSON.parse(cleanup);
  const directory = fs.statSync(index, { bigint: true });
  const rename = fs.renameSync;
  let registrationRenamed = false;
  fs.renameSync = (from, to) => {
    rename(from, to);
    // Sync renames the ready registration after creating and clearing the pending marker.
    if (to === registration) registrationRenamed = true;
  };
  const fsync = fs.fsyncSync;
  fs.fsyncSync = fd => {
    const held = fs.fstatSync(fd, { bigint: true });
    if (registrationRenamed && held.dev === directory.dev && held.ino === directory.ino) {
      fs.appendFileSync(trace, 'fsync\\n');
      if (fail === 'fsync') throw new Error('fixture refused the index directory fsync');
    }
    return fsync(fd);
  };
  const unlink = fs.unlinkSync;
  fs.unlinkSync = file => {
    const name = path.basename(file);
    const old = path.basename(overlay);
    if (name.startsWith(old) && fs.realpathSync.native(path.dirname(file)) === index) {
      const suffix = name.slice(old.length);
      fs.appendFileSync(trace, 'unlink:' + suffix + '\\n');
      if (fail === 'sidecar' && suffix === '-shm') throw new Error('fixture refused a predecessor sidecar unlink');
    }
    return unlink(file);
  };
}
const sidecarFault = process.env.FIXTURE_SIDECAR_PARTIAL_WRITE;
if (sidecarFault) {
  const fs = require('node:fs');
  const write = fs.writeFileSync;
  fs.writeFileSync = (destination, data, options) => {
    if (typeof data === 'string' && data.includes('"codegraph_explore"')) {
      write(destination, data.slice(0, 24), options);
      write(sidecarFault, 'partial write attempted');
      throw new Error('fixture sidecar write failed after a prefix');
    }
    return write(destination, data, options);
  };
}
const baseReport = process.env.FIXTURE_BASE_REPORT;
if (baseReport) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { arm, repoDir, witness } = JSON.parse(baseReport);
  const write = fs.writeSync;
  fs.writeSync = (fd, data, offset, length, ...rest) => {
    if (fd !== 1 || !Buffer.isBuffer(data) || !data.subarray(offset, offset + length).toString().includes('Shared base ')) {
      return write(fd, data, offset, length, ...rest);
    }
    const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    if (arm === 'failed write') {
      fs.writeFileSync(witness, JSON.stringify({ generation, accepted: 0 }));
      throw Object.assign(new Error('fixture refused the base report write'), { code: 'EIO' });
    }
    const accepted = write(fd, data, offset, length, ...rest);
    if (accepted !== length) throw new Error('fixture requires a complete regular-file write');
    fs.writeFileSync(witness, JSON.stringify({ generation, accepted }));
    const withdrawn = path.join(repoDir, 'withdrawn');
    fs.mkdirSync(withdrawn, { recursive: true });
    fs.writeFileSync(path.join(withdrawn, generation), '');
    return accepted;
  };
}
if (process.env.FIXTURE_FLOCK_PATH) {
  const fs = require('node:fs');
  const childProcess = require('node:child_process');
  const spawnSync = childProcess.spawnSync;
  const target = fs.statSync(process.env.FIXTURE_FLOCK_PATH);
  const event = process.env.FIXTURE_FLOCK_EVENT;
  childProcess.spawnSync = (command, args, options) => {
    const fd = options?.stdio?.[3];
    if (command === 'flock' && args.includes('-x') && typeof fd === 'number') {
      const actual = fs.fstatSync(fd);
      if (actual.dev === target.dev && actual.ino === target.ino) {
        fs.writeFileSync(event + '.args', JSON.stringify(args));
        fs.writeFileSync(event, 'waiting');
        const result = spawnSync(command, args, options);
        fs.writeFileSync(event, result.status === 0 ? 'acquired' : 'failed');
        return result;
      }
    }
    return spawnSync(command, args, options);
  };
}
if (process.env.FIXTURE_FLOCK_LOG) {
  const fs = require('node:fs');
  const childProcess = require('node:child_process');
  const spawnSync = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    if (command === 'flock') {
      const fd = options?.stdio?.[3];
      let file = null;
      try { if (typeof fd === 'number') file = fs.readlinkSync('/proc/self/fd/' + fd); } catch {}
      fs.appendFileSync(process.env.FIXTURE_FLOCK_LOG, JSON.stringify({ args, file }) + '\\n');
    }
    return spawnSync(command, args, options);
  };
}
if (process.env.FIXTURE_QUERY_PAUSE) {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const { CodeGraph } = require(${JSON.stringify(path.resolve(scorer, '../index.js'))});
  if (process.env.FIXTURE_BLOCKED_OUTPUT) {
    const writeSync = fs.writeSync;
    fs.writeSync = (fd, ...args) => {
      try {
        return writeSync(fd, ...args);
      } catch (error) {
        if (error.code === 'EAGAIN') fs.appendFileSync(process.env.FIXTURE_BLOCKED_OUTPUT, fd + '\\n');
        throw error;
      }
    };
  }
  const drift = process.env.FIXTURE_PAUSE_ON_FILE_DRIFT;
  const target = drift ? require(${JSON.stringify(path.resolve(scorer, '../graph/file-drift.js'))}) : CodeGraph.prototype;
  const method = drift ? 'filesChangedSinceIndexed' : process.env.FIXTURE_PAUSE_ON_STATS ? 'getStats' : 'searchNodes';
  const read = target[method];
  target[method] = function (...args) {
    const results = read.apply(this, args);
    fs.writeFileSync(process.env.FIXTURE_QUERY_PAUSE + '.ready', String(results.length ?? results.fileCount));
    // The parent changes the index while this invocation still holds its base lease.
    const fd = fs.openSync(process.env.FIXTURE_QUERY_PAUSE, 'r');
    try {
      fs.readSync(fd, Buffer.alloc(1));
    } finally {
      fs.closeSync(fd);
    }
    Date.now = () => Number(fs.readFileSync(process.env.FIXTURE_QUERY_PAUSE + '.clock', 'utf8'));
    return results;
  };
  process.once('exit', () => {
    // Check before process teardown could release a leaked file descriptor.
    const probe = spawnSync('flock', ['-xn', process.env.FIXTURE_QUERY_LEASE, 'true']);
    fs.writeFileSync(process.env.FIXTURE_QUERY_PAUSE + '.lease', String(probe.status));
  });
}
if (process.env.FIXTURE_LATE_SHARED_OPEN) {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const { CodeGraph } = require(${JSON.stringify(path.resolve(scorer, '../index.js'))});
  const open = CodeGraph.open;
  CodeGraph.open = async function (...args) {
    const config = process.env.CODEGRAPH_SHARED_CONFIG;
    const unlisted = fs.readFileSync(config);
    fs.copyFileSync(process.env.FIXTURE_SOURCES, config);
    try {
      const graph = await open.apply(this, args);
      const probe = spawnSync('flock', ['-xn', process.env.FIXTURE_QUERY_LEASE, 'true']);
      fs.writeFileSync(process.env.FIXTURE_LATE_SHARED_OPEN, String(probe.status));
      return graph;
    } finally {
      fs.writeFileSync(config, unlisted);
    }
  };
}
if (process.env.FIXTURE_EXCHANGE_OVERLAY_DIRECTORY) {
  const fs = require('node:fs');
  const directory = process.env.FIXTURE_EXCHANGE_OVERLAY_DIRECTORY;
  const { CodeGraph } = require(${JSON.stringify(path.resolve(scorer, '../index.js'))});
  const search = CodeGraph.prototype.searchNodes;
  CodeGraph.prototype.searchNodes = function (...args) {
    const result = search.apply(this, args);
    fs.renameSync(directory, directory + '-original');
    fs.cpSync(directory + '-original', directory, { recursive: true });
    return result;
  };
}
if (process.env.FIXTURE_EXCHANGE_BEFORE_SIBLING_OPEN) {
  const fs = require('node:fs');
  const { checkout, sibling, copy } = JSON.parse(process.env.FIXTURE_EXCHANGE_BEFORE_SIBLING_OPEN);
  const open = fs.openSync;
  fs.openSync = (name, ...options) => {
    if (name === sibling) {
      fs.openSync = open;
      fs.renameSync(checkout, checkout + '-original');
      fs.renameSync(copy, checkout);
    }
    return open(name, ...options);
  };
}
if (process.env.FIXTURE_EXCHANGE_BEFORE_UNREGISTER) {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const { index, overlay, backup, registrationLock, evidence } = JSON.parse(process.env.FIXTURE_EXCHANGE_BEFORE_UNREGISTER);
  const sync = fs.fsyncSync;
  fs.fsyncSync = fd => {
    sync(fd);
    if (fs.readlinkSync('/proc/self/fd/' + fd) !== index || fs.existsSync(overlay)) return;
    fs.fsyncSync = sync;
    fs.renameSync(index, index + '-original');
    fs.renameSync(backup, index);
    const lock = spawnSync('flock', ['-xn', registrationLock, 'true'], { encoding: 'utf8', timeout: 8000 });
    let contender;
    if (lock.status === 0) {
      // Without the common receipt lock a second holder can open and refresh
      // the same registration before the first holder resumes its uninit.
      const args = ${JSON.stringify([...WASM_RUNTIME_FLAGS, cli, 'query', 'sharedConsumerFixture', '--json'])};
      contender = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20_000 });
    }
    fs.writeFileSync(evidence, JSON.stringify({ lock: lock.status, contender }));
  };
}
if (process.env.FIXTURE_REGISTER_BEFORE_PUBLICATION) {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const { checkout, evidence } = JSON.parse(process.env.FIXTURE_REGISTER_BEFORE_PUBLICATION);
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (prefix, ...options) => {
    if (prefix.endsWith('/.overlay-')) {
      fs.mkdtempSync = mkdtemp;
      const args = ${JSON.stringify([...WASM_RUNTIME_FLAGS, cli, 'query', 'sharedConsumerFixture', '--json'])};
      const result = spawnSync(process.execPath, args, {
        cwd: checkout, env: { ...process.env, CODEGRAPH_DIR: '.codegraph' }, encoding: 'utf8', timeout: 20_000,
      });
      fs.writeFileSync(evidence, JSON.stringify(result));
    }
    return mkdtemp(prefix, ...options);
  };
}
if (process.env.FIXTURE_RECORD_UNLINK) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { overlay, evidence } = JSON.parse(process.env.FIXTURE_RECORD_UNLINK);
  const unlink = fs.unlinkSync;
  fs.unlinkSync = file => {
    if (path.basename(file) !== path.basename(overlay) ||
        path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)) !== overlay) return unlink(file);
    const { dev, ino } = fs.lstatSync(file, { bigint: true });
    unlink(file);
    fs.writeFileSync(evidence, JSON.stringify({ dev: String(dev), ino: String(ino) }));
  };
}
`);
  fs.mkdirSync(source);
  fs.mkdirSync(tools);
  fs.mkdirSync(consumer);
  fs.writeFileSync(commands, '');
  fs.writeFileSync(path.join(source, 'main.ts'), 'export function sharedConsumerFixture() { return 1; }\n');
  git(source, 'init', '--initial-branch=main');
  git(source, 'remote', 'add', 'origin', 'git@github.com:example/shared-consumer.git');
  git(source, 'add', 'main.ts');
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEGRAPH_SHARED_CONFIG: shared,
    CODEGRAPH_SHARED_DIR: '',
    CODEGRAPH_BASES_IMAGE_LIST: imageList,
    CODEGRAPH_BASES_BUCKETS: undefined,
    CODEGRAPH_DIR: '.codegraph',
    CODEGRAPH_PARSE_TIMEOUT_MS: '',
    CODEGRAPH_VALUE_REFS: '',
    CODEGRAPH_AMBIGUOUS_NAME_CEILING: undefined,
    CODEGRAPH_TELEMETRY: '0',
    NO_COLOR: '1',
    PATH: `${tools}:${process.env.PATH}`,
    FIXTURE_COMMANDS: commands,
    FIXTURE_SOURCES: latest,
  };
  fs.writeFileSync(path.join(tools, 'codegraph-bases'), `#!/bin/sh
printf '%s\n' "$*" >> "$FIXTURE_COMMANDS"
case "$1" in
  sources)
    [ "$#" = 1 ] || exit 2
    [ -f "$FIXTURE_SOURCES" ] || { echo 'fixture bucket unavailable' >&2; exit 1; }
    cp "$FIXTURE_SOURCES" "$CODEGRAPH_SHARED_CONFIG.next" &&
      mv "$CODEGRAPH_SHARED_CONFIG.next" "$CODEGRAPH_SHARED_CONFIG"
    ;;
  marks)
    [ "$#" = 3 ] && [ "$2" = '--store' ] && [ "$3" = "$(dirname "$CODEGRAPH_SHARED_CONFIG")" ] || exit 2
    if [ -n "$FIXTURE_MARKS_WARNING" ]; then
      echo 'fixture supplying index unavailable' >&2
      exit 0
    fi
    if [ -n "$FIXTURE_MARKS_NO_RECEIPT" ]; then exit 0; fi
    if [ -n "$FIXTURE_MARKS_INDEX" ]; then
      if [ -f "$FIXTURE_MARKS_INDEX" ]; then touch "$FIXTURE_TOMBSTONE" || exit 1; fi
      printf '{"test-fallback":%s}\n' "$(cat "$FIXTURE_QUERY_PAUSE.clock")" > "$FIXTURE_MARKS_READ"
      exit
    fi
    if [ -n "$FIXTURE_WITHDRAW" ]; then touch "$FIXTURE_WITHDRAW"; fi
    echo 'fixture marks index unavailable' >&2
    exit 1
    ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  function run(args: string[], vars: NodeJS.ProcessEnv = {}, cwd = source) {
    return spawnSync(process.execPath, cliArgs(preload, args), {
      cwd, env: { ...env, ...vars }, encoding: 'utf8', timeout: 40_000,
    });
  }
  function success(args: string[], vars?: NodeJS.ProcessEnv): string {
    const result = run(args, vars);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    return result.stdout;
  }
  function listed(store: string, listRevision: number, included = true) {
    return { store, listRevision, repositories: included ? [{ repo, defaultBranch: 'main' }] : [] };
  }
  function log(): string[] {
    return fs.readFileSync(commands, 'utf8').trim().split('\n').filter(Boolean);
  }
  return { root, source, consumer, shared, imageList, latest, trace, index, env, preload, run, success, listed, log };
}

type Fixture = ReturnType<typeof fixture>;

function engineIdentity(f: Fixture, vars?: NodeJS.ProcessEnv) {
  return JSON.parse(f.success(['base', 'engine-id'], vars));
}

function prepared(f: Fixture, generationCount = 1, settings?: NodeJS.ProcessEnv) {
  const { hash: engine } = engineIdentity(f, settings);
  const store = path.join(f.consumer, engine);
  const repoDir = path.join(store, repo);
  const generations = Array.from({ length: generationCount }, (_, i) => {
    const buildStore = path.join(f.root, `build-${engine}-${i}`);
    jsonFile(f.shared, {
      store: buildStore, repositories: [{ repo, defaultBranch: 'main', sourceClone: f.source }],
    });
    f.success(['base', 'build', '--repo', repo], settings);
    const builtRepo = path.join(buildStore, repo);
    const generation = fs.readFileSync(path.join(builtRepo, 'newest'), 'utf8').trim();
    fs.cpSync(path.join(builtRepo, 'bases', generation), path.join(repoDir, 'bases', generation), { recursive: true });
    return generation;
  });
  jsonFile(f.shared, f.listed(store, 4));
  const newest = path.join(repoDir, 'newest');
  fs.writeFileSync(newest, `${generations.at(-1)}\n`);
  const overlay = path.join(f.index, `overlay-${engine}.db`);
  return { engine, store, repoDir, generations, newest, overlay };
}

function legacyOverlay(f: Fixture, settings?: NodeJS.ProcessEnv) {
  const base = prepared(f, 1, settings);
  f.success(['init', '--yes'], settings);
  const gitDir = path.join(f.source, '.git');
  const checkoutId = fs.readFileSync(path.join(gitDir, '.codegraph-shared-id'), 'utf8');
  const record = `v3 ${hash(`${checkoutId}:${hash(gitDir)}`)} ${'1'.repeat(64)} ${'2'.repeat(64)} ${absent}\n`;
  const owner = path.join(f.index, '.shared-overlay-owner');
  const { db } = createDatabase(base.overlay);
  try {
    db.prepare("UPDATE project_metadata SET value = ? WHERE key = 'shared_overlay_owner'").run(hash(record));
  } finally {
    db.close();
  }
  fs.writeFileSync(owner, record);
  for (const directory of [f.source, f.index]) fs.unlinkSync(path.join(directory, '.codegraph-directory-id'));
  return { ...base, owner, record };
}

function prepareRegistration(checkoutRoot: string, registration: string, generation: string, engine: string): string {
  const checkout = fs.realpathSync(checkoutRoot);
  const file = path.join(path.dirname(registration), `${hash(`prepare\0${checkout}\0${generation}`)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  jsonFile(file, { checkout, generation, engine, lastCommand: Date.now() });
  return file;
}

function expectBaseMissing(f: Fixture, args: string[], cwd?: string): string {
  const result = f.run(args, { CODEGRAPH_TRACE_PARSE: f.trace }, cwd);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toMatch(/base-missing:.*codegraph-bases prepare/);
  expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(false);
  expect(fs.existsSync(f.trace)).toBe(false);
  return result.stdout + result.stderr;
}

function start(f: Fixture, cwd: string, lock: string, args: string[], vars: NodeJS.ProcessEnv = {}) {
  const event = path.join(f.root, `${path.basename(cwd)}-flock-event`);
  fs.writeFileSync(event, '');
  const child = spawn(process.execPath, cliArgs(f.preload, args), {
    cwd,
    env: { ...f.env, ...vars, FIXTURE_FLOCK_PATH: lock, FIXTURE_FLOCK_EVENT: event },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const { promise: done, resolve } = Promise.withResolvers<{ code: number | null; stderr: string }>();
  child.once('close', code => resolve({ code, stderr }));
  return { child, done, event };
}

async function expectLockWait(workers: Array<ReturnType<typeof start>>): Promise<void> {
  const deadline = Date.now() + 8_000;
  const states = () => workers.map(({ event }) => fs.readFileSync(event, 'utf8'));
  while (!states().every(state => state === 'waiting') && workers.every(({ child }) => child.exitCode === null) && Date.now() < deadline) await delay(30);
  expect(states()).toEqual(workers.map(() => 'waiting'));
}

afterEach(() => {
  for (const root of temporary.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === 'linux')('shared consumer CLI', () => {
  test('reports a stable engine hash of the exact JSON and keys each effective setting', () => {
    const f = fixture();
    const identity = engineIdentity(f);
    expect(identity.hash).toBe(hash(JSON.stringify(identity.engine)));
    expect(identity.engine).toMatchObject({ overlay: expect.any(Number), baseFormat: 2 });
    expect(engineIdentity(f)).toEqual(identity);
    expect(engineIdentity(f, { CODEGRAPH_PARSE_TIMEOUT_MS: 'invalid' })).toEqual(identity);
    expect(engineIdentity(f, { CODEGRAPH_PARSE_TIMEOUT_MS: '10000', CODEGRAPH_VALUE_REFS: '1' })).toEqual(identity);
    expect(engineIdentity(f, { CODEGRAPH_PARSE_TIMEOUT_MS: '15000' }).hash).not.toBe(identity.hash);
    expect(engineIdentity(f, { CODEGRAPH_VALUE_REFS: '0' }).hash).not.toBe(identity.hash);
    expect(engineIdentity(f, { CODEGRAPH_AMBIGUOUS_NAME_CEILING: '0' }).hash).toBe(identity.hash);
    expect(engineIdentity(f, { CODEGRAPH_AMBIGUOUS_NAME_CEILING: 'abc' }).hash).toBe(identity.hash);
    expect(engineIdentity(f, { CODEGRAPH_AMBIGUOUS_NAME_CEILING: '499' }).hash).not.toBe(identity.hash);
  });

  test('requires an explicit shared config for query and sync', () => {
    const f = fixture();
    const xdg = path.join(f.root, 'xdg');
    const implicitConfig = path.join(xdg, 'codegraph', 'shared.json');
    const gitTrace = path.join(f.root, 'git-trace');
    const standalone = {
      CODEGRAPH_SHARED_CONFIG: undefined, XDG_CONFIG_HOME: xdg, GIT_TRACE2_EVENT: gitTrace,
    };
    f.success(['init', '--yes', '--local-only'], standalone);
    fs.mkdirSync(path.dirname(implicitConfig), { recursive: true });
    jsonFile(implicitConfig, f.listed(path.join(f.consumer, olderEngine), 4));
    fs.writeFileSync(gitTrace, '');
    expect(f.success(['query', 'sharedConsumerFixture', '--json'], standalone)).toContain('sharedConsumerFixture');
    fs.writeFileSync(path.join(f.source, 'main.ts'), 'export function standaloneEdited() { return 2; }\n');
    f.success(['sync'], standalone);
    expect(f.success(['query', 'standaloneEdited', '--json'], standalone)).toContain('standaloneEdited');

    const sharedCalls = () => fs.readFileSync(gitTrace, 'utf8').split('\n').filter(line =>
      line.includes('"event":"start"') && JSON.parse(line).argv?.includes('--no-optional-locks'));
    expect(sharedCalls()).toEqual([]);
    expect(f.log()).toEqual([]);

    const explicit = f.run(['query', 'standaloneEdited', '--json'], {
      ...standalone, CODEGRAPH_SHARED_CONFIG: implicitConfig,
    });
    expect(explicit.status).toBe(1);
    expect(explicit.stderr).toContain('base-missing:');
    expect(sharedCalls().length).toBeGreaterThan(0);
  });

  test.each([['init', '--yes'], ['index'], ['sync'], ['query', 'sharedConsumerFixture']])(
    'refreshes a stale source list before %j can take a standalone path', (...args) => {
      const f = fixture();
      const store = path.join(f.consumer, olderEngine);
      jsonFile(f.shared, f.listed(store, 4, false));
      jsonFile(f.latest, f.listed(store, 5));
      expectBaseMissing(f, args);
      expect(f.log()).toEqual(['sources']);
      expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ mode: 'shared', state: 'base-missing', repo, store });
    },
  );

  test.each([['init', '--yes'], ['index'], ['sync'], ['query', 'sharedConsumerFixture']])(
    'uses a newer image source list when a refresh fails before %j', (...args) => {
      const f = fixture();
      jsonFile(f.shared, f.listed(path.join(f.consumer, olderEngine), 4, false));
      jsonFile(f.imageList, { revision: 5, sources: [{ repo, defaultBranch: 'main' }] });
      expectBaseMissing(f, args);
      expect(f.log()).toEqual(['sources']);
    },
  );

  test('keeps standalone init when the newest held list does not name the checkout', () => {
    const f = fixture();
    jsonFile(f.shared, f.listed(path.join(f.consumer, olderEngine), 5, false));
    jsonFile(f.imageList, { revision: 4, sources: [{ repo, defaultBranch: 'main' }] });
    f.success(['init', '--yes', '--local-only']);
    expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(true);
    expect(JSON.parse(f.success(['status', '--json']))).not.toHaveProperty('mode');
  }, 50_000);

  const originTable: {
    version: number;
    cases: Array<{
      name: string;
      urls: string[];
      listedRepo: string;
      alsoListedRepo?: string;
      normalized: string | null;
      effectiveUrl?: string;
      rewrite?: [string, string];
      standalone?: boolean;
      sources?: string[];
    }>;
  } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/shared-origin-cases.json'), 'utf8'));
  expect(originTable.version).toBe(1);

  function configureOrigin(f: Fixture, { urls, rewrite, effectiveUrl }: typeof originTable.cases[number]): void {
    git(f.source, 'config', '--local', '--unset-all', 'remote.origin.url');
    for (const url of urls) git(f.source, 'config', '--local', '--add', 'remote.origin.url', url);
    if (rewrite) git(f.source, 'config', '--local', ...rewrite);
    if (effectiveUrl) {
      expect(execFileSync('git', ['-C', f.source, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim())
        .toBe(effectiveUrl);
    }
  }

  test.each(originTable.cases)('classifies origin before extraction: $name', (row) => {
    const { listedRepo, alsoListedRepo, normalized, standalone = false, sources = normalized === null ? [] : ['sources'] } = row;
    const f = fixture();
    configureOrigin(f, row);
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, f.listed(store, 4, false));
    jsonFile(f.latest, {
      ...f.listed(store, 5, false),
      repositories: [...(alsoListedRepo ? [alsoListedRepo] : []), listedRepo].map(repo => ({ repo, defaultBranch: 'main' })),
    });
    fs.writeFileSync(f.trace, '');

    const result = f.run(['init', '--yes', '--local-only'], { CODEGRAPH_TRACE_PARSE: f.trace });
    const output = result.stderr + result.stdout;
    const baseMissing = /base-missing:.*codegraph-bases prepare/.test(output);
    const selected = !standalone && baseMissing
      ? JSON.parse(f.success(['status', '--json'])).repo
      : undefined;
    expect({
      status: result.status,
      baseMissing,
      sources: f.log(),
      extraction: fs.readFileSync(f.trace, 'utf8').trim().split('\n').filter(Boolean),
      normalized: checkoutOrigin(f.source, [listedRepo, ...(alsoListedRepo ? [alsoListedRepo] : [])]),
      selected,
      standaloneDatabase: fs.existsSync(path.join(f.index, 'codegraph.db')),
    }, output).toEqual({
      status: standalone ? 0 : 1,
      baseMissing: !standalone,
      sources,
      normalized,
      selected: standalone ? undefined : listedRepo,
      extraction: standalone ? ['main.ts'] : [],
      standaloneDatabase: standalone,
    });
  }, 50_000);

  const changedSpellings = [
    'leading slash in an SCP fetch path',
    'leading double slash after the pod insteadOf rewrite',
    'three leading slashes in a fetch URL',
    'git+ssh scheme',
    'ssh+git scheme',
    'Git cache rewrite preserves the listed checkout',
    'insteadOf expands the fetch URL away from a listed repository',
  ].map(name => {
    const row = originTable.cases.find(entry => entry.name === name);
    if (!row || row.standalone) throw new Error(`Missing listed origin fixture: ${name}`);
    return row;
  });

  test.each(changedSpellings.flatMap(row => ['refreshed', 'image'].flatMap(source =>
    ['init', 'index', 'sync'].map(command => ({ name: row.name, row, source, command })),
  )))('refuses $command for $name from the $source source list', ({ row, source, command }) => {
    const f = fixture();
    configureOrigin(f, row);
    const store = path.join(f.consumer, olderEngine);
    const repositories = [{ repo: row.listedRepo, defaultBranch: 'main' }];
    jsonFile(f.shared, f.listed(store, 4, false));
    if (source === 'image') jsonFile(f.imageList, { revision: 5, sources: repositories });
    else jsonFile(f.latest, { store, listRevision: 5, repositories });

    expectBaseMissing(f, command === 'init' ? ['init', '--yes', '--local-only'] : [command]);
    expect(f.log()).toEqual(['sources']);
  }, 50_000);

  test('classifies origin before extraction: duplicate GitHub aliases refuse', () => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    const config = f.listed(store, 5);
    config.repositories.push({ repo: 'ssh.github.com/Example/Shared-Consumer', defaultBranch: 'main' });
    jsonFile(f.shared, config);
    fs.writeFileSync(f.trace, '');

    const result = f.run(['init', '--yes', '--local-only'], { CODEGRAPH_TRACE_PARSE: f.trace });
    const output = result.stderr + result.stdout;
    expect({
      status: result.status,
      invalidList: output.includes('Invalid or repeated repository'),
      extraction: fs.readFileSync(f.trace, 'utf8'),
    }, output).toEqual({ status: 1, invalidList: true, extraction: '' });
  });

  test('rejects store-reserved hosts before shared checkout admission or base installation', () => {
    const f = fixture();
    const { store, engine } = prepared(f);
    f.success(['init', '--force', '--yes']);
    const regularEntries = (directory: string) => fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => entry.name);
    const forkEntries = new Set([...regularEntries(path.join(f.root, `build-${engine}-0`)), ...regularEntries(store)]);
    expect([...forkEntries].sort()).toEqual(['build.lock', 'rebuild.lock']);
    // The Go store's updateMarksRead publishes this receipt under the engine root
    // with the adjacent lock. The fork's release guard reads the same receipt.
    const marks = path.join(store, 'marks-read');
    fs.writeFileSync(marks, '{}');
    fs.writeFileSync(`${marks}.lock`, '');
    const occupied = regularEntries(store).sort();
    expect(occupied).toEqual(['marks-read', 'marks-read.lock', 'rebuild.lock']);
    const reservedHosts = [
      ...new Set([...forkEntries, ...occupied]),
      // The remaining names in Legion's ValidateRepo share the wider store namespace.
      'list', 'grant-probe', 'gc.lock', 'shared.json', 'sources.lock', 'pending-index-deletions', '.engine-locks', engine,
    ];
    const selectOnly = (host: string) => {
      const id = `${host}/team/demo`;
      const origin = `https://${id}.git`;
      git(f.source, 'remote', 'set-url', 'origin', origin);
      jsonFile(f.shared, { store, repositories: [{ repo: id, sourceClone: f.source, defaultBranch: 'main' }] });
      return { id, origin };
    };
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', f.shared);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', undefined);
    vi.stubEnv('CODEGRAPH_BASES_BUCKETS', undefined);
    try {
      const { id } = selectOnly('mirror.lock');
      expect(sharedCheckout(f.source)?.repoDir).toBe(path.join(store, id));
      for (const host of reservedHosts) {
        for (const spelling of [host, host.toUpperCase()]) {
          const { origin } = selectOnly(spelling);
          expect.soft(normalizeOrigin(origin), spelling).toBeNull();
          expect.soft(() => sharedCheckout(f.source, { checkUnlistedOverlay: true }), spelling)
            .toThrow('Invalid or repeated repository');
        }
      }
    } finally { vi.unstubAllEnvs(); }

    const { id } = selectOnly('marks-read');
    const traceEnv = { CODEGRAPH_TRACE_PARSE: f.trace };
    fs.writeFileSync(f.trace, '');
    const commands = f.log();
    for (const args of [['query', 'sharedConsumerFixture', '--json'], ['base', 'build', '--repo', id]]) {
      const result = f.run(args, traceEnv);
      expect.soft(result.status).toBe(1);
      expect.soft(result.stderr + result.stdout).toContain('Invalid or repeated repository');
    }
    expect(f.log()).toEqual(commands);
    expect(fs.readFileSync(f.trace, 'utf8')).toBe('');
    expect(regularEntries(store).sort()).toEqual(occupied);
    expect(fs.readFileSync(marks, 'utf8')).toBe('{}');
  }, 120_000);

  test('builds a base under its listed name after a GitHub fetch rewrite', () => {
    const f = fixture();
    const listedRepo = 'github.com/Example/Shared-Consumer';
    const store = path.join(f.consumer, olderEngine);
    git(f.source, 'remote', 'set-url', 'origin', `https://${listedRepo}.git`);
    git(f.source, 'config', '--local', 'url.ssh://git@ssh.github.com:443/.insteadOf', 'https://github.com/');
    jsonFile(f.shared, { store, repositories: [{ repo: listedRepo, defaultBranch: 'main', sourceClone: f.source }] });
    fs.writeFileSync(f.trace, '');

    const result = f.run(['base', 'build', '--repo', listedRepo], { CODEGRAPH_TRACE_PARSE: f.trace });
    const repoDir = path.join(store, listedRepo);
    const newest = path.join(repoDir, 'newest');
    const manifest = fs.existsSync(newest) ? JSON.parse(fs.readFileSync(path.join(
      repoDir, 'bases', fs.readFileSync(newest, 'utf8').trim(), 'manifest.json',
    ), 'utf8')) : undefined;
    expect({
      status: result.status,
      publishedRepo: manifest?.repo,
      extraction: fs.readFileSync(f.trace, 'utf8').trim().split('\n').filter(Boolean),
    }, result.stderr + result.stdout).toEqual({ status: 0, publishedRepo: listedRepo, extraction: ['main.ts'] });
  }, 50_000);

  const buckets = { 'us-west1': 'fixture-west', 'us-central1': 'fixture-central' };
  const managedEnv = { CODEGRAPH_BASES_BUCKETS: 'us-west1=fixture-west,us-central1=fixture-central' };
  const sourceRow = { repo, defaultBranch: 'main', repositoryId: 12345 };

  test.each([
    ['init', '--yes', '--local-only'], ['index', '--quiet'], ['sync', '--quiet'],
  ])('rechecks the published list under its lock before %s admits standalone work', async (command, ...args) => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    const database = path.join(f.index, 'codegraph.db');
    const fifo = path.join(f.root, 'before-admission');
    const lock = path.join(f.consumer, 'sources.lock');
    const replacement = path.join(f.consumer, 'shared.next');

    if (command !== 'init') {
      f.success(['init', '--yes', '--local-only'], { CODEGRAPH_SHARED_CONFIG: undefined });
      fs.writeFileSync(path.join(f.source, 'main.ts'), 'export function shouldNeverParse() { return 2; }\n');
    }
    const before = fs.existsSync(database) ? fs.readFileSync(database) : null;
    fs.writeFileSync(f.trace, '');
    jsonFile(f.shared, { ...f.listed(store, 4, false), buckets });
    jsonFile(f.latest, { ...f.listed(store, 4, false), buckets });
    jsonFile(replacement, { store, buckets, listRevision: 5, repositories: [sourceRow] });
    execFileSync('mkfifo', [fifo]);
    fs.closeSync(fs.openSync(lock, 'a'));

    const worker = start(f, f.source, lock, [command, ...args], {
      ...managedEnv, CODEGRAPH_TEST_HOLD_BEFORE_ADMISSION: fifo, CODEGRAPH_TRACE_PARSE: f.trace,
    });
    let writer: number | undefined;
    try {
      await expect.poll(() => {
        try {
          writer = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;
          return false;
        }
      }, { timeout: 8_000 }).toBe(true);
      expect(f.log()).toEqual(['sources']);
      expect(JSON.parse(fs.readFileSync(f.shared, 'utf8')).listRevision).toBe(4);

      const unlock = holdLock(lock, 'wait-exclusive');
      try {
        fs.writeSync(writer!, '1');
        await expectLockWait([worker]);
        fs.renameSync(replacement, f.shared);
        expect(JSON.parse(fs.readFileSync(f.shared, 'utf8')).listRevision).toBe(5);
      } finally {
        unlock();
      }
      const result = await worker.done;
      expect(fs.readFileSync(worker.event, 'utf8')).toBe('acquired');
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/base-missing:.*codegraph-bases prepare/);
      expect(fs.readFileSync(f.trace, 'utf8')).toBe('');
      if (before) expect(fs.readFileSync(database).equals(before)).toBe(true);
      else expect(fs.existsSync(database)).toBe(false);
    } finally {
      if (writer !== undefined) fs.closeSync(writer);
      if (worker.child.exitCode === null) worker.child.kill('SIGKILL');
      await worker.done;
    }
  }, 30_000);

  test.each(['invalid configuration', 'unsafe publication lock'])('reports %s even during quiet sync', (problem) => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, f.listed(store, 4, false));
    jsonFile(f.latest, f.listed(store, 4, false));
    if (problem === 'invalid configuration') {
      jsonFile(f.shared, { store, repositories: null });
    } else {
      fs.symlinkSync(f.shared, path.join(f.consumer, 'sources.lock'));
    }
    const result = f.run(['sync', '--quiet'], { CODEGRAPH_TRACE_PARSE: f.trace });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(problem === 'invalid configuration' ? 'Expected repositories array' : 'sources.lock');
    expect(fs.existsSync(f.trace)).toBe(false);
  });

  test('uses a newer managed image list even when refresh succeeds with an older copy', () => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, { ...f.listed(store, 4, false), buckets });
    jsonFile(f.latest, { ...f.listed(store, 4, false), buckets });
    jsonFile(f.imageList, { buckets, revision: 5, sources: [sourceRow] });
    const result = f.run(['init', '--yes'], { ...managedEnv, CODEGRAPH_TRACE_PARSE: f.trace });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain('base-missing:');
    expect(f.log()).toEqual(['sources']);
    expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(false);
    expect(fs.existsSync(f.trace)).toBe(false);
  });

  test('builds an unlisted checkout when a newer image belongs to another bucket pair', () => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, { ...f.listed(store, 4, false), buckets });
    jsonFile(f.imageList, { buckets: { ...buckets, 'us-west1': 'other-west' }, revision: 5, sources: [sourceRow] });
    f.success(['init', '--yes', '--local-only'], { ...managedEnv, CODEGRAPH_TRACE_PARSE: f.trace });
    expect(f.log()).toEqual(['sources']);
    expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(true);
    expect(fs.readFileSync(f.trace, 'utf8').trim().split('\n')).toContain('main.ts');
  });

  test.each([
    ['init', '--yes', '--local-only'], ['index', '--quiet'], ['sync', '--quiet'],
  ])('refuses %s when the only list naming the checkout lacks bucket provenance', (command, ...args) => {
    const f = fixture();
    const database = path.join(f.index, 'codegraph.db');
    if (command !== 'init') {
      f.success(['init', '--yes', '--local-only'], { CODEGRAPH_SHARED_CONFIG: undefined });
      fs.writeFileSync(path.join(f.source, 'main.ts'), 'export function shouldNeverParse() { return 2; }\n');
    }
    const before = command === 'init' ? null : fs.readFileSync(database);
    jsonFile(f.shared, f.listed(path.join(f.consumer, olderEngine), 4));

    const result = f.run([command, ...args], { ...managedEnv, CODEGRAPH_TRACE_PARSE: f.trace });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toMatch(/base-missing:.*bucket provenance/);
    expect(f.log()).toEqual(['sources']);
    expect(fs.existsSync(f.trace)).toBe(false);
    if (before) expect(fs.readFileSync(database).equals(before)).toBe(true);
    else expect(fs.existsSync(database)).toBe(false);
  });

  test.each(['published', 'image'])('uses a verified %s list to establish absence despite missing bucket provenance', (kind) => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, f.listed(store, 4));
    // Revision 4 is from an unknown pair. It cannot outrank verified revision 3.
    if (kind === 'published') jsonFile(f.latest, { ...f.listed(store, 3, false), buckets });
    else jsonFile(f.imageList, { buckets, revision: 3, sources: [] });

    f.success(['init', '--yes', '--local-only'], { ...managedEnv, CODEGRAPH_TRACE_PARSE: f.trace });
    expect(f.log()).toEqual(['sources']);
    expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(true);
    expect(fs.readFileSync(f.trace, 'utf8').trim().split('\n')).toContain('main.ts');
  });

  test('refuses to build a base with consumer config and no source clone', () => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, f.listed(store, 4));
    const result = f.run(['base', 'build', '--repo', repo]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('sourceClone');
    expect(fs.existsSync(store)).toBe(false);
  });

  test.each(['withdrawal after write', 'failed write'])('base build report keeps its delivery outcome after %s', arm => {
    const f = fixture();
    const store = path.join(f.consumer, 'build-store');
    const repoDir = path.join(store, repo);
    jsonFile(f.shared, { store, repositories: [{ repo, defaultBranch: 'main', sourceClone: f.source }] });
    const stdout = path.join(f.root, 'report.out');
    const witness = path.join(f.root, 'report-write.json');
    const fd = fs.openSync(stdout, 'w');
    let result: ReturnType<typeof f.run>;
    try {
      result = spawnSync(process.execPath, cliArgs(f.preload, ['base', 'build', '--repo', repo]), {
        cwd: f.source,
        env: { ...f.env, FIXTURE_BASE_REPORT: JSON.stringify({ arm, repoDir, witness }) },
        encoding: 'utf8', stdio: ['ignore', fd, 'pipe'], timeout: 40_000,
      });
    } finally { fs.closeSync(fd); }

    expect(result.error, result.stderr).toBeUndefined();
    const { generation, accepted } = JSON.parse(fs.readFileSync(witness, 'utf8'));
    const output = fs.readFileSync(stdout);
    const newest = path.join(repoDir, 'newest');
    expect(output.length).toBe(accepted);
    expect(fs.existsSync(path.join(repoDir, 'newest.pending'))).toBe(false);
    if (arm === 'withdrawal after write') {
      expect(output.toString()).toContain(`Shared base ${generation}`);
      expect(fs.existsSync(path.join(repoDir, 'withdrawn', generation))).toBe(true);
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(newest, 'utf8').trim()).toBe(generation);
    } else {
      expect(accepted).toBe(0);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('fixture refused the base report write');
      expect(fs.existsSync(newest)).toBe(false);
    }
  }, 60_000);

  test('refuses an explicit generation when the checkout is no longer listed', () => {
    const f = fixture();
    jsonFile(f.shared, f.listed(path.join(f.consumer, olderEngine), 4, false));
    jsonFile(f.latest, f.listed(path.join(f.consumer, olderEngine), 5, false));
    expectBaseMissing(f, ['init', '--yes', '--base', absent]);
  });

  test('refreshes an unindexed checkout before reporting status', () => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, f.listed(store, 4, false));
    jsonFile(f.latest, f.listed(store, 5));
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ mode: 'shared', state: 'base-missing', repo, store });
    expect(f.log()).toEqual(['sources']);
  });

  test('binds the exact requested generation, registers it durably, and refreshes usage on read', () => {
    const f = fixture();
    const { engine, store, repoDir, generations: [first, second], newest } = prepared(f, 2);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    expect(JSON.parse(f.success(['status', '--json'])).generation).toBe(second);
    const preparedFirst = prepareRegistration(f.source, registration, first!, engine);
    const preparedSecond = prepareRegistration(f.source, registration, second!, engine);
    const secondCheckout = path.join(f.root, 'second-checkout');
    git(f.source, 'worktree', 'add', '--detach', secondCheckout);
    const otherCheckoutPin = prepareRegistration(secondCheckout, registration, first!, engine);
    const savedOtherPin = fs.readFileSync(otherCheckoutPin, 'utf8');
    fs.writeFileSync(newest, 'malformed pointer not used by explicit init');
    f.success(['init', '--yes', '--base', first!]);
    expect(fs.existsSync(preparedFirst)).toBe(false);
    expect(fs.existsSync(preparedSecond)).toBe(true);
    expect(fs.readFileSync(otherCheckoutPin, 'utf8')).toBe(savedOtherPin);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(first);
    fs.unlinkSync(newest);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({
      mode: 'shared', repo, store, engine, generation: first, differences: 0, state: 'ready', indexPath: f.index,
    });
    const saved = JSON.parse(fs.readFileSync(registration, 'utf8'));
    expect(saved).toEqual({
      checkout: fs.realpathSync(f.source), directory: f.index, generation: first, engine, lastCommand: expect.any(Number),
    });
    jsonFile(registration, { ...saved, lastCommand: 1 });
    expect(f.success(['files'])).toContain('main.ts');
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).lastCommand).toBeGreaterThan(1);
  }, 60_000);

  test('binds a shared overlay to the original directory even when a copy carries its token', () => {
    const f = fixture();
    const { overlay, repoDir } = prepared(f);
    f.success(['init', '--yes']);
    const tokenName = '.codegraph-directory-id';
    const checkoutToken = fs.readFileSync(path.join(f.source, tokenName), 'utf8');
    const indexToken = fs.readFileSync(path.join(f.index, tokenName), 'utf8');
    expect(checkoutToken).toMatch(/^[0-9a-f]{32}$/);
    expect(indexToken).toMatch(/^[0-9a-f]{32}$/);
    expect(checkoutToken).not.toBe(indexToken);
    expect(execFileSync('git', ['-C', f.source, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
    const args = ['query', 'sharedConsumerFixture', '--json'];
    expect(f.success(args)).toContain('sharedConsumerFixture');

    const registration = readyRegistration(f.index, repoDir);
    const receipts = [overlay, registration, path.join(f.index, '.shared-overlay-owner')];
    const before = receipts.map(name => fs.readFileSync(name));
    const copy = path.join(f.root, 'checkout-copy');
    execFileSync('cp', ['-a', f.source, copy]);
    expect(fs.statSync(copy).ino).not.toBe(fs.statSync(f.source).ino);
    expect(fs.readFileSync(path.join(copy, tokenName), 'utf8')).toBe(checkoutToken);
    for (const command of [args, ['init', '--yes', '--force'], ['sync'], ['uninit', '--force']]) {
      const refused = f.run(command, {}, copy);
      expect(refused.status, refused.stderr + refused.stdout).toBe(1);
      expect(refused.stderr).toContain('checkout ownership is unknown');
      expect(refused.stderr).toContain(JSON.stringify(f.source));
      expect(refused.stderr).toContain(JSON.stringify(copy));
    }
    expect(receipts.map(name => fs.readFileSync(name))).toEqual(before);
    expect(f.success(args)).toContain('sharedConsumerFixture');
  }, 60_000);

  test('checks a copied index directory before refreshing marks when only an older overlay exists', () => {
    const f = fixture();
    const { overlay, store, repoDir, generations: [generation] } = prepared(f);
    f.success(['init', '--yes']);
    const older = path.join(f.index, `overlay-${olderEngine}.db`);
    fs.renameSync(overlay, older);
    fs.writeFileSync(path.join(repoDir, 'bases', generation!, 'source-bucket'), 'test-fallback');

    const copy = path.join(f.root, 'copy');
    fs.cpSync(f.source, copy, { recursive: true });
    const copiedIndex = path.join(copy, '.codegraph');
    const copiedOverlay = path.join(copiedIndex, path.basename(older));
    expect(fs.existsSync(path.join(copiedIndex, path.basename(overlay)))).toBe(false);
    const proof = [older, copiedOverlay, ...[f.index, copiedIndex].flatMap(directory =>
      ['.codegraph-directory-id', '.shared-overlay-owner'].map(name => path.join(directory, name)))];
    const before = proof.map(name => fs.readFileSync(name));
    const witness = path.join(store, 'marks-write');
    const marks = `marks --store ${f.consumer}`;

    const original = f.run(['status', '--json'], { FIXTURE_WITHDRAW: witness });
    expect(original.status, original.stderr).toBe(0);
    expect(JSON.parse(original.stdout)).toMatchObject({ state: 'not-initialized', generation });
    expect(f.log()).toEqual([marks]);
    expect(fs.statSync(witness).isFile()).toBe(true);
    fs.unlinkSync(witness);

    const copied = f.run(['status', '--json'], { FIXTURE_WITHDRAW: witness }, copy);
    expect.soft(copied.status, copied.stdout + copied.stderr).toBe(1);
    expect.soft(copied.stderr).toContain('the same directory token is visible');
    expect.soft(copied.stderr).toContain(f.source);
    expect.soft(copied.stderr).toContain(copy);
    expect.soft(f.log()).toEqual([marks]);
    expect.soft(fs.existsSync(witness)).toBe(false);
    expect(proof.map(name => fs.readFileSync(name))).toEqual(before);
  }, 60_000);

  test('records an older overlay move before refreshing marks and rejects a copy restored at the old path', () => {
    const f = fixture();
    const { overlay, store, repoDir, generations: [generation] } = prepared(f);
    f.success(['init', '--yes']);
    fs.renameSync(overlay, path.join(f.index, `overlay-${olderEngine}.db`));
    fs.writeFileSync(path.join(repoDir, 'bases', generation!, 'source-bucket'), 'test-fallback');
    const copy = path.join(f.root, 'saved-copy');
    const moved = path.join(f.root, 'moved');
    const receipt = readyRegistration(f.index, repoDir);
    const witness = path.join(store, 'marks-write');
    fs.cpSync(f.source, copy, { recursive: true });
    fs.renameSync(f.source, moved);

    const original = f.run(['status', '--json'], { FIXTURE_WITHDRAW: witness }, moved);
    expect(original.status, original.stderr).toBe(0);
    expect(JSON.parse(original.stdout)).toMatchObject({ state: 'not-initialized', generation });
    expect(fs.statSync(witness).isFile()).toBe(true);
    const movedIndex = path.join(moved, '.codegraph');
    const owner = fs.readFileSync(path.join(movedIndex, '.shared-overlay-owner'), 'utf8');
    expect.soft(JSON.parse(owner.slice(3))).toMatchObject({ checkout: { path: moved }, index: { path: movedIndex } });
    expect.soft(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toMatchObject({ checkout: moved, directory: movedIndex });

    fs.unlinkSync(witness);
    fs.renameSync(copy, f.source);
    const copied = f.run(['status', '--json'], { FIXTURE_WITHDRAW: witness });
    expect.soft(copied.status, copied.stdout + copied.stderr).toBe(1);
    expect.soft(copied.stderr).toContain('the same directory token is visible');
    expect.soft(copied.stderr).toContain(moved);
    expect.soft(f.log()).toEqual([`marks --store ${f.consumer}`]);
    expect(fs.existsSync(witness)).toBe(false);
  }, 60_000);

  test.each(['diagnostic recovery', 'missing owner marker'])('a new owner replaces copied tokens after %s', recovery => {
    const f = fixture();
    const { overlay, repoDir } = prepared(f);
    f.success(['init', '--yes']);
    const token = '.codegraph-directory-id';
    const registration = readyRegistration(f.index, repoDir);
    const originals = [path.join(f.source, token), path.join(f.index, token), overlay,
      registration, path.join(f.index, '.shared-overlay-owner')];
    const before = originals.map(name => fs.readFileSync(name));
    const copiedTokens = before.slice(0, 2).map(value => value.toString('utf8'));
    const copy = path.join(f.root, 'copy');
    execFileSync('cp', ['-a', f.source, copy]);
    const args = ['init', '--yes', '--force'];
    if (recovery === 'diagnostic recovery') {
      const query = f.run(['query', 'sharedConsumerFixture', '--json'], {}, copy);
      const force = f.run(args, {}, copy);
      expect(query.status).toBe(1);
      expect(force.status).toBe(1);
      const commands = (stderr: string) => stderr.split('\n').filter(line => line.startsWith('  ')).map(line => line.trim());
      const steps = commands(force.stderr);
      expect(steps).toHaveLength(4);
      expect(commands(query.stderr)).toEqual(steps);
      fs.writeFileSync(path.join(f.root, 'bin', 'codegraph'), '#!/bin/sh\n' +
        'exec "$FIXTURE_NODE" ' + WASM_RUNTIME_FLAGS.join(' ') + ' --require "$FIXTURE_PRELOAD" "$FIXTURE_CLI" "$@"\n', { mode: 0o700 });
      execFileSync('sh', ['-ec', steps.join('\n')], {
        cwd: copy,
        env: { ...f.env, FIXTURE_NODE: process.execPath, FIXTURE_PRELOAD: f.preload, FIXTURE_CLI: cli },
      });
      const saved = fs.readdirSync(f.root).find(name => name.startsWith('codegraph-copy.'));
      expect(saved).toBeDefined();
      expect(fs.readFileSync(path.join(f.root, saved!, '.codegraph', token), 'utf8')).toBe(copiedTokens[1]);
    } else {
      fs.unlinkSync(path.join(copy, '.codegraph', '.shared-overlay-owner'));
      const init = f.run(args, {}, copy);
      expect(init.status, init.stderr).toBe(0);
    }
    const fresh = [copy, path.join(copy, '.codegraph')].map(directory => fs.readFileSync(path.join(directory, token), 'utf8'));
    expect(fresh[0]).not.toBe(fresh[1]);
    for (const value of fresh) {
      expect(value).toMatch(/^[0-9a-f]{32}$/);
      expect(copiedTokens, 'the new owner inherited a directory token').not.toContain(value);
    }
    expect(originals.map(name => fs.readFileSync(name))).toEqual(before);
    expect(f.run(['query', 'sharedConsumerFixture', '--json'], {}, copy).stdout).toContain('sharedConsumerFixture');
  }, 60_000);

  test.each([false, true])('keeps the checkout token when another index directory gets a new owner (moved=%s)', moved => {
    const f = fixture();
    prepared(f);
    f.success(['init', '--yes']);
    const token = '.codegraph-directory-id';
    const checkoutToken = fs.readFileSync(path.join(f.source, token), 'utf8');
    const indexToken = fs.readFileSync(path.join(f.index, token), 'utf8');
    const alternate = '.codegraph-alt';
    fs.appendFileSync(path.join(f.source, '.git', 'info', 'exclude'), '\nplain-directory/\nlink-to-file\ndangling-link\n');
    fs.mkdirSync(path.join(f.source, 'plain-directory'));
    fs.symlinkSync('main.ts', path.join(f.source, 'link-to-file'));
    fs.symlinkSync('missing-directory', path.join(f.source, 'dangling-link'));
    const checkout = moved ? path.join(f.root, 'relocated-before-init') : f.source;
    if (moved) fs.renameSync(f.source, checkout);
    const directory = path.join(checkout, alternate);
    const init = f.run(['init', '--yes'], { CODEGRAPH_DIR: alternate }, checkout);
    expect(init.status, init.stderr).toBe(0);
    expect(fs.readFileSync(path.join(checkout, token), 'utf8'), 'initializing a sibling index rotated the live checkout token').toBe(checkoutToken);
    const first = path.join(checkout, '.codegraph');
    if (moved) {
      expect(init.stderr).toContain(JSON.stringify(f.source));
      expect(init.stderr).toContain(JSON.stringify(checkout));
      const owner = fs.readFileSync(path.join(first, '.shared-overlay-owner'), 'utf8');
      expect(JSON.parse(owner.slice(3)).checkout.path).toBe(checkout);
    }
    const fresh = fs.readFileSync(path.join(directory, token), 'utf8');
    expect(fresh).toMatch(/^[0-9a-f]{32}$/);
    expect([checkoutToken, indexToken]).not.toContain(fresh);
    expect(fs.readFileSync(path.join(first, token), 'utf8')).toBe(indexToken);
    const status = f.run(['status', '--json'], {}, checkout);
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).state).toBe('ready');
    const sync = f.run(['sync'], {}, checkout);
    expect(sync.status, sync.stderr).toBe(0);
    const secondary = f.run(['status', '--json'], { CODEGRAPH_DIR: alternate }, checkout);
    expect(secondary.status, secondary.stderr).toBe(0);
    expect(JSON.parse(secondary.stdout).state).toBe('ready');
  }, 60_000);

  test.skipIf(process.getuid?.() === 0).each(['missing', 'empty'])('refuses a second index while the original index is inaccessible (alternate=%s)', async alternateState => {
    const f = fixture();
    const { repoDir, store, generations: [generation] } = prepared(f);
    f.success(['init', '--yes']);
    const token = path.join(f.source, '.codegraph-directory-id');
    const checkoutToken = fs.readFileSync(token);
    const owner = path.join(f.index, '.shared-overlay-owner');
    const mode = fs.statSync(f.index).mode & 0o777;
    const alternate = { CODEGRAPH_DIR: '.codegraph-alt' };
    const alternatePath = path.join(f.source, alternate.CODEGRAPH_DIR);
    const existing = alternateState === 'empty';
    if (existing) fs.mkdirSync(alternatePath);
    fs.writeFileSync(path.join(repoDir, 'bases', generation!, 'source-bucket'), 'test-fallback');
    const marksWrite = path.join(store, 'forbidden-marks-write');
    const watched = [f.source, ...(existing ? [alternatePath] : []), store];
    const events: string[] = [];
    // Receive a creation and a removal on each watch. Repeating this after
    // init also drains events queued by the child before it exited.
    const sentinel = 'watch-sentinel';
    const drain = async () => {
      for (const directory of watched) {
        const filename = path.join(directory, sentinel);
        const rename = `rename ${path.relative(f.root, filename)}`;
        const count = () => events.filter(event => event === rename).length;
        const before = count();
        fs.writeFileSync(filename, '');
        await expect.poll(count).toBe(before + 1);
        fs.unlinkSync(filename);
        await expect.poll(count).toBe(before + 2);
      }
    };
    const init = await (async () => {
      const watchers: fs.FSWatcher[] = [];
      fs.chmodSync(f.index, 0o000);
      try {
        for (const directory of watched) {
          watchers.push(fs.watch(directory, (event, name) => {
            events.push(`${event} ${path.relative(f.root, path.join(directory, name ?? ''))}`);
          }));
        }
        await drain();
        expect(() => fs.lstatSync(owner)).toThrow(expect.objectContaining({ code: 'EACCES' }));
        events.length = 0;
        const result = f.run(['init', '--yes'], { ...alternate, FIXTURE_WITHDRAW: marksWrite });
        await drain();
        return result;
      } finally {
        for (const watcher of watchers) watcher.close();
        fs.chmodSync(f.index, mode);
      }
    })();
    const original = f.run(['query', 'sharedConsumerFixture', '--json']);
    expect({
      secondInitStatus: init.status,
      checkoutTokenUnchanged: fs.readFileSync(token).equals(checkoutToken),
      originalQueryStatus: original.status,
    }, init.stderr + original.stderr).toEqual({
      secondInitStatus: 1,
      checkoutTokenUnchanged: true,
      originalQueryStatus: 0,
    });
    expect(init.stderr).toContain(f.index);
    expect(init.stderr).toContain('checkout ownership is unknown');
    expect(original.stdout).toContain('sharedConsumerFixture');
    expect.soft(events.filter(event => !event.endsWith(`/${sentinel}`)), 'writes observed before ownership refusal').toEqual([]);
    expect(fs.existsSync(marksWrite)).toBe(false);
    expect(fs.existsSync(alternatePath)).toBe(existing);
    if (existing) expect(fs.readdirSync(alternatePath)).toEqual([]);
  }, 60_000);

  test.skipIf(process.getuid?.() === 0)('keeps a readable sibling owner after an earlier inaccessible sibling', () => {
    const f = fixture();
    prepared(f);
    const candidates = ['.codegraph-one', '.codegraph-two'];
    const alternate = '.codegraph-alt';
    for (const directory of [...candidates, alternate]) fs.mkdirSync(path.join(f.source, directory));
    const [blocked, original] = fs.readdirSync(f.source).filter(name => candidates.includes(name));
    f.success(['init', '--yes'], { CODEGRAPH_DIR: original });
    expect(fs.readdirSync(f.source).filter(name => candidates.includes(name))).toEqual([blocked, original]);
    const unreadable = path.join(f.source, blocked!);
    const token = path.join(f.source, '.codegraph-directory-id');
    const before = fs.readFileSync(token);
    fs.chmodSync(unreadable, 0o000);
    try {
      expect(() => fs.lstatSync(path.join(unreadable, '.shared-overlay-owner'))).toThrow(expect.objectContaining({ code: 'EACCES' }));
      f.success(['init', '--yes'], { CODEGRAPH_DIR: alternate });
      expect(fs.readFileSync(token)).toEqual(before);
    } finally {
      fs.chmodSync(unreadable, 0o755);
    }
  }, 60_000);

  test.each([
    { held: 'exclusive', moved: false, status: 1 },
    { held: 'shared', moved: true, status: 1 },
    { held: 'shared', moved: false, status: 0 },
  ] as const)('takes a sibling lock without waiting (held=$held, moved=$moved)', ({ held, moved, status }) => {
    const f = fixture();
    prepared(f);
    f.success(['init', '--yes']);
    const checkout = moved ? path.join(f.root, 'relocated-before-init') : f.source;
    if (moved) fs.renameSync(f.source, checkout);
    const index = path.join(checkout, '.codegraph');
    const filename = path.join(index, 'shared-init.lock');
    const owner = path.join(index, '.shared-overlay-owner');
    const token = path.join(checkout, '.codegraph-directory-id');
    const oldOwner = fs.readFileSync(owner);
    const oldToken = fs.readFileSync(token);
    const fd = fs.openSync(filename, 'r+');
    try {
      const lock = spawnSync('flock', [held === 'exclusive' ? '-xn' : '-sn', '3'], { stdio: ['ignore', 'pipe', 'pipe', fd] });
      expect(lock.status, lock.stderr.toString()).toBe(0);
      expect(spawnSync('flock', ['-xn', filename, 'true']).status).toBe(1);
      const init = spawnSync(process.execPath, cliArgs(f.preload, ['init', '--yes']), {
        cwd: checkout, env: { ...f.env, CODEGRAPH_DIR: '.codegraph-alt' }, encoding: 'utf8', timeout: 10_000,
      });
      expect(init.status, init.error?.message ?? init.stderr).toBe(status);
      if (status === 1) {
        expect(init.stderr).toContain(`Could not lock sibling overlay at ${index}`);
        expect(init.stderr).toContain('another command holds the lock');
      }
      expect(fs.readFileSync(owner)).toEqual(oldOwner);
      expect(fs.readFileSync(token)).toEqual(oldToken);
    } finally {
      fs.closeSync(fd);
    }
    if (status === 1) {
      const retry = f.run(['init', '--yes'], { CODEGRAPH_DIR: '.codegraph-alt' }, checkout);
      expect(retry.status, retry.stderr).toBe(0);
    }
  }, 60_000);

  test('refuses to refresh a sibling in a replacement checkout', () => {
    const f = fixture();
    const { repoDir } = prepared(f);
    f.success(['init', '--yes']);
    const owner = path.join(f.index, '.shared-overlay-owner');
    const registration = readyRegistration(f.index, repoDir);
    const oldOwner = fs.readFileSync(owner);
    const oldRegistration = fs.readFileSync(registration);
    const copy = path.join(f.root, 'replacement-checkout');
    execFileSync('cp', ['-a', f.source, copy]);
    const init = f.run(['init', '--yes'], {
      CODEGRAPH_DIR: '.codegraph-alt',
      FIXTURE_EXCHANGE_BEFORE_SIBLING_OPEN: JSON.stringify({ checkout: f.source, sibling: f.index, copy }),
    });
    expect(fs.existsSync(`${f.source}-original`)).toBe(true);
    expect(init.status, init.stderr).toBe(1);
    expect(init.stderr).toContain(f.source);
    expect(fs.readFileSync(owner), 'the displaced initializer rewrote the replacement owner').toEqual(oldOwner);
    expect(fs.readFileSync(registration)).toEqual(oldRegistration);
  }, 60_000);

  test('refuses a second index on a live copy of the original checkout', () => {
    const f = fixture();
    const { overlay, repoDir } = prepared(f);
    f.success(['init', '--yes']);
    const token = '.codegraph-directory-id';
    const registration = readyRegistration(f.index, repoDir);
    const files = [overlay, registration, path.join(f.index, '.shared-overlay-owner'),
      path.join(f.source, token), path.join(f.index, token)];
    const before = files.map(name => fs.readFileSync(name));
    const copy = path.join(f.root, 'copied-checkout');
    execFileSync('cp', ['-a', f.source, copy]);
    const result = f.run(['init', '--yes'], { CODEGRAPH_DIR: '.codegraph-alt' }, copy);
    expect(result.status, 'a live copy acquired a second index').toBe(1);
    expect(result.stderr).toContain(JSON.stringify(f.source));
    expect(result.stderr).toContain(JSON.stringify(copy));
    expect(fs.readFileSync(path.join(copy, token))).toEqual(before[3]);
    expect(files.map(name => fs.readFileSync(name))).toEqual(before);
  }, 60_000);

  test('a new sibling refuses when another checkout registers the root token during staging', () => {
    const f = fixture();
    const { overlay, repoDir } = prepared(f);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    const backup = path.join(f.root, 'backup');
    const contender = path.join(f.root, 'contender');
    execFileSync('cp', ['-a', f.source, backup]);
    fs.renameSync(f.source, contender);
    const query = ['query', 'sharedConsumerFixture', '--json'];
    expect(f.run(query, {}, contender).stdout).toContain('sharedConsumerFixture');
    fs.unlinkSync(registration);
    fs.renameSync(backup, f.source);
    const originalDb = fs.readFileSync(overlay);
    const evidence = path.join(f.root, 'contender-query');
    const result = f.run(['init', '--yes'], {
      CODEGRAPH_DIR: '.codegraph-alt',
      FIXTURE_REGISTER_BEFORE_PUBLICATION: JSON.stringify({ checkout: contender, evidence }),
    });
    const registered = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    expect(registered.status, registered.stderr).toBe(0);
    expect(registered.stdout).toContain('sharedConsumerFixture');
    expect(result.status, 'a new sibling published after a conflicting checkout registered').toBe(1);
    expect(result.stderr).toContain(JSON.stringify(contender));
    expect(result.stderr).toContain(JSON.stringify(f.source));
    expect(fs.existsSync(path.join(f.source, '.codegraph-alt', path.basename(overlay)))).toBe(false);
    expect(fs.readFileSync(overlay)).toEqual(originalDb);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).checkout).toBe(contender);
  }, 60_000);

  test('accepts a copied checkout as relocated once the original pathname is gone', () => {
    const f = fixture();
    const { repoDir } = prepared(f);
    f.success(['init', '--yes']);
    const args = ['query', 'sharedConsumerFixture', '--json'];
    const ordinary = f.success(args);
    const token = fs.readFileSync(path.join(f.index, '.codegraph-directory-id'), 'utf8');
    const registration = readyRegistration(f.index, repoDir);
    const oldOwnerRecord = fs.readFileSync(path.join(f.index, '.shared-overlay-owner'));
    const copy = path.join(f.root, 'relocated-checkout');
    execFileSync('cp', ['-a', f.source, copy]);
    fs.rmSync(f.source, { recursive: true });
    const relocated = f.run(args, {}, copy);
    expect(relocated.status, relocated.stderr).toBe(0);
    expect(relocated.stdout).toBe(ordinary);
    expect(relocated.stderr).toContain(JSON.stringify(f.source));
    expect(relocated.stderr).toContain(JSON.stringify(copy));
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).checkout).toBe(copy);
    const index = path.join(copy, '.codegraph');
    expect(fs.readFileSync(path.join(index, '.codegraph-directory-id'), 'utf8')).toBe(token);
    const record = fs.readFileSync(path.join(index, '.shared-overlay-owner'), 'utf8');
    const { dev, ino } = fs.statSync(index, { bigint: true });
    expect(JSON.parse(record.slice(3))).toMatchObject({
      checkout: { path: copy },
      index: { path: index, token, device: String(dev), inode: String(ino) },
    });

    // Restoring an older copy cannot hide the current binding recorded in the store.
    execFileSync('cp', ['-a', copy, f.source]);
    fs.writeFileSync(path.join(f.index, '.shared-overlay-owner'), oldOwnerRecord);
    const restored = f.run(args);
    expect(restored).toMatchObject({ status: 1, stdout: '' });
    expect(restored.stderr).toContain(JSON.stringify(copy));
    expect(restored.stderr).toContain(JSON.stringify(f.source));
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).checkout).toBe(copy);
  }, 60_000);

  test.runIf(process.getuid?.() !== 0).each(['foreign owned', 'searchable only'])(
    'accepts relocation when the old path is %s and has no token', replacement => {
    const f = fixture();
    prepared(f);
    f.success(['init', '--yes']);
    const copy = path.join(f.root, 'relocated');
    fs.renameSync(f.source, copy);
    let result: ReturnType<typeof f.run>;
    if (replacement === 'foreign owned') {
      expect(fs.statSync('/usr/share').uid).not.toBe(process.getuid?.());
      expect(fs.existsSync('/usr/share/.codegraph-directory-id')).toBe(false);
      fs.symlinkSync('/usr/share', f.source, 'dir');
      result = f.run(['query', 'sharedConsumerFixture', '--json'], {}, copy);
    } else {
      fs.mkdirSync(f.source, { mode: 0o111 });
      try {
        expect(() => fs.readdirSync(f.source)).toThrow(/EACCES/);
        result = f.run(['query', 'sharedConsumerFixture', '--json'], {}, copy);
      } finally {
        fs.chmodSync(f.source, 0o700);
      }
    }
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('sharedConsumerFixture');
    expect(result.stderr).toContain(JSON.stringify(f.source));
    expect(result.stderr).toContain(JSON.stringify(copy));
  }, 60_000);

  test('unlisted uninit refuses a restored copy whose current registration names another checkout', () => {
    const f = fixture();
    f.success(['init', '--yes'], { CODEGRAPH_SHARED_CONFIG: '' });
    const { store, repoDir, overlay } = prepared(f);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    const backup = path.join(f.root, 'backup');
    const copy = path.join(f.root, 'relocated');
    execFileSync('cp', ['-a', f.source, backup]);
    fs.renameSync(f.source, copy);
    const live = f.run(['query', 'sharedConsumerFixture', '--json'], {}, copy);
    expect(live.status, live.stderr).toBe(0);
    fs.renameSync(backup, f.source);
    const legacy = path.join(f.index, 'codegraph.db');
    const files = [overlay, legacy, registration];
    const before = files.map(name => fs.readFileSync(name));
    jsonFile(f.shared, f.listed(store, 5, false));
    jsonFile(f.latest, f.listed(store, 6, false));
    const result = f.run(['uninit', '--force']);
    expect(result.status, 'unlisted uninit removed the restored copy').toBe(1);
    expect(result.stderr).toContain(JSON.stringify(copy));
    expect(result.stderr).toContain(JSON.stringify(f.source));
    expect(files.map(name => fs.readFileSync(name))).toEqual(before);
    git(f.source, 'remote', 'remove', 'origin');
    const unknown = f.run(['uninit', '--force']);
    expect(unknown.status, unknown.stderr).toBe(1);
    expect(unknown.stderr).toContain('checkout ownership is unknown');
    expect(files.map(name => fs.readFileSync(name))).toEqual(before);
  }, 60_000);

  test('refuses an index directory replaced while the query holds it open', () => {
    const f = fixture();
    const { overlay } = prepared(f);
    f.success(['init', '--yes']);
    const args = ['query', 'sharedConsumerFixture', '--json'];
    expect(f.success(args)).toContain('sharedConsumerFixture');
    const before = fs.readFileSync(overlay);
    const result = f.run(args, { FIXTURE_EXCHANGE_OVERLAY_DIRECTORY: f.index });
    const original = `${f.index}-original`;
    expect(fs.statSync(f.index).ino).not.toBe(fs.statSync(original).ino);
    expect(result).toMatchObject({ status: 1, stdout: '' });
    expect(result.stderr).toContain('the resolved data directory changed while opening the overlay');
    expect(fs.readFileSync(overlay)).toEqual(before);
    expect(fs.readFileSync(path.join(original, path.basename(overlay)))).toEqual(before);
  }, 60_000);

  test('a displaced uninit cannot remove the replacement overlay registration', () => {
    const f = fixture();
    const { repoDir, overlay } = prepared(f);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    const backup = path.join(f.root, 'replacement-index');
    const evidence = path.join(f.root, 'registration-contender');
    fs.cpSync(f.index, backup, { recursive: true });
    const result = f.run(['uninit', '--force'], { FIXTURE_EXCHANGE_BEFORE_UNREGISTER: JSON.stringify({
      index: f.index, overlay, backup, evidence, registrationLock: path.join(repoDir, 'overlay-registration.lock'),
    }) });
    const observed = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    if (observed.contender) expect(observed.contender.stdout, observed.contender.stderr).toContain('sharedConsumerFixture');
    expect(fs.existsSync(registration), 'the displaced holder removed the replacement registration').toBe(true);
    expect(observed.lock).toBe(1);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the resolved data directory changed while opening the overlay');
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test('forced init cannot publish over a newly registered copy with the same tokens', () => {
    const f = fixture();
    const { repoDir, overlay } = prepared(f);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    const publisher = path.join(f.root, 'publisher');
    const contender = path.join(f.root, 'contender');
    const evidence = path.join(f.root, 'contender-query');
    for (const checkout of [publisher, contender]) execFileSync('cp', ['-a', f.source, checkout]);
    fs.rmSync(f.source, { recursive: true });
    // A previous process could have stopped after the overlay swap, before registration.
    fs.unlinkSync(registration);
    const publisherDb = path.join(publisher, '.codegraph', path.basename(overlay));
    const originalInode = fs.statSync(publisherDb, { bigint: true }).ino;
    const result = f.run(['init', '--yes', '--force'], {
      FIXTURE_REGISTER_BEFORE_PUBLICATION: JSON.stringify({ checkout: contender, evidence }),
    }, publisher);
    const query = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    expect(query.status, query.stderr).toBe(0);
    expect(query.stdout).toContain('sharedConsumerFixture');
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).checkout, 'forced init replaced the live copy registration').toBe(contender);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('Initialized shared index');
    expect(result.stderr).toContain(JSON.stringify(contender));
    expect(result.stderr).toContain(JSON.stringify(publisher));
    expect(fs.statSync(publisherDb, { bigint: true }).ino).toBe(originalInode);
  }, 60_000);

  test('refuses a bound overlay when its directory token is missing, malformed, or a symlink', () => {
    const f = fixture();
    prepared(f);
    f.success(['init', '--yes']);
    const token = path.join(f.index, '.codegraph-directory-id');
    const saved = fs.readFileSync(token, 'utf8');
    const args = ['query', 'sharedConsumerFixture', '--json'];
    const live = f.success(args);
    expect(live).toContain('sharedConsumerFixture');
    fs.unlinkSync(token);
    const cases = ['missing', 'malformed', 'symlink'];
    if (process.getuid?.() !== 0) cases.push('unreadable');
    for (const kind of cases) {
      if (kind === 'malformed') fs.writeFileSync(token, 'not a token', { mode: 0o600 });
      if (kind === 'symlink') {
        const outside = path.join(f.root, 'token-copy');
        fs.writeFileSync(outside, saved, { mode: 0o600 });
        fs.symlinkSync(outside, token);
      }
      if (kind === 'unreadable') fs.writeFileSync(token, saved, { mode: 0 });
      const refused = f.run(args);
      expect(refused, kind).toMatchObject({ status: 1, stdout: '' });
      expect(refused.stderr, kind).toContain('checkout ownership is unknown');
      if (kind !== 'missing') fs.unlinkSync(token);
    }
    fs.writeFileSync(token, saved, { mode: 0o600 });
    expect(f.success(args)).toBe(live);
  }, 60_000);

  test('does not treat a token with a missing overlay lock as an empty index directory', () => {
    const f = fixture();
    prepared(f);
    const token = '.codegraph-directory-id';
    fs.mkdirSync(f.index, { recursive: true });
    fs.writeFileSync(path.join(f.index, token), '1'.repeat(32), { mode: 0o600 });
    const result = f.run(['init', '--yes', '--force']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('checkout ownership is unknown');
    expect(fs.readdirSync(f.index)).toEqual([token]);
  }, 60_000);

  test('keeps an unlisted checkout legacy after its retirement directory token appears', () => {
    const f = fixture();
    jsonFile(f.shared, f.listed(path.join(f.root, 'store'), 4, false));
    f.success(['init', '--yes']);
    expect(fs.statSync(path.join(f.index, 'codegraph.db')).isFile()).toBe(true);
    const args = ['query', 'sharedConsumerFixture', '--json'];
    const answer = f.success(args);
    expect(answer).toContain('sharedConsumerFixture');
    fs.writeFileSync(path.join(f.index, '.codegraph-directory-id'), '1'.repeat(32), { mode: 0o600 });
    expect(f.success(args)).toBe(answer);

    fs.writeFileSync(path.join(f.index, `overlay-${'b'.repeat(64)}.db`), '');
    const refused = f.run(args);
    expect(refused).toMatchObject({ status: 1, stdout: '' });
    expect(refused.stderr).toContain('checkout ownership is unknown');
  }, 60_000);

  test('migrates a local v3 overlay only through forced init on a listed checkout', () => {
    const f = fixture();
    const { overlay, owner, record, store } = legacyOverlay(f);
    const oldDatabase = fs.readFileSync(overlay);
    for (const args of [['query', 'sharedConsumerFixture', '--json'], ['index', '--force'], ['init', '--yes']]) {
      const result = f.run(args);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain('checkout ownership is unknown');
    }
    jsonFile(f.shared, f.listed(store, 4, false));
    jsonFile(f.latest, f.listed(store, 5, false));
    expect(f.run(['init', '--yes', '--force']).status).toBe(1);
    expect(f.log()).toEqual(['sources']);
    expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(false);
    expect(fs.readFileSync(owner, 'utf8')).toBe(record);
    expect(fs.readFileSync(overlay)).toEqual(oldDatabase);
    jsonFile(f.latest, f.listed(store, 6));
    f.success(['init', '--yes', '--force']);
    expect(f.log()).toEqual(['sources', 'sources']);
    expect(fs.readFileSync(owner, 'utf8')).toMatch(/^v5 /);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test('removes the authenticated v3 overlay from an earlier engine after successful migration', () => {
    const f = fixture();
    const previous = legacyOverlay(f, { CODEGRAPH_PARSE_TIMEOUT_MS: '12345' });
    const next = prepared(f);
    expect(next.overlay).not.toBe(previous.overlay);
    const oldFiles = [...writeLegacyJournal(previous.overlay), `${previous.overlay}.refusal`];
    fs.writeFileSync(`${previous.overlay}.refusal`, 'previous refusal');
    const oldContents = oldFiles.map(file => fs.readFileSync(file));
    const foreign = path.join(f.index, `overlay-${'b'.repeat(64)}.db`);
    const { db } = createDatabase(foreign);
    db.close();
    const foreignContents = fs.readFileSync(foreign);
    jsonFile(f.shared, f.listed(next.store, 4, false));
    jsonFile(f.latest, f.listed(next.store, 5));

    const failed = f.run(['init', '--force', '--yes'], {
      FIXTURE_FAIL_FSYNC_AFTER_OVERLAY_RENAME: path.basename(next.overlay),
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('fixture record directory fsync failed after rename');
    expect(fs.existsSync(next.overlay)).toBe(false);
    expect(fs.readFileSync(previous.owner, 'utf8')).toBe(previous.record);
    expect(oldFiles.map(file => fs.readFileSync(file))).toEqual(oldContents);

    f.success(['init', '--force', '--yes']);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
    expect(fs.readFileSync(foreign)).toEqual(foreignContents);
    for (const file of oldFiles) expect(fs.existsSync(file), file).toBe(false);
  }, 60_000);

  test('sync makes an interrupted v3 replacement durable before deleting its predecessor', () => {
    const f = fixture();
    const previous = legacyOverlay(f, { CODEGRAPH_PARSE_TIMEOUT_MS: '12345' });
    const next = prepared(f);
    expect(next.overlay).not.toBe(previous.overlay);
    const marker = `${previous.overlay}.refusal`;
    fs.writeFileSync(marker, 'previous refusal');
    const files = [...writeLegacyJournal(previous.overlay), marker];
    const original = files.map(file => fs.readFileSync(file));
    const stopped = f.run(['init', '--yes', '--force'], { FIXTURE_KILL_ON_OVERLAY_RENAME: next.overlay });
    expect(stopped.signal, stopped.stderr + stopped.stdout).toBe('SIGKILL');
    expect(fs.existsSync(next.overlay)).toBe(true);
    expect(files.map(file => fs.readFileSync(file))).toEqual(original);

    const registration = readyRegistration(f.index, next.repoDir);
    const trace = path.join(f.root, 'overlay-cleanup-trace');
    const syncWithFault = (fail: 'fsync' | 'sidecar') => {
      fs.writeFileSync(trace, '');
      const synced = f.run(['sync'], {
        FIXTURE_OLDER_OVERLAY_CLEANUP: JSON.stringify({
          index: fs.realpathSync(f.index), overlay: previous.overlay, registration, trace, fail,
        }),
      });
      expect(synced.status, synced.stderr).toBe(0);
      return { stderr: synced.stderr, events: fs.readFileSync(trace, 'utf8').trim().split('\n') };
    };

    const unsealed = syncWithFault('fsync');
    expect(unsealed.events, 'predecessor unlink before a successful index directory fsync').toEqual(['fsync']);
    expect(unsealed.stderr).toContain('fixture refused the index directory fsync');
    expect(files.map(file => fs.readFileSync(file))).toEqual(original);

    const partial = syncWithFault('sidecar');
    expect(partial.stderr).toContain('fixture refused a predecessor sidecar unlink');
    expect(partial.events).toContain('unlink:-shm');
    expect(partial.events).not.toContain('unlink:');
    expect(fs.existsSync(`${previous.overlay}-wal`)).toBe(false);
    for (const [i, file] of files.entries()) {
      if (file !== `${previous.overlay}-wal`) expect(fs.readFileSync(file)).toEqual(original[i]);
    }

    f.success(['sync']);
    for (const file of files) expect(fs.existsSync(file), file).toBe(false);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test.each([false, true])('refreshes a stale source list for a local token left by failed initialization (staged=%s)', staged => {
    const f = fixture();
    const { store } = prepared(f);
    fs.mkdirSync(f.index);
    expect(f.run(['init', '--yes', '--base', absent]).status).toBe(1);
    const token = path.join(f.index, '.codegraph-directory-id');
    expect(fs.existsSync(token)).toBe(true);
    const residue = `${token}.${fs.readFileSync(token, 'utf8')}.tmp`;
    if (staged) fs.linkSync(token, residue);
    expect(fs.existsSync(path.join(f.index, '.shared-overlay-owner'))).toBe(false);
    jsonFile(f.shared, f.listed(store, 4, false));
    jsonFile(f.latest, f.listed(store, 5));
    f.success(['init', '--force', '--yes']);
    expect(fs.existsSync(residue)).toBe(false);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test('refuses to replace a copied v3 overlay in another checkout', () => {
    const f = fixture();
    const { overlay, record } = legacyOverlay(f);
    const copy = path.join(f.root, 'copy');
    git(f.root, 'clone', '--quiet', f.source, copy);
    git(copy, 'remote', 'set-url', 'origin', 'git@github.com:example/shared-consumer.git');
    const copiedIndex = path.join(copy, '.codegraph');
    fs.cpSync(f.index, copiedIndex, { recursive: true });
    // Copying the Git witness does not reproduce the administrative path it binds.
    fs.copyFileSync(path.join(f.source, '.git/.codegraph-shared-id'), path.join(copy, '.git/.codegraph-shared-id'));
    const result = f.run(['init', '--yes', '--force'], {}, copy);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain('checkout ownership is unknown');
    expect(fs.readFileSync(path.join(copiedIndex, '.shared-overlay-owner'), 'utf8')).toBe(record);
    expect(fs.readFileSync(path.join(copiedIndex, path.basename(overlay)))).toEqual(fs.readFileSync(overlay));
    fs.renameSync(path.join(copy, '.git'), path.join(f.root, 'different-git'));
    fs.writeFileSync(path.join(copy, '.git'), `gitdir: ${path.join(f.source, '.git')}\n`);
    const sameCommonDirectory = f.run(['init', '--yes', '--force'], {}, copy);
    expect(sameCommonDirectory.status, sameCommonDirectory.stdout + sameCommonDirectory.stderr).toBe(1);
    expect(sameCommonDirectory.stderr).toContain('checkout ownership is unknown');
    expect(fs.readFileSync(path.join(copiedIndex, '.shared-overlay-owner'), 'utf8')).toBe(record);
  }, 60_000);

  test.runIf(process.env.CODEGRAPH_TEST_BIND_MOUNT === '1')('refuses to migrate a v3 overlay over a real directory bind', () => {
    const f = fixture();
    const { overlay, owner, record } = legacyOverlay(f);
    const otherDirectory = path.join(f.root, 'mounted-data');
    fs.renameSync(f.index, otherDirectory);
    fs.mkdirSync(f.index);
    execFileSync('mount', ['--bind', otherDirectory, f.index], { stdio: 'pipe' });
    try {
      expect(fs.statSync(f.index).ino).toBe(fs.statSync(otherDirectory).ino);
      const saved = fs.readFileSync(overlay);
      const result = f.run(['init', '--yes', '--force']);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain('checkout ownership is unknown');
      expect(fs.readFileSync(owner, 'utf8')).toBe(record);
      expect(fs.readFileSync(overlay)).toEqual(saved);
    } finally {
      execFileSync('umount', [f.index], { stdio: 'pipe' });
    }
    fs.rmdirSync(f.index);
    fs.renameSync(otherDirectory, f.index);
    f.success(['init', '--yes', '--force']);
  }, 60_000);

  test.runIf(process.env.CODEGRAPH_TEST_BIND_MOUNT === '1')('retries v3 migration with a bind alias of its locked directory', () => {
    const f = fixture();
    legacyOverlay(f);
    expect(f.run(['init', '--yes', '--force', '--base', absent]).status).toBe(1);
    expect(fs.existsSync(path.join(f.source, '.codegraph-directory-id'))).toBe(true);
    const alias = path.join(f.source, '.codegraph-alias');
    fs.mkdirSync(alias);
    execFileSync('mount', ['--bind', f.index, alias], { stdio: 'pipe' });
    try {
      const index = fs.statSync(f.index, { bigint: true });
      expect(fs.statSync(alias, { bigint: true })).toMatchObject({ dev: index.dev, ino: index.ino });
      const retry = spawnSync(process.execPath, cliArgs(f.preload, ['init', '--yes', '--force']), {
        cwd: f.source, env: f.env, encoding: 'utf8', timeout: 10_000,
      });
      expect(retry.status, retry.error?.message ?? retry.stderr).toBe(0);
      expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
    } finally {
      execFileSync('umount', [alias], { stdio: 'pipe' });
    }
  }, 60_000);

  function writeLegacyJournal(overlay: string): string[] {
    const writeJournal = spawnSync(process.execPath, ['-e', `
const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE journal_witness (value); INSERT INTO journal_witness VALUES ('from WAL');");
process.exit(0);
`, overlay], { encoding: 'utf8' });
    expect(writeJournal.status, writeJournal.stderr).toBe(0);
    expect(fs.statSync(`${overlay}-wal`).size).toBeGreaterThan(32);
    return [overlay, `${overlay}-wal`, `${overlay}-shm`];
  }

  test('restores a v3 overlay and its write-ahead log after failed publication', () => {
    const f = fixture();
    const { overlay, owner, record } = legacyOverlay(f);
    const files = writeLegacyJournal(overlay);
    const before = files.map(file => fs.readFileSync(file));
    const result = f.run(['init', '--yes', '--force'], { FIXTURE_FAIL_FSYNC_AFTER_OVERLAY_RENAME: path.basename(overlay) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('fixture record directory fsync failed after rename');
    expect(fs.readFileSync(owner, 'utf8')).toBe(record);
    expect(files.map(file => fs.readFileSync(file))).toEqual(before);
    f.success(['init', '--yes', '--force']);
    expect(files.slice(1).every(file => !fs.existsSync(file))).toBe(true);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test('keeps a v3 overlay unavailable when rollback cannot restore its refusal marker', () => {
    const f = fixture();
    const { overlay, owner } = legacyOverlay(f);
    const marker = `${overlay}.refusal`;
    fs.writeFileSync(marker, 'previous refusal');
    const files = writeLegacyJournal(overlay);
    const original = files.map(name => fs.readFileSync(name));
    const result = f.run(['init', '--yes', '--force'], {
      FIXTURE_FAIL_FSYNC_AFTER_OVERLAY_RENAME: path.basename(overlay),
      FIXTURE_FAIL_REFUSAL_RESTORE: '1',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('fixture refusal marker restore failed');
    expect(files.map(name => fs.readFileSync(name))).toEqual(original);
    expect(fs.readFileSync(owner, 'utf8')).toMatch(/^v5 /);
    expect(f.run(['query', 'sharedConsumerFixture', '--json'])).toMatchObject({ status: 1, stdout: '' });
    const stage = fs.readdirSync(f.index).find(name => name.startsWith('.overlay-'));
    expect(fs.readFileSync(path.join(f.index, stage!, 'previous.db.refusal'), 'utf8')).toBe('previous refusal');
    f.success(['init', '--yes', '--force']);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test('keeps committed v3 journal changes when a migration stops before the overlay swap', () => {
    const f = fixture();
    const { overlay, store } = legacyOverlay(f);
    writeLegacyJournal(overlay);
    const result = f.run(['init', '--yes', '--force'], { FIXTURE_KILL_BEFORE_OVERLAY_RENAME: path.basename(overlay) });
    expect(result.signal, result.stdout + result.stderr).toBe('SIGKILL');
    const { db } = createDatabase(overlay, { readOnly: true, immutable: true });
    try {
      expect(db.prepare('SELECT value FROM journal_witness').get().value).toBe('from WAL');
    } finally {
      db.close();
    }
    expect(f.run(['query', 'sharedConsumerFixture', '--json'])).toMatchObject({ status: 1, stdout: '' });
    expect(f.run(['index', '--force']).status).toBe(1);
    jsonFile(f.shared, f.listed(store, 4, false));
    jsonFile(f.latest, f.listed(store, 5));
    f.success(['init', '--yes', '--force']);
    expect(f.log()).toEqual(['sources']);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test('refuses before publishing a root token exposed by Git ignore rules', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.source, '.gitignore'), '!/.codegraph-directory-id\n');
    git(f.source, 'add', '.gitignore');
    git(f.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Expose the token');
    prepared(f);
    const result = f.run(['init', '--yes']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain(f.source);
    expect(result.stderr).toContain('Git ignore rules expose the directory identity token');
    expect(fs.existsSync(path.join(f.source, '.codegraph-directory-id'))).toBe(false);
  }, 60_000);

  test('reads and maintains an overlay through a symlinked checkout data directory', () => {
    const f = fixture();
    const { repoDir, generations: [generation], overlay } = prepared(f);
    f.success(['init', '--yes', '--base', generation!]);
    const registration = readyRegistration(f.index, repoDir);
    const args = ['query', 'sharedConsumerFixture', '--json'];
    const ordinary = f.success(args);
    expect(ordinary).toContain('sharedConsumerFixture');

    const target = path.join(f.root, 'relocated-index');
    fs.renameSync(f.index, target);
    fs.symlinkSync(target, f.index, 'dir');
    const linked = f.run(args);
    expect.soft(linked.status, linked.stderr).toBe(0);
    expect.soft(linked.stdout).toBe(ordinary);
    expect.soft(f.run(['sync', '--quiet']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(generation);

    const tombstones = path.join(repoDir, 'withdrawn');
    fs.mkdirSync(tombstones);
    fs.writeFileSync(path.join(tombstones, generation!), '');
    const withdrawn = f.run(args);
    expect.soft(withdrawn.status).toBe(1);
    expect.soft(withdrawn.stderr).toContain('base-withdrawn:');
    expect.soft(withdrawn.stdout).toBe('');
    expect.soft(f.run(['uninit', '--force']).status).toBe(0);
    expect(fs.existsSync(overlay)).toBe(false);
  }, 60_000);

  test.each([false, true])('reads and removes the original overlay after a worktree move (relocated=%s)', (relocated) => {
    const f = fixture();
    const { engine, repoDir, generations: [generation], overlay } = prepared(f);
    const original = path.join(f.root, 'original-checkout');
    const moved = path.join(f.root, 'moved-checkout');
    const originalIndex = path.join(original, '.codegraph');
    const movedIndex = path.join(moved, '.codegraph');
    const overlayName = path.basename(overlay);
    git(f.source, 'worktree', 'add', '--detach', original);
    const initialized = f.run(['init', '--yes', '--base', generation!], {}, original);
    expect(initialized.status, initialized.stderr).toBe(0);

    const owner = ownerOf(originalIndex);
    const registration = readyRegistration(originalIndex, repoDir);
    const originalOverlay = path.join(originalIndex, overlayName);
    const { db } = createDatabase(originalOverlay, { readOnly: true });
    try {
      const metadata = db.prepare(`SELECT key, value FROM main.project_metadata
        WHERE key IN ('shared_repo', 'shared_generation', 'shared_overlay_owner')`).all();
      expect(Object.fromEntries(metadata.map(({ key, value }) => [key, value]))).toEqual({
        shared_repo: repo, shared_generation: generation, shared_overlay_owner: owner,
      });
    } finally { db.close(); }

    const fd = fs.openSync(originalOverlay, 'r');
    try {
      const { dev, ino, nlink } = fs.fstatSync(fd, { bigint: true });
      expect(nlink).toBe(1n);
      expect(JSON.parse(fs.readFileSync(registration, 'utf8'))).toMatchObject({ checkout: original, generation, engine });

      const target = relocated ? path.join(f.root, 'worktree-index') : movedIndex;
      if (relocated) {
        fs.renameSync(originalIndex, target);
        fs.symlinkSync(target, originalIndex, 'dir');
      }
      git(f.source, 'worktree', 'move', original, moved);
      expect(fs.realpathSync.native(movedIndex)).toBe(target);
      expect(ownerOf(movedIndex)).toBe(owner);

      const read = f.run(['query', 'sharedConsumerFixture', '--json'], {}, moved);
      expect(read.status, read.stderr).toBe(0);
      expect(JSON.parse(read.stdout)).toContainEqual(expect.objectContaining({
        node: expect.objectContaining({ name: 'sharedConsumerFixture', filePath: 'main.ts' }),
      }));
      const movedOverlay = path.join(target, overlayName);
      expect(fs.lstatSync(movedOverlay, { bigint: true })).toMatchObject({ dev, ino, nlink: 1n });
      expect(JSON.parse(fs.readFileSync(registration, 'utf8'))).toMatchObject({ checkout: moved, generation, engine });

      const evidence = path.join(f.root, 'unlinked-overlay');
      const removed = f.run(['uninit', '--force'], {
        FIXTURE_RECORD_UNLINK: JSON.stringify({ overlay: movedOverlay, evidence }),
      }, moved);
      expect(removed.status, removed.stderr).toBe(0);
      expect(fs.lstatSync(movedOverlay, { throwIfNoEntry: false })).toBeUndefined();
      // A previously opened descriptor can report a cached link count on gVisor 9p.
      expect(JSON.parse(fs.readFileSync(evidence, 'utf8'))).toEqual({ dev: String(dev), ino: String(ino) });
      expect(fs.lstatSync(registration, { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      fs.closeSync(fd);
    }
  }, 60_000);

  test('requires reinitialization inside the checkout before using an external overlay with unknown ownership', () => {
    const f = fixture();
    const { generations: [generation] } = prepared(f);
    f.success(['init', '--yes', '--base', generation!]);
    const relocated = path.join(f.root, 'unmarked-index');
    fs.renameSync(f.index, relocated);
    fs.symlinkSync(relocated, f.index, 'dir');
    const owner = path.join(relocated, '.shared-overlay-owner');
    fs.writeFileSync(owner, f.source);
    for (const command of [['files', '--json'], ['init', '--yes', '--force'], ['uninit', '--force']]) {
      const result = f.run(command);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('checkout ownership is unknown');
      expect(result.stderr).toContain('the index ownership record does not match this checkout');
      expect(result.stderr).toContain('run "codegraph init --force"');
    }
    expect(fs.readFileSync(owner, 'utf8')).toBe(f.source);
    fs.unlinkSync(f.index);
    fs.renameSync(relocated, f.index);
    const failed = f.run(['init', '--yes', '--force', '--base', absent]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('base-missing:');
    expect(fs.readFileSync(path.join(f.index, '.shared-overlay-owner'), 'utf8')).toBe(f.source);
    f.success(['init', '--yes', '--force']);
    expect(f.success(['query', 'sharedConsumerFixture', '--json'])).toContain('sharedConsumerFixture');
  }, 60_000);

  test('removes the checkout registration on uninit without consuming a prepare reservation', () => {
    const f = fixture();
    const { engine, repoDir, generations: [generation], overlay } = prepared(f);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    const reserved = prepareRegistration(f.source, registration, generation!, engine);
    expect(fs.existsSync(registration)).toBe(true);
    f.success(['uninit', '--force']);
    expect(fs.existsSync(overlay)).toBe(false);
    expect(fs.existsSync(registration)).toBe(false);
    expect(fs.existsSync(reserved)).toBe(true);
  }, 50_000);

  test('leaves the prior generation and older engine files on a failed explicit rebuild', () => {
    const f = fixture();
    const { engine, repoDir, generations: [first], overlay } = prepared(f);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    const old = path.join(f.index, `overlay-${olderEngine}.db`);
    fs.copyFileSync(overlay, old);
    for (const suffix of ['-wal', '-shm', '.refusal']) fs.writeFileSync(old + suffix, 'old');
    const original = fs.statSync(overlay).ino;
    const reserved = prepareRegistration(f.source, registration, absent, engine);
    expectBaseMissing(f, ['init', '--yes', '--force', '--base', absent]);
    expect(fs.statSync(overlay).ino).toBe(original);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(first);
    expect(JSON.parse(fs.readFileSync(reserved, 'utf8')).generation).toBe(absent);
    for (const suffix of ['', '-wal', '-shm', '.refusal']) expect(fs.existsSync(old + suffix)).toBe(true);
    f.success(['index', '--force']);
    expect(fs.statSync(overlay).ino).not.toBe(original);
    for (const suffix of ['', '-wal', '-shm', '.refusal']) expect(fs.existsSync(old + suffix)).toBe(false);
  }, 60_000);

  test('reports a vanished bound base and rebuilds on an available replacement only when forced', () => {
    const f = fixture();
    const { repoDir, generations: [first, second] } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    fs.renameSync(path.join(repoDir, 'bases', first!), path.join(f.root, 'gone'));
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'base-missing', generation: first });
    expectBaseMissing(f, ['init', '--yes']);
    const flags = path.join(repoDir, 'disk-low');
    fs.mkdirSync(flags);
    fs.writeFileSync(path.join(flags, hash(fs.realpathSync(f.source))), '');
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'disk-low', generation: first });
    f.success(['init', '--yes', '--force']);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: second });
  }, 60_000);

  // Ruling 205: `init` with no `--base` falls back from a `newest` generation that has no database.
  function removeDatabase(f: Fixture, repoDir: string, generation: string): void {
    const database = path.join(repoDir, 'bases', generation, 'codegraph.db');
    fs.renameSync(database, path.join(f.root, `${generation}.db`));
    expect(fs.existsSync(database)).toBe(false);
  }

  test('falls back from a newest generation with no database to an older usable one and leaves newest', () => {
    const f = fixture();
    const { engine, store, repoDir, generations: [older, noDatabase], newest, overlay } = prepared(f, 2);
    removeDatabase(f, repoDir, noDatabase!);
    const pointer = fs.readFileSync(newest);
    const pointerFile = fs.statSync(newest, { bigint: true });
    expect(pointer.toString()).toBe(`${noDatabase}\n`);
    f.success(['init', '--yes']);
    expect(fs.existsSync(overlay)).toBe(true);
    // Only prepare moves newest: the bytes and the file are the ones from before init.
    expect(fs.readFileSync(newest)).toEqual(pointer);
    const after = fs.statSync(newest, { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([pointerFile.ino, pointerFile.mtimeNs]);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({
      mode: 'shared', repo, store, engine, generation: older, differences: 0, state: 'ready', indexPath: f.index,
    });
  }, 60_000);

  test('falls back to the newest usable generation in the index order that prepare gives newest', () => {
    const f = fixture();
    const { repoDir, generations, newest } = prepared(f, 4);
    const noDatabase = generations.at(-1)!;
    removeDatabase(f, repoDir, noDatabase);
    // Identifier order must not decide: the entry published last has the largest identifier,
    // and the base with no index entry has the smallest.
    const [unlisted, earlier, later] = generations.slice(0, 3).sort();
    const entry = (generation: string, publishedAt: string, runSequence: number) => {
      const { commit, tree } = JSON.parse(fs.readFileSync(path.join(repoDir, 'bases', generation, 'manifest.json'), 'utf8'));
      // The shape of the index entry that `codegraph-bases prepare` keeps beside an installed base.
      jsonFile(path.join(repoDir, 'bases', generation, 'selection.json'), {
        repositoryId: 0, generation, parent: null, commit, tree, created: '2026-12-31T09:00:00Z', publishedAt,
        run: `run-${runSequence}`, runSequence, kind: 'full', manifest: {}, database: {}, raw: {}, withdrawn: false,
      });
    };
    // The two times differ by one nanosecond, which a millisecond clock or a text comparison gets wrong.
    entry(earlier!, '2026-12-31T10:00:01Z', 2);
    entry(later!, '2026-12-31T10:00:01.000000001Z', 1);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'not-initialized', generation: later });
    f.success(['init', '--yes']);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: later });
    // Without the later one, a base with an index entry comes before the base with none.
    removeDatabase(f, repoDir, later!);
    const second = path.join(f.root, 'second-checkout');
    git(f.source, 'worktree', 'add', '--detach', second);
    expect(JSON.parse(f.run(['status', '--json'], {}, second).stdout))
      .toMatchObject({ state: 'not-initialized', generation: earlier });
    const initialized = f.run(['init', '--yes'], {}, second);
    expect(initialized.status, initialized.stderr).toBe(0);
    expect(JSON.parse(f.run(['status', '--json'], {}, second).stdout)).toMatchObject({ state: 'ready', generation: earlier });
    expect(unlisted).not.toBe(earlier);
    expect(fs.readFileSync(newest, 'utf8')).toBe(`${noDatabase}\n`);
  }, 120_000);

  test.each([
    'withdrawn in the store', 'withdrawn in its directory', 'of another engine', 'one whose manifest does not parse',
    'one whose index entry is not JSON', 'one whose index entry has no publishedAt',
  ])(
    'reports base-missing when newest has no database and the only other generation is %s', arm => {
      const f = fixture();
      let foreign: { generation: string; dir: string } | undefined;
      if (arm === 'of another engine') {
        const settings = { CODEGRAPH_PARSE_TIMEOUT_MS: '12345' };
        const buildStore = path.join(f.root, 'build-another-engine');
        jsonFile(f.shared, { store: buildStore, repositories: [{ repo, defaultBranch: 'main', sourceClone: f.source }] });
        f.success(['base', 'build', '--repo', repo], settings);
        const generation = fs.readFileSync(path.join(buildStore, repo, 'newest'), 'utf8').trim();
        foreign = { generation, dir: path.join(buildStore, repo, 'bases', generation) };
        expect(JSON.parse(fs.readFileSync(path.join(foreign.dir, 'manifest.json'), 'utf8')).engine)
          .not.toEqual(engineIdentity(f).engine);
      }
      const { repoDir, generations, newest, overlay } = prepared(f, foreign ? 1 : 2);
      const noDatabase = generations.at(-1)!;
      const other = foreign?.generation ?? generations[0]!;
      if (foreign) {
        fs.cpSync(foreign.dir, path.join(repoDir, 'bases', other), { recursive: true });
      } else if (arm === 'withdrawn in the store') {
        fs.mkdirSync(path.join(repoDir, 'withdrawn'));
        fs.writeFileSync(path.join(repoDir, 'withdrawn', other), '');
      } else if (arm === 'one whose manifest does not parse') {
        corruptManifest(repoDir, other);
      } else if (arm.startsWith('one whose index entry ')) {
        invalidIndexEntry(repoDir, other, arm.slice('one whose index entry '.length));
      } else {
        fs.writeFileSync(path.join(repoDir, 'bases', other, 'withdrawn'), '');
      }
      removeDatabase(f, repoDir, noDatabase);
      expect(fs.readdirSync(path.join(repoDir, 'bases')).sort()).toEqual([other, noDatabase].sort());
      expect(fs.existsSync(path.join(repoDir, 'bases', other, 'codegraph.db'))).toBe(true);
      const pointer = fs.readFileSync(newest);
      const status = JSON.parse(f.success(['status', '--json']));
      expect(status).toMatchObject({ mode: 'shared', state: 'base-missing', repo });
      expect(status.generation ?? null).toBeNull();
      expect(expectBaseMissing(f, ['init', '--yes'])).toContain(noDatabase);
      expect(fs.existsSync(overlay)).toBe(false);
      expect(fs.readFileSync(newest)).toEqual(pointer);
    }, 120_000);

  test('reports base-missing for an explicit generation with no database and does not fall back', () => {
    const f = fixture();
    const { repoDir, generations: [named, usable], newest, overlay } = prepared(f, 2);
    removeDatabase(f, repoDir, named!);
    expect(fs.readFileSync(newest, 'utf8')).toBe(`${usable}\n`);
    expect(fs.existsSync(path.join(repoDir, 'bases', usable!, 'codegraph.db'))).toBe(true);
    expect(expectBaseMissing(f, ['init', '--yes', '--base', named!])).toContain(named);
    expect(fs.existsSync(overlay)).toBe(false);
    expect(fs.readFileSync(newest, 'utf8')).toBe(`${usable}\n`);
  }, 60_000);

  /** The flock calls in a log the preload wrote that ask for an exclusive lock (flock(1): -x, -e, --exclusive). */
  function exclusiveLocks(log: string): Array<{ args: string[]; file: string | null }> {
    if (!fs.existsSync(log)) return [];
    return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { args: string[]; file: string | null })
      .filter(({ args }) => args.some(arg => arg === '--exclusive' || /^-[a-zA-Z]*[xe]/.test(arg)));
  }

  test('reports before init the older generation that init falls back to, without rewriting newest or locking exclusively', () => {
    const f = fixture();
    const { repoDir, generations: [older, noDatabase], newest } = prepared(f, 2);
    removeDatabase(f, repoDir, noDatabase!);
    const pointer = fs.readFileSync(newest);
    const pointerFile = fs.statSync(newest, { bigint: true });
    const statusLocks = path.join(f.root, 'status-flock.log');
    const status = f.run(['status', '--json'], { FIXTURE_FLOCK_LOG: statusLocks });
    expect(status.status, status.stderr).toBe(0);
    // What status reports before init for a listed checkout whose newest generation is usable,
    // with the generation that init uses.
    expect(JSON.parse(status.stdout)).toMatchObject({ mode: 'shared', repo, state: 'not-initialized', generation: older });
    expect(fs.readFileSync(newest)).toEqual(pointer);
    const after = fs.statSync(newest, { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([pointerFile.ino, pointerFile.mtimeNs]);
    expect(exclusiveLocks(statusLocks)).toEqual([]);
    // The log shows an exclusive lock when a command takes one: init locks the checkout exclusively.
    const initLocks = path.join(f.root, 'init-flock.log');
    const init = f.run(['init', '--yes'], { FIXTURE_FLOCK_LOG: initLocks });
    expect(init.status, init.stderr).toBe(0);
    expect(exclusiveLocks(initLocks)).not.toEqual([]);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: older });
    expect(fs.readFileSync(newest)).toEqual(pointer);
  }, 60_000);

  /** The index entry that `codegraph-bases prepare` keeps beside a base it installs. */
  function indexEntry(repoDir: string, generation: string, publishedAt: string): void {
    const { commit, tree } = JSON.parse(fs.readFileSync(path.join(repoDir, 'bases', generation, 'manifest.json'), 'utf8'));
    jsonFile(path.join(repoDir, 'bases', generation, 'selection.json'), {
      repositoryId: 0, generation, parent: null, commit, tree, created: '2026-12-31T09:00:00Z', publishedAt,
      run: `run-${generation}`, runSequence: 1, kind: 'full', manifest: {}, database: {}, raw: {}, withdrawn: false,
    });
  }

  function corruptManifest(repoDir: string, generation: string, kind = 'is not JSON'): void {
    const manifest = path.join(repoDir, 'bases', generation, 'manifest.json');
    if (kind === 'is not JSON') {
      fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').slice(0, 20));
      expect(() => JSON.parse(fs.readFileSync(manifest, 'utf8'))).toThrow(SyntaxError);
    } else {
      fs.writeFileSync(manifest, 'null');
    }
  }

  /** An index entry that gives the base no place in index order: text that is not JSON, or an entry with no time. */
  function invalidIndexEntry(repoDir: string, generation: string, kind: string): void {
    const filename = path.join(repoDir, 'bases', generation, 'selection.json');
    // Valid, and later than any other entry these tests write, before it is made invalid.
    indexEntry(repoDir, generation, '2026-12-31T12:00:00Z');
    if (kind === 'is not JSON') {
      fs.writeFileSync(filename, fs.readFileSync(filename, 'utf8').slice(0, 20));
      expect(() => JSON.parse(fs.readFileSync(filename, 'utf8'))).toThrow(SyntaxError);
    } else if (kind === 'has no publishedAt') {
      const entry = JSON.parse(fs.readFileSync(filename, 'utf8'));
      delete entry.publishedAt;
      jsonFile(filename, entry);
      expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toMatchObject({ generation });
      expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).not.toHaveProperty('publishedAt');
    } else {
      throw new Error(`unknown index entry kind: ${kind}`);
    }
  }

  test.each(['is not JSON', 'is JSON null'])('passes over a newer generation whose manifest %s to an older complete one', kind => {
    const f = fixture();
    const { repoDir, generations: [complete, corrupt, noDatabase], newest, overlay } = prepared(f, 3);
    removeDatabase(f, repoDir, noDatabase!);
    // In index order the generation with the corrupt manifest comes right after newest.
    indexEntry(repoDir, complete!, '2026-12-31T10:00:00Z');
    indexEntry(repoDir, corrupt!, '2026-12-31T11:00:00Z');
    corruptManifest(repoDir, corrupt!, kind);
    expect(fs.existsSync(path.join(repoDir, 'bases', corrupt!, 'codegraph.db'))).toBe(true);
    const pointer = fs.readFileSync(newest);
    const before = f.run(['status', '--json']);
    const init = f.run(['init', '--yes']);
    expect(init.status, init.stdout + init.stderr).toBe(0);
    expect(fs.existsSync(overlay)).toBe(true);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: complete });
    expect(before.status, before.stderr).toBe(0);
    expect(JSON.parse(before.stdout)).toMatchObject({ state: 'not-initialized', generation: complete });
    expect(fs.readFileSync(newest)).toEqual(pointer);
  }, 120_000);

  test('falls back from a newest generation whose manifest is not JSON and refuses it when init names it', () => {
    const f = fixture();
    const { repoDir, generations: [older, corrupt], newest, overlay } = prepared(f, 2);
    corruptManifest(repoDir, corrupt!);
    expect(fs.existsSync(path.join(repoDir, 'bases', corrupt!, 'codegraph.db'))).toBe(true);
    const pointer = fs.readFileSync(newest);
    const pointerFile = fs.statSync(newest, { bigint: true });
    expect(pointer.toString()).toBe(`${corrupt}\n`);
    // A generation that init names is binding (ruling 205 item 4): init does not move to another one.
    const named = f.run(['init', '--yes', '--base', corrupt!]);
    expect(named.status, named.stdout + named.stderr).toBe(1);
    expect(fs.existsSync(overlay)).toBe(false);
    expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(false);
    const before = f.run(['status', '--json']);
    const init = f.run(['init', '--yes']);
    expect(init.status, init.stdout + init.stderr).toBe(0);
    expect(fs.existsSync(overlay)).toBe(true);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: older });
    expect(before.status, before.stdout + before.stderr).toBe(0);
    expect(JSON.parse(before.stdout)).toMatchObject({ mode: 'shared', repo, state: 'not-initialized', generation: older });
    // Only prepare moves newest: the bytes and the file are the ones from before init.
    expect(fs.readFileSync(newest)).toEqual(pointer);
    const after = fs.statSync(newest, { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([pointerFile.ino, pointerFile.mtimeNs]);
  }, 120_000);

  test('reports base-missing when newest and the only other generation have manifests that are not JSON', () => {
    const f = fixture();
    const { repoDir, generations, newest, overlay } = prepared(f, 2);
    for (const generation of generations) {
      corruptManifest(repoDir, generation);
      expect(fs.existsSync(path.join(repoDir, 'bases', generation, 'codegraph.db'))).toBe(true);
    }
    const pointer = fs.readFileSync(newest);
    const status = f.run(['status', '--json']);
    expect(status.status, status.stdout + status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ mode: 'shared', state: 'base-missing', repo });
    expect(JSON.parse(status.stdout).generation ?? null).toBeNull();
    expect(expectBaseMissing(f, ['init', '--yes'])).toContain(generations.at(-1));
    expect(fs.existsSync(overlay)).toBe(false);
    expect(fs.readFileSync(newest)).toEqual(pointer);
  }, 120_000);

  test.each(['is not JSON', 'has no publishedAt'])(
    'passes over a generation whose index entry %s to a complete one whose entry is valid', kind => {
      const f = fixture();
      const { repoDir, generations: [complete, invalid, noDatabase], newest, overlay } = prepared(f, 3);
      removeDatabase(f, repoDir, noDatabase!);
      indexEntry(repoDir, complete!, '2026-12-31T10:00:00Z');
      invalidIndexEntry(repoDir, invalid!, kind);
      expect(fs.existsSync(path.join(repoDir, 'bases', invalid!, 'codegraph.db'))).toBe(true);
      const pointer = fs.readFileSync(newest);
      const before = f.run(['status', '--json']);
      const init = f.run(['init', '--yes']);
      expect(init.status, init.stdout + init.stderr).toBe(0);
      expect(fs.existsSync(overlay)).toBe(true);
      expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: complete });
      expect(before.status, before.stdout + before.stderr).toBe(0);
      expect(JSON.parse(before.stdout)).toMatchObject({ state: 'not-initialized', generation: complete });
      expect(fs.readFileSync(newest)).toEqual(pointer);
    }, 120_000);

  test.each(['its manifest', 'its directory', 'its index entry'])(
    'refuses when newest has no database and %s in the next generation is a link out of the store', arm => {
      const f = fixture();
      const { repoDir, generations: [complete, linked, noDatabase], newest, overlay } = prepared(f, 3);
      removeDatabase(f, repoDir, noDatabase!);
      indexEntry(repoDir, complete!, '2026-12-31T10:00:00Z');
      indexEntry(repoDir, linked!, '2026-12-31T11:00:00Z');
      const outside = path.join(f.root, 'outside');
      fs.mkdirSync(outside);
      const file = arm === 'its manifest' ? ['manifest.json'] : arm === 'its index entry' ? ['selection.json'] : [];
      const entry = path.join(repoDir, 'bases', linked!, ...file);
      const target = path.join(outside, path.basename(entry));
      fs.renameSync(entry, target);
      fs.symlinkSync(target, entry);
      expect(fs.lstatSync(entry).isSymbolicLink()).toBe(true);
      expect(fs.statSync(entry).isFile()).toBe(arm !== 'its directory');
      const pointer = fs.readFileSync(newest);
      const init = f.run(['init', '--yes']);
      expect(init.status, init.stdout + init.stderr).toBe(1);
      expect(init.stderr).toContain(entry);
      expect(init.stderr).not.toContain('base-missing');
      expect(fs.existsSync(overlay)).toBe(false);
      expect(fs.readFileSync(newest)).toEqual(pointer);
    }, 120_000);

  // Ruling 218: one test of usability decides for `newest`, for the generations that `init` with no
  // `--base` falls back to, and for a generation that `init --base` names.
  const unusableKinds = [
    'is not JSON', 'is JSON null', 'has the wrong shape', 'is of another engine',
    'is withdrawn in the store', 'is withdrawn in its directory',
  ] as const;
  type UnusableKind = typeof unusableKinds[number];

  /** Words that a reason given for each kind uses: the ruling's own name for the fault. */
  const reasonWords: Record<UnusableKind, RegExp> = {
    'is not JSON': /\bmanifest\b.*\bJSON\b|\bJSON\b.*\bmanifest\b/i,
    'is JSON null': /\bmanifest\b/i,
    'has the wrong shape': /\bmanifest\b/i,
    'is of another engine': /\bengine\b/i,
    'is withdrawn in the store': /\bwithdrawn\b/i,
    'is withdrawn in its directory': /\bwithdrawn\b/i,
  };

  /** A complete base of another engine, built before `prepared` lists the consumer store. */
  function foreignBase(f: Fixture): { generation: string; dir: string } {
    const buildStore = path.join(f.root, 'build-another-engine');
    jsonFile(f.shared, { store: buildStore, repositories: [{ repo, defaultBranch: 'main', sourceClone: f.source }] });
    f.success(['base', 'build', '--repo', repo], { CODEGRAPH_PARSE_TIMEOUT_MS: '12345' });
    const generation = fs.readFileSync(path.join(buildStore, repo, 'newest'), 'utf8').trim();
    const dir = path.join(buildStore, repo, 'bases', generation);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).engine)
      .not.toEqual(engineIdentity(f).engine);
    return { generation, dir };
  }

  /**
   * Makes `generation` unusable in the way `kind` names. Each kind keeps the generation's database,
   * so only that fault makes it unusable. Returns the message that parsing the manifest raises, if any.
   */
  function makeUnusable(
    repoDir: string, generation: string, kind: UnusableKind, foreign?: { generation: string; dir: string },
  ): string | undefined {
    const dir = path.join(repoDir, 'bases', generation);
    const manifest = path.join(dir, 'manifest.json');
    if (kind === 'is of another engine') {
      expect(foreign?.generation).toBe(generation);
      fs.cpSync(foreign!.dir, dir, { recursive: true });
    } else if (kind === 'is not JSON' || kind === 'is JSON null') {
      corruptManifest(repoDir, generation, kind);
    } else if (kind === 'has the wrong shape') {
      const value = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      jsonFile(manifest, { ...value, files: { count: value.files.length } });
      expect(JSON.parse(fs.readFileSync(manifest, 'utf8'))).toMatchObject({ generation });
    } else if (kind === 'is withdrawn in the store') {
      fs.mkdirSync(path.join(repoDir, 'withdrawn'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'withdrawn', generation), '');
    } else {
      fs.writeFileSync(path.join(dir, 'withdrawn'), '');
    }
    expect(fs.existsSync(path.join(dir, 'codegraph.db'))).toBe(true);
    try {
      JSON.parse(fs.readFileSync(manifest, 'utf8'));
      return undefined;
    } catch (error) {
      expect(kind).toBe('is not JSON');
      return (error as Error).message;
    }
  }

  /** A listed store whose `newest` generation is unusable as `kind` says, beside `usable` complete generations. */
  function unusableNewest(f: Fixture, kind: UnusableKind, usable: 0 | 1) {
    const foreign = kind === 'is of another engine' ? foreignBase(f) : undefined;
    const base = prepared(f, foreign ? 1 : usable + 1);
    const { repoDir, generations, newest } = base;
    let unusable = generations.at(-1)!;
    if (foreign) {
      if (!usable) fs.renameSync(path.join(repoDir, 'bases', generations[0]!), path.join(f.root, 'collected'));
      unusable = foreign.generation;
      fs.writeFileSync(newest, `${unusable}\n`);
    }
    const parseError = makeUnusable(repoDir, unusable, kind, foreign);
    const older = usable ? generations[0]! : undefined;
    expect(fs.readdirSync(path.join(repoDir, 'bases')).filter(name => name !== unusable)).toEqual(older ? [older] : []);
    expect(fs.readFileSync(newest, 'utf8')).toBe(`${unusable}\n`);
    return { ...base, unusable, older, parseError };
  }

  /** The line of a command's output that reports `base-missing`. */
  function baseMissingLine(output: string): string {
    const lines = output.split('\n').filter(line => line.includes('base-missing:'));
    expect(lines).toHaveLength(1);
    return lines[0]!;
  }

  test.each(unusableKinds)('falls back from a newest generation that %s to the older usable one', kind => {
    const f = fixture();
    const { newest, overlay, unusable, older } = unusableNewest(f, kind, 1);
    const pointer = fs.readFileSync(newest);
    const pointerFile = fs.statSync(newest, { bigint: true });
    // Before init, status reports the generation that init then uses.
    const before = f.run(['status', '--json']);
    expect(before.status, before.stdout + before.stderr).toBe(0);
    expect(JSON.parse(before.stdout)).toMatchObject({ mode: 'shared', repo, state: 'not-initialized', generation: older });
    const init = f.run(['init', '--yes']);
    expect(init.status, init.stdout + init.stderr).toBe(0);
    expect(fs.existsSync(overlay)).toBe(true);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: older });
    expect(older).not.toBe(unusable);
    // Only prepare moves newest: the bytes and the file are the ones from before init.
    expect(fs.readFileSync(newest)).toEqual(pointer);
    const after = fs.statSync(newest, { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([pointerFile.ino, pointerFile.mtimeNs]);
  }, 120_000);

  test.each(unusableKinds)('reports base-missing when newest %s and no other generation is usable', kind => {
    const f = fixture();
    const { newest, overlay, unusable, parseError } = unusableNewest(f, kind, 0);
    const pointer = fs.readFileSync(newest);
    const status = f.run(['status', '--json']);
    expect(status.status, status.stdout + status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ mode: 'shared', state: 'base-missing', repo });
    expect(JSON.parse(status.stdout).generation ?? null).toBeNull();
    const output = expectBaseMissing(f, ['init', '--yes']);
    expect(baseMissingLine(output)).toContain(unusable);
    if (parseError !== undefined) expect(output).not.toContain(parseError);
    expect(fs.existsSync(overlay)).toBe(false);
    expect(fs.readFileSync(newest)).toEqual(pointer);
  }, 120_000);

  test.each(unusableKinds)('reports base-missing with the reason when init names a generation that %s', kind => {
    const f = fixture();
    const foreign = kind === 'is of another engine' ? foreignBase(f) : undefined;
    const { repoDir, generations, newest, overlay } = prepared(f, foreign ? 1 : 2);
    const named = foreign?.generation ?? generations[0]!;
    const usable = generations.at(-1)!;
    const parseError = makeUnusable(repoDir, named, kind, foreign);
    // The store's newest generation is usable, so a fallback would succeed.
    expect(fs.readFileSync(newest, 'utf8')).toBe(`${usable}\n`);
    expect(usable).not.toBe(named);
    const pointer = fs.readFileSync(newest);
    const output = expectBaseMissing(f, ['init', '--yes', '--base', named]);
    const line = baseMissingLine(output);
    expect(line).toContain(named);
    expect(line).toMatch(reasonWords[kind]);
    if (parseError !== undefined) expect(output).not.toContain(parseError);
    expect(output).not.toContain('SyntaxError');
    expect(fs.existsSync(overlay)).toBe(false);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'not-initialized', generation: usable });
    expect(fs.readFileSync(newest)).toEqual(pointer);
  }, 120_000);

  test('keeps the previous database when writing its replacement registration fails', () => {
    const f = fixture();
    const { engine, repoDir, generations: [first, second], overlay } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    const registration = readyRegistration(f.index, repoDir);
    const original = fs.statSync(overlay).ino;
    const reserved = prepareRegistration(f.source, registration, second!, engine);
    const registry = path.dirname(registration);
    const saved = registry + '.saved';
    fs.renameSync(registry, saved);
    fs.writeFileSync(registry, 'not a registration directory');
    const result = f.run(['init', '--yes', '--base', second!]);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain(registry);
    expect(fs.statSync(overlay).ino).toBe(original);
    fs.unlinkSync(registry);
    fs.renameSync(saved, registry);
    expect(JSON.parse(fs.readFileSync(reserved, 'utf8')).generation).toBe(second);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(first);
    expect(JSON.parse(f.success(['status', '--json'])).generation).toBe(first);
    const lateFailure = f.run(['init', '--yes', '--base', second!], { FIXTURE_FAIL_ON_REGISTRATION_RENAME: registration });
    expect(lateFailure.status).toBe(1);
    expect(lateFailure.stderr + lateFailure.stdout).toContain('fixture registration rename failed');
    expect(JSON.parse(fs.readFileSync(reserved, 'utf8')).generation).toBe(second);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: first });
  }, 60_000);

  test('restores the registration and refusal when sync loses the directory fsync after rename', () => {
    const f = fixture();
    const { repoDir, generations: [generation], overlay } = prepared(f);
    f.success(['init', '--yes']);
    const registration = readyRegistration(f.index, repoDir);
    const savedRegistration = { ...JSON.parse(fs.readFileSync(registration, 'utf8')), lastCommand: 1 };
    jsonFile(registration, savedRegistration);
    const marker = `${overlay}.refusal`;
    const head = execFileSync('git', ['-C', f.source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const savedMarker = { generation, head, reason: 'previous marker refusal' };
    jsonFile(marker, savedMarker);

    const savedRefusal = { value: 'previous database refusal', updated_at: 1 };
    const { db } = createDatabase(overlay);
    try {
      db.prepare('INSERT INTO project_metadata (key,value,updated_at) VALUES (?,?,?)')
        .run('shared_refusal', savedRefusal.value, savedRefusal.updated_at);
    } finally { db.close(); }

    const failed = f.run(['sync'], { FIXTURE_FAIL_FSYNC_AFTER_RECORD_RENAME: registration });
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('fixture record directory fsync failed after rename');
    expect.soft(JSON.parse(fs.readFileSync(registration, 'utf8'))).toEqual(savedRegistration);
    expect.soft(fs.existsSync(marker)).toBe(true);
    if (fs.existsSync(marker)) expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual(savedMarker);
    const { db: after } = createDatabase(overlay, { readOnly: true });
    try {
      expect.soft(after.prepare('SELECT value, updated_at FROM project_metadata WHERE key = ?')
        .get('shared_refusal')).toEqual(savedRefusal);
    } finally { after.close(); }
    expect(f.success(['sync'])).toContain(`Up to date on shared base ${generation}`);
    expect(fs.existsSync(marker)).toBe(false);
  }, 60_000);

  test('preserves a prepare reservation when publication reservation fsync fails after rename', () => {
    const f = fixture();
    const { engine, repoDir, generations: [first, second], overlay } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    const registration = readyRegistration(f.index, repoDir);
    const original = fs.statSync(overlay).ino;
    const prepare = prepareRegistration(f.source, registration, second!, engine);
    const saved = { ...JSON.parse(fs.readFileSync(prepare, 'utf8')), lastCommand: 1 };
    jsonFile(prepare, saved);
    const publication = publicationRegistration(f.index, registration, second!);

    const failed = f.run(['init', '--yes', '--base', second!], { FIXTURE_FAIL_FSYNC_AFTER_RECORD_RENAME: publication });
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    expect(failed.stderr).toContain('fixture record directory fsync failed after rename');
    expect.soft(JSON.parse(fs.readFileSync(prepare, 'utf8'))).toEqual(saved);
    expect(fs.existsSync(publication)).toBe(false);
    expect(fs.statSync(overlay).ino).toBe(original);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(first);
    f.success(['init', '--yes', '--base', second!]);
    expect(fs.existsSync(prepare)).toBe(false);
    expect(fs.existsSync(publication)).toBe(false);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(second);
  }, 60_000);

  test('attempts each publication restore when the checkout record and marker restores fail', () => {
    const f = fixture();
    const { repoDir, generations: [first, second], overlay } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    const registration = readyRegistration(f.index, repoDir);
    const marker = `${overlay}.refusal`;
    const head = execFileSync('git', ['-C', f.source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    jsonFile(marker, { generation: first, head, reason: 'fixture refusal' });
    const originalMarker = fs.readFileSync(marker, 'utf8');

    const result = f.run(['init', '--yes', '--base', second!], { FIXTURE_FAIL_ROLLBACK_REGISTRATION: registration });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('fixture publication failed after registration rename');
    expect(result.stderr).toContain('fixture checkout record restore failed');
    expect(result.stderr).toContain('fixture refusal marker restore failed');
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(second);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'needs-rebase', generation: first });
    const refused = f.run(['query', 'sharedConsumerFixture', '--json']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('needs-rebase:');
    expect(fs.existsSync(marker)).toBe(false);
    const stages = fs.readdirSync(f.index).filter(name => name.startsWith('.overlay-'));
    expect(stages).toHaveLength(1);
    expect(fs.readFileSync(path.join(f.index, stages[0]!, 'previous.db.refusal'), 'utf8')).toBe(originalMarker);
  }, 60_000);

  test.each(['init', 'uninit'])('protects the generation after a publication crash and clears the pin on %s', (recovery) => {
    const f = fixture();
    const { engine, repoDir, generations: [first, second], overlay, newest } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    const registration = readyRegistration(f.index, repoDir);
    fs.writeFileSync(newest, `${first}\n`);
    const prepare = prepareRegistration(f.source, registration, second!, engine);
    const savedPrepare = fs.readFileSync(prepare, 'utf8');
    const pin = publicationRegistration(f.index, registration, second!);
    expect(fs.existsSync(pin)).toBe(false);
    const stopped = f.run(['init', '--yes', '--base', second!], { FIXTURE_KILL_ON_OVERLAY_RENAME: overlay });
    expect(stopped.signal, stopped.stderr + stopped.stdout).toBe('SIGKILL');
    expect(fs.existsSync(overlay)).toBe(true);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(first);
    expect(JSON.parse(fs.readFileSync(pin, 'utf8'))).toMatchObject({ checkout: f.source, generation: second, engine });
    if (recovery === 'init') {
      expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: second });
      f.success(['init', '--yes', '--base', second!]);
      expect(fs.existsSync(prepare)).toBe(false);
      expect(fs.readdirSync(f.index).filter(name => name.startsWith('.overlay-'))).toEqual([]);
    } else {
      f.success(['uninit', '--force']);
      expect(fs.existsSync(overlay)).toBe(false);
      expect(fs.readFileSync(prepare, 'utf8')).toBe(savedPrepare);
    }
    expect(fs.existsSync(pin)).toBe(false);
  }, 60_000);

  test('removes abandoned stages and owned older-engine files on ordinary sync of a ready overlay', () => {
    const f = fixture();
    const { generations: [generation], overlay } = prepared(f);
    f.success(['init', '--yes']);
    const original = fs.statSync(overlay).ino;
    const old = path.join(f.index, `overlay-${olderEngine}.db`);
    fs.copyFileSync(overlay, old);
    const { db: previous } = createDatabase(old);
    try {
      previous.prepare("UPDATE project_metadata SET value = ? WHERE key = 'shared_engine'").run(olderEngine);
    } finally { previous.close(); }
    const journals = ['-wal', '-shm', '-journal', '.refusal'].map(suffix => old + suffix);
    for (const filename of journals) fs.writeFileSync(filename, '');
    const { db: checked } = createDatabase(old, { readOnly: true });
    try {
      expect(checked.prepare("SELECT value FROM project_metadata WHERE key = 'shared_overlay_owner'").get()?.value)
        .toBe(ownerOf(f.index));
      expect(checked.prepare("SELECT value FROM project_metadata WHERE key = 'shared_engine'").get()?.value)
        .toBe(olderEngine);
    } finally { checked.close(); }
    const foreign = path.join(f.index, `overlay-${'b'.repeat(64)}.db`);
    fs.copyFileSync(overlay, foreign);
    const { db: other } = createDatabase(foreign);
    try {
      other.prepare("UPDATE project_metadata SET value = 'foreign' WHERE key = 'shared_overlay_owner'").run();
    } finally { other.close(); }
    const foreignBytes = fs.readFileSync(foreign);
    const emptyStage = fs.mkdtempSync(path.join(f.index, '.overlay-'));
    const abandonedStage = fs.mkdtempSync(path.join(f.index, '.overlay-'));
    const stageOwner = JSON.stringify({
      owner: ownerOf(f.index), directoryToken: fs.readFileSync(path.join(f.index, '.codegraph-directory-id'), 'utf8'),
    });
    for (const stage of [emptyStage, abandonedStage]) fs.writeFileSync(path.join(stage, 'stage-owner'), stageOwner);
    fs.copyFileSync(overlay, path.join(abandonedStage, 'previous.db'));
    const mixedStage = fs.mkdtempSync(path.join(f.index, '.overlay-'));
    fs.copyFileSync(overlay, path.join(mixedStage, 'overlay.db'));
    const foreignFile = path.join(mixedStage, 'previous.db-wal');
    fs.writeFileSync(foreignFile, 'foreign content');
    const link = path.join(f.index, '.overlay-linked');
    fs.symlinkSync(mixedStage, link);

    const synced = f.run(['sync']);
    expect(synced.status, synced.stderr).toBe(0);

    expect(fs.statSync(overlay).ino).toBe(original);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation });
    for (const filename of [old, ...journals, emptyStage, abandonedStage]) {
      expect(fs.existsSync(filename), `${filename}\n${synced.stderr}`).toBe(false);
    }
    expect(fs.readFileSync(foreign)).toEqual(foreignBytes);
    expect(fs.readFileSync(foreignFile, 'utf8')).toBe('foreign content');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  }, 50_000);

  test('reports disk-low while no local generation is usable', () => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    const flags = path.join(store, repo, 'disk-low');
    fs.mkdirSync(flags, { recursive: true });
    fs.writeFileSync(path.join(flags, hash(fs.realpathSync(f.source))), '');
    jsonFile(f.shared, f.listed(store, 4));
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'disk-low', generation: null });
  });

  test('refreshes overdue marks by consumer root and refuses a marked base even after a failed refresh', () => {
    const f = fixture();
    const { repoDir, store, generations: [first, second] } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    const base = path.join(repoDir, 'bases', first!);
    const mark = path.join(base, 'withdrawn');
    fs.writeFileSync(path.join(base, 'source-bucket'), 'test-fallback');
    jsonFile(path.join(store, 'marks-read'), { 'test-local': Date.now(), 'test-fallback': 1 });
    const unmarked = f.run(['files']);
    expect(unmarked.status, unmarked.stderr).toBe(0);
    expect(unmarked.stderr).toContain('fixture marks index unavailable');
    expect(unmarked.stdout).toContain('main.ts');
    const marks = `marks --store ${f.consumer}`;
    expect(f.log()).toEqual([marks, marks]);
    const withdrawn = f.run(['files'], { FIXTURE_WITHDRAW: mark });
    expect(withdrawn.status).toBe(1);
    expect(withdrawn.stderr).toContain('fixture marks index unavailable');
    expect(withdrawn.stderr).toContain('base-withdrawn:');
    expect(withdrawn.stdout).not.toContain('main.ts');
    expect(f.log()).toEqual([marks, marks, marks]);
    jsonFile(path.join(store, 'marks-read'), { 'test-fallback': Date.now() });
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'base-withdrawn', generation: first });
    // Ruling 218 item 2: a named generation that is withdrawn gives base-missing with the reason.
    const refused = f.run(['init', '--yes', '--force', '--base', first!]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(new RegExp(`base-missing: [^\\n]*\\b${first}\\b[^\\n]*\\bwithdrawn\\b`));
    const quietSync = f.run(['sync', '--quiet']);
    expect(quietSync.status).toBe(1);
    expect(quietSync.stderr).toContain('base-withdrawn:');
    f.success(['init', '--yes', '--force', '--base', second!]);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: second });
  }, 60_000);

  test('uses the supplying repository and bucket observation and logs a partial refresh outage', () => {
    const f = fixture();
    const { repoDir, store, generations: [generation] } = prepared(f);
    f.success(['init', '--yes', '--base', generation!]);
    const base = path.join(repoDir, 'bases', generation!);
    const manifest = path.join(base, 'manifest.json');
    const bucket = 'test-fallback';
    jsonFile(manifest, { ...JSON.parse(fs.readFileSync(manifest, 'utf8')), repositoryId: 12345 });
    fs.writeFileSync(path.join(base, 'source-bucket'), bucket);
    const observation = path.join(store, 'marks-read');
    jsonFile(observation, { [`v1/${repo}/repositories/12345`]: { [bucket]: Date.now() } });
    expect(f.success(['files'])).toContain('main.ts');
    expect.soft(f.log()).toEqual([]);
    const callsBeforeOutage = f.log().length;

    jsonFile(observation, {
      [bucket]: Date.now(),
      [`v1/${repo}/repositories/12346`]: { [bucket]: Date.now() },
    });
    const result = f.run(['files'], { FIXTURE_MARKS_WARNING: '1' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('main.ts');
    expect.soft(result.stderr).toContain('fixture supplying index unavailable');
    expect.soft(f.log().slice(callsBeforeOutage)).toEqual([`marks --store ${f.consumer}`, `marks --store ${f.consumer}`]);

    jsonFile(observation, { [`v1/${repo}/repositories/12346`]: { [bucket]: Date.now() } });
    const noReceipt = f.run(['files'], { FIXTURE_MARKS_NO_RECEIPT: '1' });
    expect(noReceipt.status, noReceipt.stderr).toBe(0);
    expect(noReceipt.stdout).toContain('main.ts');
    expect(noReceipt.stderr).toContain('No fresh withdrawal observation');
  }, 60_000);

  test.each(['managed list', 'managed list with a source clone', 'managed manifest'])('refuses to release graph output without a supplying bucket (%s)', managed => {
    const f = fixture();
    const { repoDir, store, generations: [generation] } = prepared(f);
    f.success(['init', '--yes']);
    const base = path.join(repoDir, 'bases', generation!);
    const supplier = path.join(base, 'source-bucket');
    const bucket = 'fixture-west';
    const manifest = path.join(base, 'manifest.json');
    const baseManifest = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (managed !== 'managed manifest') {
      jsonFile(f.shared, {
        store, listRevision: 5, buckets: { 'us-west1': bucket, 'us-central1': 'fixture-central' },
        repositories: [{
          repo, defaultBranch: 'main', repositoryId: 12345,
          ...(managed === 'managed list with a source clone' ? { sourceClone: f.source } : {}),
        }],
      });
    }
    jsonFile(manifest, { ...baseManifest, repositoryId: 12345 });
    fs.writeFileSync(supplier, bucket);
    jsonFile(path.join(store, 'marks-read'), { [`v1/${repo}/repositories/12345`]: { [bucket]: Date.now() } });
    expect(f.success(['files'])).toContain('main.ts');
    fs.unlinkSync(supplier);
    if (managed !== 'managed manifest') jsonFile(manifest, baseManifest);

    const answer = f.run(['files']);
    expect.soft(answer.status, answer.stdout + answer.stderr).toBe(1);
    expect.soft(answer.stdout).toBe('');
    expect(answer.stderr).toMatch(/supplying bucket.*source-bucket/);
  }, 60_000);

  test.each(['malformed bucket', 'bucket outside the pair', 'missing repository ID', 'different repository ID'])(
    'refuses a managed graph with invalid supplying provenance (%s)', problem => {
      const f = fixture();
      const { repoDir, store, generations: [generation] } = prepared(f);
      f.success(['init', '--yes']);
      const base = path.join(repoDir, 'bases', generation!);
      const supplier = path.join(base, 'source-bucket');
      const manifest = path.join(base, 'manifest.json');
      const baseManifest = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const bucket = 'fixture-west';
      jsonFile(f.shared, {
        store, listRevision: 5, buckets: { 'us-west1': bucket, 'us-central1': 'fixture-central' },
        repositories: [{ repo, defaultBranch: 'main', repositoryId: 12345 }],
      });
      fs.writeFileSync(supplier, `${bucket}\n`);
      jsonFile(manifest, { ...baseManifest, repositoryId: 12345 });
      const observation = path.join(store, 'marks-read');
      jsonFile(observation, { [`v1/${repo}/repositories/12345`]: { [bucket]: Date.now() } });
      expect(f.success(['files'])).toContain('main.ts');
      expect(f.log()).toEqual([]);

      if (problem === 'malformed bucket') fs.writeFileSync(supplier, 'bad/bucket\n');
      if (problem === 'bucket outside the pair') fs.writeFileSync(supplier, 'fixture-elsewhere\n');
      if (problem === 'missing repository ID') jsonFile(manifest, baseManifest);
      if (problem === 'different repository ID') jsonFile(manifest, { ...baseManifest, repositoryId: 12346 });
      jsonFile(observation, {
        [bucket]: Date.now(),
        [`v1/${repo}/repositories/12345`]: { 'fixture-elsewhere': Date.now() },
        [`v1/${repo}/repositories/12346`]: { [bucket]: Date.now() },
      });
      const answer = f.run(['files'], { FIXTURE_MARKS_NO_RECEIPT: '1' });
      expect.soft(answer.status, answer.stdout + answer.stderr).toBe(1);
      expect.soft(answer.stdout).toBe('');
      expect.soft(f.log()).toEqual([]);
      expect(answer.stderr).toMatch(/supplying bucket|repository ID/);
    }, 60_000,
  );

  test.each([false, true])('explicit init replaces a base with missing provenance (database missing=%s)', databaseMissing => {
    const f = fixture();
    const { repoDir, store, generations: [first, second] } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    const bucket = 'fixture-west';
    jsonFile(f.shared, {
      store, listRevision: 5, buckets: { 'us-west1': bucket, 'us-central1': 'fixture-central' },
      repositories: [{ repo, defaultBranch: 'main', repositoryId: 12345 }],
    });
    for (const generation of [first!, second!]) {
      const manifest = path.join(repoDir, 'bases', generation, 'manifest.json');
      jsonFile(manifest, { ...JSON.parse(fs.readFileSync(manifest, 'utf8')), repositoryId: 12345 });
    }
    const missingBase = path.join(repoDir, 'bases', first!);
    if (databaseMissing) fs.unlinkSync(path.join(missingBase, 'codegraph.db'));
    fs.writeFileSync(path.join(repoDir, 'bases', second!, 'source-bucket'), `${bucket}\n`);
    jsonFile(path.join(store, 'marks-read'), { [`v1/${repo}/repositories/12345`]: { [bucket]: Date.now() } });
    const status = f.run(['status', '--json']);
    expect.soft(status.status, status.stderr).toBe(0);
    if (status.status === 0) {
      expect.soft(JSON.parse(status.stdout)).toMatchObject({
        state: databaseMissing ? 'base-missing' : 'incompatible', generation: first,
      });
    }
    const replacement = f.run(['init', '--yes', '--base', second!]);
    expect(replacement.status, replacement.stdout + replacement.stderr).toBe(0);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: second });
  }, 60_000);

  test('reports a locally built base when the producer configuration includes a repository ID', () => {
    const f = fixture();
    const store = path.join(f.consumer, 'build-store');
    jsonFile(f.shared, {
      store, listRevision: 5, buckets: { 'us-west1': 'fixture-west', 'us-central1': 'fixture-central' },
      repositories: [{ repo, defaultBranch: 'main', repositoryId: 12345, sourceClone: f.source }],
    });
    expect(f.success(['base', 'build', '--repo', repo])).toContain('Shared base ');
    const repoDir = path.join(store, repo);
    const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    expect(fs.statSync(path.join(repoDir, 'bases', generation, 'codegraph.db')).isFile()).toBe(true);
    expect(f.log()).toEqual([]);
  }, 60_000);

  test('reads a locally built base with a repository ID in untagged configuration', () => {
    const f = fixture();
    const { store, generations: [generation] } = prepared(f);
    jsonFile(f.shared, {
      store, listRevision: 5, repositories: [{ repo, defaultBranch: 'main', repositoryId: 12345 }],
    });
    f.success(['init', '--yes', '--base', generation!]);
    expect(f.success(['files'])).toContain('main.ts');
    expect(f.log()).toEqual([]);
  }, 60_000);

  test.each(['live', 'expired observation', 'fresh tombstone', 'fresh in-base mark', 'blocked output', 'impact warning', 'status withdrawal'])(
    'checks withdrawal before releasing a paused query answer (%s)', async (scenario) => {
      const f = fixture();
      const { repoDir, store, generations: [generation] } = prepared(f);
      f.success(['init', '--yes', '--base', generation!]);
      const base = path.join(repoDir, 'bases', generation!);
      const lease = path.join(base, 'lease');
      const marksRead = path.join(store, 'marks-read');
      const index = path.join(f.root, 'supplying-index-withdrawal');
      const tombstone = path.join(repoDir, 'withdrawn', generation!);
      fs.writeFileSync(path.join(base, 'source-bucket'), 'test-fallback');
      fs.mkdirSync(path.dirname(tombstone));

      const queryPause = path.join(f.root, 'query-pause');
      execFileSync('mkfifo', [queryPause]);
      const fifo = fs.openSync(queryPause, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
      const fullOutput = scenario === 'blocked output' ? path.join(f.root, 'stdout-full') : undefined;
      let outputFd: number | undefined;
      let writerFd: number | undefined;
      let fillerBytes = 0;
      if (fullOutput) {
        const outputPipe = path.join(f.root, 'stdout-fifo');
        execFileSync('mkfifo', [outputPipe]);
        outputFd = fs.openSync(outputPipe, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
        const filler = Buffer.alloc(4096, 'x');
        try {
          while (true) fillerBytes += fs.writeSync(outputFd, filler);
        } catch (error) {
          expect(error).toMatchObject({ code: 'EAGAIN' });
          expect(fillerBytes).toBeGreaterThan(0);
        }
        // Node resets its inherited stdio to blocking mode on exit. Do not
        // share that file description with the test's nonblocking reader.
        writerFd = fs.openSync(outputPipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      }
      const observedAt = Date.now();
      jsonFile(marksRead, { 'test-fallback': observedAt });
      const impact = scenario === 'impact warning';
      if (impact) fs.appendFileSync(path.join(f.source, 'main.ts'), '// changed since indexing\n');
      const status = scenario === 'status withdrawal';
      const args = status ? ['status'] : [impact ? 'impact' : 'query', 'sharedConsumerFixture'];
      if (scenario !== 'fresh in-base mark') args.push('--json');
      const child = spawn(process.execPath, cliArgs(f.preload, args), {
        cwd: f.source,
        env: {
          ...f.env,
          FIXTURE_QUERY_PAUSE: queryPause,
          FIXTURE_QUERY_LEASE: lease,
          FIXTURE_MARKS_INDEX: index,
          FIXTURE_TOMBSTONE: tombstone,
          FIXTURE_MARKS_READ: marksRead,
          FIXTURE_BLOCKED_OUTPUT: fullOutput,
          FIXTURE_PAUSE_ON_FILE_DRIFT: impact ? '1' : undefined,
          FIXTURE_PAUSE_ON_STATS: status ? '1' : undefined,
        },
        stdio: ['ignore', writerFd ?? 'pipe', 'pipe'],
        timeout: 30_000,
        killSignal: 'SIGKILL',
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8').on('data', text => { stdout += text; });
      child.stderr!.setEncoding('utf8').on('data', text => { stderr += text; });
      const { promise: done, resolve, reject } = Promise.withResolvers<number | null>();
      child.once('close', resolve);
      child.once('error', reject);
      try {
        const deadline = Date.now() + 8_000;
        const ready = queryPause + '.ready';
        while (!fs.existsSync(ready) && child.exitCode === null && Date.now() < deadline) await delay(20);
        expect(fs.existsSync(ready), stderr).toBe(true);
        expect(Number(fs.readFileSync(ready, 'utf8'))).toBeGreaterThan(0);
        expect(spawnSync('flock', ['-xn', lease, 'true']).status).toBe(1);
        expect(stdout).toBe('');
        expect(f.log()).toEqual([]);

        if (scenario === 'expired observation') fs.writeFileSync(index, '');
        if (scenario === 'fresh tombstone' || impact || status) fs.writeFileSync(tombstone, '');
        if (scenario === 'fresh in-base mark') fs.writeFileSync(path.join(base, 'withdrawn'), '');
        fs.writeFileSync(queryPause + '.clock', String(observedAt + (scenario === 'expired observation' ? 3_600_001 : 1)));
        fs.writeSync(fifo, '1');
        if (fullOutput && outputFd !== undefined && writerFd !== undefined) {
          const outputDeadline = Date.now() + 8_000;
          while (!fs.existsSync(fullOutput) && child.exitCode === null && Date.now() < outputDeadline) await delay(20);
          expect(fs.existsSync(fullOutput), stderr).toBe(true);
          expect(spawnSync('flock', ['-xn', lease, 'true']).status).toBe(1);
          const sibling = spawnSync(process.execPath, ['-e', 'void process.stdout.isTTY'], {
            stdio: ['ignore', writerFd, 'pipe'],
          });
          expect(sibling.status, String(sibling.stderr)).toBe(0);
          const flags = fs.readFileSync(`/proc/self/fdinfo/${writerFd}`, 'utf8').match(/^flags:\s+([0-7]+)$/m);
          expect(flags).not.toBeNull();
          expect(parseInt(flags![1]!, 8) & fs.constants.O_NONBLOCK).toBe(0);
          const firstWrite = fs.readFileSync(fullOutput, 'utf8');
          while (fs.readFileSync(fullOutput, 'utf8') === firstWrite && child.exitCode === null && Date.now() < outputDeadline) {
            await delay(20);
          }
          const attempts = fs.readFileSync(fullOutput, 'utf8').trim().split('\n').map(Number);
          expect(attempts.length).toBeGreaterThan(1);
          expect(attempts).not.toContain(1);
          fs.writeFileSync(index, '');
          fs.writeFileSync(queryPause + '.clock.next', String(observedAt + 3_600_001));
          fs.renameSync(queryPause + '.clock.next', queryPause + '.clock');
          const filler = Buffer.alloc(fillerBytes);
          let drained = 0;
          while (drained < filler.length) {
            const count = fs.readSync(outputFd, filler, drained, filler.length - drained);
            expect(count).toBeGreaterThan(0);
            drained += count;
          }
          expect(filler.equals(Buffer.alloc(fillerBytes, 'x'))).toBe(true);
        }

        const exit = await done;
        if (outputFd !== undefined) {
          expect(() => fs.readSync(outputFd, Buffer.alloc(1))).toThrow(expect.objectContaining({ code: 'EAGAIN' }));
        }
        expect(fs.readFileSync(queryPause + '.lease', 'utf8'), scenario).toBe('0');
        if (scenario === 'live') {
          expect(exit, stderr).toBe(0);
          expect(JSON.parse(stdout)).toContainEqual(expect.objectContaining({
            node: expect.objectContaining({ name: 'sharedConsumerFixture', filePath: 'main.ts' }),
          }));
        } else if (status) {
          expect(exit, stderr).toBe(0);
          const refusal = JSON.parse(stdout);
          expect(refusal).toMatchObject({ initialized: false, state: 'base-withdrawn', generation, differences: null });
          expect(refusal).not.toHaveProperty('nodeCount');
        } else {
          expect(stderr).not.toContain('changed on disk');
          expect(stdout, scenario).toBe('');
          expect(exit, stderr).toBe(1);
          expect(stderr).toContain(`base-withdrawn: Base ${generation}`);
        }
        expect(f.log()).toEqual(scenario === 'expired observation' || fullOutput ? [`marks --store ${f.consumer}`] : []);
      } finally {
        fs.closeSync(fifo);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await done;
        if (writerFd !== undefined) fs.closeSync(writerFd);
        if (outputFd !== undefined) fs.closeSync(outputFd);
      }
    }, 60_000,
  );

  test('preserves completed exploration diagnostics when appending the new report fails partway', () => {
    const f = fixture();
    prepared(f);
    f.success(['init', '--yes']);
    const sidecar = path.join(f.root, 'diagnostics.jsonl');
    const attempt = path.join(f.root, 'partial-sidecar-write');
    const args = ['explore', 'Where is sharedConsumerFixture?'];
    const env = { CODEGRAPH_EXPLORE_DEBUG: sidecar };
    expect(f.success(args, env)).toContain('sharedConsumerFixture');
    const existing = fs.readFileSync(sidecar, 'utf8');
    expect(JSON.parse(existing).tool).toBe('codegraph_explore');
    const failed = f.run(args, { ...env, FIXTURE_SIDECAR_PARTIAL_WRITE: attempt });
    expect(failed.status, failed.stderr).toBe(0);
    expect(failed.stdout).toContain('sharedConsumerFixture');
    expect(fs.readFileSync(attempt, 'utf8')).toBe('partial write attempted');
    expect(fs.readFileSync(sidecar, 'utf8')).toBe(existing);
    f.success(args, env);
    const records = fs.readFileSync(sidecar, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    expect(records.map(record => record.tool)).toEqual(['codegraph_explore', 'codegraph_explore']);
  }, 60_000);

  test('refuses a base opened by the legacy fallback after the source list changes', () => {
    const f = fixture();
    f.success(['init', '--yes', '--local-only'], { CODEGRAPH_SHARED_CONFIG: undefined });
    const { repoDir, store, generations: [generation] } = prepared(f);
    f.success(['init', '--yes', '--base', generation!]);
    const lease = path.join(repoDir, 'bases', generation!, 'lease');
    const openEvent = path.join(f.root, 'shared-open');
    jsonFile(f.latest, f.listed(store, 5));
    jsonFile(f.shared, f.listed(store, 4, false));

    const args = ['files', '--json'];
    expect(JSON.parse(f.success(args))).toContainEqual(expect.objectContaining({ path: 'main.ts' }));
    const result = f.run(args, { FIXTURE_LATE_SHARED_OPEN: openEvent, FIXTURE_QUERY_LEASE: lease });
    expect(fs.readFileSync(openEvent, 'utf8')).toBe('1'); // The fallback opened a shared base.
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Could not confirm that the opened index is per-checkout');
    expect(spawnSync('flock', ['-xn', lease, 'true']).status).toBe(0);
  }, 60_000);

  test('retains withdrawal after the generation directory has been collected', () => {
    const f = fixture();
    const { repoDir, generations: [generation] } = prepared(f);
    f.success(['init', '--yes', '--base', generation!]);
    const tombstones = path.join(repoDir, 'withdrawn');
    fs.mkdirSync(tombstones);
    fs.writeFileSync(path.join(tombstones, generation!), '');
    fs.renameSync(path.join(repoDir, 'bases', generation!), path.join(f.root, 'collected'));
    const query = f.run(['query', 'sharedConsumerFixture']);
    expect(query.status).toBe(1);
    expect(query.stderr).toContain('base-withdrawn:');
    expect(query.stderr).toContain(generation!);
    expect(query.stdout).toBe('');
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'base-withdrawn', generation });
  }, 60_000);

  // Ruling 218 item 1: before init, a withdrawn newest generation is one that is not usable, so with
  // no other usable generation status and reads report base-missing, with no generation.
  test('reports base-missing before init when the only generation is withdrawn and collected', () => {
    const f = fixture();
    const { repoDir, generations: [generation] } = prepared(f);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'not-initialized', generation });
    const tombstones = path.join(repoDir, 'withdrawn');
    fs.mkdirSync(tombstones);
    fs.writeFileSync(path.join(tombstones, generation!), '');
    fs.renameSync(path.join(repoDir, 'bases', generation!), path.join(f.root, 'collected'));
    const status = JSON.parse(f.success(['status', '--json']));
    expect.soft(status).toMatchObject({ state: 'base-missing' });
    expect.soft(status.generation ?? null).toBeNull();
    const result = f.run(['query', 'sharedConsumerFixture', '--json']);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('base-missing:');
  }, 60_000);

  test('checks overlay contents only when explicitly requested in JSON status', () => {
    const f = fixture();
    prepared(f);
    expect(JSON.parse(f.success(['status', '--json', '--verify-content']))).toMatchObject({ contentCheck: 'unknown', mismatched: [], unreadable: ['.'] });
    f.success(['init', '--yes']);
    expect(JSON.parse(f.success(['status', '--json']))).not.toHaveProperty('contentCheck');
    expect(JSON.parse(f.success(['status', '--json', '--verify-content']))).toMatchObject({ contentCheck: 'match', mismatched: [], unreadable: [] });
    fs.writeFileSync(path.join(f.source, 'main.ts'), 'export function sharedConsumerFixture() { return 2; }\n');
    expect(JSON.parse(f.success(['status', '--json', '--verify-content']))).toMatchObject({ contentCheck: 'mismatch', mismatched: ['main.ts'], unreadable: [] });
  }, 50_000);

  test('waits for checkout readers during init, sync, and uninit with no flock deadline', async () => {
    const f = fixture();
    const { overlay } = prepared(f);
    f.success(['init', '--yes']);
    const lock = path.join(f.index, 'shared-init.lock');
    for (const args of [['init', '--yes'], ['sync'], ['uninit', '--force']]) {
      const release = holdLock(lock, 'shared');
      const worker = start(f, f.source, lock, args);
      try {
        await expectLockWait([worker]);
        expect(fs.existsSync(overlay)).toBe(true);
        expect(fs.readFileSync(worker.event + '.args', 'utf8')).not.toMatch(/"-w"|"--timeout[="]/);
      } finally {
        release();
        expect(await worker.done).toEqual({ code: 0, stderr: expect.any(String) });
      }
    }
    expect(fs.existsSync(overlay)).toBe(false);
  }, 60_000);

  test('serializes forced overlay rebuilds of distinct checkouts on the store lock', async () => {
    const f = fixture();
    const { store, overlay } = prepared(f);
    const second = path.join(f.root, 'second-checkout');
    git(f.source, 'worktree', 'add', '--detach', second);
    git(second, 'remote', 'set-url', 'origin', 'git@github.com:example/shared-consumer.git');
    f.success(['init', '--yes']);
    const secondInit = f.run(['init', '--yes'], {}, second);
    expect(secondInit.status, secondInit.stderr + secondInit.stdout).toBe(0);
    const original = fs.statSync(overlay).ino;
    const lock = path.join(store, 'rebuild.lock');
    const release = holdLock(lock, 'exclusive');
    const processes = [f.source, second].map(cwd => start(f, cwd, lock, ['index', '--force', '--quiet']));
    try {
      await expectLockWait(processes);
      expect(fs.statSync(overlay).ino).toBe(original);
      for (const { event } of processes) {
        expect(fs.readFileSync(event + '.args', 'utf8')).not.toMatch(/"-w"|"--timeout[="]/);
      }
    } finally {
      release();
      const results = await Promise.all(processes.map(({ done }) => done));
      expect(results).toEqual([{ code: 0, stderr: expect.any(String) }, { code: 0, stderr: expect.any(String) }]);
    }
    expect(processes.map(({ event }) => fs.readFileSync(event, 'utf8'))).toEqual(['acquired', 'acquired']);
    expect(fs.statSync(overlay).ino).not.toBe(original);
  }, 60_000);

  test('serializes migration from an older engine during a normal explicit init', async () => {
    const f = fixture();
    const oldSettings = { CODEGRAPH_PARSE_TIMEOUT_MS: '15000' };
    const old = prepared(f, 1, oldSettings);
    f.success(['init', '--yes'], oldSettings);
    const current = prepared(f);
    expect(current.overlay).not.toBe(old.overlay);
    const lock = path.join(current.store, 'rebuild.lock');
    const release = holdLock(lock, 'exclusive');
    const worker = start(f, f.source, lock, ['init', '--yes', '--base', current.generations[0]!]);
    try {
      await expectLockWait([worker]);
      expect(fs.existsSync(old.overlay)).toBe(true);
      expect(fs.existsSync(current.overlay)).toBe(false);
    } finally {
      release();
      expect(await worker.done).toEqual({ code: 0, stderr: expect.any(String) });
    }
    expect(fs.readFileSync(worker.event, 'utf8')).toBe('acquired');
    expect(fs.existsSync(old.overlay)).toBe(false);
    expect(fs.existsSync(current.overlay)).toBe(true);
  }, 60_000);
});
