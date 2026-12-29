import { execFile, execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, expect } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { holdLock } from '../src/shared/files';

const cli = path.resolve(process.env.CODEGRAPH_SHARED_CHECKOUT_DIST ?? 'dist', 'bin', 'codegraph.js');
const repo = 'github.com/example/shared-checkout';

function setMetadata(database: string, key: string, value: string): void {
  const { db } = createDatabase(database);
  try {
    expect(db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(value, key).changes).toBe(1);
  } finally { db.close(); }
}

function expectNeedsRebase(result: SpawnSyncReturns<string>, ...inputs: string[]): void {
  const output = result.stdout + result.stderr;
  expect(result.status, output).toBe(1);
  expect(output).toContain('needs-rebase');
  for (const input of inputs) expect(output).toContain(input);
}

function sharedInputFixture(tmp: string, files: Record<string, string>) {
  const source = path.join(tmp, 'source');
  const checkout = path.join(tmp, 'checkout');
  const config = path.join(tmp, 'config', 'codegraph');
  const store = path.join(tmp, 'store');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim();
  git('init', '--initial-branch=main', source);
  git('-C', source, 'remote', 'add', 'origin', `https://${repo}.git`);
  for (const [file, text] of Object.entries(files)) {
    const filename = path.join(source, file);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, text);
  }
  git('-C', source, 'add', '.');
  git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
  git('clone', '--local', source, checkout);
  git('-C', checkout, 'remote', 'set-url', 'origin', `https://${repo}.git`);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
  }));
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, XDG_CONFIG_HOME: path.dirname(config),
      CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
  });
  const built = run(source, 'base', 'build', '--repo', repo);
  expect(built.status, built.stdout + built.stderr).toBe(0);
  return { checkout, git, run };
}

async function runContending(root: string, tools: string, env: NodeJS.ProcessEnv, args: string[]): Promise<void> {
  fs.mkdirSync(tools, { recursive: true });
  const events = [path.join(tools, 'first'), path.join(tools, 'second')];
  for (const file of events) fs.writeFileSync(file, '');
  const realFlock = execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(tools, 'flock'), `#!/bin/sh
case "$(readlink /proc/self/fd/3)" in
  */shared-init.lock)
    case "$1" in
      -xn)
        "$FIXTURE_FLOCK" "$@"
        result=$?
        printf 'attempt' > "$FIXTURE_EVENTS"
        exit "$result";;
      *) printf 'attempt' > "$FIXTURE_EVENTS";;
    esac;;
esac
exec "$FIXTURE_FLOCK" "$@"
`, { mode: 0o700 });
  const release = holdLock(path.join(root, '.codegraph', 'shared-init.lock'), 'exclusive');
  const gate = Promise.withResolvers<void>();
  const attempted = (file: string) => fs.readFileSync(file, 'utf8') === 'attempt';
  const check = () => { if (events.every(attempted)) gate.resolve(); };
  const watches = events.map(file => fs.watch(file, check));
  const workers = events.map(file => {
    const done = Promise.withResolvers<{ error: Error | null; stdout: string; stderr: string }>();
    execFile(process.execPath, [cli, ...args], {
      cwd: root, timeout: 45_000, encoding: 'utf8',
      env: { ...env, PATH: `${tools}:${env.PATH}`, FIXTURE_FLOCK: realFlock, FIXTURE_EVENTS: file },
    }, (error, stdout, stderr) => {
      if (!attempted(file)) gate.reject(new Error(`Command never attempted the checkout lock: ${stdout}${stderr}`));
      else check();
      done.resolve({ error, stdout, stderr });
    });
    return done.promise;
  });
  try {
    await gate.promise;
  } finally {
    for (const watch of watches) watch.close();
    release();
    for (const { error, stdout, stderr } of await Promise.all(workers)) {
      expect.soft(error, stdout + stderr).toBeNull();
    }
  }
}

