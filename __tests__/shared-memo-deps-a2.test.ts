import { describe } from 'vitest';
import { expectKeyedTargetParity, expectSecondReaderPostings, type MemoCase, runMemoCase } from './shared-memo-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
// Parity with a fresh index of the target (plan 2.4), as `expectKeyedTargetParity` words it.
const PUBLISHED_EDGES = /^published edges against a fresh index of the target: expected [\s\S]* to deeply equal /;
const EXPECTED_RED: ExpectedRedTable = {
  'C++: a deleted overload made callable reaches the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_DATA_MEMBERS: a fixture data member's new type reaches the later fixture body": { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_DATA_MEMBERS: a data member's new type reaches the later member access": { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_CALLERS_MEMBERS: a fixture data member's new type reaches the later call in the same body": { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_LOOP_ELEMENTS: a range's new element type reaches the later call on the loop variable": { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_AUTO_LOCALS: an auto local's new type reaches the later call on it": { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_RETURN_TYPES: begin()'s new return type reaches the later range-for": { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_SPECIALIZATION_ARGUMENTS: a specialization made for the call's argument reaches the later caller": { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_SPECIALIZATION_OWNER_ARGUMENTS: a member defined for the call's specialization reaches the later caller": { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_OVERLOAD_PARAMETERS: moved parameter defaults reach the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_BASE_SPECS: a dropped unlinked base reaches the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_MEMBER_MACRO_ARGS: a member macro that no longer declares the name reaches the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_MACRO_TYPE_NAMES: a macro that no longer declares the qualifier reaches the later file': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_FILE_TYPE_NAMES: a macro that no longer declares the qualifier reaches the later call in the same file': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_SCOPE_NAMES: a namespace macro that no longer opens the qualifier reaches the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_LIBRARY_TYPES: a removed name macro makes the lowercase type a library one for the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_ONLY_NAMESAKES: a removed name macro leaves only namesakes for the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C++ CPP_MEMBER_OWNERS: a new class of the caller reaches the later call in the same body': { pr: 'c1', reason: PUBLISHED_EDGES },
  "C++ CPP_ENCLOSING_CLASSES: a new declaration of the caller's class reaches the later call in the same body": { pr: 'c1', reason: PUBLISHED_EDGES },
  'JS_SCOPE_READS elsewhere: a second call on one binding reaches the changed return type': { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS_RETURNED_TYPES: a second file reaches the changed return type': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JS_GUARDED_NAMES: a second guard in one file reaches the new type predicate': { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS_TYPE_GUARD_NAMES: a guard in a second file reaches the new type predicate': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JS_SCOPE_READS narrowed: a second call after one guard reaches the new subtype': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JS_SCOPE_READS callees: a second callback parameter reaches the re-exported callee': { pr: 'c1', reason: PUBLISHED_EDGES },
  'INFER_SCAN_STATES (Pascal): a second call reaches the changed pointer type': { pr: 'c1', reason: PUBLISHED_EDGES },
  'INFER_SCAN_STATES (Python): a second call reaches the changed __enter__': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JS: a constructor function made a class lets the later caller take its one method': { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS: a class head that stops reading as a React component reaches the later render caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  "TS: a namesake class's retyped field reaches the later this-field caller": { pr: 'c1', reason: PUBLISHED_EDGES },
  "TS: a namesake class's retyped second field reaches the later caller through its cached lines": { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS: a createInstance that stops returning an InstanceType reaches the later injected-field caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS: a wrapper that stops passing its argument through reaches the later wrapped-field caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  "TS: a barrel that re-exports another base reaches the later subclass's field call": { pr: 'c1', reason: PUBLISHED_EDGES },
  "TS: a barrel that re-exports another base reaches the later caller of the supertype's method": { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS: a barrel that re-exports another alias target reaches the later alias-typed caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS: a Flow libdef that comes to declare the package reaches the later caller of its type': { pr: 'c1', reason: PUBLISHED_EDGES },
  'TS: a file that comes to name the property type reaches the later caller through it': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Go: a build constraint that now matches Linux reaches the later embedding': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Go: a twin that joins the package reaches the later embedding': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Go: a type whose file joins the package reaches the later embedding': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Go: a module rename reaches the later dot-imported embedding': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Go: a module rename reaches the later dot-imported composite literal': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Go: an unread file removed from the package reaches the later call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Python: a factory change reaches a later builtin-named call on the same memoized local': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Python: a factory change reaches a later local through the memoized factory type': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Python: a factory change reaches a later chained call through the memoized factory type': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Python: a changed base list reaches a later call through the memoized class bases': { pr: 'c1', reason: PUBLISHED_EDGES },
  "Java: an added supertype makes another package's nested type nameable for the later call": { pr: 'c1', reason: PUBLISHED_EDGES },
  'Java: a changed bound of an inherited field reaches the later call in the class': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C#: a class-name call reaches the method of a changed grandparent for the later caller': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C#: a changed supertype list reaches the later class-name call of another method': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Solidity: a changed inherited contract reaches the later bare call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Solidity: an added inherited contract reaches the later bare call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C#: an added file named after the receiver type reaches the later extension call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C#: a method made an extension method reaches the later call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C#: an extension parameter given a default reaches the later call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C#: an extension `this` type changed to the receiver type reaches the later call': { pr: 'c1', reason: PUBLISHED_EDGES },
  'Pascal: a pointer type retargeted to another class reaches the later call': { pr: 'c1', reason: PUBLISHED_EDGES },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

// Ruling 190, group a2 (src/resolution/name-matcher.ts from line 19751): every
// reader of a memoized name-matcher answer posts the reads that answer came
// from, not only the reader that filled the memo. Each block below is one part
// of the range; its cases name the memo they test.

// --- part lead ---
{
  // CPP_DELETED_FUNCTIONS (isCppDeletedFunction): whether `run(const char*)` is
  // deleted is read from w.hpp. The callers take a pointer parameter (no edge into
  // the class's file) and include nothing; the overload they take before the
  // change is defined in impl.cpp. The edit gives `run(const char*)` a body of the
  // same width as `= delete;` (every column kept, so no node row of w.hpp
  // changes), and the string literal then fits it.
  const cppDeleted: MemoCase = {
    before: {
      'w.hpp': 'struct Widget {\n  void run(const char*)\n    = delete;\n};\n',
      'impl.cpp': 'void Widget::run(long) {}\n',
      'b_first.cpp': 'void first(Widget* w) {\n  w->run("x");\n}\n',
      'c_second.cpp': 'void second(Widget* w) {\n  w->run("x");\n}\n',
    },
    change: { 'w.hpp': 'struct Widget {\n  void run(const char*)\n    {/*dlt*/}\n};\n' },
  };

  // The C++ synthesis passes are gated on by the fixture's languages and refuse the
  // keyed patch (`unproved-synthesis-passes: cppEdges, cppTemplateEdges`, then
  // `rnXPlatEdges` once a `.hpp` header is present): turn their gates off inside
  // the case so the keyed selection itself is proven.
  const cppPasses = { disabledPasses: ['cppEdges', 'cppTemplateEdges', 'rnXPlatEdges'] };

  describe.runIf(process.platform === 'linux')('memoized name-matcher reads (a2 lead)', () => {
    test('C++: a deleted overload made callable reaches the later caller', async () => {
      const run = await runMemoCase(cppDeleted, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, cppDeleted);
    }, 120_000);
  });
}

// --- part cpp ---
{
  // Ruling 190, group a2, part cpp (src/resolution/name-matcher.ts 19751-23620
  // and 39225-39503). Each case has two readers outside the file the change
  // edits; the first in source order fills the memo and the later one only hits
  // it, so before the ruling 190 route the sync re-resolves only the first.

  // The C++ synthesis passes are gated on by the fixture's languages and refuse
  // the keyed patch (`unproved-synthesis-passes: cppEdges, cppTemplateEdges`,
  // and `rnXPlatEdges` for a changed file with a C++ method beside the fixture's
  // TypeScript file): their gates are off inside each case.
  const cppPasses = { disabledPasses: ['cppEdges', 'cppTemplateEdges', 'rnXPlatEdges'] };

  // Foo and Bar in files of their own: an edge row names its target by file and name.
  const fooBar = { 'foo.hpp': 'struct Foo {\n  void run() {}\n};\n', 'bar.hpp': 'struct Bar {\n  void run() {}\n};\n' };

  // CPP_DATA_MEMBERS (cppDataMemberIn), reached through a gtest fixture's data member.
  const dataMembersTestF: MemoCase = {
    before: {
      ...fooBar,
      'fx.hpp': 'struct Fixture {\n  Foo* item;\n};\n',
      'b_first.cpp': 'TEST_F(Fixture, First) {\n  item->run();\n}\n',
      'c_second.cpp': 'TEST_F(Fixture, Second) {\n  item->run();\n}\n',
    },
    change: { 'fx.hpp': 'struct Fixture {\n  Bar* item;\n};\n' },
  };

  // CPP_DATA_MEMBERS (cppDataMemberIn), reached through a member access on a parameter.
  const dataMembersChain: MemoCase = {
    before: {
      ...fooBar,
      'h.hpp': 'struct Holder {\n  Foo* item;\n};\n',
      'b_first.cpp': 'void first(Holder* h) {\n  h->item->run();\n}\n',
      'c_second.cpp': 'void second(Holder* h) {\n  h->item->run();\n}\n',
    },
    change: { 'h.hpp': 'struct Holder {\n  Bar* item;\n};\n' },
  };

  // CPP_CALLERS_MEMBERS (cppCallersMember): two calls in one fixture body.
  const callersMembers: MemoCase = {
    before: {
      ...fooBar,
      'fx.hpp': 'struct Fixture {\n  Foo* item;\n};\n',
      'b_first.cpp': 'TEST_F(Fixture, First) {\n  item->run();\n  item->run();\n}\n',
    },
    change: { 'fx.hpp': 'struct Fixture {\n  Bar* item;\n};\n' },
  };

  // CPP_LOOP_ELEMENTS (cppAutoLoopElement): two calls on one range-for variable.
  const loopElements: MemoCase = {
    before: {
      ...fooBar,
      'fx.hpp': 'struct Fixture {\n  std::vector<Foo*> items;\n};\n',
      'b_first.cpp': 'TEST_F(Fixture, First) {\n  for (auto x : items) {\n    x->run();\n    x->run();\n  }\n}\n',
    },
    change: { 'fx.hpp': 'struct Fixture {\n  std::vector<Bar*> items;\n};\n' },
  };

  // CPP_AUTO_LOCALS (cppAutoLocalType): two calls on one `auto` local.
  const autoLocals: MemoCase = {
    before: {
      ...fooBar,
      'fx.hpp': 'struct Fixture {\n  Foo* item;\n};\n',
      'b_first.cpp': 'TEST_F(Fixture, First) {\n  auto p = item;\n  p->run();\n  p->run();\n}\n',
    },
    change: { 'fx.hpp': 'struct Fixture {\n  Bar* item;\n};\n' },
  };

  // CPP_RETURN_TYPES (cppWrittenReturnType): a range-for over a project container reads `begin()`'s return type.
  const returnTypes: MemoCase = {
    before: {
      ...fooBar,
      's.hpp': 'struct FooSet {\n  std::vector<Foo*>::iterator begin() { return {}; }\n};\n',
      'b_first.cpp': 'void first(FooSet& s) {\n  for (auto x : s) x->run();\n}\n',
      'c_second.cpp': 'void second(FooSet& s) {\n  for (auto x : s) x->run();\n}\n',
    },
    change: { 's.hpp': 'struct FooSet {\n  std::vector<Bar*>::iterator begin() { return {}; }\n};\n' },
  };

  // CPP_SPECIALIZATION_ARGUMENTS (cppSpecializationArguments): an explicit specialization made for the call's argument.
  const specializationArguments: MemoCase = {
    before: {
      'ab.hpp': 'struct A {};\nstruct B {};\n',
      't.hpp': 'template <typename T> void parse() {}\n',
      's.hpp': 'template <> void parse<A>() {}\n',
      'b_first.cpp': 'void first() {\n  parse<B>();\n}\n',
      'c_second.cpp': 'void second() {\n  parse<B>();\n}\n',
    },
    change: { 's.hpp': 'template <> void parse<B>() {}\n' },
  };

  // CPP_SPECIALIZATION_OWNER_ARGUMENTS (cppSpecializationOwnerArguments): a member defined for another full specialization.
  const specializationOwnerArguments: MemoCase = {
    before: {
      'ab.hpp': 'struct A {};\nstruct B {};\n',
      't.hpp': 'template <typename T> struct Fmt {\n  static void format();\n};\n',
      's.hpp': 'template <> void Fmt<A>::format() {}\n',
      'b_first.cpp': 'void first() {\n  Fmt<B>::format();\n}\n',
      'c_second.cpp': 'void second() {\n  Fmt<B>::format();\n}\n',
    },
    change: { 's.hpp': 'template <> void Fmt<B>::format() {}\n' },
  };

  // CPP_OVERLOAD_PARAMETERS (cppOverloadParameters): the defaults the class declaration gives out-of-line overloads.
  const overloadParameters: MemoCase = {
    before: {
      'w.hpp': 'struct W {\n  void put(int a, int b, int c);\n  void put(int a, int b = 0);\n};\n',
      'impl1.cpp': 'void W::put(int a, int b, int c) {}\n',
      'impl2.cpp': 'void W::put(int a, int b) {}\n',
      'b_first.cpp': 'void first(W* w) {\n  w->put(1);\n}\n',
      'c_second.cpp': 'void second(W* w) {\n  w->put(1);\n}\n',
    },
    change: { 'w.hpp': 'struct W {\n  void put(int a, int b = 0, int c = 0);\n  void put(int a, int b);\n};\n' },
  };

  // CPP_BASE_SPECS (cppBaseSpecifiers): a base the index doesn't link keeps a missing method possible.
  const baseSpecs: MemoCase = {
    before: {
      'o.hpp': 'struct Other {\n  void go() {}\n};\n',
      'h.hpp': 'struct Holder : public Unknown {\n};\n',
      'b_first.cpp': 'void first(Holder* h) {\n  h->go();\n}\n',
      'c_second.cpp': 'void second(Holder* h) {\n  h->go();\n}\n',
    },
    change: { 'h.hpp': 'struct Holder                  {\n};\n' },
  };

  // CPP_MEMBER_MACRO_ARGS (cppMemberMacroArguments): a member macro that may declare the called name.
  const memberMacroArguments: MemoCase = {
    before: {
      'base.hpp': 'struct Base {\n  int GetMessage() { return 0; }\n};\n',
      'd.hpp': 'int GetMessage() { return 1; }\n',
      'fx.hpp': 'struct Fixture : Base {\n  ACCESSOR(int, Message);\n};\n',
      'b_first.cpp': 'TEST_F(Fixture, First) {\n  GetMessage();\n}\n',
      'c_second.cpp': 'TEST_F(Fixture, Second) {\n  GetMessage();\n}\n',
    },
    change: { 'fx.hpp': 'struct Fixture : Base {\n  ACCESSOR(int, Mxssage);\n};\n' },
  };

  // CPP_MACRO_TYPE_NAMES (cppMacroTypeNames): a macro that declares the qualifier as a type.
  const macroTypeNames: MemoCase = {
    before: {
      'm.hpp': '#define DECL_THING using thing = Thing;\n',
      't.hpp': 'struct Thing {\n  void go() {}\n};\n',
      'b_first.cpp': 'void first() {\n  DECL_THING;\n  thing::go();\n}\n',
      'c_second.cpp': 'void second() {\n  DECL_THING;\n  thing::go();\n}\n',
    },
    change: { 'm.hpp': '#define DECL_THING using thinx = Thing;\n' },
  };

  // CPP_FILE_TYPE_NAMES (cppNamesBroughtIn): two calls in one file whose macro declares the qualifier.
  const fileTypeNames: MemoCase = {
    before: {
      'm.hpp': '#define DECL_THING using thing = Thing;\n',
      't.hpp': 'struct Thing {\n  void go() {}\n};\n',
      'b_first.cpp': 'void first() {\n  DECL_THING;\n  thing::go();\n  thing::go();\n}\n',
    },
    change: { 'm.hpp': '#define DECL_THING using thinx = Thing;\n' },
  };

  // CPP_SCOPE_NAMES (cppProjectScopeNames): a namespace macro makes the qualifier a project scope.
  const scopeNames: MemoCase = {
    before: {
      'm.hpp': '#define ZZ_OPEN namespace zz {\n',
      'o.hpp': 'struct Thing {\n  void go() {}\n};\n',
      'b_first.cpp': 'void first(zz::Thing* t) {\n  t->go();\n}\n',
      'c_second.cpp': 'void second(zz::Thing* t) {\n  t->go();\n}\n',
    },
    change: { 'm.hpp': '#define ZZ_OPEN namespace yy {\n' },
  };

  // CPP_LIBRARY_TYPES (isCppLibraryType): a name macro makes a lowercase qualified type the project's.
  const libraryTypes: MemoCase = {
    before: {
      'm.hpp': '#define lib ns\n',
      't.hpp': 'namespace ns {\nstruct thing {\n  void go() {}\n};\n}\n',
      'b_first.cpp': 'void first(lib::thing* t) {\n  t->go();\n}\n',
      'c_second.cpp': 'void second(lib::thing* t) {\n  t->go();\n}\n',
    },
    change: { 'm.hpp': '#define lix ns\n' },
  };

  // CPP_ONLY_NAMESAKES (cppFindsOnlyNamesakes): a name macro makes the class of the written name no namesake.
  const onlyNamesakes: MemoCase = {
    before: {
      'm.hpp': '#define lib ns\n',
      'l.hpp': 'namespace lib {\nstruct Other {};\n}\n',
      't.hpp': 'namespace ns {\nstruct Thing {\n  void go() {}\n};\n}\n',
      'b_first.cpp': 'void first(lib::Thing* t) {\n  t->go();\n}\n',
      'c_second.cpp': 'void second(lib::Thing* t) {\n  t->go();\n}\n',
    },
    change: { 'm.hpp': '#define lix ns\n' },
  };

  // CPP_MEMBER_OWNERS (cppMemberOwner): the class a method defined outside it belongs to appears.
  const memberOwners: MemoCase = {
    before: {
      'base.hpp': 'struct Base {\n  void helper() {}\n};\n',
      'd.hpp': 'void helper() {}\n',
      'h.hpp': 'struct Other {\n};\n',
      'b_first.cpp': 'void Holder::go2() {\n  helper();\n  helper();\n}\n',
    },
    change: { 'h.hpp': 'struct Holder : Base {\n};\n' },
  };

  // CPP_ENCLOSING_CLASSES (cppEnclosingClasses): another declaration of the caller's class appears.
  const enclosingClasses: MemoCase = {
    before: {
      'base.hpp': 'struct Base {\n  void helper() {}\n};\n',
      'd.hpp': 'void helper() {}\n',
      'h.hpp': 'struct Holder {\n  void go2();\n};\n',
      'h2.hpp': 'struct Other {\n};\n',
      'b_first.cpp': 'void Holder::go2() {\n  helper();\n  helper();\n}\n',
    },
    change: { 'h2.hpp': 'struct Holder : Base {\n};\n' },
  };

  // CPP_USING_MEMBERS (cppUsingDeclares) has no case: each reader asks for the
  // class's supertypes just before it reads its using-declarations, and a change
  // to the class's file re-resolves that reader (Job memo-a2-cpp-2: the later
  // reader lacked the header read and the sync still matched the target).
  // CPP_DELETED_FUNCTIONS is the a2 lead's case in shared-memo-deps-a2.test.ts.

  describe.runIf(process.platform === 'linux')('memoized name-matcher reads (a2 cpp)', () => {
    // CPP_DATA_MEMBERS (cppDataMemberIn): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_DATA_MEMBERS: a fixture data member's new type reaches the later fixture body", async () => {
      const run = await runMemoCase(dataMembersTestF, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, dataMembersTestF);
    }, 180_000);

    // CPP_DATA_MEMBERS (cppDataMemberIn): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_DATA_MEMBERS: a data member's new type reaches the later member access", async () => {
      const run = await runMemoCase(dataMembersChain, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, dataMembersChain);
    }, 180_000);

    // CPP_CALLERS_MEMBERS (cppCallersMember): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_CALLERS_MEMBERS: a fixture data member's new type reaches the later call in the same body", async () => {
      const run = await runMemoCase(callersMembers, cppPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): CPP_CALLERS_MEMBERS's key holds the caller (name-matcher.ts cppCallersMember); the fill reads fx.hpp, the fixture class's declaration.
      expectSecondReaderPostings(run, callersMembers, [], { memoHit: 'same-file-producer' });
    }, 180_000);

    // CPP_LOOP_ELEMENTS (cppAutoLoopElement): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_LOOP_ELEMENTS: a range's new element type reaches the later call on the loop variable", async () => {
      const run = await runMemoCase(loopElements, cppPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): CPP_LOOP_ELEMENTS's key holds the caller and the reader's file (cppAutoLoopElement); the fill reads fx.hpp, where the range's type is declared.
      expectSecondReaderPostings(run, loopElements, [], { memoHit: 'same-file-producer' });
    }, 180_000);

    // CPP_AUTO_LOCALS (cppAutoLocalType): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_AUTO_LOCALS: an auto local's new type reaches the later call on it", async () => {
      const run = await runMemoCase(autoLocals, cppPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): CPP_AUTO_LOCALS's key holds the caller and the reader's file (cppAutoLocalType); the fill reads fx.hpp, where the initializer's type is declared.
      expectSecondReaderPostings(run, autoLocals, [], { memoHit: 'same-file-producer' });
    }, 180_000);

    // CPP_RETURN_TYPES (cppWrittenReturnType): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_RETURN_TYPES: begin()'s new return type reaches the later range-for", async () => {
      const run = await runMemoCase(returnTypes, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, returnTypes);
    }, 180_000);

    // CPP_SPECIALIZATION_ARGUMENTS (cppSpecializationArguments): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_SPECIALIZATION_ARGUMENTS: a specialization made for the call's argument reaches the later caller", async () => {
      const run = await runMemoCase(specializationArguments, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, specializationArguments);
    }, 180_000);

    // CPP_SPECIALIZATION_OWNER_ARGUMENTS (cppSpecializationOwnerArguments): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_SPECIALIZATION_OWNER_ARGUMENTS: a member defined for the call's specialization reaches the later caller", async () => {
      const run = await runMemoCase(specializationOwnerArguments, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, specializationOwnerArguments);
    }, 180_000);

    // CPP_OVERLOAD_PARAMETERS (cppOverloadParameters): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_OVERLOAD_PARAMETERS: moved parameter defaults reach the later caller", async () => {
      const run = await runMemoCase(overloadParameters, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, overloadParameters);
    }, 180_000);

    // CPP_BASE_SPECS (cppBaseSpecifiers): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_BASE_SPECS: a dropped unlinked base reaches the later caller", async () => {
      const run = await runMemoCase(baseSpecs, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, baseSpecs);
    }, 180_000);

    // CPP_MEMBER_MACRO_ARGS (cppMemberMacroArguments): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_MEMBER_MACRO_ARGS: a member macro that no longer declares the name reaches the later caller", async () => {
      const run = await runMemoCase(memberMacroArguments, cppPasses);
      expectKeyedTargetParity(run);
      // The filler (b_first.cpp) posts ('scope','project') outside any memo hit (the base's memo record
      // shows no hit without stored reads), from one of the catch-all sites outside c1's files; the
      // control Job runs this test with them removed.
      expectSecondReaderPostings(run, memberMacroArguments, [], { resolverScopeProject: 'c2' });
    }, 180_000);

    // CPP_MACRO_TYPE_NAMES (cppMacroTypeNames): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_MACRO_TYPE_NAMES: a macro that no longer declares the qualifier reaches the later file", async () => {
      const run = await runMemoCase(macroTypeNames, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, macroTypeNames);
    }, 180_000);

    // CPP_FILE_TYPE_NAMES (cppNamesBroughtIn): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_FILE_TYPE_NAMES: a macro that no longer declares the qualifier reaches the later call in the same file", async () => {
      const run = await runMemoCase(fileTypeNames, cppPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): CPP_FILE_TYPE_NAMES's key holds the reader's file (cppNamesBroughtIn); the fill reads m.hpp through cppMacroTypeNames.
      expectSecondReaderPostings(run, fileTypeNames, [], { memoHit: 'same-file-producer' });
    }, 180_000);

    // CPP_SCOPE_NAMES (cppProjectScopeNames): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_SCOPE_NAMES: a namespace macro that no longer opens the qualifier reaches the later caller", async () => {
      // Green only with group c's cpp-namespaces.ts memos (CPP_NS_MACROS, CPP_NS_ALIASES) routed too.
      const run = await runMemoCase(scopeNames, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, scopeNames);
    }, 180_000);

    // CPP_LIBRARY_TYPES (isCppLibraryType): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_LIBRARY_TYPES: a removed name macro makes the lowercase type a library one for the later caller", async () => {
      const run = await runMemoCase(libraryTypes, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, libraryTypes);
    }, 180_000);

    // CPP_ONLY_NAMESAKES (cppFindsOnlyNamesakes): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_ONLY_NAMESAKES: a removed name macro leaves only namesakes for the later caller", async () => {
      // Green only with group c's cpp-namespaces.ts memos (CPP_NS_MACROS, CPP_NS_ALIASES) routed too.
      const run = await runMemoCase(onlyNamesakes, cppPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, onlyNamesakes);
    }, 180_000);

    // CPP_MEMBER_OWNERS (cppMemberOwner): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_MEMBER_OWNERS: a new class of the caller reaches the later call in the same body", async () => {
      const run = await runMemoCase(memberOwners, cppPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): CPP_MEMBER_OWNERS's key holds the caller (cppMemberOwner); the fill reads h.hpp through
      // cppClassDecls, which posts ('qualified', 'Holder'). The filler posts ('scope','project') outside any memo hit, from
      // the default branch of dependency-reads.ts (c2's file); the control Job runs this test with it removed.
      expectSecondReaderPostings(run, memberOwners, [['qualified', 'Holder']], { memoHit: 'same-file-producer', resolverScopeProject: 'c2' });
    }, 180_000);

    // CPP_ENCLOSING_CLASSES (cppEnclosingClasses): the later reader only hits the memo the earlier one filled.
    test("C++ CPP_ENCLOSING_CLASSES: a new declaration of the caller's class reaches the later call in the same body", async () => {
      const run = await runMemoCase(enclosingClasses, cppPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): CPP_ENCLOSING_CLASSES's key holds the caller and its class (cppEnclosingClasses); the fill
      // reads h2.hpp through cppClassDecls, which posts ('qualified', 'Holder'). The filler posts ('scope','project') outside
      // any memo hit, from the default branch of dependency-reads.ts (c2's file); the control Job runs this test with it removed.
      expectSecondReaderPostings(run, enclosingClasses, [['qualified', 'Holder']], { memoHit: 'same-file-producer', resolverScopeProject: 'c2' });
    }, 180_000);
  });
}

