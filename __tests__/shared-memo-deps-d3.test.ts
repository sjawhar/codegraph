/**
 * Ruling 190 second-reader tests for the memos PR b2's D3 makes reachable on
 * the keyed route (INFRA-6812, R9 repair plan 2.4: "readers with an edge into
 * the changed file that read nothing the change touches refuse
 * `unselected-incident-edge` ... D3 in b2 makes them reachable, so b2 adds
 * their second-reader tests"). Each case has two readers outside the changed
 * file: the first in source order fills the memo and reads the changed file,
 * the later one only hits it. The later reader, or a reference of its file, has
 * an edge into the changed file and reads nothing the change touches; the
 * census dropped or reshaped each case because the keyed patch refused that
 * edge. Each case runs with the catch-all and again with every
 * ('scope','project') read removed (repair plan 1.6, V1).
 *
 * Every memo here lives in a file c1 owns (repair plan 1.1: census files with
 * no refusal site), so a case red at b2's head is c1's expected red.
 */
import { describe } from 'vitest';
import { expectSecondReader, runReaderCase, type ReaderCase } from './shared-d3-reader-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
const EXPECTED_RED: ExpectedRedTable = {};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

interface D3Case extends ReaderCase {
  /** The memo's census row (`/work/r9l2-memo-census.uCfAvp/rows-<group>.jsonl`). */
  memo: string;
  /** The memo is keyed by the reader's own file, so its filler shares the reader's file. */
  sameFileFill?: boolean;
}