test.runIf(process.platform === 'linux')('a configured checkout cannot use or create a standalone index', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-checkout-'));
  try {
    const home = path.join(tmp, 'home');
    const root = path.join(tmp, 'worktree');
    const store = path.join(tmp, 'store');
    const config = path.join(home, '.config', 'codegraph');
    fs.mkdirSync(root);
    fs.mkdirSync(config, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', 'git@github.com:example/shared-checkout.git');
    fs.writeFileSync(path.join(root, 'main.ts'), 'export function sharedFixture() { return 1; }\n');
    git('add', 'main.ts');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
    const environment = (shared: boolean) => ({ ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config),
      CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: shared ? store : '', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' });
    const run = (shared: boolean, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 45_000, env: environment(shared),
    });
    const legacy = run(false, 'init', '--yes', '--local-only');
    expect(legacy.status, legacy.stderr).toBe(0);
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store: path.join(tmp, 'unused'), repositories: [{ repo, defaultBranch: 'main', sourceClone: root }],
    }));
    const missing = run(true, 'status', '--json');
    expect(missing.status, missing.stderr).toBe(0);
    expect(JSON.parse(missing.stdout)).toMatchObject({ initialized: false, mode: 'shared', state: 'base-missing', repo, store });
    for (const args of [['init', '--yes'], ['sync'], ['index'], ['query', 'sharedFixture']]) {
      const missing = run(true, ...args);
      expect(missing.status).toBe(1);
      expect(missing.stdout + missing.stderr).toContain('base-missing');
    }
    const base = run(true, 'base', 'build', '--repo', repo);
    expect(base.status, base.stderr).toBe(0);
    const before = fs.statSync(path.join(root, '.codegraph', 'codegraph.db'));
    await runContending(root, path.join(tmp, 'init-tools'), environment(true), ['init', '--yes']);
    const overlays = fs.readdirSync(path.join(root, '.codegraph')).filter(name => /^overlay-.*\.db$/.test(name));
    expect.soft(overlays).toHaveLength(1);
    if (!overlays.length) {
      const initialized = run(true, 'init', '--yes');
      expect(initialized.status, initialized.stderr).toBe(0);
    }
    await runContending(root, path.join(tmp, 'sync-tools'), environment(true), ['sync']);
    expect(fs.statSync(path.join(root, '.codegraph', 'codegraph.db')).mtimeMs).toBe(before.mtimeMs);
    const overlay = path.join(root, '.codegraph', overlays[0]!);
    setMetadata(overlay, 'shared_differences', '1');
    try {
      const sync = run(true, 'sync');
      expect(sync.status, sync.stdout + sync.stderr).toBe(1);
      expect(sync.stdout + sync.stderr).toContain('needs-rebase');
    } finally {
      setMetadata(overlay, 'shared_differences', '0');
    }
    const repoDir = path.join(store, repo);
    const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    const donor = path.join(repoDir, 'bases', generation, 'codegraph.db');
    fs.chmodSync(donor, 0o600);
    try {
      setMetadata(donor, 'shared_repo', 'github.com/example/wrong-donor');
      const sync = run(true, 'sync');
      expect.soft(sync.status, sync.stdout + sync.stderr).toBe(1);
      expect.soft(sync.stdout + sync.stderr).toContain('incompatible');
    } finally {
      setMetadata(donor, 'shared_repo', repo);
      fs.chmodSync(donor, 0o400);
    }
    const removed = run(true, 'uninit', '--force');
    expect(removed.status, removed.stderr).toBe(0);
    expect(fs.existsSync(path.join(root, '.codegraph', 'codegraph.db'))).toBe(true);
    const src = path.join(root, 'main.ts');
    const st = fs.statSync(src);
    fs.writeFileSync(src, 'export function sharedFixture() { return 2; }\n');
    fs.utimesSync(src, st.atime, st.mtime);
    const refused = run(true, 'init', '--yes');
    expect(refused.status).toBe(1);
    expect(refused.stdout + refused.stderr).toContain('needs-rebase');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 85_000);

