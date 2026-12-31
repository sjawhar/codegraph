import { describe, expect, vi } from 'vitest';
import * as dependencyPatch from '../src/shared/replay-dependency-patch';
import {
  expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase, type MemoCaseOptions, type PostingKey,
  type SecondReaderOptions,
} from './shared-memo-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
// Parity with a fresh index of the target (plan 2.4), as `expectKeyedTargetParity` words it.
const PUBLISHED_EDGES = /^published edges against a fresh index of the target: expected [\s\S]* to deeply equal /;
const PARENT_UNCHANGED = /^the published graph differs from the parent index: expected [\s\S]* to not deeply equal /;
const EXPECTED_RED: ExpectedRedTable = {
  'C feature variant: a flag defined in a header reaches a later caller': { pr: 'c1', reason: PARENT_UNCHANGED },
  'C includers: an include added to a header reaches a later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C macro rename index: a rename added to a header reaches a later member type': { pr: 'c1', reason: PARENT_UNCHANGED },
  'C macro rename answer: a changed rename reaches a later member type in the same file': { pr: 'c1', reason: PARENT_UNCHANGED },
  'C function-like macro: a header summary change reaches a later includer': { pr: 'c1', reason: PARENT_UNCHANGED },
  'C function-like macro: a translation unit timeline reaches a later call in the same file': { pr: 'c1', reason: PARENT_UNCHANGED },
  'C++ namespace macros: a renamed namespace macro reaches a later base class': { pr: 'c1', reason: PARENT_UNCHANGED },
  'C++ namespace frames: a changed opener reaches a later base class': { pr: 'c1', reason: PARENT_UNCHANGED },
  'C++ namespace aliases: a retargeted alias reaches a later base class': { pr: 'c1', reason: PARENT_UNCHANGED },
  'Dart exports: a hide added to an export reaches a later importer': { pr: 'c1', reason: PARENT_UNCHANGED },
  'Dart path dependencies: an override reaches a later importer': { pr: 'c1', reason: PARENT_UNCHANGED },
  'Ruby instance variable class: a changed initialize reaches a later call in another file': { pr: 'c1', reason: PUBLISHED_EDGES },
  'VB.NET ancestries: a changed Inherits reaches a later member call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'VB.NET import aliases: a retargeted alias reaches a later member call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Pascal routine names: a routine added to a unit reaches a later bare call': { pr: 'c1', reason: PARENT_UNCHANGED },
  'Pascal named routines: a routine added to a used unit reaches a later call in another file': { pr: 'c1', reason: PARENT_UNCHANGED },
  'Pascal scope: a routine added to a used unit reaches a later call in the same file': { pr: 'c1', reason: PUBLISHED_EDGES },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

// Ruling 190, group C: a memoized resolver read posts its dependencies for
// every reader that uses the memo, not only for the reader that filled it.
// Each case: the first reader in source order fills the memo; the change edits
// only the input the memo read; a later reader's outcome changes.

// The C++ synthesis passes are gated on by any .cpp file and have no scoped
// planner, so a sync with one active falls back (`unproved-synthesis-passes`).
// They are off for the whole case, so the keyed selection itself is proven.
const CPP_PASSES_OFF = ['cppEdges', 'cppTemplateEdges'];
const DART_PASSES_OFF = ['flutterEdges'];
const RUBY_PASSES_OFF = ['sidekiqEdges'];

const cppTwoIncluders: MemoCase = {
  before: {
    'include/other.h': 'int other();\n', 'lib/util.h': 'int util();\n',
    'app/a.cpp': '#include "util.h"\nint a() { return util(); }\n',
    'app/b.cpp': '#include "util.h"\nint b() { return util(); }\n',
  },
  change: { 'include/util.h': 'int util();\n' },
};

/**
 * Parity with a fresh index of the target, then ruling 190's second-reader
 * postings read from the base (plan 1.6): the later reader in another file
 * posts what the memo's fill read, and no ('scope','project').
 */
async function expectSecondReader(spec: MemoCase, options: MemoCaseOptions = {},
  inputKeys: ReadonlyArray<PostingKey> = [], postings: SecondReaderOptions = {}): Promise<void> {
  const run = await runMemoCase(spec, options);
  expectKeyedTargetParity(run);
  expectSecondReaderPostings(run, spec, inputKeys, postings);
}

/**
 * The C readers below post ('scope','project') at the fix: the C memos' fills
 * make reads that dependency-reads.ts (c2's file) maps to no key, so its
 * `default:` posts the catch-all and each hit replays it (cpp-includers.ts reads
 * context.getCppIncludeNodes). Only that clause is skipped; the key and memo
 * clauses stay, and the H2 control (every catch-all removed) checks that the
 * catch-all hides no missing route.
 */
const C2_CATCH_ALL: SecondReaderOptions = { resolverScopeProject: 'c2' };

/** The options each dependency patch attempt of the case was called with. */
async function patchAttempts(spec: MemoCase, options: MemoCaseOptions) {
  const attempts: Array<{ forced: boolean; reason?: string; prior: boolean }> = [];
  const original = dependencyPatch.tryDependencyPatch;
  const spy = vi.spyOn(dependencyPatch, 'tryDependencyPatch').mockImplementation(async replayOptions => {
    attempts.push({ forced: replayOptions.forceExactReplay === true, reason: replayOptions.sparsePublicationFallback,
      prior: replayOptions.previousOverlayPath !== undefined });
    return original(replayOptions);
  });
  try {
    const run = await runMemoCase(spec, options);
    return { run, attempts };
  } finally { spy.mockRestore(); }
}

describe.runIf(process.platform === 'linux')('group C memoized resolver reads', () => {
  // import-resolver.ts cppIncludeSearches is keyed by include path, not by the
  // includer. Every search probe of a header that does not exist is an
  // external `kind` witness, so adding include/util.h fails an inherited
  // witness and the sync is forced to exact replay before any keyed attempt.
  test('refusal: C++ include search from an established overlay is forced to exact replay', async () => {
    const { run, attempts } = await patchAttempts(cppTwoIncluders, { established: true, disabledPasses: CPP_PASSES_OFF });
    expect(attempts.at(-1)).toEqual({ forced: true, reason: 'changed-inherited-resolver-input', prior: true });
    expect(run.synced).toEqual(run.target);
  }, 180_000);

  test('refusal: C++ include search from the base is forced to exact replay', async () => {
    const { run, attempts } = await patchAttempts(cppTwoIncluders, { disabledPasses: CPP_PASSES_OFF });
    expect(attempts.at(-1)).toEqual({ forced: true, reason: 'changed-inherited-resolver-input', prior: false });
    expect(run.synced).toEqual(run.target);
  }, 180_000);

  test('refusal control: an edit to an indexed header is not forced to exact replay', async () => {
    const { attempts } = await patchAttempts({ ...cppTwoIncluders, change: { 'lib/util.h': 'int util();\nint util2();\n' } },
      { established: true, disabledPasses: CPP_PASSES_OFF });
    expect(attempts.at(-1)).toEqual({ forced: false, reason: undefined, prior: true });
  }, 180_000);

  // c-feature-variants.ts Memo.answers/defines/cFiles: a.c fills the answer for
  // v.h's vinit (key: function, caller's directory) and keeps its outcome (its
  // call is compiled only with USE_X); b.c reads the same answer.
  test('C feature variant: a flag defined in a header reaches a later caller', async () => {
    await expectSecondReader({
      before: {
        'v.h': '#ifdef USE_X\nstatic inline void vinit(void) {}\n#else\nextern void vinit(void);\n#endif\n',
        'impl.c': 'void vinit(void) {}\n',
        'flags.h': '#define OTHER_FLAG 1\n',
        'a.c': '#include "v.h"\n#ifdef USE_X\nvoid a(void) { vinit(); }\n#endif\n',
        'b.c': '#include "v.h"\nvoid b(void) { vinit(); }\n',
      },
      change: { 'flags.h': '#define USE_X 1\n' },
    }, {}, [], C2_CATCH_ALL);
  }, 180_000);

  // cpp-includers.ts Memo.includers: a.c fills cppIncluders('v.h') and keeps
  // its outcome; b.c reaches v.h only through mid.h after the change. The
  // change adds an include node named v.h, so the input key is ('name', 'v.h').
  test('C includers: an include added to a header reaches a later caller', async () => {
    await expectSecondReader({
      before: {
        'v.h': 'static inline int vget(void) { return 1; }\n',
        'impl.c': 'int vget(void) { return 2; }\n',
        'mid.h': 'int mid(void);\n',
        'a.c': '#include "v.h"\nint a(void) { return vget(); }\n',
        'b.c': '#include "mid.h"\nint b(void) { return vget(); }\n',
      },
      change: { 'mid.h': '#include "v.h"\nint mid(void);\n' },
    }, {}, [['name', 'v.h']], C2_CATCH_ALL);
  }, 180_000);

  // c-macro-renames.ts Memo.byName: a.c's `sds` builds the index of every
  // header's renames; b.c's `zz` finds no entry and reads no header.
  test('C macro rename index: a rename added to a header reaches a later member type', async () => {
    await expectSecondReader({
      before: {
        'types.h': 'typedef char *hisds;\ntypedef char *zz;\n',
        'compat.h': '#define sds hisds\n',
        'a.c': '#include "types.h"\n#include "compat.h"\nstruct A { sds v; };\n',
        'b.c': '#include "types.h"\n#include "compat.h"\nstruct B { zz z; };\n',
      },
      change: { 'compat.h': '#define sds hisds\n#define zz hisds\n' },
    }, {}, [], C2_CATCH_ALL);
  }, 180_000);

  // c-macro-renames.ts Memo.answers (and cpp-macro-visibility.ts watched):
  // struct A, above the include, fills the answer for `b.c\0sds` and is not
  // renamed; struct B, below it, reads the same answer. The change also adds a
  // line: the same edit with the line count kept fell back with
  // `unselected-incident-edge` (Job memo-c-cmacro1).
  test('C macro rename answer: a changed rename reaches a later member type in the same file', async () => {
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'types.h': 'typedef char *sds;\ntypedef char *hisds;\ntypedef char *xsds;\n',
        'compat.h': '#define sds hisds\n',
        'b.c': '#include "types.h"\nstruct A { sds v; };\n#include "compat.h"\nstruct B { sds w; };\n',
      },
      change: { 'compat.h': '#define sds xsds\n/* renamed */\n' },
    }));
  }, 180_000);

  // cpp-macro-visibility.ts Cache.summaries: a.c's walk reads h.h's directives
  // (a.c undefines FOO again, so its call stays on the function); b.c's walk
  // reuses h.h's summary. The define stays on line 2, so FOO's node is the
  // same; the change adds a line at the end (see the rename answer case).
  test('C function-like macro: a header summary change reaches a later includer', async () => {
    await expectSecondReader({
      before: {
        'h.h': '#ifdef NEVER_SET\n#define FOO(x) (x)\n#endif\n',
        'foo.c': 'int FOO(int x) { return x; }\n',
        'a.c': '#include "h.h"\n#undef FOO\nint a(void) { return FOO(1); }\n',
        'b.c': '#include "h.h"\nint b(void) { return FOO(1); }\n',
      },
      change: { 'h.h': '#if 1\n#define FOO(x) (x)\n#endif\n/* on */\n' },
    }, {}, [], C2_CATCH_ALL);
  }, 180_000);

  // cpp-macro-visibility.ts Cache.roots: the call above the include fills b.c's
  // timeline and stays on the function; the call below it reads that timeline.
  test('C function-like macro: a translation unit timeline reaches a later call in the same file', async () => {
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'h.h': '#ifdef NEVER_SET\n#define FOO(x) (x)\n#endif\n',
        'foo.c': 'int FOO(int x) { return x; }\n',
        'b.c': 'int b0(void) { return FOO(0); }\n#include "h.h"\nint b(void) { return FOO(1); }\n',
      },
      change: { 'h.h': '#if 1\n#define FOO(x) (x)\n#endif\n/* on */\n' },
    }));
  }, 180_000);

  // cpp-namespaces.ts CPP_NS_MACROS: a.cpp's base fills the macro scan of every
  // header (and stays unresolved); b.cpp's base reads `fmt` through it. Nothing
  // includes ns.h: the scan reads every header, and an include edge into it
  // fell back with `unselected-incident-edge` (Job memo-c-nsdart1).
  test('C++ namespace macros: a renamed namespace macro reaches a later base class', async () => {
    await expectSecondReader({
      before: {
        'ns.h': '#define NS_BEGIN namespace fmt {\n#define NS_END }\n',
        'buf.h': 'NS_BEGIN\nnamespace detail { class buffer {}; }\nNS_END\n',
        'a.cpp': '#include "buf.h"\nclass A : public zz::detail::buffer {};\n',
        'b.cpp': '#include "buf.h"\nclass B : public fmt::detail::buffer {};\n',
      },
      change: { 'ns.h': '#define NS_BEGIN namespace gmt {\n#define NS_END }\n' },
    }, { disabledPasses: CPP_PASSES_OFF });
  }, 180_000);

  // cpp-namespaces.ts CPP_NS_FRAMES: a.cpp's base fills buf.h's macro frames;
  // b.cpp's base reads them. buf.h's opener changes from `gmt` to `fmt`, so
  // b.cpp's base had no edge into buf.h before; the change adds a line.
  test('C++ namespace frames: a changed opener reaches a later base class', async () => {
    await expectSecondReader({
      before: {
        'ns.h': '#define NS_BEGIN namespace fmt {\n#define NS2_BEGIN namespace gmt {\n#define NS_END }\n',
        'buf.h': 'NS2_BEGIN\nnamespace detail { class buffer {}; }\nNS_END\n',
        'a.cpp': '#include "buf.h"\nclass A : public zz::detail::buffer {};\n',
        'b.cpp': '#include "buf.h"\nclass B : public fmt::detail::buffer {};\n',
      },
      change: { 'buf.h': 'NS_BEGIN\nnamespace detail { class buffer {}; }\nNS_END\n/* fmt */\n' },
    }, { disabledPasses: CPP_PASSES_OFF });
  }, 180_000);

  // cpp-namespaces.ts CPP_NS_ALIASES: a.cpp's `zz::buffer` fills the alias scan
  // of every file (and stays unresolved); b.cpp's `al::buffer` reads it.
  // Nothing includes alias.h: the scan reads every C and C++ file.
  test('C++ namespace aliases: a retargeted alias reaches a later base class', async () => {
    await expectSecondReader({
      before: {
        'lib.h': 'namespace lib { class buffer {}; }\n',
        'other.h': 'namespace other { class buffer {}; }\n',
        'alias.h': 'namespace al = lib;\n',
        'a.cpp': '#include "lib.h"\nclass A : public zz::buffer {};\n',
        'b.cpp': '#include "lib.h"\n#include "other.h"\nclass B : public al::buffer {};\n',
      },
      change: { 'alias.h': 'namespace al = other;\n' },
    }, { disabledPasses: CPP_PASSES_OFF });
  }, 180_000);

  // dart-libraries.ts Memo.exports/directives: b.dart's `bar` fills a.dart's
  // export namespace and keeps its outcome; c.dart's `foo` reads it.
  test('Dart exports: a hide added to an export reaches a later importer', async () => {
    await expectSecondReader({
      before: {
        'pubspec.yaml': 'name: app\n',
        'lib/src/x.dart': 'void foo() {}\nvoid bar() {}\n',
        'lib/a.dart': "export 'src/x.dart';\n",
        'lib/b.dart': "import 'a.dart';\nvoid b() { bar(); }\n",
        'lib/c.dart': "import 'a.dart';\nvoid c() { foo(); }\n",
      },
      change: { 'lib/a.dart': "export 'src/x.dart' hide foo;\n" },
    }, { disabledPasses: DART_PASSES_OFF });
  }, 180_000);

  // dart-libraries.ts Memo.pathDependencies: two packages are named `repo`;
  // b.dart's missing import fills app's path dependencies for `repo` (it stays
  // unresolved); c.dart's import and call read them.
  test('Dart path dependencies: an override reaches a later importer', async () => {
    await expectSecondReader({
      before: {
        'app/pubspec.yaml': 'name: app\n',
        'app/pubspec_overrides.yaml': 'dependency_overrides:\n  other:\n    path: ../r2\n',
        'app/lib/b.dart': "import 'package:repo/missing.dart';\nvoid b() {}\n",
        'app/lib/c.dart': "import 'package:repo/x.dart';\nvoid c() { foo(); }\n",
        'r1/pubspec.yaml': 'name: repo\n', 'r1/lib/x.dart': 'void foo() {}\n',
        'r2/pubspec.yaml': 'name: repo\n', 'r2/lib/x.dart': 'void foo() {}\n',
      },
      change: { 'app/pubspec_overrides.yaml': 'dependency_overrides:\n  repo:\n    path: ../r2\n' },
    }, { disabledPasses: DART_PASSES_OFF });
  }, 180_000);

  // ruby-constant-paths.ts IVAR_CLASSES: Foo is reopened in two files.
  // foo_a.rb's `@w.zzz` fills the class `initialize` gives @w (from foo.rb) and
  // stays unresolved (neither A nor B has zzz); foo_b.rb's `@w.run` reads it.
  test('Ruby instance variable class: a changed initialize reaches a later call in another file', async () => {
    await expectSecondReader({
      before: {
        'a.rb': 'class A\n  def run\n  end\nend\n',
        'b.rb': 'class B\n  def run\n  end\nend\n',
        'foo.rb': 'class Foo\n  def initialize\n    @w = A.new\n  end\nend\n',
        'foo_a.rb': 'class Foo\n  def m1\n    @w.zzz\n  end\nend\n',
        'foo_b.rb': 'class Foo\n  def m2\n    @w.run\n  end\nend\n',
      },
      change: { 'foo.rb': 'class Foo\n  def initialize\n    @w = B.new\n  end\nend\n' },
    }, { disabledPasses: RUBY_PASSES_OFF });
  }, 180_000);

  // vbnet-receivers.ts VB_ANCESTRIES: `x.Own` builds Base's ancestry
  // (Base, Common1); `y.Ping` hits it. The change retargets Base's Inherits.
  test('VB.NET ancestries: a changed Inherits reaches a later member call', async () => {
    const aBefore = 'Public Class Base\n    Inherits Common1\n    Public Sub Own()\n    End Sub\nEnd Class\n';
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'a.vb': aBefore,
        'c.vb': 'Public Class C1\n    Public Sub Go()\n        Dim x As Base\n        x.Own()\n' +
          '        Dim y As Base\n        y.Ping()\n    End Sub\nEnd Class\n',
        't.vb': 'Public Class Common1\n    Public Sub Ping()\n    End Sub\nEnd Class\n',
        'u.vb': 'Public Class Common2\n    Public Sub Ping()\n    End Sub\nEnd Class\n',
      },
      change: { 'a.vb': aBefore.replace('Common1', 'Common2') },
    }));
  }, 180_000);

  // vbnet-receivers.ts VB_ALIASES (and VB_CODE_LINES): `x.Own` builds Base's
  // ancestry, reading a.vb's code and import aliases (C = Lib1.Common);
  // `y.Ping` on Base2 reads a.vb's code and aliases from both memos. Nothing
  // outside a.vb that the change leaves unselected has an edge into a.vb: with
  // b.vb's `Inherits Base` the sync fell back with `unselected-incident-edge`
  // (Job memo-c-vbswift1).
  test('VB.NET import aliases: a retargeted alias reaches a later member call', async () => {
    const aBefore = 'Imports C = Lib1.Common\nPublic Class Base\n    Inherits C\n    Public Sub Own()\n    End Sub\nEnd Class\n' +
      'Public Class Base2\n    Inherits C\nEnd Class\n';
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'a.vb': aBefore,
        'c.vb': 'Public Class C1\n    Public Sub Go()\n        Dim x As Base\n        x.Own()\n' +
          '        Dim y As Base2\n        y.Ping()\n    End Sub\nEnd Class\n',
        't.vb': 'Namespace Lib1\n    Public Class Common\n        Public Sub Ping()\n        End Sub\n    End Class\nEnd Namespace\n',
        'u.vb': 'Namespace Lib2\n    Public Class Common\n        Public Sub Ping()\n        End Sub\n    End Class\nEnd Namespace\n',
      },
      change: { 'a.vb': aBefore.replace('Lib1.Common', 'Lib2.Common') },
    }));
  }, 180_000);

  // pascal-scope.ts Memos.routineNames: a.pas's `Baz` fills the names of
  // every Pascal routine; b.pas's `Bar` finds no entry and reads nothing else.
  // The change adds Bar to u.pas (and lines, so u's unit node changes too).
  // The memo's input key is the routine names' kind key, not a file.
  test('Pascal routine names: a routine added to a unit reaches a later bare call', async () => {
    await expectSecondReader({
      before: {
        'a.pas': 'unit a;\ninterface\nuses u;\nprocedure RunA;\nimplementation\nprocedure RunA;\nbegin\n  Baz;\nend;\nend.\n',
        'b.pas': 'unit b;\ninterface\nuses u;\nprocedure RunB;\nimplementation\nprocedure RunB;\nbegin\n  Bar;\nend;\nend.\n',
        'u.pas': 'unit u;\ninterface\nprocedure Baz;\nimplementation\nprocedure Baz;\nbegin\nend;\nend.\n',
      },
      change: {
        'u.pas': 'unit u;\ninterface\nprocedure Baz;\nprocedure Bar;\nimplementation\nprocedure Baz;\nbegin\nend;\n' +
          'procedure Bar;\nbegin\nend;\nend.\n',
      },
    }, {}, [['language-kind', '["pascal","function"]']]);
  }, 180_000);

  // pascal-scope.ts Memos.named: a.pas's `Foo` fills the routines named foo;
  // b.pas's `Foo` reads them and walks its used units, last first. The change
  // adds Foo to w.pas, the last unit b.pas uses; the input key is ('lower-name', 'foo').
  test('Pascal named routines: a routine added to a used unit reaches a later call in another file', async () => {
    await expectSecondReader({
      before: {
        'a.pas': 'unit a;\ninterface\nuses v;\nprocedure RunA;\nimplementation\nprocedure RunA;\nbegin\n  Foo;\nend;\nend.\n',
        'b.pas': 'unit b;\ninterface\nuses v, w;\nprocedure RunB;\nimplementation\nprocedure RunB;\nbegin\n  Foo;\nend;\nend.\n',
        'v.pas': 'unit v;\ninterface\nprocedure Foo;\nimplementation\nprocedure Foo;\nbegin\nend;\nend.\n',
        'w.pas': 'unit w;\ninterface\nprocedure Other;\nimplementation\nprocedure Other;\nbegin\nend;\nend.\n',
      },
      change: {
        'w.pas': 'unit w;\ninterface\nprocedure Other;\nprocedure Foo;\nimplementation\nprocedure Other;\nbegin\nend;\n' +
          'procedure Foo;\nbegin\nend;\nend.\n',
      },
    }, {}, [['lower-name', 'foo']]);
  }, 180_000);

  // pascal-scope.ts Memos.inScope (with named): it is keyed by the reading
  // file, so both readers are in b.pas; the second `Foo` reads the first's scan.
  test('Pascal scope: a routine added to a used unit reaches a later call in the same file', async () => {
    expectKeyedTargetParity(await runMemoCase({
      before: {
        'b.pas': 'unit b;\ninterface\nuses v, w;\nprocedure RunB;\nimplementation\nprocedure RunB;\nbegin\n  Foo;\n  Foo;\nend;\nend.\n',
        'v.pas': 'unit v;\ninterface\nprocedure Foo;\nimplementation\nprocedure Foo;\nbegin\nend;\nend.\n',
        'w.pas': 'unit w;\ninterface\nprocedure Other;\nimplementation\nprocedure Other;\nbegin\nend;\nend.\n',
      },
      change: {
        'w.pas': 'unit w;\ninterface\nprocedure Other;\nprocedure Foo;\nimplementation\nprocedure Other;\nbegin\nend;\n' +
          'procedure Foo;\nbegin\nend;\nend.\n',
      },
    }));
  }, 180_000);

  // cpp-template-instantiations.ts: every memo lives for one run of the
  // cppTemplateEdges pass, which has no scoped planner, so any C++ sync with
  // the pass on falls back. Only cppEdges is off, so the reason names this pass
  // (Job memo-c-refusal2 saw `rnXPlatEdges, cppTemplateEdges`).
  test('refusal: the C++ template argument pass falls back', async () => {
    const run = await runMemoCase({
      before: {
        't.hpp': 'template <typename T> struct Box {\n  static void run() { T::Go(); }\n};\n',
        'x.hpp': 'struct X { static void Go(); };\n',
        'y.hpp': 'struct Y { static void Go(); };\n',
        'use.cpp': '#include "t.hpp"\n#include "x.hpp"\n#include "y.hpp"\nvoid use() { Box<X>::run(); }\n',
      },
      change: { 'use.cpp': '#include "t.hpp"\n#include "x.hpp"\n#include "y.hpp"\nvoid use() { Box<Y>::run(); }\n' },
    }, { disabledPasses: ['cppEdges'] });
    expect(run.routes).toHaveLength(1);
    expect(run.routes[0]!.route).toBe('fallback');
    expect(run.routes[0]!.reason).toMatch(/^unproved-synthesis-passes: (?:.*, )?cppTemplateEdges(?:,|$)/);
    expect(run.synced).toEqual(run.target);
  }, 180_000);
});
