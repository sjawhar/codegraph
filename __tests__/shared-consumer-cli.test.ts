import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, test } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { holdLock } from '../src/shared/files';

const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
const repo = 'github.com/example/shared-consumer';
const absent = '00000000-0000-4000-8000-000000000000';
const olderEngine = 'a'.repeat(64);
const temporary: string[] = [];

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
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
  // Source builds omit the bundled extension. These reads do not use FTS ranking.
  const scorer = path.resolve(path.dirname(cli), '../db');
  fs.writeFileSync(preload, `
if (!require('node:fs').existsSync(${JSON.stringify(path.join(scorer, 'codegraph-fts-scorer.so'))})) {
  require(${JSON.stringify(path.join(scorer, 'fts-scorer.js'))}).loadFtsScorer = db => db.enableLoadExtension(false);
}
const killOnOverlay = process.env.FIXTURE_KILL_ON_OVERLAY_RENAME;
const failRegistration = process.env.FIXTURE_FAIL_ON_REGISTRATION_RENAME;
const failRollback = process.env.FIXTURE_FAIL_ROLLBACK_REGISTRATION;
if (killOnOverlay || failRegistration || failRollback) {
  const fs = require('node:fs');
  const rename = fs.renameSync;
  let published = false;
  fs.renameSync = (from, to) => {
    if (to === failRegistration) throw new Error('fixture registration rename failed');
    if (to === failRollback) {
      if (published) throw new Error('fixture checkout record restore failed');
      rename(from, to);
      published = true;
      throw new Error('fixture publication failed after registration rename');
    }
    if (failRollback && from.endsWith('/previous.db.refusal')) {
      throw new Error('fixture refusal marker restore failed');
    }
    rename(from, to);
    if (from === killOnOverlay || to === killOnOverlay) process.kill(process.pid, 'SIGKILL');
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
  const registration = path.join(repoDir, 'overlays', `${hash(fs.realpathSync(f.source))}.json`);
  return { engine, store, repoDir, generations, newest, overlay, registration };
}

function prepareRegistration(checkoutRoot: string, registration: string, generation: string, engine: string): string {
  const checkout = fs.realpathSync(checkoutRoot);
  const file = path.join(path.dirname(registration), `${hash(`prepare\0${checkout}\0${generation}`)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  jsonFile(file, { checkout, generation, engine, lastCommand: Date.now() });
  return file;
}

function expectBaseMissing(f: Fixture, args: string[]) {
  const result = f.run(args, { CODEGRAPH_TRACE_PARSE: f.trace });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toMatch(/base-missing:.*codegraph-bases prepare/);
  expect(fs.existsSync(path.join(f.index, 'codegraph.db'))).toBe(false);
  expect(fs.existsSync(f.trace)).toBe(false);
}

function start(f: Fixture, cwd: string, lock: string, args: string[]) {
  const event = path.join(f.root, `${path.basename(cwd)}-flock-event`);
  fs.writeFileSync(event, '');
  const child = spawn(process.execPath, cliArgs(f.preload, args), {
    cwd,
    env: { ...f.env, FIXTURE_FLOCK_PATH: lock, FIXTURE_FLOCK_EVENT: event },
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
    expect(identity.engine).toMatchObject({ overlay: expect.any(Number) });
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

  test('refuses to build a base with consumer config and no source clone', () => {
    const f = fixture();
    const store = path.join(f.consumer, olderEngine);
    jsonFile(f.shared, f.listed(store, 4));
    const result = f.run(['base', 'build', '--repo', repo]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('sourceClone');
    expect(fs.existsSync(store)).toBe(false);
  });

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
    const { engine, store, generations: [first, second], newest, registration } = prepared(f, 2);
    f.success(['init', '--yes']);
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
    expect(saved).toEqual({ checkout: fs.realpathSync(f.source), generation: first, engine, lastCommand: expect.any(Number) });
    jsonFile(registration, { ...saved, lastCommand: 1 });
    expect(f.success(['files'])).toContain('main.ts');
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).lastCommand).toBeGreaterThan(1);
  }, 60_000);

  test('removes the checkout registration on uninit without consuming a prepare reservation', () => {
    const f = fixture();
    const { engine, generations: [generation], overlay, registration } = prepared(f);
    f.success(['init', '--yes']);
    const reserved = prepareRegistration(f.source, registration, generation!, engine);
    expect(fs.existsSync(registration)).toBe(true);
    f.success(['uninit', '--force']);
    expect(fs.existsSync(overlay)).toBe(false);
    expect(fs.existsSync(registration)).toBe(false);
    expect(fs.existsSync(reserved)).toBe(true);
  }, 50_000);

  test('leaves the prior generation and older engine files on a failed explicit rebuild', () => {
    const f = fixture();
    const { engine, generations: [first], overlay, registration } = prepared(f);
    f.success(['init', '--yes']);
    const old = path.join(f.index, `overlay-${olderEngine}.db`);
    for (const suffix of ['', '-wal', '-shm', '.refusal']) fs.writeFileSync(old + suffix, 'old');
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

  test('keeps the previous database when writing its replacement registration fails', () => {
    const f = fixture();
    const { engine, generations: [first, second], overlay, registration } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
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

  test('attempts each publication restore when the checkout record and marker restores fail', () => {
    const f = fixture();
    const { generations: [first, second], overlay, registration } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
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

  test('keeps the visible overlay and protects its generation if publication is killed', () => {
    const f = fixture();
    const { engine, generations: [first, second], overlay, registration } = prepared(f, 2);
    f.success(['init', '--yes', '--base', first!]);
    const pin = path.join(path.dirname(registration), `${hash(`prepare\0${f.source}\0${second}`)}.json`);
    expect(fs.existsSync(pin)).toBe(false);
    const stopped = f.run(['init', '--yes', '--base', second!], { FIXTURE_KILL_ON_OVERLAY_RENAME: overlay });
    expect(stopped.signal, stopped.stderr + stopped.stdout).toBe('SIGKILL');
    expect(fs.existsSync(overlay)).toBe(true);
    expect(JSON.parse(fs.readFileSync(registration, 'utf8')).generation).toBe(first);
    expect(JSON.parse(fs.readFileSync(pin, 'utf8'))).toMatchObject({ checkout: f.source, generation: second, engine });
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: second });
    f.success(['init', '--yes', '--base', second!]);
    expect(fs.existsSync(pin)).toBe(false);
    expect(fs.readdirSync(f.index).filter(name => name.startsWith('.overlay-'))).toEqual([]);
  }, 60_000);

  test('removes abandoned stages and older-engine files on ordinary sync of a ready overlay', () => {
    const f = fixture();
    const { generations: [generation], overlay } = prepared(f);
    f.success(['init', '--yes']);
    const original = fs.statSync(overlay).ino;
    const old = path.join(f.index, `overlay-${olderEngine}.db`);
    const oldFiles = ['', '-wal', '-shm', '-journal', '.refusal'].map(suffix => old + suffix);
    for (const filename of oldFiles) fs.writeFileSync(filename, 'old');
    const emptyStage = fs.mkdtempSync(path.join(f.index, '.overlay-'));
    const abandonedStage = fs.mkdtempSync(path.join(f.index, '.overlay-'));
    fs.copyFileSync(overlay, path.join(abandonedStage, 'previous.db'));
    const mixedStage = fs.mkdtempSync(path.join(f.index, '.overlay-'));
    fs.copyFileSync(overlay, path.join(mixedStage, 'overlay.db'));
    const foreignFile = path.join(mixedStage, 'previous.db-wal');
    fs.writeFileSync(foreignFile, 'foreign content');
    const link = path.join(f.index, '.overlay-linked');
    fs.symlinkSync(mixedStage, link);

    f.success(['sync']);

    expect(fs.statSync(overlay).ino).toBe(original);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation });
    for (const filename of [...oldFiles, emptyStage, abandonedStage]) expect(fs.existsSync(filename), filename).toBe(false);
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
    const withdrawn = f.run(['files'], { FIXTURE_WITHDRAW: mark });
    expect(withdrawn.status).toBe(1);
    expect(withdrawn.stderr).toContain('fixture marks index unavailable');
    expect(withdrawn.stderr).toContain('base-withdrawn:');
    expect(withdrawn.stdout).not.toContain('main.ts');
    expect(f.log()).toEqual([`marks --store ${f.consumer}`, `marks --store ${f.consumer}`]);
    jsonFile(path.join(store, 'marks-read'), { 'test-fallback': Date.now() });
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'base-withdrawn', generation: first });
    const refused = f.run(['init', '--yes', '--force', '--base', first!]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('base-withdrawn:');
    const quietSync = f.run(['sync', '--quiet']);
    expect(quietSync.status).toBe(1);
    expect(quietSync.stderr).toContain('base-withdrawn:');
    f.success(['init', '--yes', '--force', '--base', second!]);
    expect(JSON.parse(f.success(['status', '--json']))).toMatchObject({ state: 'ready', generation: second });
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

  test('checks overlay contents only when explicitly requested in JSON status', () => {
    const f = fixture();
    prepared(f);
    expect(JSON.parse(f.success(['status', '--json', '--verify-content']))).toMatchObject({ contentCheck: 'mismatch', mismatched: [], unreadable: [] });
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
