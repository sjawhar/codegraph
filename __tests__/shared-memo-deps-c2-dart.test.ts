import { describe, expect, test } from 'vitest';
import { expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase, type MemoRun } from './shared-memo-fixture';

// Ruling 190 for the Dart field-type memos of src/resolution/name-matcher.ts:
// MEMBER_TYPE_MEMO (classMemberType, keyed by class and member name) and
// MEMBER_LINES (classMemberLines, keyed by class). The first reader in source
// order (lib/b_first.dart) fills the memo and reads lib/foo.dart; the later
// one (lib/c_second.dart) only reads the memo. When the change retypes the
// field, the later reader must still be selected, which needs it to post the
// reads the memo's answer came from (Job 56134b87 probe: it posted none of
// source|lib/foo.dart, name|Bar, source|lib/bar.dart).
const dartPasses = { disabledPasses: ['flutterEdges'] };

const bar = 'class Bar {\n  void run() {}\n}\n';
const baz = 'class Baz {\n  void run() {}\n}\n';
// The retype keeps every line of foo.dart in place and appends one: the file
// node's end line changes, so the producers of the imports of foo.dart are
// selected through graph-file|lib/foo.dart and no edge into foo.dart is left
// unselected (no `unselected-incident-edge` refusal: the keyed route runs and
// the later reader is selected only through the memo's postings). Without the
// line, the route refuses at the base and at the fix alike (Job 13747ee6).
const RETYPED = '// retyped\n';

// MEMBER_TYPE_MEMO: both readers ask for the type of the same field, so the
// later one hits the memo entry `${Foo.id}|field`.
const sameField: MemoCase = {
  before: {
    'pubspec.yaml': 'name: app\n',
    'lib/bar.dart': bar,
    'lib/baz.dart': baz,
    'lib/foo.dart': "import 'bar.dart';\nimport 'baz.dart';\n\nclass Foo {\n  final Bar field;\n  Foo(this.field);\n}\n",
    'lib/b_first.dart': "import 'foo.dart';\n\nvoid first(Foo x) {\n  x.field.run();\n}\n",
    'lib/c_second.dart': "import 'foo.dart';\n\nvoid second(Foo x) {\n  x.field.run();\n}\n",
  },
  change: {
    'lib/foo.dart': `import 'bar.dart';\nimport 'baz.dart';\n\nclass Foo {\n  final Baz field;\n  Foo(this.field);\n}\n${RETYPED}`,
  },
};

// MEMBER_LINES: the readers ask for different fields, so each fills its own
// MEMBER_TYPE_MEMO entry, and the later one reads Foo's member lines from the
// MEMBER_LINES entry the first filled.
const otherField: MemoCase = {
  before: {
    'pubspec.yaml': 'name: app\n',
    'lib/bar.dart': bar,
    'lib/baz.dart': baz,
    'lib/foo.dart': "import 'bar.dart';\nimport 'baz.dart';\n\nclass Foo {\n  final Bar alpha;\n  final Bar beta;\n  Foo(this.alpha, this.beta);\n}\n",
    'lib/b_first.dart': "import 'foo.dart';\n\nvoid first(Foo x) {\n  x.alpha.run();\n}\n",
    'lib/c_second.dart': "import 'foo.dart';\n\nvoid second(Foo x) {\n  x.beta.run();\n}\n",
  },
  change: {
    'lib/foo.dart': `import 'bar.dart';\nimport 'baz.dart';\n\nclass Foo {\n  final Bar alpha;\n  final Baz beta;\n  Foo(this.alpha, this.beta);\n}\n${RETYPED}`,
  },
};

/**
 * Ruling 190 for the memo itself: a reference in lib/c_second.dart hits the
 * entry whose key `key` matches, and the hit posts the fill's read of
 * lib/foo.dart. At this base the later reader is selected anyway (another
 * memo, keyed by the type's name, posts source|lib/foo.dart: probe Job
 * 952f4649), so only the memo's own hit shows whether it posts its reads.
 */
function expectLaterHit(run: MemoRun, key: RegExp): void {
  const base = run.base;
  expect(base?.memo, 'the base build recorded memo fills and hits').toBeDefined();
  const root = base?.sourceRoot;
  const producers = new Set((base?.references ?? []).filter(reference => reference.file === 'lib/c_second.dart').map(reference => reference.producer));
  expect(producers.size, 'base references in lib/c_second.dart').toBeGreaterThan(0);
  const events = (base?.memo?.events ?? []).filter(event => event.producer !== undefined && producers.has(event.producer));
  const hits = events.filter(event => event.op === 'hit' && key.test(event.key) && (event.reads ?? [])
    .some(read => read.kind === 'source' && (root && read.key.startsWith(`${root}/`) ? read.key.slice(root.length + 1) : read.key) === 'lib/foo.dart'));
  expect(hits.length, `hits by lib/c_second.dart on a key matching ${key} that post source|lib/foo.dart; its events: ${
    JSON.stringify(events.map(event => [event.op, event.memo, event.key, (event.reads ?? []).map(read => `${read.kind}|${read.key}`)]))}`).toBeGreaterThan(0);
}

describe.runIf(process.platform === 'linux')('memoized Dart field types (c2, ruling 190)', () => {
  test('MEMBER_TYPE_MEMO: a retyped field reaches the later reader of the same field', async () => {
    const run = await runMemoCase(sameField, dartPasses);
    // MEMBER_TYPE_MEMO's key: `${class id}|${member}`.
    expectLaterHit(run, /^class:[0-9a-f]+\|field$/);
    expectSecondReaderPostings(run, sameField);
    expectKeyedTargetParity(run);
  }, 180_000);

  test('MEMBER_LINES: a retyped field reaches the later reader of another field of the class', async () => {
    const run = await runMemoCase(otherField, dartPasses);
    // MEMBER_LINES's key: the class id.
    expectLaterHit(run, /^class:[0-9a-f]+$/);
    expectSecondReaderPostings(run, otherField);
    expectKeyedTargetParity(run);
  }, 180_000);
});
