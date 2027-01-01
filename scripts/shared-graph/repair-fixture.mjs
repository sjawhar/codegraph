// Fixtures shared by check-repair.mjs and the class controls it imports
// (Task 2's sync-controls.mjs). A fixture is a source clone with an origin, a
// shared checkout and a fresh checkout as worktrees, a store, and shared.json
// in a private XDG directory.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const REPO = 'example.invalid/codegraph/class-checks';

export class Fixture {
  constructor(cell, name, files, { cli, extraEnv = {} }) {
    this.root = join(cell, name);
    mkdirSync(this.root);
    this.cli = cli;
    this.extraEnv = extraEnv;
    this.source = join(this.root, 'source');
    this.checkout = join(this.root, 'shared');
    this.fresh = join(this.root, 'fresh');
    this.store = join(this.root, 'store');
    this.sharedXdg = join(this.root, 'config');
    this.freshXdg = join(this.root, 'fresh-config');
    this.home = join(this.root, 'home');
    for (const dir of [join(this.sharedXdg, 'codegraph'), this.freshXdg, this.home]) mkdirSync(dir, { recursive: true });
    this.config = join(this.sharedXdg, 'codegraph', 'shared.json');
    this.run(this.root, 'git', ['init', '-q', '--initial-branch=main', this.source]);
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(this.source, path, '..'), { recursive: true });
      writeFileSync(join(this.source, path), body);
    }
    writeFileSync(join(this.source, '.gitignore'), '/.codegraph/\n');
    this.git(this.source, ['add', '.']);
    this.git(this.source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'Fixture']);
    this.git(this.source, ['remote', 'add', 'origin', `https://${REPO}.git`]);
    for (const worktree of [this.checkout, this.fresh]) this.git(this.source, ['worktree', 'add', '-q', '--detach', worktree, 'HEAD']);
    writeFileSync(this.config, JSON.stringify({ store: this.store, repositories: [
      { repo: REPO, defaultBranch: 'main', sourceClone: this.source }] }));
    this.streams = [];
  }

  env(cwd, extra = {}) {
    const fresh = cwd === this.fresh;
    return {
      PATH: process.env.PATH, HOME: this.home, TMPDIR: process.env.TMPDIR ?? '/tmp',
      XDG_CONFIG_HOME: fresh ? this.freshXdg : this.sharedXdg,
      ...(fresh ? {} : { CODEGRAPH_SHARED_CONFIG: this.config }),
      CODEGRAPH_SHARED_DIR: '', CODEGRAPH_DIR: '.codegraph', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1',
      NO_COLOR: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...this.extraEnv, ...extra,
    };
  }

  run(cwd, command, args, env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }) {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 120_000 });
    if (result.error) throw result.error;
    return result;
  }

  git(cwd, args) {
    const result = this.run(cwd, 'git', ['-c', 'core.hooksPath=/dev/null', ...args]);
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  }

  // Runs the CLI and records its streams under <fixture>/<label>.{stdout,stderr}.
  codegraph(cwd, args, { label, extra, cli = this.cli } = {}) {
    const result = this.run(cwd, cli, args, this.env(cwd, extra));
    if (label) {
      writeFileSync(join(this.root, `${label}.stdout`), result.stdout);
      writeFileSync(join(this.root, `${label}.stderr`), result.stderr);
      this.streams.push({ label, status: result.status, stdout: join(this.root, `${label}.stdout`),
        stderr: join(this.root, `${label}.stderr`) });
    }
    return result;
  }

  // Starts the CLI in the background and records its streams as codegraph() does.
  // Resolves when it exits, with performance.now() at the exit as `endedAt`.
  codegraphStarted(cwd, args, { label, extra, cli = this.cli } = {}) {
    const child = spawn(cli, args, { cwd, env: this.env(cwd, extra), stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [], stderr = [];
    child.stdout.on('data', (data) => stdout.push(data));
    child.stderr.on('data', (data) => stderr.push(data));
    const kill = setTimeout(() => child.kill('SIGKILL'), 120_000);
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status, signal) => {
        clearTimeout(kill);
        const result = { status, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
          endedAt: performance.now() };
        if (label) {
          writeFileSync(join(this.root, `${label}.stdout`), result.stdout);
          writeFileSync(join(this.root, `${label}.stderr`), result.stderr);
          this.streams.push({ label, status, stdout: join(this.root, `${label}.stdout`), stderr: join(this.root, `${label}.stderr`) });
        }
        resolve(result);
      });
    });
  }

  setUp() {
    const build = this.codegraph(this.source, ['base', 'build', '--repo', REPO], { label: 'base-build' });
    if (build.status !== 0) throw new Unknown(`base build exited ${build.status}`, this);
    const init = this.codegraph(this.checkout, ['init', '--yes', '--local-only'], { label: 'shared-init' });
    if (init.status !== 0) throw new Unknown(`shared init exited ${init.status}: ${init.stdout.trim()}`, this);
    return this;
  }
}

// A result the instrument could not see: never a pass.
export class Unknown extends Error {
  constructor(message, fixture) {
    super(message);
    this.fixture = fixture;
  }
}

// The harness's public fixture (scripts/test-shared-graph.mjs), with calls
// across files, so the base seals resolution dependencies.
export const PUBLIC_FIXTURE = {
  'src/core.ts': [
    'export function fixtureLeaf(value: number) { return value + 1; }',
    'export function fixtureAnchor() { return fixtureLeaf(2); }',
    'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
    'export function fixtureAmbiguous() { return fixtureAnchor(); }',
    '',
  ].join('\n'),
  'src/caller.ts': [
    'import { fixtureAnchor } from "./core";',
    'export function fixtureCaller() { return fixtureAnchor(); }',
    'export function fixtureAmbiguous() { return fixtureCaller(); }',
    '',
  ].join('\n'),
  'src/caller.test.ts': [
    'import { fixtureCaller } from "./caller";',
    'export function fixtureTest() { return fixtureCaller() === 3; }',
    '',
  ].join('\n'),
};
export const sweepFile = (names) => ['import { fixtureAnchor } from "./core";', '',
  ...names.map((name, index) => `export function ${name}() { return fixtureAnchor() + ${index}; }`), ''].join('\n');
