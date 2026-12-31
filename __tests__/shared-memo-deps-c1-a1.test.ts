import { describe, test } from 'vitest';
import {
  expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase,
  type MemoCase, type MemoCaseOptions, type PostingKey,
} from './shared-memo-fixture';

// Ruling 190, PR c1 group a1 (src/resolution/name-matcher.ts lines 1-19750),
// rows the group a1 file has no case for.
//
// Same-file memos (`sameFile`): keyed by the reader's own file (or narrower),
// but the fill reads other files, so plan 1.6 case 3 does not hold and the
// route is needed. Two readers in one file share the entry, the first fills
// it, the change edits a file only the fill read, and the later reader's
// outcome changes. The posting check takes the filler in the reader's own file
// (memoHit 'same-file-producer'); a hit by the filler itself still fails.
//
// Cross-reader memos (no `sameFile`): keyed by a candidate or its directory,
// with two readers in two files, as in the group a1 file.
//
// Without the route the later reader posts nothing for the changed file, the
// keyed patch does not select it, and the published graph keeps its old answer.
interface C1A1Case {
  memos: string;
  spec: MemoCase;
  /** The filling reader alone. */
  control: MemoCase;
  /** Same-file memos only: the key holds the reader's own file, and the file the fill reads. */
  sameFile?: string;
  options?: MemoCaseOptions;
  inputKeys?: ReadonlyArray<PostingKey>;
  /** The c2 site the readers' ('scope','project') comes from (see the a1 file). */
  catchAllC2?: string;
}

const scalaOwner = { 'Owner.scala': 'class Owner {\n  def helper(): Unit = ()\n}\n' };
const scalaFirst = 'package util\n\nclass First {\n  def run(): Unit = helper()\n}\n';
const csharpFirst = 'public class First\n{\n    public void Run() { var w = new Widget(); }\n}\n';
const widget = 'namespace Foo.Bar\n{\n    public class Widget { }\n}\n';
const csharpProjects = 'csharpProjectUsings and csharpProjectStaticUsings read context.readCSharpProjectFiles, which the view does not observe (dependency-reads.ts:113 default:)';
const cppIncluders = 'cppIncluders reads context.getCppIncludeNodes (cpp-includers.ts:89), which the view does not observe (dependency-reads.ts:113 default:)';
const cppLib = (a: string, b: string) => `namespace {\nvoid lead() { int k = ${a}; }\n}\nvoid helper() {}\nvoid tail() { int m = ${b}; {\n}\n}\n`;
const kotlinFirst = 'fun first() {\n    single {\n        setup()\n    }\n}\n';
const kotlinBase = {
  'Module.kt': 'class Module {\n    fun setup() {}\n}\n',
  'Dsl.kt': 'fun single(definition: Def) {}\n',
  'Alias.kt': 'typealias Def /* = Module.() -> Unit */ = () -> Unit\n',
};
const kotlinChange = { 'Alias.kt': 'typealias Def /* = Holder.() -> Unit */ = () -> Unit\n' };

const cppIncludeDirs = `${cppIncluders}; searchCppIncludeDirs reads context.getCppIncludeDirs (import-resolver.ts:2297), likewise`;
const cargoCrates = 'getCargoWorkspaceCrateMap reads context.getCargoCrates (frameworks/cargo-workspace.ts:247), which the view does not observe (dependency-reads.ts:113 default:)';
const cargoFramework = `${cargoCrates}; the Rust framework resolver (resolution/index.ts:2377)`;
const rustPasses = ['tauriEdges'];
const rustImpls = { 'src/impl_one.rs': 'pub fn helper1() {}\n', 'src/impl_two.rs': 'pub fn helper1() {}\n' };
const rustFacade = (target: string) => `wrap! {\n    pub use crate::${target}::helper1;\n}\n`;
const rustFacadeLib = 'mod a_both;\nmod facade;\nmod impl_one;\nmod impl_two;\n';
const rustPathLib = (target: string) => `mod a_both;\n#[path = "${target}.rs"]\nmod util;\n`;
const rustMaker = (value: string) =>
  `pub struct Maker;\nimpl Maker {\n    pub fn make(&self) -> ${value} {\n        ${value}\n    }\n}\npub struct ${value};\nimpl ${value} {\n    pub fn run(&self) {}\n}\n`;
