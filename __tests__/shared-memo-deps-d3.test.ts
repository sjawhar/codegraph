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
 * no refusal site: name-matcher.ts, vbnet-receivers.ts, c-macro-renames.ts,
 * cpp-macro-visibility.ts, ruby-constant-paths.ts, frameworks/expo-modules.ts),
 * so a case red at b2's head is c1's expected red.
 *
 * PYTHON_MEMBER_LINES and GO_SCOPE_INDEXES, which earlier fixtures could not reach
 * (probe Jobs b2l5-rd-d3-probe-2, -3 and -4: no later reader's answer moved), have
 * cases built so that it moves (probe Jobs b2l7-gapsb-d3-probe1 to -3). The Python
 * case is green at b2's head: each reader reads the file through its own view, and
 * the later one hits a routed memo whose reads name it. The Go case is c1's expected
 * red: its readers post the changed file and the graph matches, but the memo is not
 * routed, so no later reader hits a routed memo. The green Python case's later reader
 * also reads lib.py itself, for the method it takes (probe Job b2l8-gapsc-pyml-probe1),
 * so a second Python case has a later reader that takes no method in the parent: it
 * reads lib.py only through PYTHON_MEMBER_LINES, which is not routed, and is c1's
 * expected red.
 */
import { describe } from 'vitest';
import { expectSecondReader, runReaderCase, type ReaderCase } from './shared-d3-reader-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// Each red is a memo defect at b2's head on the keyed route (reasons from Jobs
// b2l5-rd-d3-red-1, -probe-2, -probe-3 and b2l7-gapsb-d3-probe3): c1 routes the memo
// (its file is c1's by plan 1.1). Two catch-all-kept entries also show a reader posting ('scope','project'), which
// only c2 removes (plan 1.1, src/resolution/index.ts catch-all sites), so they name c2; c1's
// routing changes their reason and updates the pattern.
const EXPECTED_RED: ExpectedRedTable = {
  'PY_LINES: a factory line change reaches the later caller in another file': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: memo \d+ hit by producer \d+: its reads name no changed file[^\n]*$/,
  },
  'PY_LINES: a factory line change reaches the later caller in another file (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: memo \d+ hit by producer \d+: its reads name no changed file[^\n]*$/,
  },
  'JS_FUNCTION_WRITTEN_TWICE: a trailing comment that writes make again reaches the later caller': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 1 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+$/,
  },
  'JS_FUNCTION_WRITTEN_TWICE: a trailing comment that writes make again reaches the later caller (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 1 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+$/,
  },
  'OVERLOAD_SETS: a changed overload arity reaches the later caller': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'OVERLOAD_SETS: a changed overload arity reaches the later caller (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'VB_CODE_LINES: a retargeted alias reaches a later member call beside an Inherits edge': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(c\.vb Go 6:8 calls "y\.Ping"\) posts no key naming a changed file \(a\.vb\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'VB_CODE_LINES: a retargeted alias reaches a later member call beside an Inherits edge (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(c\.vb Go 6:8 calls "y\.Ping"\) posts no key naming a changed file \(a\.vb\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'header edit, line count kept: a changed rename reaches a later member type': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b\.c B 4:11 references "sds"\) posts no key naming a changed file \(compat\.h\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'header edit, line count kept: a changed rename reaches a later member type (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b\.c B 4:11 references "sds"\) posts no key naming a changed file \(compat\.h\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'header edit, line count kept: a header summary change reaches a later includer': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'header edit, line count kept: a header summary change reaches a later includer (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'ESM_EXPORT_LISTS: an object literal that stops listing a class reaches the later instantiation': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b_second\.js second 1:27 instantiates "Helper"\) posts no key naming a changed file \(lib\.js\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'ESM_EXPORT_LISTS: an object literal that stops listing a class reaches the later instantiation (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b_second\.js second 1:27 instantiates "Helper"\) posts no key naming a changed file \(lib\.js\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'TS_GLOBAL_SCOPES: a comment that makes a script a module reaches the later instantiation': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b_second\.js second 1:34 instantiates "Response"\) posts no key naming a changed file \(lib\.js\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'TS_GLOBAL_SCOPES: a comment that makes a script a module reaches the later instantiation (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b_second\.js second 1:34 instantiates "Response"\) posts no key naming a changed file \(lib\.js\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'CPP_STEM_HEADERS: a same-stem include rename reaches the later caller': {
    pr: 'c2',
    reason: /^second reader \(catch-all kept\): 4 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(a_first\.c first 2:19 calls "helper"\) posts \('scope','project'\)\n- postings: producer \d+ \(b_second\.c second 2:20 calls "helper"\) posts no key naming a changed file \(lib\/impl\.c\)\n- memo: memo \d+ hit by producer \d+: its reads name no changed file[^\n]*$/,
  },
  'CPP_STEM_HEADERS: a same-stem include rename reaches the later caller (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b_second\.c second 2:20 calls "helper"\) posts no key naming a changed file \(lib\/impl\.c\)\n- memo: memo \d+ hit by producer \d+: its reads name no changed file[^\n]*$/,
  },
  'LUA_MEMBERS: a re-exported member retargeted reaches the later caller': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'LUA_MEMBERS: a re-exported member retargeted reaches the later caller (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 2 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'ACCESSOR_CLASSES: an accessor that hands back another class reaches the later caller': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b_second\.rb second 3:4 calls "client\.stop"\) posts no key naming a changed file \(base\.rb\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'ACCESSOR_CLASSES: an accessor that hands back another class reaches the later caller (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 3 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): [^\n]+\n- postings: producer \d+ \(b_second\.rb second 3:4 calls "client\.stop"\) posts no key naming a changed file \(base\.rb\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'expo bindingMemo: a changed native module type reaches the second call': {
    pr: 'c2',
    reason: /^second reader \(catch-all kept\): 3 problem\(s\)\n- postings: producer \d+ \(src\/CameraView\.ts first 4:9 calls "CameraManager\.isAvailableAsync"\) posts \('scope','project'\)\n- postings: producer \d+ \(src\/CameraView\.ts second 7:9 calls "CameraManager\.isAvailableAsync"\) posts \('scope','project'\)\n- memo: memo \d+ hit by producer \d+: its reads name no changed file[^\n]*$/,
  },
  'expo bindingMemo: a changed native module type reaches the second call (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 1 problem\(s\)\n- memo: memo \d+ hit by producer \d+: its reads name no changed file[^\n]*$/,
  },
  // The later reader reads lib.py only through PYTHON_MEMBER_LINES, which is not routed, so the
  // keyed sync never re-runs it (Job b2l8-gapsc-pyc-red1); c1 routes the memo.
  'PYTHON_MEMBER_LINES: a removed instance assignment unshadows the later member value': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 1 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): edge -\["c_second\.py:second","references","lib\.py:update@8"[^\n]*$/,
  },
  'PYTHON_MEMBER_LINES: a removed instance assignment unshadows the later member value (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 1 problem\(s\)\n- parity: the published graph differs from a fresh index of the target \(\+ published only, - fresh only\): edge -\["c_second\.py:second","references","lib\.py:update@8"[^\n]*$/,
  },
  'GO_SCOPE_INDEXES: a receiver type argument that shadows the result type reaches the later caller': {
    pr: 'c1',
    reason: /^second reader \(catch-all kept\): 1 problem\(s\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
  'GO_SCOPE_INDEXES: a receiver type argument that shadows the result type reaches the later caller (catch-all removed)': {
    pr: 'c1',
    reason: /^second reader \(catch-all removed\): 1 problem\(s\)\n- memo: no later reader hit a routed memo[^\n]*$/,
  },
};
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
  // The census rows below (groups a1, a2, c, d) name memos whose only reachable case the
  // keyed patch refused with unselected-incident-edge; each case is kept where the probe
  // Job shows the keyed route reaches it.
  // ESM_EXPORT_LISTS (isUnexportedModuleBinding, rows-a1 name-matcher.ts 2626): the
  // edge-vanishing form of census Job memo-a1-red3 (commit aaf2b454). An unexported class is
  // reachable while a returned object literal lists it; `new Helper()` is an `instantiates`
  // reader on the shared dependency view.
  'ESM_EXPORT_LISTS: an object literal that stops listing a class reaches the later instantiation': {
    memo: 'a1 ESM_EXPORT_LISTS',
    before: {
      'lib.js': 'export function other() {}\nclass Helper {}\nfunction make() { return { Helper }; }\n',
      'a_first.js': 'function first() { return new Helper(); }\n',
      'b_second.js': 'function second() { return new Helper(); }\n',
    },
    change: { 'lib.js': 'export function other() {}\nclass Helper {}\nfunction make() { return { other }; }\n' },
  },
  // TS_GLOBAL_SCOPES (tsGlobalScope through isJsValueInScope, rows-a1 2431; census Job
  // memo-a1-red3, commit aaf2b454): a CommonJS mention in a comment makes lib.js a module
  // with no globals, so `new Response()` no longer names its class.
  'TS_GLOBAL_SCOPES: a comment that makes a script a module reaches the later instantiation': {
    memo: 'a1 TS_GLOBAL_SCOPES',
    before: {
      'lib.js': 'class Response {}\n',
      'a_first.js': 'export function first() { return new Response(); }\n',
      'b_second.js': 'export function second() { return new Response(); }\n',
    },
    change: { 'lib.js': 'class Response {}\n// module.exports\n' },
  },
  // CPP_STEM_HEADERS (cppSameStemHeaders, rows-a1 2765; census Jobs memo-a1-r5b and
  // memo-a1-r6a, commit b581bd46): renaming lib/impl.c's include within its line puts it in
  // the translation unit of every includer of lib/impl.h, so both `helper()` calls move from
  // other.c to lib/impl.c.
  'CPP_STEM_HEADERS: a same-stem include rename reaches the later caller': {
    memo: 'a1 CPP_STEM_HEADERS',
    before: {
      'lib/impl.c': '#include "impx.h"\nvoid helper(void) {}\n',
      'lib/impl.h': 'typedef int impl_api;\n',
      'other.c': 'void helper(void) {}\n',
      'a_first.c': '#include "lib/impl.h"\nvoid first(void) { helper(); }\n',
      'b_second.c': '#include "lib/impl.h"\nvoid second(void) { helper(); }\n',
    },
    change: { 'lib/impl.c': '#include "impl.h"\nvoid helper(void) {}\n' },
  },
  // PY_SCOPE_BINDINGS (pythonScopeBindings, rows-a2 34568): the generator's own `conn.get()`
  // fills the (session, conn) entry first; each `with session() as s` in another file reads
  // what the generator yields (pythonYieldedClass) through that entry. The change binds conn
  // to Bravo at the same length, so no node row of a_gen.py changes.
  'PY_SCOPE_BINDINGS: a generator local rebound reaches the later with-block': {
    memo: 'a2 PY_SCOPE_BINDINGS',
    before: {
      'alpha.py': 'class Alpha:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n\n\n' +
        'class Bravo:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'a_gen.py': 'from contextlib import contextmanager\nfrom alpha import Alpha, Bravo\n\n\n@contextmanager\n' +
        'def session():\n    conn = Alpha()\n    conn.get()\n    yield conn\n',
      'b_first.py': 'from a_gen import session\n\n\ndef first():\n    with session() as s:\n        s.get()\n',
      'c_second.py': 'from a_gen import session\n\n\ndef second():\n    with session() as s:\n        s.update()\n',
    },
    change: {
      'a_gen.py': 'from contextlib import contextmanager\nfrom alpha import Alpha, Bravo\n\n\n@contextmanager\n' +
        'def session():\n    conn = Bravo()\n    conn.get()\n    yield conn\n',
    },
  },
  // LUA_MEMBERS (luaModuleMember, rows-a1 3200): api.lua's table re-exports impl.run; the
  // change re-exports impl.ran at the same length. Each caller binds the member as a local
  // alias (`local run = require("api").run`, the form of resolution-order-independence's Lua
  // re-export cases; probe Job b2l5-rd-d3-probe-2: `api.run()` left a fresh index unchanged).
  // Each caller's `require` import edge enters api.lua, which is why the census found no keyed
  // case.
  'LUA_MEMBERS: a re-exported member retargeted reaches the later caller': {
    memo: 'a1 LUA_MEMBERS',
    before: {
      'impl.lua': 'local M = {}\nfunction M.run() end\nfunction M.ran() end\nreturn M\n',
      'api.lua': 'local impl = require("impl")\nreturn { run = impl.run }\n',
      'x_first.lua': 'local run = require("api").run\nlocal function first() return run() end\nreturn { first = first }\n',
      'y_second.lua': 'local run = require("api").run\nlocal function second() return run() end\nreturn { second = second }\n',
    },
    change: { 'api.lua': 'local impl = require("impl")\nreturn { run = impl.ran }\n' },
  },
  // ACCESSOR_CLASSES (accessorClass, rows-c ruby-constant-paths.ts 208): `client` is a bare
  // call in an instance method of Svc, reopened in two files; the (Svc, client) entry holds
  // the class Base#client hands back. The change makes it Bravo at the same length.
  'ACCESSOR_CLASSES: an accessor that hands back another class reaches the later caller': {
    memo: 'c ACCESSOR_CLASSES',
    // Probe Job b2l5-rd-d3-probe-2: the keyed route refused `unproved-synthesis-passes: sidekiqEdges`,
    // a Ruby-gated pass with no planner, not the memo defect.
    disabledPasses: ['sidekiqEdges'],
    before: {
      'alpha.rb': 'class Alpha\n  def run\n  end\n\n  def stop\n  end\nend\n',
      'bravo.rb': 'class Bravo\n  def run\n  end\n\n  def stop\n  end\nend\n',
      'base.rb': 'class Base\n  def client\n    Alpha.new\n  end\nend\n',
      'a_first.rb': 'class Svc < Base\n  def first\n    client.run\n  end\nend\n',
      'b_second.rb': 'class Svc < Base\n  def second\n    client.stop\n  end\nend\n',
    },
    change: { 'base.rb': 'class Base\n  def client\n    Bravo.new\n  end\nend\n' },
  },
  // expo-modules.ts:224 bindingMemo (rows-d): the census case of commit 4dd7d358, dropped after
  // Job memo-d-control-1 fell back with unselected-incident-edge. The memo is keyed by the
  // reader's file and local name, so both readers are in CameraView.ts.
  'expo bindingMemo: a changed native module type reaches the second call': {
    memo: 'd expo-modules bindingMemo',
    sameFileFill: true,
    before: {
      'package.json': '{"dependencies":{"expo-modules-core":"^1.0.0"}}\n',
      'src/CameraNative.ts': 'export declare class CameraNativeModule {\n  readonly isAvailableAsync: () => Promise<boolean>;\n}\n',
      'src/OtherNative.ts': 'export declare class OtherNativeModule {\n  readonly isAvailableAsync: () => Promise<boolean>;\n}\n',
      'src/ExpoCameraManager.ts': "import { requireNativeModule } from 'expo-modules-core';\nimport type { CameraNativeModule } from './CameraNative';\n" +
        "import type { OtherNativeModule } from './OtherNative';\n\nexport default requireNativeModule<CameraNativeModule>('ExpoCamera');\n",
      'src/CameraView.ts': "import CameraManager from './ExpoCameraManager';\n\nexport function first(): Promise<boolean> {\n" +
        '  return CameraManager.isAvailableAsync();\n}\nexport function second(): Promise<boolean> {\n  return CameraManager.isAvailableAsync();\n}\n',
    },
    change: {
      'src/ExpoCameraManager.ts': "import { requireNativeModule } from 'expo-modules-core';\nimport type { CameraNativeModule } from './CameraNative';\n" +
        "import type { OtherNativeModule } from './OtherNative';\n\nexport default requireNativeModule<OtherNativeModule>('ExpoCamera');\n",
    },
  },
  // PYTHON_MEMBER_LINES (pythonMemberLines, rows-a1 name-matcher.ts 613): pythonMembers reads a
  // class's body from the memoized lines of its file, and an assignment to the member's name in
  // that body, an instance assignment in __init__ included, shadows the method. `return Box.get`
  // and `return Box.update` are Python member values (function_ref). The change renames the
  // instance attribute xpdate to update at the same length, so Box.update in c_second.py names
  // the class, not the method, in a fresh index. (A shadowing name inside a docstring moves
  // nothing: the memo holds comment- and string-stripped lines.)
  'PYTHON_MEMBER_LINES: an instance assignment shadows the later member value': {
    memo: 'a1 PYTHON_MEMBER_LINES',
    before: {
      'lib.py': 'class Box:\n    def __init__(self):\n        self.xpdate = 1\n\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'b_first.py': 'from lib import Box\n\n\ndef first():\n    return Box.get\n',
      'c_second.py': 'from lib import Box\n\n\ndef second():\n    return Box.update\n',
    },
    change: {
      'lib.py': 'class Box:\n    def __init__(self):\n        self.update = 1\n\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
    },
  },
  // PYTHON_MEMBER_LINES again, with the later reader depending on the memoized file only through
  // the memo (gaps item PY-C). The instance assignment shadows update in the parent, so
  // pythonMembers answers with the class and the member value takes no target: the reader
  // never reads a method of lib.py (isPythonProperty reads the file only for a method it
  // would take). Its other reads of lib.py name nodes, exports and the module file, which the
  // change leaves. The change renames the assignment to xpdate at the same length, so in a
  // fresh index Box.update in c_second.py names the method. The first reader's fill of the
  // memo reads lib.py; the later one hits it.
  'PYTHON_MEMBER_LINES: a removed instance assignment unshadows the later member value': {
    memo: 'a1 PYTHON_MEMBER_LINES',
    before: {
      'lib.py': 'class Box:\n    def __init__(self):\n        self.update = 1\n\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'b_first.py': 'from lib import Box\n\n\ndef first():\n    return Box.get\n',
      'c_second.py': 'from lib import Box\n\n\ndef second():\n    return Box.update\n',
    },
    change: {
      'lib.py': 'class Box:\n    def __init__(self):\n        self.xpdate = 1\n\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
    },
  },
  // GO_SCOPE_INDEXES (goScopeIndex, rows-a1 name-matcher.ts 4002): goSignatureResultType reads
  // the type parameters in scope at a method's declaration from the memoized scope index of its
  // file (goTypeParamsAt: a generic receiver's type arguments name its type's parameters).
  // Renaming Set's type argument in One's receiver to R at the same length makes One's result
  // type the parameter, not the struct R, so `s.One().Update()` in c_second.go loses its
  // target; Q also declares Update, so no unique-name fallback picks R's. (Two earlier designs,
  // a generic function's own type parameter, moved no answer in c_second.go: probe Jobs
  // b2l7-gapsb-d3-probe1 and -probe2.)
  'GO_SCOPE_INDEXES: a receiver type argument that shadows the result type reaches the later caller': {
    memo: 'a1 GO_SCOPE_INDEXES',
    before: {
      'go.mod': 'module example.com/contacts\n\ngo 1.22\n',
      'lib.go': 'package contacts\n\ntype R struct{}\n\nfunc (R) Get() {}\n\nfunc (R) Update() {}\n\ntype Q struct{}\n\nfunc (Q) Update() {}\n\ntype Set[T any] struct{}\n\nfunc (s Set[T]) One() R {\n\treturn R{}\n}\n',
      'b_first.go': 'package contacts\n\nfunc first() {\n\tvar s Set[int]\n\ts.One().Get()\n}\n',
      'c_second.go': 'package contacts\n\nfunc second() {\n\tvar s Set[int]\n\ts.One().Update()\n}\n',
    },
    change: {
      'lib.go': 'package contacts\n\ntype R struct{}\n\nfunc (R) Get() {}\n\nfunc (R) Update() {}\n\ntype Q struct{}\n\nfunc (Q) Update() {}\n\ntype Set[T any] struct{}\n\nfunc (s Set[R]) One() R {\n\treturn R{}\n}\n',
    },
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
