/**
 * INFRA-6812 R9 PR c2, ruling 214 item 6: a resolver reader of the whole file list reads only what its
 * answer depends on. The readers here keep the files of one directory, so they read that directory's
 * listing (ruling 206 `directory-files`, keyed by the directory, '' for the root), as rustFilesIn does,
 * instead of ('source-order',''), which every added or deleted file touches. For each reader:
 * - a keyed sync that adds, and one that deletes, 4, 16 and 64 unrelated files selects the reader neither
 *   time. Half of the files are in another directory and half in a subdirectory of the listed one, which a
 *   listing of direct children does not hold (ruling 206 item 2);
 * - a keyed sync that adds, and one that deletes, a file of the listed directory that the reader's answer
 *   depends on selects the reader, moves the fresh graph, and publishes a fresh index's graph.
 * Every sync must take the keyed route and publish a fresh index's graph.
 */
import { afterEach, describe, expect, vi } from 'vitest';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import * as selection from '../src/shared/replay-dependency-selection';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoCaseOptions, type MemoRun } from './shared-memo-fixture';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this file, the pull request
// that turns it green, and the failure it shows until then. `expectedRedTest` checks the reason on every
// run; the PR that turns a test green deletes its entry.
// The Go add adds a file over the source limit. Until b1's 7987bff8c ("sync a file over the source limit
// like a fresh index") gives such a file a raw extraction receipt, the keyed sync throws before it selects.
const EXPECTED_RED: ExpectedRedTable = {
  'go goUnreadPackageFiles: an add it depends on': { pr: 'b1', reason: /^Missing raw extraction receipt for api\/generated\.pb\.go$/ },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

afterEach(() => {
  vi.restoreAllMocks();
});

const SIZES = [4, 16, 64] as const;

interface ReaderCase {
  /** Files committed in the parent. */
  before: Record<string, string>;
  /** The reader: the file its reference is in and the reference's name. */
  reader: { file: string; name: string };
  /** Unrelated file i: its path and text. The reader's answer does not depend on it. */
  unrelated: (i: number) => readonly [string, string];
  /** A file whose presence changes the reader's answer: the add case adds it, the delete case deletes it. */
  dependency: readonly [string, string];
  options?: MemoCaseOptions;
}

// name-matcher goUnreadPackageFiles: the files of a Go package (one directory) the index did not read.
// api/generated.pb.go is over the size limit, so the index reads nothing from it; its (*Pod) String hides the
// String that Pod's embedded Meta gives, and client/caller.go's pod.String() links to Meta's String only
// without it.
const goUnread = (method: string) => `package api\nfunc (*Pod) ${method}() string { return "" }\n/*${' '.repeat(MAX_SOURCE_FILE_SIZE_BYTES)}*/\n`;

const cases: Record<string, ReaderCase> = {
  'go goUnreadPackageFiles': {
    before: {
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
      'api/types.go': 'package api\ntype Meta struct{}\nfunc (*Meta) String() string { return "" }\ntype Pod struct { Meta }\n',
      'client/caller.go': 'package client\nimport "example.com/app/api"\nfunc caller(pod *api.Pod) string { return pod.String() }\n',
    },
    reader: { file: 'client/caller.go', name: 'pod.String' },
    unrelated: i => [i % 2 ? `api/grown/u${i}.go` : `grown/u${i}.go`, `package grown\nfunc U${i}() {}\n`],
    dependency: ['api/generated.pb.go', goUnread('String')],
  },
  // frameworks/terraform resolveScopedModuleRef, `module.M:file`: the entry file of the module's source
  // directory, its main.tf, else the first .tf/.tofu file directly in it. modules/net/main.tf moves the
  // entry from modules/net/variables.tf to itself.
  'terraform tfFiles': {
    before: {
      'main.tf': 'module "net" {\n  source = "./modules/net"\n}\n',
      'modules/net/variables.tf': 'variable "cidr" {}\n',
    },
    reader: { file: 'main.tf', name: 'module.net:file' },
    unrelated: i => [i % 2 ? `modules/net/grown/u${i}.tf` : `grown/u${i}.tf`, `variable "u${i}" {}\n`],
    dependency: ['modules/net/main.tf', 'resource "null_resource" "net" {}\n'],
  },
};

/** Every selection a sync made: what changed, as posting addresses. */
function captureSelections(): Array<readonly (readonly [string, string])[]> {
  const lookups: Array<readonly (readonly [string, string])[]> = [];
  const seek = selection.seekChangedReferenceDependencies;
  vi.spyOn(selection, 'seekChangedReferenceDependencies').mockImplementation((...args) => {
    const result = seek(...args);
    if (result) lookups.push(result.changedLookups as readonly (readonly [string, string])[]);
    return result;
  });
  return lookups;
}

/** The reader's postings in the base that the sync's changed lookups select, ('scope','project') aside. */
function selectedPostings(run: MemoRun, reader: ReaderCase['reader'], changed: ReadonlySet<string>): string[] {
  expect(run.base?.unreadable, 'the base postings were read').toBeUndefined();
  const root = run.base?.sourceRoot;
  const references = (run.base?.references ?? []).filter(reference => reference.file === reader.file && reference.referenceName === reader.name);
  expect(references.length, `base references ${reader.name} in ${reader.file}`).toBeGreaterThan(0);
  return references.flatMap(reference => reference.postings
    .map(posting => ({ ...posting, key: root && posting.key.startsWith(`${root}/`) ? posting.key.slice(root.length + 1) : posting.key }))
    .filter(posting => !(posting.kind === 'scope' && posting.key === 'project') && changed.has(`${posting.kind}\0${posting.key}`))
    .map(posting => `${reference.line}:${reference.column} <- ${posting.kind} ${posting.key}`));
}

/** One keyed sync of `spec`: the reader's selected postings, with the route and parity checked. */
async function syncSelecting(name: string, spec: MemoCase, what: string): Promise<{ run: MemoRun; selected: string[] }> {
  const c = cases[name]!;
  const lookups = captureSelections();
  const run = await runMemoCase(spec, c.options);
  expect(run.routes.length > 0 && run.routes.every(route => route.route === 'keyed' && route.reason === undefined),
    `${what}: the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
  const changed = new Set(lookups.flat().map(([kind, key]) => `${kind}\0${key}`));
  expect(changed.size, `${what}: the keyed sync selected`).toBeGreaterThan(0);
  const selected = selectedPostings(run, c.reader, changed);
  expect(run.synced.edges, `${what}: published edges against a fresh index of the target`).toEqual(run.target.edges);
  expect(run.synced.refs, `${what}: published references against a fresh index of the target`).toEqual(run.target.refs);
  vi.restoreAllMocks();
  return { run, selected };
}

const none = Object.fromEntries(SIZES.map(size => [size, []]));

describe.runIf(process.platform === 'linux')('a resolver file-list reader is not selected by unrelated files (ruling 214 item 6)', () => {
  test.each(Object.keys(cases))('%s: 4/16/64 unrelated adds and deletes', async name => {
    const c = cases[name]!;
    const selectedAt: Record<'add' | 'delete', Record<number, string[]>> = { add: {}, delete: {} };
    for (const size of SIZES) {
      const unrelated = Object.fromEntries(Array.from({ length: size }, (_, i) => c.unrelated(i)));
      const gone = Object.fromEntries(Object.keys(unrelated).map(file => [file, null]));
      selectedAt.add[size] = (await syncSelecting(name, { before: c.before, change: unrelated }, `add ${size}`)).selected;
      selectedAt.delete[size] = (await syncSelecting(name, { before: { ...c.before, ...unrelated }, change: gone }, `delete ${size}`)).selected;
    }
    console.log(JSON.stringify({ check: 'resolver-file-list-growth', case: name, selectedAt }));
    expect(selectedAt, 'the reader\'s postings that the unrelated files select, by sync and number of files').toEqual({ add: none, delete: none });
  }, 900_000);
});

describe.runIf(process.platform === 'linux')('a resolver file-list reader is selected by a file it depends on (ruling 214 item 6)', () => {
  test.each(Object.keys(cases))('%s: an add it depends on', async name => {
    const c = cases[name]!;
    const [file, text] = c.dependency;
    const { run, selected } = await syncSelecting(name, { before: c.before, change: { [file]: text } }, 'dependency added');
    console.log(JSON.stringify({ check: 'resolver-file-list-dependency', case: name, change: 'add', selected }));
    expect(selected, 'the reader is selected').not.toEqual([]);
    expectKeyedTargetParity(run);
  }, 300_000);

  test.each(Object.keys(cases))('%s: a delete it depends on', async name => {
    const c = cases[name]!;
    const [file, text] = c.dependency;
    const { run, selected } = await syncSelecting(name, { before: { ...c.before, [file]: text }, change: { [file]: null } }, 'dependency deleted');
    console.log(JSON.stringify({ check: 'resolver-file-list-dependency', case: name, change: 'delete', selected }));
    expect(selected, 'the reader is selected').not.toEqual([]);
    expectKeyedTargetParity(run);
  }, 300_000);
});