test.runIf(process.platform === 'linux')('shared init refuses installed packages and untracked config inputs outside the base', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-inputs-'));
  try {
    const source = path.join(tmp, 'source');
    const home = path.join(tmp, 'home');
    const config = path.join(home, '.config', 'codegraph');
    const store = path.join(tmp, 'store');
    fs.mkdirSync(source);
    fs.mkdirSync(config, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' });
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', `https://${repo}.git`);
    fs.writeFileSync(path.join(source, '.gitignore'), 'node_modules/\ncodegraph.json\ngenerated.ts\n');
    fs.writeFileSync(path.join(source, 'tsconfig.json'), '{"extends":"../base-options.json"}\n');
    fs.writeFileSync(path.join(source, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(source, 'caller.ts'), [
      "import { parseToken } from 'tokenlib';",
      "import { generated } from './generated';",
      "export function useIt() { return parseToken('x') + generated(); }",
    ].join('\n'));
    fs.writeFileSync(path.join(source, 'definition.ts'), 'export function parseToken(s: string) { return s; }\n');
    const external = path.join(tmp, 'external.ts');
    fs.writeFileSync(external, 'export function beforeLink() { return 1; }\n');
    fs.symlinkSync(external, path.join(source, 'linked.ts'));
    git('add', '.gitignore', 'tsconfig.json', 'package.json', 'caller.ts', 'definition.ts', 'linked.ts');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));
    const runWithEnv = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config),
        CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1', ...extra },
    });
    const run = (cwd: string, ...args: string[]) => runWithEnv(cwd, args);
    const built = run(source, 'base', 'build', '--repo', repo);
    expect(built.status, built.stderr).toBe(0);
    const parent = path.join(tmp, 'parent');
    const local = path.join(tmp, 'local');
    const child = path.join(parent, 'child');
    const configOnly = path.join(tmp, 'config');
    const aliasParent = path.join(tmp, 'alias-parent');
    const alias = path.join(aliasParent, 'alias');
    const unrelated = path.join(tmp, 'unrelated');
    const generated = path.join(tmp, 'generated');
    fs.mkdirSync(parent);
    fs.mkdirSync(aliasParent);
    git('worktree', 'add', '--detach', local, 'HEAD');
    git('worktree', 'add', '--detach', child, 'HEAD');
    git('worktree', 'add', '--detach', configOnly, 'HEAD');
    git('worktree', 'add', '--detach', alias, 'HEAD');
    git('worktree', 'add', '--detach', unrelated, 'HEAD');
    git('worktree', 'add', '--detach', generated, 'HEAD');
    const unrelatedPackage = path.join(unrelated, 'node_modules', 'unused-package');
    fs.mkdirSync(unrelatedPackage, { recursive: true });
    fs.writeFileSync(path.join(unrelatedPackage, 'package.json'), '{"name":"unused-package"}\n');
    fs.writeFileSync(path.join(generated, 'generated.ts'), 'export function generated() { return 1; }\n');
    for (const directory of [local, parent]) {
      const pkg = path.join(directory, 'node_modules', 'tokenlib');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"tokenlib","version":"1.0.0"}\n');
    }
    fs.writeFileSync(path.join(configOnly, 'codegraph.json'), '{"webRoot":"public"}\n');
    fs.writeFileSync(path.join(aliasParent, 'base-options.json'), '{"compilerOptions":{"baseUrl":".","paths":{"tokenlib":["./definition"]}}}\n');
    for (const checkout of [local, child, configOnly, alias, generated]) {
      expect(git('-C', checkout, 'status', '--porcelain')).toBe('');
      const refused = run(checkout, 'init', '--yes');
      expect(refused.status, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stdout + refused.stderr, checkout).toContain('needs-rebase');
      expect(fs.existsSync(path.join(checkout, '.codegraph')), checkout).toBe(false);
    }
    const accepted = run(unrelated, 'init', '--yes');
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    const readable = run(unrelated, 'query', 'parseToken', '--json');
    expect(readable.status, readable.stdout + readable.stderr).toBe(0);
    expect(JSON.parse(readable.stdout)).toMatchObject([
      { node: { name: 'parseToken', kind: 'function', filePath: 'definition.ts' } },
      { node: { name: 'tokenlib', kind: 'import', filePath: 'caller.ts' } },
    ]);
    const installed = path.join(unrelated, 'node_modules', 'tokenlib');
    fs.mkdirSync(installed);
    fs.writeFileSync(path.join(installed, 'package.json'), '{"name":"tokenlib"}\n');
    const indexDir = path.join(unrelated, '.codegraph');
    const overlayName = fs.readdirSync(indexDir).find(name => /^overlay-.*\.db$/.test(name));
    expect(overlayName).toBeDefined();
    const overlay = path.join(indexDir, overlayName!);
    const { db: reader } = createDatabase(overlay, { readOnly: true });
    try {
      reader.exec('BEGIN');
      expect(reader.prepare('SELECT value FROM project_metadata WHERE key = ?').get('shared_differences')).toMatchObject({ value: '0' });
      // Keep the real SQLite read transaction open until sync hits its write deadline.
      expectNeedsRebase(run(unrelated, 'sync'), 'caller.ts', 'tokenlib');
      const readWhileLocked = run(unrelated, 'query', 'parseToken', '--json');
      expectNeedsRebase(readWhileLocked, 'caller.ts', 'tokenlib');
      expect(readWhileLocked.stdout).toBe('');
    } finally { reader.close(); }
    const marker = `${overlay}.refusal`;
    const persisted = JSON.parse(fs.readFileSync(marker, 'utf8'));
    expect(persisted).toMatchObject({
      generation: fs.readFileSync(path.join(store, repo, 'newest'), 'utf8').trim(),
      head: git('-C', unrelated, 'rev-parse', 'HEAD').trim(),
    });
    expect(persisted.reason).toContain('caller.ts');
    expect(persisted.reason).toContain('tokenlib');
    expectNeedsRebase(run(unrelated, 'sync'), 'caller.ts', 'tokenlib');
    const read = run(unrelated, 'query', 'parseToken', '--json');
    expectNeedsRebase(read, 'caller.ts', 'tokenlib');
    expect(read.stdout).toBe('');
    expectNeedsRebase(run(unrelated, 'init', '--yes'), 'caller.ts', 'tokenlib');
    const state = run(unrelated, 'status', '--json');
    expect(JSON.parse(state.stdout)).toMatchObject({
      initialized: false, state: 'needs-rebase', differences: null, refusal: persisted.reason,
    });
    fs.rmSync(installed, { recursive: true });
    setMetadata(overlay, 'shared_differences', 'invalid');
    const invalid = run(unrelated, 'sync');
    expect.soft(invalid.status, invalid.stdout + invalid.stderr).toBe(1);
    expect.soft(invalid.stdout + invalid.stderr).toContain('incompatible');
    const stillRefused = run(unrelated, 'status', '--json');
    expect.soft(JSON.parse(stillRefused.stdout)).toMatchObject({ state: 'needs-rebase' });
    setMetadata(overlay, 'shared_differences', '0');
    const recovered = run(unrelated, 'sync');
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    fs.mkdirSync(installed);
    fs.writeFileSync(path.join(installed, 'package.json'), '{"name":"tokenlib"}\n');
    const failRename = path.join(tmp, 'fail-marker.cjs');
    fs.writeFileSync(failRename, `const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to.endsWith('.db.refusal')) throw Object.assign(new Error('injected marker rename failure'), { code: 'EIO' });
  return rename(from, to);
};
`);
    const { db: held } = createDatabase(overlay, { readOnly: true });
    try {
      held.exec('BEGIN');
      expect(held.prepare('SELECT value FROM project_metadata WHERE key = ?').get('shared_differences')).toMatchObject({ value: '0' });
      const removed = runWithEnv(unrelated, ['sync'], { NODE_OPTIONS: `--require=${failRename}` });
      expectNeedsRebase(removed, 'caller.ts', 'tokenlib');
      expect(fs.existsSync(overlay)).toBe(false);
      const unavailable = run(unrelated, 'status', '--json');
      expect(JSON.parse(unavailable.stdout)).toMatchObject({ initialized: false, state: 'not-initialized', differences: null });
      const staleRead = run(unrelated, 'query', 'parseToken', '--json');
      expect(staleRead.status).toBe(1);
      expect(staleRead.stdout + staleRead.stderr).toContain('not-initialized');
    } finally { held.close(); }
    expectNeedsRebase(run(unrelated, 'init', '--yes'), 'caller.ts', 'tokenlib');
    const linked = path.join(tmp, 'linked');
    git('worktree', 'add', '--detach', linked, 'HEAD');
    fs.writeFileSync(external, 'export function afterLink() { return 2; }\n');
    expect(git('-C', linked, 'status', '--porcelain')).toBe('');
    const changedTarget = run(linked, 'init', '--yes');
    expect(changedTarget.status, changedTarget.stdout + changedTarget.stderr).toBe(1);
    expect(changedTarget.stdout + changedTarget.stderr).toContain('needs-rebase');
    expect(fs.existsSync(path.join(linked, '.codegraph'))).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 85_000);

