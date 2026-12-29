import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyMergeEdit, mergeEdit, readSampleBytes } from './edit-sample.mjs';

test('c-r9 verifies sample bytes before reading edits', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sample-digest-')), 'sample.json');
  const sample = { edits: [] };
  const bytes = JSON.stringify(sample);
  const digest = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(file, bytes + '\n');
  assert.throws(() => readSampleBytes(file, digest), /sample digest differs/);
  writeFileSync(file, bytes);
  assert.deepEqual(readSampleBytes(file, digest), sample);
});

test('reversing a merge computes size on the pinned tree and restores exact blobs', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'sample-git-'));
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
  assert.throws(() => mergeEdit(git, base, {
    number: 1, merge, changedFiles: 3, pathsComplete: false, pullRequestPaths: ['added.ts'],
  }), /partial file list.*cannot rule out a sample size/);
  assert.equal(mergeEdit(git, parent, { number: 1, merge, changedFiles: 3, pullRequestPaths: ['a.ts'] }), null);
  applyMergeEdit({ checkout, git, blob: oid => gitBytes('cat-file', 'blob', oid) }, edit, base);
  assert.equal(existsSync(join(checkout, 'added.ts')), false);
  assert.equal(readFileSync(join(checkout, 'deleted.ts'), 'utf8'), 'export const restored = 1;\n');
  assert.deepEqual(git('diff', '--cached', '--no-renames', '--name-status').split('\n'), ['D\tadded.ts', 'A\tdeleted.ts']);
  git('restore', '--staged', '--worktree', '--source=HEAD', '--', '.');
  assert.equal(git('status', '--porcelain'), '');
});
