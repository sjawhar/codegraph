import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';

const cli = path.resolve('dist/bin/codegraph.js');
const repo = 'example.invalid/codegraph/private-worktree-recovery';

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-private-worktree-recovery-')));
  const source = path.join(directory, 'source');
  const config = path.join(directory, 'config', 'codegraph');
  const store = path.join(directory, 'store');
  const repository = path.join(store, repo);
  const worktree = path.join(repository, 'source');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  const commit = (message: string) => {
    git(source, 'add', '-A');
    git(source, 'commit', '-qm', message);
    return git(source, 'rev-parse', 'HEAD');
  };
  fs.mkdirSync(config, { recursive: true });
  git(directory, 'init', '-q', '--initial-branch=main', source);
  git(source, 'remote', 'add', 'origin', `https://${repo}.git`);
  fs.writeFileSync(path.join(source, '.gitignore'), '/z-ignored.ts\n');
  for (const i of [1, 2, 3]) fs.writeFileSync(path.join(source, `f${i}.ts`), `export function probe${i}() { return ${i}; }\n`);
  const original = commit('Initial source');
  fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
  }));
  const build = (extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, 'base', 'build', '--repo', repo], {
    cwd: source, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, XDG_CONFIG_HOME: path.dirname(config), CODEGRAPH_DIR: '.codegraph',
      CODEGRAPH_SHARED_DIR: store, CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1', ...extra },
  });
  const manifestPath = () => path.join(repository, 'bases', fs.readFileSync(path.join(repository, 'newest'), 'utf8').trim(), 'manifest.json');
  const published = () => JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
  return { directory, source, repository, worktree, original, git, commit, build, manifestPath, published };
}

function interruptCheckout(directory: string, type: 'create' | 'update') {
  const attrs = path.join(directory, 'attributes');
  const count = path.join(directory, 'count');
  const receipt = path.join(directory, 'killed');
  const smudge = path.join(directory, 'interrupt-checkout.sh');
  const preload = path.join(directory, 'interrupt-checkout.cjs');
  fs.writeFileSync(attrs, '*.ts filter=interrupt-private-checkout\n');
  fs.writeFileSync(smudge, `#!/bin/sh
n=$(cat "$CG_TEST_BUILD_COUNT" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s\\n' "$n" > "$CG_TEST_BUILD_COUNT"
if [ "$n" -eq 2 ]; then
  pids=''
  parent=$PPID
  while [ "$parent" -gt 1 ] && [ "$parent" -ne "$CG_TEST_BUILD_PID" ]; do
    case "$(cat /proc/$parent/comm)" in git) pids="$pids $parent" ;; esac
    parent=$(cut -d' ' -f4 /proc/$parent/stat)
  done
  [ "$parent" -eq "$CG_TEST_BUILD_PID" ] && [ -n "$pids" ] || exit 94
  printf '%s\\n' "$pids $parent" > "$CG_TEST_BUILD_RECEIPT"
  kill -KILL $pids "$parent"
fi
exec cat
`, { mode: 0o700 });
  fs.writeFileSync(preload, `const cp = require('node:child_process');
const original = cp.execFileSync;
cp.execFileSync = function (program, args, options) {
  if (program !== 'git' || !Array.isArray(args)) return original.apply(this, arguments);
  const match = ${type === 'create'} ? args.includes('worktree') && args.includes('add') : args.includes('checkout') && args.includes('--detach');
  if (match) {
    return original.call(this, program, ['-c', ${JSON.stringify(`core.attributesFile=${attrs}`)},
      '-c', 'filter.interrupt-private-checkout.smudge=exec "$CG_TEST_BUILD_SMUDGE"', ...args],
      { ...options, env: { ...process.env, ...options?.env, CG_TEST_BUILD_PID: String(process.pid),
        CG_TEST_BUILD_COUNT: ${JSON.stringify(count)}, CG_TEST_BUILD_RECEIPT: ${JSON.stringify(receipt)},
        CG_TEST_BUILD_SMUDGE: ${JSON.stringify(smudge)} } });
  }
  return original.apply(this, arguments);
};
`);
  return { extra: { NODE_OPTIONS: `--require=${preload}` }, receipt };
}

