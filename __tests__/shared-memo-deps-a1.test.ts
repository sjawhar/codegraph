import { describe } from 'vitest';
import {
  expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase,
  type MemoCase, type MemoCaseOptions, type PostingKey,
} from './shared-memo-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
// Parity with a fresh index of the target (plan 2.4), as `expectKeyedTargetParity` words it.
const PUBLISHED_EDGES = /^published edges against a fresh index of the target: expected [\s\S]* to deeply equal /;
const EXPECTED_RED: ExpectedRedTable = {
  'MINIFIED_SCRIPTS (isMinifiedScript): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'SEALED_MODULES (isSealedModule): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'KOTLIN_RECEIVER_TYPES (kotlinReceiverTypes): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CSHARP_GLOBAL_USINGS (csharpGlobalUsings): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CSHARP_PROJECT_USINGS (csharpProjectUsings, input memo): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'LITERAL_PLACES and LEXICAL_SCOPE_MEMO (literalPlaceOf, lexicalScopeOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JS_FILE_SCANS (jsFileScan, holderBlocks): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'SFC_SCRIPT_RANGES (isSfcPrivate): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'PY_MODULE_LOCAL and PYTHON_NAME_SCANS (isPythonProjectModule in the outside scan): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'PY_PLUGGED_MODULES (pluggedFixtureModules): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_SUPERS (dartSupertypesOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_CONSTRUCTORS (isDartConstructor): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_CODE (dartCodeOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_RETURN_TYPES (dartReturnType): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_LINEAGES (dartLineage): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_EXTENSION_OWNERS (dartExtensionOwner): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_GETTERS (isDartGetter): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'DART_SETTERS (isDartSetter): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'LUA_LOCALS (isLuaLocal): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'C_STATIC_MEMO (isStaticCFunction): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CPP_UNNAMED_NAMESPACES (cppUnnamedNamespaceSpans): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CPP_INCLUDE_LINES (cppIncludesAfter): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CPP_TYPE_DECLS (cppTypeDecls): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'OBJC_SUPERS (objcSupertypesOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'OBJC_MEMBER_TABLES (objcFileMembers): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'OBJC_CLASS_FILES (objcClassFiles): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CFML_CHAINS (cfmlChain): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUBY_ANCESTRY (rubyAncestry): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUBY_MIXINS (rubyMixinsOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUBY_METHOD_OWNERS (rubyMethodsOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUBY_CLASS_METHODS (rubyClassMethodOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUBY_CONSTANT_NAMES (rubyConstantsEnding): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUBY_CONSTANTS_ENDING (rubyConstantsEnding): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'PHP_ANCESTRIES (phpAncestry): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'PHP_IMPORTED_CLASSES (phpImportedClass): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JVM_PACKAGES (isJavaOutsideImport): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JAVA_ANCESTORS (javaAncestorNames): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'SCALA_OBJECT_PACKAGES (scalaPackageObjectPackage): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'JAVA_SUPERS (javaSupertypesOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'KOTLIN_LAMBDA_RECEIVERS (kotlinLambdaReceiver): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'SWIFT_DECLS (swiftDeclOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'SCALA_SUPERS (scalaSupertypesOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'SCALA_PACKAGE_OBJECTS (scalaPackageObjects): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CSHARP_SUPERS (csharpSupertypesOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CSHARP_STATIC_USINGS (csharpStaticUsings): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CSHARP_TYPE_ARITY (csharpDeclaredArity): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'CSHARP_ANCESTORS (csharpAncestorNames): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_DEPENDENCIES (rustDependencyCrates): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_CRATE_GRAPHS (rustCrateGraph): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_USES (rustUsesOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_PATH_DECLS (rustPathDeclsIn): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_PATH_LOADERS (rustPathLoaders): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_PATH_LOADS (rustPathLoads): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_FILES_BY_DIR (rustFilesIn): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_WALKED_ITEMS (rustWalkedItems): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_IMPL_HEADERS (rustTraitImplHeader): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_SCOPES (rustScopesOf): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_TRAIT_IMPLS (rustTraitImplemented): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_TYPE_MEMBERS (rustTypeMember): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_DECLARED_FIELDS (rustDeclaredFields): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_USE_PATHS (rustUseBindings): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
  'RUST_ALIAS_IMPL_METHODS (rustAliasImplMethods): a later reader in another file sees the change through the keyed patch': { pr: 'c1', reason: PUBLISHED_EDGES },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

// Ruling 190, group A1: caches declared in src/resolution/name-matcher.ts
// lines 1-19750. Each case has two readers of one memo in two files. The
// first reader in source order fills the memo; the change edits what the
// memo read, where possible text alone and in a file that holds neither
// reader; the later reader's outcome changes. Without a dependency route the
// later reader posts nothing for that file, the keyed patch does not select
// it, and the published graph keeps its old answer.
//
// Readers are never kinds that get a per-reference context view in the
// shared base build (JS/TS and Go `calls`, Go `references`/`function_ref`,
// TypeScript phase references, plain Python `calls`/`imports`): for those a
// memo keyed by the context is not shared, so they cannot show the defect.
interface A1Case {
  /** The memos the later reader hits without posting the reads. */
  memos: string;
  spec: MemoCase;
  /** The file the companion control drops: the later reader's file, or its candidate's file when both readers share one file. */
  later: string;
  options?: MemoCaseOptions;
  /**
   * 'same-file-producer' for a memo keyed by the reader's own file whose fill
   * reads another file (CFML_CHAINS: both readers are calls in A.cfc; the fill
   * reads B.cfc), so its later reader is in the filler's file.
   */
  memoHit?: 'same-file-producer';
  /** The memo's input keys the change selects when they name no file: a qualified name, a node kind, the file list. */
  inputKeys?: ReadonlyArray<PostingKey>;
  /**
   * Where the readers' ('scope','project') comes from when it is not this memo:
   * a site c2 deletes (plan 1.4, D4). The posting check then skips only its
   * scope clause; the H2 control removes every such site.
   */
  catchAllC2?: string;
}

const cppIncluders = 'cppIncluders reads context.getCppIncludeNodes (cpp-includers.ts:89), which the view does not observe (dependency-reads.ts:113 default:)';
const csharpProjects = 'csharpProjectUsings and csharpProjectStaticUsings read context.readCSharpProjectFiles, which the view does not observe (dependency-reads.ts:113 default:)';
const cargoCrates = 'getCargoWorkspaceCrateMap reads context.getCargoCrates (frameworks/cargo-workspace.ts:247), which the view does not observe (dependency-reads.ts:113 default:)';
const cargoFramework = `${cargoCrates}; the Rust framework resolver (resolution/index.ts:2377)`;

const plainComment = `// ${'x'.repeat(4200)}\n`;
const denseComment = `// ${';'.repeat(4200)}\n`;
const widget = 'namespace Foo.Bar\n{\n    public class Widget { }\n}\n';
const csharpReaders = {
  'a_first.cs': 'public class First\n{\n    public void Run() { var w = new Widget(); }\n}\n',
  'b_second.cs': 'public class Second\n{\n    public void Run() { var w = new Widget(); }\n}\n',
};
// `new Helper()` is an `instantiates` reference: JavaScript calls get a
// per-reference context view in the shared base build (witnesses.capture), so a
// memo keyed by the context is one cache per call; an `instantiates` reader
// runs on the shared dependency view, where the memo is shared.
const jsReaders = {
  'a_first.js': 'function first() { return new Helper(); }\n',
  'b_second.js': 'function second() { return new Helper(); }\n',
};
const projectFile = '<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n';
// Synthesis passes whose language gate the fixture's files turn on; the keyed
// route refuses them as unproved, which is not the memo defect.
const kotlinPasses = ['closureCollEdges', 'kotlinExpectActual', 'rnEventEdgesList', 'rnXPlatEdges'];
const csharpPasses = ['mediatrEdges'];

const cases: Record<string, A1Case> = {
  // The keyed patch masks every node of an edited file and falls back
  // (`unselected-incident-edge`, memo-a1-red3) while an unselected producer
  // still holds an edge into it. So where the candidate is in the edited file,
  // the change makes the later reader's edge appear, never vanish.
  //
  // isVisibleAcrossFiles drops a candidate in a minified script. A comment line
  // of punctuation makes lib.js minified by its text; the change replaces it
  // with a plain comment line of the same length.
  'MINIFIED_SCRIPTS (isMinifiedScript)': {
    memos: 'MINIFIED_SCRIPTS; also SEALED_MODULES, ESM_EXPORT_LISTS on lib.js',
    spec: {
      before: { 'lib.js': `class Helper {}\n${denseComment}`, ...jsReaders },
      change: { 'lib.js': `class Helper {}\n${plainComment}` },
    },
    later: 'b_second.js',
  },
  // A module that imports and exports nothing is sealed; a CommonJS mention,
  // even in a comment, unseals it (HAS_CJS_EXPORT reads the raw source).
  'SEALED_MODULES (isSealedModule)': {
    memos: 'SEALED_MODULES; also ESM_EXPORT_LISTS on lib.js',
    spec: {
      before: {
        'dep.js': 'export function dep() {}\n',
        'lib.js': "import { dep } from './dep.js';\nclass Helper { run() { dep(); } }\n",
        ...jsReaders,
      },
      change: { 'lib.js': "import { dep } from './dep.js';\nclass Helper { run() { dep(); } }\n// module.exports = Helper;\n" },
    },
    later: 'b_second.js',
  },
  // A bare Kotlin call reaches a member of a type some function type in the
  // project takes as its receiver; the change writes one in a function body.
  'KOTLIN_RECEIVER_TYPES (kotlinReceiverTypes)': {
    memos: 'KOTLIN_RECEIVER_TYPES',
    spec: {
      before: {
        'Module.kt': 'class Module {\n    fun setup() {}\n}\n',
        'a_first.kt': 'fun first() {\n    setup()\n}\n',
        'b_second.kt': 'fun second() {\n    setup()\n}\n',
        'z_lambdas.kt': 'fun holder() {\n    val block = 1\n}\n',
      },
      change: { 'z_lambdas.kt': 'fun holder() {\n    val block: Module.() -> Unit = {}\n}\n' },
    },
    later: 'b_second.kt',
    // memo-a1-red1: the route fell back with these passes gated on by Kotlin.
    options: { disabledPasses: kotlinPasses },
  },
  // Outside any project, every file's `global using` is in scope; the change
  // names another namespace.
  'CSHARP_GLOBAL_USINGS (csharpGlobalUsings)': {
    memos: 'CSHARP_GLOBAL_USINGS; CSHARP_PROJECT_USINGS through readInputMemo',
    spec: {
      before: { 'GlobalUsings.cs': 'global using Foo.Bar;\n', 'Lib/Widget.cs': widget, ...csharpReaders },
      change: { 'GlobalUsings.cs': 'global using Foo.Baz;\n' },
    },
    later: 'b_second.cs',
    catchAllC2: csharpProjects,
    // memo-a1-red1: the route fell back with `unproved-synthesis-passes: mediatrEdges`.
    options: { disabledPasses: csharpPasses },
  },
  // Inside a project (a .csproj at the root), the project's `global using`s
  // reach every file through csharpProjectUsings, an input memo keyed by the
  // directory: it replays input operations (the project files), not the
  // GlobalUsings.cs source its fill read. memo-a1-red2: an edit of the .csproj
  // itself never takes the keyed route (`initial-exact-replay`, then no route).
  'CSHARP_PROJECT_USINGS (csharpProjectUsings, input memo)': {
    memos: 'CSHARP_PROJECT_USINGS through readInputMemo; CSHARP_GLOBAL_USINGS inside its fill',
    spec: {
      before: { 'App.csproj': projectFile, 'GlobalUsings.cs': 'global using Foo.Bar;\n', 'Lib/Widget.cs': widget, ...csharpReaders },
      change: { 'GlobalUsings.cs': 'global using Foo.Baz;\n' },
    },
    later: 'b_second.cs',
    catchAllC2: csharpProjects,
    options: { disabledPasses: csharpPasses },
  },
  // ---- JavaScript, TypeScript and Svelte ----
  // literalPlaceOf (18227) decides whether lib.js's App::formatCell is a direct member of the literal or a local of a deeper block; lexicalScopeOf (2297, 2325) keeps that block. Parent `/\{/` leaves first's body open (blankStringContents keeps regex text), so formatCell's block is {2,9}; target `/ab/` makes it a member.
  // Reader 1 (a_first.js, `setTimeout(formatCell)`, a JS function_ref on the shared view) fills both through matchFunctionRef -> isLexicallyReachable -> objectLiteralOwnerOf -> blockBelowLiteral (jsFileScan readFile + holderExtent getFileLines: source|lib.js), then lexicalScopeOf. Reader 2 (b_second.js) hits LITERAL_PLACES (18233) and LEXICAL_SCOPE_MEMO (2303) and posts only name|formatCell and reads of its own file.
  // Line 4 sits at initializer offset 133 (past App's 100-character signature) and keeps its length: no node changes. Parent: both readers unresolved (outside block {2,9}). Target: both get references -> lib.js:App::formatCell (0.8, destructured off App at 18424), so reader 2's edge appears.
  'LITERAL_PLACES and LEXICAL_SCOPE_MEMO (literalPlaceOf, lexicalScopeOf)': {
    memos: 'LITERAL_PLACES, LEXICAL_SCOPE_MEMO on lib.js App::formatCell',
    spec: {
      before: {
        'lib.js': 'const App = {\n  first: function () {\n    // This comment only pads the initializer so that the next line sits past its first hundred characters.\n    return /\\{/;\n  },\n  formatCell: function () {\n    return 1;\n  },\n};\n',
        'a_first.js': 'function setup() {\n  const { formatCell } = App;\n}\nclass First {\n  formatCell() {}\n  run() { setTimeout(formatCell); }\n}\n',
        'b_second.js': 'function setup() {\n  const { formatCell } = App;\n}\nclass Second {\n  formatCell() {}\n  run() { setTimeout(formatCell); }\n}\n',
      },
      change: {
        'lib.js': 'const App = {\n  first: function () {\n    // This comment only pads the initializer so that the next line sits past its first hundred characters.\n    return /ab/;\n  },\n  formatCell: function () {\n    return 1;\n  },\n};\n',
      },
    },
    later: 'b_second.js',
  },
  // jsFileScan (18371) keeps lib.js's source and, in holderBlocks, the `{...}` index of App's own text (blockBelowLiteral 18256-18263). Reader 1 (a_first.js, function_ref formatCell) fills both with readFile + getFileLines of lib.js (source|lib.js).
  // Reader 2 (b_second.js, function_ref formatRow) misses LITERAL_PLACES for App::formatRow, but its fill hits the scan (18374) and holderBlocks.get(App.id) (18258), so it posts only qualified|App, name|formatRow and reads of its own file. Same text flip and offsets as the case above; no node changes.
  // Parent: formatCell and formatRow both lie in block {2,12}, so both readers are unresolved. Target: both are direct members, destructured in their reader files, so references -> lib.js:App::formatCell and -> lib.js:App::formatRow appear (0.8).
  'JS_FILE_SCANS (jsFileScan, holderBlocks)': {
    memos: 'JS_FILE_SCANS (lib.js scan and its App holderBlocks entry)',
    spec: {
      before: {
        'lib.js': 'const App = {\n  first: function () {\n    // This comment only pads the initializer so that the next line sits past its first hundred characters.\n    return /\\{/;\n  },\n  formatCell: function () {\n    return 1;\n  },\n  formatRow: function () {\n    return 2;\n  },\n};\n',
        'a_first.js': 'function setup() {\n  const { formatCell } = App;\n}\nclass First {\n  formatCell() {}\n  run() { setTimeout(formatCell); }\n}\n',
        'b_second.js': 'function setup() {\n  const { formatRow } = App;\n}\nclass Second {\n  formatRow() {}\n  run() { setTimeout(formatRow); }\n}\n',
      },
      change: {
        'lib.js': 'const App = {\n  first: function () {\n    // This comment only pads the initializer so that the next line sits past its first hundred characters.\n    return /ab/;\n  },\n  formatCell: function () {\n    return 1;\n  },\n  formatRow: function () {\n    return 2;\n  },\n};\n',
      },
    },
    later: 'b_second.js',
  },
  // isSfcPrivate (4782) decides that a declaration in a Svelte instance `<script>` is private to its component; a `<script context="module">` block exports (4796). Reader 1 (a_first.jsx, `new item()`, instantiates, not witness-eligible) reaches it after matchByExactName picks Widget.svelte's class (0.9), in isVisibleAcrossFiles (index.ts:2514 -> 4934), and fills it with getFileLines(Widget.svelte) (source|Widget.svelte).
  // Reader 2 (b_second.jsx) takes the same path and hits the memo (4787). Its other reads are its own file, name|item, framework-set|jsx and react (a witnessed framework; svelte does not resolve jsx). The name is lowercase so react's component lookup (react.ts:109, resolveComponent 2503, which skips the privacy check) does not answer first.
  // Line 1 changes only the tag attributes: the class keeps line 2 and its columns, and module and instance blocks fold the same nodes (sfc-script.ts:486-499, no constants). Parent: both readers unresolved (private). Target: both get instantiates -> Widget.svelte:item, so reader 2's edge appears.
  'SFC_SCRIPT_RANGES (isSfcPrivate)': {
    memos: 'SFC_SCRIPT_RANGES; also LEXICAL_SCOPE_MEMO for Widget.svelte item (null in parent and target)',
    spec: {
      before: {
        'Widget.svelte': '<script>\n  class item {}\n</script>\n',
        'a_first.jsx': 'function makeFirst() {\n  return new item();\n}\n',
        'b_second.jsx': 'function makeSecond() {\n  return new item();\n}\n',
      },
      change: {
        'Widget.svelte': '<script context="module">\n  class item {}\n</script>\n',
      },
    },
    later: 'b_second.jsx',
    // Defensive: the three passes gated on a svelte file (callback-synthesizer.ts:4726, 4793, 4794). Remove them if the route takes them.
    options: { disabledPasses: ['svelteKitEdges', 'svelteKitPageEdges', 'svelteKitLinkEdges'] },
  },
  // ---- Python ----
  // Python, group A1. Readers 2 are non-plain Python refs (index.ts:3127-3129): `c.close()` and bare `flush()` use
  // builtin method names, so they run on the shared view where these memos are shared. Rule applied to every design:
  // the keyed patch masks every node of an edited file (replay-dependency-stage.ts:72-75) and falls back with
  // unselected-incident-edge on a parent edge into it from an unselected producer (replay-dependency-publication.ts:85-90).
  //
  // PYTHON_NAME_SCANS: case below. Reader 2 fills `outside\0gens.py\0zz_managers` (5923) while the PY_MODULE_LOCAL
  //   entry is warm, so the scan captures none of the module probes. Every file-keyed scan on an edited existing file fails as
  //   PYTHON_MEMBER_LINES does: `own` 1544, `globals` 1491, `main` 1633, `attribute` 5188, `decorators` 34916,
  //   `container` 35036 key a global/class/def the reader's file imports, and `external`/`write-candidates` (1665, 1716) post
  //   source of every Python file (1721).
  //
  // PY_MODULE_LOCAL (5878-5901, key `${fromFile}\0${module}`) says if gens.py's `zz_managers` is a project module. Reader 1
  // (`@contextmanager`) fills `gens.py\0zz_managers` via resolveModuleFile (5892) and posts the probes; reader 2
  // (`@zz_managers.contextmanager`) hits it inside its own scan `outside\0gens.py\0zz_managers` (5923). The change adds
  // zz_managers.py (new: no old nodes, sorts last). Parent: both `c.close()` reach conn.py:Conn.close; target: 35151 gives null, no edge.
  'PY_MODULE_LOCAL and PYTHON_NAME_SCANS (isPythonProjectModule in the outside scan)': {
    memos: 'PY_MODULE_LOCAL; PYTHON_NAME_SCANS (outside\\0gens.py\\0zz_managers filled while PY_MODULE_LOCAL is warm)',
    spec: {
      before: {
        'a_first.py': 'from gens import open_a\n\n\ndef first():\n    with open_a() as c:\n        c.close()\n',
        'b_second.py': 'from gens import open_b\n\n\ndef second():\n    with open_b() as c:\n        c.close()\n',
        'conn.py': 'class Conn:\n    def close(self):\n        return 1\n',
        'gens.py': 'import zz_managers\nfrom zz_managers import contextmanager\nfrom conn import Conn\n\n\n@contextmanager\ndef open_a():\n    yield Conn()\n\n\n@zz_managers.contextmanager\ndef open_b():\n    yield Conn()\n',
      },
      change: { 'zz_managers.py': '# A project module with the name gens.py imports its decorator from.\n' },
    },
    later: 'b_second.py',
  },
  // PY_PLUGGED_MODULES (5656-5674) lists, per test directory, the modules the conftest.py files above it name in pytest_plugins.
  // Reader 1 fills key 'tests' and posts source|tests/conftest.py (5664); reader 2 hits it via isFixtureInReach (5649-5650).
  // The change edits a string in a function body (no node, same length; no ref points into conftest.py). Parent: both bare
  // `flush()` calls reach tests/fixtures/cli.py:flush; target: cli.py is out of reach and the parameter binds `flush` (5608): no edge.
  'PY_PLUGGED_MODULES (pluggedFixtureModules)': {
    memos: 'PY_PLUGGED_MODULES',
    spec: {
      before: {
        'tests/a_first.py': 'def test_first(flush):\n    flush()\n',
        'tests/b_second.py': 'def test_second(flush):\n    flush()\n',
        'tests/conftest.py': 'def _plugins():\n    pytest_plugins = ["tests.fixtures.cli"]\n    return pytest_plugins\n',
        'tests/fixtures/cli.py': 'import pytest\n\n\n@pytest.fixture\ndef flush():\n    return 1\n',
      },
      change: { 'tests/conftest.py': 'def _plugins():\n    pytest_plugins = ["tests.fixtures.api"]\n    return pytest_plugins\n' },
    },
    later: 'tests/b_second.py',
  },
  // ---- Dart ----
  // DART_SUPERS unions the head supertypes of every declaration of a name; dartHeadOf 7146-7167 skips no string, so its first
  // `class` is in z_mid.dart's annotation (equal-length edit: no node or ref changes). Path: index.ts:2112 matchDartChainLink 6343 >
  // typeDartHead `this` 6706 > dartMemberOf 6365 > dartLineage 7271/7188 > dartSupertypesOf 7118: reader 1 fills 'Box' and 'Mid'
  // (reads z_mid.dart), reader 2 fills only 'Second' and hits them (7124). Parent: both `this.grow()` unresolved; target: Base::grow.
  'DART_SUPERS (dartSupertypesOf)': {
    memos: 'DART_SUPERS (keys Box, Mid)',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'base.dart': 'class Base {\n  void grow() {}\n}\n',
        'box.dart': 'class Mid {}\n\nclass Box extends Mid {}\n',
        'a_first.dart': "import 'box.dart';\n\nclass First extends Box {\n  void run() {\n    this.grow();\n  }\n}\n",
        'b_second.dart': "import 'box.dart';\n\nclass Second extends Box {\n  void run() {\n    this.grow();\n  }\n}\n",
        'z_mid.dart': "@Deprecated('class Mid sans Base') class Mid {}\n",
      },
      change: { 'z_mid.dart': "@Deprecated('class Mid with Base') class Mid {}\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // isDartConstructor 6050-6066 needs `Box\s*\.\s*value` on the candidate's line: `/* */` hides it, five spaces show it (name,
  // signature, columns unchanged). Path: index.ts:2115 matchDartAnnotation 7375 > pool 7395-7397 > isDartConstructor; reader 1
  // fills (reads box.dart), reader 2 hits (7055). Readers are parts (`part of` makes no edge), so no parent edge enters box.dart.
  // Parent: both `@Box.value()` unresolved (empty pool); target: both decorate Box::value (the edge appears).
  'DART_CONSTRUCTORS (isDartConstructor)': {
    memos: 'DART_CONSTRUCTORS; also dart-libraries directives of box.dart (value unchanged)',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'box.dart': "part 'a_first.dart';\npart 'b_second.dart';\n\nclass Box {\n  const Box/* */.value();\n}\n",
        'a_first.dart': "part of 'box.dart';\n\n@Box.value()\nclass First {}\n",
        'b_second.dart': "part of 'box.dart';\n\n@Box.value()\nclass Second {}\n",
      },
      change: { 'box.dart': "part 'a_first.dart';\npart 'b_second.dart';\n\nclass Box {\n  const Box     .value();\n}\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // dartCodeOf 6418 reads `part`s with a raw regex (6430), so one inside a block comment counts; extraction and dart-libraries
  // ignore it (no node or ref changes). Path: matchDartChainLink 6343 > typeDartHead `make()` 6717 > dartFunctionNamed 6888 >
  // dartLibraryPick 6899 > dartLibraryFiles 6912 dartCodeOf('lib.dart'): reader 1 fills, reader 2 hits (6422). Parent: two
  // `make`s outside the library, both `grow` unresolved; target: make_a.dart is in the library, make is a Box, both link Box::grow.
  'DART_CODE (dartCodeOf)': {
    memos: 'DART_CODE (key lib.dart)',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'box.dart': 'class Box {\n  void grow() {}\n}\n',
        'lib.dart': "part 'a_first.dart';\npart 'b_second.dart';\n/*\npart list ends above\n*/\n",
        'make_a.dart': "import 'box.dart';\n\nBox make() => Box();\n",
        'make_b.dart': "import 'box.dart';\n\nBox make() => Box();\n",
        'a_first.dart': "part of 'lib.dart';\n\nvoid first() {\n  make().grow();\n}\n",
        'b_second.dart': "part of 'lib.dart';\n\nvoid second() {\n  make().grow();\n}\n",
      },
      change: { 'lib.dart': "part 'a_first.dart';\npart 'b_second.dart';\n/*\npart 'make_a.dart';\n*/\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // dartReturnType 6811-6831 drops a return type that is the member's own type parameter, read by declaredTypeParameters 25775
  // from raw lines, comments included. Path: matchDartChainLink 6343 > typeDartLink 6777 > typeDartMemberUse 6788 > dartReturnType:
  // reader 1 fills (reads z_ext.dart), reader 2 hits (6814). The comment follows the getter signature, same length: no node change.
  // Parent: `twin<Box>` makes Box a type parameter, both `grow` unresolved; target: twin is a Box, both link Box::grow.
  'DART_RETURN_TYPES (dartReturnType)': {
    memos: 'DART_RETURN_TYPES; also DART_SETTERS, DART_EXTENSION_OWNERS, DART_GETTERS on z_ext.dart',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'box.dart': 'class Box {\n  void grow() {}\n}\n',
        'a_first.dart': "import 'box.dart';\n\nvoid first() {\n  new Box().twin.grow();\n}\n",
        'b_second.dart': "import 'box.dart';\n\nvoid second() {\n  new Box().twin.grow();\n}\n",
        'z_ext.dart': "import 'box.dart';\n\nextension BoxMore on Box {\n  Box get twin /* twin<Box> */ => this;\n}\n",
      },
      change: { 'z_ext.dart': "import 'box.dart';\n\nextension BoxMore on Box {\n  Box get twin /* same type */ => this;\n}\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // DART_LINEAGES maps a type to its ancestors; the fill walks dartSupertypesOf, which unions every `Mid`, z_mid.dart's
  // string-fooled head included (7163-7167; equal-length edit, no node or ref changes). Path: matchDartChainLink 6343 >
  // typeDartHead `new Box()` 6710 > dartMemberOf 6365 > dartLineage('Box') 7271: reader 1 fills, reader 2 hits (7180). Parent:
  // {Box, Mid}, both `grow` unresolved; target: Base added, both link Base::grow. box.dart's `extends Mid` sees only its own Mid.
  'DART_LINEAGES (dartLineage)': {
    memos: 'DART_LINEAGES (key Box); its fill reads DART_SUPERS Mid',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'base.dart': 'class Base {\n  void grow() {}\n}\n',
        'box.dart': 'class Mid {}\n\nclass Box extends Mid {}\n',
        'a_first.dart': "import 'box.dart';\n\nvoid first() {\n  new Box().grow();\n}\n",
        'b_second.dart': "import 'box.dart';\n\nvoid second() {\n  new Box().grow();\n}\n",
        'z_mid.dart': "@Deprecated('class Mid sans Base') class Mid {}\n",
      },
      change: { 'z_mid.dart': "@Deprecated('class Mid with Base') class Mid {}\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // dartExtensionOwner 7202 takes the `on` types from dartHeadOf, which the same-line annotation string fools ('of Box' vs
  // 'on Box', equal length, no node or ref changes). Path: matchDartChainLink 6343 > typeDartLink 6777 > dartMemberOf 7281 >
  // dartExtensionOwner: reader 1 fills (reads z_ext.dart), reader 2 hits (7205). Parent: on [Object], no member, dartFieldType
  // reads only box.dart, both `grow` unresolved; target: on includes Box, twin is a Box, both link Box::grow.
  'DART_EXTENSION_OWNERS (dartExtensionOwner)': {
    memos: 'DART_EXTENSION_OWNERS; also DART_SETTERS on z_ext.dart',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'box.dart': 'class Box {\n  void grow() {}\n}\n',
        'a_first.dart': "import 'box.dart';\n\nvoid first() {\n  new Box().twin.grow();\n}\n",
        'b_second.dart': "import 'box.dart';\n\nvoid second() {\n  new Box().twin.grow();\n}\n",
        'z_ext.dart': "import 'box.dart';\n\n@Deprecated('extension of Box') extension BoxMore on Object {\n  Box get twin => Box();\n}\n",
      },
      change: { 'z_ext.dart': "import 'box.dart';\n\n@Deprecated('extension on Box') extension BoxMore on Object {\n  Box get twin => Box();\n}\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // isDartGetter (7224) matches `get <name>` before any `={;` on the member's line, comments included. Path:
  // matchDartChainLink 6343 -> typeDartLink 6777 -> dartMemberOf finds twin -> typeDartMemberUse 6787 -> isDartGetter;
  // reader 1 fills (getFileLines z_ext.dart), reader 2 hits (7229). The comment follows the signature's `)`: no node change.
  // Parent: twin is a method, `.twin` is a tear-off, both `grow` unresolved; target: twin reads as a getter of Box, both link Box::grow.
  'DART_GETTERS (isDartGetter)': {
    memos: 'DART_GETTERS; also DART_SETTERS, DART_EXTENSION_OWNERS, DART_RETURN_TYPES on z_ext.dart',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'box.dart': 'class Box {\n  void grow() {}\n}\n',
        'a_first.dart': "import 'box.dart';\n\nvoid first() {\n  new Box().twin.grow();\n}\n",
        'b_second.dart': "import 'box.dart';\n\nvoid second() {\n  new Box().twin.grow();\n}\n",
        'z_ext.dart': "import 'box.dart';\n\nextension BoxMore on Box {\n  Box twin() /* the copy */ => this;\n}\n",
      },
      change: { 'z_ext.dart': "import 'box.dart';\n\nextension BoxMore on Box {\n  Box twin() /* get twin */ => this;\n}\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // isDartSetter (7241) matches `set <name>(` before any `={;` on the member's line, comments included. Path:
  // matchDartChainLink 6343 -> typeDartLink 6777 -> dartMemberOf accept `!isDartSetter` 7280; reader 1 fills (getFileLines
  // z_ext.dart), reader 2 hits (7246). The comment follows the getter signature: no node change. Parent: twin reads as a
  // setter, is rejected, field fallback finds nothing, both `grow` unresolved; target: twin is a Box getter, both link Box::grow.
  'DART_SETTERS (isDartSetter)': {
    memos: 'DART_SETTERS',
    spec: {
      before: {
        'pubspec.yaml': 'name: app1\n',
        'box.dart': 'class Box {\n  void grow() {}\n}\n',
        'a_first.dart': "import 'box.dart';\n\nvoid first() {\n  new Box().twin.grow();\n}\n",
        'b_second.dart': "import 'box.dart';\n\nvoid second() {\n  new Box().twin.grow();\n}\n",
        'z_ext.dart': "import 'box.dart';\n\nextension BoxMore on Box {\n  Box get twin /* set twin( */ => this;\n}\n",
      },
      change: { 'z_ext.dart': "import 'box.dart';\n\nextension BoxMore on Box {\n  Box get twin /* same copy */ => this;\n}\n" },
    },
    later: 'b_second.dart',
    options: { disabledPasses: ['flutterEdges'] },
  },
  // ---- C, C++, Objective-C and Lua ----
  // isLuaLocal (2689) says whether a Lua function is a `local`. isVisibleAcrossFiles hides a local from other files (5003-5005, applied at index.ts:2514).
  // Reader 1 fills the memo from lib.lua's line. Reader 2 hits it and posts nothing on lib.lua. luaAliasTarget reads only the ref's own file.
  // The change replaces `local` with six spaces, so the function node keeps its name, line and column (extractLuaFunctionValue, tree-sitter.ts 4894-4923).
  // Parent: both readers are unresolved. Target: both reach lib.lua:helper. The edge appears, so there is no parent edge into the edited file.
  'LUA_LOCALS (isLuaLocal)': {
    memos: 'LUA_LOCALS',
    spec: {
      before: {
        'lib.lua': 'local helper = function() return 1 end\n',
        'a_first.lua': 'function first()\n  helper()\nend\n',
        'b_second.lua': 'function second()\n  helper()\nend\n',
      },
      change: { 'lib.lua': '      helper = function() return 1 end\n' },
    },
    later: 'b_second.lua',
  },
  // isStaticCFunction (3594-3607) reads `static` from the candidate's line text with /(^|[\s;}])static\s/. The C extractor records no storage class.
  // isVisibleAcrossFiles (4956-4958) hides a static source-file function from a file that does not include it. Reader 1 fills the memo; reader 2 hits it.
  // The change edits a comment in the function body and keeps the same length, so no node changes.
  // Parent: the function is static, so both readers are unresolved. Target: it is not static, and both reach lib.c:helper (the edge appears).
  'C_STATIC_MEMO (isStaticCFunction)': {
    memos: 'C_STATIC_MEMO',
    spec: {
      before: {
        'lib.c': 'void helper(void) { /* static */ }\n',
        'a_first.c': 'void first(void) { helper(); }\n',
        'b_second.c': 'void second(void) { helper(); }\n',
      },
      change: { 'lib.c': 'void helper(void) { /* plain! */ }\n' },
    },
    later: 'b_second.c',
    catchAllC2: cppIncluders,
  },
  // cppUnnamedNamespaceSpans (3507-3586) scans for braces and reads `'` as the start of a char literal that runs to the next quote or newline. tree-sitter reads 1'0 as a digit-separated number.
  // In the parent, 1'0 hides lead's `}` and 2'0 hides a block `{`, so the scanner's span is [1,5] and covers helper (line 4). In the target, 100 and 200 close the span at line 3.
  // cppTranslationUnitLocal (3446-3447) reads the span; reader 1 fills it through readFile, and reader 2 hits it at index.ts:2514. The change is inside function bodies, at the same length.
  // Parent: helper is TU-local, so both readers are unresolved. Target: both reach lib.cpp:helper (the edge appears).
  'CPP_UNNAMED_NAMESPACES (cppUnnamedNamespaceSpans)': {
    memos: 'CPP_UNNAMED_NAMESPACES; also C_STATIC_MEMO, CPP_INCLUDE_LINES, CPP_SPECIALIZATION_ARGUMENTS on lib.cpp (unchanged values)',
    spec: {
      before: {
        'lib.cpp': "namespace {\nvoid lead() { int k = 1'0; }\n}\nvoid helper() {}\nvoid tail() { int m = 2'0; {\n}\n}\n",
        'a_first.cpp': 'void first() { helper(); }\n',
        'b_second.cpp': 'void second() { helper(); }\n',
      },
      change: { 'lib.cpp': 'namespace {\nvoid lead() { int k = 100; }\n}\nvoid helper() {}\nvoid tail() { int m = 200; {\n}\n}\n' },
    },
    later: 'b_second.cpp',
    catchAllC2: cppIncluders,
    // memo-a1-r5b: the route fell back with `unproved-synthesis-passes: cppEdges, cppTemplateEdges`.
    options: { disabledPasses: ['cppEdges', 'cppTemplateEdges'] },
  },
  // cppIncludesAfter (3488-3499) says whether a source file includes a header below a declaration. An unnamed-namespace helper is seen by such a header (seenFrom 3430-3431, then 3446-3447).
  // Reader 1 (a_first.hpp) fills lib.cpp's include list from its import nodes; reader 2 (b_second.hpp) hits it. The change fixes the two include names within their lines,
  // so only lib.cpp's import nodes change, and the readers post no graph-file|lib.cpp of their own.
  // Parent: neither header resolves, so both readers are unresolved. Target: lib.cpp includes both headers after helper, and both reach lib.cpp:helper (the edge appears).
  'CPP_INCLUDE_LINES (cppIncludesAfter)': {
    memos: 'CPP_INCLUDE_LINES; also CPP_UNNAMED_NAMESPACES, C_STATIC_MEMO, CPP_SPECIALIZATION_ARGUMENTS on lib.cpp (unchanged values)',
    spec: {
      before: {
        'lib.cpp': 'namespace { void helper() {} }\n#include "a_firsx.hpp"\n#include "b_secone.hpp"\n',
        'a_first.hpp': 'inline void first() { helper(); }\n',
        'b_second.hpp': 'inline void second() { helper(); }\n',
      },
      change: { 'lib.cpp': 'namespace { void helper() {} }\n#include "a_first.hpp"\n#include "b_second.hpp"\n' },
    },
    later: 'b_second.hpp',
    catchAllC2: `${cppIncluders}; searchCppIncludeDirs reads context.getCppIncludeDirs (import-resolver.ts:2297), likewise`,
    // memo-a1-r5b: the route fell back with `unproved-synthesis-passes: cppEdges, cppTemplateEdges`.
    options: { disabledPasses: ['cppEdges', 'cppTemplateEdges'] },
  },
  // cppTypeDecls (3464-3475) lists the type declarations of a qualified name. isCppNameAloneTarget (2852-2860) drops a candidate whose scope is a class, so a bare call cannot reach Ns::helper.
  // Both candidates are in the TU because the readers include both sources (2830). Reader 1 fills 'Ns' through getNodesByQualifiedName; reader 2 hits it at 17097.
  // The change renames the struct in ns.hpp, a third file that no edge enters. Parent: within keeps only sub/other.cpp:helper for both readers.
  // Target: there is no class Ns, so both candidates stay, and findBestMatch picks lib.cpp:Ns::helper for both readers because it is nearer.
  'CPP_TYPE_DECLS (cppTypeDecls)': {
    memos: 'CPP_TYPE_DECLS',
    spec: {
      before: {
        'ns.hpp': 'struct Ns {};\n',
        'lib.cpp': 'namespace Ns {\nvoid helper() {}\n}\n',
        'sub/other.cpp': 'void helper() {}\n',
        'a_first.cpp': '#include "lib.cpp"\n#include "sub/other.cpp"\nvoid first() { helper(); }\n',
        'b_second.cpp': '#include "lib.cpp"\n#include "sub/other.cpp"\nvoid second() { helper(); }\n',
      },
      change: { 'ns.hpp': 'struct Nx {};\n' },
    },
    later: 'b_second.cpp',
    inputKeys: [['qualified', 'Ns']],
    catchAllC2: cppIncluders,
    // memo-a1-r5b: the route fell back with `unproved-synthesis-passes: cppEdges, cppTemplateEdges`.
    options: { disabledPasses: ['cppEdges', 'cppTemplateEdges'] },
  },
  // objcSupertypesOf (9720-9740) reads the superclass with the leftmost /@interface\s+\w+\s*:\s*(\w+)/ match on mid.m's @interface line. objcHierarchyAt (9403-9423) walks from the
  // readers' `@implementation Mid` (each file makes its own class node; there are no refs to mid.m). The self-send filter (16974) keeps the helper whose owner is in the hierarchy.
  // The change writes `/**/` in place of padding, so the first match fails and the match in the comment (Other) wins. The class node and the Base extends ref keep their columns.
  // Parent: Mid : Base, so both readers reach base.m:helper. Target: Mid : Other, so both reach other.m:helper. Reader 2's parent edge goes to base.m, not to the edited file.
  'OBJC_SUPERS (objcSupertypesOf)': {
    memos: 'OBJC_SUPERS',
    spec: {
      before: {
        'mid.m': '@interface Mid    : Base /* @interface X : Other */\n@end\n',
        'base.m': '@implementation Base\n- (void)helper {}\n@end\n',
        'other.m': '@implementation Other\n- (void)helper {}\n@end\n',
        'a_first.m': '@implementation Mid\n- (void)first {\n  [self helper];\n}\n@end\n',
        'b_second.m': '@implementation Mid\n- (void)second {\n  [self helper];\n}\n@end\n',
      },
      change: { 'mid.m': '@interface Mid/**/: Base /* @interface X : Other */\n@end\n' },
    },
    later: 'b_second.m',
    options: { disabledPasses: ['rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // objcFileMembers (9550-9636) reads a file's ivar block with OBJC_IVAR_RE, which needs `name\s*;`. It strips `//` comments but not `/* */`, so it reads the `Other *_x;` line inside the block comment.
  // `[_x run]` is ref `_x.run`. matchMethodCallOn (29502-29503) types the receiver through objcMemberReceiverType (9678-9717) when the method declares no local. Reader 1 fills mid.m's table; reader 2 hits it.
  // The change writes `/**/` before the `;` at the same length, which hides the Thing ivar from the regex. The first ivar wins, so the commented Other ivar becomes the type. No node changes.
  // Parent: _x is Thing, so both readers reach thing.m:run. Target: _x is Other, so both reach other.m:run. No reader edge enters mid.m.
  'OBJC_MEMBER_TABLES (objcFileMembers)': {
    memos: 'OBJC_MEMBER_TABLES; also OBJC_CLASS_FILES and OBJC_SUPERS for Mid (unchanged values)',
    spec: {
      before: {
        'mid.m': '@interface Mid : NSObject {\n  Thing *_x    ;\n/*\n  Other *_x;\n*/\n}\n@end\n',
        'thing.m': '@implementation Thing\n- (void)run {}\n@end\n',
        'other.m': '@implementation Other\n- (void)run {}\n@end\n',
        'a_first.m': '@implementation Mid\n- (void)first {\n  [_x run];\n}\n@end\n',
        'b_second.m': '@implementation Mid\n- (void)second {\n  [_x run];\n}\n@end\n',
      },
      change: { 'mid.m': '@interface Mid : NSObject {\n  Thing *_x/**/;\n/*\n  Other *_x;\n*/\n}\n@end\n' },
    },
    later: 'b_second.m',
    options: { disabledPasses: ['rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // objcClassFiles (9645-9665) reads each class node's lines for `@interface Mid` and counts the primary files. With two primaries, it keeps only the files in the calling directory.
  // A raw `// @interface Mid` comment in extra/extra.m's `@implementation Mid` makes it a second primary, so lib/mid.m (the Thing ivar) drops out. The Base level (base.m, the Other ivar) answers instead.
  // Reader 1 fills the key Mid plus the root directory; reader 2 (same directory) hits it. The change is a same-length comment in a third file that holds no reader and no candidate.
  // Parent: both readers reach thing.m:run. Target: both reach other.m:run.
  'OBJC_CLASS_FILES (objcClassFiles)': {
    memos: 'OBJC_CLASS_FILES; also OBJC_MEMBER_TABLES and OBJC_SUPERS (unchanged values)',
    spec: {
      before: {
        'lib/mid.m': '@interface Mid : Base {\n  Thing *_x;\n}\n@end\n',
        'base.m': '@interface Base : NSObject {\n  Other *_x;\n}\n@end\n',
        'thing.m': '@implementation Thing\n- (void)run {}\n@end\n',
        'other.m': '@implementation Other\n- (void)run {}\n@end\n',
        'extra/extra.m': '@implementation Mid\n// a note in here\n@end\n',
        'a_first.m': '@implementation Mid\n- (void)first {\n  [_x run];\n}\n@end\n',
        'b_second.m': '@implementation Mid\n- (void)second {\n  [_x run];\n}\n@end\n',
      },
      change: { 'extra/extra.m': '@implementation Mid\n// @interface Mid\n@end\n' },
    },
    later: 'b_second.m',
    options: { disabledPasses: ['rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // ---- Ruby, PHP and CFML ----
  // CFML_CHAINS keys the chain by the CALLING file, so both readers are bare calls in A.cfc (per-raw-ref selection still splits them).
  // firstTotal() fills cfmlChain('A.cfc') (reads B.cfc: source|B.cfc); secondTotal() hits it in isCfmlMethodInScope (matchByExactName :16983, fuzzy :38389).
  // Change: a comment in B.cfc that cfmlChain's extends regex reads; no node. A's own extends is also a comment, so no edge enters B.cfc.
  // Parent: chain {A,B}, both calls unresolved. Target: chain {A,B,C,D}, firstTotal -> C.cfc, secondTotal -> D.cfc. Control drops D.cfc (reader 2's candidate).
  'CFML_CHAINS (cfmlChain)': {
    memos: 'CFML_CHAINS (A.cfc); reader 2 is the second call in A.cfc, so `later` names its candidate file D.cfc',
    spec: {
      before: {
        'A.cfc': 'component { // extends="B"\n    function one() {\n        firstTotal();\n    }\n    function two() {\n        secondTotal();\n    }\n}\n',
        'B.cfc': 'component { // base\n}\n',
        'C.cfc': 'component extends="D" {\n    function firstTotal() {}\n}\n',
        'D.cfc': 'component {\n    function secondTotal() {}\n}\n',
      },
      change: { 'B.cfc': 'component { // extends="C"\n}\n' },
    },
    later: 'D.cfc',
    // Key holds the reader's own file (A.cfc); the fill reads B.cfc.
    memoHit: 'same-file-producer',
  },
  // rubyAncestry('instance \0Widget') is what `Widget.new.assist` walks (matchRubyConstantPathRef -> methodOf, ruby-constant-paths.ts:353-365).
  // Reader 1 fills it, reading helpers.rb through rubyMixinsOf(Helpers); reader 2 hits it and reads only qualified|Widget and its own file.
  // Change: the `include` inside an =begin/=end block of helpers.rb (rubyMixinsOf reads raw lines); no node, and no edge enters helpers.rb.
  // Parent: ancestry [Widget, Helpers, Other], both calls unresolved. Target: [Widget, Helpers, Extra], both -> Extra::assist.
  'RUBY_ANCESTRY (rubyAncestry)': {
    memos: 'RUBY_ANCESTRY (instance Widget); also RUBY_METHOD_OWNERS (assist), unchanged value',
    spec: {
      before: {
        'a_first.rb': 'def first_entry\n  Widget.new.assist\nend\n',
        'b_second.rb': 'def second_entry\n  Widget.new.assist\nend\n',
        'widget.rb': 'class Widget\n=begin\n  include Helpers\n=end\nend\n',
        'helpers.rb': 'module Helpers\n=begin\n  include Other\n=end\nend\n',
        'extra.rb': 'module Extra\n  def assist\n  end\nend\n',
      },
      change: { 'helpers.rb': 'module Helpers\n=begin\n  include Extra\n=end\nend\n' },
    },
    later: 'b_second.rb',
    options: { disabledPasses: ['sidekiqEdges'] },
  },
  // rubyMixinsOf is keyed by declaration id; reader 2 walks its OWN ancestry key (instance Gadget) but reaches Helpers' declaration through Widget.
  // Reader 1 (`Widget.new.assist`) fills RUBY_MIXINS for Widget and Helpers (source|helpers.rb); reader 2 hits both and posts qualified|Helpers only.
  // Change: the commented `include` line of helpers.rb; no node. The only edge into another file is Gadget < Widget, into widget.rb (not edited).
  // Parent: both calls unresolved. Target: both -> Extra::assist.
  'RUBY_MIXINS (rubyMixinsOf)': {
    memos: 'RUBY_MIXINS (Helpers declaration); also RUBY_MIXINS (Widget declaration) and RUBY_METHOD_OWNERS (assist), unchanged values',
    spec: {
      before: {
        'a_first.rb': 'def first_entry\n  Widget.new.assist\nend\n',
        'b_second.rb': 'class Gadget < Widget\nend\n\ndef second_entry\n  Gadget.new.assist\nend\n',
        'widget.rb': 'class Widget\n=begin\n  include Helpers\n=end\nend\n',
        'helpers.rb': 'module Helpers\n=begin\n  include Other\n=end\nend\n',
        'extra.rb': 'module Extra\n  def assist\n  end\nend\n',
      },
      change: { 'helpers.rb': 'module Helpers\n=begin\n  include Extra\n=end\nend\n' },
    },
    later: 'b_second.rb',
    options: { disabledPasses: ['sidekiqEdges'] },
  },
  // rubyMethodsOf groups every Ruby method named `assist` by owner, once per name (getNodesByName -> name|assist).
  // Reader 1 fills it; reader 2 (`Second.new.assist`, constant path, before the pre-filter) hits it and never reads name|assist.
  // The memo's input is a node, so this change renames a method (same line); reader 2 posts none of its contacts. Includes are comments: no edge enters helpers.rb.
  // Parent: no `assist`, both calls unresolved. Target: both -> Helpers::assist (the edges appear).
  'RUBY_METHOD_OWNERS (rubyMethodsOf)': {
    memos: 'RUBY_METHOD_OWNERS (assist); also RUBY_MIXINS (Helpers declaration, unchanged value; its fill read helpers.rb)',
    spec: {
      before: {
        'a_first.rb': 'class First\n=begin\n  include Helpers\n=end\nend\n\ndef first_entry\n  First.new.assist\nend\n',
        'b_second.rb': 'class Second\n=begin\n  include Helpers\n=end\nend\n\ndef second_entry\n  Second.new.assist\nend\n',
        'helpers.rb': 'module Helpers\n  def assist_old\n  end\nend\n',
      },
      change: { 'helpers.rb': 'module Helpers\n  def assist\n  end\nend\n' },
    },
    later: 'b_second.rb',
    options: { disabledPasses: ['sidekiqEdges'] },
  },
  // rubyClassMethodOf('\0Widget\0assemble') answers `Widget.assemble` (strat1 :30113 -> rubyClassCallTarget :10513 -> findRubyClassMethod :10259).
  // Reader 1 fills it, walking Widget's commented `extend Builder` into rubyAncestry(Builder) (source|builder.rb); reader 2 hits it.
  // Change: the commented `include` of builder.rb; no node, no edge enters builder.rb (the references edges go to widget.rb, not edited).
  // Parent: [Builder, Other] has no assemble, both unresolved (strat3: no receiver word). Target: [Builder, Tools], both -> Tools::assemble.
  'RUBY_CLASS_METHODS (rubyClassMethodOf)': {
    memos: 'RUBY_CLASS_METHODS (Widget, assemble); also RUBY_CONSTANT_NAMES and RUBY_CONSTANTS_ENDING (Widget), unchanged values',
    spec: {
      before: {
        'a_first.rb': 'def first_entry\n  Widget.assemble\nend\n',
        'b_second.rb': 'def second_entry\n  Widget.assemble\nend\n',
        'widget.rb': 'class Widget\n=begin\n  extend Builder\n=end\nend\n',
        'builder.rb': 'module Builder\n=begin\n  include Other\n=end\nend\n',
        'tools.rb': 'module Tools\n  def assemble\n  end\nend\n',
      },
      change: { 'builder.rb': 'module Builder\n=begin\n  include Tools\n=end\nend\n' },
    },
    later: 'b_second.rb',
    options: { disabledPasses: ['sidekiqEdges'] },
  },
  // RUBY_CONSTANT_NAMES is one map per context of the `A::B` names (getNodeNamesOfKinds -> language-kind|["ruby",…]).
  // Reader 1 (`Gizmo.assemble`) fills it; reader 2 (`Widget.assemble`) hits it, then fills RUBY_CONSTANTS_ENDING['Widget'] itself, reading only name|Widget.
  // The input is a node name, so the change renames a compact class (same line); no node is named `Widget`, so name|Widget is unchanged. No edge enters billing_ext.rb.
  // Parent: reader 1 -> Builder::assemble, reader 2 unresolved. Target: reader 1 unresolved, reader 2 -> Builder::assemble.
  'RUBY_CONSTANT_NAMES (rubyConstantsEnding)': {
    memos: 'RUBY_CONSTANT_NAMES; reader 2 fills RUBY_CONSTANTS_ENDING (Widget) itself from the stale map',
    spec: {
      before: {
        'a_first.rb': 'module Billing\n  def first_entry\n    Gizmo.assemble\n  end\nend\n',
        'b_second.rb': 'module Billing\n  def second_entry\n    Widget.assemble\n  end\nend\n',
        'billing_ext.rb': 'class Billing::Gizmo\n=begin\n  extend Builder\n=end\nend\n',
        'builder.rb': 'module Builder\n  def assemble\n  end\nend\n',
      },
      change: { 'billing_ext.rb': 'class Billing::Widget\n=begin\n  extend Builder\n=end\nend\n' },
    },
    later: 'b_second.rb',
    inputKeys: [['language-kind', '["ruby","class"]']],
    options: { disabledPasses: ['sidekiqEdges'] },
  },
  // RUBY_CONSTANTS_ENDING['Widget'] holds the declarations whose qualified name ends in Widget (name|Widget, name|Billing::Widget).
  // Reader 1 fills it (and the names map); reader 2 hits both inside `module Billing` and gets the stale declaration.
  // The change turns `module Billing::Widget` into `class Billing::Widget` (same line): the `A::B` names map is unchanged, only this entry's node changes.
  // Parent: a module, rubyClassCallTarget has no class, both unresolved. Target: a class, its commented `extend Builder` gives both -> Builder::assemble.
  'RUBY_CONSTANTS_ENDING (rubyConstantsEnding)': {
    memos: 'RUBY_CONSTANTS_ENDING (Widget); also RUBY_CONSTANT_NAMES, unchanged value',
    spec: {
      before: {
        'a_first.rb': 'module Billing\n  def first_entry\n    Widget.assemble\n  end\nend\n',
        'b_second.rb': 'module Billing\n  def second_entry\n    Widget.assemble\n  end\nend\n',
        'billing_ext.rb': 'module Billing::Widget\n=begin\n  extend Builder\n=end\nend\n',
        'builder.rb': 'module Builder\n  def assemble\n  end\nend\n',
      },
      change: { 'billing_ext.rb': 'class Billing::Widget\n=begin\n  extend Builder\n=end\nend\n' },
    },
    later: 'b_second.rb',
    inputKeys: [['name', 'Billing::Widget']],
    options: { disabledPasses: ['sidekiqEdges'] },
  },
  // phpAncestry(['Child']) answers isPhpMethodInScope's "the owner descends from the caller" test (:10666) for `$this->helper()`.
  // Reader 1 (in Alpha) fills it (phpSupertypeQns posts source|link.php); reader 2 (in Beta) fills only its own ['Beta'] key and hits ['Child'].
  // Change: a comment on Link's class line that phpSupertypeQns' extends regex reads; no node, and every link is a comment, so no edge enters link.php.
  // Parent: {Child, Link}, both calls filtered out, unresolved. Target: {Child, Link, Alpha, Beta}, both -> Child::helper.
  'PHP_ANCESTRIES (phpAncestry)': {
    memos: 'PHP_ANCESTRIES (Child); reader 2 fills PHP_ANCESTRIES (Beta) and PHP_SUPERS for its own file only',
    spec: {
      before: {
        'a_first.php': '<?php\nclass Alpha // extends Beta\n{\n    public function first()\n    {\n        $this->helper();\n    }\n}\n',
        'b_second.php': '<?php\nclass Beta\n{\n    public function second()\n    {\n        $this->helper();\n    }\n}\n',
        'child.php': '<?php\nclass Child // extends Link\n{\n    public function helper()\n    {\n    }\n}\n',
        'link.php': '<?php\nclass Link // base\n{\n}\n',
      },
      change: { 'link.php': '<?php\nclass Link // extends Alpha\n{\n}\n' },
    },
    later: 'b_second.php',
    options: { disabledPasses: ['laravelEdges', 'testRequestEdges'] },
  },
  // phpImportedClass('Tests\Widget') says whether the class a file's `use` names is a Laravel facade (strat2 :30287).
  // Reader 1 fills it (isPhpFacadeName -> phpSupertypeQns posts source|tests/Widget.php); reader 2 hits it. The `use` lines sit in /* */ (phpFileScope reads raw text), so no import edge.
  // Change: a comment on the test class's line, read by phpSupertypeQns; no node. Production code skips the test class, so no edge enters tests/Widget.php.
  // Parent: not a facade, strat2 keeps only the skipped test class, strat3 takes Other\Widget::assemble at 0.7. Target: a facade, strat2 takes it at 0.8.
  'PHP_IMPORTED_CLASSES (phpImportedClass)': {
    memos: 'PHP_IMPORTED_CLASSES (Tests\\Widget); also PHP_CLASS_IMPORTS and PHP_FILE_SCOPES for reader 2\'s own file',
    spec: {
      before: {
        'a_first.php': '<?php\n/*\nuse Tests\\Widget;\n*/\nfunction first_entry($widget)\n{\n    $widget->assemble();\n}\n',
        'b_second.php': '<?php\n/*\nuse Tests\\Widget;\n*/\nfunction second_entry($widget)\n{\n    $widget->assemble();\n}\n',
        'other.php': '<?php\nnamespace Other;\n\nclass Widget\n{\n    public function assemble()\n    {\n    }\n}\n',
        'tests/Widget.php': '<?php\nnamespace Tests;\n\nclass Widget // extends \\Support\\Proxy\n{\n    public function assemble()\n    {\n    }\n}\n',
      },
      change: { 'tests/Widget.php': '<?php\nnamespace Tests;\n\nclass Widget // extends \\Support\\Facade\n{\n    public function assemble()\n    {\n    }\n}\n' },
    },
    later: 'b_second.php',
    options: { disabledPasses: ['laravelEdges', 'testRequestEdges'] },
  },
  // ---- Java, Kotlin, Scala, Swift and C# ----
  // JVM_PACKAGES: every package a Java/Kotlin/Scala namespace node declares; isJavaOutsideImport (2932-2955) calls an import outside the project when no prefix of it is one of them.
  // Reader 1 (`new Widget()` in a_first.java, matchReferenceInner 38882) fills it with getNodesByKind('namespace') (2946); reader 2 hits it at 2943 and reads no namespace node itself (jvmImportedDeclarations asks qualified org.ext::Widget / org::ext::Widget only).
  // The memo input is a node, so the change renames the only node of Ext.java, a namespace node no ref points at; Widget.java and the readers stay unchanged.
  // Parent: org.ext is a project package, so both readers name-match lib::Widget (same package). Target: the import is outside, so both are unresolved.
  'JVM_PACKAGES (isJavaOutsideImport)': {
    memos: 'JVM_PACKAGES',
    spec: {
      before: {
        'Ext.java': 'package org.ext;\n',
        'Widget.java': 'package lib;\n\npublic class Widget {\n}\n',
        'a_first.java': 'package lib;\n\nimport org.ext.Widget;\n\npublic class First {\n    void run() {\n        new Widget();\n    }\n}\n',
        'b_second.java': 'package lib;\n\nimport org.ext.Widget;\n\npublic class Second {\n    void run() {\n        new Widget();\n    }\n}\n',
      },
      change: { 'Ext.java': 'package net.ext;\n' },
    },
    later: 'b_second.java',
    inputKeys: [['node-kind', 'namespace']],
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: rnEventEdgesList, rnXPlatEdges`.
    options: { disabledPasses: ['springEdges', 'testRequestEdges', 'rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // JAVA_ANCESTORS: the names a Java type extends, all the way up; isJavaTypeVisible (4669-4676) asks it for the type an anonymous class instantiates, to judge a nested candidate.
  // Reader 1 (`new Inner()` inside `new Base() {}` in a_first.java) fills key Base, reading the headers of Base.java and Mid.java; reader 2 (same shape in b_second.java) hits key Base.
  // Base and Mid name their supertype in a header comment (javaHeaderSupertypes 4476 reads raw text), so the change edits a comment in Mid.java: no node changes, no ref points into Mid.java.
  // Parent: both `new Inner()` -> Holder::Inner (Holder is an ancestor of Base). Target: both unresolved.
  'JAVA_ANCESTORS (javaAncestorNames)': {
    memos: 'JAVA_ANCESTORS',
    spec: {
      before: {
        'Holder.java': 'public class Holder {\n    public static class Inner {\n    }\n}\n',
        'Base.java': 'public class Base\n    // extends Mid\n{\n}\n',
        'Mid.java': 'public class Mid\n    // extends Holder\n{\n}\n',
        'a_first.java': 'public class First {\n    void go() {\n        new Base() {\n            void run() {\n                new Inner();\n            }\n        };\n    }\n}\n',
        'b_second.java': 'public class Second {\n    void go() {\n        new Base() {\n            void run() {\n                new Inner();\n            }\n        };\n    }\n}\n',
      },
      change: { 'Mid.java': 'public class Mid\n    // extends Keeper\n{\n}\n' },
    },
    later: 'b_second.java',
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: rnEventEdgesList, rnXPlatEdges`.
    options: { disabledPasses: ['springEdges', 'testRequestEdges', 'rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // SCALA_OBJECT_PACKAGES: the package a file's `package object` opens, keyed by that file; isScalaPackageObjectMemberVisible (4764), in the matchByExactName filter at 17074, compares it with the reader's package.
  // Reader 1 fills key Algebra.scala; reader 2 hits it. A `package zzz` line in a block comment counts as a package clause (scalaPackageClauses 4756), so the object reads as zzz.algebra.
  // The change edits only that comment line, so no node changes. The candidate helper is in the edited file, so the change makes the edges appear (no parent edge points into Algebra.scala).
  // Parent: both helper() unresolved. Target: both -> helper in Algebra.scala.
  'SCALA_OBJECT_PACKAGES (scalaPackageObjectPackage)': {
    memos: 'SCALA_OBJECT_PACKAGES',
    spec: {
      before: {
        'Algebra.scala': 'package object algebra {\n  def helper(): Int = 1\n}\n/*\npackage zzz\n*/\n',
        'a_first.scala': 'package algebra\n\nclass First {\n  def run(): Int = helper()\n}\n',
        'b_second.scala': 'package algebra\n\nclass Second {\n  def run(): Int = helper()\n}\n',
      },
      change: { 'Algebra.scala': 'package object algebra {\n  def helper(): Int = 1\n}\n/*\npacking zzz\n*/\n' },
    },
    later: 'b_second.scala',
  },
  // JAVA_SUPERS: the names a Java type header extends or implements; isJavaMethodInScope (5960-5977), the matchByExactName filter for a bare call, walks it from the class around the call.
  // Reader 1 (bare helper() in First) fills keys First and Base; reader 2 fills key Second itself and hits key Base. Every supertype is written in a header comment, which javaSupertypesOf (5993-5994) reads, so no extends edge points into Base.java.
  // The change edits the comment in Base.java: no node changes.
  // Parent: both helper() -> Owner::helper. Target: both unresolved.
  'JAVA_SUPERS (javaSupertypesOf)': {
    memos: 'JAVA_SUPERS',
    spec: {
      before: {
        'Owner.java': 'public class Owner {\n    public void helper() {\n    }\n}\n',
        'Base.java': 'public class Base\n    // extends Owner\n{\n}\n',
        'a_first.java': 'public class First\n    // extends Base\n{\n    void run() {\n        helper();\n    }\n}\n',
        'b_second.java': 'public class Second\n    // extends Base\n{\n    void run() {\n        helper();\n    }\n}\n',
      },
      change: { 'Base.java': 'public class Base\n    // extends Other\n{\n}\n' },
    },
    later: 'b_second.java',
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: rnEventEdgesList, rnXPlatEdges`.
    options: { disabledPasses: ['springEdges', 'testRequestEdges', 'rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // KOTLIN_LAMBDA_RECEIVERS: the receiver a lambda passed to `single` runs with, read from Dsl.kt's last parameter type and then the typealias line in Alias.kt (receiverOf 8179-8191 reads that line raw, comments included).
  // Reader 1 (setup() in a_first.kt) fills key single inside its own kotlinBraceFrames fill (8143); reader 2 fills its own frames for b_second.kt, hits key single, and isKotlinMemberReachable (8268-8269) finds Module in the hierarchy.
  // The change edits the comment in Alias.kt: no node changes (a type_alias node has no signature), and no ref points at Def (Kotlin parameter types emit no type refs).
  // Parent: both setup() -> Module::setup. Target: both unresolved.
  'KOTLIN_LAMBDA_RECEIVERS (kotlinLambdaReceiver)': {
    memos: 'KOTLIN_LAMBDA_RECEIVERS; also KOTLIN_RECEIVER_TYPES (isKotlinMemberReachable 8269 asks it; its fill read Alias.kt with comments stripped)',
    spec: {
      before: {
        'Module.kt': 'class Module {\n    fun setup() {}\n}\n',
        'Dsl.kt': 'fun single(definition: Def) {}\n',
        'Alias.kt': 'typealias Def /* = Module.() -> Unit */ = () -> Unit\n',
        'a_first.kt': 'fun first() {\n    single {\n        setup()\n    }\n}\n',
        'b_second.kt': 'fun second() {\n    single {\n        setup()\n    }\n}\n',
      },
      change: { 'Alias.kt': 'typealias Def /* = Holder.() -> Unit */ = () -> Unit\n' },
    },
    later: 'b_second.kt',
    options: { disabledPasses: ['closureCollEdges', 'kotlinExpectActual', 'rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // SWIFT_DECLS: the supertypes every declaration and extension of a Swift type names; swiftHierarchyAt (8456-8473) walks it for isSwiftCallTarget (8586), the bare-call filter (16969, 38402).
  // Both readers sit in `extension Shared`, so both ask key Shared: reader 1 fills it (reading the class header in Shared.swift), reader 2 hits it. swiftHeadOf (8429) strips comments, so the change edits the class header itself.
  // The class node does not change (no signature); only Shared.swift's own inheritance ref changes, and no ref points into Shared.swift (an extension emits no ref to its type).
  // Parent: both helper() -> Owner::helper. Target: both unresolved.
  'SWIFT_DECLS (swiftDeclOf)': {
    memos: 'SWIFT_DECLS',
    spec: {
      before: {
        'Owner.swift': 'class Owner {\n    func helper() {}\n}\n',
        'Shared.swift': 'class Shared: Owner {\n}\n',
        'a_first.swift': 'extension Shared {\n    func first() {\n        helper()\n    }\n}\n',
        'b_second.swift': 'extension Shared {\n    func second() {\n        helper()\n    }\n}\n',
      },
      change: { 'Shared.swift': 'class Shared: Other {\n}\n' },
    },
    later: 'b_second.swift',
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: closureCollEdges, rnEventEdgesList`.
    options: { disabledPasses: ['closureCollEdges', 'rnEventEdgesList', 'rnXPlatEdges'] },
  },
  // SCALA_SUPERS: the names a Scala type header extends; isScalaMemberInScope (8682-8690) walks it from the class around a bare call.
  // Reader 1 fills keys First and Base; reader 2 fills key Second and hits key Base. Supertypes sit in header block comments, which scalaSupertypesOf (8870-8885) reads, so no extends edge points into Base.scala.
  // The change edits the comment in Base.scala: no node changes.
  // Parent: both helper() -> Owner::helper. Target: both unresolved.
  'SCALA_SUPERS (scalaSupertypesOf)': {
    memos: 'SCALA_SUPERS; also SCALA_PACKAGE_OBJECTS (scalaImportedSupertypes 8921 always asks it; its fill read Base.scala through fileContains)',
    spec: {
      before: {
        'Owner.scala': 'class Owner {\n  def helper(): Unit = ()\n}\n',
        'Base.scala': 'class Base /* extends Owner */ {\n}\n',
        'a_first.scala': 'class First /* extends Base */ {\n  def run(): Unit = helper()\n}\n',
        'b_second.scala': 'class Second /* extends Base */ {\n  def run(): Unit = helper()\n}\n',
      },
      change: { 'Base.scala': 'class Base /* extends Other */ {\n}\n' },
    },
    later: 'b_second.scala',
  },
  // SCALA_PACKAGE_OBJECTS: every `package object X extends Y` in the project, read from raw source (8899-8905, comments included); scalaImportedSupertypes (8919-8925) adds Y for code in package X.
  // Reader 1 fills it; reader 2 fills its own SCALA_IMPORTED_SUPERS entry for b_second.scala (package util), hits this memo, and so sees Owner as a supertype in scope.
  // The change edits a comment line in Notes.scala: no node changes, no ref points into Notes.scala.
  // Parent: both helper() -> Owner::helper. Target: both unresolved.
  'SCALA_PACKAGE_OBJECTS (scalaPackageObjects)': {
    memos: 'SCALA_PACKAGE_OBJECTS',
    spec: {
      before: {
        'Owner.scala': 'class Owner {\n  def helper(): Unit = ()\n}\n',
        'Notes.scala': 'object Notes {\n}\n// package object util extends Owner\n',
        'a_first.scala': 'package util\n\nclass First {\n  def run(): Unit = helper()\n}\n',
        'b_second.scala': 'package util\n\nclass Second {\n  def run(): Unit = helper()\n}\n',
      },
      change: { 'Notes.scala': 'object Notes {\n}\n// package object util extends Other\n' },
    },
    later: 'b_second.scala',
  },
  // CSHARP_SUPERS: the names a C# type header derives from; csharpTypesAround (8988-9001), from isCsharpMemberInScope (8978) in the bare-call filter (16972), walks it.
  // Reader 1 fills keys First and Base; reader 2 fills key Second and hits key Base. Bases sit in header comments, which csharpSupertypesOf (9041-9052) reads, so no edge points into Base.cs.
  // The change edits the comment in Base.cs: no node changes.
  // Parent: both Helper() -> Owner::Helper. Target: both unresolved.
  'CSHARP_SUPERS (csharpSupertypesOf)': {
    memos: 'CSHARP_SUPERS; also CSHARP_STATIC_USINGS entry dir:. (isCsharpMemberInScope 8977 asks it first; its fill read every .cs file, Base.cs included)',
    spec: {
      before: {
        'Owner.cs': 'public class Owner\n{\n    public void Helper() { }\n}\n',
        'Base.cs': 'public class Base\n    // Base : Owner\n{\n}\n',
        'a_first.cs': 'public class First\n    // First : Base\n{\n    public void Run() { Helper(); }\n}\n',
        'b_second.cs': 'public class Second\n    // Second : Base\n{\n    public void Run() { Helper(); }\n}\n',
      },
      change: { 'Base.cs': 'public class Base\n    // Base : Other\n{\n}\n' },
    },
    later: 'b_second.cs',
    catchAllC2: csharpProjects,
    options: { disabledPasses: ['mediatrEdges'] },
  },
  // CSHARP_STATIC_USINGS: the types a C# file sees through `using static`; entry dir:. (csharpProjectStaticUsings 9091-9107) holds every `global using static`, read from raw text, comments included.
  // Reader 1 fills dir:. (its unownedInputReads read every .cs file); reader 2 fills its own key b_second.cs and hits dir:. through readInputMemo, which replays only the project-file operation.
  // The change edits the block comment in Statics.cs (same length): no node changes, no ref points into Statics.cs.
  // Parent: both Helper() -> Tools::Helper. Target: both unresolved.
  'CSHARP_STATIC_USINGS (csharpStaticUsings)': {
    memos: 'CSHARP_STATIC_USINGS (entry dir:., through readInputMemo)',
    spec: {
      before: {
        'Tools.cs': 'public class Tools\n{\n    public static void Helper() { }\n}\n',
        'Statics.cs': 'public class Statics\n{\n}\n/*\nglobal using static Lib.Tools;\n*/\n',
        'a_first.cs': 'public class First\n{\n    public void Run() { Helper(); }\n}\n',
        'b_second.cs': 'public class Second\n{\n    public void Run() { Helper(); }\n}\n',
      },
      change: { 'Statics.cs': 'public class Statics\n{\n}\n/*\nglobal using static Lib.Tooly;\n*/\n' },
    },
    later: 'b_second.cs',
    catchAllC2: csharpProjects,
    options: { disabledPasses: ['mediatrEdges'] },
  },
  // CSHARP_TYPE_ARITY: how many type parameters a C# type declares, keyed by node id; csharpTypeArityFits (9299), in the matchByExactName filter (17080), drops a type whose arity differs from the written one.
  // csharpDeclaredArity (9262) takes the FIRST `class Cache<...>` in the declaration; `class/**/Cache<T>` does not match, so the body comment decides. Reader 1 fills key Cache; reader 2 hits it.
  // The change edits that comment line (no node changes). Cache.cs holds the candidate, so the change makes the edges appear; Cache is in the global namespace, so isCsharpNestedTypeInScope (9314) and isCsharpTypeVisible (9200) return before they read Cache.cs.
  // Parent: both `new Cache<int>()` unresolved (declared arity 2). Target: both -> Cache.
  'CSHARP_TYPE_ARITY (csharpDeclaredArity)': {
    memos: 'CSHARP_TYPE_ARITY',
    spec: {
      before: {
        'Cache.cs': 'public class/**/Cache<T>\n{\n    // class Cache<T, U>\n}\n',
        'a_first.cs': 'public class First\n{\n    public void Run() { var c = new Cache<int>(); }\n}\n',
        'b_second.cs': 'public class Second\n{\n    public void Run() { var c = new Cache<int>(); }\n}\n',
      },
      change: { 'Cache.cs': 'public class/**/Cache<T>\n{\n    // class Cache<T>\n}\n' },
    },
    later: 'b_second.cs',
    options: { disabledPasses: ['mediatrEdges'] },
  },
  // CSHARP_ANCESTORS: the names a C# type derives from, through every partial part, keyed by qualified name; isCsharpNestedTypeInScope (9325) asks it for each type around a ref.
  // Both readers sit in `partial class Shared` in namespace App, so both ask key App::Shared: reader 1 fills it (reading Mid.cs for the base of Mid), reader 2 hits it. Bases sit in header comments, which csharpAncestorNames (9345-9351) reads.
  // The change edits the comment in Mid.cs: no node changes, no ref points into Mid.cs.
  // Parent: both `new Inner()` -> App::Holder::Inner. Target: both unresolved.
  'CSHARP_ANCESTORS (csharpAncestorNames)': {
    memos: 'CSHARP_ANCESTORS; also CSHARP_GLOBAL_USINGS (isCsharpTypeVisible 9203 -> csharpNamespaceScope; its fill read every .cs file, Mid.cs included)',
    spec: {
      before: {
        'Holder.cs': 'namespace App\n{\n    public class Holder\n    {\n        public class Inner { }\n    }\n}\n',
        'Mid.cs': 'namespace App\n{\n    public class Mid\n        // : Holder\n    {\n    }\n}\n',
        'a_first.cs': 'namespace App\n{\n    public partial class Shared\n        // : Mid\n    {\n        public void First() { var x = new Inner(); }\n    }\n}\n',
        'b_second.cs': 'namespace App\n{\n    public partial class Shared\n    {\n        public void Second() { var x = new Inner(); }\n    }\n}\n',
      },
      change: { 'Mid.cs': 'namespace App\n{\n    public class Mid\n        // : Keeper\n    {\n    }\n}\n' },
    },
    later: 'b_second.cs',
    catchAllC2: csharpProjects,
    options: { disabledPasses: ['mediatrEdges'] },
  },
  // ---- Rust (crates, modules, paths) ----
  // RUST_DEPENDENCIES decides which crate names Cargo.toml [dependencies] lists; reader 1's `let pick = helpers::helper1`
  // fills it (rustShadowingLocal 12940 -> rustPathTarget 12991 -> rustWalkModules 12299), reader 2 hits it and posts no
  // source|Cargo.toml. Change touches only Cargo.toml (no node). Parent: `helpers` is a dependency -> outside -> unresolved;
  // target: no such dependency -> 2015 fallback (13041-13048) -> src/lib.rs -> src/helpers.rs -> calls edge appears in both.
  'RUST_DEPENDENCIES (rustDependencyCrates)': {
    memos: 'RUST_DEPENDENCIES; also RUST_CRATE_GRAPHS, RUST_CRATES (through the RUST_DEPENDENCIES fill)',
    spec: {
      before: {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nhelpers = "1"\n',
        'src/lib.rs': 'mod a_first;\nmod b_second;\nmod helpers;\n',
        'src/helpers.rs': 'pub fn helper1() {}\n',
        'src/a_first.rs': 'pub fn first() {\n    let pick = helpers::helper1;\n    pick();\n}\n',
        'src/b_second.rs': 'pub fn second() {\n    let pick = helpers::helper1;\n    pick();\n}\n',
      },
      change: {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nserde = "1"\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoFramework,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_CRATE_GRAPHS holds the crate name read from Cargo.toml [package]; reader 1's `demo::helpers::helper1` fills it,
  // reader 2 hits it at rustWalkModules 12297 (`first === crate.name` -> rustLibModule) and posts no source|Cargo.toml.
  // Change renames the package (no node; no [workspace], so cargo-aliases stays empty and the witness is unchanged).
  // Parent: both readers -> src/helpers.rs helper1; target: walk and 2015 fallback fail -> unresolved (edge into helpers.rs vanishes).
  'RUST_CRATE_GRAPHS (rustCrateGraph)': {
    memos: 'RUST_CRATE_GRAPHS; also RUST_CRATES, RUST_DEPENDENCIES',
    spec: {
      before: {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': 'mod a_first;\nmod b_second;\nmod helpers;\n',
        'src/helpers.rs': 'pub fn helper1() {}\n',
        'src/a_first.rs': 'pub fn first() {\n    let pick = demo::helpers::helper1;\n    pick();\n}\n',
        'src/b_second.rs': 'pub fn second() {\n    let pick = demo::helpers::helper1;\n    pick();\n}\n',
      },
      change: {
        'Cargo.toml': '[package]\nname = "renamed"\nversion = "0.1.0"\nedition = "2021"\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoFramework,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_USES holds a file's `use` paths; reader 1's body `use crate::facade::helper1 as pick` makes rustModuleItems(facade)
  // (12341) fill it for src/facade.rs, reader 2 hits it and posts no source|src/facade.rs. The `use` sits in a macro body,
  // so the change edits no node. No Cargo.toml (no rust framework, no scope|project).
  // Parent: both readers -> src/impl_one.rs helper1; target: -> src/impl_two.rs helper1.
  'RUST_USES (rustUsesOf)': {
    memos: 'RUST_USES; also RUST_PATH_LOADERS, RUST_FILES_BY_DIR, RUST_WALKED_ITEMS',
    spec: {
      before: {
        'src/lib.rs': 'mod a_first;\nmod b_second;\nmod facade;\nmod impl_one;\nmod impl_two;\n',
        'src/facade.rs': 'wrap! {\n    pub use crate::impl_one::helper1;\n}\n',
        'src/impl_one.rs': 'pub fn helper1() {}\n',
        'src/impl_two.rs': 'pub fn helper1() {}\n',
        'src/a_first.rs': 'pub fn first() {\n    use crate::facade::helper1 as pick;\n    pick();\n}\n',
        'src/b_second.rs': 'pub fn second() {\n    use crate::facade::helper1 as pick;\n    pick();\n}\n',
      },
      change: {
        'src/facade.rs': 'wrap! {\n    pub use crate::impl_two::helper1;\n}\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoCrates,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_PATH_DECLS holds the `#[path]` file each `mod` of a file loads; reader 1 fills it for src/lib.rs through
  // rustSubmodule 12184-12191 (rustPathDeclsIn 11884), reader 2 hits it and posts no source|src/lib.rs. The attribute string
  // is blanked for RUST_USES, so only this memo differs; the change edits no node. Parent: `util` = impl_one.rs ->
  // impl_one helper1; target: `util` = impl_two.rs -> impl_two helper1.
  'RUST_PATH_DECLS (rustPathDeclsIn)': {
    memos: 'RUST_PATH_DECLS; also RUST_USES, RUST_PATH_LOADERS, RUST_FILES_BY_DIR',
    spec: {
      before: {
        'src/lib.rs': 'mod a_first;\nmod b_second;\n#[path = "impl_one.rs"]\nmod util;\n',
        'src/impl_one.rs': 'pub fn helper1() {}\n',
        'src/impl_two.rs': 'pub fn helper1() {}\n',
        'src/a_first.rs': 'pub fn first() {\n    use crate::util::helper1 as pick;\n    pick();\n}\n',
        'src/b_second.rs': 'pub fn second() {\n    use crate::util::helper1 as pick;\n    pick();\n}\n',
      },
      change: {
        'src/lib.rs': 'mod a_first;\nmod b_second;\n#[path = "impl_two.rs"]\nmod util;\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoCrates,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_PATH_LOADERS holds which files' `#[path]` mods load a file; reader 1 fills it for src/util/facade.rs at
  // rustSuperModule 12258 -> rustPathClaim, reader 2 hits it and posts no source|src/zz_more.rs. The change edits an
  // attribute string (no node) so two mods load facade.rs and the claim is lost. Parent: `super` = other ->
  // src/other/impl_x.rs helper1; target: dir-based super = src/lib.rs -> src/impl_x.rs helper1.
  'RUST_PATH_LOADERS (rustPathLoaders)': {
    memos: 'RUST_PATH_LOADERS; also RUST_PATH_LOADS, RUST_PATH_DECLS, RUST_USES, RUST_FILES_BY_DIR',
    spec: {
      before: {
        'src/lib.rs': 'mod a_first;\nmod b_second;\nmod other;\nmod impl_x;\n',
        'src/impl_x.rs': 'pub fn helper1() {}\n',
        'src/other.rs': '#[path = "util/facade.rs"]\nmod facade;\n',
        'src/other/impl_x.rs': 'pub fn helper1() {}\n',
        'src/util/facade.rs': 'wrap! {\n    pub use super::impl_x::helper1;\n}\n',
        'src/zz_more.rs': '#[path = "util/facade.txt"]\nmod again;\n',
        'src/a_first.rs': 'pub fn first() {\n    use crate::other::facade::helper1 as pick;\n    pick();\n}\n',
        'src/b_second.rs': 'pub fn second() {\n    use crate::other::facade::helper1 as pick;\n    pick();\n}\n',
      },
      change: {
        'src/zz_more.rs': '#[path = "util/facade.rs"]\nmod again;\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoCrates,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_PATH_LOADS holds, per crate, each file the `#[path]` mods load; reader 1 fills it (its own file is not placed by
  // name), reader 2 fills its own RUST_PATH_LOADERS entry, then hits RUST_PATH_LOADS and posts no source|src/zz_loader.rs.
  // The change edits attribute strings (no node). Parent: no claim -> super = src/lib.rs -> src/impl_x.rs helper1;
  // target: zz_loader claims both readers -> super = zz_loader -> src/zz_loader/impl_x.rs helper1.
  'RUST_PATH_LOADS (rustPathLoads)': {
    memos: 'RUST_PATH_LOADS; also RUST_PATH_LOADERS, RUST_FILES_BY_DIR, RUST_PATH_DECLS, RUST_USES',
    spec: {
      before: {
        'src/lib.rs': 'mod zz_loader;\nmod impl_x;\n',
        'src/impl_x.rs': 'pub fn helper1() {}\n',
        'src/zz_loader.rs': '#[path = "a_first.txt"]\nmod first_mod;\n#[path = "b_second.txt"]\nmod second_mod;\n',
        'src/zz_loader/impl_x.rs': 'pub fn helper1() {}\n',
        'src/a_first.rs': 'pub fn first() {\n    use super::impl_x::helper1 as pick;\n    pick();\n}\n',
        'src/b_second.rs': 'pub fn second() {\n    use super::impl_x::helper1 as pick;\n    pick();\n}\n',
      },
      change: {
        'src/zz_loader.rs': '#[path = "a_first.rs"]\nmod first_mod;\n#[path = "b_second.rs"]\nmod second_mod;\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoCrates,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_FILES_BY_DIR holds the files of a directory; reader 1 fills it for `src` at rustPlacedByName 11999, reader 2
  // iterates the hit and posts no path-exists|src/main.rs. The change adds src/main.rs (a new file, no existing node edited)
  // whose `mod` lines place both readers by name. Parent: claimed by zz_loader -> src/zz_loader/impl_x.rs helper1;
  // target: placed by main.rs -> super = crate root -> src/impl_x.rs helper1.
  'RUST_FILES_BY_DIR (rustFilesIn)': {
    memos: 'RUST_FILES_BY_DIR; also RUST_PATH_LOADERS, RUST_PATH_LOADS, RUST_PATH_DECLS, RUST_USES',
    spec: {
      before: {
        'src/lib.rs': 'mod zz_loader;\nmod impl_x;\n',
        'src/impl_x.rs': 'pub fn helper1() {}\n',
        'src/zz_loader.rs': '#[path = "a_first.rs"]\nmod first_mod;\n#[path = "b_second.rs"]\nmod second_mod;\n',
        'src/zz_loader/impl_x.rs': 'pub fn helper1() {}\n',
        'src/a_first.rs': 'pub fn first() {\n    use super::impl_x::helper1 as pick;\n    pick();\n}\n',
        'src/b_second.rs': 'pub fn second() {\n    use super::impl_x::helper1 as pick;\n    pick();\n}\n',
      },
      change: {
        'src/main.rs': 'mod a_first;\nmod b_second;\nmod impl_x;\nfn main() {}\n',
      },
    },
    later: 'src/b_second.rs',
    inputKeys: [['source-order', '']],
    catchAllC2: cargoCrates,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_WALKED_ITEMS holds the items a written type path walks to, keyed by the file and text that write it; reader 1's
  // `h.w.run()` reads field type `crate::types::Widget` written in src/holder.rs (matchRustWrittenReceiverCall 35712 ->
  // rustFieldValue 14853 -> rustTypeLookup 14291), reader 2 hits the same key and posts no source|src/types.rs. The change
  // edits a macro-body `use` (no node). Parent: {impl_a, impl_b} -> impl_b::Widget::run edge; target: {impl_a} -> none.
  'RUST_WALKED_ITEMS (rustWalkedItems)': {
    memos: 'RUST_WALKED_ITEMS; also RUST_PATH_LOADERS and RUST_USES of src/holder.rs, RUST_CRATES, RUST_DEPENDENCIES, RUST_DECLARED_FIELDS',
    spec: {
      before: {
        'src/lib.rs': 'mod a_first;\nmod b_second;\nmod holder;\nmod impl_a;\nmod impl_b;\nmod types;\n',
        'src/impl_a.rs': 'pub struct Widget;\n',
        'src/impl_b.rs': 'pub struct Widget;\nimpl Widget {\n    pub fn run(&self) {}\n}\n',
        'src/holder.rs': 'pub struct Holder {\n    pub w: crate::types::Widget,\n}\n',
        'src/types.rs': 'wrap! {\n    pub use crate::impl_a::Widget;\n    pub use crate::impl_b::Widget;\n}\n',
        'src/a_first.rs': 'pub fn first(h: crate::holder::Holder) {\n    h.w.run();\n}\n',
        'src/b_second.rs': 'pub fn second(h: crate::holder::Holder) {\n    h.w.run();\n}\n',
      },
      change: {
        'src/types.rs': 'wrap! {\n    pub use crate::impl_a::Widget;\n    pub use crate::impl_a::Widget;\n}\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoCrates,
    // memo-a1-r5c: the route fell back with `unproved-synthesis-passes: tauriEdges`.
    options: { disabledPasses: ['tauriEdges'] },
  },
  // ---- Rust (impls, fields, aliases) ----
  // RUST_IMPL_HEADERS: per method id, the `impl Trait for Type` header above the method, read with getFileLines (13294-13314).
  // Reader 1 (`s.shout()` on a `String`) fills it for ext.rs `shout` in rustOutsideTypeCall's filter (15467-15471) and posts
  // source|ext.rs; reader 2 hits it, sees trait `Fmt` (no project trait), stays unresolved, reads no ext.rs. The change rewrites the
  // impl line only (an impl is no node; same length). Parent: both unresolved. Target: both -> ext.rs `String::shout` (instance-method 0.85).
  'RUST_IMPL_HEADERS (rustTraitImplHeader)': {
    memos: 'RUST_IMPL_HEADERS; also RUST_TRAIT_OF on ext.rs',
    spec: {
      before: {
        'a_first.rs': 'pub trait Ext {}\n\nfn first(s: String) {\n    s.shout();\n}\n',
        'b_second.rs': 'pub trait Ext {}\n\nfn second(s: String) {\n    s.shout();\n}\n',
        'ext.rs': 'impl Fmt for String {\n    fn shout(&self) {}\n}\n',
      },
      change: {
        'ext.rs': 'impl Ext for String {\n    fn shout(&self) {}\n}\n',
      },
    },
    later: 'b_second.rs',
    catchAllC2: cargoCrates,
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_SCOPES: per file, the blanked text and blocks of a Rust file, read with readFile (13978-13992). Reader 1 fills it for
  // ext.rs in rustDelegatesToOwn (15435-15441): `Self::shout(` in the body says String has its own `shout`, so the impl is dropped;
  // reader 2 hits it (and RUST_IMPL_HEADERS), stays unresolved, reads no ext.rs. The change edits a middle body line of `shout`
  // (same length, no node). Parent: both unresolved. Target: both -> ext.rs `String::shout` (instance-method 0.85).
  'RUST_SCOPES (rustScopesOf)': {
    memos: 'RUST_SCOPES; also RUST_IMPL_HEADERS, RUST_TRAIT_OF on ext.rs',
    spec: {
      before: {
        'a_first.rs': 'pub trait Ext {}\n\nfn first(s: String) {\n    s.shout();\n}\n',
        'b_second.rs': 'pub trait Ext {}\n\nfn second(s: String) {\n    s.shout();\n}\n',
        'ext.rs': 'impl Ext for String {\n    fn shout(&self) {\n        Self::shout(self);\n    }\n}\n',
      },
      change: {
        'ext.rs': 'impl Ext for String {\n    fn shout(&self) {\n        Self::shoot(self);\n    }\n}\n',
      },
    },
    later: 'b_second.rs',
    catchAllC2: cargoCrates,
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_TRAIT_IMPLS: whether the trait's file holds `impl Greet for String`, read through RUST_SCOPES (15262-15301). Reader 1
  // fills it (false) in rustProvidedMethod (15310-15322) after rustHasBody fills RUST_SCOPES(greet.rs) and posts source|greet.rs;
  // reader 2 hits it, stays unresolved, reads no greet.rs. The change rewrites the empty impl line (no node; no implements ref,
  // as neither type is a struct of the file). Parent: both unresolved. Target: both -> greet.rs `Greet::greet` (instance-method 0.85).
  'RUST_TRAIT_IMPLS (rustTraitImplemented)': {
    memos: 'RUST_TRAIT_IMPLS; also RUST_SCOPES, RUST_TRAIT_OF on greet.rs',
    spec: {
      before: {
        'a_first.rs': 'pub trait Greet {}\n\nfn first(s: String) {\n    s.greet();\n}\n',
        'b_second.rs': 'pub trait Greet {}\n\nfn second(s: String) {\n    s.greet();\n}\n',
        'greet.rs': 'pub trait Greet {\n    fn greet(&self) {}\n}\n\nimpl Greet for Strong {}\n',
      },
      change: {
        'greet.rs': 'pub trait Greet {\n    fn greet(&self) {}\n}\n\nimpl Greet for String {}\n',
      },
    },
    later: 'b_second.rs',
    catchAllC2: cargoCrates,
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_TYPE_MEMBERS: per type id and member, what `Widget::build` reaches: inherent fns first, the first by file path (13076-13098).
  // Reader 1 fills it in rustPathTarget (13052-13056) and posts source|src/m_impls.rs through isRustTraitImplMethod; reader 2 misses
  // RUST_PATH_TARGETS (keyed by its own file), hits this memo, reads no m_impls.rs. The change rewrites the impl header (no node).
  // Parent: both -> src/y_impls.rs `Widget::build` (import 0.9). Target: both -> src/m_impls.rs `Widget::build` (import 0.9).
  'RUST_TYPE_MEMBERS (rustTypeMember)': {
    memos: 'RUST_TYPE_MEMBERS',
    spec: {
      before: {
        'src/lib.rs': 'mod widget;\n',
        'src/widget.rs': 'pub struct Widget;\n',
        'src/a_first.rs': 'use crate::widget::Widget;\n\nfn first() {\n    Widget::build();\n}\n',
        'src/b_second.rs': 'use crate::widget::Widget;\n\nfn second() {\n    Widget::build();\n}\n',
        'src/m_impls.rs': 'impl Fmt for Widget {\n    pub fn build() {}\n}\n',
        'src/y_impls.rs': 'impl Widget {\n    pub fn build() {}\n}\n',
      },
      change: {
        'src/m_impls.rs': 'impl Widget {\n    pub fn build() {}\n}\n',
      },
    },
    later: 'src/b_second.rs',
    catchAllC2: cargoCrates,
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_DECLARED_FIELDS: per struct id, its fields' written types, read through RUST_SCOPES of the struct's file (15111-15159).
  // Reader 1 (`self.engine.start()` in an `impl Car`) fills it in rustFieldValue (14870) and posts source|car.rs; reader 2 hits it
  // (and RUST_SCOPES, RUST_USE_PATHS, RUST_USES of car.rs) and reads no car.rs. The change rewrites the field type on the struct's
  // middle line (same length; Rust fields are no nodes). Parent: both -> engine.rs `Engine::start` (0.9). Target: both -> driver.rs `Driver::start`.
  'RUST_DECLARED_FIELDS (rustDeclaredFields)': {
    memos: 'RUST_DECLARED_FIELDS; also RUST_SCOPES, RUST_USE_PATHS, RUST_USES on car.rs',
    spec: {
      before: {
        'a_first.rs': 'impl Car {\n    fn first(&self) {\n        self.engine.start();\n    }\n}\n',
        'b_second.rs': 'impl Car {\n    fn second(&self) {\n        self.engine.start();\n    }\n}\n',
        'car.rs': 'pub struct Car {\n    pub engine: Engine,\n}\n',
        'engine.rs': 'pub struct Engine;\n\nimpl Engine {\n    pub fn start(&self) {}\n}\n',
        'driver.rs': 'pub struct Driver;\n\nimpl Driver {\n    pub fn start(&self) {}\n}\n',
      },
      change: {
        'car.rs': 'pub struct Car {\n    pub engine: Driver,\n}\n',
      },
    },
    later: 'b_second.rs',
    catchAllC2: cargoCrates,
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_USE_PATHS: per file, the names its `use`s bind and the block each binds in, read through RUST_SCOPES (14163-14183). Reader 1
  // fills it for car.rs when rustTypeLookup reads the field type `Engine` where the struct is written (15542) and posts source|car.rs;
  // reader 2 hits it: the `use` sits in macro braces, so it binds nothing at the struct and `Engine` names no type. The change swaps
  // braces for parens in a token tree (no import node). Parent: both unresolved. Target: both -> parts.rs `Turbine::start` (0.9).
  'RUST_USE_PATHS (rustUseBindings)': {
    memos: 'RUST_USE_PATHS; also RUST_DECLARED_FIELDS, RUST_SCOPES on car.rs',
    spec: {
      before: {
        'a_first.rs': 'impl Car {\n    fn first(&self) {\n        self.engine.start();\n    }\n}\n',
        'b_second.rs': 'impl Car {\n    fn second(&self) {\n        self.engine.start();\n    }\n}\n',
        'car.rs': 'pub struct Car {\n    pub engine: Engine,\n}\n\nitems! { use crate::parts::Turbine as Engine; }\n',
        'parts.rs': 'pub struct Turbine;\n\nimpl Turbine {\n    pub fn start(&self) {}\n}\n',
      },
      change: {
        'car.rs': 'pub struct Car {\n    pub engine: Engine,\n}\n\nitems!( use crate::parts::Turbine as Engine; );\n',
      },
    },
    later: 'b_second.rs',
    catchAllC2: cargoCrates,
    options: { disabledPasses: ['tauriEdges'] },
  },
  // RUST_ALIAS_IMPL_METHODS: per type and method, the inherent methods of impls of the type's aliases, read through rustAliasTarget
  // on RUST_SCOPES of the alias's file (15327-15350, 15376). Reader 1 (`w.build()` on a `Widget`) fills it in rustTypedMethodCall
  // (15604) and posts source|z_alias.rs; reader 2 hits the empty list, stays unresolved, reads no z_alias.rs. The change rewrites the
  // alias's right side (same length; no signature, no ref). Parent: both unresolved. Target: both -> y_impl.rs `Alias::build` (0.85).
  'RUST_ALIAS_IMPL_METHODS (rustAliasImplMethods)': {
    memos: 'RUST_ALIAS_IMPL_METHODS',
    spec: {
      before: {
        'a_first.rs': 'fn first(w: Widget) {\n    w.build();\n}\n',
        'b_second.rs': 'fn second(w: Widget) {\n    w.build();\n}\n',
        'widget.rs': 'pub struct Widget;\n',
        'y_impl.rs': 'impl Alias {\n    pub fn build(&self) {}\n}\n',
        'z_alias.rs': 'pub type Alias = Wodget;\n',
      },
      change: {
        'z_alias.rs': 'pub type Alias = Widget;\n',
      },
    },
    later: 'b_second.rs',
    catchAllC2: cargoCrates,
    options: { disabledPasses: ['tauriEdges'] },
  },
  // Dropped after two tries (reasons also in the census rows):
  // - ESM_EXPORT_LISTS and TS_GLOBAL_SCOPES: the edge-vanishing form fell back with
  //   `unselected-incident-edge` (memo-a1-red3); the edge-appearing form passed (memo-a1-red4).
  // - CPP_STEM_HEADERS: the two-reader case fell back with `unselected-incident-edge` in
  //   memo-a1-r5b and again with a typedef in the header (memo-a1-r6a); its control passed.
};

function fillerOnly(spec: MemoCase, later: string): MemoCase {
  const before = { ...spec.before };
  delete before[later];
  return { before, change: spec.change };
}

describe.runIf(process.platform === 'linux')('name-matcher memos, group A1: every reader posts the memo reads', () => {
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

  for (const [name, c] of Object.entries(cases)) {
    test(`${name}: a later reader in another file sees the change through the keyed patch`, async () => {
      const run = await runMemoCase(c.spec, c.options);
      expectKeyedTargetParity(run);
      expectSecondReaderPostings(run, c.spec, c.inputKeys, {
        ...(c.catchAllC2 ? { resolverScopeProject: 'c2' as const } : {}), ...(c.memoHit ? { memoHit: c.memoHit } : {}),
      });
    }, 120_000);

    // Companion control: the filling reader alone, so the change and the
    // keyed route are proven apart from the later reader.
    test(`${name}: control, the filling reader alone sees the change`, async () => {
      expectKeyedTargetParity(await runMemoCase(fillerOnly(c.spec, c.later), c.options));
    }, 120_000);
  }
});
