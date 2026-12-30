import { describe, test } from 'vitest';
import { expectKeyedTargetParity, runMemoCase, type MemoCase } from './shared-memo-fixture';

// Ruling 190, group C: a memoized resolver read posts its dependencies for
// every reader that uses the memo, not only for the reader that filled it.
// Each case: the first reader in source order fills the memo; the change edits
// only the input the memo read; a later reader's outcome changes.

// The C++ synthesis passes are gated on by any .cpp file and have no scoped
// planner, so a sync with one active falls back (`unproved-synthesis-passes`).
// They are off for the whole case, so the keyed selection itself is proven.
const CPP_PASSES_OFF = ['cppEdges', 'cppTemplateEdges'];

const cppTwoIncluders: MemoCase = {
  before: {
    'include/other.h': 'int other();\n', 'lib/util.h': 'int util();\n',
    'app/a.cpp': '#include "util.h"\nint a() { return util(); }\n',
    'app/b.cpp': '#include "util.h"\nint b() { return util(); }\n',
  },
  change: { 'include/util.h': 'int util();\n' },
};

const cppTwoIncludersDb: MemoCase = {
  before: {
    'compile_commands.json': JSON.stringify([
      { directory: '', file: 'app/a.cpp', command: 'c++ -Iinclude -Ilib -c app/a.cpp' },
      { directory: '', file: 'app/b.cpp', command: 'c++ -Iinclude -Ilib -c app/b.cpp' }]) + '\n',
    'include/other.h': 'int other();\n', 'lib/util.h': 'int util();\n',
    'app/a.cpp': '#include "util.h"\nint a() { return util(); }\n',
    'app/b.cpp': '#include "util.h"\nint b() { return util(); }\n',
  },
  change: { 'include/util.h': 'int util();\n' },
};

describe.runIf(process.platform === 'linux')('group C memoized resolver reads', () => {
  // import-resolver.ts cppIncludeSearches: keyed by include path, not includer.
  // From the base, adding include/util.h fails the inherited `kind` witness
  // (replay-dependency-patch.ts baseInputsMatch), so an unrelated edit is
  // published first and the target sync starts from that overlay.
  test('C++ include search: a header added in an earlier directory reaches a later includer', async () => {
    expectKeyedTargetParity(await runMemoCase(cppTwoIncluders, { established: true, disabledPasses: CPP_PASSES_OFF }));
  }, 180_000);

  test('C++ include search from compile_commands.json reaches a later includer', async () => {
    expectKeyedTargetParity(await runMemoCase(cppTwoIncludersDb, { established: true, disabledPasses: CPP_PASSES_OFF }));
  }, 180_000);

  test('diagnostic: C++ include search with the C++ passes on', async () => {
    expectKeyedTargetParity(await runMemoCase(cppTwoIncluders, { established: true }));
  }, 180_000);

  test('diagnostic: C++ include search from the base', async () => {
    expectKeyedTargetParity(await runMemoCase(cppTwoIncluders, { disabledPasses: CPP_PASSES_OFF }));
  }, 180_000);

  // c-feature-variants.ts Memo.answers/defines/cFiles: a.c fills the answer for
  // v.h's vinit (key: function, caller's directory) and keeps its outcome (its
  // call is compiled only with USE_X); b.c reads the same answer.
  test('C feature variant: a flag defined in a header reaches a later caller', async () => {
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'v.h': '#ifdef USE_X\nstatic inline void vinit(void) {}\n#else\nextern void vinit(void);\n#endif\n',
        'impl.c': 'void vinit(void) {}\n',
        'flags.h': '#define OTHER_FLAG 1\n',
        'a.c': '#include "v.h"\n#ifdef USE_X\nvoid a(void) { vinit(); }\n#endif\n',
        'b.c': '#include "v.h"\nvoid b(void) { vinit(); }\n',
      },
      change: { 'flags.h': '#define USE_X 1\n' },
    }));
  }, 180_000);

  // cpp-includers.ts Memo.includers: a.c fills cppIncluders('v.h') and keeps
  // its outcome; b.c reaches v.h only through mid.h after the change.
  test('C includers: an include added to a header reaches a later caller', async () => {
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'v.h': 'static inline int vget(void) { return 1; }\n',
        'impl.c': 'int vget(void) { return 2; }\n',
        'mid.h': 'int mid(void);\n',
        'a.c': '#include "v.h"\nint a(void) { return vget(); }\n',
        'b.c': '#include "mid.h"\nint b(void) { return vget(); }\n',
      },
      change: { 'mid.h': '#include "v.h"\nint mid(void);\n' },
    }));
  }, 180_000);
});