// --- part jsa ---
{
  // Ruling 190, group a2, part jsa (src/resolution/name-matcher.ts 23848-23882,
  // 25100-25627, 26175-29106): every reader of a memoized answer posts the reads
  // that answer came from, not only the reader that filled the memo.
  //
  // TS/JS call references in a shared base build each resolve through their own
  // reference-witness view (ReferenceResolver.resolveWitnessed), so a memo keyed
  // by the context is filled once per reference there. A project with Jest or
  // Vitest manual mocks resolves its production references through one mock-free
  // view instead (mocklessContextFor, `exactReason = 'manual mock view'`), where
  // every reference shares the memo. The JS cases below carry one manual mock,
  // which declares nothing the readers use, to reach that view.
  const manualMock = { '__mocks__/mocked.ts': 'export function mockedOnly() {}\n' };

  // A JS chain: make() returns mid(), mid() returns build() or craft(), whose
  // written return types say Alpha or Bravo. The change edits mid.ts only: the
  // returned call, and an unused export renamed so mid.ts's node rows change.
  const chain = {
    ...manualMock,
    'alpha.ts': 'export class Alpha {\n  run() {}\n  stop() {}\n}\n',
    'bravo.ts': 'export class Bravo {\n  run() {}\n  stop() {}\n}\n',
    'builder.ts': "import { Alpha } from './alpha';\nimport { Bravo } from './bravo';\nexport function build(): Alpha { return new Alpha(); }\nexport function craft(): Bravo { return new Bravo(); }\n",
    'mid.ts': "import { build, craft } from './builder';\nexport const unusedA = 1;\nexport function mid() {\n  return build();\n}\n",
    'factory.ts': "import { mid } from './mid';\nexport function make() {\n  return mid();\n}\n",
  };
  const chainChange = { 'mid.ts': "import { build, craft } from './builder';\nexport const unusedB = 1;\nexport function mid() {\n  return craft();\n}\n" };

  // JS_SCOPE_READS `elsewhere` (jsReceiverReadElsewhere): the second call on one
  // binding reads the binding's type from the per-binding memo the first filled.
  const tsElsewhere: MemoCase = {
    before: {
      ...chain,
      'b_first.ts': "import { make } from './factory';\nexport function first() {\n  const s = make();\n  s.run();\n  s.stop();\n}\n",
    },
    change: chainChange,
  };

  // TS_RETURNED_TYPES (tsReturnedType): a second file's reader takes make()'s
  // returned type from the memo the first file's reader filled.
  const tsReturned: MemoCase = {
    before: {
      ...chain,
      'b_first.ts': "import { make } from './factory';\nexport function first() {\n  const s = make();\n  s.run();\n}\n",
      'c_second.ts': "import { make } from './factory';\nexport function second() {\n  const s = make();\n  s.stop();\n}\n",
    },
    change: chainChange,
  };

  // A type guard inherited from base.ts: `hasModel()` gains `this is ActiveEditor`.
  const guardFiles = {
    ...manualMock,
    'base.ts': "import type { ActiveEditor } from './active';\nexport class Base {\n  hasModel(): boolean { return true; }\n}\n",
    'editor.ts': "import { Base } from './base';\nexport class Editor extends Base {\n  save() {}\n  load() {}\n}\n",
    'active.ts': "import { Editor } from './editor';\nexport class ActiveEditor extends Editor {\n  save() {}\n  load() {}\n}\n",
  };
  const guardChange = { 'base.ts': "import type { ActiveEditor } from './active';\nexport class Base {\n  hasModel(): this is ActiveEditor { return true; }\n}\n" };

  // JS_GUARDED_NAMES (jsGuardedNames): one file's guarded names, with whether
  // each guard's name declares a type predicate anywhere, read once per file.
  const tsGuardedSameFile: MemoCase = {
    before: {
      ...guardFiles,
      'b_first.ts': "import { Editor } from './editor';\nexport function first(e: Editor) {\n  if (!e.hasModel()) { return; }\n  e.save();\n}\nexport function second(f: Editor) {\n  if (!f.hasModel()) { return; }\n  f.save();\n}\n",
    },
    change: guardChange,
  };

  // TS_TYPE_GUARD_NAMES (jsGuardedNames): whether a guard's name declares a type
  // predicate, read once per context for every file. The guard is a function
  // call, which runs no binding reader, so c_second.ts's `f.save()` fills
  // c_second.ts's JS_GUARDED_NAMES entry itself and only this memo is shared.
  const tsGuardNames: MemoCase = {
    before: {
      ...manualMock,
      'editor.ts': 'export class Editor {\n  save() {}\n  load() {}\n}\n',
      'active.ts': guardFiles['active.ts'],
      'guards.ts': "import type { ActiveEditor } from './active';\nimport type { Editor } from './editor';\nexport function isActive(x: Editor): boolean { return true; }\n",
      'b_first.ts': "import { Editor } from './editor';\nimport { isActive } from './guards';\nexport function first(e: Editor) {\n  if (!isActive(e)) { return; }\n  e.save();\n}\n",
      'c_second.ts': "import { Editor } from './editor';\nimport { isActive } from './guards';\nexport function second(f: Editor) {\n  if (!isActive(f)) { return; }\n  f.save();\n}\n",
    },
    change: { 'guards.ts': "import type { ActiveEditor } from './active';\nimport type { Editor } from './editor';\nexport function isActive(x: Editor): x is ActiveEditor { return true; }\n" },
  };

  // JS_SCOPE_READS `narrowed` (jsNarrowedReading): what a guard narrows a binding
  // to, read once per guard. ActiveEditor becomes a subtype of Editor, so the guard narrows.
  const tsNarrowed: MemoCase = {
    before: {
      ...manualMock,
      'base.ts': "import type { ActiveEditor } from './active';\nexport class Base {\n  hasModel(): this is ActiveEditor { return true; }\n}\n",
      'editor.ts': guardFiles['editor.ts'],
      'active.ts': "import { Editor } from './editor';\nexport const unusedA = 1;\nexport class ActiveEditor {\n  save() {}\n  load() {}\n}\n",
      'b_first.ts': "import { Editor } from './editor';\nexport function first(e: Editor) {\n  if (!e.hasModel()) { return; }\n  e.save();\n  e.load();\n}\n",
    },
    change: { 'active.ts': "import { Editor } from './editor';\nexport const unusedB = 1;\nexport class ActiveEditor extends Editor {\n  save() {}\n  load() {}\n}\n" },
  };

  // JS_SCOPE_READS `callees` (jsCallbackParameterReading): the callee a callback
  // is passed to, read once per parameter list; the barrel now re-exports another run().
  const tsCallees: MemoCase = {
    before: {
      ...manualMock,
      'a.ts': 'export class A {\n  x() {}\n}\n',
      'p.ts': 'export class P {\n  y() {}\n}\n',
      'q.ts': 'export class Q {\n  y() {}\n}\n',
      'lib1.ts': "import { A } from './a';\nimport { P } from './p';\nexport function run(cb: (a: A, b: P) => void): void {}\n",
      'lib2.ts': "import { A } from './a';\nimport { Q } from './q';\nexport function run(cb: (a: A, b: Q) => void): void {}\n",
      'barrel.ts': "export { run } from './lib1';\n",
      'b_first.ts': "import { run } from './barrel';\nexport function first() {\n  run((a, b) => {\n    a.x();\n    b.y();\n  });\n}\n",
    },
    change: { 'barrel.ts': "export { run } from './lib2';\n" },
  };

  // INFER_SCAN_STATES (inferLocalReceiverType), Pascal: the second call reads the
  // scan state the first left, whose type went through pascalPointee, which read
  // ptrs.pas. Pascal references share one context (no witness view).
  const pascalPointer: MemoCase = {
    before: {
      'widgets.pas': 'unit Widgets;\ninterface\ntype\n  TWidget = class\n    procedure Run;\n  end;\nimplementation\nprocedure TWidget.Run; begin end;\nend.\n',
      'gadgets.pas': 'unit Gadgets;\ninterface\ntype\n  TGadget = class\n    procedure Run;\n  end;\nimplementation\nprocedure TGadget.Run; begin end;\nend.\n',
      'ptrs.pas': 'unit Ptrs;\ninterface\ntype\n  PWidget = ^TWidget;\nimplementation\nend.\n',
      'b_first.pas': 'unit B_First;\ninterface\nuses Widgets, Gadgets;\nprocedure First;\nimplementation\nprocedure First;\nvar\n  P: PWidget;\nbegin\n  P.Run;\n  P.Run;\nend;\nend.\n',
    },
    change: { 'ptrs.pas': 'unit Ptrs;\ninterface\ntype\n  PWidget = ^TGadget;\nimplementation\nend.\n' },
  };

  // INFER_SCAN_STATES (inferLocalReceiverType), Python: `with log.Logger() as lg`
  // holds the instance only while the inherited `__enter__` returns self
  // (pythonPatternTypeHolds, which read logbase.py). The manual mock makes the
  // Python scope not plain, so the calls share one context.
  const pythonWith: MemoCase = {
    before: {
      ...manualMock,
      'logbase.py': 'UNUSED_A = 1\n\n\nclass Base:\n    def __enter__(self):\n        return self\n\n    def __exit__(self, *args):\n        return False\n',
      'log.py': 'from logbase import Base\n\n\nclass Logger(Base):\n    def emit(self):\n        pass\n',
      'other.py': 'class Other:\n    def emit(self):\n        pass\n',
      'b_first.py': 'import log\n\n\ndef first():\n    with log.Logger() as lg:\n        lg.emit()\n        lg.emit()\n',
    },
    change: { 'logbase.py': 'UNUSED_B = 1\n\n\nclass Base:\n    def __enter__(self):\n        return None\n\n    def __exit__(self, *args):\n        return False\n' },
  };

  // TS_IMPORTED_TYPE_FILES (tsImportedTypeFile) fills through readDependencyMemo:
  // a control that should pass. Both calls are in one file (the memo is keyed by
  // the file), and the barrel now re-exports another Store.
  const tsImportedControl: MemoCase = {
    before: {
      ...manualMock,
      'v1.ts': 'export class Store {\n  save() {}\n}\n',
      'v2.ts': 'export class Store {\n  save() {}\n}\n',
      'barrel.ts': "export { Store } from './v1';\n",
      'b_first.ts': "import { Store } from './barrel';\nexport function first(a: Store) {\n  a.save();\n}\nexport function second(b: Store) {\n  b.save();\n}\n",
    },
    change: { 'barrel.ts': "export { Store } from './v2';\n" },
  };

  describe.runIf(process.platform === 'linux')('memoized name-matcher reads (a2, jsa)', () => {
    test('JS_SCOPE_READS elsewhere: a second call on one binding reaches the changed return type', async () => {
      const run = await runMemoCase(tsElsewhere);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsElsewhere);
    }, 120_000);

    test('TS_RETURNED_TYPES: a second file reaches the changed return type', async () => {
      const run = await runMemoCase(tsReturned);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsReturned);
    }, 120_000);

    test('JS_GUARDED_NAMES: a second guard in one file reaches the new type predicate', async () => {
      const run = await runMemoCase(tsGuardedSameFile);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): JS_GUARDED_NAMES's key holds the reader's file (jsGuardedNames); the fill reads the
      // guard hasModel, which base.ts declares with the type predicate, through ('name', 'hasModel').
      expectSecondReaderPostings(run, tsGuardedSameFile, [['name', 'hasModel']], { memoHit: 'same-file-producer' });
    }, 120_000);

    test('TS_TYPE_GUARD_NAMES: a guard in a second file reaches the new type predicate', async () => {
      const run = await runMemoCase(tsGuardNames);
      expectKeyedTargetParity(run);
      // The guard's input key: guards.ts's change reaches its readers through name|isActive.
      expectSecondReaderPostings(run, tsGuardNames, [['name', 'isActive']]);
    }, 120_000);

    test('JS_SCOPE_READS narrowed: a second call after one guard reaches the new subtype', async () => {
      // No posting check here: the edges that differ include the interface-impl edges the change synthesizes in editor.ts,
      // which no reference makes. shared-memo-deps-c1-a2.test.ts has a case whose new subtype overrides nothing, with the check.
      expectKeyedTargetParity(await runMemoCase(tsNarrowed));
    }, 120_000);

    test('JS_SCOPE_READS callees: a second callback parameter reaches the re-exported callee', async () => {
      const run = await runMemoCase(tsCallees);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): JS_SCOPE_READS callees is kept per reader's file; the fill reads barrel.ts, the callee's re-export.
      expectSecondReaderPostings(run, tsCallees, [], { memoHit: 'same-file-producer' });
    }, 120_000);

    test('INFER_SCAN_STATES (Pascal): a second call reaches the changed pointer type', async () => {
      // No posting check here: the second call, on a later line, extends the scan and captures its key again, so the key
      // is filled twice. shared-memo-deps-c1-a2.test.ts has the case with both calls on one line and the posting check.
      expectKeyedTargetParity(await runMemoCase(pascalPointer));
    }, 120_000);

    test('INFER_SCAN_STATES (Python): a second call reaches the changed __enter__', async () => {
      const run = await runMemoCase(pythonWith);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, pythonWith);
    }, 120_000);

    test('control: TS_IMPORTED_TYPE_FILES replays the barrel read to the second call', async () => {
      expectKeyedTargetParity(await runMemoCase(tsImportedControl));
    }, 120_000);
  });
}