test.runIf(process.platform === 'linux')('shared sync refuses ignored C# project settings that change call resolution', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-csharp-'));
  try {
    const source = path.join(tmp, 'source');
    const checkout = path.join(tmp, 'checkout');
    const fresh = path.join(tmp, 'fresh');
    const store = path.join(tmp, 'store');
    const config = path.join(tmp, 'shared', 'codegraph');
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', cwd: tmp }).trim();
    const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, XDG_CONFIG_HOME: cwd === fresh ? path.join(tmp, 'standalone') : path.dirname(config),
        CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: '', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
    });
    const reads = ['callees', 'Runs', '--file', 'src/CatalogSpec.cs', '--json'];
    const configFile = 'src/Directory.Build.props';
    git('init', '--initial-branch=main', source);
    git('-C', source, 'remote', 'add', 'origin', `https://${repo}.git`);
    fs.mkdirSync(path.join(source, 'src'));
    fs.writeFileSync(path.join(source, '.gitignore'), `/${configFile}\n/.codegraph/\n`);
    fs.writeFileSync(path.join(source, 'src/CatalogSpec.cs'), 'namespace App.Specs;\npublic class CatalogSpec {\n    public void Runs() { Call(1); }\n}\n');
    fs.writeFileSync(path.join(source, 'src/ExpressionBuilder.cs'), 'namespace App.Execution;\npublic static class ExpressionBuilder {\n    public static object Call(object target) => target;\n}\n');
    git('-C', source, 'add', '.');
    git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
    for (const root of [checkout, fresh]) git('-C', source, 'worktree', 'add', '--detach', root, 'HEAD');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));
    const built = run(source, 'base', 'build', '--repo', repo);
    expect(built.status, built.stdout + built.stderr).toBe(0);
    const attached = run(checkout, 'init', '--yes', '--local-only');
    expect(attached.status, attached.stdout + attached.stderr).toBe(0);
    const before = run(checkout, ...reads);
    expect(before.status, before.stdout + before.stderr).toBe(0);
    expect(JSON.parse(before.stdout)).toMatchObject({ targets: [{ name: 'Runs' }], callees: [] });
    for (const root of [checkout, fresh]) {
      fs.writeFileSync(path.join(root, configFile), '<Project><ItemGroup><Using Include="App.Execution.ExpressionBuilder" Static="true"/></ItemGroup></Project>\n');
      expect(git('-C', root, 'check-ignore', configFile)).toBe(configFile);
    }
    const full = run(fresh, 'init', '--yes', '--local-only');
    expect(full.status, full.stdout + full.stderr).toBe(0);
    const changed = run(fresh, ...reads);
    expect(changed.status, changed.stdout + changed.stderr).toBe(0);
    expect(JSON.parse(changed.stdout).callees).toMatchObject([{ name: 'Call', filePath: 'src/ExpressionBuilder.cs' }]);
    for (const args of [['sync'], reads]) {
      const refused = run(checkout, ...args);
      expect(refused.status, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stdout + refused.stderr).toContain('needs-rebase');
    }
    fs.unlinkSync(path.join(checkout, configFile));
    const recovered = run(checkout, 'sync');
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(run(checkout, ...reads).stdout).toBe(before.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 45_000);

