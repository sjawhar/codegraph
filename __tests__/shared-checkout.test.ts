import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, expect } from 'vitest';

const cli = path.resolve('dist/bin/codegraph.js');
const repo = 'github.com/example/shared-checkout';

test.runIf(process.platform === 'linux')('a configured checkout cannot use or create a standalone index', () => {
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
    const run = (shared: boolean, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(config),
        CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: shared ? store : '', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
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
    const initialized = run(true, 'init', '--yes');
    expect(initialized.status, initialized.stderr).toBe(0);
    expect(fs.statSync(path.join(root, '.codegraph', 'codegraph.db')).mtimeMs).toBe(before.mtimeMs);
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