const cases: Record<string, D3Case> = {
  // PY_LINES (pythonLines, rows-a2 name-matcher.ts 33473; census Job memo-a2-py-2, case
  // pyLinesGet): `reg.get()` and `box.update()` are builtin-named calls on the stable
  // dependency view, so the later one reads make_b from the lines of factory.py the first
  // one's fill cached. Each changed line keeps its length, so no node row of factory.py
  // changes, and `import factory` in c_second.py holds an edge into factory.py.
  'PY_LINES: a factory line change reaches the later caller in another file': {
    memo: 'a2 PY_LINES',
    before: {
      'alpha.py': 'class Alpha:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'factory.py': 'from alpha import Alpha\n\n\ndef make_a():\n    return Alpha()\n\n\ndef make_b():\n    return [1, 22]\n',
      'b_first.py': 'import factory\n\n\ndef first():\n    reg = factory.make_a()\n    reg.get()\n',
      'c_second.py': 'import factory\n\n\ndef second():\n    box = factory.make_b()\n    box.update()\n',
    },
    change: {
      'factory.py': 'from alpha import Alpha\n\n\ndef make_a():\n    return Alpha()\n\n\ndef make_b():\n    return Alpha()\n',
    },
  },
  // JS_FUNCTION_WRITTEN_TWICE (jsFunctionWrittenTwice, rows-a2 27588; census Job
  // memo-a2-jsa-2, case tsWrittenTwiceTail at fae355ce): a comment below make() that writes
  // `function make(` again makes make() an overload, which types nothing. The comment is no
  // node's doc comment, so only source|factory.ts is touched; c_second.ts's make() call
  // holds an edge into factory.ts. The manual mock puts TS readers on the shared view.
  'JS_FUNCTION_WRITTEN_TWICE: a trailing comment that writes make again reaches the later caller': {
    memo: 'a2 JS_FUNCTION_WRITTEN_TWICE',
    before: {
      '__mocks__/mocked.ts': 'export function mockedOnly() {}\n',
      'alpha.ts': 'export class Alpha {\n  run() {}\n  stop() {}\n}\n',
      'bravo.ts': 'export class Bravo {\n  run() {}\n  stop() {}\n}\n',
      'builder.ts': "import { Alpha } from './alpha';\nimport { Bravo } from './bravo';\n" +
        'export function build(): Alpha { return new Alpha(); }\nexport function craft(): Bravo { return new Bravo(); }\n',
      'factory.ts': "import { build } from './builder';\nexport function make() {\n  return build();\n}\n// the factory ends here\n",
      'b_first.ts': "import { make } from './factory';\nexport function first() {\n  const s = make();\n  s.run();\n}\n",
      'c_second.ts': "import { make } from './factory';\nexport function second() {\n  const s = make();\n  s.stop();\n}\n",
    },
    change: {
      'factory.ts': "import { build } from './builder';\nexport function make() {\n  return build();\n}\n// function make() is written here too\n",
    },
  },
  // MODULE_DEFAULTS_STATED (moduleDefaultStated, rows-a2 30746; census Job memo-a2-jsb-1
  // fell back, no case kept): a member call on a project module's default binding reads
  // what the module states as its default. `module.exports = {}` states an object literal
  // (the member is none of the module's); `module.exports = []` states another default,
  // so the call goes to the name guesses (Decoy.show). The edit changes no node row of
  // mod.js; each reader file's `require('./mod')` holds an edge into it. The manual mock
  // puts JS readers on the shared view.
  'MODULE_DEFAULTS_STATED: a module default made a list reaches the later member call': {
    memo: 'a2 MODULE_DEFAULTS_STATED',
    before: {
      '__mocks__/mocked.js': 'export function mockedOnly() {}\n',
      'mod.js': 'function helper() {}\nmodule.exports = {};\n',
      'decoy.js': 'class Decoy {\n  show() {}\n}\nmodule.exports = Decoy;\n',
      'b_first.js': "const mod = require('./mod');\nfunction first() {\n  mod.show();\n}\nmodule.exports = first;\n",
      'c_second.js': "const mod = require('./mod');\nfunction second() {\n  mod.show();\n}\nmodule.exports = second;\n",
    },
    change: { 'mod.js': 'function helper() {}\nmodule.exports = [];\n' },
  },
  // OVERLOAD_SETS (retargetSelfOverload, rows-a2 38638; census Job memo-a2-misc-1 C# case,
  // which fell back with unselected-incident-edge): both callers' `s.Run(1, 2)` take the
  // two-argument overload from the overload set the first one's fill read from lib/Svc.cs.
  // The change gives that overload a third parameter; C# node rows hold no signature, and
  // both callers' edges point into lib/Svc.cs.
  'OVERLOAD_SETS: a changed overload arity reaches the later caller': {
    memo: 'a2 OVERLOAD_SETS',
    disabledPasses: ['mediatrEdges'],
    before: {
      'lib/Svc.cs': 'public class Svc\n{\n  public void Run(int a)\n  {\n  }\n  public void Run(int a, int b)\n  {\n  }\n}\n',
      'b_first.cs': 'public class First\n{\n  public void F(Svc s)\n  {\n    s.Run(1, 2);\n  }\n}\n',
      'c_second.cs': 'public class Second\n{\n  public void G(Svc s)\n  {\n    s.Run(1, 2);\n  }\n}\n',
    },
    change: {
      'lib/Svc.cs': 'public class Svc\n{\n  public void Run(int a)\n  {\n  }\n  public void Run(int a, int b, int c)\n  {\n  }\n}\n',
    },
  },
  // VB_CODE_LINES (vbnet-receivers.ts 199, with VB_ALIASES; rows-c): the group c case
  // "VB.NET import aliases: a retargeted alias reaches a later member call" with b.vb's
  // `Inherits Base`, the shape that fell back with unselected-incident-edge (Job
  // memo-c-vbswift1): `x.Own` builds Base's ancestry from a.vb's code lines and aliases,
  // and `y.Ping` on Base2 reads them from both memos.
  'VB_CODE_LINES: a retargeted alias reaches a later member call beside an Inherits edge': {
    memo: 'c VB_CODE_LINES',
    before: {
      'a.vb': 'Imports C = Lib1.Common\nPublic Class Base\n    Inherits C\n    Public Sub Own()\n    End Sub\nEnd Class\n' +
        'Public Class Base2\n    Inherits C\nEnd Class\n',
      'b.vb': 'Public Class Derived\n    Inherits Base\nEnd Class\n',
      'c.vb': 'Public Class C1\n    Public Sub Go()\n        Dim x As Base\n        x.Own()\n' +
        '        Dim y As Base2\n        y.Ping()\n    End Sub\nEnd Class\n',
      't.vb': 'Namespace Lib1\n    Public Class Common\n        Public Sub Ping()\n        End Sub\n    End Class\nEnd Namespace\n',
      'u.vb': 'Namespace Lib2\n    Public Class Common\n        Public Sub Ping()\n        End Sub\n    End Class\nEnd Namespace\n',
    },
    change: {
      'a.vb': 'Imports C = Lib2.Common\nPublic Class Base\n    Inherits C\n    Public Sub Own()\n    End Sub\nEnd Class\n' +
        'Public Class Base2\n    Inherits C\nEnd Class\n',
    },
  },
  // Same-line-count header edits (rows-c; group c's "C macro rename answer" case): the
  // census case adds a line to compat.h because the same edit with the line count kept
  // fell back with unselected-incident-edge (Job memo-c-cmacro1). c-macro-renames.ts
  // Memo.answers is keyed by the including file and name (`b.c\0sds`): struct A fills it,
  // struct B in the same file reads it.
  'header edit, line count kept: a changed rename reaches a later member type': {
    memo: 'c c-macro-renames Memo.answers',
    sameFileFill: true,
    before: {
      'types.h': 'typedef char *sds;\ntypedef char *hisds;\ntypedef char *xsds;\n',
      'compat.h': '#define sds hisds\n',
      'b.c': '#include "types.h"\nstruct A { sds v; };\n#include "compat.h"\nstruct B { sds w; };\n',
    },
    change: { 'compat.h': '#define sds xsds\n' },
  },
  // The group c case "C function-like macro: a header summary change reaches a later
  // includer" (cpp-macro-visibility.ts Cache.summaries) with the line count kept: a.c's
  // walk reads h.h's directives, b.c's walk reuses h.h's summary.
  'header edit, line count kept: a header summary change reaches a later includer': {
    memo: 'c cpp-macro-visibility Cache.summaries',
    before: {
      'h.h': '#ifdef NEVER_SET\n#define FOO(x) (x)\n#endif\n',
      'foo.c': 'int FOO(int x) { return x; }\n',
      'a.c': '#include "h.h"\n#undef FOO\nint a(void) { return FOO(1); }\n',
      'b.c': '#include "h.h"\nint b(void) { return FOO(1); }\n',
    },
    change: { 'h.h': '#if 1\n#define FOO(x) (x)\n#endif\n' },
  },
};

describe.runIf(process.platform === 'linux')('memos D3 makes reachable: every later reader posts the memo reads', () => {
  for (const [name, spec] of Object.entries(cases)) {
    test(name, async () => {
      expectSecondReader(name, await runReaderCase(spec), spec, spec.sameFileFill);
    }, 240_000);
    test(`${name} (catch-all removed)`, async () => {
      expectSecondReader(`${name} (catch-all removed)`, await runReaderCase(spec, { catchAll: 'removed' }), spec, spec.sameFileFill);
    }, 240_000);
  }
});
