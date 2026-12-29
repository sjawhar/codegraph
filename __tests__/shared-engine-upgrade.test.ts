import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const repo = 'example.invalid/codegraph/engine-upgrade';
const dist = path.resolve(process.env.CODEGRAPH_SHARED_UPGRADE_DIST || 'dist');
const cli = path.join(dist, 'bin', 'codegraph.js');
const previousVersion = '0.0.0-upgrade-fixture';

function previousInstall(tmp: string): string {
  const root = path.join(tmp, 'previous-install');
  const previousDist = path.join(root, 'dist');
  const install = path.dirname(dist);
  fs.cpSync(dist, previousDist, { recursive: true, filter: (entry) => entry !== path.join(dist, 'viewer') });
  const pkg = JSON.parse(fs.readFileSync(path.join(install, 'package.json'), 'utf8'));
  expect(pkg.version).not.toBe(previousVersion);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...pkg, version: previousVersion }));
  fs.symlinkSync(path.join(install, 'node_modules'), path.join(root, 'node_modules'));
  return path.join(previousDist, 'bin', 'codegraph.js');
}

test.runIf(process.platform === 'linux')('publishes a new base for an upgraded engine and preserves the old graph', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-engine-'));
  try {
    const previousCli = previousInstall(tmp);
    const root = path.join(tmp, 'source');
    const oldCheckout = path.join(tmp, 'old-checkout');
    const store = path.join(tmp, 'store');
    const repoDir = path.join(store, repo);
    const bases = path.join(repoDir, 'bases');
    const newest = path.join(repoDir, 'newest');
    const config = path.join(tmp, 'config', 'codegraph');
    fs.mkdirSync(root);
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: root }],
    }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const commit = (target: string) => {
      fs.writeFileSync(path.join(root, 'main.ts'),
        `export function entryPoint() { return ${target}(); }\nfunction ${target}() { return 1; }\n`);
      git('add', 'main.ts', '.gitignore');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', target);
      return git('rev-parse', 'HEAD');
    };
    const run = (executable: string, cwd: string, ...args: string[]) => spawnSync(process.execPath, [
      ...WASM_RUNTIME_FLAGS, executable, ...args,
    ], {
      cwd, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, XDG_CONFIG_HOME: path.dirname(config), CODEGRAPH_DIR: '.codegraph',
        CODEGRAPH_SHARED_DIR: '', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
    });
    const succeeds = (executable: string, cwd: string, ...args: string[]) => {
      const result = run(executable, cwd, ...args);
      expect(result.status, result.error?.message ?? (result.stdout + result.stderr)).toBe(0);
      return result.stdout;
    };
    const build = ['base', 'build', '--repo', repo];
    const init = ['init', '--yes', '--local-only'];
    const callees = ['callees', 'entryPoint', '--json'];
    const local = path.join(root, '.codegraph');
    const overlays = () => fs.readdirSync(local).filter((name) => /^overlay-.*\.db$/.test(name));
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', `https://${repo}.git`);
    fs.writeFileSync(path.join(root, '.gitignore'), '/.codegraph/\n');
    const firstCommit = commit('previousTarget');
    git('worktree', 'add', '--detach', oldCheckout, firstCommit);
    succeeds(previousCli, root, ...build);
    const first = fs.readFileSync(newest, 'utf8').trim();
    const oldManifest = path.join(bases, first, 'manifest.json');
    const oldDatabase = path.join(bases, first, 'codegraph.db');
    const firstManifest = fs.readFileSync(oldManifest, 'utf8');
    const firstDatabase = fs.readFileSync(oldDatabase);
    expect(JSON.parse(firstManifest)).toMatchObject({ repo, generation: first, commit: firstCommit, engine: { cli: previousVersion } });
    for (const checkout of [root, oldCheckout]) succeeds(previousCli, checkout, ...init);
    const [oldOverlay] = overlays();
    expect(overlays()).toHaveLength(1);
    const firstOverlay = fs.readFileSync(path.join(local, oldOverlay!));
    const firstGraph = {
      targets: [{ name: 'entryPoint', filePath: 'main.ts' }],
      callees: [{ name: 'previousTarget', filePath: 'main.ts' }],
    };
    expect(JSON.parse(succeeds(previousCli, oldCheckout, ...callees))).toMatchObject(firstGraph);

    const unavailable = run(cli, root, ...init);
    expect(unavailable.status, unavailable.stdout + unavailable.stderr).toBe(1);
    expect(unavailable.stdout + unavailable.stderr).toContain('incompatible');
    expect(overlays()).toEqual([oldOverlay]);
    succeeds(previousCli, root, ...build);
    expect(fs.readFileSync(newest, 'utf8').trim()).toBe(first);

    const remoteCommit = commit('remoteTarget');
    git('update-ref', 'refs/remotes/origin/main', remoteCommit);
    const localCommit = commit('localTarget');

    succeeds(cli, root, ...build);
    const second = fs.readFileSync(newest, 'utf8').trim();
    expect(second).not.toBe(first);
    expect(fs.readdirSync(bases).sort()).toEqual([first, second].sort());
    const newManifest = path.join(bases, second, 'manifest.json');
    const secondManifest = fs.readFileSync(newManifest, 'utf8');
    expect(JSON.parse(secondManifest)).toMatchObject({ repo, generation: second, commit: remoteCommit });
    expect(JSON.parse(secondManifest).engine.cli).not.toBe(previousVersion);
    expect(fs.readFileSync(oldManifest, 'utf8')).toBe(firstManifest);
    expect(fs.readFileSync(oldDatabase).equals(firstDatabase)).toBe(true);
    expect(JSON.parse(succeeds(previousCli, oldCheckout, ...callees))).toMatchObject(firstGraph);

    git('checkout', '--detach', remoteCommit);
    succeeds(cli, root, ...init);
    expect(overlays()).toHaveLength(2);
    expect(fs.readFileSync(path.join(local, oldOverlay!)).equals(firstOverlay)).toBe(true);
    expect(JSON.parse(succeeds(cli, root, ...callees))).toMatchObject({
      targets: [{ name: 'entryPoint', filePath: 'main.ts' }],
      callees: [{ name: 'remoteTarget', filePath: 'main.ts' }],
    });
    expect(JSON.parse(succeeds(cli, root, 'status', '--json'))).toMatchObject({
      initialized: true, mode: 'shared', repo, generation: second, differences: 0, state: 'ready',
    });
    succeeds(cli, root, ...build);
    expect(fs.readFileSync(newest, 'utf8').trim()).toBe(second);

    git('update-ref', 'refs/remotes/origin/main', localCommit);
    succeeds(cli, root, ...build);
    const third = fs.readFileSync(newest, 'utf8').trim();
    expect(third).not.toBe(second);
    const currentManifest = path.join(bases, third, 'manifest.json');
    const currentManifestText = fs.readFileSync(currentManifest, 'utf8');
    expect(JSON.parse(currentManifestText)).toMatchObject({ repo, generation: third, commit: localCommit });
    const updatedCheckout = path.join(tmp, 'updated-checkout');
    git('worktree', 'add', '--detach', updatedCheckout, localCommit);
    succeeds(cli, updatedCheckout, ...init);
    expect(JSON.parse(succeeds(cli, updatedCheckout, ...callees)).callees).toMatchObject([
      { name: 'localTarget', filePath: 'main.ts' },
    ]);
    expect(JSON.parse(succeeds(cli, root, ...callees)).callees).toMatchObject([
      { name: 'remoteTarget', filePath: 'main.ts' },
    ]);

    const foreign = 'example.invalid/codegraph/other-repo';
    const refusesBuild = () => {
      const result = run(previousCli, root, ...build);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(fs.readFileSync(newest, 'utf8').trim()).toBe(third);
      expect(fs.readdirSync(bases).sort()).toEqual([first, second, third].sort());
    };
    const manifest = JSON.parse(currentManifestText);
    fs.writeFileSync(currentManifest, JSON.stringify({ ...manifest, repo: foreign }));
    refusesBuild();
    fs.writeFileSync(currentManifest, JSON.stringify({ ...manifest, files: [] }));
    refusesBuild();
    fs.writeFileSync(currentManifest, currentManifestText);
    const newDatabase = path.join(bases, third, 'codegraph.db');
    fs.chmodSync(newDatabase, 0o600);
    const { db } = createDatabase(newDatabase);
    try {
      expect(db.prepare("UPDATE project_metadata SET value = ? WHERE key = 'shared_repo'").run(foreign).changes).toBe(1);
    } finally {
      db.close();
      fs.chmodSync(newDatabase, 0o400);
    }
    refusesBuild();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 85_000);
