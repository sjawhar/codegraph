#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { tmpdir } from 'node:os';
import { defineCheck, isCheckFailure } from './check-failure.mjs';

const absent = defineCheck('repair.false-refusal', 'FALSE_REFUSAL');
const stale = defineCheck('repair.stale-read', 'STALE_READ');
const optin = defineCheck('repair.config-access', 'CONFIG_ACCESS');
const inputChange = defineCheck('repair.ignored-input', 'STALE_READ');
const faults = fileURLToPath(new URL('./faults.cjs', import.meta.url));
const fixtureScript = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));
const repo = 'example.invalid/codegraph/class-check';
const original = 'export function staleAnchor() { return 9; }\n';
const sourceFiles = { 'src/main.ts': original, 'control.ts': 'export function control() { return 1; }\n' };

class Fixture {
  constructor(label, files, cli, parent) {
    this.root = mkdtempSync(join(parent, `${label}-`));
    this.source = join(this.root, 'source');
    this.checkout = join(this.root, 'checkout');
    this.fresh = join(this.root, 'fresh');
    this.cli = cli;
    const home = join(this.root, 'home');
    const configDir = join(home, '.config/codegraph');
    mkdirSync(configDir, { recursive: true });
    this.config = join(configDir, 'shared.json');
    this.env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1',
      ...(process.env.CODEGRAPH_KERNEL === '0' ? { CODEGRAPH_KERNEL: '0' } : {}) };
    this.git(this.root, 'init', '--initial-branch=main', this.source);
    for (const [name, body] of Object.entries({ '.gitignore': '/.codegraph/\n', ...files })) {
      const file = join(this.source, name);
      mkdirSync(resolve(file, '..'), { recursive: true });
      writeFileSync(file, body);
    }
    this.git(this.source, 'add', '.');
    this.git(this.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture');
    this.git(this.source, 'remote', 'add', 'origin', `https://${repo}.git`);
    for (const checkout of [this.checkout, this.fresh]) this.git(this.source, 'worktree', 'add', '--detach', checkout, 'HEAD');
  }