function expectInterrupted(result: SpawnSyncReturns<string>, receipt: string) {
  expect(fs.existsSync(receipt), result.stderr).toBe(true);
  expect(result.signal === 'SIGKILL' || result.status === 137, result.stderr).toBe(true);
}

test.runIf(process.platform === 'linux')('a base build retries after Git dies with an initializing worktree lock', () => {
  const f = fixture();
  try {
    const fault = interruptCheckout(f.directory, 'create');
    expectInterrupted(f.build(fault.extra), fault.receipt);
    const registered = f.git(f.source, 'worktree', 'list', '--porcelain');
    expect(registered).toContain(`worktree ${f.worktree}\n`);
    expect(registered).toContain('locked initializing');
    expect(fs.existsSync(path.join(f.repository, 'source.creating'))).toBe(true);
    const retry = f.build();
    expect(retry.status, retry.stderr).toBe(0);
    expect(f.published().commit).toBe(f.original);
    expect(f.git(f.source, 'worktree', 'list', '--porcelain')).not.toContain('locked initializing');
    expect(fs.existsSync(path.join(f.repository, 'source.creating'))).toBe(false);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
}, 120_000);

test.runIf(process.platform === 'linux')('a base build recovers a partial private checkout and preserves unrelated files', () => {
  const f = fixture();
  try {
    const built = f.build();
    expect(built.status, built.stderr).toBe(0);
    const oldManifest = f.published();
    expect(oldManifest.commit).toBe(f.original);
    fs.writeFileSync(path.join(f.source, 'a-added.ts'), 'export function added() { return 9; }\n');
    fs.writeFileSync(path.join(f.source, 'f1.ts'), 'export function changed() { return 10; }\n');
    fs.writeFileSync(path.join(f.source, 'z-ignored.ts'), 'export function intended() { return 11; }\n');
    f.git(f.source, 'add', '-f', 'z-ignored.ts');
    const intended = f.commit('Advance default branch');
    delete oldManifest.engine.baseFormat;
    fs.chmodSync(f.manifestPath(), 0o600);
    fs.writeFileSync(f.manifestPath(), JSON.stringify(oldManifest));
    fs.chmodSync(f.manifestPath(), 0o400);

    const fault = interruptCheckout(f.directory, 'update');
    expectInterrupted(f.build(fault.extra), fault.receipt);
    expect(f.git(f.worktree, 'rev-parse', 'HEAD')).toBe(f.original);
    expect(f.git(f.worktree, 'ls-files', '--others', '--exclude-standard')).toContain('a-added.ts');
    const unrelated = path.join(f.worktree, 'keep.txt');
    fs.writeFileSync(unrelated, 'keep untracked');
    const dirty = f.build();
    expect(dirty.status, dirty.stderr).toBe(1);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('keep untracked');
    fs.unlinkSync(unrelated);
    const ignored = path.join(f.worktree, 'z-ignored.ts');
    expect(fs.existsSync(ignored)).toBe(false);
    fs.writeFileSync(ignored, 'keep ignored');
    const blocked = f.build();
    expect(blocked.status, blocked.stderr).toBe(1);
    expect(fs.readFileSync(ignored, 'utf8')).toBe('keep ignored');
    fs.unlinkSync(ignored);
    const retry = f.build();
    expect(retry.status, retry.stderr).toBe(0);
    expect(f.published().commit).toBe(intended);
    expect(f.git(f.worktree, 'status', '--porcelain')).toBe('');
    expect(fs.existsSync(path.join(f.repository, 'source.updating'))).toBe(false);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
}, 120_000);
