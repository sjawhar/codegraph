import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';

const cli = path.resolve(process.env.CODEGRAPH_SHARED_CHECKOUT_DIST ?? 'dist', 'bin', 'codegraph.js');
const repo = 'example.invalid/fixtures/framework-inputs';
const earlyPage = 'sample-00/app/page.tsx';
const latePage = 'z-late/app/page.tsx';
const lateManifest = 'z-late/package.json';
const nextManifest = '{"dependencies":{"next":"1"}}\n';

function write(root: string, file: string, contents: string): void {
  const filename = path.join(root, file);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, contents);
}

test.runIf(process.platform === 'linux')('shared sync refuses an ignored manifest that adds a Next.js route', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-framework-'));
  try {
    const source = path.join(tmp, 'source');
    const checkout = path.join(tmp, 'checkout');
    const sibling = path.join(tmp, 'sibling');
    const control = path.join(tmp, 'control');
    const fresh = path.join(tmp, 'fresh');
    const config = path.join(tmp, 'shared');
    const store = path.join(tmp, 'store');
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' };
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', `core.hooksPath=${os.devNull}`, ...args], {
      cwd, env, encoding: 'utf8', stdio: 'pipe',
    }).trim();
    const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', timeout: 30_000,
      env: { ...env, XDG_CONFIG_HOME: cwd === control || cwd === fresh ? path.join(tmp, 'standalone') : config,
        CODEGRAPH_DIR: '.codegraph', CODEGRAPH_SHARED_DIR: '', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1' },
    });
    const success = (cwd: string, ...args: string[]) => {
      const result = run(cwd, ...args);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    };
    const read = ['callees', '/', '--json'];
    const init = ['init', '--yes', '--local-only'];

    git(tmp, 'init', '--initial-branch=main', source);
    git(source, 'remote', 'add', 'origin', `https://${repo}.git`);
    write(source, '.gitignore', `/${lateManifest}\n/.codegraph/\n`);
    // Fill project-wide manifest detection before it reaches the late app, so
    // only extraction's per-file manifest lookup can see the ignored input.
    for (let i = 0; i < 24; i++) {
      const dir = `sample-${String(i).padStart(2, '0')}`;
      write(source, `${dir}/package.json`, i === 0 ? nextManifest : '{}\n');
      if (i > 0) write(source, `${dir}/source.ts`, `export const sample${i} = ${i};\n`);
    }
    write(source, earlyPage, 'export default function EarlyPage() { return <main />; }\n');
    write(source, latePage, 'export default function LatePage() { return <main />; }\n');
    git(source, 'add', '.');
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Framework fixture');
    const commit = git(source, 'rev-parse', 'HEAD');
    for (const root of [checkout, sibling, control, fresh]) git(source, 'worktree', 'add', '--detach', root, commit);
    write(config, 'codegraph/shared.json', JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));

    success(source, 'base', 'build', '--repo', repo);
    success(checkout, ...init);
    success(sibling, ...init);
    success(control, ...init);
    const before = success(checkout, ...read);
    const earlyRoute = { name: '/', kind: 'route', filePath: earlyPage };
    const earlyCall = { name: 'EarlyPage', filePath: earlyPage, relationships: ['calls'] };
    expect(JSON.parse(before)).toMatchObject({ targets: [earlyRoute], callees: [earlyCall] });
    expect(success(control, ...read)).toBe(before);
    expect(success(sibling, ...read)).toBe(before);

    for (const root of [checkout, fresh]) {
      write(root, lateManifest, nextManifest);
      expect(git(root, 'check-ignore', lateManifest)).toBe(lateManifest);
      expect(git(root, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    }
    success(fresh, ...init);
    expect(JSON.parse(success(fresh, ...read))).toMatchObject({
      targets: [earlyRoute, { name: '/', kind: 'route', filePath: latePage }],
      callees: [earlyCall, { name: 'LatePage', filePath: latePage, relationships: ['calls'] }],
    });

    const refused = run(checkout, 'sync');
    expect(refused.status, refused.stdout + refused.stderr).toBe(1);
    expect(refused.stderr).toContain('needs-rebase');
    expect(refused.stderr).toContain(lateManifest);
    const blocked = run(checkout, ...read);
    expect(blocked.status, blocked.stdout + blocked.stderr).toBe(1);
    expect(blocked.stderr).toContain('needs-rebase');
    expect(blocked.stdout).toBe('');

    success(sibling, 'sync');
    expect(success(sibling, ...read)).toBe(before);
    expect(fs.existsSync(path.join(sibling, lateManifest))).toBe(false);
    expect(fs.existsSync(path.join(source, lateManifest))).toBe(false);
    fs.unlinkSync(path.join(checkout, lateManifest));
    success(checkout, 'sync');
    expect(success(checkout, ...read)).toBe(before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 60_000);