const pyFixture = (cls: string) =>
  `import pytest\nfrom click.testing import CliRunner\nfrom app.cli import AlembicGroup\n\n\n@pytest.fixture\ndef runner():\n    return ${cls}()\n`;
const pyCli = 'class AlembicGroup:\n    def invoke(self, ctx):\n        return ctx\n';
const flask = 'requirements.txt names flask, so Python calls share the dependency view (index.ts:3127-3131), and the Python framework resolver posts it for every Python reference (resolution/index.ts:2377)';
const rustDep = (section: string) => `[${section}]\nname = "dep"\nversion = "0.1.0"\n`;
const rustRoot = (name: string, deps = '\n[dependencies]\nreqwest = "0.11"\n') => `[package]\nname = "${name}"\nversion = "0.1.0"\n${deps}`;
const rustLocalResp = (type: string, method: string) =>
  `pub struct ${type};\nimpl ${type} {\n    pub fn ${method}(&self) -> bool {\n        true\n    }\n}\n`;
const rustCall = (fn: string, method: string) => `use reqwest::Response;\n\npub fn ${fn}(resp: Response) {\n    resp.status().${method}();\n}\n`;
const cppStem = (header: string) => `#include "${header}"\nvoid helper() {}\n`;
const jsMock = 'export function readFile() {}\n';
const rustOwner = (head: string) => `${head} Owner {\n    fn status(&self) -> u8 {\n        0\n    }\n}\n`;
const jsApp = (marker: string) =>
  `// ${marker}\nvar App = {\n  init: function () { return 1; },\n};\nvar Lib = {\n  run: function () { return 2; },\n};\n`;

