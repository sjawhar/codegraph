import { describe } from 'vitest';
import { expectKeyedTargetParity, runMemoCase, type MemoCase } from './shared-memo-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
// No test of this file is expected to fail: with synthesis activity by lookup (c3)
// the pubspec rename meets no read of flutterEdges, and the sync stays keyed.
const EXPECTED_RED: ExpectedRedTable = {};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

// Ruling 190: every reader of a memoized Dart package answer posts the
// pubspec.yaml read, not only the reader that filled the memo.
const pubspecRename = { 'pubspec.yaml': 'name: app2\n' };
const dart: Record<string, MemoCase> = {
  // lib/b.dart fills the memo first and keeps its outcome; lib/c.dart's import and call change.
  'first reader unchanged': {
    before: {
      'pubspec.yaml': 'name: app1\n', 'lib/a.dart': 'void foo() {}\n',
      'lib/b.dart': "import 'package:app1/missing.dart';\nvoid bar() {}\n",
      'lib/c.dart': "import 'package:app1/a.dart';\nvoid baz() { foo(); }\n",
    },
    change: pubspecRename,
  },
  'changing reader first': {
    before: {
      'pubspec.yaml': 'name: app1\n', 'lib/a.dart': 'void foo() {}\n',
      'lib/b.dart': "import 'package:app1/a.dart';\nvoid bar() { foo(); }\n",
      'lib/c.dart': "import 'package:app1/missing.dart';\nvoid baz() {}\n",
    },
    change: pubspecRename,
  },
  'two readers': {
    before: {
      'pubspec.yaml': 'name: app1\n', 'lib/a.dart': 'void foo() {}\n',
      'lib/b.dart': "import 'package:app1/a.dart';\nvoid bar() { foo(); }\n",
      'lib/c.dart': "import 'package:app1/a.dart';\nvoid baz() { foo(); }\n",
    },
    change: pubspecRename,
  },
  // One file: its import fills the memo and its call reads the package through it.
  'one reader': {
    before: {
      'pubspec.yaml': 'name: app1\n', 'lib/a.dart': 'void foo() {}\n',
      'lib/b.dart': "import 'package:app1/a.dart';\nvoid bar() { foo(); }\n",
    },
    change: pubspecRename,
  },
};

describe.runIf(process.platform === 'linux')('memoized Dart package reads', () => {
  // Harness control: no memo is involved, and the keyed patch is right before ruling 190.
  test('control: a renamed declaration reaches its retained reader through the keyed patch', async () => {
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'provider.ts': 'function leaf() {}\nexport function oldName() { leaf(); }\n',
        'reader.ts': "import { oldName } from './provider';\nexport function read() { oldName(); }\n",
      },
      change: { 'provider.ts': 'function leaf() {}\nexport function newName() { leaf(); }\n' },
    }));
  }, 120_000);

  test('a pubspec rename reaches a later reader through the keyed patch', async () => {
    expectKeyedTargetParity(await runMemoCase(dart['first reader unchanged']!));
  }, 120_000);

  // The flutterEdges gate is off inside the test, so the keyed selection itself is proven.
  test.each(Object.keys(dart))('a pubspec rename reaches every reader with the flutter pass off (%s)', async name => {
    expectKeyedTargetParity(await runMemoCase(dart[name]!, { disabledPasses: ['flutterEdges'] }));
  }, 120_000);
});