test.runIf(process.platform === 'linux').each(['directory', 'FIFO', 'non-directory ancestor'])(
  'shared sync blocks reads after replacing a tracked source with a %s',
  (replacement) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-file-kind-'));
    try {
      const source = 'src/main.ts';
      const contents = 'export function trackedFixture() { return 1; }\n';
      const { checkout, run } = sharedInputFixture(tmp, { [source]: contents });
      const reads = ['query', 'trackedFixture', '--json'];
      const attached = run(checkout, 'init', '--yes', '--local-only');
      expect(attached.status, attached.stdout + attached.stderr).toBe(0);
      const before = run(checkout, ...reads);
      expect(before.status, before.stdout + before.stderr).toBe(0);
      expect(JSON.parse(before.stdout)).toMatchObject([{ node: { name: 'trackedFixture', filePath: source } }]);

      const filename = path.join(checkout, source);
      const parent = path.dirname(filename);
      fs.unlinkSync(filename);
      const changedInput = replacement === 'non-directory ancestor' ? path.dirname(source) : source;
      if (replacement === 'directory') {
        fs.mkdirSync(filename);
      } else if (replacement === 'FIFO') {
        execFileSync('mkfifo', [filename]);
      } else {
        fs.rmdirSync(parent);
        fs.writeFileSync(parent, 'A file in place of the source directory.\n');
      }
      const sync = run(checkout, 'sync');
      const blocked = run(checkout, ...reads);
      const state = run(checkout, 'status', '--json');
      expect.soft(sync.status, sync.stdout + sync.stderr).toBe(1);
      expect.soft(sync.stderr).toContain('needs-rebase');
      expect.soft(blocked.status, blocked.stdout + blocked.stderr).toBe(1);
      expect.soft(blocked.stderr).toContain('needs-rebase');
      expect.soft(blocked.stdout).toBe('');
      expect(state.status, state.stdout + state.stderr).toBe(0);
      expect(JSON.parse(state.stdout)).toMatchObject({
        initialized: false, state: 'needs-rebase', refusal: expect.stringContaining(changedInput),
      });

      fs.rmSync(parent, { recursive: true });
      fs.mkdirSync(parent);
      fs.writeFileSync(filename, contents);
      expectNeedsRebase(run(checkout, ...reads), changedInput);
      const recovered = run(checkout, 'sync');
      expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
      const after = run(checkout, ...reads);
      expect(after.status, after.stdout + after.stderr).toBe(0);
      expect(after.stdout).toBe(before.stdout);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
  45_000,
);

test.runIf(process.platform === 'linux')('shared checkout accepts an unchanged Cargo root glob and refuses an added member', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-cargo-glob-'));
  try {
    const provider = '[package]\nname = "glob-tools"\nversion = "0.1.0"\nedition = "2021"\n';
    const { checkout, git, run } = sharedInputFixture(tmp, {
      '.gitignore': '/.codegraph/\n/extra-crate/\n',
      'Cargo.toml': '[workspace]\nmembers = ["*"]\nresolver = "2"\n',
      'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nglob-tools = "0.1.0"\n',
      'app/src/lib.rs': 'pub fn use_workspace() -> i32 { glob_tools::workspace_value() }\n',
      'provider/Cargo.toml': provider,
      'provider/src/lib.rs': 'pub fn workspace_value() -> i32 { 1 }\n',
    });
    const reads = ['callees', 'use_workspace', '--file', 'app/src/lib.rs', '--json'];
    const attached = run(checkout, 'init', '--yes', '--local-only');
    expect(attached.status, attached.stdout + attached.stderr).toBe(0);
    const before = run(checkout, ...reads);
    expect(before.status, before.stdout + before.stderr).toBe(0);
    expect(JSON.parse(before.stdout)).toMatchObject({
      targets: [{ name: 'use_workspace', filePath: 'app/src/lib.rs' }],
      callees: [{ name: 'workspace_value', filePath: 'provider/src/lib.rs' }],
    });
    const matching = run(checkout, 'sync');
    expect(matching.status, matching.stdout + matching.stderr).toBe(0);

    const added = path.join(checkout, 'extra-crate');
    fs.mkdirSync(path.join(added, 'src'), { recursive: true });
    fs.writeFileSync(path.join(added, 'Cargo.toml'), provider.replace('glob-tools', 'extra-tools'));
    fs.writeFileSync(path.join(added, 'src/lib.rs'), 'pub fn extra_value() -> i32 { 2 }\n');
    expect(git('-C', checkout, 'check-ignore', 'extra-crate/Cargo.toml')).toBe('extra-crate/Cargo.toml');
    expect(git('-C', checkout, 'status', '--porcelain')).toBe('');
    expectNeedsRebase(run(checkout, 'sync'));
    const blocked = run(checkout, ...reads);
    expectNeedsRebase(blocked);
    expect(blocked.stdout).toBe('');

    fs.rmSync(added, { recursive: true });
    const recovered = run(checkout, 'sync');
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    const after = run(checkout, ...reads);
    expect(after.status, after.stdout + after.stderr).toBe(0);
    expect(after.stdout).toBe(before.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 45_000);

test.runIf(process.platform === 'linux')('base build retries a stopped build after the default branch advances', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-base-retry-'));
  try {
    const source = path.join(tmp, 'source');
    const home = path.join(tmp, 'home');
    const config = path.join(home, '.config', 'codegraph');
    const store = path.join(tmp, 'store');
    const repoDir = path.join(store, repo);
    const worktree = path.join(repoDir, 'source');
    const staging = path.join(repoDir, 'bases', '.building-Ab123Z');
    const stopped = path.join(worktree, '.codegraph-build-11111111-1111-4111-8111-111111111111');
    fs.mkdirSync(source);
    fs.mkdirSync(config, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' });
    const commit = (body: string) => {
      fs.writeFileSync(path.join(source, 'main.ts'), body);
      git('add', 'main.ts');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
      return git('rev-parse', 'HEAD').trim();
    };
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', `https://${repo}.git`);
    const old = commit('export function retryBase() { return 1; }\n');
    git('worktree', 'add', '--detach', worktree, old);
    fs.mkdirSync(staging, { recursive: true });
    fs.mkdirSync(stopped);
    fs.writeFileSync(path.join(stopped, '.gitignore'), '*\n!.gitignore\n');
    fs.writeFileSync(path.join(stopped, 'codegraph.db'), 'incomplete staging data');
    const current = commit('export function retryBase() { return 2; }\n');
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));
    const build = () => spawnSync(process.execPath, [cli, 'base', 'build', '--repo', repo], {
      cwd: source, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config),
        CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
    });
    const unknown = path.join(worktree, 'not-owned-by-build.txt');
    fs.writeFileSync(unknown, 'keep');
    const dirty = build();
    expect(dirty.status).toBe(1);
    expect(fs.readFileSync(unknown, 'utf8')).toBe('keep');
    expect(git('-C', worktree, 'rev-parse', 'HEAD').trim()).toBe(old);
    fs.unlinkSync(unknown);
    const retried = build();
    expect(retried.status, retried.stdout + retried.stderr).toBe(0);
    const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'bases', generation, 'manifest.json'), 'utf8'));
    expect(manifest.commit).toBe(current);
    expect(fs.existsSync(stopped)).toBe(false);
    expect(fs.existsSync(staging)).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 85_000);
