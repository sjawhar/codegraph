import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { PostExtractPartitions, type PostExtractReads, type PostExtractScope, type PostExtractWork } from '../src/resolution/frameworks/post-extract-partitions';
import type { ResolutionContext } from '../src/resolution/types';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import { expectKeyedTargetParity, runMemoCase, type MemoCase } from './shared-memo-fixture';

// Ruling 206 (INFRA-6812 R9 repair plan, PR c2): in the post-extract view, getFilesInDirectory(dir)
// posts ('directory-files', dir), and the keyed patch's sources that entered or left the indexed
// list touch the listings they change. QueryBuilder.getFilesInDirectory lists the indexed files
// DIRECTLY in the directory, so each entered or left path touches its parent directory only (item 2).
//
// Each case runs a keyed sync and compares it with fresh indexes of the parent and of the target:
// - the published graph equals a fresh index of the target (the sync took the keyed patch);
// - the paths the patch hands dirtyPaths as entered or left are the paths whose membership differs
//   between the two fresh indexes (item 3: added, deleted, both ends of a rename, every path below a
//   renamed directory, and a path an ignore rule adds or drops);
// - each reader, recorded over the parent's fresh index, keeps its answer unless selected, and a
//   selected one reads the target's: the result equals every answer a fresh index of the target
//   gives, the keyed stage answers each reader as that fresh index does, and the selected readers
//   are exactly those whose fresh answer differs (item 4).
// The listings are read from real indexes, so a change to what getFilesInDirectory lists changes
// which readers must be selected, and these cases fail against a selection that touches other keys.
// A whole-list reader (getAllFiles, keyed 'file-order') rides along: any source that enters or leaves
// changes its answer, and an edit in place does not.

const PASS = 'directory-files-probe';

type Reader = (view: ResolutionContext) => readonly string[] | undefined;

/** One partition per directory listed, named by the directory. */
function directoryReaders(directories: Record<string, string>): Record<string, Reader> {
  return Object.fromEntries(Object.entries(directories).map(([partition, dir]) =>
    [partition, (view: ResolutionContext) => view.getFilesInDirectory?.(dir)]));
}

const DIRECTORIES: Record<string, string> = {
  root: '',
  src: 'src',
  deep: 'src/deep',
  deeper: 'src/deeper',
  more: 'src/deep/more',
  lib: 'lib',
};
const READERS: Record<string, Reader> = { all: view => view.getAllFiles(), ...directoryReaders(DIRECTORIES) };