const cases: Record<string, C1A1Case> = {
  // SCALA_IMPORTED_SUPERS (scalaImportedSupertypes) is keyed by the reader's file; its fill reads
  // scalaPackageObjects (every `package object X extends Y`, raw source) and scalaSupertypesOf.
  // Reader 1 (First.run) fills the a_both.scala entry; reader 2 (Second.run) hits it. The change edits
  // the comment line in Notes.scala. Parent: both helper() -> Owner::helper. Target: both unresolved.
  'SCALA_IMPORTED_SUPERS (scalaImportedSupertypes)': {
    memos: 'SCALA_IMPORTED_SUPERS (a_both.scala); its fill reads SCALA_PACKAGE_OBJECTS',
    spec: {
      before: {
        ...scalaOwner,
        'Notes.scala': 'object Notes {\n}\n// package object util extends Owner\n',
        'a_both.scala': `${scalaFirst}\nclass Second {\n  def run(): Unit = helper()\n}\n`,
      },
      change: { 'Notes.scala': 'object Notes {\n}\n// package object util extends Other\n' },
    },
    control: {
      before: { ...scalaOwner, 'Notes.scala': 'object Notes {\n}\n// package object util extends Owner\n', 'a_both.scala': scalaFirst },
      change: { 'Notes.scala': 'object Notes {\n}\n// package object util extends Other\n' },
    },
    sameFile: 'key holds a_both.scala; the fill reads Notes.scala (SCALA_PACKAGE_OBJECTS)',
  },
  // CSHARP_NAMESPACE_SCOPES (csharpNamespaceScope) is an input memo keyed by the reader's file; its fill
  // reads CSHARP_PROJECT_USINGS and, outside any project, CSHARP_GLOBAL_USINGS (every file's `global using`).
  // The input memo replays only input operations. Reader 1 (First.Run) fills the a_both.cs entry; reader 2
  // (Second.Run) hits it. The change names another namespace in GlobalUsings.cs.
  'CSHARP_NAMESPACE_SCOPES (csharpNamespaceScope, input memo)': {
    memos: 'CSHARP_NAMESPACE_SCOPES (a_both.cs); its fill reads CSHARP_PROJECT_USINGS and CSHARP_GLOBAL_USINGS',
    spec: {
      before: {
        'GlobalUsings.cs': 'global using Foo.Bar;\n',
        'Lib/Widget.cs': widget,
        'a_both.cs': `${csharpFirst}public class Second\n{\n    public void Run() { var w = new Widget(); }\n}\n`,
      },
      change: { 'GlobalUsings.cs': 'global using Foo.Baz;\n' },
    },
    control: {
      before: { 'GlobalUsings.cs': 'global using Foo.Bar;\n', 'Lib/Widget.cs': widget, 'a_both.cs': csharpFirst },
      change: { 'GlobalUsings.cs': 'global using Foo.Baz;\n' },
    },
    sameFile: 'key holds a_both.cs; the fill reads GlobalUsings.cs (CSHARP_GLOBAL_USINGS)',
    options: { disabledPasses: ['mediatrEdges'] },
    catchAllC2: csharpProjects,
  },
  // CPP_UNIT_LOCAL (isCppTranslationUnitLocal, cppFileMemo) is keyed by the reader's file, then the
  // candidate; its fill reads the candidate's file (cppUnnamedNamespaceSpans) and its includers.
  // Reader 1 (first) fills the a_both.cpp entry for lib.cpp:helper; reader 2 (second) hits it. The
  // change is the CPP_UNNAMED_NAMESPACES one: inside function bodies of lib.cpp, same length.
  // Parent: helper is TU-local, both unresolved. Target: both reach lib.cpp:helper.
  'CPP_UNIT_LOCAL (isCppTranslationUnitLocal)': {
    memos: 'CPP_UNIT_LOCAL (a_both.cpp, lib.cpp:helper); its fill reads CPP_UNNAMED_NAMESPACES of lib.cpp',
    spec: {
      before: { 'lib.cpp': cppLib("1'0", "2'0"), 'a_both.cpp': 'void first() { helper(); }\nvoid second() { helper(); }\n' },
      change: { 'lib.cpp': cppLib('100', '200') },
    },
    control: {
      before: { 'lib.cpp': cppLib("1'0", "2'0"), 'a_both.cpp': 'void first() { helper(); }\n' },
      change: { 'lib.cpp': cppLib('100', '200') },
    },
    sameFile: 'key holds a_both.cpp; the fill reads lib.cpp (CPP_UNNAMED_NAMESPACES)',
    options: { disabledPasses: ['cppEdges', 'cppTemplateEdges'] },
    catchAllC2: cppIncluders,
  },
  // KOTLIN_FRAMES (kotlinBraceFrames) is keyed by the reader's file; its fill asks kotlinLambdaReceiver,
  // which reads Dsl.kt and the typealias line of Alias.kt raw. Reader 1 (first) fills the a_both.kt
  // entry; reader 2 (second) hits it. The change edits the comment in Alias.kt.
  // Parent: both setup() -> Module::setup. Target: both unresolved.
  'KOTLIN_FRAMES (kotlinBraceFrames)': {
    memos: 'KOTLIN_FRAMES (a_both.kt); its fill reads KOTLIN_LAMBDA_RECEIVERS',
    spec: { before: { ...kotlinBase, 'a_both.kt': `${kotlinFirst}\nfun second() {\n    single {\n        setup()\n    }\n}\n` }, change: kotlinChange },
    control: { before: { ...kotlinBase, 'a_both.kt': kotlinFirst }, change: kotlinChange },
    sameFile: 'key holds a_both.kt; the fill reads Alias.kt (KOTLIN_LAMBDA_RECEIVERS)',
    options: { disabledPasses: ['closureCollEdges', 'kotlinExpectActual', 'rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // CPP_IN_UNIT (isInCppTranslationUnit 2820-2824, through cppFileMemo) is keyed by the reader's file, then the
  // candidate. Its fill (cppCandidateInUnit) reads cppSameStemHeaders of the candidate's file: the header named like
  // sub/lib.cpp that sub/lib.cpp includes. Reader 1 (first) fills the entry for sub/lib.cpp:helper; reader 2 (second)
  // hits it. The change fixes the include name in sub/lib.cpp (a new file instead was an exact replay, Job c1-a1c-it1).
  // Parent: no candidate is in the unit, both stay, and the nearer other.cpp:helper wins. Target: sub/lib.cpp:helper
  // is in the unit (a_both.cpp includes sub/lib.h), so both readers reach it (the edge into the edited file appears).
  'CPP_IN_UNIT (isInCppTranslationUnit, cppFileMemo)': {
    memos: 'CPP_IN_UNIT (a_both.cpp, sub/lib.cpp:helper); its fill reads CPP_STEM_HEADERS of sub/lib.cpp; also CPP_UNIT_LOCAL, CPP_INCLUDE_LINES of sub/lib.cpp',
    spec: {
      before: { 'sub/lib.cpp': cppStem('lib.hx'), 'sub/lib.h': '// lib\n', 'other.cpp': 'void helper() {}\n',
        'a_both.cpp': '#include "sub/lib.h"\nvoid first() { helper(); }\nvoid second() { helper(); }\n' },
      change: { 'sub/lib.cpp': cppStem('lib.h') },
    },
    control: {
      before: { 'sub/lib.cpp': cppStem('lib.hx'), 'sub/lib.h': '// lib\n', 'other.cpp': 'void helper() {}\n',
        'a_both.cpp': '#include "sub/lib.h"\nvoid first() { helper(); }\n' },
      change: { 'sub/lib.cpp': cppStem('lib.h') },
    },
    sameFile: 'key holds a_both.cpp; the fill reads sub/lib.cpp (CPP_STEM_HEADERS)',
    options: { disabledPasses: ['cppEdges', 'cppTemplateEdges'] },
    catchAllC2: cppIncludeDirs,
  },
  // RUST_USE_ITEMS (rustUseItems 12448-12459) is keyed by the reader's file and the name. The `use` that binds helper1
  // is in zz()'s body, so no `use` is visible at the readers (rustVisibleUse) and rustUseItemsAt (12520) asks it; the
  // name filter drops a candidate not in its ids (12724). Its fill walks crate::facade through RUST_USES of
  // src/facade.rs. Reader 1 (first) fills it, reader 2 (second) hits it. The `use` in facade.rs sits in a macro body,
  // so the change edits no node. Parent: both readers -> src/impl_one.rs helper1; target: -> src/impl_two.rs helper1.
  'RUST_USE_ITEMS (rustUseItems)': {
    memos: 'RUST_USE_ITEMS (src/a_both.rs, helper1); its fill reads RUST_USES of src/facade.rs',
    spec: {
      before: {
        'src/lib.rs': rustFacadeLib, 'src/facade.rs': rustFacade('impl_one'), ...rustImpls,
        'src/a_both.rs': 'pub fn zz() {\n    use crate::facade::helper1;\n}\n\npub fn first() {\n    helper1();\n}\n\npub fn second() {\n    helper1();\n}\n',
      },
      change: { 'src/facade.rs': rustFacade('impl_two') },
    },
    control: {
      before: {
        'src/lib.rs': rustFacadeLib, 'src/facade.rs': rustFacade('impl_one'), ...rustImpls,
        'src/a_both.rs': 'pub fn zz() {\n    use crate::facade::helper1;\n}\n\npub fn first() {\n    helper1();\n}\n',
      },
      change: { 'src/facade.rs': rustFacade('impl_two') },
    },
    sameFile: 'key holds src/a_both.rs; the fill reads src/facade.rs (RUST_USES)',
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoCrates,
  },
  // RUST_VISIBLE_ITEMS (rustUseItemsAt 12518-12530) is keyed by the reader's file, the name, the block and the `use`.
  // Both `pick()` calls are in one body under one `use ... as pick`, so they share the entry (matchRustUseBoundName
  // 12871). Its fill walks crate::facade through RUST_USES of src/facade.rs. Reader 1 (line 3) fills it, reader 2
  // (line 4) hits it. Parent: both -> src/impl_one.rs helper1; target: -> src/impl_two.rs helper1.
  'RUST_VISIBLE_ITEMS (rustUseItemsAt)': {
    memos: 'RUST_VISIBLE_ITEMS (src/a_both.rs, pick, both() body); its fill reads RUST_USES of src/facade.rs',
    spec: {
      before: {
        'src/lib.rs': rustFacadeLib, 'src/facade.rs': rustFacade('impl_one'), ...rustImpls,
        'src/a_both.rs': 'pub fn both() {\n    use crate::facade::helper1 as pick;\n    pick();\n    pick();\n}\n',
      },
      change: { 'src/facade.rs': rustFacade('impl_two') },
    },
    control: {
      before: {
        'src/lib.rs': rustFacadeLib, 'src/facade.rs': rustFacade('impl_one'), ...rustImpls,
        'src/a_both.rs': 'pub fn both() {\n    use crate::facade::helper1 as pick;\n    pick();\n}\n',
      },
      change: { 'src/facade.rs': rustFacade('impl_two') },
    },
    sameFile: 'key holds src/a_both.rs; the fill reads src/facade.rs (RUST_USES)',
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoCrates,
  },
  // RUST_GLOB_ITEMS (rustGlobItems 12545-12558) is keyed by the reader's file and the name. helper1 is bound by no
  // `use`, so the name filter asks the glob (rustGlobScope 12739). Its fill walks crate::util through RUST_PATH_DECLS
  // of src/lib.rs, whose `#[path]` string names util's file. Reader 1 (first) fills it, reader 2 (second) hits it. The
  // change edits the attribute string (no node). Parent: util = impl_one.rs -> its helper1; target: impl_two.rs.
  'RUST_GLOB_ITEMS (rustGlobItems)': {
    memos: 'RUST_GLOB_ITEMS (src/a_both.rs, helper1); its fill reads RUST_PATH_DECLS of src/lib.rs',
    spec: {
      before: {
        'src/lib.rs': rustPathLib('impl_one'), ...rustImpls,
        'src/a_both.rs': 'use crate::util::*;\n\npub fn first() {\n    helper1();\n}\n\npub fn second() {\n    helper1();\n}\n',
      },
      change: { 'src/lib.rs': rustPathLib('impl_two') },
    },
    control: {
      before: {
        'src/lib.rs': rustPathLib('impl_one'), ...rustImpls,
        'src/a_both.rs': 'use crate::util::*;\n\npub fn first() {\n    helper1();\n}\n',
      },
      change: { 'src/lib.rs': rustPathLib('impl_two') },
    },
    sameFile: 'key holds src/a_both.rs; the fill reads src/lib.rs (RUST_PATH_DECLS)',
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoCrates,
  },
  // RUST_PATH_TARGETS (rustPathTarget 12969-) is keyed by the reader's file, its module block and the path. Both
  // `crate::facade::helper1()` calls are in the file's top module, so they share the entry (resolveRustPathReference,
  // import-resolver.ts:4561). Its fill walks crate::facade through RUST_USES of src/facade.rs. Reader 1 (first) fills
  // it, reader 2 (second) hits it. Parent: both -> src/impl_one.rs helper1; target: -> src/impl_two.rs helper1.
  'RUST_PATH_TARGETS (rustPathTarget)': {
    memos: 'RUST_PATH_TARGETS (src/a_both.rs, crate::facade::helper1); its fill reads RUST_USES of src/facade.rs',
    spec: {
      before: {
        'src/lib.rs': rustFacadeLib, 'src/facade.rs': rustFacade('impl_one'), ...rustImpls,
        'src/a_both.rs': 'pub fn first() {\n    crate::facade::helper1();\n}\n\npub fn second() {\n    crate::facade::helper1();\n}\n',
      },
      change: { 'src/facade.rs': rustFacade('impl_two') },
    },
    control: {
      before: {
        'src/lib.rs': rustFacadeLib, 'src/facade.rs': rustFacade('impl_one'), ...rustImpls,
        'src/a_both.rs': 'pub fn first() {\n    crate::facade::helper1();\n}\n',
      },
      change: { 'src/facade.rs': rustFacade('impl_two') },
    },
    sameFile: 'key holds src/a_both.rs; the fill reads src/facade.rs (RUST_USES)',
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoCrates,
  },
  // RUST_METHOD_RETURNS (rustMethodReturn 14710-14723) is keyed by the reader's file, the value's offset, the receiver
  // and the method. Both `w.run()` calls read w's type from `let w = f.make();`, so they share the entry. Its fill
  // (readRustMethodReturn) reads f's type, the alias `Factory` in src/alias.rs, and the method it reaches. Reader 1
  // (line 5) fills it, reader 2 (line 6) hits it and reads the returned type where src/fa.rs or src/fb.rs writes it.
  // Parent: Factory = fa::Maker, make -> Alpha, both -> Alpha::run; target: fb::Maker -> Beta, both -> Beta::run.
  'RUST_METHOD_RETURNS (rustMethodReturn)': {
    memos: 'RUST_METHOD_RETURNS (src/a_both.rs, the `let w` value, f.make); its fill reads src/alias.rs',
    spec: {
      before: {
        'src/lib.rs': 'mod a_both;\nmod alias;\nmod fa;\nmod fb;\n',
        'src/alias.rs': 'pub type Factory = crate::fa::Maker;\n',
        'src/fa.rs': rustMaker('Alpha'),
        'src/fb.rs': rustMaker('Beta'),
        'src/a_both.rs': 'use crate::alias::Factory;\n\npub fn both(f: Factory) {\n    let w = f.make();\n    w.run();\n    w.run();\n}\n',
      },
      change: { 'src/alias.rs': 'pub type Factory = crate::fb::Maker;\n' },
    },
    control: {
      before: {
        'src/lib.rs': 'mod a_both;\nmod alias;\nmod fa;\nmod fb;\n',
        'src/alias.rs': 'pub type Factory = crate::fa::Maker;\n',
        'src/fa.rs': rustMaker('Alpha'),
        'src/fb.rs': rustMaker('Beta'),
        'src/a_both.rs': 'use crate::alias::Factory;\n\npub fn both(f: Factory) {\n    let w = f.make();\n    w.run();\n}\n',
      },
      change: { 'src/alias.rs': 'pub type Factory = crate::fb::Maker;\n' },
    },
    sameFile: 'key holds src/a_both.rs; the fill reads src/alias.rs (the receiver type)',
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoCrates,
  },
  // PY_FIXTURE_TYPES (pythonFixtureReturnType 5665-5694) is keyed by the calling function and the receiver, so both
  // `runner.invoke(…)` calls of test_both share the entry. Its fill reads the fixture body in tests/conftest.py. With
  // flask in requirements.txt the calls get no per-reference view (index.ts:3127-3131), so the entry is shared. Reader 1
  // (line 2) fills it, reader 2 (line 3) hits it. The change edits the fixture body (no node; shape of
  // pytest-fixture-receiver.test.ts). Parent: the fixture returns click's CliRunner, whose `invoke` is no project
  // method: both unresolved. Target: an AlembicGroup, both -> app/cli.py AlembicGroup.invoke (the edge appears).
  // (Two project classes with the method stayed unresolved both ways: Job c1-a1c-it1.)
  'PY_FIXTURE_TYPES (pythonFixtureReturnType)': {
    memos: 'PY_FIXTURE_TYPES (test_both, runner); its fill reads tests/conftest.py',
    spec: {
      before: {
        'requirements.txt': 'flask\n', 'app/cli.py': pyCli, 'tests/conftest.py': pyFixture('CliRunner'),
        'tests/test_both.py': 'def test_both(runner):\n    runner.invoke(1)\n    runner.invoke(2)\n',
      },
      change: { 'tests/conftest.py': pyFixture('AlembicGroup') },
    },
    control: {
      before: {
        'requirements.txt': 'flask\n', 'app/cli.py': pyCli, 'tests/conftest.py': pyFixture('CliRunner'),
        'tests/test_both.py': 'def test_both(runner):\n    runner.invoke(1)\n',
      },
      change: { 'tests/conftest.py': pyFixture('AlembicGroup') },
    },
    sameFile: 'key holds the calling function of tests/test_both.py; the fill reads tests/conftest.py',
    catchAllC2: flask,
  },
  // RUST_DEPENDENCY_SOURCE (rustInDependencySource 13561-13579) is keyed by the directory of a candidate's file. A
  // guess of `resp.status().is_success()` (isRustCallUnreachable 13480) keeps a project method only when the receiver
  // can hold one (rustOutsideOnlyValue 13523-13548): here when LocalResp is in a dependency's source checked out in the
  // tree, which the nearest manifest above it says (third_party/dep/Cargo.toml; `vendor` is not indexed, Job
  // c1-a1c-it1). Reader 1 (first) fills it, reader 2 (second) hits it. Parent: [package] dep, both calls ->
  // third_party/dep/src/lib.rs LocalResp::is_success; target: the manifest has no [package], so reqwest's Response holds
  // no project type and both calls are unresolved.
  'RUST_DEPENDENCY_SOURCE (rustInDependencySource)': {
    memos: 'RUST_DEPENDENCY_SOURCE (third_party/dep/src); its fill reads third_party/dep/Cargo.toml',
    spec: {
      before: {
        'Cargo.toml': rustRoot('app'), 'third_party/dep/Cargo.toml': rustDep('package'),
        'third_party/dep/src/lib.rs': rustLocalResp('LocalResp', 'is_success'),
        'src/lib.rs': 'mod a_first;\nmod b_second;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
        'src/b_second.rs': rustCall('second', 'is_success'),
      },
      change: { 'third_party/dep/Cargo.toml': rustDep('project') },
    },
    control: {
      before: {
        'Cargo.toml': rustRoot('app'), 'third_party/dep/Cargo.toml': rustDep('package'),
        'third_party/dep/src/lib.rs': rustLocalResp('LocalResp', 'is_success'),
        'src/lib.rs': 'mod a_first;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
      },
      change: { 'third_party/dep/Cargo.toml': rustDep('project') },
    },
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoFramework,
  },
  // GLOBAL_HOLDERS (isGlobalHolder 18591-18610) is keyed by the holder node. resolveObjectPathMember takes `App` in
  // another file only when it is a global: at the top level of a classic script (isClassicScript reads app.js; a
  // `module.exports` anywhere in its text, a comment included, makes it CommonJS). Its fill reads app.js. Reader 1
  // (first) fills the entry for app.js:App, reader 2 (second) hits it. The change edits the comment (no node).
  // Parent: app.js is CommonJS, both calls unresolved. Target: a classic script, both -> app.js App.init (the edge appears).
  'GLOBAL_HOLDERS (isGlobalHolder)': {
    memos: 'GLOBAL_HOLDERS (app.js:App); its fill reads app.js (CLASSIC_SCRIPTS)',
    spec: {
      before: {
        '__mocks__/fs.js': jsMock, 'app.js': jsApp('module.exports'),
        'a_first.js': 'function first() {\n  App.init();\n}\n',
        'b_second.js': 'function second() {\n  App.init();\n}\n',
      },
      change: { 'app.js': jsApp('module.exp0rts') },
    },
    control: {
      before: { '__mocks__/fs.js': jsMock, 'app.js': jsApp('module.exports'), 'a_first.js': 'function first() {\n  App.init();\n}\n' },
      change: { 'app.js': jsApp('module.exp0rts') },
    },
  },
  // CLASSIC_SCRIPTS (isClassicScript 18573-18586) is keyed by the file. Its only reader is the GLOBAL_HOLDERS fill: reader 1
  // (App.init) fills the app.js entry while filling GLOBAL_HOLDERS for App; reader 2 (Lib.run) fills GLOBAL_HOLDERS for
  // Lib and hits it. Same change and outcome as GLOBAL_HOLDERS, for Lib.run.
  'CLASSIC_SCRIPTS (isClassicScript)': {
    memos: 'CLASSIC_SCRIPTS (app.js); its fill reads app.js; GLOBAL_HOLDERS entries differ (App, Lib)',
    spec: {
      before: {
        '__mocks__/fs.js': jsMock, 'app.js': jsApp('module.exports'),
        'a_first.js': 'function first() {\n  App.init();\n}\n',
        'b_second.js': 'function second() {\n  Lib.run();\n}\n',
      },
      change: { 'app.js': jsApp('module.exp0rts') },
    },
    control: {
      before: { '__mocks__/fs.js': jsMock, 'app.js': jsApp('module.exports'), 'a_first.js': 'function first() {\n  App.init();\n}\n' },
      change: { 'app.js': jsApp('module.exp0rts') },
    },
  },
  // RUST_CRATES (rustProjectCrates 11492-11502) holds the project's crate names, read from the root Cargo.toml. As in
  // RUST_DEPENDENCY_SOURCE, a guess keeps a project method in a dependency's source (third_party/dep, not a project crate).
  // The candidates are in two directories, so each reader fills its own RUST_DEPENDENCY_SOURCE entry; reader 1 fills
  // RUST_CRATES inside its fill, reader 2 hits it inside its own. The change renames the root package to `dep`.
  // Parent: both calls -> third_party/dep LocalResp::is_success, Other::is_ready; target: dep is the project's, both unresolved.
  'RUST_CRATES (rustProjectCrates)': {
    memos: 'RUST_CRATES; RUST_DEPENDENCY_SOURCE entries differ (third_party/dep/src, third_party/dep/src/sub), each fill reads RUST_CRATES',
    spec: {
      before: {
        'Cargo.toml': rustRoot('app'), 'third_party/dep/Cargo.toml': rustDep('package'),
        'third_party/dep/src/lib.rs': rustLocalResp('LocalResp', 'is_success'),
        'third_party/dep/src/sub/more.rs': rustLocalResp('Other', 'is_ready'),
        'src/lib.rs': 'mod a_first;\nmod b_second;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
        'src/b_second.rs': rustCall('second', 'is_ready'),
      },
      change: { 'Cargo.toml': rustRoot('dep') },
    },
    control: {
      before: {
        'Cargo.toml': rustRoot('app'), 'third_party/dep/Cargo.toml': rustDep('package'),
        'third_party/dep/src/lib.rs': rustLocalResp('LocalResp', 'is_success'),
        'third_party/dep/src/sub/more.rs': rustLocalResp('Other', 'is_ready'),
        'src/lib.rs': 'mod a_first;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
      },
      change: { 'Cargo.toml': rustRoot('dep') },
    },
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoFramework,
  },
  // RUST_PATH_DEPENDENCIES (rustPathDependencies 13589-13603) holds the crates the manifests depend on by a path in the
  // project; rustOutsideOnlyValue (13544) keeps a guess when the receiver's type comes from one. Reader 1 fills it,
  // reader 2 hits it. The change makes reqwest a registry dependency. Parent: both calls -> src/local.rs
  // LocalResp::is_success; target: Response is reqwest's, which holds no project type: both unresolved.
  'RUST_PATH_DEPENDENCIES (rustPathDependencies)': {
    memos: 'RUST_PATH_DEPENDENCIES; also RUST_DEPENDENCY_SOURCE (src), whose fill reads Cargo.toml too',
    spec: {
      before: {
        'Cargo.toml': rustRoot('app', '\n[dependencies]\nreqwest = { path = "shared/reqwest" }\n'),
        'src/local.rs': rustLocalResp('LocalResp', 'is_success'),
        'src/lib.rs': 'mod a_first;\nmod b_second;\nmod local;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
        'src/b_second.rs': rustCall('second', 'is_success'),
      },
      change: { 'Cargo.toml': rustRoot('app') },
    },
    control: {
      before: {
        'Cargo.toml': rustRoot('app', '\n[dependencies]\nreqwest = { path = "shared/reqwest" }\n'),
        'src/local.rs': rustLocalResp('LocalResp', 'is_success'),
        'src/lib.rs': 'mod a_first;\nmod local;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
      },
      change: { 'Cargo.toml': rustRoot('app') },
    },
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoFramework,
  },
  // RUST_TRAIT_OF (rustTraitOf 15210-15221) is keyed by a method node. A guess of `resp.status().is_success()` keeps a
  // project method when a link of the chain is a method a project trait declares, which may hand out a project value
  // (rustOutsideOnlyValue 13529-13531; on a hit isRustTraitImplMethod is not asked). Its fill reads the nodes of
  // src/owner.rs named Owner. Reader 1 (first) fills the entry for Owner::status, reader 2 (second) hits it. The change
  // turns the trait into an inherent impl; the method's own lines do not change.
  // Parent: both calls -> src/local.rs LocalResp::is_success; target: reqwest's Response holds no project type, both unresolved.
  'RUST_TRAIT_OF (rustTraitOf)': {
    memos: 'RUST_TRAIT_OF (src/owner.rs Owner::status); its fill reads src/owner.rs',
    spec: {
      before: {
        'Cargo.toml': rustRoot('app'), 'src/owner.rs': rustOwner('pub trait'),
        'src/local.rs': rustLocalResp('LocalResp', 'is_success'),
        'src/lib.rs': 'mod a_first;\nmod b_second;\nmod local;\nmod owner;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
        'src/b_second.rs': rustCall('second', 'is_success'),
      },
      change: { 'src/owner.rs': rustOwner('impl') },
    },
    control: {
      before: {
        'Cargo.toml': rustRoot('app'), 'src/owner.rs': rustOwner('pub trait'),
        'src/local.rs': rustLocalResp('LocalResp', 'is_success'),
        'src/lib.rs': 'mod a_first;\nmod local;\nmod owner;\n',
        'src/a_first.rs': rustCall('first', 'is_success'),
      },
      change: { 'src/owner.rs': rustOwner('impl') },
    },
    options: { disabledPasses: rustPasses },
    catchAllC2: cargoFramework,
  },
};

describe.runIf(process.platform === 'linux')('name-matcher memos, group a1 rows with no group a1 case: every reader posts the memo reads', () => {
  for (const [name, c] of Object.entries(cases)) {
    test(`${name}: a later reader sees the change through the keyed patch`, async () => {
      const run = await runMemoCase(c.spec, c.options);
      expectKeyedTargetParity(run);
      // A same-file memo: c.sameFile gives why (the key holds the reader's own file; the file the fill reads).
      expectSecondReaderPostings(run, c.spec, c.inputKeys, {
        ...(c.catchAllC2 ? { resolverScopeProject: 'c2' as const } : {}), ...(c.sameFile ? { memoHit: 'same-file-producer' as const } : {}),
      });
    }, 120_000);

    test(`${name}: control, the filling reader alone sees the change`, async () => {
      expectKeyedTargetParity(await runMemoCase(c.control, c.options));
    }, 120_000);
  }
});
