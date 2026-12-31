import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp } from '../src/file-limits';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { verifyOverlayContent } from '../src/shared/content-check';
import { initShared } from '../src/shared/init';

// File records do not use ranking. Use the packaged native directory witness
// so this test exercises the same ownership checks as the shared CLI.
vi.mock('../src/db/fts-scorer', () => {
  const native = require('../dist/db/fts-scorer');
  return {
    ...native,
    loadFtsScorer: (db: { enableLoadExtension(enabled: boolean): void }) => db.enableLoadExtension(false),
  };
});

const repo = 'github.com/example/content-check';
const source = 'export const major = 1;\n';
const oversize = MAX_SOURCE_FILE_SIZE_BYTES + 1;
const match = { contentCheck: 'match', mismatched: [], unreadable: [] };

describe.runIf(process.platform === 'linux')('shared overlay content verification', () => {
  let temp: string;
  let root: string;
  let graph: CodeGraph;
  let store: string;

  beforeAll(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-content-'));
    root = path.join(temp, 'checkout');
    store = path.join(temp, 'store');
    const configDir = path.join(temp, 'config');
    const config = path.join(configDir, 'codegraph', 'shared.json');
    fs.mkdirSync(root);
    fs.mkdirSync(path.dirname(config), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', configDir);
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', undefined);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(config, JSON.stringify({
      store,
      repositories: [{ repo, defaultBranch: 'main', sourceClone: root }],
    }));
    fs.writeFileSync(path.join(root, '.gitignore'), '/ignored.ts\n');
    fs.writeFileSync(path.join(root, 'codegraph.json'), JSON.stringify({ extensions: { '.custom': 'typescript' } }));
    fs.writeFileSync(path.join(root, 'app.ts'), source);
    fs.closeSync(fs.openSync(path.join(root, 'huge.ts'), 'w'));
    fs.truncateSync(path.join(root, 'huge.ts'), oversize);
    git(root, ['init', '--initial-branch=main']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(root, ['add', '.gitignore', 'codegraph.json', 'app.ts', 'huge.ts']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture']);

    await buildBase(repo);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('Fixture checkout is not configured for shared CodeGraph');
    await initShared(checkout);
    const opened = CodeGraph.openShared(checkout);
    expect(opened.status.state).toBe('ready');
    if (!opened.graph) throw new Error('Fixture overlay did not open');
    graph = opened.graph;
    expect(graph.getFiles().map((file) => file.path)).toEqual(['app.ts', 'huge.ts']);
  });

  afterAll(() => {
    graph?.close();
    vi.unstubAllEnvs();
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  });

  it('matches unchanged indexed source and ignores out-of-scope additions', () => {
    const ignored = path.join(root, 'ignored.ts');
    fs.writeFileSync(ignored, source);
    try {
      expect(verifyOverlayContent(graph)).toEqual(match);
    } finally {
      fs.unlinkSync(ignored);
    }
  });

  it('finds an indexed edit with the indexed size and modification time', () => {
    const file = path.join(root, 'app.ts');
    const indexedSource = path.join(store, repo, 'source', 'app.ts');
    execFileSync('touch', ['-r', indexedSource, file]);
    const before = fs.statSync(file);
    expect(before.mtimeMs).toBe(graph.getFiles().find((record) => record.path === 'app.ts')?.modifiedAt);
    fs.writeFileSync(file, 'export const major = 2;\n');
    execFileSync('touch', ['-r', indexedSource, file]);
    try {
      const after = fs.statSync(file);
      expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
      expect(verifyOverlayContent(graph)).toEqual({ contentCheck: 'mismatch', mismatched: ['app.ts'], unreadable: [] });
    } finally {
      fs.writeFileSync(file, source);
    }
  });

  it('finds a new untracked file selected by the project extension overrides', () => {
    const file = path.join(root, 'new.custom');
    fs.writeFileSync(file, source);
    try {
      expect(verifyOverlayContent(graph)).toEqual({ contentCheck: 'mismatch', mismatched: ['new.custom'], unreadable: [] });
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('ignores a tracked candidate that is absent from both the worktree and the index', () => {
    const file = path.join(root, 'gone.ts');
    fs.writeFileSync(file, source);
    git(root, ['add', 'gone.ts']);
    fs.unlinkSync(file);
    try {
      expect(verifyOverlayContent(graph)).toEqual(match);
    } finally {
      git(root, ['reset', '--', 'gone.ts']);
    }
  });

  it('compares oversized files by their stored size stamp', () => {
    const file = path.join(root, 'huge.ts');
    const fd = fs.openSync(file, 'r+');
    try {
      fs.writeSync(fd, 'changed');
      expect(verifyOverlayContent(graph)).toEqual(match);
      fs.ftruncateSync(fd, oversize + 1);
      expect(verifyOverlayContent(graph)).toEqual({ contentCheck: 'mismatch', mismatched: ['huge.ts'], unreadable: [] });
    } finally {
      fs.ftruncateSync(fd, oversize);
      fs.closeSync(fd);
    }
  });

  it('reports files that cross the size limit in either direction', () => {
    const small = path.join(root, 'app.ts');
    const large = path.join(root, 'huge.ts');
    try {
      fs.truncateSync(small, oversize);
      fs.truncateSync(large, MAX_SOURCE_FILE_SIZE_BYTES);
      expect(verifyOverlayContent(graph)).toEqual({
        contentCheck: 'mismatch', mismatched: ['app.ts', 'huge.ts'], unreadable: [],
      });
    } finally {
      fs.writeFileSync(small, source);
      fs.truncateSync(large, oversize);
    }
  });

  it('reports a mode-000 ordinary file as unreadable under a non-root user', () => {
    expect(process.getuid!()).not.toBe(0);
    const file = path.join(root, 'app.ts');
    const { mode } = fs.statSync(file);
    fs.writeFileSync(file, 'export const major = 2;\n');
    fs.chmodSync(file, 0o000);
    try {
      expect(() => fs.readFileSync(file)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(verifyOverlayContent(graph)).toEqual({ contentCheck: 'mismatch', mismatched: [], unreadable: ['app.ts'] });
    } finally {
      fs.chmodSync(file, mode);
      fs.writeFileSync(file, source);
    }
  });

  it('reports UNKNOWN when no indexed or checkout files can be read', async () => {
    expect(process.getuid!()).not.toBe(0);
    const checkout = path.join(temp, 'empty-census');
    const hidden = path.join(checkout, 'hidden');
    fs.mkdirSync(hidden, { recursive: true });
    fs.writeFileSync(path.join(hidden, 'source.ts'), source);
    const empty = await CodeGraph.init(checkout);
    fs.chmodSync(hidden, 0o000);
    try {
      expect(() => fs.readdirSync(hidden)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(empty.getFiles()).toEqual([]);
      expect(verifyOverlayContent(empty)).toEqual({ contentCheck: 'unknown', mismatched: [], unreadable: ['hidden'] });
      expect(verifyOverlayContent(graph)).toEqual(match);
    } finally {
      empty.close();
      fs.chmodSync(hidden, 0o700);
    }
  });

  it('reports UNKNOWN when Git skips an unreadable directory beside matched files', () => {
    expect(process.getuid!()).not.toBe(0);
    const hidden = path.join(root, 'hidden');
    const hiddenFile = path.join(hidden, 'source.ts');
    fs.mkdirSync(hidden);
    fs.writeFileSync(hiddenFile, source);
    fs.chmodSync(hidden, 0o000);
    try {
      expect(() => fs.readdirSync(hidden)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(verifyOverlayContent(graph)).toEqual({ contentCheck: 'unknown', mismatched: [], unreadable: ['hidden'] });
      const indexed = path.join(root, 'app.ts');
      const { mode } = fs.statSync(indexed);
      fs.chmodSync(indexed, 0o000);
      try {
        expect(() => fs.readFileSync(indexed)).toThrow(expect.objectContaining({ code: 'EACCES' }));
        expect(verifyOverlayContent(graph)).toEqual({
          contentCheck: 'mismatch', mismatched: [], unreadable: ['app.ts', 'hidden'],
        });
      } finally {
        fs.chmodSync(indexed, mode);
      }
      fs.chmodSync(hidden, 0o700);
      expect(verifyOverlayContent(graph)).toEqual({ contentCheck: 'mismatch', mismatched: ['hidden/source.ts'], unreadable: [] });
    } finally {
      fs.chmodSync(hidden, 0o700);
      fs.rmSync(hidden, { recursive: true });
    }
    expect(verifyOverlayContent(graph)).toEqual(match);
  });

  it('reports an oversized file replaced by its former stamp text', () => {
    const file = path.join(root, 'huge.ts');
    fs.writeFileSync(file, oversizeStamp(oversize));
    try {
      expect(verifyOverlayContent(graph)).toEqual({ contentCheck: 'mismatch', mismatched: ['huge.ts'], unreadable: [] });
    } finally {
      fs.truncateSync(file, oversize);
    }
  });

  it('matches the fresh index stamp for a mode-000 oversized file under a non-root user', async () => {
    expect(process.getuid!()).not.toBe(0);
    const relative = 'huge.ts';
    const file = path.join(root, relative);
    const { mode } = fs.statSync(file);
    const indexed = graph.getFiles().find((record) => record.path === relative);
    expect(indexed).toMatchObject({ size: oversize, contentHash: expect.any(String) });
    fs.chmodSync(file, 0o000);
    try {
      expect(() => fs.readFileSync(file)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      vi.stubEnv('CODEGRAPH_DIR', '.codegraph-content-fresh');
      const fresh = await CodeGraph.init(root, { index: true });
      try {
        expect(fresh.getFiles().find((record) => record.path === relative)).toMatchObject({
          size: oversize, contentHash: indexed?.contentHash,
        });
      } finally {
        fresh.close();
      }
      expect(verifyOverlayContent(graph)).toEqual(match);
    } finally {
      vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
      fs.chmodSync(file, mode);
    }
  });

  it.each([
    { fault: 'withdrawal', diagnostic: 'base-withdrawn' },
    { fault: 'directory fsync', diagnostic: 'fixture newest directory fsync failure' },
  ])('restores newest after $fault during first base publication', ({ fault, diagnostic }) => {
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const buildStore = path.join(fs.realpathSync(temp), `build-${fault}`);
    const repoDir = path.join(buildStore, repo);
    const newest = path.join(repoDir, 'newest');
    const config = `${buildStore}.json`;
    const preload = `${buildStore}.cjs`;
    const stdout = `${buildStore}.stdout`;
    const renamed = `${buildStore}.renamed`;
    const rollbackSynced = `${buildStore}.rollback-synced`;
    const scorer = path.resolve(path.dirname(cli), '../db');
    fs.writeFileSync(config, JSON.stringify({
      store: buildStore, repositories: [{ repo, defaultBranch: 'main', sourceClone: root }],
    }));
    fs.writeFileSync(preload, `
if (!require('node:worker_threads').isMainThread) return;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const scorer = ${JSON.stringify(scorer)};
if (!fs.existsSync(path.join(scorer, 'codegraph-fts-scorer.so'))) {
  require(path.join(scorer, 'fts-scorer.js')).loadFtsScorer = db => db.enableLoadExtension(false);
}
const fault = process.env.FIXTURE_NEWEST_FAULT;
const newest = ${JSON.stringify(newest)};
const repoDir = path.dirname(newest);
const rename = fs.renameSync;
const fsync = fs.fsyncSync;
let justPublished = false;
let fsyncFailed = false;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (to !== newest) return;
  justPublished = true;
  fs.writeFileSync(${JSON.stringify(renamed)}, fs.readFileSync(newest));
};
fs.fsyncSync = fd => {
  if (!justPublished || fs.readlinkSync('/proc/self/fd/' + fd) !== repoDir) return fsync(fd);
  if (fault === 'directory fsync' && !fsyncFailed) {
    fsyncFailed = true;
    assert.ok(fs.fstatSync(fd).isDirectory());
    throw new Error('fixture newest directory fsync failure');
  }
  fsync(fd);
  if (!fs.existsSync(newest)) fs.writeFileSync(${JSON.stringify(rollbackSynced)}, '');
};
if (fault === 'withdrawal') {
  const childProcess = require('node:child_process');
  const spawn = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    const result = spawn(command, args, options);
    const fd = options?.stdio?.[3];
    if (command !== 'flock' || args[0] !== '-s' || typeof fd !== 'number' || result.status !== 0) return result;
    if (!fs.existsSync(newest)) return result;
    const generation = fs.readFileSync(newest, 'utf8').trimEnd();
    const lease = path.join(repoDir, 'bases', generation, 'lease');
    if (fs.readlinkSync('/proc/self/fd/' + fd) !== lease) return result;
    assert.equal(spawn('flock', ['-xn', lease, 'true']).status, 1);
    const withdrawn = path.join(repoDir, 'withdrawn');
    fs.mkdirSync(withdrawn, { recursive: true });
    fs.writeFileSync(path.join(withdrawn, generation), '', { flag: 'wx' });
    return result;
  };
}
`);
    function runBuild(injection?: string) {
      const output = fs.openSync(stdout, 'w');
      try {
        const result = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, 'base', 'build', '--repo', repo], {
          cwd: root, stdio: ['ignore', output, 'pipe'], encoding: 'utf8', timeout: 20_000,
          env: { ...process.env, CODEGRAPH_SHARED_CONFIG: config, CODEGRAPH_TELEMETRY: '0', FIXTURE_NEWEST_FAULT: injection },
        });
        expect(result.error).toBeUndefined();
        return { ...result, stdout: fs.readFileSync(stdout, 'utf8') };
      } finally {
        fs.closeSync(output);
      }
    }

    const refused = runBuild(fault);
    expect(refused.status, refused.stderr).toBe(1);
    expect(refused.stderr).toContain(diagnostic);
    expect(refused.stdout).toBe('');
    const abandoned = fs.readFileSync(renamed, 'utf8');
    expect(fs.existsSync(newest)).toBe(false);
    expect(fs.existsSync(rollbackSynced)).toBe(true);

    const live = runBuild();
    expect(live.status, live.stderr).toBe(0);
    const published = fs.readFileSync(newest, 'utf8');
    expect(published).not.toBe(abandoned);
    expect(live.stdout).toContain(`Shared base ${published.trimEnd()} for ${repo}`);

    if (fault === 'withdrawal') {
      const existing = runBuild(fault);
      expect(existing.status, existing.stderr).toBe(1);
      expect(existing.stderr).toContain(diagnostic);
      expect(existing.stdout).toBe('');
      expect(fs.readFileSync(newest, 'utf8')).toBe(published);
    }
  }, 60_000);
});