interface FreshIndex {
  /** Every file the index holds. */
  files: string[];
  /** QueryBuilder.getFilesInDirectory for each directory asked. */
  listings: Map<string, readonly string[]>;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

/**
 * A fresh standalone index, built as the memo fixture's oracles are: the parent committed in its own
 * repository, the change written to the working tree, then indexAll.
 */
async function freshIndex(before: Record<string, string>, change: Record<string, string | null>,
  directories: readonly string[]): Promise<FreshIndex> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-directory-files-'));
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    writeFiles(root, before);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    writeFiles(root, change);
    const graph = await CodeGraph.init(root);
    try {
      expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    } finally { graph.close(); }
    const { db } = createDatabase(getDatabasePath(root), { readOnly: true });
    try {
      const queries = new QueryBuilder(db);
      return {
        files: queries.getAllFiles().map(file => file.path),
        listings: new Map(directories.map(dir => [dir, queries.getFilesInDirectory(dir)])),
      };
    } finally { db.close(); }
  } finally {
    scorer.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A context that answers listings from one fresh index; a listing it was not asked for throws. */
function listingContext(index: FreshIndex): ResolutionContext {
  return {
    getProjectRoot: () => '/repo',
    getAllFiles: () => index.files,
    getFilesInDirectory: (dir: string) => {
      const listing = index.listings.get(dir);
      if (!listing) throw new Error(`no listing read for ${JSON.stringify(dir)}`);
      return listing;
    },
  } as unknown as ResolutionContext;
}

function store(reads: readonly DerivedRead[]): PostExtractReads {
  return {
    byLookup: (boundary, pass, kind, key) => reads.filter(read =>
      read.boundary === boundary && read.pass === pass && read.lookupKind === kind && read.lookupKey === key),
    byPartition: (boundary, pass, partition) => reads.filter(read =>
      read.boundary === boundary && read.pass === pass && read.partition === partition),
  };
}

/** The reads a base build records for each reader, each evaluated through the observed view. */
function recordReads(before: FreshIndex, readers: Record<string, Reader>): DerivedRead[] {
  const base = new PostExtractPartitions(PASS, listingContext(before), undefined, { visits: 0, postingReads: 0 });
  for (const [partition, read] of Object.entries(readers)) base.evaluate(partition, read);
  return base.updates().flatMap(update => update.reads);
}

/** The partitions dirtyPaths selects for a change, over the target's fresh index. */
function select(after: FreshIndex, reads: readonly DerivedRead[], change: Omit<PostExtractScope, 'previous' | 'previousFrameworks'>,
  work: PostExtractWork = { visits: 0, postingReads: 0 }): string[] {
  const scope: PostExtractScope = { previousFrameworks: [], ...change, previous: store(reads) };
  return [...new PostExtractPartitions(PASS, listingContext(after), scope, work).dirtyPaths(() => false)].sort();
}

/** Each reader's answer over one context. */
function answers(context: ResolutionContext, readers: Record<string, Reader>): Record<string, readonly string[] | undefined> {
  return Object.fromEntries(Object.entries(readers).map(([partition, read]) => [partition, read(context)]));
}

/** The readers whose answer differs between the two fresh indexes. */
function changedAnswers(before: FreshIndex, after: FreshIndex, readers: Record<string, Reader>): string[] {
  const old = answers(listingContext(before), readers);
  const now = answers(listingContext(after), readers);
  return Object.keys(readers).filter(partition => JSON.stringify(old[partition]) !== JSON.stringify(now[partition])).sort();
}

/** The paths one fresh index holds and the other does not. */
function membershipDifference(before: FreshIndex, after: FreshIndex): string[] {
  const had = new Set(before.files);
  const has = new Set(after.files);
  return [...before.files.filter(file => !has.has(file)), ...after.files.filter(file => !had.has(file))].sort();
}

// An Express app, so the keyed patch runs the scoped post-extract step and asks dirtyPaths. Every
// file a case adds, removes or moves is imported, so each change also changes the fresh graph.
const before: Record<string, string> = {
  'package.json': '{"name":"directory-files","dependencies":{"express":"^4.18.0"}}\n',
  '.gitignore': 'node_modules/\n',
  'unrelated.ts': 'function isolated() {}\nexport function isolatedCaller() { isolated(); }\n',
  'index.ts': [
    "import express from 'express';",
    "import { a } from './src/a';",
    "import { b } from './src/b';",
    "import { c } from './src/deep/c';",
    "import { d } from './src/deep/d';",
    "import { x } from './lib/x';",
    '',
    'const app = express();',
    "app.get('/total', (_req, res) => { res.json(a() + b() + c() + d() + x()); });",
    'export default app;',
    '',
  ].join('\n'),
  'src/a.ts': 'export function a() { return 1; }\n',
  'src/b.ts': 'export function b() { return 2; }\n',
  'src/deep/c.ts': 'export function c() { return 3; }\n',
  'src/deep/d.ts': 'export function d() { return 4; }\n',
  'lib/x.ts': 'export function x() { return 5; }\n',
};

// lib/gen.ts is ignored at the parent: never committed, never indexed, and present on disk.
const ignoredGen = "import { x } from './x';\nexport function gen() { return x(); }\n";
const beforeIgnoring: Record<string, string> = {
  ...before, '.gitignore': 'node_modules/\nlib/gen.ts\n', 'lib/gen.ts': ignoredGen,
};

interface DirectoryCase {
  memo: MemoCase;
  /**
   * The readers the change selects: the listing of the parent directory of each entered or left
   * path (item 2), and the whole list when any path entered or left.
   */
  selected: string[];
}

const cases: Record<string, DirectoryCase> = {
  'a file is added to a listed directory': {
    memo: { before, change: { 'src/e.ts': "import { a } from './a';\nexport function e() { return a(); }\n" } },
    selected: ['all', 'src'],
  },
  'a file is deleted from a listed directory': {
    memo: { before, change: { 'src/deep/c.ts': null } },
    selected: ['all', 'deep'],
  },
  'a file is renamed in a listed directory': {
    memo: { before, change: { 'src/a.ts': null, 'src/z.ts': 'export function a() { return 1; }\n' } },
    selected: ['all', 'src'],
  },
  'a file moves between two listed directories': {
    memo: { before, change: { 'src/b.ts': null, 'lib/b.ts': 'export function b() { return 2; }\n' } },
    selected: ['all', 'lib', 'src'],
  },
  'a listed directory is renamed': {
    memo: {
      before,
      change: {
        'src/deep/c.ts': null, 'src/deep/d.ts': null,
        'src/deeper/c.ts': 'export function c() { return 3; }\n', 'src/deeper/d.ts': 'export function d() { return 4; }\n',
      },
    },
    selected: ['all', 'deep', 'deeper'],
  },
  // Direct children only: src/deep, src and the root list the same files after the change.
  'a file is added in a subdirectory of a listed directory': {
    memo: { before, change: { 'src/deep/more/f.ts': "import { c } from '../c';\nexport function f() { return c(); }\n" } },
    selected: ['all', 'more'],
  },
  'an ignore rule drops an indexed file': {
    memo: { before, change: { '.gitignore': 'node_modules/\nsrc/b.ts\n' } },
    selected: ['all', 'src'],
  },
  // The change writes lib/gen.ts too, with the bytes it already has, so the target oracle (a clone
  // of the parent commit) holds it as the checkout does.
  'an ignore rule stops dropping a file': {
    memo: { before: beforeIgnoring, change: { '.gitignore': 'node_modules/\n', 'lib/gen.ts': ignoredGen } },
    selected: ['all', 'lib'],
  },
  // A listing depends on the indexed set, not on file content (ruling 206 item 1).
  'a file in a listed directory is edited in place': {
    memo: { before, change: { 'src/a.ts': "import { x } from '../lib/x';\nexport function a() { return x(); }\n" } },
    selected: [],
  },
};

describe.runIf(process.platform === 'linux')('directory-files: a keyed sync against fresh indexes', () => {
  for (const [label, { memo, selected: expected }] of Object.entries(cases)) {
    test(label, async () => {
      const scopes: PostExtractScope[] = [];
      let staged: Record<string, readonly string[] | undefined> | undefined;
      const dirtyPaths = PostExtractPartitions.prototype.dirtyPaths;
      const spy = vi.spyOn(PostExtractPartitions.prototype, 'dirtyPaths').mockImplementation(function (
        this: PostExtractPartitions, accepts: (file: string) => boolean,
      ) {
        if (this.scope) {
          scopes.push(this.scope);
          // What a selected reader reads when it runs again in the keyed stage.
          const stage: ResolutionContext = this['context'];
          staged ??= answers(stage, READERS);
        }
        return dirtyPaths.call(this, accepts);
      });
      try {
        expectKeyedTargetParity(await runMemoCase(memo));
      } finally {
        spy.mockRestore();
      }
      expect(scopes.length, 'keyed post-extract partitions asked').toBeGreaterThan(0);
      const parent = await freshIndex(memo.before, {}, Object.values(DIRECTORIES));
      const target = await freshIndex(memo.before, memo.change, Object.values(DIRECTORIES));
      const fresh = answers(listingContext(target), READERS);
      expect(staged, 'the keyed stage answers each reader as a fresh index of the target').toEqual(fresh);
      for (const scope of scopes) {
        expect([...scope.enteredOrLeftPaths ?? []].sort(), 'entered or left: the paths whose membership differs between the fresh indexes')
          .toEqual(membershipDifference(parent, target));
      }
      expect(changedAnswers(parent, target, READERS), 'readers a fresh index of the target answers differently').toEqual(expected);

      const selected = select(target, recordReads(parent, READERS), scopes[0]!);
      const old = answers(listingContext(parent), READERS);
      const keyed = Object.fromEntries(Object.keys(READERS).map(partition =>
        [partition, selected.includes(partition) ? fresh[partition] : old[partition]]));
      expect(keyed, 'answers after the keyed sync against a fresh index of the target').toEqual(fresh);
      expect(selected, 'readers selected').toEqual(expected);
    }, 240_000);
  }
});

describe('directory-files: growth', () => {
  // Each size lists every directory of pkg/; the change adds files only where no reader lists:
  // a new directory, pkg/ itself, and a subdirectory of a listed directory.
  test('adding files in unlisted directories selects no listing reader, at three sizes', async () => {
    const added: Record<string, string> = {
      'extra/one.ts': 'export const one = 1;\n',
      'extra/deep/two.ts': 'export const two = 2;\n',
      'pkg/three.ts': 'export const three = 3;\n',
      'pkg/d0/sub/four.ts': 'export const four = 4;\n',
    };
    const postingReads: number[] = [];
    for (const size of [4, 16, 64]) {
      const directories = Object.fromEntries(Array.from({ length: size }, (_, i) => [`d${i}`, `pkg/d${i}`]));
      const readers = directoryReaders(directories);
      const tree = Object.fromEntries(Object.values(directories).map(dir => [`${dir}/m.ts`, 'export const m = 1;\n']));
      const parent = await freshIndex(tree, {}, Object.values(directories));
      const target = await freshIndex(tree, added, Object.values(directories));
      const paths = membershipDifference(parent, target);
      expect(paths, `size ${size}: the fresh indexes differ in the added files`).toEqual(Object.keys(added).sort());
      expect(changedAnswers(parent, target, readers), `size ${size}: listings a fresh index answers differently`).toEqual([]);
      // The scope the keyed patch hands over for added sources (the cases above check its shape).
      const work: PostExtractWork = { visits: 0, postingReads: 0 };
      const selected = select(target, recordReads(parent, readers),
        { changedPaths: paths, enteredOrLeftPaths: paths, sourceOrderChanged: true, changedContentClasses: [] }, work);
      expect(selected, `size ${size}: listing readers selected`).toEqual([]);
      postingReads.push(work.postingReads);
    }
    expect(postingReads, 'posting rows read at 4, 16 and 64 listed directories').toEqual([postingReads[0], postingReads[0], postingReads[0]]);
  }, 240_000);
});