// --- part jsb ---
{
  // Ruling 190, group a2, part jsb (src/resolution/name-matcher.ts 29221-31047
  // and 36149-38052: matchMethodCallOn's JS/TS helpers and the TS field, type
  // and store readers). Every reader of a memoized answer posts the reads that
  // answer came from, not only the reader that filled the memo. Each case has
  // two readers in files other than the one the change edits; the first in
  // source order (b_first.*) fills the memo and the later one (c_second.*) only
  // reads it. The later reader's old edges never touch a node of the changed
  // file (the keyed patch refuses an unselected incident edge), so the change
  // edits text no node row holds, or the later reader was unresolved before.
  //
  // These memos are keyed by the context handed in. A TS/JS `calls` reference
  // is resolved on a witness view of its own (src/resolution/index.ts:3130-3139,
  // 3209), so two such readers never share a memo. A project with a Jest or
  // Vitest manual mock is different: every production TS/JS reference is
  // resolved on the one mock-free view (index.ts:1906-1912, 3138), and the
  // readers share it. Each case therefore holds a manual mock (`__mocks__/`).
  // Job memo-a2-jsb-1 ran the same cases without one: each later reader filled
  // the memo again, posted its reads, and the case passed.
  //
  // MODULE_DEFAULTS_STATED has no case: its readers' files import the module,
  // so a text-only change to it falls back (unselected-incident-edge) and a
  // node-row change selects the later reader (see rows-jsb.jsonl).
  const MOCK_TS = { '__mocks__/noise.ts': 'export function noise() { return 0; }\n' };
  const MOCK_JS = { '__mocks__/noise.js': 'function noise() { return 0; }\nmodule.exports = noise;\n' };

  // JS_CONSTRUCTOR_METHODS (isConstructorFunctionMethod): whether a method's
  // owner is a constructor function, read with getNodesByQualifiedName of the
  // owner. It gates the lone-method rule in matchMethodCallOn: `thing.paint()`
  // is refused while `Ctor` is a function and taken once it is a class.
  // LEXICAL_SCOPE_MEMO (lexicalScopeOf) reads the same `qualified|Ctor` for
  // the candidate first, so this case turns green when either memo posts it.
  const jsConstructorMethod: MemoCase = {
    before: {
      ...MOCK_JS,
      'lib.js': 'function Ctor() {}\nCtor.prototype.paint = function () { return 1; };\n',
      'b_first.js': 'function first(thing) {\n  return thing.paint();\n}\nmodule.exports = first;\n',
      'c_second.js': 'function second(thing) {\n  return thing.paint();\n}\nmodule.exports = second;\n',
    },
    change: { 'lib.js': 'class Ctor {}\nCtor.prototype.paint = function () { return 1; };\n' },
  };

  // REACT_LIFECYCLE_MEMO (isReactLifecycleMethod): whether a method is a React
  // class component's lifecycle method, read from the class head's text. While
  // the head reads `extends Component`, `root.render()` has no candidate; then
  // the one `render` is the guess.
  const reactLifecycle: MemoCase = {
    before: {
      ...MOCK_TS,
      'widget.ts': 'export class Widget\n  // extends Component\n{\n  render() { return 1; }\n}\n',
      'b_first.ts': 'export function first(root) {\n  return root.render();\n}\n',
      'c_second.ts': 'export function second(root) {\n  return root.render();\n}\n',
    },
    change: { 'widget.ts': 'export class Widget\n  // extends Nothing\n{\n  render() { return 1; }\n}\n' },
  };

  // TS_FIELD_DECL_MEMO (tsFieldDeclaration): a class's declaration of a field,
  // read from the class's source. Each reader's own `Widget` doesn't declare
  // `mailer`; the namesake `Widget` in widget.ts does, with a type each reader
  // imports.
  const tsFieldDecl: MemoCase = {
    before: {
      ...MOCK_TS,
      'mailer.ts': 'export class Mailer { send() { return 1; } }\n',
      'courier.ts': 'export class Courier { send() { return 2; } }\n',
      'widget.ts': 'export class Widget {\n  mailer: Mailer;\n}\n',
      'b_first.ts': "import { Mailer } from './mailer';\nimport { Courier } from './courier';\n" +
        'export class Widget {\n  run() { return this.mailer.send(); }\n}\n',
      'c_second.ts': "import { Mailer } from './mailer';\nimport { Courier } from './courier';\n" +
        'export class Widget {\n  run() { return this.mailer.send(); }\n}\n',
    },
    change: { 'widget.ts': 'export class Widget {\n  mailer: Courier;\n}\n' },
  };

  // TS_CLASS_LINES (tsClassDecl): a class's comment-stripped lines, read from its
  // file. The readers ask about two fields of the namesake `Widget`, so the
  // later reader's field misses TS_FIELD_DECL_MEMO and reads the class's lines
  // from this memo. The first reader keeps its outcome.
  const tsClassLines: MemoCase = {
    before: {
      ...MOCK_TS,
      'mailer.ts': 'export class Mailer { send() { return 1; } }\n',
      'courier.ts': 'export class Courier { send() { return 2; } }\n',
      'widget.ts': 'export class Widget {\n  mailer: Mailer;\n  courier: Mailer;\n}\n',
      'b_first.ts': "import { Mailer } from './mailer';\nimport { Courier } from './courier';\n" +
        'export class Widget {\n  run() { return this.mailer.send(); }\n}\n',
      'c_second.ts': "import { Mailer } from './mailer';\nimport { Courier } from './courier';\n" +
        'export class Widget {\n  run() { return this.courier.send(); }\n}\n',
    },
    change: { 'widget.ts': 'export class Widget {\n  mailer: Mailer;\n  courier: Courier;\n}\n' },
  };

  // TS_CREATE_INSTANCE_DECLARED (tsInjectsInstance): whether the project declares
  // a `createInstance` that returns an `InstanceType`, read from the first
  // lines of each `createInstance`. While inst.ts's does, `svc =
  // this.inst.createInstance(Foo)` types `svc` as a `Foo`. The readers call
  // inst2.ts's `createInstance`, so no old edge of theirs touches inst.ts.
  const tsCreateInstance: MemoCase = {
    before: {
      ...MOCK_TS,
      'inst.ts': 'export class Inst {\n  createInstance(ctor: Function): object {\n    // returns InstanceType<typeof ctor>\n' +
        '    return new ctor();\n  }\n}\n',
      'inst2.ts': 'export class Inst2 {\n  createInstance(ctor: Function): object { return {}; }\n}\n',
      'foo.ts': 'export class Foo { go() { return 1; } }\n',
      'b_first.ts': "import { Foo } from './foo';\nimport { Inst2 } from './inst2';\nexport class First {\n  inst: Inst2;\n" +
        '  svc = this.inst.createInstance(Foo);\n  run() { return this.svc.go(); }\n}\n',
      'c_second.ts': "import { Foo } from './foo';\nimport { Inst2 } from './inst2';\nexport class Second {\n  inst: Inst2;\n" +
        '  svc = this.inst.createInstance(Foo);\n  run() { return this.svc.go(); }\n}\n',
    },
    change: {
      'inst.ts': 'export class Inst {\n  createInstance(ctor: Function): object {\n    // returns a new instance of ctor\n' +
        '    return new ctor();\n  }\n}\n',
    },
  };

  // TS_PASS_THROUGH_WRAPPERS (tsWrapperReturnsArgument): whether a field
  // initializer's wrapper returns its argument, read from the wrapper's
  // declaration. `_register<T>(o: T): T` does; with its type parameter renamed
  // it no longer reads as one. The wrapper is the namesake `Widget`'s own: in a
  // base class, the subclass file's `extends`, import and `this._register`
  // references have old edges into the wrapper's file, and the patch falls back
  // (memo-a2-jsb-1). The later reader asks about another field of the same
  // class, so it also reads that class's lines from TS_CLASS_LINES: the case is
  // red until either memo posts its reads.
  const tsWrapper: MemoCase = {
    before: {
      ...MOCK_TS,
      'alpha.ts': 'export class Alpha { go() { return 1; } }\n',
      'widget.ts': 'export class Widget {\n  _register<T>(o: T): T { return o; }\n' +
        '  first = this._register(new Alpha());\n  second = this._register(new Alpha());\n}\n',
      'b_first.ts': "import { Alpha } from './alpha';\nexport class Widget {\n  run() { return this.first.go(); }\n}\n",
      'c_second.ts': "import { Alpha } from './alpha';\nexport class Widget {\n  run() { return this.second.go(); }\n}\n",
    },
    change: {
      'widget.ts': 'export class Widget {\n  _register<U>(o: T): T { return o; }\n' +
        '  first = this._register(new Alpha());\n  second = this._register(new Alpha());\n}\n',
    },
  };

  // TS_NAMED_CLASSES (tsNamedClass): the class a file names, followed through
  // its import (here a barrel's re-export). The later reader's class extends the
  // first reader's, so it walks to `Base` through the first reader's file.
  const tsNamedClass: MemoCase = {
    before: {
      ...MOCK_TS,
      'foo.ts': 'export class Foo { go() { return 1; } }\n',
      'bar.ts': 'export class Bar { go() { return 2; } }\n',
      'base.ts': "import { Foo } from './foo';\nexport class Base {\n  f: Foo;\n}\n",
      'base2.ts': "import { Bar } from './bar';\nexport class Base {\n  f: Bar;\n}\n",
      'barrel.ts': "export { Base } from './base';\n",
      'b_first.ts': "import { Base } from './barrel';\nexport class B extends Base {\n  run() { return this.f.go(); }\n}\n",
      'c_second.ts': "import { B } from './b_first';\nexport class C extends B {\n  run() { return this.f.go(); }\n}\n",
    },
    change: { 'barrel.ts': "export { Base } from './base2';\n" },
  };

  // TS_NAMED_TYPES (tsNamedType): the class or interface a file names, followed
  // through its import (a barrel's re-export), as tsMethodUpChain walks
  // `Thing extends Base` for `t.go()`.
  const tsNamedType: MemoCase = {
    before: {
      ...MOCK_TS,
      'base.ts': 'export class Base { go() { return 1; } }\n',
      'base2.ts': 'export class Base { go() { return 2; } }\n',
      'barrel.ts': "export { Base } from './base';\n",
      'thing.ts': "import { Base } from './barrel';\nexport class Thing extends Base {}\n",
      'b_first.ts': "import { Thing } from './thing';\nexport function first(t: Thing) {\n  return t.go();\n}\n",
      'c_second.ts': "import { Thing } from './thing';\nexport function second(t: Thing) {\n  return t.go();\n}\n",
    },
    change: { 'barrel.ts': "export { Base } from './base2';\n" },
  };

  // TS_ALIASED_TYPES (tsAliasedType): the class a type alias stands for, its
  // value's name read the way the alias's file reads it (through a barrel).
  const tsAliasedType: MemoCase = {
    before: {
      ...MOCK_TS,
      't1.ts': 'export class Target { go() { return 1; } }\n',
      't2.ts': 'export class Target { go() { return 2; } }\n',
      'barrel.ts': "export { Target } from './t1';\n",
      'alias.ts': "import { Target } from './barrel';\nexport type Alias = Target;\n",
      'b_first.ts': "import { Alias } from './alias';\nexport function first(a: Alias) {\n  return a.go();\n}\n",
      'c_second.ts': "import { Alias } from './alias';\nexport function second(a: Alias) {\n  return a.go();\n}\n",
    },
    change: { 'barrel.ts': "export { Target } from './t2';\n" },
  };

  // TS_AMBIENT_MODULE_FILES (tsOutsideTypeDeclaration): the project file that
  // declares an outside package with the type in it, read from the source of
  // each file declaring a node of the type's name (a Flow libdef in
  // flow-typed/ is one). Unresolved while no file says `declare module 'pkg'`,
  // typed once one does. The libdef is a .js file, not a declaration file, so
  // the change does not contact (ambient, declaration-files), which every
  // TS call reader posts.
  const tsAmbientModule: MemoCase = {
    before: {
      ...MOCK_TS,
      'package.json': JSON.stringify({ name: 'app', dependencies: { pkg: '^1.0.0' } }),
      'flow-typed/pkg.js': 'export class Client {\n  send() { return 1; }\n}\n\n// no module here\n',
      'b_first.ts': "import { Client } from 'pkg';\nexport function first(client: Client) {\n  return client.send();\n}\n",
      'c_second.ts': "import { Client } from 'pkg';\nexport function second(client: Client) {\n  return client.send();\n}\n",
    },
    change: { 'flow-typed/pkg.js': "export class Client {\n  send() { return 1; }\n}\n\n// declare module 'pkg'\n" },
  };

  // JS_FILE_NAMES_TYPE (jsFileNamesType): whether a file's code writes a type's
  // name, read from that file's source. A call through a property of `Api`
  // takes a method whose file names `Api`; a constructor function's method has
  // no class head to read, so only this memo reads that file's source.
  const jsFileNamesType: MemoCase = {
    before: {
      ...MOCK_TS,
      'api.ts': 'export interface Api {\n  snapshot?: () => void;\n}\n',
      'collab.ts': 'export function ApiImpl() {}\nApiImpl.prototype.snapshot = function () { return Apx; };\n',
      'b_first.ts': "import { Api } from './api';\nexport function first(api: Api) {\n  return api.snapshot();\n}\n",
      'c_second.ts': "import { Api } from './api';\nexport function second(api: Api) {\n  return api.snapshot();\n}\n",
    },
    change: { 'collab.ts': 'export function ApiImpl() {}\nApiImpl.prototype.snapshot = function () { return Api; };\n' },
  };

  describe.runIf(process.platform === 'linux')('memoized name-matcher reads (a2, part jsb)', () => {
    // JS_CONSTRUCTOR_METHODS (isConstructorFunctionMethod).
    test('JS: a constructor function made a class lets the later caller take its one method', async () => {
      const run = await runMemoCase(jsConstructorMethod);
      expectKeyedTargetParity(run);
      // lib.js's change reaches its readers through qualified|Ctor (JS_CONSTRUCTOR_METHODS's read).
      expectSecondReaderPostings(run, jsConstructorMethod, [['qualified', 'Ctor']]);
    }, 120_000);

    // REACT_LIFECYCLE_MEMO (isReactLifecycleMethod).
    test('TS: a class head that stops reading as a React component reaches the later render caller', async () => {
      const run = await runMemoCase(reactLifecycle);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, reactLifecycle);
    }, 120_000);

    // TS_FIELD_DECL_MEMO (tsFieldDeclaration).
    test("TS: a namesake class's retyped field reaches the later this-field caller", async () => {
      const run = await runMemoCase(tsFieldDecl);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsFieldDecl);
    }, 120_000);

    // TS_CLASS_LINES (tsClassDecl).
    test("TS: a namesake class's retyped second field reaches the later caller through its cached lines", async () => {
      const run = await runMemoCase(tsClassLines);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsClassLines);
    }, 120_000);

    // TS_CREATE_INSTANCE_DECLARED (tsInjectsInstance).
    test('TS: a createInstance that stops returning an InstanceType reaches the later injected-field caller', async () => {
      const run = await runMemoCase(tsCreateInstance);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsCreateInstance);
    }, 120_000);

    // TS_PASS_THROUGH_WRAPPERS (tsWrapperReturnsArgument).
    test('TS: a wrapper that stops passing its argument through reaches the later wrapped-field caller', async () => {
      const run = await runMemoCase(tsWrapper);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsWrapper);
    }, 120_000);

    // TS_NAMED_CLASSES (tsNamedClass).
    test("TS: a barrel that re-exports another base reaches the later subclass's field call", async () => {
      const run = await runMemoCase(tsNamedClass);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsNamedClass);
    }, 120_000);

    // TS_NAMED_TYPES (tsNamedType).
    test("TS: a barrel that re-exports another base reaches the later caller of the supertype's method", async () => {
      const run = await runMemoCase(tsNamedType);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsNamedType);
    }, 120_000);

    // TS_ALIASED_TYPES (tsAliasedType).
    test("TS: a barrel that re-exports another alias target reaches the later alias-typed caller", async () => {
      const run = await runMemoCase(tsAliasedType);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsAliasedType);
    }, 120_000);

    // TS_AMBIENT_MODULE_FILES (tsOutsideTypeDeclaration).
    test('TS: a Flow libdef that comes to declare the package reaches the later caller of its type', async () => {
      const run = await runMemoCase(tsAmbientModule);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, tsAmbientModule);
    }, 120_000);

    // JS_FILE_NAMES_TYPE (jsFileNamesType).
    test('TS: a file that comes to name the property type reaches the later caller through it', async () => {
      const run = await runMemoCase(jsFileNamesType);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, jsFileNamesType);
    }, 120_000);
  });
}

