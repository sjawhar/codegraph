import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const cli = path.resolve(__dirname, '../dist/bin/codegraph.js');
const repo = 'example.com/test/shared';
let area: string;

afterEach(() => {
  if (area) fs.rmSync(area, { recursive: true, force: true });
});

describe.runIf(process.platform === 'linux')('configured checkout lifecycle', () => {
  it('refuses a legacy fallback before a base exists, including from a subdirectory', () => {
    area = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-'));
    const source = path.join(area, 'source');
    const store = path.join(area, 'store');
    const env = { ...process.env, HOME: area, CODEGRAPH_SHARED_DIR: store, CODEGRAPH_DIR: '.codegraph', NO_COLOR: '1' };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, env });
    fs.mkdirSync(path.join(source, 'src'), { recursive: true });
    git('init', '-b', 'main', '-q');
    git('remote', 'add', 'origin', 'git@example.com:test/shared.git');
    fs.writeFileSync(path.join(source, 'src', 'answer.ts'), 'export function answer() { return 42; }\n');
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd: path.join(source, 'src'), env, encoding: 'utf8',
    });
    // Put a real full index at the exact root before making this repo shared.
    const legacy = run('init', source, '--yes', '--local-only');
    expect(legacy.status, legacy.stderr).toBe(0);
    const legacyPath = path.join(source, '.codegraph', 'codegraph.db');
    const before = fs.readFileSync(legacyPath);
    const config = path.join(area, '.config', 'codegraph');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store: path.join(area, 'not-this-store'), repositories: [{ repo, sourceClone: source, defaultBranch: 'main' }],
    }));
    const status = run('status', '--json');
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ initialized: false, mode: 'shared', state: 'base-missing', repo, store });
    for (const args of [['init', source, '--yes'], ['sync'], ['index'], ['query', 'answer']]) {
      const result = run(...args);
      expect(result.status, result.stdout).toBe(1);
      expect(result.stderr).toContain('base-missing');
    }
    expect(fs.readFileSync(legacyPath)).toEqual(before);
  });
});
