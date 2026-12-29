import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { verifyOverlayContent } from '../src/shared/content-check';
import { initShared } from '../src/shared/init';

// File records do not use ranking, and the source test build has no native scorer.
vi.mock('../src/db/fts-scorer', () => ({
  loadFtsScorer: (db: { enableLoadExtension(enabled: boolean): void }) => db.enableLoadExtension(false),
}));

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
    initShared(checkout);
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
});
