import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as discovery from '../src/shared/snapshot';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp } from '../src/file-limits';
import type { BaseManifest } from '../src/shared/store';

let tmp: string;
let root: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(file: string, content: string): void {
  fs.writeFileSync(path.join(root, file), content);
}

function commit(): void {
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
}

const original = 'export const value = 1;\n';
const modified = 'export const value = 2;\n';

interface BaseFixture {
  commit: string;
  inputs: discovery.InputFile[];
  blobs: Record<string, string>;
  files: BaseManifest['files'];
}

function baseAt(...files: string[]): BaseFixture {
  for (const file of files) write(file, original);
  git('add', '.');
  commit();
  return {
    commit: git('rev-parse', 'HEAD').trim(),
    inputs: discovery.snapshot(root).inputs,
    blobs: {},
    files: files.map(file => ({
      path: file,
      size: Buffer.byteLength(original),
      contentHash: createHash('sha256').update(original).digest('hex'),
      blob: git('rev-parse', `HEAD:${file}`).trim(),
      language: 'typescript',
    })),
  };
}

function delta(base: BaseFixture) {
  expect(typeof discovery.compareSnapshot).toBe('function');
  return discovery.compareSnapshot(root, base);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-overlay-discovery-'));
  root = path.join(tmp, 'checkout');
  fs.mkdirSync(root);
  git('init');
  git('config', 'core.autocrlf', 'false');
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('reverting worktree content drops a replacement even when different bytes are staged', () => {
  const base = baseAt('main.ts');
  write('main.ts', modified);
  git('add', 'main.ts');
  expect(delta(base).changed).toEqual(['main.ts']);
  write('main.ts', original);
  expect(delta(base)).toMatchObject({ added: [], changed: [], deleted: [], nonIndexed: [] });
});

test('reports both staged and unstaged deletions in deterministic order', () => {
  const base = baseAt('z.ts', 'a.ts');
  git('rm', 'z.ts');
  fs.unlinkSync(path.join(root, 'a.ts'));
  expect(delta(base)).toMatchObject({ added: [], changed: [], deleted: ['a.ts', 'z.ts'], nonIndexed: [] });
});

test.runIf(process.platform !== 'win32')('a rename with tabs and newlines is a deletion and an addition', () => {
  const from = 'old\tname\n.ts';
  const to = 'new\nname\t.ts';
  const base = baseAt(from);
  git('mv', '--', from, to);
  expect(delta(base)).toMatchObject({ added: [to], changed: [], deleted: [from], nonIndexed: [] });
});

test('a shallow clone compares index blobs without importing the base commit', () => {
  const base = baseAt('changed.ts', 'deleted.ts', 'same.ts');
  write('changed.ts', modified);
  git('rm', 'deleted.ts');
  write('added.ts', original);
  git('add', '.');
  commit();
  const clone = path.join(tmp, 'shallow');
  git('clone', '-c', 'core.autocrlf=false', '--depth=1', pathToFileURL(root).href, clone);
  root = clone;
  expect(() => git('cat-file', '-e', base.commit)).toThrow();
  const result = delta(base);
  expect(result).toMatchObject({ added: ['added.ts'], changed: ['changed.ts'], deleted: ['deleted.ts'], nonIndexed: [] });
  expect(result.snapshot.blobs.get('same.ts')).toBe(base.files.find(file => file.path === 'same.ts')?.blob);
  expect(() => git('cat-file', '-e', base.commit)).toThrow();
});

test('sees a same-size, same-mtime edit hidden by assume-unchanged', () => {
  const base = baseAt('main.ts');
  const filename = path.join(root, 'main.ts');
  const when = new Date(1_700_000_000_000);
  fs.utimesSync(filename, when, when);
  git('update-index', '--assume-unchanged', 'main.ts');
  const before = fs.statSync(filename);
  write('main.ts', modified);
  fs.utimesSync(filename, when, when);
  expect(fs.statSync(filename)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
  expect(git('diff', '--no-renames', '--name-status', base.commit, '--')).toBe('');
  expect(delta(base).changed).toEqual(['main.ts']);
});

test('reports scoped untracked files separately from non-indexed input changes', () => {
  write('.gitignore', 'ignored.ts\nforced.ts\n');
  write('codegraph.json', '{"include":["forced.ts"]}\n');
  write('package.json', '{"name":"before"}\n');
  const base = baseAt('main.ts');
  write('package.json', '{"name":"after"}\n');
  write('ignored.ts', original);
  write('forced.ts', original);
  write('untracked.ts', original);
  expect(delta(base)).toMatchObject({
    added: ['forced.ts', 'untracked.ts'], changed: [], deleted: [], nonIndexed: ['package.json'],
  });
});

test('rejects a base commit that is not an object ID', () => {
  const base = baseAt('main.ts');
  expect(typeof discovery.compareSnapshot).toBe('function');
  expect(() => discovery.compareSnapshot(root, { ...base, commit: 'HEAD' })).toThrow(/base commit/i);
});

// The stored row of an oversized file holds only its size, but Go's unread-file
// witness reads its bytes, so a same-size rewrite is a change.
test('a same-size rewrite of an oversized file is a change', () => {
  const base = baseAt('main.ts');
  const file = path.join(root, 'main.ts');
  const size = MAX_SOURCE_FILE_SIZE_BYTES + 1;
  fs.truncateSync(file, size);
  git('add', 'main.ts');
  commit();
  base.commit = git('rev-parse', 'HEAD').trim();
  base.inputs = discovery.snapshot(root).inputs;
  base.files[0] = {
    ...base.files[0]!, size,
    contentHash: createHash('sha256').update(oversizeStamp(size)).digest('hex'),
    blob: git('rev-parse', 'HEAD:main.ts').trim(),
  };
  write('main.ts', modified);
  fs.truncateSync(file, size);
  expect(delta(base)).toMatchObject({ added: [], changed: ['main.ts'], deleted: [], nonIndexed: [] });
  write('main.ts', modified);
  expect(delta(base).changed).toEqual(['main.ts']);
});

test('a transport stream named .ts is not an indexed addition', () => {
  const base = baseAt('main.ts');
  const stream = Buffer.alloc(20 * 188);
  for (let offset = 0; offset < stream.length; offset += 188) stream[offset] = 0x47;
  fs.writeFileSync(path.join(root, 'video.ts'), stream);
  expect(delta(base)).toMatchObject({ added: [], changed: [], deleted: [], nonIndexed: ['video.ts'] });
});
