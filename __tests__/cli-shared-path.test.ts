import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const cli = process.env.CODEGRAPH_TEST_SHARED_PATH_CLI ?? path.resolve(__dirname, '../dist/bin/codegraph.js');

// Shared indexes use flock on Linux.
test.runIf(process.platform === 'linux')('queries the shared worktree when --path names an existing file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cli-shared-path-'));
  try {
    const source = path.join(tmp, 'source');
    const outer = path.join(tmp, 'outer');
    const checkout = path.join(outer, 'checkout');
    const sharedFile = path.join(checkout, 'src', 'shared.ts');
    const config = path.join(tmp, 'config', 'codegraph');
    const repo = 'example.test/fixtures/shared-path';
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: path.dirname(config),
      CODEGRAPH_DIR: '.codegraph',
      CODEGRAPH_SHARED_DIR: '',
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_TELEMETRY: '0',
      NO_COLOR: '1',
    };
    const run = (cwd: string, ...args: string[]) =>
      execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, ...args], { cwd, env, encoding: 'utf8', timeout: 15_000 });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'pipe' });
    const query = (target: string) => {
      const results: { node: { filePath: string } }[] = JSON.parse(
        run(tmp, 'query', 'pathResolutionProbe', '--kind', 'function', '--json', '--path', target),
      );
      return results.map(({ node }) => node.filePath);
    };

    fs.mkdirSync(outer);
    fs.writeFileSync(path.join(outer, 'standalone.ts'), 'export function pathResolutionProbe() { return 1; }\n');
    run(outer, 'init', '--yes', '--local-only');

    fs.mkdirSync(path.join(source, 'src'), { recursive: true });
    fs.writeFileSync(path.join(source, 'src', 'shared.ts'), 'export function pathResolutionProbe() { return 2; }\n');
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', `https://${repo}.git`);
    git('add', 'src/shared.ts');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
    git('worktree', 'add', '--detach', checkout, 'HEAD');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store: path.join(tmp, 'store'), repositories: [{ repo, sourceClone: source, defaultBranch: 'main' }],
    }));
    run(source, 'base', 'build', '--repo', repo);
    run(checkout, 'init', '--yes');

    expect(fs.statSync(sharedFile).isFile()).toBe(true);
    expect(fs.existsSync(path.join(checkout, '.codegraph', 'codegraph.db'))).toBe(false);
    expect(query(outer)).toEqual(['standalone.ts']);
    expect(query(checkout)).toEqual(['src/shared.ts']);
    expect(query(path.join(checkout, 'src', 'missing.ts'))).toEqual(['standalone.ts']);
    expect(query(path.join(sharedFile, 'invalid.ts'))).toEqual(['standalone.ts']);
    expect(query(sharedFile)).toEqual(['src/shared.ts']);
    env.XDG_CONFIG_HOME = path.join(outer, 'standalone.ts');
    expect(query(outer)).toEqual(['standalone.ts']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 60_000);