// --- part go ---
{
  // Ruling 190, group a2, part go (src/resolution/name-matcher.ts 31431-33460).
  // A Go `calls`, `references` or `function_ref` reference is resolved through a
  // view of its own in a base build (the witness path), so a memo keyed by that
  // view is never shared between two such readers. The memos below are shared:
  // either their readers are Go references resolved on the stable dependency
  // view (`extends`, `instantiates`), or the memo is keyed by that stable view
  // whatever reads it (the unread-file inventory, read through
  // witnessGoUnreadMethod's `base`). Each case has two readers; the first in
  // source order fills the memo and the later one only reads it.
  // GO_UNREAD_METHODS and GO_UNREAD_WITNESSES have no case: every change that
  // reaches them leaves a file over the limit (the sync throws "Missing raw
  // extraction receipt", replay-dependency-selection.ts:146, or sees no change
  // for a same-size edit) or takes the initial exact replay.

  const goMod = { 'go.mod': 'module example.com/m\n\ngo 1.22\n' };
  // Two structs that embed `type`: each embedding is an `extends` reference.
  const embedders = (type: string) => ({
    'p/b_first.go': `package p\n\ntype First struct {\n\t${type}\n}\n`,
    'p/c_second.go': `package p\n\ntype Second struct {\n\t${type}\n}\n`,
  });
  // Two calls of the method Run on a new Big: Big embeds Other, whose Run
  // answers unless a Go file of the package the index could not read declares
  // Big's own Run.
  const bigCallers = {
    'p/b_first.go': 'package p\n\nfunc first() {\n\tnew(Big).Run()\n}\n',
    'p/c_second.go': 'package p\n\nfunc second() {\n\tnew(Big).Run()\n}\n',
    'p/d_big.go': 'package p\n\ntype Big struct {\n\tOther\n}\n',
    'p/d_other.go': 'package p\n\ntype Other struct{}\n\nfunc (Other) Run() {}\n',
  };
  // A Go file that declares Big's own Run, padded with 55,000 comment lines of
  // 80 bytes: over the 4 MiB source limit, so it is stored as skipped, with no
  // nodes, and the resolver reads its method declarations from its text.
  const unreadRun = `package p\n\nfunc (Big) Run() {}\n${`// ${'x'.repeat(76)}\n`.repeat(55_000)}`;

  const buildConstraint: MemoCase = {
    before: {
      ...goMod, ...embedders('File'),
      'p/d_file_a.go': '//go:build windows\n\npackage p\n\ntype File struct{}\n',
      'p/d_file_b.go': '//go:build darwin\n\npackage p\n\ntype File struct{}\n',
    },
    // Same length: the trailing spaces are trimmed from the constraint.
    change: { 'p/d_file_a.go': '//go:build linux  \n\npackage p\n\ntype File struct{}\n' },
  };

  const buildTwins: MemoCase = {
    before: {
      ...goMod, ...embedders('File'),
      'p/d_file_a.go': '//go:build windows\n\npackage p\n\ntype File struct{}\n',
      'p/d_file_b.go': '//go:build linux\n\npackage x\n\ntype File struct{}\n',
    },
    change: { 'p/d_file_b.go': '//go:build linux\n\npackage p\n\ntype File struct{}\n' },
  };

  const packageClause: MemoCase = {
    before: { ...goMod, ...embedders('Helper'), 'p/d_help.go': 'package x\n\ntype Helper struct{}\n' },
    change: { 'p/d_help.go': 'package p\n\ntype Helper struct{}\n' },
  };

  const dotImportEmbeds: MemoCase = {
    before: {
      ...goMod,
      'q/thing.go': 'package q\n\ntype Thing struct{}\n',
      'p/c_reader.go': 'package p\n\nimport . "example.com/m/q"\n\ntype First struct {\n\tThing\n}\n\ntype Second struct {\n\tThing\n}\n',
    },
    change: { 'go.mod': 'module example.com/n\n\ngo 1.22\n' },
  };

  const dotImportLiterals: MemoCase = {
    before: {
      ...goMod,
      'q/thing.go': 'package q\n\ntype Thing struct{}\n',
      'p/c_reader.go': 'package p\n\nimport . "example.com/m/q"\n\nfunc read() {\n\t_ = Thing{}\n\t_ = Thing{}\n}\n',
    },
    change: { 'go.mod': 'module example.com/n\n\ngo 1.22\n' },
  };

  const unreadRemoved: MemoCase = {
    before: { ...goMod, ...bigCallers, 'p/e_huge.go': unreadRun },
    change: { 'p/e_huge.go': null },
  };

  describe.runIf(process.platform === 'linux')('memoized Go name-matcher reads (a2 go)', () => {
    // GO_BUILD_CONSTRAINTS (goFileConstraint), read by preferGoBuildTwin for each twin's file.
    test('Go: a build constraint that now matches Linux reaches the later embedding', async () => {
      const run = await runMemoCase(buildConstraint);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, buildConstraint);
    }, 120_000);

    // GO_BUILD_TWINS (preferGoBuildTwin), with GO_PACKAGE_CLAUSES for the twin's clause.
    test('Go: a twin that joins the package reaches the later embedding', async () => {
      const run = await runMemoCase(buildTwins);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, buildTwins);
    }, 120_000);

    // GO_PACKAGE_CLAUSES (goPackageClause), read by isGoNameVisible for the candidate's file.
    test('Go: a type whose file joins the package reaches the later embedding', async () => {
      const run = await runMemoCase(packageClause);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, packageClause);
    }, 120_000);

    // GO_DOT_IMPORTS (goDotImports), read by goDotImportedSupertype through goBareTypeDir.
    test('Go: a module rename reaches the later dot-imported embedding', async () => {
      const run = await runMemoCase(dotImportEmbeds);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): GO_DOT_IMPORTS's key holds the reader's file (goDotImports); the fill reads go.mod
      // through getGoPackageDir, which posts ('go-module-layout', '').
      expectSecondReaderPostings(run, dotImportEmbeds, [['go-module-layout', '']], { memoHit: 'same-file-producer' });
    }, 120_000);

    // GO_DOT_IMPORTS (goDotImports), read by goTypePositionTarget through goBareTypeDir.
    test('Go: a module rename reaches the later dot-imported composite literal', async () => {
      const run = await runMemoCase(dotImportLiterals);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): GO_DOT_IMPORTS's key holds the reader's file (goDotImports); the fill reads go.mod
      // through getGoPackageDir, which posts ('go-module-layout', '').
      expectSecondReaderPostings(run, dotImportLiterals, [['go-module-layout', '']], { memoHit: 'same-file-producer' });
    }, 120_000);

    // GO_UNREAD_FILES (goUnreadPackageFiles) and GO_PACKAGE_FILES (filled at name-matcher.ts:32611),
    // both keyed by the stable view: the later call hits the package's unread list, whose fill
    // read getAllFiles (`source-order|`) for the first call only.
    test('Go: an unread file removed from the package reaches the later call', async () => {
      const run = await runMemoCase(unreadRemoved);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, unreadRemoved);
    }, 300_000);
  });
}