  git(cwd, ...args) {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: this.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  run(cwd, args, label, { shared = cwd !== this.fresh, env = {} } = {}) {
    const config = shared ? { CODEGRAPH_SHARED_CONFIG: this.config } : { XDG_CONFIG_HOME: join(this.root, 'fresh-config') };
    const result = spawnSync(this.cli, args, { cwd, env: { ...this.env, ...config, ...env }, encoding: 'utf8', timeout: 60000 });
    if (result.error) throw result.error;
    writeFileSync(join(this.root, `${label}.json`), JSON.stringify({ status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }));
    return result;
  }

  configure() {
    writeFileSync(this.config, JSON.stringify({ store: join(this.root, 'store'), repositories: [{ repo, sourceClone: this.source, defaultBranch: 'main' }] }));
  }

  attach() {
    this.configure();
    const base = this.run(this.source, ['base', 'build', '--repo', repo], 'base');
    assert.equal(base.status, 0, base.stderr);
    const init = this.run(this.checkout, ['init', '--yes', '--local-only'], 'attach');
    assert.equal(init.status, 0, init.stderr);
  }
}

function cargoTarget(cli, scratch) {
  const fixture = new Fixture('cargo-target', {
    'Cargo.toml': '[workspace]\nmembers = ["*"]\nresolver = "2"\n',
    'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nglob-tools = "0.1.0"\n',
    'app/src/lib.rs': 'pub fn use_workspace() -> i32 { glob_tools::workspace_value() }\n',
    'provider/Cargo.toml': '[package]\nname = "glob-tools"\nversion = "0.1.0"\nedition = "2021"\n',
    'provider/src/lib.rs': 'pub fn workspace_value() -> i32 { 1 }\n',
  }, cli, scratch);
  fixture.attach();
  const query = ['callees', 'use_workspace', '--file', 'app/src/lib.rs', '--json'];
  const healthy = fixture.run(fixture.checkout, query, 'healthy');
  assert.deepEqual(JSON.parse(healthy.stdout).callees.map(n => `${n.name}@${n.filePath}`), ['workspace_value@provider/src/lib.rs']);
  for (const checkout of [fixture.checkout, fixture.fresh]) {
    mkdirSync(join(checkout, 'target'));
    assert.equal(fixture.git(checkout, 'status', '--porcelain', '--untracked-files=all'), '');
  }
  assert.equal(fixture.run(fixture.fresh, ['init', '--local-only', '--yes'], 'fresh-init').status, 0);
  const fresh = fixture.run(fixture.fresh, query, 'fresh');
  assert.equal(fresh.stdout, healthy.stdout);
  const sync = fixture.run(fixture.checkout, ['sync'], 'sync');
  const read = fixture.run(fixture.checkout, query, 'read');
  absent.assert(sync.status === 0 && read.status === 0 && read.stdout === fresh.stdout,
    { path: 'target' }, `Empty target/ changed no fresh result, but sync/read exited ${sync.status}/${read.status} (${fixture.root})`);
  rmdirSync(join(fixture.checkout, 'target'));
  console.log(`A cargo-target-empty ${fixture.root}`);
}

function ignoredProjectFiles(cli, scratch) {
  const app = 'app/Main.vb';
  const fixture = new Fixture('vbproj-ignored', {
    '.gitignore': '/.codegraph/\n*.vbproj\n',
    [app]: `Public Class AppMain
    Public Sub RunImported(ByVal worker As Worker)
        worker.DoWork()
    End Sub
End Class
`,
    'lib/Worker.vb': `Namespace Services
    Public Class Worker
        Public Sub DoWork()
        End Sub
    End Class
End Namespace
`,
    'other/Worker.vb': `Namespace Elsewhere
    Public Class Worker
        Public Sub DoWork()
        End Sub
    End Class
End Namespace
`,
  }, cli, scratch);
  fixture.attach();
  const query = ['callees', 'RunImported', '--file', app, '--json'];
  const clean = fixture.run(fixture.checkout, query, 'before-ignored-projects');
  const calls = (read) => JSON.parse(read.stdout).callees.map(({ name, filePath }) => [name, filePath]);
  assert.deepEqual(calls(clean), []);
  const projects = {
    'app/App.vbproj': '<Project><ItemGroup><Import Include="WorkerRoot.Services"/></ItemGroup></Project>\n',
    'lib/Lib.vbproj': '<Project><PropertyGroup><RootNamespace>WorkerRoot</RootNamespace></PropertyGroup></Project>\n',
  };
  for (const checkout of [fixture.checkout, fixture.fresh]) {
    for (const [file, bytes] of Object.entries(projects)) writeFileSync(join(checkout, file), bytes);
    assert.equal(fixture.git(checkout, 'status', '--porcelain', '--untracked-files=all'), '');
  }
  assert.equal(fixture.run(fixture.fresh, ['init', '--local-only', '--yes'], 'fresh-init').status, 0);
  const fresh = fixture.run(fixture.fresh, query, 'fresh-read');
  assert.deepEqual(calls(fresh), [['DoWork', 'lib/Worker.vb']]);
  const sync = fixture.run(fixture.checkout, ['sync'], 'ignored-sync');
  const read = fixture.run(fixture.checkout, query, 'ignored-read');
  inputChange.assert(sync.status === 1 && read.status === 1 && !read.stdout && read.stderr.includes('needs-rebase'),
    { subject: 'vbproj-ignored' }, `Changed ignored project settings were not refused (${fixture.root})`);
  for (const file of Object.keys(projects)) unlinkSync(join(fixture.checkout, file));
  assert.equal(fixture.run(fixture.checkout, ['sync'], 'ignored-restore').status, 0);
  assert.equal(fixture.run(fixture.checkout, query, 'ignored-restored-read').stdout, clean.stdout);
  console.log(`A vbproj-ignored ${fixture.root}`);
}

function verifyRefusal(cli, scratch) {
  const fixture = new Fixture('damaged-source', sourceFiles, cli, scratch);
  fixture.attach();
  const query = ['query', 'staleAnchor', '--json'];
  const healthy = fixture.run(fixture.checkout, query, 'healthy');
  assert.equal(JSON.parse(healthy.stdout)[0].node.name, 'staleAnchor');
  const file = join(fixture.checkout, 'src/main.ts');
  unlinkSync(file);
  symlinkSync('main.ts', file);
  try {
    assert.equal(fixture.run(fixture.checkout, ['sync'], 'damaged-sync').status, 1);
    const read = fixture.run(fixture.checkout, query, 'damaged-read');
    stale.assert(read.status === 1 && !read.stdout && read.stderr.includes('needs-rebase'),
      { path: 'src/main.ts' }, `After a symlink loop, the shared read exited ${read.status} (${fixture.root})`);
  } finally {
    unlinkSync(file);
    writeFileSync(file, original);
  }
  assert.equal(fixture.run(fixture.checkout, ['sync'], 'restore').status, 0);
  assert(process.getuid?.() !== 0, 'UNKNOWN: mode-000 needs a non-root identity');
  chmodSync(file, 0);
  try {
    assert.throws(() => readFileSync(file), { code: 'EACCES' });
    assert.equal(fixture.run(fixture.checkout, ['sync'], 'mode-000-sync').status, 1);
    const read = fixture.run(fixture.checkout, query, 'mode-000-read');
    stale.assert(read.status === 1 && !read.stdout && read.stderr.includes('needs-rebase'),
      { subject: 'mode-000' }, fixture.root);
  } finally { chmodSync(file, 0o644); }
  assert.equal(fixture.run(fixture.checkout, ['sync'], 'mode-000-restore').status, 0);
  assert.equal(fixture.run(fixture.checkout, query, 'mode-000-restored-read').stdout, healthy.stdout);
  for (const window of ['initial-verification', 'late-revalidation']) {
    const reached = join(fixture.root, `${window}.reached`);
    const env = { NODE_OPTIONS: `--require=${faults}`, CODEGRAPH_HARNESS_FAULT: JSON.stringify({ window, reached, kind: 'kill' }) };
    const killed = fixture.run(fixture.checkout, ['sync'], `${window}-killed`, { env });
    assert(readFileSync(reached, 'utf8').includes(window), `UNKNOWN: ${window} was never entered`);
    assert(killed.signal === 'SIGKILL' || killed.status === 137, `UNKNOWN: unexpected sync termination in ${window}`);
    const read = fixture.run(fixture.checkout, query, `${window}-read`);
    stale.assert(read.status === 1 && !read.stdout && read.stderr.includes('verification did not finish'), { subject: window }, fixture.root);
    assert.equal(fixture.run(fixture.checkout, ['sync'], `${window}-restore`).status, 0);
    assert.equal(fixture.run(fixture.checkout, query, `${window}-restored-read`).stdout, healthy.stdout);
  }
  const pointer = join(fixture.root, 'store', repo, 'newest');
  const predecessor = readFileSync(pointer, 'utf8');
  writeFileSync(join(fixture.source, 'src/main.ts'), original.replace('return 9', 'return 10'));
  fixture.git(fixture.source, 'add', 'src/main.ts');
  fixture.git(fixture.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'New base');
  const reached = join(fixture.root, 'publication.reached');
  const env = { NODE_OPTIONS: `--require=${faults}`, CODEGRAPH_HARNESS_FAULT: JSON.stringify({ window: 'publication', route: 'base', reached, kind: 'kill' }) };
  const killed = fixture.run(fixture.source, ['base', 'build', '--repo', repo], 'publication-kill', { env });
  assert.equal(readFileSync(reached, 'utf8'), 'base/publication\n');
  assert(killed.signal === 'SIGKILL' || killed.status === 137);
  assert.equal(readFileSync(pointer, 'utf8'), predecessor);
  assert.equal(fixture.run(fixture.checkout, query, 'publication-kill-read').stdout, healthy.stdout);
  assert.equal(fixture.run(fixture.source, ['base', 'build', '--repo', repo], 'publication-retry').status, 0);
  assert.notEqual(readFileSync(pointer, 'utf8'), predecessor);
  assert.equal(fixture.run(fixture.checkout, query, 'new-publication-pinned-read').stdout, healthy.stdout);
  console.log(`B changed input, both verification kills and base publication kill ${fixture.root}`);
}

function standaloneOptIn(cli, scratch) {
  assert(process.getuid?.() !== 0, 'UNKNOWN: mode-000 needs a non-root identity');
  const fixture = new Fixture('config-access', sourceFiles, cli, scratch);
  const opts = { shared: false, env: { XDG_CONFIG_HOME: fixture.env.XDG_CONFIG_HOME } };
  assert.equal(fixture.run(fixture.fresh, ['init', '--local-only', '--yes'], 'local-init', opts).status, 0);
  const query = ['query', 'staleAnchor', '--json'];
  const before = fixture.run(fixture.fresh, query, 'before', opts);
  assert.equal(JSON.parse(before.stdout)[0].node.name, 'staleAnchor');
  fixture.configure();
  chmodSync(fixture.config, 0);
  try {
    const after = fixture.run(fixture.fresh, query, 'after', opts);
    optin.assert(after.status === 0 && after.stdout === before.stdout && after.stderr === before.stderr,
      { path: fixture.config }, `Standalone read changed when XDG shared.json was unreadable (${after.status})`);
  } finally { chmodSync(fixture.config, 0o600); }
  console.log(`C standalone opt-in ${fixture.root}`);
}

const { values } = parseArgs({ options: {
  class: { type: 'string' }, cli: { type: 'string' },
  scratch: { type: 'string' }, dist: { type: 'string' },
} });
try {
  const cli = resolve(values.cli);
  const scratch = values.scratch ?? tmpdir();
  switch (values.class) {
    case 'A': cargoTarget(cli, scratch); ignoredProjectFiles(cli, scratch); break;
    case 'B': verifyRefusal(cli, scratch); break;
    case 'C': standaloneOptIn(cli, scratch); break;
    case 'D':
    case 'E': {
      const args = ['--disable-warning=ExperimentalWarning', fixtureScript, '--cli', cli, '--scratch', scratch];
      if (values.dist) args.push('--dist', values.dist);
      const env = { ...process.env };
      let log;
      if (values.class === 'D') {
        const scrambler = fileURLToPath(new URL('./scramble-check-message.cjs', import.meta.url));
        log = join(mkdtempSync(join(scratch, 'class-D-')), 'scramble.jsonl');
        args.unshift('--require', scrambler);
        env.CODEGRAPH_SCRAMBLE_CHECK_MESSAGE = JSON.stringify({ log });
      }
      const run = spawnSync(process.execPath, args, { env, stdio: 'inherit', timeout: 180000 });
      if (run.error) throw run.error;
      process.exitCode = run.status ?? 2;
      if (log && run.status === 0) {
        const records = readFileSync(log, 'utf8').trimEnd().split('\n').map(JSON.parse);
        const expected = ['PARSED_FILES', 'MISSING_DEFINITION', 'BYTE_MISMATCH', 'ROW_MISMATCH',
          'PHYSICAL_ID_MISMATCH', 'NOT_INDEXED', 'WRONG_DATABASE'];
        for (const code of expected) {
          assert(records.some(record => record.code === code && record.via === 'check-failure' &&
            record.scrambled !== record.original), `UNKNOWN: no scrambled check for ${code}`);
        }
        console.log(`D scrambled ${expected.join(', ')} ${log}`);
      }
      break;
    }
    default: throw new Error('Pass --class A, B, C, D, or E');
  }
} catch (error) {
  console.error(error);
  process.exitCode = isCheckFailure(error) ? 1 : 2;
}
