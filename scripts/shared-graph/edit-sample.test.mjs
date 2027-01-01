import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { applyMergeEdit, loadEditSample, mergeEdit, prepareEditSample, readSampleBytes } from './edit-sample.mjs';

// A private directory for one test, removed when the test ends.
const tempDir = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('c-r9 verifies sample bytes before reading edits', t => {
  const file = join(tempDir(t, 'sample-digest-'), 'sample.json');
  const sample = { edits: [] };
  const bytes = JSON.stringify(sample);
  const digest = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(file, bytes + '\n');
  assert.throws(() => readSampleBytes(file, digest), /sample digest differs/);
  writeFileSync(file, bytes);
  assert.deepEqual(readSampleBytes(file, digest), sample);
});

test('c-r9 checks each age against only its pinned sample digest', async t => {
  const temp = tempDir(t, 'sample-digest-ages-');
  for (const file of ['edit-sample.mjs', 'fixtures.mjs']) {
    copyFileSync(new URL(`./${file}`, import.meta.url), join(temp, file));
  }
  const { loadEditSample } = await import(pathToFileURL(join(temp, 'edit-sample.mjs')));
  const repo = 'example.invalid/codegraph/sample-digests';
  const historySha256 = 'c'.repeat(64);
  const samples = ['a', 'b'].map(name => {
    const base = name.repeat(40);
    const file = join(temp, `${name}.json`);
    const bytes = JSON.stringify({ version: 1, repo, base, historySha256, edits: [] });
    writeFileSync(file, bytes);
    return { base, file, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const [newest, old] = samples;
  mkdirSync(join(temp, 'samples'));
  writeFileSync(join(temp, 'samples', 'manifest.json'), JSON.stringify({ version: 1, repositories: {
    [repo]: { base: newest.base, sha256: newest.sha256, historySha256, old: { base: old.base, sha256: old.sha256 } },
  } }));
  for (const [own, other] of [[newest, old], [old, newest]]) {
    assert.throws(() => loadEditSample(repo, own.base, undefined, other.file), /sample digest differs/);
    assert.throws(() => loadEditSample(repo, own.base, undefined, own.file), /needs 10 qualifying edits per class/);
  }
});

test('reversing a merge computes size on the pinned tree and restores exact blobs', t => {
  const checkout = tempDir(t, 'sample-git-');
  const gitBytes = (...args) => execFileSync('git', ['-C', checkout, '-c', 'core.hooksPath=/dev/null', ...args]);
  const git = (...args) => gitBytes(...args).toString().replace(/\n$/, '');
  const put = (path, text) => writeFileSync(join(checkout, path), text);
  const commit = label => {
    git('add', '-A');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  put('a.ts', 'function original() {}\n');
  put('deleted.ts', 'export const restored = 1;\n');
  const parent = commit('first parent');
  put('a.ts', 'function later() {}\n');
  git('rm', '-q', 'deleted.ts');
  put('added.ts', 'export const added = 1;\n');
  const merge = commit('merged change');
  put('a.ts', 'function original() {}\n');
  const base = commit('base restored a.ts independently');
  const edit = mergeEdit(git, base, { number: 1, merge, changedFiles: 3, pullRequestPaths: ['a.ts', 'added.ts', 'deleted.ts'] });
  assert.equal(edit.parent, parent);
  assert.deepEqual(edit.paths, ['added.ts', 'deleted.ts']);
  const partial = { number: 1, merge, changedFiles: 3, pathsComplete: false, pullRequestPaths: ['added.ts'] };
  assert.deepEqual(mergeEdit(git, base, partial), edit);
  const truncatedGit = (...args) => {
    const output = git(...args);
    return args.includes('--name-only') ? output.slice(0, -1) : output;
  };
  assert.throws(() => mergeEdit(truncatedGit, base, partial), /invalid Git changed path list/);
  assert.equal(mergeEdit(git, parent, { number: 1, merge, changedFiles: 3, pullRequestPaths: ['a.ts'] }), null);
  applyMergeEdit({ checkout, git, blob: oid => gitBytes('cat-file', 'blob', oid) }, edit, base);
  assert.equal(existsSync(join(checkout, 'added.ts')), false);
  assert.equal(readFileSync(join(checkout, 'deleted.ts'), 'utf8'), 'export const restored = 1;\n');
  assert.deepEqual(git('diff', '--cached', '--no-renames', '--name-status').split('\n'), ['D\tadded.ts', 'A\tdeleted.ts']);
  git('restore', '--staged', '--worktree', '--source=HEAD', '--', '.');
  assert.equal(git('status', '--porcelain'), '');
});

test('reversing a merge restores both paths of a rename reported only as its destination', t => {
  const checkout = tempDir(t, 'sample-rename-');
  const gitBytes = (...args) => execFileSync('git', ['-C', checkout, '-c', 'core.hooksPath=/dev/null', ...args]);
  const git = (...args) => gitBytes(...args).toString().replace(/\n$/, '');
  const commit = label => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', label);
  git('init', '-q', '--initial-branch=main');
  writeFileSync(join(checkout, 'before.ts'), 'export function f() {}\n');
  git('add', 'before.ts');
  commit('before');
  git('mv', 'before.ts', 'after.ts');
  commit('rename');
  const merge = git('rev-parse', 'HEAD');
  const edit = mergeEdit(git, merge, { number: 1, merge, changedFiles: 1, pullRequestPaths: ['after.ts'] });
  assert.deepEqual(edit.paths, ['after.ts', 'before.ts']);
  applyMergeEdit({ checkout, git, blob: oid => gitBytes('cat-file', 'blob', oid) }, edit, merge);
  assert.equal(existsSync(join(checkout, 'after.ts')), false);
  assert.equal(readFileSync(join(checkout, 'before.ts'), 'utf8'), 'export function f() {}\n');
});

test('sample preparation uses the sealed base for ancestry and sizes while keeping the newest history pin', (t) => {
  const checkout = tempDir(t, 'sample-ages-');
  const gitBytes = (...args) => execFileSync('git', ['-C', checkout, '-c', 'core.hooksPath=/dev/null', ...args]);
  const git = (...args) => gitBytes(...args).toString().replace(/\n$/, '');
  const put = (path, value) => writeFileSync(join(checkout, path), value);
  const commit = label => {
    git('add', '-A');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  put('a.ts', 'export const a = 0;\n');
  put('b.ts', 'export const b = 0;\n');
  put('notes.md', 'before\n');
  commit('root');
  put('a.ts', 'export const a = 1;\n');
  const early = commit('early edit');
  put('notes.md', 'after\n');
  const older = commit('documentation edit and older pin');
  put('b.ts', 'export const b = 2;\n');
  const late = commit('late edit');
  put('a.ts', 'export const a = 0;\n');
  const newest = commit('newest pin with the early edit already reversed');
  const repo = 'example.invalid/codegraph/sample-ages';
  const historyFile = join(checkout, '.git', 'history.json');
  const history = { repo, base: newest, complete: true, pullRequests: [
    { number: 1, merge: early, mergedAt: '2026-01-01T00:00:00Z', changedFiles: 1, pullRequestPaths: ['a.ts'] },
    { number: 2, merge: older, mergedAt: '2026-01-02T00:00:00Z', changedFiles: 1, pullRequestPaths: ['notes.md'] },
    { number: 3, merge: late, mergedAt: '2026-01-03T00:00:00Z', changedFiles: 1, pullRequestPaths: ['b.ts'] },
  ] };
  writeFileSync(historyFile, JSON.stringify(history));
  const historySha256 = createHash('sha256').update(readFileSync(historyFile)).digest('hex');
  const ctx = {
    checkout, repo, from: newest, git, blob: oid => gitBytes('cat-file', 'blob', oid),
    setRevision: (revision) => {
      git('restore', '--staged', '--worktree', '--source=HEAD', '--', '.');
      git('checkout', '-q', '--detach', revision);
    },
    compareSnapshot: (_checkout, sealed) => {
      assert.equal(git('rev-parse', 'HEAD'), sealed.commit, 'preparation must check out the selected sealed commit');
      const staged = git('diff', '--cached', '--name-only', '-z', sealed.commit);
      return { added: [], changed: staged.split('\0').filter(path => path.endsWith('.ts')), deleted: [] };
    },
  };
  const trace = [];
  const prefix = 'c-r9 sample preparation ';
  t.mock.method(console, 'log', line => {
    if (line.startsWith(prefix)) trace.push(JSON.parse(line.slice(prefix.length)));
  });
  for (const [base, number] of [[older, 1], [newest, 3]]) {
    const output = join(checkout, '.git', base + '.sample.json');
    // An incomplete sample is refused before anything is written, so a second
    // preparation to the same path meets the same refusal, not the first file.
    for (const attempt of ['first', 'retry']) {
      assert.throws(() => prepareEditSample(ctx, { manifest: { commit: base } }, historyFile, historySha256, output),
        /selected \{"1":1,"10":0,"30":0\}/, `${attempt} preparation at ${base}`);
      assert.equal(existsSync(output), false, `${attempt} preparation at ${base} wrote an incomplete sample`);
      assert.deepEqual(trace.splice(0), [{
        repo, base, historySha256,
        examined: { 1: { sized: 2, noIndexedDifference: 1, selected: 1 },
          10: { sized: 0, noIndexedDifference: 0, selected: 0 }, 30: { sized: 0, noIndexedDifference: 0, selected: 0 } },
        selected: [number],
      }]);
    }
  }
  writeFileSync(historyFile, JSON.stringify({ ...history, base: older }));
  const invalid = join(checkout, '.git', 'wrong-history.sample.json');
  assert.throws(() => prepareEditSample(ctx, { manifest: { commit: older } }, historyFile, historySha256, invalid),
    /history digest differs/);
  const wrongBaseSha = createHash('sha256').update(readFileSync(historyFile)).digest('hex');
  assert.throws(() => prepareEditSample(ctx, { manifest: { commit: older } }, historyFile, wrongBaseSha, invalid),
    /history is incomplete or belongs to a different base/);
  assert.equal(existsSync(invalid), false);
});

test('c-r9 loads the committed Legion sample of each base age up to the Git rebuild', () => {
  const repo = 'github.com/cybermonklabs/legion';
  // The two c-r9 Legion bases of plan task t2b ("Edit sample for c-r9"): the pinned first commit and
  // the first-parent commit at or before 24 hours earlier, which performanceRevisions selects.
  for (const base of ['629b2dfbb7c3309774e30eceecefb4d4df1e81eb', 'e510ed744f7863d9071ee15a1a0fb583b58e7cac']) {
    const calls = [];
    const reached = new Error('reached the per-edit Git rebuild');
    const git = (...args) => { calls.push(args); throw reached; };
    // Every check before the Git rebuild must pass: the manifest pin for this base, the committed
    // file's digest, its repository, base and history digest, ten edits per size, and the order.
    assert.throws(() => loadEditSample(repo, base, git), (error) => error === reached, `Legion sample at ${base}`);
    assert.deepEqual(calls[0].slice(0, 2), ['rev-list', '-1']);
    assert.match(calls[0][2], new RegExp(`^${base}\\.\\.[0-9a-f]{40}$`));
  }
});