// --- part py ---
{
  // Ruling 190, group a2, part py (src/resolution/name-matcher.ts 33461-36148):
  // every reader of a memoized Python type answer posts the reads that answer
  // came from, not only the reader that filled the memo. A plain Python call
  // (a dotted identifier, not builtin-named, no Python framework) gets a new
  // view per reference in a base build, so the memos keyed by the view are not
  // shared between such readers. The readers here share the stable dependency
  // view: calls of builtin-named methods (`reg.get()`) and chained factory calls
  // (`make().ship()`). Alpha and Beta live in different files: an edge's target
  // is printed as file:name. No synthesis pass refuses these cases.

  // PY_LOCAL_CLASS_MEMO (pythonLocalClass, key def id + local name): `reg.get()` and `reg.update()`
  // are builtin-named calls, which take the exact path on the stable dependency view
  // (src/resolution/index.ts:3127-3129), so the second hits the class the first read from
  // factory.py. The docstring edit changes the `make` row, so the refs that import and call
  // `make` are selected and the keyed patch keeps its incident edges.
  const pyLocalGet: MemoCase = {
    before: {
      'alpha.py': 'class Alpha:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'beta.py': 'class Beta:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v1)."""\n    return Alpha()\n',
      'b_first.py': 'from factory import make\n\n\ndef first():\n    reg = make()\n    reg.get()\n    reg.update()\n',
    },
    change: {
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v2)."""\n    return Beta()\n',
    },
  };

  // PY_FACTORY_MEMO (pythonFactoryType, key from file + callee): two defs bind a local from
  // `make()`; their builtin-named calls fill their own local-class entries and share the factory
  // answer read from factory.py (docstring edit as in pyLocalGet).
  const pyFactoryGet: MemoCase = {
    before: {
      'alpha.py': 'class Alpha:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'beta.py': 'class Beta:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v1)."""\n    return Alpha()\n',
      'b_first.py': 'from factory import make\n\n\ndef first():\n    reg = make()\n    reg.get()\n\n\ndef second():\n    box = make()\n    box.update()\n',
    },
    change: {
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v2)."""\n    return Beta()\n',
    },
  };

  // PY_FACTORY_MEMO (pythonFactoryType) through matchPythonFactoryChain: a `make().ship()` name
  // holds `()`, so it is no plain Python reference and shares the stable view; the second
  // chain hits the factory answer the first read from factory.py.
  const pyFactoryChain: MemoCase = {
    before: {
      'alpha.py': 'class Alpha:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'beta.py': 'class Beta:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n\n    def ship(self):\n        pass\n\n    def dock(self):\n        pass\n',
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v1)."""\n    return Alpha()\n',
      'b_first.py': 'from factory import make\n\n\ndef first():\n    make().ship()\n\n\ndef second():\n    make().dock()\n',
    },
    change: {
      'factory.py': 'from alpha import Alpha\nfrom beta import Beta\n\n\ndef make():\n    """Make a client (v2)."""\n    return Beta()\n',
    },
  };

  // PY_BASES_MEMO (pythonClassBases, key class id): `Top(Mid)`, `Mid(BaseA)` becomes `Mid(BaseB)`;
  // the second builtin-named call walks the bases of Top and Mid from the memo. The docstring
  // edit keeps the row change on Mid, which top.py's import and base refs read.
  const pyBasesGet: MemoCase = {
    before: {
      'base_a.py': 'class BaseA:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'base_b.py': 'class BaseB:\n    def get(self):\n        pass\n\n    def update(self):\n        pass\n',
      'mid.py': 'from base_a import BaseA\nfrom base_b import BaseB\n\n\nclass Mid(BaseA):\n    """Mid v1."""\n',
      'top.py': 'from mid import Mid\n\n\nclass Top(Mid):\n    pass\n',
      'b_first.py': 'from top import Top\n\n\ndef first():\n    reg = Top()\n    reg.get()\n\n\ndef second():\n    box = Top()\n    box.update()\n',
    },
    change: {
      'mid.py': 'from base_a import BaseA\nfrom base_b import BaseB\n\n\nclass Mid(BaseB):\n    """Mid v2."""\n',
    },
  };

  describe.runIf(process.platform === 'linux')('memoized python type answers (a2 py)', () => {
    test('Python: a factory change reaches a later builtin-named call on the same memoized local', async () => {
      const run = await runMemoCase(pyLocalGet);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): PY_LOCAL_CLASS_MEMO's key holds the def around the reader (pythonLocalClass); the fill reads factory.py.
      expectSecondReaderPostings(run, pyLocalGet, [], { memoHit: 'same-file-producer' });
    }, 120_000);

    test('Python: a factory change reaches a later local through the memoized factory type', async () => {
      const run = await runMemoCase(pyFactoryGet);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): PY_FACTORY_MEMO's key holds the reader's file (pythonFactoryType); the fill reads factory.py.
      expectSecondReaderPostings(run, pyFactoryGet, [], { memoHit: 'same-file-producer' });
    }, 120_000);

    test('Python: a factory change reaches a later chained call through the memoized factory type', async () => {
      const run = await runMemoCase(pyFactoryChain);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): PY_FACTORY_MEMO's key holds the reader's file (pythonFactoryType); the fill reads factory.py.
      expectSecondReaderPostings(run, pyFactoryChain, [], { memoHit: 'same-file-producer' });
    }, 120_000);

    test('Python: a changed base list reaches a later call through the memoized class bases', async () => {
      const run = await runMemoCase(pyBasesGet);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): PY_BASES_MEMO's key holds the class (pythonClassBases), and both readers are in one file (shared-memo-deps-c1-a2.test.ts has two files); the fill reads mid.py.
      expectSecondReaderPostings(run, pyBasesGet, [], { memoHit: 'same-file-producer' });
    }, 120_000);
  });
}

// --- part misc ---
{
  // Ruling 190, group a2, part misc (src/resolution/name-matcher.ts Java, C#,
  // Solidity and Pascal helpers): every reader of a memoized name-matcher answer
  // posts the reads that answer came from, not only the reader that filled the
  // memo. Each case has two readers outside the file the change edits; the first
  // in source order fills the memo and the later one only reads it. A later
  // reader's old edges never touch a node of the changed file (the keyed patch
  // refuses `unselected-incident-edge` otherwise): the change adds a file, or
  // edits one that holds none of its old targets.

  // Synthesis passes the fixture's languages gate on that refuse the keyed patch
  // (`unproved-synthesis-passes`): turned off for the whole case so the keyed
  // selection itself is what the case proves.
  // Java also turns on the React Native passes the fixture's unrelated.ts gates
  // (`unproved-synthesis-passes: rnEventEdgesList, rnXPlatEdges` in Job memo-a2-misc-1).
  const javaPasses = { disabledPasses: ['springEdges', 'rnEventEdgesList', 'rnXPlatEdges'] };
  const csharpPasses = { disabledPasses: ['mediatrEdges'] };
  const noPasses = { disabledPasses: [] as string[] };

  // JAVA_FILE_ANCESTORS (javaFileAncestors via isJavaTypeNameable): a nested type
  // of another package is nameable in a file whose class inherits its outer class.
  const javaFileAncestors: MemoCase = {
    before: {
      'pkgb/Base.java': 'package pkgb;\n\npublic class Base {\n  public static class Inner {\n    public void run() {}\n  }\n}\n',
      'pkga/Sub.java': 'package pkga;\n\npublic class Sub extends Mid {\n  Inner a;\n  Inner b;\n  void f() {\n    a.run();\n  }\n  void g() {\n    b.run();\n  }\n}\n',
    },
    change: { 'pkga/Mid.java': 'package pkga;\n\npublic class Mid extends pkgb.Base {\n}\n' },
  };

  // MEMBER_WALKS (memberTypeThroughHierarchy): an inherited field typed by the
  // declaring class's type parameter is that parameter's bound.
  const memberWalkBound: MemoCase = {
    before: {
      'app/Base.java': 'package app;\n\npublic class Base {\n}\n',
      'lib/Base.java': 'package lib;\n\npublic class Base<T extends ReaderA> {\n  protected T reader;\n}\n',
      'lib/ReaderA.java': 'package lib;\n\npublic class ReaderA {\n  public void run() {}\n}\n',
      'lib/ReaderB.java': 'package lib;\n\npublic class ReaderB {\n  public void run() {}\n}\n',
      'app/b_first.java': 'package app;\n\nclass First extends Base {\n  void f() {\n    reader.run();\n  }\n  void g() {\n    reader.run();\n  }\n}\n',
    },
    change: { 'lib/Base.java': 'package lib;\n\npublic class Base<T extends ReaderB> {\n  protected T reader;\n}\n' },
  };

  // INHERITED_METHODS (inheritedClassMethod): a class-name call reaches the
  // method a supertype's supertype declares. The base's row moves (a line above
  // it), so the `: Base` reader in Child.cs is selected through its name.
  const inheritedMethods: MemoCase = {
    before: {
      'lib/A.cs': 'public class A\n{\n  public static void Helper()\n  {\n  }\n}\n',
      'lib/B.cs': 'public class B\n{\n  public static void Helper()\n  {\n  }\n}\n',
      'lib/Base.cs': 'public class Base : A\n{\n}\n',
      'lib/Child.cs': 'public class Child : Base\n{\n}\n',
      'b_first.cs': 'public class First\n{\n  public void F()\n  {\n    Child.Helper();\n  }\n}\n',
      'c_second.cs': 'public class Second\n{\n  public void G()\n  {\n    Child.Helper();\n  }\n}\n',
    },
    change: { 'lib/Base.cs': '\npublic class Base : B\n{\n}\n' },
  };

  // DECLARED_SUPERS (declaredSupertypes): the second call names another method,
  // so it walks again from the memoized supertypes of Child.
  const declaredSupers: MemoCase = {
    before: {
      'lib/A.cs': 'public class A\n{\n  public static void Helper()\n  {\n  }\n  public static void Other()\n  {\n  }\n}\n',
      'lib/B.cs': 'public class B\n{\n  public static void Helper()\n  {\n  }\n  public static void Other()\n  {\n  }\n}\n',
      'lib/Child.cs': 'public class Child : A\n{\n}\n',
      'b_first.cs': 'public class First\n{\n  public void F()\n  {\n    Child.Helper();\n  }\n}\n',
      'c_second.cs': 'public class Second\n{\n  public void G()\n  {\n    Child.Other();\n  }\n}\n',
    },
    change: { 'lib/Child.cs': 'public class Child : B\n{\n}\n' },
  };

  // SOLIDITY_SUPERS (soliditySupertypesOf via isSolidityMemberInScope): a bare
  // call reaches the function of a contract the hierarchy inherits. Mid's row
  // moves, so the `is Mid` readers are selected through its name.
  const soliditySupersEdited: MemoCase = {
    before: {
      'base_a.sol': 'contract A {\n  function foo() public {}\n}\n',
      'base_b.sol': 'contract B {\n  function foo() public {}\n}\n',
      'mid.sol': 'contract Mid is A {\n}\n',
      'b_first.sol': 'contract S1 is Mid {\n  function f() public {\n    foo();\n  }\n}\n',
      'c_second.sol': 'contract S2 is Mid {\n  function g() public {\n    foo();\n  }\n}\n',
    },
    change: { 'mid.sol': '\ncontract Mid is B {\n}\n' },
  };

  // SOLIDITY_SUPERS (soliditySupertypesOf): the inherited contract is added.
  const soliditySupersAdded: MemoCase = {
    before: {
      'base_a.sol': 'contract A {\n  function foo() public {}\n}\n',
      'z.sol': 'contract Z {\n  function foo() public {}\n}\n',
      'b_first.sol': 'contract S1 is Mid {\n  function f() public {\n    foo();\n  }\n}\n',
      'c_second.sol': 'contract S2 is Mid {\n  function g() public {\n    foo();\n  }\n}\n',
    },
    change: { 'mid.sol': 'contract Mid is A {\n}\n' },
  };

  const csharpCallers = {
    'b_first.cs': 'public class First\n{\n  public void F(Mailer m)\n  {\n    m.Shout();\n  }\n}\n',
    'c_second.cs': 'public class Second\n{\n  public void G(Mailer m)\n  {\n    m.Shout();\n  }\n}\n',
    'lib/Decoy.cs': 'public class Decoy\n{\n  public void Shout()\n  {\n  }\n}\n',
  };

  // CSHARP_FILE_BASENAMES (csharpFileBasenames via matchCsharpExtensionCall): a
  // `.cs` file named after the receiver's type stops the extension match.
  const csharpFileBasenames: MemoCase = {
    before: {
      ...csharpCallers,
      'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(this Mailer m)\n  {\n  }\n}\n',
    },
    change: { 'lib/Mailer.cs': 'public class Unrelated\n{\n}\n' },
  };

  // CSHARP_EXTENSION_METHODS (isCsharpExtensionMethod): the method becomes an
  // extension method. Its node row keeps its lines (the braces end it).
  const csharpExtensionMethods: MemoCase = {
    before: {
      ...csharpCallers,
      'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(Mailer m)\n  {\n  }\n}\n',
    },
    change: { 'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(this Mailer m)\n  {\n  }\n}\n' },
  };

  // CSHARP_PARAMETERS (csharpParameters): the extension's second parameter gets a default.
  const csharpParameters: MemoCase = {
    before: {
      ...csharpCallers,
      'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(this Mailer m, int times)\n  {\n  }\n}\n',
    },
    change: { 'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(this Mailer m, int times = 1)\n  {\n  }\n}\n' },
  };

  // CSHARP_EXTENSION_THIS (csharpExtensionThisType): the `this` parameter takes the receiver's type.
  const csharpExtensionThis: MemoCase = {
    before: {
      ...csharpCallers,
      'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(this Other m)\n  {\n  }\n}\n',
    },
    change: { 'lib/Ext.cs': 'public static class Ext\n{\n  public static void Shout(this Mailer m)\n  {\n  }\n}\n' },
  };

  // PASCAL_POINTEES (pascalPointee): a pointer type stands for another class.
  // PFoo's row moves, so the readers that name PFoo are selected through it.
  const pascalPointees: MemoCase = {
    before: {
      'utypes.pas': 'unit UTypes;\ninterface\nuses UFoo, UBar;\ntype\n  PFoo = ^TFoo;\nimplementation\nend.\n',
      'ufoo.pas': 'unit UFoo;\ninterface\ntype\n  TFoo = class\n    procedure Run(N: Integer);\n  end;\nimplementation\nprocedure TFoo.Run(N: Integer); begin end;\nend.\n',
      'ubar.pas': 'unit UBar;\ninterface\ntype\n  TBar = class\n    procedure Run(N: Integer);\n  end;\nimplementation\nprocedure TBar.Run(N: Integer); begin end;\nend.\n',
      'b_first.pas': 'unit BFirst;\ninterface\nuses UTypes, UFoo, UBar;\nprocedure First(q: PFoo);\nimplementation\nprocedure First(q: PFoo);\nbegin\n  q.Run(2);\nend;\nend.\n',
      'c_second.pas': 'unit CSecond;\ninterface\nuses UTypes, UFoo, UBar;\nprocedure Second(q: PFoo);\nimplementation\nprocedure Second(q: PFoo);\nbegin\n  q.Run(2);\nend;\nend.\n',
    },
    change: { 'utypes.pas': 'unit UTypes;\ninterface\nuses UFoo, UBar;\ntype\n\n  PFoo = ^TBar;\nimplementation\nend.\n' },
  };

  describe.runIf(process.platform === 'linux')('memoized name-matcher reads (a2, misc)', () => {
    // JAVA_FILE_ANCESTORS (javaFileAncestors): ancestors of a file's classes, memoized per file.
    test('Java: an added supertype makes another package\'s nested type nameable for the later call', async () => {
      // Green only with group a1's JAVA_ANCESTORS (javaAncestorNames) routed too.
      const run = await runMemoCase(javaFileAncestors, javaPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): JAVA_FILE_ANCESTORS's key holds the reader's file (javaFileAncestors); the fill finds
      // the added pkga/Mid.java through ('name', 'Mid').
      expectSecondReaderPostings(run, javaFileAncestors, [['name', 'Mid']], { memoHit: 'same-file-producer' });
    }, 120_000);

    // MEMBER_WALKS (memberTypeThroughHierarchy): bound of an inherited field's type parameter.
    test('Java: a changed bound of an inherited field reaches the later call in the class', async () => {
      const run = await runMemoCase(memberWalkBound, javaPasses);
      expectKeyedTargetParity(run);
      // Same-file producers (H1b): MEMBER_WALKS's key holds the class around the reader (memberTypeThroughHierarchy); the fill reads lib/Base.java.
      expectSecondReaderPostings(run, memberWalkBound, [], { memoHit: 'same-file-producer' });
    }, 120_000);

    // INHERITED_METHODS (inheritedClassMethod): a supertype's supertype changed.
    test('C#: a class-name call reaches the method of a changed grandparent for the later caller', async () => {
      const run = await runMemoCase(inheritedMethods, csharpPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, inheritedMethods);
    }, 120_000);

    // DECLARED_SUPERS (declaredSupertypes): Child's own head changed.
    test('C#: a changed supertype list reaches the later class-name call of another method', async () => {
      const run = await runMemoCase(declaredSupers, csharpPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, declaredSupers);
    }, 120_000);

    // SOLIDITY_SUPERS (soliditySupertypesOf): Mid's `is` list changed.
    test('Solidity: a changed inherited contract reaches the later bare call', async () => {
      const run = await runMemoCase(soliditySupersEdited, noPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, soliditySupersEdited);
    }, 120_000);

    // SOLIDITY_SUPERS (soliditySupertypesOf): Mid added.
    test('Solidity: an added inherited contract reaches the later bare call', async () => {
      const run = await runMemoCase(soliditySupersAdded, noPasses);
      expectKeyedTargetParity(run);
      // The added mid.sol reaches its readers through name|Mid (the memo stored the empty read).
      expectSecondReaderPostings(run, soliditySupersAdded, [['name', 'Mid']]);
    }, 120_000);

    // CSHARP_FILE_BASENAMES (csharpFileBasenames): getAllFiles, memoized per context.
    test('C#: an added file named after the receiver type reaches the later extension call', async () => {
      const run = await runMemoCase(csharpFileBasenames, csharpPasses);
      expectKeyedTargetParity(run);
      // The added lib/Mailer.cs reaches its readers through the file list (source-order|, getAllFiles).
      expectSecondReaderPostings(run, csharpFileBasenames, [['source-order', '']]);
    }, 120_000);

    // CSHARP_EXTENSION_METHODS (isCsharpExtensionMethod).
    test('C#: a method made an extension method reaches the later call', async () => {
      const run = await runMemoCase(csharpExtensionMethods, csharpPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, csharpExtensionMethods);
    }, 120_000);

    // CSHARP_PARAMETERS (csharpParameters).
    test('C#: an extension parameter given a default reaches the later call', async () => {
      const run = await runMemoCase(csharpParameters, csharpPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, csharpParameters);
    }, 120_000);

    // CSHARP_EXTENSION_THIS (csharpExtensionThisType).
    test('C#: an extension `this` type changed to the receiver type reaches the later call', async () => {
      const run = await runMemoCase(csharpExtensionThis, csharpPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, csharpExtensionThis);
    }, 120_000);

    // PASCAL_POINTEES (pascalPointee).
    test('Pascal: a pointer type retargeted to another class reaches the later call', async () => {
      const run = await runMemoCase(pascalPointees, noPasses);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, pascalPointees);
    }, 120_000);
  });
}
