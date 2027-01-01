/**
 * Reference Resolution Orchestrator
 *
 * Coordinates all reference resolution strategies.
 */

import * as path from 'path';
import { Language, Node, UnresolvedReference, Edge } from '../types';
import { QueryBuilder } from '../db/queries';
import { SynthesisStage } from '../db/synthesis-stage';
import type { IndexProgress } from '../extraction';
import {
  UnresolvedRef,
  ResolvedRef,
  ResolutionResult,
  ResolutionContext,
  FrameworkResolver,
  ImportMapping,
  isSupertypeTarget,
  isInheritanceRef,
  isImportableKind,
  isPythonLookupProbe,
  CPP_DEFINE_SIGNATURE,
  freezeResolutionFileLines,
} from './types';
import { cargoManifestFields, isPythonSelfCall, matchJsStoreBindingCall, isUnresolvedJsMemberCall, matchObjectPathCall, thisScopeCaller, isVisibleAcrossFiles, matchReference, matchByFilePath, matchFunctionRef, matchDottedCallChain, matchScopedCallChain, matchMethodCall, sameLanguageFamily, crossesCodeBoundary, gateLanguageMatch, dumpNameMatcherProfile, clearNameMatcherMemos, isRustNameInScope, isRustForeignImplCallable, isRustCallUnreachable, isRustTraitImplMember, isRustOtherTypesMethod, isRustPathCallReachable, rustChainedCallByName, matchRustUseBoundName, CASE_INSENSITIVE_LANGUAGES, isDartMemberRead, matchDartMemberRead, isDartChainLink, matchDartChainLink, isDartAnnotation, matchDartAnnotation, isStdMethodName, isGoUnknownQualified, isGoProjectLocalCall, GO_STDLIB_PACKAGES, isGoBareName, goTypePositionTarget, goDotImportedSupertype, GO_TYPE_KINDS, matchGoAssertedCall, matchGoBuiltinReceiverCall, matchGoIndexedCall, matchGoChainedCall, preferGoBuildTwin, isGoAssertedLocal, isGoLocallyBound, isPythonFromImportModule, pythonFunctionModuleAlias, pythonAttrRefResolves, matchPythonTypedLocalCall, isImportShadowedByJsBinding, isImportShadowedByPythonBinding, crossesWorkspaceRoot, isManualMockPath, isTestSuitePath, matchNewReceiverCall, newReceiverClass, NEW_RECEIVER_SHAPE, isGuessedRecordAccessor, matchKotlinReceiverChain } from './name-matcher';
import { isPythonImportStatementModule } from './name-matcher';
import { isJsThisCall } from './name-matcher';
import { isVisibleCppMacro, clearCppMacroVisibility } from './cpp-macro-visibility';
import { isCppConstructorRef, matchCppConstructor } from './cpp-constructor';
import { isRefusedDeepThisTarget } from './name-matcher';
import { isLexicalBindingOfJsThisCall } from './name-matcher';
import { isCppDeclaredTypeRef, isCppSupertypeRef, matchCppDeclaredType, matchCppSupertype, clearCppSupertypeMemos } from './cpp-supertypes';
import { gateSwiftTypeTarget, clearSwiftTypeVisibility, swiftExtendedConformances } from './swift-type-visibility';
import { clearDartLibraryMemos } from './dart-libraries';
import { clearVbnetReceiverMemos, isVbMemberRead, isVbPathCall, matchVbMemberRead, matchVbPathCall, vbProjectSettings } from './vbnet-receivers';
import {
  clearPascalScopeMemos, gatePascalCall, isPascalInheritedCall, isPascalParenlessRef, isPascalSystemCall, matchPascalHelperCall,
  matchPascalInheritedCall, matchPascalNestedCall, matchPascalParenlessRef, matchPascalSystemCall,
} from './pascal-scope';
import { gateTypeParameter, clearTypeParameterMemos } from './type-parameters';
import { gateDartLocal, clearDartLocalScopeMemos } from './dart-local-scope';
import { preferPythonImplementation, clearPythonOverloadMemos } from './python-overloads';
import { clearCppTypeAliasMemos } from './cpp-type-aliases';
import { adoptProjectScans, readProjectScans, type ProjectScans } from './project-scans';
import { clearCppIncluderMemos } from './cpp-includers';
import { clearCMacroRenames } from './c-macro-renames';
import { isObjcDeclaredTypeRef, matchByExactName } from './name-matcher';
import { pythonSelfCallReaches } from './name-matcher';
import { csharpProjectSettings, goUnreadFileDeclares, witnessGoUnreadMethod } from './name-matcher';
import { clearCFeatureVariantMemos } from './c-feature-variants';
import { comparePaths, contentClass, contentClassesOfBytes, contentFamilyOf, DECLARATION_FILES_CLASS, hasContentClassExtension, MANUAL_MOCKS_CLASS } from './content-classes';
import type { StagedContentClasses } from '../shared/content-class-stage';
import { clearAmbientModuleMemos, ambientModuleDeclarations, isDeclarationFile } from './ambient-modules';
import { matchShopifyThemeFile } from './shopify-themes';
import { isJsSuperCallLanguage, isJsSuperCallSite, matchJsSuperCall } from './js-super-calls';
import { CLASS_EXPRESSION_REF_LANGUAGES, isCommonJsExportedClass, isJsClassExpression, writtenIn, type ClassExpressionIndex } from './js-class-expressions';
import { clearRubyConstantPathMemos, matchRubyConstantPathRef } from './ruby-constant-paths';
import { importsBoundTo, importsReadBy } from './import-lookup';
import { resolveViaImport, resolvePhpImportedStaticCall, resolvePhpQualifiedClassRef, resolveTsQualifiedTypeRef, resolveJvmImport, extractImportMappings, extractReExports, CPP_COMPILE_DB_FILES, readCompileDbIncludeDirs, isPhpIncludePathRef, isCobolCopybookRef, isNixPathImportRef, isDartImportRef, isLuaRequireRef, isJsPathImportRef, isBoundToOutOfRepoImport, reachesAmbientModule, importBindingTail, clearImportResolverMemos, resolveImportPath, isExternalImport, pythonImportsInScope, ESM_IMPORT_LANGUAGES, jsModuleFile, getPythonModuleLayout, pythonRootFingerprint, PYTHON_TOOL_CONFIGS, pythonReopenScope, pythonScriptModuleScope, pythonPackageImporters, moduleDefaultExport, isJsFamilyFile, isModuleBindingName, packageJsonMain } from './import-resolver';
import { ResolverPool, poolStartBeforeFirstBatch, poolStartSettled, resolveWorkersWorthStarting, shouldEngageAdaptively } from './resolver-pool';
import { resolveAliasBinding } from './alias-binding';
import { detectFrameworks, getAllFrameworkResolvers, getResolvingFrameworks } from './frameworks';
import { clearCodeIgniterControllerFiles } from './frameworks/codeigniter';
import { expressResolveIsNoop, expressResolver } from './frameworks/express';
import { goResolver } from './frameworks/go';
import { reactResolveIsNoop, reactResolver } from './frameworks/react';
import { reactRouterReferenceVerb, reactRouterResolver } from './frameworks/react-router';
import { clearDeclaredDependencies } from './frameworks/package-deps';
import { synthesizeCallbackEdges } from './callback-synthesizer';
import { loadWebRoot, PROJECT_CONFIG_FILENAME, webRootFromText } from '../project-config';
import { folderOf, inferPhpWebRoots, phpWebRootSnapshot, phpWebRootsMoved } from './php-web-root';
import { PHP_DOCUMENT_ROOT } from '../extraction/languages/php';
import { createYielder, type MaybeYield } from './cooperative-yield';
import { FlowChange, planParameterFlows, stockParameterFlowRecords } from './parameter-flow';
import { MAX_SOURCE_FILE_SIZE_BYTES, withoutLongRuns } from '../file-limits';
import { admitSourceReads } from '../shared/snapshot';
import { inputOperationKey, openInputRecording, type ReplayInputChecks } from '../shared/witnesses';
import { DetectionReads, detectionEntryKind, recordDetection, type DetectionPart } from '../shared/framework-detection';
import {
  captureInputMemo, contextReads, createInputReader, csharpProjectFileNames, firstVbProjectFile, frameworkDetectionReads,
  goModuleReads, inputStat, isNpmPackageName, lastWorkspaceDiscovery, pythonRootSetReads, readInputMemo, readResolverSource, replayInputMemo,
  unownedInputReads,
  type ContextReads, type InputReader,
} from './input-reader';
import { harnessWholeGraphSynthesis, type SharedPhaseObserver } from '../shared/phases';
import { countSyncWork, enterSyncResolve } from '../shared/sync-record';
import type { BaseBuildProgress } from '../shared/base-build-progress';
import type { GoFuncFieldSynthesis } from '../shared/go-func-field-replay';
import { fingerprintReferenceProbe, FRAMEWORK_NOOP_VERSION, type ReferenceOutcome, type ReferenceWitnesses } from '../shared/reference-witnesses';
import type { ReplayReferenceFeed, ReplayReferenceWindow, ReplayReferenceWrites } from '../shared/replay-references';
import { safeJsonParse } from '../utils';
import type { DeferredReferencePhase, ResolutionProducers } from '../shared/resolution-producers';
import { INPUT_OPERATION_POSTING_KIND, writeDerivedReads, type ResolutionDependencyCapture } from '../shared/resolution-dependencies';
import type { ReplayDependencyOutcomes } from '../shared/replay-dependency-outcomes';
import { planSharedParameterFlows } from '../shared/scoped-parameter-flow';
import { EditShapeRefusal } from '../shared/edit-shape-exit';
import { runScopedPostExtract } from '../shared/scoped-post-extract';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { observeResolutionContext } from './dependency-reads';
import { readPythonLookup } from './import-resolver';

function snapshotFrameworkResult(result: ResolvedRef | null): unknown {
  return result && { ...result, original: { ...result.original, rowId: undefined } };
}

function hasWitnessedFrameworkReads(framework: FrameworkResolver): boolean {
  return framework === reactResolver || framework === goResolver;
}

function supportsFrameworkNoop(framework: FrameworkResolver): boolean {
  return framework === expressResolver || framework === reactResolver || framework === reactRouterResolver;
}

function frameworkNoop(framework: FrameworkResolver, ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (ref.language !== 'typescript' || ref.referenceKind !== 'calls') return false;
  if (framework === expressResolver) return expressResolveIsNoop(ref.referenceName);
  if (framework === reactRouterResolver) return reactRouterReferenceVerb(ref) === null;
  return framework === reactResolver && reactResolveIsNoop(ref, context);
}

/** How many names a file outside the node cache is asked for one query at a time, before it is read whole. */
const NAMED_LOOKUPS_BEFORE_READ = 16;
import { createHash } from 'crypto';
import { aliasConfigFields, type AliasMap } from './path-aliases';
import {
  findGoModuleForImport, goModuleLayoutKeys, goModulePackageDir, isIgnoredGoModuleDir, loadGoModule, type GoModule,
} from './go-module';
import { loadWorkspacePackagesAndManifests, workspaceFingerprint, workspacePackageDirOf, type ManifestDiscovery, type WorkspacePackages } from './workspace-packages';
import {
  declaredClass, declaredPackageKey, DECLARED_PACKAGE_KIND, inventoryKey, inventoryNames, manifestNames, PACKAGE_INVENTORY_KIND,
  readInputText, SCOPE_MANIFESTS, type ManifestNames,
} from './manifest-scope';
import { logDebug } from '../errors';
import { stripCommentsForRegex } from './strip-comments';
import type { CrossFileNodes, PythonRoots, ReExport, StagedPythonRoots } from './types';
import { iterateWithoutObjectDataMembers, withoutObjectDataMembers } from './object-members';
import { resurrectRefFromDroppedEdge } from './resurrect-ref';
import { LRUCache } from './lru-cache';
import { isTestPath } from '../search/query-utils';
import { JS_BUILT_INS } from './js-builtins';
import { builtinModules } from 'module';
import { nodesNamed } from './nodes-around';

const NODE_BUILTINS = new Set(builtinModules);

/** Node kinds that can declare supertypes (extends/implements). */
const SUPERTYPE_BEARING_KINDS = new Set<Node['kind']>([
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum',
]);

/**
 * The only edges resolving a reference reads (getSupertypes' walk). The batch
 * loop commits a batch that made any of these before the next batch fans out;
 * its other edges land while that batch resolves. A resolution strategy that
 * reads another edge kind must be added here.
 */
const RESOLUTION_READ_EDGE_KINDS: Edge['kind'][] = ['implements', 'extends'];

// SUPERTYPE_TARGET_KINDS (the kinds an extends/implements edge may TARGET)
// lives in ./types — the name-matcher needs the same set to restrict its
// candidate pool before ranking. It is deliberately wider than
// SUPERTYPE_BEARING_KINDS above, which is about the DECLARING side.

/**
 * Languages whose chained static-factory/fluent calls defer to the conformance
 * second pass. Dotted-receiver languages resolve via matchDottedCallChain; the
 * `::`-receiver ones (Rust) via matchScopedCallChain.
 */
const CHAIN_LANGUAGES = new Set(['java', 'kotlin', 'csharp', 'swift', 'rust', 'go', 'scala', 'dart', 'objc', 'pascal']);
const SCOPED_CHAIN_LANGUAGES = new Set(['rust']);

/** Languages whose `this.m()` the extractor records by the bare method name (isJsThisCall). */
const JS_SELF_CALL_LANGUAGES = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro']);

/** The extractor's chained-receiver encoding: `<inner>().<method>`. */
const CHAIN_SHAPE = /^(.+)\(\)\.(\w+)$/;

/** PHP `$this->prop->method()` encoded as `this->prop.method` — no `()`, so CHAIN_SHAPE misses it. */
const PHP_PROP_SHAPE = /^this->\w+\.\w+$/;

/** A CFML call on a construction, `a.b.Batch().init` (#2652); CFML names may hold `$` (`$init`). */
const CFML_CONSTRUCTED_CALL = /^([A-Za-z_$][\w$.-]*)\(\)\.([A-Za-z_$][\w$]*)$/;

/**
 * How many files that import a changed module by default a sync reads the
 * edges of, when the module forwards its default from another file, to see
 * whether they still land on it (changedDefaultExports).
 */
const DEFAULT_READER_SAMPLE_FILES = 8;

/**
 * Bound the entries in the lookup working set. The larger cache values
 * have a separate payload budget. CODEGRAPH_RESOLVER_CACHE_SIZE sets
 * the entry-count limit.
 */
const DEFAULT_CACHE_LIMIT = 5_000;
function resolveCacheLimit(): number {
  const raw = process.env.CODEGRAPH_RESOLVER_CACHE_SIZE;
  if (!raw) return DEFAULT_CACHE_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_CACHE_LIMIT;
}

const NODE_LIST_CACHE_BUDGET = { max: 32_768, measure: (nodes: Node[]) => nodes.length };
// Keep per-file lookup indexes usable for large generated source files.
const FILE_NODE_CACHE_BUDGET = { ...NODE_LIST_CACHE_BUDGET, max: 65_536 };
// Project-wide names can return many rows and recur across unrelated files.
const NAME_CACHE_BUDGET = { ...NODE_LIST_CACHE_BUDGET, max: 131_072 };
const SOURCE_CACHE_WEIGHT_LIMIT = 32 * 1024 * 1024;

// Re-export types
export * from './types';

// Pre-built Sets for O(1) built-in lookups (allocated once, shared across all instances)
const REACT_HOOKS = new Set([
  'useState', 'useEffect', 'useContext', 'useReducer', 'useCallback',
  'useMemo', 'useRef', 'useLayoutEffect', 'useImperativeHandle', 'useDebugValue',
]);

const PYTHON_BUILT_INS = new Set([
  'print', 'len', 'range', 'str', 'int', 'float', 'list', 'dict', 'set', 'tuple',
  'open', 'input', 'type', 'isinstance', 'hasattr', 'getattr', 'setattr',
  'super', 'self', 'cls', 'None', 'True', 'False',
]);

/**
 * The rest of Python's builtins: functions, types, constants and the exception
 * and warning classes. Unlike PYTHON_BUILT_INS, a name here is the builtin only
 * where the file can't mean anything else by it (isUnboundPythonBuiltin):
 * projects define their own `TimeoutError`, `ConnectionError`, `format` or
 * `filter` all the time.
 */
const PYTHON_BUILTIN_NAMES = new Set([
  'abs', 'aiter', 'all', 'anext', 'any', 'ascii', 'bin', 'bool', 'breakpoint', 'bytearray', 'bytes',
  'callable', 'chr', 'classmethod', 'compile', 'complex', 'delattr', 'dict', 'dir', 'divmod', 'enumerate',
  'eval', 'exec', 'filter', 'float', 'format', 'frozenset', 'getattr', 'globals', 'hasattr', 'hash', 'help',
  'hex', 'id', 'input', 'int', 'isinstance', 'issubclass', 'iter', 'len', 'list', 'locals', 'map', 'max',
  'memoryview', 'min', 'next', 'object', 'oct', 'open', 'ord', 'pow', 'print', 'property', 'range', 'repr',
  'reversed', 'round', 'set', 'setattr', 'slice', 'sorted', 'staticmethod', 'str', 'sum', 'super', 'tuple',
  'type', 'vars', 'zip', '__import__', 'Ellipsis', 'NotImplemented', 'exit', 'quit', 'copyright', 'credits',
  'license',
  'BaseException', 'BaseExceptionGroup', 'Exception', 'ExceptionGroup', 'GeneratorExit', 'KeyboardInterrupt',
  'SystemExit', 'ArithmeticError', 'FloatingPointError', 'OverflowError', 'ZeroDivisionError', 'AssertionError',
  'AttributeError', 'BufferError', 'EOFError', 'ImportError', 'ModuleNotFoundError', 'LookupError', 'IndexError',
  'KeyError', 'MemoryError', 'NameError', 'UnboundLocalError', 'OSError', 'EnvironmentError', 'IOError',
  'WindowsError', 'BlockingIOError', 'ChildProcessError', 'ConnectionError', 'BrokenPipeError',
  'ConnectionAbortedError', 'ConnectionRefusedError', 'ConnectionResetError', 'FileExistsError',
  'FileNotFoundError', 'InterruptedError', 'IsADirectoryError', 'NotADirectoryError', 'PermissionError',
  'ProcessLookupError', 'TimeoutError', 'ReferenceError', 'RuntimeError', 'NotImplementedError',
  'PythonFinalizationError', 'RecursionError', 'StopAsyncIteration', 'StopIteration', 'SyntaxError',
  'IndentationError', 'TabError', 'SystemError', 'TypeError', 'ValueError', 'UnicodeError',
  'UnicodeDecodeError', 'UnicodeEncodeError', 'UnicodeTranslateError',
  'Warning', 'BytesWarning', 'DeprecationWarning', 'EncodingWarning', 'FutureWarning', 'ImportWarning',
  'PendingDeprecationWarning', 'ResourceWarning', 'RuntimeWarning', 'SyntaxWarning', 'UnicodeWarning',
  'UserWarning',
]);

const PYTHON_BUILT_IN_TYPES = new Set([
  'list', 'dict', 'set', 'tuple', 'str', 'int', 'float', 'bool',
  'bytes', 'bytearray', 'frozenset', 'object', 'super',
]);

const PYTHON_BUILT_IN_METHODS = new Set([
  'append', 'extend', 'insert', 'remove', 'pop', 'clear', 'sort', 'reverse', 'copy',
  'update', 'keys', 'values', 'items', 'get',
  'add', 'discard', 'union', 'intersection', 'difference',
  'split', 'join', 'strip', 'lstrip', 'rstrip', 'replace', 'lower', 'upper',
  'startswith', 'endswith', 'find', 'index', 'count', 'encode', 'decode',
  'format', 'isdigit', 'isalpha', 'isalnum',
  'read', 'write', 'readline', 'readlines', 'close', 'flush', 'seek',
]);

const GO_BUILT_INS = new Set([
  'make', 'new', 'len', 'cap', 'append', 'copy', 'delete', 'close',
  'panic', 'recover', 'print', 'println', 'complex', 'real', 'imag',
  'error', 'nil', 'true', 'false', 'iota',
  'int', 'int8', 'int16', 'int32', 'int64',
  'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr',
  'float32', 'float64', 'complex64', 'complex128',
  'string', 'bool', 'byte', 'rune', 'any',
]);

/** What a Pascal typecast's name resolves to: `TFoo(x)` casts, it doesn't call (see createEdges). */
const PASCAL_CAST_TARGET_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'interface', 'enum', 'type_alias']);

/** The values a TypeScript type may share its name with in its file, which a call or `new` of the name means. */
const TYPE_COMPANION_VALUE_KINDS: ReadonlySet<string> = new Set(['function', 'class', 'component', 'constant', 'variable']);

/**
 * The RTL's unit namespaces, as it spells them. Spelled otherwise, a
 * receiver is most likely a variable that hides one (`data.GetObjectFrom`,
 * `rest.EngineAdd`); only `system.` is the System unit's in any case.
 */
const PASCAL_UNIT_PREFIXES = [
  'System.', 'Winapi.', 'Vcl.', 'Fmx.', 'Data.', 'Datasnap.',
  'Soap.', 'Xml.', 'Web.', 'REST.', 'FireDAC.', 'IBX.',
  'IdHTTP', 'IdTCP', 'IdSSL',
];

/** Lowercased: Pascal names ignore case. */
const PASCAL_BUILT_INS = new Set([
  'System', 'SysUtils', 'Classes', 'Types', 'Variants', 'StrUtils',
  'Math', 'DateUtils', 'IOUtils', 'Generics.Collections', 'Generics.Defaults',
  'Rtti', 'TypInfo', 'SyncObjs', 'RegularExpressions',
  'SysInit', 'Windows', 'Messages', 'Graphics', 'Controls', 'Forms',
  'Dialogs', 'StdCtrls', 'ExtCtrls', 'ComCtrls', 'Menus', 'ActnList',
  'WriteLn', 'Write', 'ReadLn', 'Read', 'Inc', 'Dec', 'Ord', 'Chr',
  'Length', 'SetLength', 'High', 'Low', 'Assigned', 'FreeAndNil',
  'Format', 'IntToStr', 'StrToInt', 'FloatToStr', 'StrToFloat',
  'Trim', 'UpperCase', 'LowerCase', 'Pos', 'Copy', 'Delete', 'Insert',
  'Now', 'Date', 'Time', 'DateToStr', 'StrToDate',
  'Raise', 'Exit', 'Break', 'Continue', 'Abort',
  'True', 'False', 'nil', 'Self', 'Result',
  'Create', 'Destroy', 'Free',
  'TObject', 'TComponent', 'TPersistent', 'TInterfacedObject',
  'TList', 'TStringList', 'TStrings', 'TStream', 'TMemoryStream', 'TFileStream',
  'Exception', 'EAbort', 'EConvertError', 'EAccessViolation',
  'IInterface', 'IUnknown',
].map((name) => name.toLowerCase()));

const C_BUILT_INS = new Set([
  // Standard C library functions
  'printf', 'fprintf', 'sprintf', 'snprintf', 'scanf', 'fscanf', 'sscanf',
  'malloc', 'calloc', 'realloc', 'free',
  'memcpy', 'memmove', 'memset', 'memcmp', 'memchr',
  'strlen', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strcmp', 'strncmp',
  'strstr', 'strchr', 'strrchr', 'strtok', 'strdup',
  'fopen', 'fclose', 'fread', 'fwrite', 'fgets', 'fputs', 'fputc', 'fgetc',
  'feof', 'ferror', 'fflush', 'fseek', 'ftell', 'rewind',
  'exit', 'abort', 'atexit', 'atoi', 'atol', 'atof', 'strtol', 'strtoul', 'strtod',
  'qsort', 'bsearch',
  'abs', 'labs', 'rand', 'srand',
  'sin', 'cos', 'tan', 'sqrt', 'pow', 'log', 'log10', 'exp', 'ceil', 'floor', 'fabs',
  'time', 'clock', 'difftime', 'mktime', 'localtime', 'gmtime', 'strftime', 'asctime',
  'assert', 'errno',
  'perror', 'remove', 'rename', 'tmpfile', 'tmpnam',
  'getenv', 'system',
  'signal', 'raise',
  'setjmp', 'longjmp',
  'va_start', 'va_end', 'va_arg', 'va_copy',
  'NULL', 'EOF', 'BUFSIZ', 'FILENAME_MAX', 'RAND_MAX', 'EXIT_SUCCESS', 'EXIT_FAILURE',
  'size_t', 'ptrdiff_t', 'wchar_t', 'intptr_t', 'uintptr_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t',
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'FILE',
  // POSIX additions commonly seen
  'stat', 'lstat', 'fstat', 'open', 'close', 'read', 'write', 'pipe',
  'fork', 'exec', 'waitpid', 'getpid', 'getppid', 'kill', 'sleep', 'usleep',
  'pthread_create', 'pthread_join', 'pthread_mutex_lock', 'pthread_mutex_unlock',
  'dlopen', 'dlsym', 'dlclose',
]);

const CPP_BUILT_INS = new Set([
  // iostream objects (often used without std:: prefix via using)
  'cout', 'cin', 'cerr', 'clog', 'endl', 'flush', 'ws',
  'std', // the namespace itself when used as std::something
  // Common C++ keywords that leak as references
  'nullptr', 'true', 'false', 'this', 'sizeof', 'alignof', 'typeid',
  'static_cast', 'dynamic_cast', 'reinterpret_cast', 'const_cast',
  'make_unique', 'make_shared', 'make_pair',
  'move', 'forward', 'swap',
]);

/**
 * The module-config files at the project root a resolver reads, present or not
 * (#2977): `codegraph.json` for its PHP `webRoot` (#3298).
 */
const MODULE_CONFIG_ROOT_FILES = ['tsconfig.json', 'jsconfig.json', 'tsconfig.base.json', 'go.mod', 'Cargo.toml', ...CPP_COMPILE_DB_FILES, PROJECT_CONFIG_FILENAME] as const;

/**
 * Project-relative config path → `<digest>@<stamp>`: a digest of what
 * resolution reads from it (see `moduleConfigDigest`) and the stamp of the file
 * it was read from (see `moduleConfigEntry`), 'absent' for one not there. An
 * older engine wrote the digest alone. A key ending in one of the listings
 * below stands for the C# or VB.NET project files of its folder (see
 * `projectListingEntry`).
 */
export type ModuleConfigSnapshot = Record<string, string>;

/**
 * The snapshot key of a folder's C# project files (`src/*.{csproj,props}`) and
 * of its VB.NET project files (`src/*.{vbproj}`). No file either listing names
 * ends in `}`, so no file's key is one of these.
 */
const CSHARP_PROJECT_LISTING = '*.{csproj,props}';
const VB_PROJECT_LISTING = '*.{vbproj}';
/** A C# or VB.NET project file, or a folder's listing of them. */
const PROJECT_INPUT = /(?:\.(?:csproj|props|vbproj)|\*\.\{(?:csproj,props|vbproj)\})$/i;

/** A stored snapshot's files (see `getModuleConfigSnapshot`); an index without one, or one an older engine wrote, has none. */
export function parseModuleConfigSnapshot(stored: string | null): ModuleConfigSnapshot {
  if (!stored) return {};
  try {
    const parsed = JSON.parse(stored) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as ModuleConfigSnapshot;
  } catch {
    return {};
  }
}

/**
 * Each of `files` (absolute) as the project sees it now, keyed by its
 * project-relative path, and the project files each listing among them names.
 */
function moduleConfigSnapshot(projectRoot: string, files: Iterable<string>, previous: ModuleConfigSnapshot): ModuleConfigSnapshot {
  const snapshot: ModuleConfigSnapshot = {};
  const pending = [...files];
  for (let i = 0; i < pending.length; i++) {
    const abs = pending[i]!;
    const rel = path.relative(projectRoot, abs).replace(/\\/g, '/');
    if (rel in snapshot) continue;
    const listing = path.basename(abs);
    if (listing === CSHARP_PROJECT_LISTING || listing === VB_PROJECT_LISTING) {
      const { entry, names } = projectListingEntry(path.dirname(abs), listing === CSHARP_PROJECT_LISTING, previous[rel]);
      snapshot[rel] = entry;
      for (const name of names) pending.push(path.join(path.dirname(abs), name));
      continue;
    }
    // A config outside the project (an `extends` into node_modules or a parent
    // folder) is read where it is; the key stays relative so the index moves.
    snapshot[rel] = moduleConfigEntry(abs, previous[rel], projectRoot);
  }
  return snapshot;
}

// A permission change can alter the resolver's answer without changing file
// bytes or directory entries. Such a change leaves mtime and size untouched.
function projectInputStamp(stat: { mtimeMs: number; size: number; ctimeMs: number; mode: number }): string {
  return `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.mode}`;
}

/**
 * One folder's listing entry: a digest of the project file names resolution
 * reads there (C#: every `.csproj` and `.props`, as a set; VB.NET: the first
 * `.vbproj` in directory order) and the folder's stamp, 'absent' for none.
 * Adding, removing or renaming a file moves a folder's stamp, so a folder
 * whose stamp hasn't moved isn't listed again, and its project files carry on
 * from the snapshot before; otherwise the names come back for their files to
 * join this one.
 */
function projectListingEntry(dir: string, csharp: boolean, previous: string | undefined): { entry: string; names: string[] } {
  const stat = inputStat(dir);
  if (!stat?.isDirectory()) return { entry: 'absent', names: [] };
  const stamp = projectInputStamp(stat);
  if (previous?.endsWith(`@${stamp}`)) return { entry: previous, names: [] };
  const input = createInputReader(dir, undefined, { trace: false });
  const names = csharp ? csharpProjectFileNames(input, '.').sort() : [firstVbProjectFile(input, '.')].filter((name): name is string => name !== null);
  const digest = names.length === 0 ? 'absent' : createHash('sha256').update(JSON.stringify(names)).digest('hex').slice(0, 16);
  return { entry: `${digest}@${stamp}`, names };
}

/**
 * One file's snapshot entry. Every sync looks at these files, so one whose
 * modified time and size haven't moved keeps the digest it has and isn't read:
 * a compile database runs to megabytes, and a Cargo workspace to a manifest per
 * crate.
 */
function moduleConfigEntry(abs: string, previous: string | undefined, projectRoot: string): string {
  const stat = inputStat(abs);
  // (A FIFO under one of these names would park the read.)
  if (!stat?.isFile()) return 'absent';
  const stamp = PROJECT_INPUT.test(abs) ? projectInputStamp(stat) : `${stat.mtimeMs}:${stat.size}`;
  return previous?.endsWith(`@${stamp}`) ? previous : `${moduleConfigDigest(abs, projectRoot)}@${stamp}`;
}

/**
 * A digest of what resolution reads from one config file: a go.mod's module
 * path, a tsconfig / jsconfig's `extends`, `baseUrl` and `paths`, what a Cargo
 * manifest declares (see `cargoManifestFields`), the include directories a
 * compile database names. Not of its bytes: a dependency bump, a `strict` flag
 * or a build that writes its database again moves no import, and would re-open
 * every one.
 */
function moduleConfigDigest(abs: string, projectRoot: string): string {
  const file = path.basename(abs);
  // A codegraph.json counts for its `webRoot` alone, which places a PHP
  // include of `$_SERVER['DOCUMENT_ROOT'] . '/x.php'` (#3298). One that sets
  // none reads as no file, so writing one to `exclude` a folder, or a snapshot
  // from before it counted, re-opens nothing.
  if (file === PROJECT_CONFIG_FILENAME) {
    const webRoot = loadWebRoot(path.dirname(abs));
    return webRoot === null ? 'absent' : createHash('sha256').update(`webRoot=${webRoot}`).digest('hex').slice(0, 16);
  }
  const read = file === 'go.mod' ? loadGoModule(path.dirname(abs))?.modulePath ?? ''
    : file === 'Cargo.toml' ? cargoManifestDigestText(abs)
    : file === 'compile_commands.json' ? (readCompileDbIncludeDirs(abs, projectRoot) ?? []).join('\n')
    : file === 'package.json' ? packageJsonMainOf(abs)
    : /\.(?:csproj|props)$/i.test(file) ? csharpProjectDigestText(abs)
    : /\.vbproj$/i.test(file) ? vbProjectDigestText(abs)
    : aliasConfigFields(abs) ?? '';
  return createHash('sha256').update(read).digest('hex').slice(0, 16);
}

/** What C# resolution reads from a project or props file (see csharpProjectSettings), each part as a set; it skips one it can't read. */
function csharpProjectDigestText(abs: string): string {
  const text = createInputReader(path.dirname(abs), undefined, { trace: false }).readText(path.basename(abs));
  if (text === null) return 'unreadable';
  const { staticUsings, usings, implicitUsings } = csharpProjectSettings(text);
  return JSON.stringify([[...new Set(staticUsings)].sort(), [...new Set(usings)].sort(), implicitUsings]);
}

/** What VB.NET resolution reads from a project file (see vbProjectSettings); one it can't read still makes its folder a project. */
function vbProjectDigestText(abs: string): string {
  const text = createInputReader(path.dirname(abs), undefined, { trace: false }).readText(path.basename(abs));
  if (text === null) return 'unreadable';
  return JSON.stringify(vbProjectSettings(text, path.basename(abs)));
}

/** A folder's `package.json` `main`, which a relative import of the folder loads (see `relativeDirectoryMain`). */
function packageJsonMainOf(abs: string): string {
  const text = createInputReader(path.dirname(abs), undefined, { trace: false }).readText(path.basename(abs));
  return text === null ? '' : packageJsonMain(text) ?? '';
}

function cargoManifestDigestText(abs: string): string {
  const text = createInputReader(path.dirname(abs), undefined, { trace: false }).readText(path.basename(abs));
  return text === null ? '' : cargoManifestFields(text);
}

/** Changed input digests and first project listings that require one upgrade reconciliation. */
export function changedModuleConfigs(was: ModuleConfigSnapshot | null, now: ModuleConfigSnapshot): string[] {
  // An index built before project files counted may already contain stale
  // references, even when all its project files have since been removed.
  const firstProjectListings = [CSHARP_PROJECT_LISTING, VB_PROJECT_LISTING]
    .filter((rel) => rel in now && (was === null || !(rel in was)));
  if (was === null) return firstProjectListings;

  const digest = (entry: string): string => entry.split('@')[0]!;
  // A snapshot from before manifests and compile databases counted says nothing about them.
  const buildFilesKnown = 'Cargo.toml' in was;
  return firstProjectListings.concat(Object.keys(now).filter((rel) =>
    (buildFilesKnown || !/(?:^|\/)(?:Cargo\.toml|compile_commands\.json)$/.test(rel)) &&
    // A known listing tracks additions. A newly indexed folder already
    // resolves its own sources, so its new entries do not reopen the language.
    (rel in was || !PROJECT_INPUT.test(rel)) &&
    digest(was[rel] ?? 'absent') !== digest(now[rel]!)));
}

/**
 * The languages whose imports a changed config file governs: the ES-module
 * family for a tsconfig / jsconfig, Go for a go.mod, Rust for a Cargo manifest,
 * C and C++ for a compile database, C# and VB.NET for their project files.
 */
export function moduleConfigLanguages(changed: readonly string[]): Set<Language> {
  const languages = new Set<Language>();
  for (const rel of changed) {
    if (/(?:^|\/)go\.mod$/.test(rel)) languages.add('go');
    else if (rel === PROJECT_CONFIG_FILENAME) languages.add('php');
    else if (/(?:^|\/)Cargo\.toml$/.test(rel)) languages.add('rust');
    else if (/(?:^|\/)compile_commands\.json$/.test(rel)) for (const language of ['c', 'cpp'] as const) languages.add(language);
    else if (/(?:\.(?:csproj|props)|\*\.\{csproj,props\})$/i.test(rel)) languages.add('csharp');
    else if (/(?:\.vbproj|\*\.\{vbproj\})$/i.test(rel)) languages.add('vbnet');
    else for (const language of ESM_IMPORT_LANGUAGES) languages.add(language);
  }
  return languages;
}

const NO_CONTENT_CLASS_MEMBERS: readonly string[] = [];

/**
 * Reference Resolver
 *
 * Orchestrates reference resolution using multiple strategies.
 */
export class ReferenceResolver {
  private projectRoot: string;
  private queries: QueryBuilder;
  private context: ResolutionContext;
  private frameworks: FrameworkResolver[] = [];
  /** `frameworks` narrowed to those that resolve each reference language (see getResolvingFrameworks). */
  private frameworksByLanguage = new Map<Language, FrameworkResolver[]>();
  /** A keyed shared sync's reused detection, which `initialize()` takes instead of detecting. */
  private presetDetection: DetectionPart | null = null;
  /** What the last `initialize()` detected and read, or the preset it took; null after names from a caller. */
  private detectionRecord: DetectionPart | null = null;
  /** The node kinds a cross-file pass of this resolver wrote or could write (a shared stage has its own resolver). */
  private crossFileKinds = new Set<string>();
  // Chained static-factory/fluent call refs the first pass couldn't resolve,
  // collected in-memory and left pending in the DB until the post-pass
  // finishes, so a restart can recover the queue (#1577). Drained by
  // resolveChainedCallsViaConformance
  // once implements/extends edges exist, to resolve methods on a supertype the
  // receiver conforms to (#750).
  private deferredChainRefs: UnresolvedRef[] = [];
  // `this.<member>` function-as-value refs whose member is NOT on the
  // enclosing class itself — possibly inherited. Collected in-memory for the
  // same reason as deferredChainRefs and drained by
  // resolveDeferredThisMemberRefs once implements/extends edges exist (#808).
  private deferredThisMemberRefs: UnresolvedRef[] = [];
  private deferredRowIds = new Set<number>();
  // Per-`.razor`/`.cshtml`-file `@using` namespace set (own directives + folder
  // `_Imports.razor`, cascading to the project root). Used to disambiguate a
  // markup type ref to the right C# namespace.
  private razorUsingsCache = new Map<string, { usings: string[]; observed: boolean }>();
  // Bound the node and source lookups by both entry count and payload size.
  private nodeCache: LRUCache<string, Node[]>; // per-file node cache
  /** By a file's nodes, as nodeCache holds them: those of each name (getNodesInFileNamed). */
  private namedInFile = new WeakMap<Node[], Map<string, Node[]>>();
  /** How often each file outside nodeCache was asked for a name's nodes since the caches were cleared. */
  private namedLookups = new Map<string, number>();
  /**
   * The last file read whole whose nodes are more than nodeCache keeps: one list, not a cache of
   * them. References are resolved file by file, and each one of a run can read the same wide file
   * whole: each of the 37,008 routes of a 1.2 MB CodeIgniter routes.php reads its controller of
   * 74,018 nodes. Kept, it is read once, and the indexes built on its array (nodesNamedLower,
   * nodesUnder) serve every route; dropped, each read is the whole file again.
   */
  private wideFileNodes: { filePath: string; nodes: Node[] } | null = null;
  private fileCache: LRUCache<string, string | null>; // per-file content cache
  private importMappingCache: LRUCache<string, ImportMapping[]>;
  private reExportCache: LRUCache<string, ReExport[]>;
  private nameCache: LRUCache<string, Node[]>; // name → nodes cache
  private lowerNameCache: LRUCache<string, Node[]>; // lower(name) → nodes cache
  private qualifiedNameCache: LRUCache<string, Node[]>; // qualified_name → nodes cache
  private fileLinesCache: LRUCache<string, string[] | null>; // file → split lines cache
  // id → node for the resolver's own point reads. Every resolved reference
  // re-reads its target a few times (kind gate, language gate, alias
  // following, edge creation) and targets recur ~5× on large repos; the query
  // layer's cache is too small for that working set. Same stable window as the
  // name caches above; absent ids are not cached.
  private nodeByIdCache: LRUCache<string, Node>;
  private methodMatchCache: LRUCache<string, Node[]>; // lang\0Type::method → matching method nodes
  // Per-(language, methodName) owner index for getMethodMatches: buckets a
  // method name's candidates by their qualifiedName's last two segments so a
  // (type, method) query is a lookup instead of an O(candidates) filter per
  // methodMatchCache miss. Derived purely from node rows (stable through the
  // resolution loop, same window nameCache relies on); dropped in clearCaches.
  private methodOwnerIndexCache: LRUCache<string, Map<string, Node[]>>;
  // Generation-tagged memo for getSupertypes. Supertype edges GROW during the
  // resolution loop (batch k persists its implements/extends edges BEFORE
  // batch k+1 fans out — the #1320 ordering), so a plain cache would freeze an
  // early batch's emptier answer and change later batches' outcomes. Within
  // one batch the edge state is fixed by that same ordering, so entries are
  // tagged with a generation that advances at every batch entry point
  // (resolveBatchYielding / resolveListForAdmission) — a stale-gen entry is
  // recomputed, making the memo behavior-identical to no memo at every point
  // in time. On the Swift compiler the unmemoized walk ran 971k times for
  // 565s of combined worker time (~581µs each, recursion-multiplied).
  private supertypeGen = 0;
  private supertypeMemo = new Map<string, { gen: number; supers: string[] }>();
  // getSupertypeNodes' memo, by node id, under the same generation tag.
  private supertypeNodeMemo = new Map<string, { gen: number; nodes: Node[] }>();
  // getSuperclassNodes' memo (`extends` edges alone), the same way.
  private superclassNodeMemo = new Map<string, { gen: number; nodes: Node[] }>();

  /** Invalidate the getSupertypes memo — call when resolved edges may have advanced. */
  advanceSupertypeGeneration(): void {
    this.supertypeGen++;
    // Lazy invalidation via the gen tag; bound the map so a long run over many
    // batches doesn't accrete dead entries.
    if (this.supertypeMemo.size > 50_000) this.supertypeMemo.clear();
    if (this.supertypeNodeMemo.size > 50_000) this.supertypeNodeMemo.clear();
    if (this.superclassNodeMemo.size > 50_000) this.superclassNodeMemo.clear();
  }
  // Node kinds are a small fixed set (~24), so this is a plain Map, not an LRU.
  // getNodesByKind returns the FULL node list for a kind; it was previously
  // uncached — a per-ref `SELECT * FROM nodes WHERE kind=?` + row-mapping. Called
  // for every dotted call ref by the Spring resolver (constants) and every
  // `hook_` ref by the Drupal resolver (functions), that scan dominated
  // resolution on large repos (#1180). The node set is stable within a
  // resolution pass (same lifetime assumption as nameCache); clearCaches() resets
  // it between passes. Callers must treat the returned array as read-only.
  private nodesByKindCache = new Map<Node['kind'], Node[]>();
  // Filesystem existence probes behind context.fileExists (paths not in knownFiles).
  private fileExistsMemo = new Map<string, boolean>();
  /** By file and needle, whether the file holds the needle (fileContains); dropped with the content cache. */
  private fileContainsMemo = new Map<string, boolean>();
  /** By content class, its members as a scan of the indexed files found them; dropped with the content cache. */
  private contentClassMembers = new Map<string, readonly string[]>();
  /** The families (content-classes.ts) whose every key's members contentClassMembers holds. */
  private contentFamiliesScanned = new Set<string>();
  /** Each content class's members as a keyed sync derives them (setReplayContentClasses); never scanned. */
  private replayContentClasses?: StagedContentClasses;
  /** The Python root set a keyed sync proved unchanged (setReplayPythonRoots); the module index is then probed. */
  private replayPythonRoots?: StagedPythonRoots;
  private knownNames: Set<string> | null = null; // all known symbol names for fast pre-filtering
  private knownFiles: Set<string> | null = null;
  private replayNodeName?: (name: string) => boolean;
  private replayFoldedNodeName?: ReplayReferenceFeed['hasFoldedNodeName'];
  private cachesWarmed = false;
  // tsconfig/jsconfig path-alias map. `undefined` = not yet computed,
  // `null` = computed and absent. Treated as immutable for the
  // resolver's lifetime; callers re-create the resolver if config changes.
  private projectAliases: AliasMap | null | undefined = undefined;
  // Per directory: the aliases of the nearest non-root tsconfig declaring `paths` or `baseUrl`.
  private dirAliases = new Map<string, AliasMap | null>();
  // Per folder holding a `$_SERVER['DOCUMENT_ROOT']` include: the PHP web root
  // the project's includes agree on, or null (#3298, php-web-root.ts). Read
  // from the graph, so it lives for one pass: clearCaches drops it. `observed`:
  // filled through the observed context, which saved its reads (ruling 190).
  private phpWebRoots: { roots: Map<string, string | null>; observed: boolean } | null = null;
  // The Cargo workspace's crates and the include directories a compile
  // database names (null: the project has none). Same lazy convention: read
  // once, whatever the size of the workspace or the database, and dropped by
  // resetModuleConfig when the module-config snapshot says they moved.
  private cargoCrates: Map<string, string> | undefined = undefined;
  private cppIncludeDirs: string[] | undefined;
  // Per project-relative directory ('' = the root): the module of the nearest
  // go.mod at or above it, up to the project root. Same lazy/immutable
  // convention as dirAliases.
  private goModuleByDir = new Map<string, GoModule | null>();
  // The project's Go modules: the root one plus every module that owns an
  // indexed .go file. Depends on the file set, like knownFiles, so
  // clearCaches drops it.
  private goModules: GoModule[] | null = null;
  // getGoPackageDir answers and the go-module-layout keys each posts, keyed by
  // import path and the importing file's module. Derived from goModules, so dropped with it.
  private goPackageDirs = new Map<string, { dir: string | null; layout: readonly string[] }>();
  // Monorepo workspace member packages. Same lazy/immutable convention.
  private workspacePackages: WorkspacePackages | null | undefined = undefined;
  // The walk that found the manifests the map above was read from, or null
  // when it was read from a list a sync knew (see refreshWorkspacePackages).
  private workspaceDiscovery: ManifestDiscovery | null = null;
  // The tsconfig / jsconfig files (their `extends` chains included) and go.mod
  // files the maps above were read from, as absolute paths. A sync compares
  // what they say now with what the index was resolved by (#2977).
  private moduleConfigFiles = new Set<string>();
  // Of those, the files a resolver worker's resolver already sent to the main
  // thread (see takeModuleConfigFiles).
  private sentModuleConfigFiles = new Set<string>();
  private readonly input: InputReader;
  private readonly diskReads: ContextReads;
  referenceWitnesses?: ReferenceWitnesses;
  resolutionProducers?: ResolutionProducers;
  baseDerivedDb?: SqliteDatabase;
  /**
   * Exact replay's keyed seed (repair plan D2): post-extract takes the base build's path and
   * collects each partition of the full evaluation here instead of writing it to a base.
   */
  postExtractPartitions?: DerivedPartitionUpdate[];
  /**
   * An exact replay that seeds keyed receipts plans Ruby parameter flow as the base build
   * does and keeps the flow partitions here, for the overlay to publish.
   */
  sharedFlowCapture?: { db: SqliteDatabase; partitions?: readonly DerivedPartitionUpdate[] };
  referenceDependencies?: {
    capture: ResolutionDependencyCapture;
    producer: (ref: UnresolvedRef) => number | undefined;
    outcomes: ReplayDependencyOutcomes;
    exact: () => boolean;
    captureDeferred?: boolean;
    rejectDerivedReplay?: (phase: 'synthesis' | 'parameter-flow', error: unknown) => never;
  };
  private dependencyContext?: { capture: ResolutionDependencyCapture; context: ResolutionContext };
  private dependencyViews = new WeakMap<ResolutionContext, ResolutionContext>();
  private activeDependencyCapture?: ResolutionDependencyCapture;
  baseBuildProgress?: BaseBuildProgress;
  goFuncFieldSynthesis?: GoFuncFieldSynthesis;
  private ambientWitnessInputs?: string;

  constructor(projectRoot: string, queries: QueryBuilder, replayChecks?: ReplayInputChecks) {
    this.projectRoot = projectRoot;
    this.queries = queries;
    const recording = replayChecks ? undefined : openInputRecording(projectRoot, admitSourceReads);
    this.input = createInputReader(projectRoot, replayChecks?.record ?? recording?.record, {
      probe: replayChecks?.probe, verifyText: replayChecks?.verifyText ?? recording?.verifyText,
      dependencies: () => this.resolutionProducers?.dependencies ?? this.referenceDependencies?.capture,
    });
    this.diskReads = contextReads(this.input);

    const limit = resolveCacheLimit();
    // The content cache is heavier (full file text), so we give it a
    // smaller budget than the metadata caches.
    const contentLimit = Math.max(64, Math.floor(limit / 5));
    this.nodeCache = new LRUCache(limit, FILE_NODE_CACHE_BUDGET);
    this.fileCache = new LRUCache(contentLimit, {
      max: SOURCE_CACHE_WEIGHT_LIMIT,
      measure: source => 2 * (source?.length ?? 0),
    });
    this.importMappingCache = new LRUCache(limit);
    this.reExportCache = new LRUCache(limit);
    this.nameCache = new LRUCache(limit, NAME_CACHE_BUDGET);
    this.lowerNameCache = new LRUCache(limit, NAME_CACHE_BUDGET);
    this.qualifiedNameCache = new LRUCache(limit, NODE_LIST_CACHE_BUDGET);
    // Split-lines arrays are heavier than content strings; refs arrive
    // file-ordered, so a small cache still hits nearly always.
    this.fileLinesCache = new LRUCache(contentLimit, {
      max: SOURCE_CACHE_WEIGHT_LIMIT,
      measure: lines => lines?.reduce((weight, line) => weight + 2 * line.length + 32, 0) ?? 0,
    });
    this.nodeByIdCache = new LRUCache(Math.max(limit * 4, 20_000));
    this.methodMatchCache = new LRUCache(limit, NODE_LIST_CACHE_BUDGET);
    this.methodOwnerIndexCache = new LRUCache(limit, {
      max: NODE_LIST_CACHE_BUDGET.max,
      measure: byOwner => {
        let rows = 0;
        for (const nodes of byOwner.values()) rows += nodes.length;
        return rows;
      },
    });

    this.context = this.createContext();
  }

  /**
   * Initialize the resolver (detect frameworks, etc.). `frameworks` are the
   * names detection gave in the process's main thread, for a worker starting
   * on the same index: a detector may read every source file (Spring, in a
   * project with none of it), and each worker doing that again added up.
   */
  initialize(frameworks?: readonly string[]): void {
    // A full index resolves by the package.json files on disk now, as the
    // fingerprint it stamps says, even in a process that read them earlier.
    this.workspacePackages = undefined;
    this.workspaceDiscovery = null;
    this.cargoCrates = undefined;
    this.cppIncludeDirs = undefined;
    // Detection reads through the caches (file contents, existence probes,
    // declared dependencies): clear them first, or a process that read the
    // manifests earlier detects by what they said then (#2519).
    this.clearCaches();
    const preset = frameworks ? null : this.presetDetection;
    const names = frameworks ?? preset?.frameworks;
    if (names) {
      this.frameworks = getAllFrameworkResolvers().filter((f) => names.includes(f.name));
      this.detectionRecord = preset;
    } else {
      const reads = new DetectionReads();
      this.frameworks = frameworkDetectionReads(this.input, () => detectFrameworks(recordDetection(this.context, reads)));
      this.detectionRecord = reads.part(this.frameworks.map((f) => f.name));
    }
    this.frameworksByLanguage.clear();
  }

  /**
   * Take `part`'s frameworks at each later `initialize()` instead of detecting:
   * a keyed shared sync that changed none of what that detection read
   * (`src/shared/framework-detection.ts`).
   */
  useDetection(part: DetectionPart): void {
    this.presetDetection = part;
  }

  /**
   * The detection a shared stage records for the next sync: the last one's
   * frameworks and reads, opaque when a cross-file pass since then wrote a
   * node kind it read. Null when a caller named the frameworks.
   */
  getDetectionRecord(): DetectionPart | null {
    const record = this.detectionRecord;
    // A `<language>:<kind>` entry counts by its kind: a cross-file pass's rows are not keyed by language.
    if (!record || record.opaque || !record.kinds.some(kind => this.crossFileKinds.has(detectionEntryKind(kind)))) return record;
    return { ...record, opaque: true };
  }

  /** A cross-file pass wrote, or may write, nodes of `kind`. */
  noteCrossFileKind(kind: string): void {
    this.crossFileKinds.add(kind);
  }

  /** The detected frameworks whose `resolve()` reads a reference written in `language`. */
  private frameworksFor(language: Language): FrameworkResolver[] {
    let frameworks = this.frameworksByLanguage.get(language);
    if (!frameworks) {
      frameworks = getResolvingFrameworks(this.frameworks, language);
      this.frameworksByLanguage.set(language, frameworks);
    }
    this.activeDependencyCapture?.read('framework-set', language, frameworks.length === 0);
    return frameworks;
  }

  private frameworkClaimsReference(ref: UnresolvedRef): boolean {
    const claimed = this.frameworksFor(ref.language).some((framework) => {
      if (!framework.claimsReference) return false;
      const claim = framework.claimsReference(ref.referenceName);
      const routerDeclines = ref.language === 'typescript' && framework === reactRouterResolver && !claim;
      if (!hasWitnessedFrameworkReads(framework) && !routerDeclines) this.referenceWitnesses?.invalidate(`framework-claim:${framework.name}`);
      return claim;
    });
    if (this.referenceWitnesses?.observing) {
      this.referenceWitnesses.observe('frameworkClaim', [ref.language, ref.referenceName], claimed);
    }
    return claimed;
  }

  /**
   * Run each framework resolver's cross-file finalization pass and persist
   * the returned node updates. Idempotent — safe to call after every indexAll
   * and every incremental sync. Returns the number of nodes updated.
   *
   * Caches are cleared before/after so the post-extract pass sees fresh DB
   * state and downstream queries see the updated names.
   */
  runPostExtract(beforeReferenceMutation?: () => void, appendReferences?: (refs: UnresolvedReference[]) => void,
    onHookFailure?: () => void): number {
    let updated = 0;
    this.clearCaches();
    if (this.baseDerivedDb || this.postExtractPartitions) {
      const result = runScopedPostExtract(this.frameworks, this.context, undefined, {
        applyNodes: nodes => {
          for (const node of nodes) {
            this.crossFileKinds.add(node.kind);
            this.queries.updateNode(node);
          }
          updated += nodes.length;
        },
        reconcile: crossFile => {
          updated += this.reconcileCrossFileNodes(crossFile, beforeReferenceMutation, appendReferences);
        },
      });
      if (this.baseDerivedDb) writeDerivedReads(this.baseDerivedDb, result.updates.flatMap(update => update.reads));
      else this.postExtractPartitions!.push(...result.updates);
      if (updated > 0) this.clearCaches();
      return updated;
    }
    for (const fw of this.frameworks) {
      if (!fw.postExtract) continue;
      try {
        const nodes = fw.postExtract(this.context);
        for (const node of nodes) {
          this.crossFileKinds.add(node.kind);
          this.queries.updateNode(node);
          updated++;
        }
      } catch (err) {
        onHookFailure?.();
        logDebug(`Framework '${fw.name}' postExtract failed`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const fw of this.frameworks) {
      if (!fw.crossFileNodes) continue;
      try {
        updated += this.reconcileCrossFileNodes(fw.crossFileNodes(this.context), beforeReferenceMutation, appendReferences);
      } catch (err) {
        onHookFailure?.();
        logDebug(`Framework '${fw.name}' crossFileNodes failed`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (updated > 0) this.clearCaches();
    return updated;
  }

  /**
   * Bring a framework's cross-file nodes in line with what it wants now:
   * insert the new ones with their references (pending, for the resolution
   * that follows), rename the ones whose name changed, and remove the ones it
   * no longer wants. A removed node's incoming resolution edges go back to
   * being the references that made them, exactly as when a file is deleted,
   * so they rebind elsewhere or park as failed. Unchanged nodes are not
   * touched, so their edges survive. Returns the number of nodes changed.
   */
  private reconcileCrossFileNodes(result: CrossFileNodes, beforeReferenceMutation?: () => void,
    appendReferences?: (refs: UnresolvedReference[]) => void): number {
    this.crossFileKinds.add(result.kind);
    const wanted = new Map<string, Node>();
    for (const node of result.nodes) if (result.owns(node)) wanted.set(node.id, node);
    const existing = new Map<string, Node>();
    for (const node of this.queries.getNodesByKind(result.kind)) if (result.owns(node)) existing.set(node.id, node);
    let changed = 0;
    for (const [id, old] of existing) {
      if (wanted.has(id)) continue;
      beforeReferenceMutation?.();
      const refs = this.queries.getCrossFileIncomingEdgesWithTarget(old.filePath)
        .filter((e) => e.target === id)
        .map((e) => resurrectRefFromDroppedEdge(e))
        .filter((r): r is UnresolvedReference => r !== null);
      if (refs.length > 0) this.queries.insertUnresolvedRefsBatch(refs);
      this.queries.deleteNode(id);
      changed++;
    }
    const added: Node[] = [];
    for (const [id, node] of wanted) {
      const old = existing.get(id);
      if (!old) added.push(node);
      else if (old.name !== node.name || old.qualifiedName !== node.qualifiedName) {
        this.queries.updateNode(node);
        changed++;
      }
    }
    if (added.length > 0) {
      if (!appendReferences) beforeReferenceMutation?.();
      this.queries.insertNodes(added);
      const ids = new Set(added.map((n) => n.id));
      const refs = result.references.filter((r) => ids.has(r.fromNodeId));
      if (appendReferences) appendReferences(refs);
      else this.queries.insertUnresolvedRefsBatch(refs);
      changed += added.length;
    }
    return changed;
  }

  /**
   * Put back in the pending set the route references whose answer reads a
   * module in `changedFilePaths` (`FrameworkResolver.lazyModules`), for a
   * sync's resolution sweep. Returns the number put back.
   *
   * A route that renders a same-file `const Docs = lazy(() =>
   * import('./pages/Docs'))` binds to the declaration while the module is
   * missing, and nothing revisited it once the module was added: the
   * reference had resolved, so it was never parked for the failed-ref retry,
   * and the rebind of the names a sync defines (CG-33) reaches it only when
   * the module's component is named like the declaration. An edit that gives
   * the module its default export, or moves it to another component, changes
   * the answer the same way: a route's edge follows its old target through
   * the module's re-index. So does a page behind a barrel the module
   * forwards. References written in a changed file were resolved against the
   * new files already.
   */
  reopenRouteModuleReaders(changedFilePaths: readonly string[]): number {
    const readers = this.frameworks.filter((f) => f.lazyModules);
    if (readers.length === 0 || changedFilePaths.length === 0) return 0;
    const changed = new Set(changedFilePaths);
    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    for (const edge of this.queries.getRouteEdgesMovedBy(changedFilePaths)) {
      const ref = resurrectRefFromDroppedEdge(edge);
      if (!ref) continue;
      const asked: UnresolvedRef = { ...ref, filePath: edge.sourceFilePath, language: edge.sourceLanguage };
      const reads = readers.some((f) => f.lazyModules!(asked, this.context).some((file) => changed.has(file)));
      if (!reads) continue;
      edgeIds.push(edge.edgeId);
      refs.push(ref);
    }
    if (refs.length > 0) this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return refs.length;
  }

  /**
   * Pre-build lightweight caches for resolution.
   * Node lookups are now handled by indexed SQLite queries instead of
   * loading all nodes into memory (which caused OOM on large codebases).
   * We cache the set of known symbol names for fast pre-filtering.
   */
  warmCaches(): void {
    if (this.cachesWarmed || this.replayNodeName) return;

    // Only cache the set of known file paths (lightweight string set)
    this.knownFiles = new Set(this.queries.getAllFilePaths());

    // Cache all distinct symbol names for fast pre-filtering (just strings, not full nodes)
    this.knownNames = new Set(this.queries.getAllNodeNames());

    this.cachesWarmed = true;
  }

  /**
   * warmCaches for the async resolution entry points: streams the distinct
   * name set with periodic yields instead of one synchronous `.all()`. On a
   * multi-million-node index the DISTINCT scan is a solid multi-second block
   * (measured up to 28s inside `codegraph sync` on the Linux kernel index),
   * long enough to matter to the #850 watchdog on slower hardware. Same
   * result, same memory — only the event loop keeps turning.
   */
  async warmCachesYielding(onYield: MaybeYield): Promise<void> {
    if (this.cachesWarmed || this.replayNodeName) return;

    this.knownFiles = new Set(this.queries.getAllFilePaths());

    const names = new Set<string>();
    let scanned = 0;
    for (const name of this.queries.iterateNodeNames()) {
      names.add(name);
      if ((++scanned & 8191) === 0) await onYield();
    }
    this.knownNames = names;

    this.cachesWarmed = true;
  }

  /** What this resolver has read from the whole project, or reads now, for the workers (see ./project-scans). */
  private projectScans(): ProjectScans {
    return readProjectScans(this.context, this.queries, this.fileExistsMemo);
  }

  /** Take another thread's reads of the whole project instead of making them here. */
  adoptProjectScans(scans: ProjectScans): void {
    adoptProjectScans(this.context, scans, this.fileExistsMemo);
  }

  /** `queries.getNodeById` through the resolver's own id → node cache. */
  private nodeById(id: string): Node | null {
    const cached = this.nodeByIdCache.get(id);
    if (cached !== undefined) {
      this.referenceWitnesses?.observe('nodeById', [id], cached);
      this.activeDependencyCapture?.read('node', id, false);
      return cached;
    }
    const node = this.queries.getNodeById(id);
    if (node) this.nodeByIdCache.set(id, node);
    this.referenceWitnesses?.observe('nodeById', [id], node);
    this.activeDependencyCapture?.read('node', id, node === null);
    return node;
  }

  /**
   * Clear internal caches
   */
  clearCaches(): void {
    this.ambientWitnessInputs = undefined;
    this.lastResolved = null;
    this.mocklessContext = null;
    this.mocklessBase = null;
    this.manualMocks = undefined;
    this.classExpressionFreeViews = new WeakMap();
    this.classExpressionFreeBases = new WeakMap();
    this.classExpressionIndex = undefined;
    this.classExpressionSourceFiles = undefined;
    this.classExpressionOnlyNameSet = null;
    this.nodeCache.clear();
    this.namedLookups.clear();
    this.wideFileNodes = null;
    this.fileCache.clear();
    this.importMappingCache.clear();
    this.reExportCache.clear();
    this.nameCache.clear();
    this.lowerNameCache.clear();
    this.qualifiedNameCache.clear();
    this.fileLinesCache.clear();
    this.nodeByIdCache.clear();
    this.methodMatchCache.clear();
    this.methodOwnerIndexCache.clear();
    this.supertypeMemo.clear();
    this.supertypeNodeMemo.clear();
    this.superclassNodeMemo.clear();
    this.supertypeGen++;
    this.nodesByKindCache.clear();
    this.fileExistsMemo.clear();
    this.fileContainsMemo.clear();
    this.razorUsingsCache.clear();
    this.contentClassMembers.clear();
    this.contentFamiliesScanned.clear();
    this.manifestScopes.clear();
    this.manifestFileNames.clear();
    this.installedPackages.clear();
    this.ownPackageNames = null;
    this.phpWebRoots = null;
    this.knownNames = null;
    this.knownLowerNames = null;
    this.knownFiles = null;
    this.replayNodeName = undefined;
    this.replayFoldedNodeName = undefined;
    this.goModules = null;
    this.goPackageDirs.clear();
    this.cachesWarmed = false;
    this.pythonFileBindings = null;
    this.dependencyContext = undefined;
    this.dependencyViews = new WeakMap();
    // The import-resolver's and name-matcher's per-context memos assume the
    // same stable window as the caches above — drop them together.
    if (this.context) {
      clearCodeIgniterControllerFiles(this.context);
      clearImportResolverMemos(this.context);
      clearNameMatcherMemos(this.context);
      clearRubyConstantPathMemos(this.context);
      clearCppMacroVisibility(this.context);
      clearSwiftTypeVisibility(this.context);
      clearDartLibraryMemos(this.context);
      clearVbnetReceiverMemos(this.context);
      clearPascalScopeMemos(this.context);
      clearTypeParameterMemos(this.context);
      clearDartLocalScopeMemos(this.context);
      clearCppTypeAliasMemos(this.context);
      clearCppSupertypeMemos(this.context);
      clearCppIncluderMemos(this.context);
      clearCMacroRenames(this.context);
      clearCFeatureVariantMemos(this.context);
      clearAmbientModuleMemos(this.context);
      clearPythonOverloadMemos(this.context);
      clearDeclaredDependencies(this.context);
    }
  }

  /**
   * The module of the nearest `go.mod` at or above project-relative `dir`
   * ('' = the root), never above the project root (#2322). Each directory
   * is read at most once: every directory the walk passes is memoized.
   */
  private nearestGoModule(dir: string): GoModule | null {
    const walked: string[] = [];
    let found: GoModule | null | undefined;
    for (;;) {
      found = this.goModuleByDir.get(dir);
      if (found !== undefined) break;
      walked.push(dir);
      found = goModuleReads(this.input, () =>
        loadGoModule(path.join(this.projectRoot, dir), absolute => this.input.readText(absolute)));
      if (found) this.moduleConfigFiles.add(path.join(this.projectRoot, dir, 'go.mod'));
      if (found || dir === '') break;
      dir = goDirOf(dir);
    }
    for (const d of walked) this.goModuleByDir.set(d, found);
    return found;
  }

  /**
   * The module path the `go.mod` in project-relative `dir` ('' = the root) declares, null when it
   * has none: loadGoModule over this resolver's input, for the keyed selection's go.mod changes.
   */
  goModulePathAt(dir: string): string | null {
    return goModuleReads(this.input, () =>
      loadGoModule(path.join(this.projectRoot, dir), absolute => this.input.readText(absolute)))?.modulePath ?? null;
  }

  /**
   * The project's Go modules: the root `go.mod`'s, and the nearest `go.mod`
   * of every directory holding an indexed `.go` file — so an ignored or
   * vendored tree, which holds no indexed file, adds none, and nothing walks
   * the disk. The go tool ignores `testdata/` and `_`/`.`-prefixed
   * directories, so a module there serves only its own files (#2322).
   */
  private getGoModules(): GoModule[] {
    if (this.goModules) return this.goModules;
    const dirs = new Set<string>(['']);
    for (const file of this.knownFiles ?? this.queries.getAllFilePaths()) {
      if (file.endsWith('.go')) dirs.add(goDirOf(file));
    }
    const modules = new Set<GoModule>();
    for (const dir of dirs) {
      const mod = this.nearestGoModule(dir);
      const modDir = mod ? path.relative(this.projectRoot, mod.rootDir).split(path.sep).join('/') : '';
      if (mod && !isIgnoredGoModuleDir(modDir)) modules.add(mod);
    }
    this.goModules = [...modules];
    return this.goModules;
  }

  /** `readFile` through the LRU content cache (null = read failed, also cached). */
  private readFileCached(filePath: string): string | null {
    return this.context.readFile(filePath);
  }

  /**
   * `readFileCached(filePath)?.includes(needle)` for an ASCII needle, searched
   * in the raw bytes: an ASCII byte sequence survives UTF-8 decoding
   * unchanged, and decoding is most of reading a file nobody keeps.
   */
  private fileContains(filePath: string, needle: string): boolean {
    // Asked once for a file and a needle: a reference through a module's
    // default import asks whether the module's file says `module.exports`,
    // and a file that does not was read to its end for each such reference.
    const key = `${filePath}\0${needle}`;
    return readInputMemo(this.input, this.fileContainsMemo, key, () => this.fileContainsNow(filePath, needle));
  }

  private fileContainsNow(filePath: string, needle: string): boolean {
    if (this.fileCache.has(filePath)) {
      replayInputMemo(this.input, this.fileCache, filePath);
      return this.fileCache.get(filePath)?.includes(needle) ?? false;
    }
    return readResolverSource(this.input, filePath, MAX_SOURCE_FILE_SIZE_BYTES).bytes?.includes(needle) ?? false;
  }

  /**
   * The members of a content class (content-classes.ts), in path order. A
   * keyed sync derives them from the base's member rows and its changed
   * files; else one scan of the indexed files of the class's extensions (of
   * a family's, once for every key), whose raw reads are no reader's: the
   * reader that asks posts ('content-class', id), and the source of each
   * member it then reads.
   */
  private filesInContentClass(id: string): readonly string[] {
    const staged = this.replayContentClasses?.members(id);
    if (staged) return staged;
    const members = this.contentClassMembers.get(id);
    if (members) return members;
    const family = contentFamilyOf(id);
    if (family && this.contentFamiliesScanned.has(family.id)) return NO_CONTENT_CLASS_MEMBERS;
    const named = contentClass(id);
    const bytes = (file: string) => readResolverSource(this.input, file, MAX_SOURCE_FILE_SIZE_BYTES).bytes;
    return unownedInputReads(this.input, () => {
      const files = this.queries.getAllFilePaths().filter(file => hasContentClassExtension(named, file));
      if (!family) {
        const found = named.matches ? files.filter(file => contentClassesOfBytes(file, bytes(file)).includes(id)) : files;
        this.contentClassMembers.set(id, found);
        return found;
      }
      // One pass for the family: every key's members, so no key is scanned again.
      const prefix = `${family.id}:`;
      for (const file of files) {
        for (const member of contentClassesOfBytes(file, bytes(file))) {
          if (!member.startsWith(prefix)) continue;
          const list = this.contentClassMembers.get(member) as string[] | undefined;
          if (list) list.push(file);
          else this.contentClassMembers.set(member, [file]);
        }
      }
      this.contentFamiliesScanned.add(family.id);
      return this.contentClassMembers.get(id) ?? NO_CONTENT_CLASS_MEMBERS;
    });
  }

  /**
   * The members of a content class among `files`, in path order. A keyed
   * sync, or a class (a family) already scanned, answers from its member
   * list; else only the listed files of the class's extensions are read, as
   * filesInContentClass reads them (no reader's), and nothing is cached: a
   * bounded reader (React Native's detection window) must not cost a scan
   * of the whole class.
   */
  private filesInContentClassAmong(id: string, files: readonly string[]): readonly string[] {
    const family = contentFamilyOf(id);
    const known = this.replayContentClasses?.members(id) ?? this.contentClassMembers.get(id) ??
      (family && this.contentFamiliesScanned.has(family.id) ? NO_CONTENT_CLASS_MEMBERS : undefined);
    if (known) {
      const members = new Set(known);
      return files.filter(file => members.has(file)).sort(comparePaths);
    }
    const named = contentClass(id);
    return unownedInputReads(this.input, () => files.filter(file => hasContentClassExtension(named, file) && (!named.matches ||
      contentClassesOfBytes(file, readResolverSource(this.input, file, MAX_SOURCE_FILE_SIZE_BYTES).bytes).includes(id)))
      .sort(comparePaths));
  }

  /** Each content class's members as a keyed sync derives them, so resolution reads no other file of a class's extensions. */
  setReplayContentClasses(classes: StagedContentClasses): void {
    this.replayContentClasses = classes;
  }

  /**
   * The Python root set a keyed sync proved unchanged since its predecessor
   * (shared/python-roots-stage.ts). The module search then probes the index
   * for each path it names (one primary-key seek, or one range under a
   * folder) instead of building the index from every file.
   */
  setReplayPythonRoots(roots: PythonRoots): void {
    this.replayPythonRoots = {
      projectRoots: roots.projectRoots,
      localRoots: roots.localRoots,
      hasFile: file => this.isIndexedFile(file),
      hasPythonFileUnder: dir => this.queries.hasPythonFilesUnder(dir),
    };
  }

  /** The text a walk over the indexed files reads: see ResolutionContext.scanFile. */
  private scanFile(filePath: string): string | null {
    if (this.fileCache.has(filePath)) {
      replayInputMemo(this.input, this.fileCache, filePath);
      return this.fileCache.get(filePath) ?? null;
    }
    const { bytes } = readResolverSource(this.input, filePath, MAX_SOURCE_FILE_SIZE_BYTES);
    return bytes === null ? null : withoutLongRuns(bytes.toString('latin1'));
  }

  /**
   * The alias map of one config folder: the project's at the root (`''`), a folder's own
   * tsconfig.json or jsconfig.json below it. It is the derived `alias-map` input, so a reader
   * posts the operation and a keyed sync re-runs it only when the map itself changes.
   */
  private readAliases(directory: string): AliasMap | null {
    const { map, files } = this.input.derived('alias-map', directory || '.');
    for (const file of files) this.moduleConfigFiles.add(path.join(this.projectRoot, file));
    return map && { ...map, baseUrl: path.join(this.projectRoot, map.baseUrl) };
  }

  private nearestAliases(dir: string): AliasMap | null {
    if (!dir || dir === '.' || dir === '/') return null;
    return readInputMemo(this.input, this.dirAliases, dir, () =>
      this.readAliases(dir) ?? this.nearestAliases(path.posix.dirname(dir)));
  }


  /**
   * Create the resolution context
   */
  private createContext(): ResolutionContext {
    const getNodesByName = (name: string) => {
      const cached = this.nameCache.get(name);
      if (cached !== undefined) return cached;
      const result = withoutObjectDataMembers(this.queries.getNodesByName(name));
      this.nameCache.set(name, result);
      return result;
    };

    return {
      input: this.input,
      ...contextReads(this.input, {
        content: this.fileCache,
        existence: this.fileExistsMemo,
        indexed: file => this.knownFiles?.has(file) === true ||
          (file.includes('\\') && this.knownFiles?.has(file.replace(/\\/g, '/')) === true) ||
          (this.replayNodeName !== undefined && (this.queries.getFileByPath(file) !== null ||
            file.includes('\\') && this.isIndexedFile(file))),
      }),
      // A C or C++ `#include` the import resolver can't place is linked by the
      // end of its path, as resolveOneInner's name matching does: protobuf's
      // `google/protobuf/descriptor.upb.h`, which two generated copies end in.
      // cppIncluders reads includes through this, so it sees the include edges
      // a reader sees. A standard header is never the project's: `<math.h>`
      // is not jemalloc's test/math.h, which only its includers may see.
      resolveImport: (ref) => resolveViaImport(ref, this.context) ??
        ((ref.language === 'c' || ref.language === 'cpp') && ref.referenceKind === 'imports' &&
          !isExternalImport(ref.referenceName, ref.language, this.context) ? matchByFilePath(ref, this.context) : null),
      // A path alias makes an import the project's only when it maps the
      // import to a file the index holds. Matching its prefix is not enough:
      // cord-field's `"*": ["./typings/*"]` matches every package, and
      // counting the match bound 169 imports of `@mui/material`'s Typography
      // to its own. Nor is a path that exists on disk: home-assistant's
      // `"lit/decorators": ["./node_modules/lit/decorators.js"]` lands in
      // `node_modules`, topcoder's `config` package on its `config/` folder.
      isOutOfRepoImport: (source, fromFile, language, observed) => {
        const view = observed ?? this.context;
        if (!isExternalImport(source, language, view, { aliasPrefixes: false, fromFile })) return false;
        const resolved = resolveImportPath(source, fromFile, language, view);
        if (resolved !== null && (observed?.isIndexedFile?.(resolved) ?? this.isIndexedFile(resolved))) return false;
        if (this.isDeclaredOutsidePackage(source, fromFile, observed)) return true;
        if (!ESM_IMPORT_LANGUAGES.has(language)) return false;
        return this.isInstalledPackage(source, fromFile, observed);
      },
      resolveModuleFile: (source, fromFile, language) =>
        resolveImportPath(source, fromFile, language, this.context),
      isDeclaredPackage: (source, fromFile, observed) => this.isDeclaredOutsidePackage(source, fromFile, observed),
      isIndexedFile: (filePath) => this.isIndexedFile(filePath),
      getNodesInFile: (filePath: string) => {
        const cached = this.nodeCache.get(filePath);
        if (cached !== undefined) return cached;
        if (this.wideFileNodes?.filePath === filePath) return this.wideFileNodes.nodes;
        const nodes = withoutObjectDataMembers(this.queries.getNodesByFile(filePath));
        if (nodes.length > FILE_NODE_CACHE_BUDGET.max) this.wideFileNodes = { filePath, nodes };
        else this.nodeCache.set(filePath, nodes);
        return nodes;
      },

      fileHasExportedNode: (filePath: string) => {
        const cached = this.nodeCache.get(filePath);
        return cached !== undefined ? cached.some((n) => n.isExported) : this.queries.fileHasExportedNode(filePath);
      },

      getExportedNodesInFile: (filePath: string) => {
        const cached = this.nodeCache.get(filePath);
        return cached !== undefined ? cached.filter((n) => n.isExported) : this.queries.getExportedNodesByFile(filePath);
      },

      getNodesInFileNamed: (filePath: string, name: string) => {
        let cached = this.nodeCache.get(filePath);
        if (cached === undefined) {
          // One name of a file is one query. A file asked for name after name
          // (the one being resolved, or a module half the project imports) is
          // read whole instead: each query went through all of the file's
          // rows, the square of them for a file whose every call asks.
          const count = this.namedLookups.get(filePath) ?? 0;
          if (count < NAMED_LOOKUPS_BEFORE_READ) {
            // A negative count marks a file too large to promote.
            if (count >= 0) this.namedLookups.set(filePath, count + 1);
            return withoutObjectDataMembers(this.queries.getNodesByFileAndName(filePath, name));
          }
          this.namedLookups.delete(filePath);
          cached = withoutObjectDataMembers(this.queries.getNodesByFile(filePath));
          if (cached.length > FILE_NODE_CACHE_BUDGET.max) {
            this.namedLookups.set(filePath, -1);
            return withoutObjectDataMembers(this.queries.getNodesByFileAndName(filePath, name));
          }
          this.nodeCache.set(filePath, cached);
        }
        let byName = this.namedInFile.get(cached);
        if (!byName) {
          byName = new Map();
          for (const n of cached) {
            const same = byName.get(n.name);
            if (same) same.push(n);
            else byName.set(n.name, [n]);
          }
          this.namedInFile.set(cached, byName);
        }
        // A copy: the caller's to keep or change, as the filtered array was.
        return byName.get(name)?.slice() ?? [];
      },

      getNodesByName,

      // Exact membership uses either the warmed set or the indexed replay view.
      // With neither available, a name cannot be declared absent.
      isAbsentName: (name: string) => (this.knownNames !== null || this.replayNodeName !== undefined) && !this.hasKnownName(name),

      getMethodMatches: (typeName: string, methodName: string, language: Language) => {
        const key = `${language} ${typeName}::${methodName}`;
        const cached = this.methodMatchCache.get(key);
        if (cached !== undefined) return cached;
        const want = `${typeName}::${methodName}`;
        let matches: Node[];
        if (typeName.includes('::') || methodName.includes(':')) {
          // Legacy linear filter for the shapes the owner index below can't
          // key exactly: a multi-segment typeName (the endsWith test then
          // spans more than two `::` segments) and ObjC selectors (whose
          // single/empty-keyword colons defeat the segment split). Tiny
          // populations; the per-key memo above still amortizes them.
          matches = [];
          for (const m of getNodesByName(methodName)) {
            if (m.kind !== 'method') continue;
            if (!sameLanguageFamily(m.language, language)) continue;
            const qn = m.qualifiedName;
            if (qn === want || qn.endsWith(`::${want}`)) matches.push(m);
          }
        } else {
          // Owner index: the linear filter above is O(all same-named methods)
          // per CACHE MISS, and on overload-heavy landscapes the distinct
          // (type, method) key space is so large the per-key memo never
          // amortizes — Swift's `init` has tens of thousands of candidates
          // and the compiler repo measured 732µs per failing call, most of it
          // this scan (re-entered once per supertype recursion level, too).
          // Bucket each (language, methodName)'s candidates ONCE by the
          // qualifiedName's last two `::` segments — exactly the span the
          // `qn === want || qn.endsWith('::' + want)` predicate tests for a
          // segment-clean typeName — then every query is a map lookup.
          // Bucket insertion follows candidate order, so each bucket is
          // byte-identical to what the linear filter produced.
          const idxKey = `${language} ${methodName}`;
          let ownerIndex = this.methodOwnerIndexCache.get(idxKey);
          if (!ownerIndex) {
            ownerIndex = new Map<string, Node[]>();
            for (const m of getNodesByName(methodName)) {
              if (m.kind !== 'method') continue;
              if (!sameLanguageFamily(m.language, language)) continue;
              const qn = m.qualifiedName;
              const i2 = qn.lastIndexOf('::');
              if (i2 < 0) continue; // single-segment qn can never match `T::m`
              const i1 = qn.lastIndexOf('::', i2 - 1);
              const bucketKey = i1 < 0 ? qn : qn.slice(i1 + 2);
              const bucket = ownerIndex.get(bucketKey);
              if (bucket) bucket.push(m);
              else ownerIndex.set(bucketKey, [m]);
            }
            this.methodOwnerIndexCache.set(idxKey, ownerIndex);
          }
          matches = ownerIndex.get(want) ?? [];
        }
        this.methodMatchCache.set(key, matches);
        return matches;
      },

      getNodesByQualifiedName: (qualifiedName: string) => {
        const cached = this.qualifiedNameCache.get(qualifiedName);
        if (cached !== undefined) return cached;
        const result = withoutObjectDataMembers(this.queries.getNodesByQualifiedNameExact(qualifiedName));
        this.qualifiedNameCache.set(qualifiedName, result);
        return result;
      },

      getNodesByKind: (kind: Node['kind']) => {
        const cached = this.nodesByKindCache.get(kind);
        if (cached !== undefined) return cached;
        const result = withoutObjectDataMembers(this.queries.getNodesByKind(kind));
        this.nodesByKindCache.set(kind, result);
        return result;
      },

      // Streamed, uncached — synthesizers scan-and-filter whole kinds, and
      // both the materialized array AND the per-kind cache retention are
      // O(nodes) memory (#1212). Per-ref resolvers keep the cached array
      // variant above.
      iterateNodesByKind: (kind: Node['kind']) =>
        kind === 'field' ? iterateWithoutObjectDataMembers(this.queries.iterateNodesByKind(kind)) : this.queries.iterateNodesByKind(kind),

      noteModuleConfigFile: (filePath: string) => {
        this.moduleConfigFiles.add(path.join(this.projectRoot, filePath));
      },

      fileContains: (filePath: string, needle: string) => this.fileContains(filePath, needle),
      scanFile: (filePath: string) => this.scanFile(filePath),

      getFileLines: (filePath: string) => {
        const cached = this.fileLinesCache.get(filePath);
        if (cached !== undefined) {
          replayInputMemo(this.input, this.fileLinesCache, filePath);
          return cached;
        }
        return captureInputMemo(this.input, this.fileLinesCache, filePath, () => {
          const source = this.readFileCached(filePath);
          const lines = source === null ? null : source.split(/\r?\n/);
          if (lines && this.referenceWitnesses) freezeResolutionFileLines(lines);
          this.fileLinesCache.set(filePath, lines);
          return lines;
        });
      },

      getProjectRoot: () => this.projectRoot,

      getAllFiles: () => {
        return this.queries.getAllFilePaths();
      },
      filesInContentClass: (id) => this.filesInContentClass(id),
      filesInContentClassAmong: (id, files) => this.filesInContentClassAmong(id, files),
      stagedPythonRoots: () => this.replayPythonRoots,
      // The ambient-module scan's list (DECLARATION_FILES_CLASS); its readers post ('ambient', 'declaration-files').
      getDeclarationFiles: () => this.filesInContentClass(DECLARATION_FILES_CLASS),
      getFilesInDirectory: (dir) => this.queries.getFilesInDirectory(dir),


      getNodesByLowerName: (lowerName: string) => {
        const cached = this.lowerNameCache.get(lowerName);
        if (cached !== undefined) return cached;
        const result = withoutObjectDataMembers(this.queries.getNodesByLowerName(lowerName));
        this.lowerNameCache.set(lowerName, result);
        return result;
      },

      getNodeNamesOfKinds: (language, kinds) => this.queries.getNodeNamesOfKinds(language, kinds),

      rememberNode: (node: Node) => {
        if (!this.nodeByIdCache.has(node.id)) this.nodeByIdCache.set(node.id, node);
      },

      getNodeById: (id: string) => {
        return this.nodeById(id);
      },

      getSupertypes: (typeName: string, language) => {
        // Union the `implements`/`extends` targets of every same-named type node.
        // Matching by simple name (not id) reconciles a type declared in one node
        // (`KF::Builder`) with conformance declared in a separate extension node
        // (`KF.Builder: KFOptionSetter`) — both have name `Builder`.
        // Memoized per batch generation (see supertypeMemo): within a batch the
        // edge state is fixed, and the conformance walk re-queries the same
        // popular supertypes (Swift stdlib protocols especially) thousands of
        // times per batch.
        const memoKey = `${language} ${typeName}`;
        const hit = this.supertypeMemo.get(memoKey);
        if (hit && hit.gen === this.supertypeGen) {
          this.context.replayDependencyMemo?.(hit, 'supertypes');
          return hit.supers;
        }
        const read = () => {
          const typeNodes = this.context
            .getNodesByName(typeName)
            // Scala singletons can inherit members even though they cannot be parents.
            .filter((n) => n.language === language && (SUPERTYPE_BEARING_KINDS.has(n.kind) ||
              (n.language === 'scala' && n.kind === 'module')));
          const supertypes = new Set<string>();
          for (const tn of typeNodes) {
            for (const edge of this.queries.getOutgoingEdges(tn.id, RESOLUTION_READ_EDGE_KINDS)) {
              const target = this.nodeById(edge.target);
              if (target?.name && target.name !== typeName) supertypes.add(target.name);
            }
            // A Swift conformance to a type the project only extends (SwiftUI's
            // `View`) resolves to nothing — the extension is not the type — yet
            // the members its extensions add are still the conformer's.
            if (language === 'swift') {
              for (const name of swiftExtendedConformances(tn, this.context)) {
                if (name !== typeName) supertypes.add(name);
              }
            }
          }
          return [...supertypes];
        };
        // Keep the read set with this generation's cache entry so eviction
        // discards both the answer and its observations.
        const memo = { gen: this.supertypeGen, supers: [] as string[] };
        memo.supers = this.context.captureDependencyMemo
          ? this.context.captureDependencyMemo(memo, 'supertypes', read) : read();
        this.supertypeMemo.set(memoKey, memo);
        return memo.supers;
      },

      getSupertypeNodes: (id: string) => {
        const hit = this.supertypeNodeMemo.get(id);
        if (hit && hit.gen === this.supertypeGen) return hit.nodes;
        const nodes: Node[] = [];
        for (const edge of this.queries.getOutgoingEdges(id, RESOLUTION_READ_EDGE_KINDS)) {
          const target = this.nodeById(edge.target);
          if (target) nodes.push(target);
        }
        this.supertypeNodeMemo.set(id, { gen: this.supertypeGen, nodes });
        return nodes;
      },

      getSuperclassNodes: (id: string) => {
        const hit = this.superclassNodeMemo.get(id);
        if (hit && hit.gen === this.supertypeGen) return hit.nodes;
        const nodes: Node[] = [];
        for (const edge of this.queries.getOutgoingEdges(id, ['extends'])) {
          const target = this.nodeById(edge.target);
          if (target) nodes.push(target);
        }
        this.superclassNodeMemo.set(id, { gen: this.supertypeGen, nodes });
        return nodes;
      },

      getImportMappings: (filePath: string, language) => {
        const cached = this.importMappingCache.get(filePath);
        if (cached) {
          replayInputMemo(this.input, this.importMappingCache, filePath);
          return cached;
        }
        return captureInputMemo(this.input, this.importMappingCache, filePath, () => {
          const content = this.context.readFile(filePath);
          const mappings = content ? extractImportMappings(filePath, content, language) : [];
          // Every reference in the file observes this array through its witness
          // view; a frozen one is digested once, not once per observation.
          if (this.referenceWitnesses) {
            for (const mapping of mappings) Object.freeze(mapping);
            Object.freeze(mappings);
          }
          this.importMappingCache.set(filePath, mappings);
          return mappings;
        });
      },

      getProjectAliases: () => {
        if (this.projectAliases === undefined) {
          this.projectAliases = captureInputMemo(this.input, this, 'projectAliases', () => this.readAliases(''));
        } else {
          replayInputMemo(this.input, this, 'projectAliases');
        }
        return this.projectAliases;
      },

      getNearestAliases: (fromFile: string) => this.nearestAliases(path.posix.dirname(fromFile.replace(/\\/g, '/'))),

      getPhpWebRoot: (fromFile: string) => this.phpWebRootOf(fromFile),

      getGoPackageDir: (importPath: string, fromFile?: string) => {
        const own = fromFile === undefined ? null : this.nearestGoModule(goDirOf(fromFile));
        const key = `${importPath}\0${own?.rootDir ?? ''}`;
        let hit = this.goPackageDirs.get(key);
        if (!hit) {
          const modules = this.getGoModules();
          const mod = findGoModuleForImport(importPath, modules, own);
          hit = {
            dir: mod ? goModulePackageDir(importPath, mod, this.projectRoot) : null,
            layout: goModuleLayoutKeys(importPath, mod, own, modules, this.projectRoot),
          };
          this.goPackageDirs.set(key, hit);
        }
        // Every reader posts the keys, the one that filled the memo or not (ruling 190).
        for (const layout of hit.layout) this.activeDependencyCapture?.read('go-module-layout', layout, hit.dir === null);
        return hit.dir;
      },

      getWorkspacePackages: observe => {
        if (this.workspacePackages === undefined) {
          observe?.('workspace-manifest-inventory', '');
          this.workspacePackages = captureInputMemo(this.input, this, 'workspacePackages', () =>
            this.input.derived('workspace-fingerprint', '.'));
          this.workspaceDiscovery = lastWorkspaceDiscovery(this.input);
        } else {
          replayInputMemo(this.input, this, 'workspacePackages');
        }
        return this.workspacePackages;
      },

      getReExports: (filePath: string, language) => {
        const cached = this.reExportCache.get(filePath);
        if (cached) {
          replayInputMemo(this.input, this.reExportCache, filePath);
          return cached;
        }
        return captureInputMemo(this.input, this.reExportCache, filePath, () => {
          const content = this.context.readFile(filePath);
          // What matters is the BARREL file's own language — not the consuming
          // reference's. A `.svelte`/`.vue` consumer threads its own language
          // down the re-export chase, which would make extractReExports() bail
          // on a `.ts` index barrel and silently break the chain (#629). Re-key
          // the parse on the barrel's extension so the chase works no matter
          // what kind of file imports through it. Python re-exports through its
          // imports (a package `__init__.py`), so a `.py` barrel parses as Python.
          const isJsFamily = /\.(?:d\.ts|[cm]?tsx?|[cm]?jsx?|ets)$/i.test(filePath);
          const barrelLanguage = isJsFamily ? 'typescript' : /\.py$/i.test(filePath) ? 'python' : language;
          const reExports = content ? extractReExports(content, barrelLanguage) : [];
          if (barrelLanguage === 'python' && this.referenceWitnesses) {
            for (const reExport of reExports) Object.freeze(reExport);
            Object.freeze(reExports);
          }
          this.reExportCache.set(filePath, reExports);
          return reExports;
        });
      },

      getCppIncludeDirs: () => {
        if (this.cppIncludeDirs === undefined) {
          this.cppIncludeDirs = captureInputMemo(this.input, this, 'cppIncludeDirs', () =>
            this.input.derived('cpp-include-dirs', '.'));
        } else {
          replayInputMemo(this.input, this, 'cppIncludeDirs');
        }
        return this.cppIncludeDirs;
      },

      getCargoCrates: () => this.readCargoCrates(),

      getCppIncludeNodes: () => this.queries.getCppIncludeNodes(),
    };
  }

  /**
   * Resolve all unresolved references
   */
  resolveAll(
    unresolvedRefs: UnresolvedReference[],
    onProgress?: (current: number, total: number) => void
  ): ResolutionResult {
    // Pre-load all nodes into memory for fast lookups
    this.warmCaches();
    this.advanceSupertypeGeneration();

    const resolved: ResolvedRef[] = [];
    const unresolved: UnresolvedRef[] = [];
    const byMethod: Record<string, number> = {};

    // Convert to our internal format, using denormalized fields when available
    const refs: UnresolvedRef[] = unresolvedRefs.map((ref) => ({
      fromNodeId: ref.fromNodeId,
      referenceName: ref.referenceName,
      referenceKind: ref.referenceKind,
      line: ref.line,
      column: ref.column,
      filePath: ref.filePath || this.getFilePathFromNodeId(ref.fromNodeId),
      language: ref.language || this.getLanguageFromNodeId(ref.fromNodeId),
      rowId: ref.rowId,
    }));

    const total = refs.length;
    let lastReportedPercent = -1;

    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i]!; // Array index is guaranteed to be in bounds
      const result = this.resolveOneTimed(ref);

      if (result) {
        resolved.push(result);
        byMethod[result.resolvedBy] = (byMethod[result.resolvedBy] || 0) + 1;
      } else {
        unresolved.push(this.parkable(ref));
      }

      // Report progress every 1% to avoid too many updates
      if (onProgress) {
        const currentPercent = Math.floor((i / total) * 100);
        if (currentPercent > lastReportedPercent) {
          lastReportedPercent = currentPercent;
          onProgress(i + 1, total);
        }
      }
    }

    // Final progress report
    if (onProgress && total > 0) {
      onProgress(total, total);
    }

    return {
      resolved,
      unresolved,
      stats: {
        total: refs.length,
        resolved: resolved.length,
        unresolved: unresolved.length,
        byMethod,
      },
    };
  }

  /** Lowercased `knownNames`, built the first time a case-insensitive language asks. */
  private knownLowerNames: Set<string> | null = null;

  private hasKnownName(name: string): boolean {
    const known = this.knownNames?.has(name) ?? this.replayNodeName?.(name) ?? false;
    this.activeDependencyCapture?.read('name', name, !known);
    return known;
  }

  /** `hasAnyPossibleMatch` for a language whose names ignore case: the name, or any `.`/`::`/`->` part of it. */
  private hasAnyPossibleMatchIgnoringCase(name: string): boolean {
    if (!this.knownNames && !this.replayNodeName) return true;
    const lower = name.toLowerCase();
    const known = (part: string) => {
      let present = this.knownLowerNames?.has(part) ?? this.replayFoldedNodeName?.(part);
      if (present === undefined) {
        this.knownNames ??= new Set(this.queries.getAllNodeNames());
        this.knownLowerNames = new Set();
        for (const name of this.knownNames) this.knownLowerNames.add(name.toLowerCase());
        present = this.knownLowerNames.has(part);
      }
      this.activeDependencyCapture?.read('folded-name', part, !present);
      return present;
    };
    return known(lower) || lower.split(/::|->|\./).some((part) => part.length > 0 && known(part));
  }

  /**
   * Check if a reference name has any possible match in the codebase.
   * Uses the pre-built knownNames set to skip expensive resolution
   * for names that definitely don't exist as symbols.
   */
  private hasAnyPossibleMatch(name: string): boolean {
    if (!this.knownNames && !this.replayNodeName) return true;
    // In the view outside the class expressions, names only their classes
    // and members carry name nothing (classExpressionFreeContextFor).
    const only = this.classExpressionFreeBases.has(this.context) ? this.classExpressionOnlyNames() : null;
    const known = (n: string): boolean => {
      const result = this.hasKnownName(n) && !(only?.has(n) ?? false);
      this.referenceWitnesses?.observe('knownName', [n], result);
      return result;
    };

    // Direct name match
    if (known(name)) return true;

    // For qualified names like "obj.method" or "Class::method", check the parts
    const dotIdx = name.indexOf('.');
    if (dotIdx > 0) {
      const receiver = name.substring(0, dotIdx);
      const member = name.substring(dotIdx + 1);
      if (known(receiver) || known(member)) return true;
      // Also check capitalized receiver (instance-method resolution)
      const capitalized = receiver.charAt(0).toUpperCase() + receiver.slice(1);
      if (known(capitalized)) return true;
      // JVM FQN: `com.example.foo.Bar` — the only useful segment is the
      // last one (`Bar`); the earlier check finds `example.foo.Bar` which
      // never matches a node name.
      const lastDot = name.lastIndexOf('.');
      if (lastDot > dotIdx) {
        const tail = name.substring(lastDot + 1);
        if (tail && known(tail)) return true;
      }
    }
    const colonIdx = name.indexOf('::');
    if (colonIdx > 0) {
      const receiver = name.substring(0, colonIdx);
      const member = name.substring(colonIdx + 2);
      if (known(receiver) || known(member)) return true;
      // Multi-segment path `a::b::c` (a Rust/C++ module call like
      // `database::profiles::find`) — the only segment that names a symbol is
      // the last (`c`); `member` above is `b::c`, which never matches a node
      // name, so without this the pre-filter drops the ref before the Rust path
      // resolver ever sees it. Mirror the dotted-name leaf check above.
      const lastColon = name.lastIndexOf('::');
      if (lastColon > colonIdx) {
        const tail = name.substring(lastColon + 2);
        if (tail && known(tail)) return true;
      }
    }

    // Lua/Luau method calls use a single `:` (`lg:log`); R uses `$` (`lg$log`).
    // Check the member (and receiver) around these separators too, so the ref
    // isn't dropped here before the method-call resolver ever sees it. The `:`
    // case is skipped when the name actually contains `::` (handled above).
    for (const sep of [':', '$']) {
      if (sep === ':' && name.includes('::')) continue;
      const sepIdx = name.indexOf(sep);
      if (sepIdx > 0) {
        const receiver = name.substring(0, sepIdx);
        const member = name.substring(sepIdx + 1);
        if (known(member) || known(receiver)) return true;
        const capitalized = receiver.charAt(0).toUpperCase() + receiver.slice(1);
        if (known(capitalized)) return true;
      }
    }

    // For path-like references (e.g., "snippets/drawer-menu.liquid"), check the filename
    const slashIdx = name.lastIndexOf('/');
    if (slashIdx > 0) {
      const fileName = name.substring(slashIdx + 1);
      if (known(fileName)) return true;
    }

    return false;
  }

  /**
   * Does `ref.referenceName` match an import declared in its containing
   * file? Used as a pre-filter escape so re-export chain resolution
   * still gets a chance when the name has no project-wide declaration.
   */
  private matchesAnyImport(ref: UnresolvedRef): boolean {
    const imports = this.context.getImportMappings(ref.filePath, ref.language);
    return imports.length > 0 && importsReadBy(imports, ref.referenceName).length > 0;
  }

  /**
   * Resolve a single reference.
   *
   * Thin decorator over `resolveOneInner` so every strategy — framework,
   * import, name-match, chain, CFML component path — passes through the
   * inheritance target-kind gate at ONE seam. Filtering inside the
   * name-matcher would have covered `matchByExactName` only.
   * Calls that land on an alias binding then forward once to the callable
   * the alias names (see ./alias-binding), regardless of the strategy.
   */
  /**
   * The failed python attribute-chain refs that an edit to `touched` makes
   * resolvable now — what a sync retries after a factory or a base class
   * changed in another file (`pythonAttrRefResolves` answers each one).
   *
   * The candidates are the refs in the files that import a touched file
   * within a few hops, counted once per (calling symbol, name). When there
   * are more than `ceiling` of them — an edit to a module most of the project
   * imports — only those the edit can plausibly reach are kept: an attribute
   * a touched file assigns, a call receiver it defines, a class that
   * subclasses one of its classes, or an attribute assigned from a call to
   * something it defines. Null when even that is over the ceiling; those refs
   * wait for a full index.
   *
   * Past the ceiling, then, these become resolvable only at the next full
   * index: a factory two hops from the edit, a subclass two hops away, and an
   * attribute typed by an annotation — a parameter `c: Client`, or a
   * class-level `c: Client` in a class that only gains the base or import that
   * resolves `Client` in the touched file.
   */
  pythonAttrRetryCandidates(touched: string[], ceiling: number = 2000): UnresolvedReference[] | null {
    const touchedSet = new Set(touched);
    const closure = this.queries.getPythonImporterClosure(touched).filter((f) => !touchedSet.has(f));
    // One answer per (calling symbol, name): the same call written twice in
    // one function resolves the same way, so it is asked — and counted — once.
    const keyOf = (ref: { fromNodeId: string; referenceName: string }) => `${ref.fromNodeId}\0${ref.referenceName}`;
    const resolvable = (refs: UnresolvedReference[]) => {
      const answers = new Map<string, boolean>();
      return refs.filter((ref) => {
        if (!ref.filePath || !ref.language) return false;
        const key = keyOf(ref);
        let ok = answers.get(key);
        if (ok === undefined) answers.set(key, (ok = pythonAttrRefResolves(ref as UnresolvedRef, this.context)));
        return ok;
      });
    };
    const candidates = this.queries.getFailedPythonAttrRefKeys(closure);
    const load = (keys: typeof candidates) => this.queries.getUnresolvedReferencesByIds(keys.map((k) => k.id));
    if (new Set(candidates.map(keyOf)).size <= ceiling) return resolvable(load(candidates));

    const assigned = new Set<string>();
    const defined = new Set<string>();
    const subclassing = new Set<string>();
    const calling = new Set<string>();
    for (const file of touched) {
      const source = this.context.readFile(file);
      if (source) {
        const text = stripCommentsForRegex(source, 'python');
        for (const m of text.matchAll(/\b(?:self|cls)\.(\w+)\s*(?::[^=\n]*)?=(?!=)|^[ \t]+(\w+)\s*(?::[^=\n]*)?=(?!=)/gm)) {
          assigned.add((m[1] ?? m[2])!);
        }
      }
      for (const n of this.context.getNodesInFile(file)) {
        if (n.kind === 'class' || n.kind === 'function' || n.kind === 'method') defined.add(n.name);
      }
      for (const f of this.queries.getPythonFilesWithEdgesInto(file, ['extends'], ['class'])) subclassing.add(f);
      for (const f of this.queries.getPythonFilesWithEdgesInto(file, ['calls', 'instantiates'], ['function', 'method', 'class'])) {
        calling.add(f);
      }
    }

    const callees = new Map<string, Map<string, Set<string>>>(); // file → attr → callee names
    const assignedCallees = (file: string, attr: string): Set<string> => {
      let byAttr = callees.get(file);
      if (!byAttr) {
        byAttr = new Map();
        const source = this.context.readFile(file);
        const text = source ? stripCommentsForRegex(source, 'python') : '';
        for (const m of text.matchAll(/\b(\w+)\s*(?::[^=\n]*)?=(?!=)\s*(?:await\s+)?(?:[\w.]*\.)?(\w+)\s*\(/g)) {
          let set = byAttr.get(m[1]!);
          if (!set) byAttr.set(m[1]!, (set = new Set()));
          set.add(m[2]!);
        }
        callees.set(file, byAttr);
      }
      return byAttr.get(attr) ?? new Set();
    };

    const kept = candidates.filter((ref) => {
      const name = ref.referenceName;
      if (name.includes('().')) return defined.has(name.split('().')[0]!.split('.').pop()!);
      const segs = name.split('.');
      if (segs.length !== 3 || !segs.every((seg) => /^[A-Za-z_]\w*$/.test(seg))) return false;
      const attr = segs[1]!;
      if (assigned.has(attr)) return true;
      if (subclassing.has(ref.filePath) && (segs[0] === 'self' || segs[0] === 'cls')) return true;
      return calling.has(ref.filePath) && [...assignedCallees(ref.filePath, attr)].some((c) => defined.has(c));
    });
    return new Set(kept.map(keyOf)).size <= ceiling ? resolvable(load(kept)) : null;
  }

  resolveOne(ref: UnresolvedRef, selectedView?: ResolutionContext): ResolvedRef | null {
    countSyncWork('resolveOneCalls');
    if (selectedView) {
      const context = this.observeDependencyView(selectedView);
      this.lastResolved = { ref, context };
      return this.resolveOneWith(context, ref);
    }
    // Production code is resolved as if the project's manual mocks were not
    // indexed (see mocklessContextFor), and code outside the named class
    // expressions as if their classes were not (classExpressionFreeContextFor);
    // every strategy below reads the graph through this.context, so it
    // answers for that view.
    const outer = this.context;
    const unviewed = this.classExpressionFreeBases.get(outer) ?? outer;
    const base = unviewed === this.mocklessContext && this.mocklessBase ? this.mocklessBase : unviewed;
    const mockless = this.mocklessContextFor(ref, base) ?? base;
    const context = this.observeDependencyView(this.classExpressionFreeContextFor(ref, mockless) ?? mockless);
    this.lastResolved = { ref, context };
    return this.resolveOneWith(context, ref);
  }

  private observeDependencyView(view: ResolutionContext): ResolutionContext {
    const capture = this.activeDependencyCapture;
    if (!capture || view.observeDependency) return view;
    let observed = this.dependencyViews.get(view);
    if (!observed) {
      observed = observeResolutionContext(view, capture);
      this.dependencyViews.set(view, observed);
      const base = this.classExpressionFreeBases.get(view);
      if (base) this.classExpressionFreeBases.set(observed, base);
    }
    return observed;
  }

  /** The reference resolveOne read last and the context it read it through, for parkable. */
  private lastResolved: { ref: UnresolvedRef; context: ResolutionContext } | null = null;

  /** resolveOneIn with every strategy reading the graph through `context`. */
  private resolveOneWith(context: ResolutionContext, ref: UnresolvedRef): ResolvedRef | null {
    const outer = this.context;
    if (context === outer) return this.resolveOneIn(ref);
    this.context = context;
    try {
      return this.resolveOneIn(ref);
    } finally {
      this.context = outer;
    }
  }

  private resolveOneIn(ref: UnresolvedRef): ResolvedRef | null {
    if (ref.referenceKind === 'function_ref' && ref.language === 'rust' && ref.referenceName.includes('::')) {
      return this.resolveRustPathValue(ref);
    }
    // A Rust call kept with its receiver chain — `self.services.store.put`,
    // `self.store().put` (#2836) — resolves as the call by its method's name
    // did before the extractor kept the chain: every strategy and gate reads
    // that name the same way, and the receiver's type is read through the
    // whole chain where the call is written (matchRustWrittenReceiverCall).
    // The edge keeps the call as written.
    const byName = rustChainedCallByName(ref);
    if (byName) {
      const resolved = this.resolveOneIn(byName);
      return resolved && { ...resolved, original: ref };
    }
    // A C/C++ "call" whose name is a function-like macro visible in this
    // translation unit is a macro expansion, not a call — it must never bind
    // to a same-named function in another file (#1838).
    if (isVisibleCppMacro(ref, this.context)) return null;
    // A Swift type reference never lands on an `extension X {}` node, nor on a
    // nested type it cannot name bare (see ./swift-type-visibility).
    // A name a declaration around the reference declares as a type parameter
    // (`def f[A]`, `class Foo<T>`) is that parameter (see ./type-parameters),
    // and a Dart call to a parameter or local calls that (./dart-local-scope).
    const candidate = gateDartLocal(
      gateTypeParameter(
        gateSwiftTypeTarget(this.gateTargetKind(this.resolveOneInner(ref), ref), ref, this.context),
        ref,
        this.context,
      ),
      ref,
      this.context,
    );
    const scoped = this.gateRustScope(candidate, ref);
    // A Go name its package defines once per build target is the definition
    // the reference's file builds with (see preferGoBuildTwin).
    // A Python name declared with typing.overload runs the def below its stubs (#2963).
    const resolved = preferPythonImplementation(preferGoBuildTwin(this.gateSuperSelfCall(
      scoped?.resolvedBy === 'framework' ? this.gateFrameworkLanguage(scoped, ref) : this.gateLanguage(scoped, ref),
      ref,
    ), ref, this.context), ref, this.context);
    // A Dart class whose field holds its own type (`class Node { Node? next; }`)
    // names itself: a self-edge that says nothing (#2327).
    if (resolved && ref.language === 'dart' && ref.referenceKind === 'references' &&
        resolved.targetNodeId === ref.fromNodeId) return null;
    // The module an import statement names is a module, never a symbol (#2584, #3239).
    if (resolved && (isPythonFromImportModule(ref, this.context) || isPythonImportStatementModule(ref, this.context))) {
      const module = this.nodeById(resolved.targetNodeId);
      if (module && module.kind !== 'file' && module.kind !== 'module') return null;
    }
    if (resolved && (resolved.byName || resolved.resolvedBy === 'exact-match' || resolved.resolvedBy === 'fuzzy') &&
        isGuessedRecordAccessor(resolved, ref, this.context)) return null;
    // A guess by name stops at a monorepo's own edge. (Asked of the winner: taking
    // a candidate out of the pool leaves a lone one, and a lone one is an answer.)
    if (resolved && (resolved.byName || resolved.resolvedBy === 'exact-match' || resolved.resolvedBy === 'fuzzy')) {
      const target = this.nodeById(resolved.targetNodeId);
      if (target && crossesWorkspaceRoot(target, ref, this.context)) return null;
    }
    // A name the calling JS/TS function binds itself (a parameter, a local) in
    // scope at the reference is that binding even when the file imports the
    // name, which the import resolver answers before the matcher's own check.
    if (resolved && resolved.resolvedBy === 'import' && isImportShadowedByJsBinding(resolved, ref, this.context)) return null;
    // A call two or more fields deep from `this` is matched by its name alone:
    // never a property, a field or an import, nor a built-in method name (#2948).
    if (resolved && isRefusedDeepThisTarget(resolved, ref, this.context)) return null;
    // A declaration of a declaration file's `declare module 'x'` is reached
    // through an import of `x`, never by its bare name from a file that
    // reaches no `x` (see reachesAmbientModule).
    if (resolved && resolved.resolvedBy !== 'import') {
      const specifier = this.context.getAmbientDeclaration
        ? this.context.getAmbientDeclaration(resolved.targetNodeId)
        : ambientModuleDeclarations(this.context).get(resolved.targetNodeId);
      this.activeDependencyCapture?.read('ambient', 'declaration-files', specifier === undefined);
      const declaringFile = specifier === undefined ? undefined : this.nodeById(resolved.targetNodeId)?.filePath;
      if (declaringFile !== undefined && declaringFile !== ref.filePath &&
          !reachesAmbientModule(ref, specifier!, declaringFile, this.context)) return null;
    }
    // A Python `self.x()` / `cls.x()` names a member of the instance or the class:
    // never a module-level function of another file, nor what a binding of the
    // attribute doesn't name (#2958).
    if (resolved && ref.language === 'python' && ref.referenceKind === 'calls' && resolved.resolvedBy !== 'framework') {
      const target = this.nodeById(resolved.targetNodeId);
      if (target && !pythonSelfCallReaches(target, ref, this.context)) return null;
    }
    if (!resolved || ref.referenceKind !== 'calls') return resolved;
    // A Pascal call to data runs only a routine the data holds, in scope, and
    // one to a routine nested in another comes only from inside that one (see
    // gatePascalCall).
    const call = ref.language === 'pascal' ? gatePascalCall(resolved, ref, this.context) : resolved;
    if (!call) return null;

    const target = this.nodeById(call.targetNodeId);
    if (!target) return call;

    const dot = ref.referenceName.lastIndexOf('.');
    const memberName = dot >= 0 ? ref.referenceName.slice(dot + 1) : null;
    const forwarded = resolveAliasBinding(target, memberName, this.context);
    if (!forwarded || forwarded.id === call.targetNodeId) return call;

    return this.gateLanguage({
      ...call,
      targetNodeId: forwarded.id,
      confidence: Math.min(call.confidence, 0.85),
    }, ref);
  }

  /**
   * A Rust function passed through its path (`map(Graph::counts)`, #3254)
   * names what the same path written as a call names, gates included: the
   * call's module, `use` and `Self` rules decide, and a std type that only
   * shares a project type's name reaches nothing. Only a function, an
   * inherent method or a trait's own method counts, never one in an `impl
   * Trait for T` block (isRustTraitImplMember), nor another project type's
   * inherent method (isRustOtherTypesMethod).
   */
  private resolveRustPathValue(ref: UnresolvedRef): ResolvedRef | null {
    const asCall = this.resolveOneIn({ ...ref, referenceKind: 'calls' });
    const target = asCall ? this.nodeById(asCall.targetNodeId) : undefined;
    if (!asCall || !target || (target.kind !== 'function' && target.kind !== 'method')) return null;
    if (isRustTraitImplMember(target, this.context)) return null;
    const segments = ref.referenceName.split('::');
    if (isRustOtherTypesMethod(target, segments[segments.length - 2]!.replace(/^r#/, ''), this.context)) return null;
    return { original: ref, targetNodeId: target.id, confidence: asCall.confidence, resolvedBy: 'function-ref' };
  }

  private resolveOneInner(ref: UnresolvedRef): ResolvedRef | null {
    // A local C++ object construction (`T obj(args)`, ref `ns::T::T/1`)
    // resolves ONLY to a constructor of the lexically nearest `T` (#1839).
    if (isCppConstructorRef(ref)) return matchCppConstructor(ref, this.context);
    // A C or C++ base class is the one C++ name lookup finds from where the
    // class is declared — never a namesake of another namespace or language,
    // which a framework's heuristics or name matching would take (see
    // ./cpp-supertypes).
    if (isCppSupertypeRef(ref)) return matchCppSupertype(ref, this.context);
    // So is the type a member of one or an alias is declared with, which only
    // a type can be: a function or macro of that name is no candidate.
    if (isCppDeclaredTypeRef(ref, this.context)) return matchCppDeclaredType(ref, this.context);
    // In Objective-C it is the type of that name the file can see: a function
    // or variable is no candidate, and neither is a guess by any other strategy.
    if (isObjcDeclaredTypeRef(ref)) return matchByExactName(ref, this.context);

    // A Pascal `inherited` call (`inherited Run(N)`, a bare `inherited;`)
    // runs the method of the nearest ancestor that declares the name, never
    // the calling class's own, nor a guess by name.
    if (isPascalInheritedCall(ref)) return matchPascalInheritedCall(ref, this.context);
    // A Pascal name written without parentheses (#2514) links only to a
    // routine its scope reaches, or through a receiver to a method of the
    // receiver's declared type; data of that name links nothing.
    if (isPascalParenlessRef(ref)) return matchPascalParenlessRef(ref, this.context);
    // So does a Pascal call to a name the compiler or the System unit gives
    // meaning to (`SizeOf`, `TypeInfo`, `length(S)`, `Pointer(P)`), whatever
    // its case: only a declaration in the call's scope shadows it.
    if (isPascalSystemCall(ref, this.context)) return matchPascalSystemCall(ref, this.context);
    // A bare Pascal call to a routine nested where it is made (`Inner(1)` in
    // the routine that declares `procedure Inner(N: Integer);`) is that one,
    // and one made in a nested routine is what its scope declares first.
    const nested = matchPascalNestedCall(ref, this.context);
    if (nested) return nested;
    // A Pascal call through a receiver to a name some helper declares is
    // settled by the receiver's type: the method the helper in scope for it
    // adds (`R.Total(3)` through `class helper for TRecord`), else its own.
    const viaHelper = matchPascalHelperCall(ref, this.context);
    if (viaHelper) return viaHelper;
    // A Dart member read (`x.area`) links the getter the receiver's type
    // reaches, as a call, or nothing — never a guess by name (#2338).
    if (isDartMemberRead(ref)) return matchDartMemberRead(ref, this.context);
    // So does a later link of a Dart call chain (`X.autoDispose.family(…)`,
    // `events.map(f).transform(…)`), which arrives by its bare name: a member
    // of what the chain's head and links are declared to be, or nothing (#750).
    if (isDartChainLink(ref, this.context)) return matchDartChainLink(ref, this.context);
    // A Dart annotation (`@riverpod`, `@Riverpod(…)`) is a constant or a
    // constructor call, as written — never a method or function by its name.
    if (isDartAnnotation(ref)) return matchDartAnnotation(ref, this.context);
    // A Go call through a type assertion (`srv.(KVServer).Range(ctx, in)`),
    // which arrives by its bare name, is to a method of the asserted type, or
    // to nothing the project declares.
    const asserted = matchGoAssertedCall(ref, this.context);
    if (asserted !== undefined) return asserted;
    // So is one on what `new(T)` or `make(T, …)` makes (`new(Route).Host("x")`,
    // which the extractor keeps with its T): to a method of T, or nothing.
    const builtin = matchGoBuiltinReceiverCall(ref, this.context);
    if (builtin !== undefined) return builtin;
    // So is one on an indexed element (`schemas[ix].ValidateBytes(data)`,
    // deepcopy's `(*in)[i].DeepCopyInto(…)`): to a method of the element type.
    const indexed = matchGoIndexedCall(ref, this.context);
    if (indexed !== undefined) return indexed;
    // And one on any other receiver the extractor keeps no name for: a
    // fluent chain's later link, a call's result, a composite literal
    // (`model.WithContext(0).Where(1)`, `GitOracle{}.Worktree()`, #2543).
    const chained = matchGoChainedCall(ref, this.context);
    if (chained !== undefined) return chained;

    // A section or snippet a Shopify theme's file names is that theme's own,
    // or nothing: Shopify never looks in another theme (see ./shopify-themes).
    const themeFile = matchShopifyThemeFile(ref, this.context);
    if (themeFile !== undefined) return themeFile;

    // A TS/JS `super.run(…)` runs the method of the class's parent or a
    // nearer ancestor, or one outside the project: never a method found by
    // its name alone (see ./js-super-calls).
    const superCall = matchJsSuperCall(ref, this.context);
    if (superCall !== undefined) return superCall;

    // A Kotlin call through a receiver chain (`engine.pump.drain()`) resolves
    // on the chain's declared type, or gets no edge when that type is a
    // library one. An untyped chain resolves as the bare method name, the ref
    // the extractor emitted before it kept the chain.
    if (ref.language === 'kotlin' && ref.referenceKind === 'calls') {
      // A chain rooted at an imported declaration, `JUtil.Nested.deep()` after
      // `import p.JUtil`, walks that declaration's nested types whichever JVM
      // language declares them; a chain through its properties is typed below.
      const root = ref.referenceName.slice(0, ref.referenceName.indexOf('.'));
      if (root && this.context.getImportMappings(ref.filePath, ref.language).some((m) => m.localName === root)) {
        const viaImport = this.gateLanguage(resolveViaImport(ref, this.context), ref);
        if (viaImport) return viaImport;
      }
      const chain = matchKotlinReceiverChain(ref, this.context);
      if (chain && 'method' in chain) {
        const bare = this.resolveOneInner({ ...ref, referenceName: chain.method });
        return bare ? { ...bare, original: ref } : null;
      }
      if (chain !== undefined) return this.gateLanguage(chain, ref);
    }

    // Skip built-in/external references — except a python call of a
    // builtin-named method through a local or a parameter its def types as a
    // project class (`reg = Registry(); reg.get(k)`, #2583): that reading,
    // by evidence only, is the one way back, and nothing guesses past it.
    if (this.isBuiltInOrExternal(ref)) {
      return this.isPythonBuiltinNamedMethodCall(ref)
        ? this.gateLanguage(matchPythonTypedLocalCall(ref, this.context), ref)
        : null;
    }

    // CFML component paths in inheritance (#1152): `extends="coldbox.system.web.
    // Controller"` names the supertype by its dot-separated path (or `extends=
    // "../base"` by relative file path) — the graph indexes the class under its
    // final segment only, so these die at the fast pre-filter below and never
    // resolved. Handled by a dedicated path-corroborated matcher, gated to
    // inheritance refs only (a dotted `calls` ref is a member-access chain, not
    // a component path). No fallthrough on miss: the full path string can only
    // ever mis-match downstream, and an unresolvable supertype usually lives in
    // an out-of-repo library (mxunit, testbox) — silent beats wrong.
    if (
      (ref.language === 'cfml' || ref.language === 'cfscript') &&
      (ref.referenceKind === 'extends' || ref.referenceKind === 'implements') &&
      (ref.referenceName.includes('.') || ref.referenceName.includes('/'))
    ) {
      return this.resolveCfmlComponentPath(ref);
    }
    // The component a CFML `createObject("component", "a.b.Batch")` makes,
    // named by its component path as `extends` names one (#2652), and a call
    // chained onto a construction — `createObject(…).init()`, `new
    // a.b.Batch().init()`, encoded `a.b.Batch().init` — which is a method of
    // that component or of nothing: no name match may guess past it.
    if (ref.language === 'cfml' || ref.language === 'cfscript') {
      if (ref.referenceKind === 'instantiates' && ref.referenceName.includes('.')) return this.resolveCfmlComponentPath(ref);
      if (ref.referenceKind === 'calls' && CFML_CONSTRUCTED_CALL.test(ref.referenceName)) return this.resolveCfmlConstructedCall(ref);
    }

    // A CFML include names a template by its path from the including file's
    // directory, or from the web root (#2651): `<cfinclude template="../shared/
    // helpers.cfm">` is that file, not whichever `helpers.cfm` file-name
    // matching would settle on. A path that names no file here (one through a
    // server mapping, `/contenscms/…`) is matched by its file name, as before,
    // but only to a file: the symbol strategies below took a path no file
    // matched for another template's import statement of the same path. Nor
    // is it the including file, which a file-name match can land on (Wheels'
    // `views/wheels/wheels.cfm` including `../../wheels/public/wheels.cfm`).
    if ((ref.language === 'cfml' || ref.language === 'cfscript') && ref.referenceKind === 'imports' && isCfmlTemplatePath(ref.referenceName)) {
      const included = this.resolveCfmlIncludePath(ref) ?? matchByFilePath(ref, this.context);
      if (included && this.nodeById(included.targetNodeId)?.filePath === ref.filePath) return null;
      return this.gateLanguage(included, ref);
    }

    // A PHP class written with a namespace in it — `new Alias\X()` through a
    // `use Ns as Alias;` namespace alias, `extends Sub\Base`, `\Ns\X::make()`
    // (#2256). The pre-filter below would drop most of these before any import
    // strategy ran, and PHP gives each one exactly one meaning; resolve it first.
    const phpQualified = resolvePhpQualifiedClassRef(ref, this.context);
    if (phpQualified !== undefined) return this.gateLanguage(phpQualified, ref);

    // A Ruby constant written with its namespace (`Billing::ChargeCard`,
    // `::Foo`) and a call on one (`Billing::ChargeCard.call`) are what Ruby's
    // constant lookup finds from where they are written, or nothing the
    // project declares (see ./ruby-constant-paths). The pre-filter below
    // drops a `::`-rooted name, and the strategies past it would take a
    // namesake by its last name.
    const rubyPath = matchRubyConstantPathRef(ref, this.context);
    if (rubyPath !== undefined) return this.gateLanguage(rubyPath, ref);

    // A bare Rust name a `use` renames (`use crate::util::take as consume;
    // consume()`) is the item its path names, which no declaration carries by
    // that name — the pre-filter below would drop it — and a call to a name a
    // local binds where it is written (a parameter, a `let`, a closure's) is
    // to that local, whatever the file imports (see matchRustUseBoundName).
    const rustBound = matchRustUseBoundName(ref, this.context);
    if (rustBound !== undefined) return this.gateLanguage(rustBound, ref);

    // Fast pre-filter: skip if no symbol with this name exists anywhere
    // AND the name doesn't match a local import. The import escape is
    // necessary because re-export rename chains (`import { login }
    // from './barrel'` where the barrel has `export { signIn as login }
    // from './auth'`) intentionally call a name that has no
    // declaration anywhere — only the renamed upstream symbol does.
    // ArkTS chained-attribute refs carry a leading dot (`.titleStyle`) that
    // routes them to the decorator-gated matcher; the symbol itself is
    // indexed under the bare name, so the existence check strips the dot.
    // Nix static path imports (`import ./x.nix`) and JS/TS module paths
    // (`require('./x')`) name a FILE, not a symbol — they bypass the
    // symbol-existence check and resolve via resolveViaImport.
    let existenceName =
      ref.language === 'arkts' && ref.referenceName.startsWith('.')
        ? ref.referenceName.slice(1)
        : ref.referenceName;
    // Erlang refs carry the call-site arity (`f/1`, `mod::f/2` — #1610); the
    // name index stores bare names, so existence is checked arity-less.
    if (ref.language === 'erlang') existenceName = existenceName.replace(/\/\d{1,3}$/, '');
    // A C or C++ name written from the global scope (`::_pbi::PrivateAccess::
    // GenerateParseTable`, `::memset`) exists when the name under the `::` does.
    if ((ref.language === 'cpp' || ref.language === 'c') && existenceName.startsWith('::')) {
      existenceName = existenceName.slice(2);
    }
    const tPre = this.profileStages ? process.hrtime.bigint() : 0n;
    const preFilterPass =
      isNixPathImportRef(ref) ||
      isJsPathImportRef(ref) ||
      this.hasAnyPossibleMatch(existenceName) ||
      // PHP, Pascal, CFML, COBOL and VB.NET names ignore case: `formatprice()`
      // calls `FormatPrice`, which the exact-name set never lists.
      (CASE_INSENSITIVE_LANGUAGES.has(ref.language) && this.hasAnyPossibleMatchIgnoringCase(existenceName)) ||
      this.matchesAnyImport(ref) ||
      this.frameworkClaimsReference(ref);
    if (this.profileStages) this.stageAdd('preFilter', ref, preFilterPass, tPre);
    if (!preFilterPass) {
      return this.gateLanguage(matchJsStoreBindingCall(ref, this.context), ref);
    }

    // A VB.NET member read (`AppSession.SessionId`, #2305; `x.Normal`,
    // `Me._h.Title`) means what VB.NET's scoping says its receiver is — a
    // project type, whose member and the type itself it links, or a value,
    // whose declared type's member it links — and no framework, import or
    // name strategy guesses past that. Nor past a `With` block's call through
    // a receiver path (`.Run()` in `With Me._h`).
    if (isVbMemberRead(ref)) return this.gateLanguage(matchVbMemberRead(ref, this.context), ref);
    if (isVbPathCall(ref)) {
      return this.gateLanguage(matchVbPathCall(ref, this.context, (name) => isStdMethodName('vbnet', name)), ref);
    }

    // The last name of a TypeScript type written qualified (`React.ReactNode`,
    // `TChat.ChatMessage`) is a member of what its qualifier names, which no
    // framework, import or name strategy may guess past by the name alone.
    const tsQualified = resolveTsQualifiedTypeRef(ref, this.context);
    if (tsQualified !== undefined) return this.gateLanguage(tsQualified, ref);

    // Function-as-value refs (#756) get a dedicated, strictly-gated path:
    // import-based resolution first (an imported callback resolves through its
    // import, the most precise cross-file signal), then matchFunctionRef
    // (same-file first, unique-only cross-file, function/method targets only).
    // They never reach the framework or fuzzy strategies below.
    if (ref.referenceKind === 'function_ref') {
      // `this.<member>` values (TS/JS) resolve ONLY against the enclosing
      // class's own members — never a same-named symbol elsewhere.
      if (ref.referenceName.startsWith('this.')) {
        return this.gateLanguage(this.resolveThisMemberFnRef(ref), ref);
      }
      if ((ref.language === 'python' || ref.language === 'go' || ref.language === 'csharp') && ref.referenceName.includes('.')) {
        return this.gateLanguage(matchFunctionRef(ref, this.context), ref);
      }
      const viaImport = this.gateLanguage(resolveViaImport(ref, this.context), ref);
      // A local of the name in scope is the value handed on, which matchFunctionRef finds (#2949, #3430).
      if (viaImport && !isImportShadowedByJsBinding(viaImport, ref, this.context) &&
          !isImportShadowedByPythonBinding(viaImport, ref, this.context)) {
        const target = this.nodeById(viaImport.targetNodeId);
        if (
          target &&
          (target.kind === 'function' ||
            target.kind === 'method' ||
            // Python (#1478): an imported class used as a value (`return
            // OrgSerializerFull`) resolves through its import like any
            // callback — mirrors matchFunctionRef's bareClassOk.
            (ref.language === 'python' && target.kind === 'class'))
        ) {
          return viaImport;
        }
      }
      return this.gateLanguage(matchFunctionRef(ref, this.context), ref);
    }

    // JVM FQN imports skip framework/name-matcher: `import com.example.Bar`
    // resolves directly through the qualifiedName index, which is unambiguous
    // even when several `Bar` classes exist in different packages.
    const tJvm = this.profileStages ? process.hrtime.bigint() : 0n;
    const jvmImport = resolveJvmImport(ref, this.context);
    if (this.profileStages) this.stageAdd('jvmImport', ref, !!jvmImport, tJvm);
    if (jvmImport) return jvmImport;

    // Razor/Blazor: a markup or `@code` type ref resolves through the file's
    // `@using` namespaces (incl. folder `_Imports.razor`). This precisely
    // disambiguates a simple name that exists in several namespaces — e.g.
    // `CatalogBrand` resolving to `BlazorShared.Models::CatalogBrand` (the DTO,
    // which the `.razor` `@using`s) rather than the same-named domain entity.
    if (ref.language === 'razor') {
      const razorResult = this.resolveRazorUsing(ref);
      if (razorResult) return razorResult;
    }

    // An explicit PHP class import owns its static calls, including an
    // unavailable method. Do not let same-name fallbacks change the receiver
    // to an unrelated Service/Repository type (#1545).
    const phpStaticImport = resolvePhpImportedStaticCall(ref, this.context);
    if (phpStaticImport !== undefined) return this.gateLanguage(phpStaticImport, ref);

    const candidates: ResolvedRef[] = [];

    // Strategy 1: Try framework-specific resolution, by the frameworks that
    // read this reference's language: Express's `logger` middleware rule took
    // a Go method's `*zap.Logger` result for the method itself (etcd).
    // Cross-language bridges are deliberately preserved (Drupal `routing.yml`
    // → PHP controller, RN JS → native `calls`); each lists the language its
    // references are written in. Other code references obey the shared
    // family gate.
    const tFw = this.profileStages ? process.hrtime.bigint() : 0n;
    let fwEarly: ResolvedRef | null = null;
    const frameworks = this.frameworksFor(ref.language);
    if (this.referenceWitnesses?.observing) {
      this.referenceWitnesses.observe('frameworkOrder', [ref.language], frameworks.map((framework) => framework.name));
    }
    for (const framework of frameworks) {
      const witness = this.referenceWitnesses;
      const noop = witness?.observing && frameworkNoop(framework, ref, this.context);
      if (!noop && !hasWitnessedFrameworkReads(framework)) witness?.invalidate(`framework:${framework.name}`);
      const candidate = framework.resolve(ref, this.context);
      if (witness?.observing) {
        if (noop) {
          if (candidate === null) witness.observe('frameworkNoop', [framework.name, ref.filePath, ref.referenceName], true);
          else witness.invalidate(`framework-noop-disagrees:${framework.name}`);
        } else {
          witness.observe('frameworkResult',
            [framework.name, ref.language, ref.filePath, ref.fromNodeId, ref.referenceName, ref.referenceKind, ref.line, ref.column],
            snapshotFrameworkResult(candidate));
        }
      }
      const resolved = this.gateFrameworkLanguage(candidate, ref);
      // Name the resolver on the edge (`metadata.framework`): a Swift→ObjC or
      // React Native bridge hop says how it got into the graph, as a
      // synthesized edge's `synthesizedBy` does.
      const result = resolved ? { ...resolved, metadata: { ...resolved.metadata, framework: framework.name } } : null;
      if (result) {
        if (result.confidence >= 0.9) {
          fwEarly = result; // High confidence, return immediately (below)
          break;
        }
        candidates.push(result);
      }
    }
    if (this.profileStages) this.stageAdd('frameworks', ref, fwEarly !== null, tFw);
    if (fwEarly) return fwEarly;
    // A reference a framework answers alone ends with the frameworks' answer
    // (see FrameworkResolver.ownsReference): Nuxt's `navigateTo(x)` with a
    // destination no route serves is no namesake's call.
    if (frameworks.some((f) => {
      if (!f.ownsReference) return false;
      this.referenceWitnesses?.invalidate(`framework-ownership:${f.name}`);
      return f.ownsReference(ref, this.context);
    })) {
      return candidates.length > 0
        ? candidates.reduce((best, curr) => (curr.confidence > best.confidence ? curr : best))
        : null;
    }
    // A retained untyped chain supplies effect/call-site evidence only. In
    // particular, importing its root does not make the root its call target.
    // A path through module namespaces is not untyped: `z.coerce.number()`
    // after `import * as z`, where the barrel has `export * as coerce`.
    if (isUnresolvedJsMemberCall(ref)) {
      const root = ref.referenceName.slice(0, ref.referenceName.indexOf('.'));
      const namespace = this.context.getImportMappings(ref.filePath, ref.language).some((m) => m.isNamespace && m.localName === root);
      // `App.utils.fmt()` through a path an object literal was hung on (#2300).
      if (!namespace) return this.gateLanguage(matchObjectPathCall(ref, this.context), ref);
      const viaNamespace = this.gateLanguage(resolveViaImport(ref, this.context), ref);
      const target = viaNamespace ? this.nodeById(viaNamespace.targetNodeId) : null;
      return target && (target.kind === 'function' || target.kind === 'method' || target.kind === 'class' || target.kind === 'constant' || target.kind === 'variable')
        ? viaNamespace : null;
    }

    // Strategy 2: Try import-based resolution
    // A TS/JS/Python call-receiver chain (`useStore.getState().reset`, #1683)
    // names the ROOT's import, not the method's: letting resolveViaImport see
    // it binds the call to the imported store constant and the method is
    // never looked up. The name-matcher owns the chain shape for these
    // languages — the Java/Kotlin/C++ chains keep their existing path.
    if (
      ref.referenceKind === 'calls' &&
      CHAIN_SHAPE.test(ref.referenceName) &&
      (ref.language === 'typescript' || ref.language === 'javascript' || ref.language === 'tsx' || ref.language === 'jsx' || ref.language === 'python')
    ) {
      const chainResult = this.gateLanguage(matchReference(ref, this.context), ref);
      // `new Sub().inherited()`: the method may live on a supertype of a
      // project class, resolvable once extends edges exist — defer to the
      // conformance pass like the other chained calls.
      if (!chainResult && NEW_RECEIVER_SHAPE.test(ref.referenceName)) {
        const cls = newReceiverClass(ref, this.context);
        if (cls && this.context.getNodesByName(cls).some((n) => n.kind === 'class' && sameLanguageFamily(n.language, ref.language))) {
          this.deferReference(ref, this.deferredChainRefs);
        }
      }
      return chainResult;
    }

    const tImp = this.profileStages ? process.hrtime.bigint() : 0n;
    // `self.get_ip()` is a method call on the instance even when the file
    // also imports a function named `get_ip`: the import never names it. Nor
    // does TS/JS's `this.findAll()` name the file's `import { findAll }` (#2954).
    const selfCall = ref.referenceKind === 'calls' &&
      (ref.language === 'python' || JS_SELF_CALL_LANGUAGES.has(ref.language)) &&
      this.context.getImportMappings(ref.filePath, ref.language).some((m) => m.localName === ref.referenceName) &&
      (isPythonSelfCall(ref, this.context) || isJsThisCall(ref, this.context));
    let importResult = selfCall ? null : this.gateLanguage(resolveViaImport(ref, this.context), ref);
    // A name the calling code binds in scope at the reference — a parameter, a
    // local, a nested function, in the calling function or one around it — is
    // that binding, which the name match below finds (#2949), and so is the
    // receiver of `stream.onAbort()` (#2953).
    if (importResult && isImportShadowedByJsBinding(importResult, ref, this.context)) importResult = null;
    if (this.profileStages) this.stageAdd('viaImport', ref, !!importResult, tImp);
    if (importResult) {
      if (importResult.confidence >= 0.9) return importResult;
      candidates.push(importResult);
    }

    // PHP include/require paths resolve to files via import resolution only.
    // If that didn't find the file, do NOT fall back to the symbol
    // name-matcher — it would mis-connect e.g. "inc/db.php" to an unrelated
    // db.php elsewhere in the tree (a wrong edge is worse than none, #660).
    // Terraform refs are directory-scoped by language semantics — the
    // framework resolver IS the whole rulebook (`var.X` can never legally
    // bind outside its module directory), so the name-matcher's
    // qualified-name fallback would only ever add wrong cross-module edges.
    // Nix static path imports are file references for the same reason —
    // falling through would let "./x.nix" name-match an unrelated node. So
    // is a Dart import's URI: `package:flutter/foundation.dart` matched by
    // its last segment went to riverpod's own foundation.dart. And a Lua
    // `require`, whose leaf matched the local it is assigned to.
    if (isPhpIncludePathRef(ref) || isCobolCopybookRef(ref) || isNixPathImportRef(ref) || isDartImportRef(ref) || isLuaRequireRef(ref) || ref.language === 'terraform') {
      return candidates.length > 0
        ? candidates.reduce((best, curr) =>
            curr.confidence > best.confidence ? curr : best
          )
        : null;
    }

    // Strategy 3: Try name matching
    const tName = this.profileStages ? process.hrtime.bigint() : 0n;
    let nameResult = this.gateLanguage(matchReference(ref, this.context), ref);
    if (this.profileStages) this.stageAdd('nameMatch', ref, !!nameResult, tName);
    // Nix has no ambient cross-file namespace — a callee binds lexically
    // (same file) or through explicit import/callPackage wiring (the import
    // path above). A cross-file name match is wrong by construction: every
    // module `inherit (lib) mkOption`s the same nixpkgs helpers, so the
    // matcher would link each `mkOption` call to whichever file's inherit
    // binding it happened to pick. Same-file matches only.
    if (nameResult) {
      const target = this.nodeById(nameResult.targetNodeId);
      // A definition its language makes file-local — a C `static`, a Kotlin
      // `private fun`, a Go unexported name in another package, a Rust
      // non-`pub` item outside its module subtree — cannot be what a name in
      // another file means, whichever strategy chose it (#1730).
      if (target && !isVisibleAcrossFiles(target, ref, this.context)) {
        nameResult = null;
      } else if (ref.language === 'nix') {
        if (!target || target.filePath !== ref.filePath) {
          nameResult = null;
        }
      } else if (target && target.language === 'nix') {
        // The reverse direction is just as impossible: no other language can
        // symbolically call into a .nix binding (interop is eval/CLI, never a
        // linkable symbol) — without this, a Python script's `split()` lands
        // on some module's `split = ...` binding as a low-confidence match.
        nameResult = null;
      }
    }
    if (nameResult) {
      candidates.push(nameResult);
    }

    if (candidates.length === 0) {
      // Defer a chained static-factory/fluent call the first pass couldn't
      // resolve — its method may live on a supertype the receiver conforms to,
      // resolvable once implements/extends edges exist (the conformance pass).
      if (
        ref.referenceKind === 'calls' &&
        CHAIN_LANGUAGES.has(ref.language) &&
        CHAIN_SHAPE.test(ref.referenceName)
      ) {
        this.deferReference(ref, this.deferredChainRefs);
      } else if (
        // PHP `$this->prop->method()` (encoded `this->prop.method`): its method
        // may live on the property's declared supertype, resolvable only once
        // implements/extends edges exist — defer to the same conformance pass.
        ref.referenceKind === 'calls' &&
        ref.language === 'php' &&
        PHP_PROP_SHAPE.test(ref.referenceName)
      ) {
        this.deferReference(ref, this.deferredChainRefs);
      }
      return null;
    }

    // Return highest confidence candidate
    return candidates.reduce((best, curr) =>
      curr.confidence > best.confidence ? curr : best
    );
  }

  /**
   * Create edges from resolved references
   */
  createEdges(resolved: ResolvedRef[], rawOrdinals?: (number | undefined)[]): Edge[] {
    return resolved.flatMap((ref) => {
      // `function_ref` (#756) is internal-only: it persists as a `references`
      // edge (the registration site depends on the callback), distinguishable
      // by metadata.resolvedBy === 'function-ref'. callers/impact already
      // traverse `references`, so registration sites surface with no
      // graph-layer changes.
      let kind: Edge['kind'] =
        ref.edgeKind ??
        (ref.original.referenceKind === 'function_ref' ? 'references' : ref.original.referenceKind);

      // Promote "extends" to "implements" when a class/struct targets an interface
      if (kind === 'extends') {
        const targetNode = this.nodeById(ref.targetNodeId);
        if (targetNode && (targetNode.kind === 'interface' || targetNode.kind === 'protocol')) {
          const sourceNode = this.nodeById(ref.original.fromNodeId);
          if (sourceNode && sourceNode.kind !== 'interface' && sourceNode.kind !== 'protocol') {
            kind = 'implements';
          }
        }
      }

      // A Go call whose callee is a type is a conversion — `Category(s)`,
      // `(*Pair)(p)`, `model.Kind(3)` — which uses the type, and calls or
      // instantiates nothing (#2581).
      if (kind === 'calls' && ref.original.language === 'go') {
        const targetNode = this.nodeById(ref.targetNodeId);
        if (targetNode && GO_TYPE_KINDS.has(targetNode.kind)) kind = 'references';
      }

      // A Pascal call written with a bare name that resolves to a type is a
      // typecast: `TButton(Sender).Caption`, `PInt64Rec(P)^.Lo`, `F :=
      // TFoo(Obj)`. Delphi builds an object only through a constructor
      // (`TFoo.Create`), so the code refers to the type and creates nothing.
      if (
        kind === 'calls' &&
        ref.original.language === 'pascal' &&
        !ref.original.referenceName.includes('.') &&
        PASCAL_CAST_TARGET_KINDS.has(this.nodeById(ref.targetNodeId)?.kind ?? '')
      ) {
        kind = 'references';
      }

      // Promote "calls" to "instantiates" when the resolved target is a
      // class/struct/union. Languages without a `new` keyword (Python, Ruby)
      // express instantiation as `Foo()` — extraction can't tell that
      // apart from a function call without symbol info, but resolution
      // can: if `Foo` resolves to a class, the call IS an instantiation.
      if (kind === 'calls') {
        const targetNode = this.nodeById(ref.targetNodeId);
        if (
          targetNode &&
          (targetNode.kind === 'class' || targetNode.kind === 'struct' || targetNode.kind === 'union')
        ) {
          kind = 'instantiates';
        }
      }

      // One reference can name several targets — a navigation whose
      // destination is a conditional reaches every arm. Each becomes its own
      // edge, sharing this resolution's kind and confidence.
      const targets = [
        { targetNodeId: ref.targetNodeId, metadata: ref.metadata },
        ...(ref.alsoTargets ?? []),
      ];
      if (rawOrdinals) {
        for (let i = 0; i < targets.length; i++) rawOrdinals.push(ref.original.rowId);
      }
      return targets.map((t) => ({
        source: ref.original.fromNodeId,
        target: t.targetNodeId,
        kind,
        line: ref.original.line,
        column: ref.original.column,
        metadata: {
          ...(t.metadata ?? {}),
          confidence: ref.confidence,
          resolvedBy: ref.resolvedBy,
          // The ORIGINAL reference text (and kind, when edge-kind promotion
          // rewrote it — calls→instantiates, extends→implements,
          // function_ref→references). If this edge's target is later removed
          // by a re-index, the edge is resurrected as exactly this ref and
          // re-resolved (#1240 removal case) — a faithful resurrection, so
          // re-resolution can never bind anywhere a full re-index wouldn't.
          // Reconstruction from the target node's name instead would strip
          // receiver/qualifier context (`h.greet` → `greet`) and risk a
          // wrong rebind; edges without refName (pre-#1240, synthesized) are
          // deliberately NOT resurrected for the same reason.
          refName: ref.original.referenceName,
          ...(ref.original.referenceKind !== kind ? { refKind: ref.original.referenceKind } : {}),
          // Uniform marker for function-as-value edges (#756), regardless of
          // which strategy resolved them (import vs matchFunctionRef) — lets
          // tooling label "callback registration" and lets validation diff
          // exactly the edges this feature added.
          ...(ref.original.referenceKind === 'function_ref' ? { fnRef: true } : {}),
        },
      }));
    });
  }

  /**
   * Split resolved refs into rows deletable by id and hand-built refs that
   * must fall back to the key-tuple delete. Rows loaded from the database
   * carry their row id and are deleted by exactly that id; the key tuple
   * omits line/col, so it also removes SIBLING rows — the same caller calling
   * the same callee at other lines — that a later batch hadn't attempted yet:
   * when a batch boundary split a caller's same-named call sites, the later
   * sites' edges were silently never created (#1269).
   */
  private static partitionResolvedCleanup(resolved: ResolvedRef[]): {
    rowIds: number[];
    legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }>;
  } {
    const rowIds: number[] = [];
    const legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }> = [];
    for (const r of resolved) {
      if (r.original.rowId != null) rowIds.push(r.original.rowId);
      else legacyKeys.push({
        fromNodeId: r.original.fromNodeId,
        referenceName: r.original.referenceName,
        referenceKind: r.original.referenceKind,
      });
    }
    return { rowIds, legacyKeys };
  }

  /**
   * Same row-id precision for parking unresolvable refs as status='failed'
   * (#1240): the key-tuple fallback would flip same-key sibling rows in later
   * batches to 'failed' before they were ever attempted, and resolution
   * outcome can differ per call site (receiver-type inference reads the
   * ref's line), so a sibling must not inherit this row's failure (#1269).
   */
  private static partitionFailedCleanup(unresolved: UnresolvedRef[]): {
    byRowId: Array<{ rowId: number; referenceName: string; referenceKind: string; nameTail?: string }>;
    legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string; nameTail?: string }>;
  } {
    const byRowId: Array<{ rowId: number; referenceName: string; referenceKind: string; nameTail?: string }> = [];
    const legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string; nameTail?: string }> = [];
    for (const r of unresolved) {
      if (r.rowId != null) byRowId.push({ rowId: r.rowId, referenceName: r.referenceName, referenceKind: r.referenceKind, nameTail: r.nameTail });
      else legacyKeys.push({
        fromNodeId: r.fromNodeId,
        referenceName: r.referenceName,
        referenceKind: r.referenceKind,
        nameTail: r.nameTail,
      });
    }
    return { byRowId, legacyKeys };
  }

  /**
   * `ref`, which no strategy resolved, with the tail it is parked under when
   * that is not the one its name gives: a reference through an import
   * binding the module doesn't declare by that name waits for the module
   * (see importBindingTail). Decided here, where the file's import mappings
   * are still cached from the attempt — in a resolver-pool worker too. A
   * receiver's type is read through the context the attempt read it in,
   * whose readings it reuses.
   */
  private parkable(ref: UnresolvedRef): UnresolvedRef {
    const read = this.lastResolved?.ref === ref ? this.lastResolved.context : this.context;
    const tail = importBindingTail(ref, this.context, read);
    if (tail) ref.nameTail = tail;
    return ref;
  }

  /** A deferred attempt is unfinished work, not a final failure (#1577). */
  private nonDeferredFailures(unresolved: UnresolvedRef[]): UnresolvedRef[] {
    return unresolved.filter((ref) => ref.rowId == null || !this.deferredRowIds.has(ref.rowId));
  }

  private deferReference(ref: UnresolvedRef, queue: UnresolvedRef[]): void {
    this.referenceWitnesses?.invalidate();
    queue.push(ref);
    if (ref.rowId != null) this.deferredRowIds.add(ref.rowId);
  }

  /**
   * Resolve and persist edges to database
   */
  resolveAndPersist(
    unresolvedRefs: UnresolvedReference[],
    onProgress?: (current: number, total: number) => void
  ): ResolutionResult {
    const prerequisites = unresolvedRefs.filter(ReferenceResolver.isPrerequisite);
    if (prerequisites.length > 0 && prerequisites.length < unresolvedRefs.length) {
      const first = this.resolveAndPersist(prerequisites, (current) => onProgress?.(current, unresolvedRefs.length));
      const rest = this.resolveAndPersist(
        unresolvedRefs.filter((ref) => !ReferenceResolver.isPrerequisite(ref)),
        (current) => onProgress?.(prerequisites.length + current, unresolvedRefs.length)
      );
      return ReferenceResolver.mergeResults(first, rest);
    }
    const result = this.resolveAll(unresolvedRefs, onProgress);

    // Create edges from resolved references
    const edges = this.createEdges(result.resolved);

    // Insert edges into database
    if (edges.length > 0) {
      this.queries.insertEdges(edges);
    }

    // Clean up resolved refs from unresolved_refs table so metrics are accurate
    if (result.resolved.length > 0) {
      const { rowIds, legacyKeys } = ReferenceResolver.partitionResolvedCleanup(result.resolved);
      this.queries.deleteReferencesByRowIds(rowIds);
      this.queries.deleteSpecificResolvedReferences(legacyKeys);
    }

    // Park unresolvable refs as status='failed' — parity with
    // resolveAndPersistBatched. Deleting them was wrong (#1240): a ref whose
    // own file never changes is otherwise gone forever, so when a DIFFERENT
    // file later gains the export/symbol that would satisfy it, no sync can
    // recreate the edge — only a full re-index. Failed rows are excluded from
    // the pending readers, which preserves the #1187 orphan sweep's
    // invariant in status form: after a COMPLETED pass nothing it processed
    // is still 'pending', so any pending row at rest belongs to an
    // interrupted run and the sweep can key off the pending count.
    if (result.unresolved.length > 0) {
      const { byRowId, legacyKeys } = ReferenceResolver.partitionFailedCleanup(this.nonDeferredFailures(result.unresolved));
      this.queries.markReferencesFailedByRowIds(byRowId);
      this.queries.markReferencesFailed(legacyKeys);
    }

    return result;
  }

  /**
   * Yielding counterpart of {@link resolveAndPersist} for a caller-supplied
   * ref list — used by sync's failed-ref retry pass (#1240). Same persistence
   * semantics: resolved refs become edges and their rows are deleted;
   * still-unresolvable refs are (re-)marked failed (a no-op for rows already
   * in that status). Yields per-ref because sync can run on the daemon's
   * liveness-watchdog thread (#850/#1091) and a retry set is unbounded when
   * a large edit lands many popular symbol names at once.
   */
  async resolveAndPersistListYielding(refs: UnresolvedReference[]): Promise<ResolutionResult> {
    const prerequisites = refs.filter(ReferenceResolver.isPrerequisite);
    if (prerequisites.length > 0 && prerequisites.length < refs.length) {
      const first = await this.resolveAndPersistListYielding(prerequisites);
      const rest = await this.resolveAndPersistListYielding(refs.filter((ref) => !ReferenceResolver.isPrerequisite(ref)));
      return ReferenceResolver.mergeResults(first, rest);
    }
    const maybeYield = createYielder();
    const result = await this.resolveBatchYielding(refs, maybeYield);
    await this.persistResolutionResult(result, maybeYield);
    return result;
  }

  private async persistResolutionResult(result: ResolutionResult, maybeYield: MaybeYield,
    phase?: DeferredReferencePhase, replay?: ReplayReferenceFeed['persistDeferred']): Promise<number> {
    const PERSIST_CHUNK = 1000;
    const producers = phase === undefined ? undefined : this.resolutionProducers;
    const outcomes = phase === undefined ? undefined : this.referenceDependencies?.outcomes;
    const ordinals: (number | undefined)[] | undefined = producers || replay || outcomes?.observesDeferred() ? [] : undefined;
    const edges = this.createEdges(result.resolved, ordinals);
    if (phase && replay && ordinals) return replay(phase, result, edges, ordinals);
    if (phase && ordinals) outcomes?.verifyDeferred(phase, result, edges, ordinals);
    for (let i = 0; i < edges.length; i += PERSIST_CHUNK) {
      const stop = i + PERSIST_CHUNK;
      const chunk = edges.slice(i, stop);
      if (producers && phase && ordinals) producers.recordEdges(phase, 0, ordinals.slice(i, stop), chunk, this.queries, i);
      else this.queries.insertEdges(chunk);
      await maybeYield();
    }

    const resolvedCleanup = ReferenceResolver.partitionResolvedCleanup(result.resolved);
    for (let i = 0; i < resolvedCleanup.rowIds.length; i += PERSIST_CHUNK) {
      this.queries.deleteReferencesByRowIds(resolvedCleanup.rowIds.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }
    for (let i = 0; i < resolvedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
      this.queries.deleteSpecificResolvedReferences(resolvedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }

    const failedCleanup = ReferenceResolver.partitionFailedCleanup(this.nonDeferredFailures(result.unresolved));
    for (let i = 0; i < failedCleanup.byRowId.length; i += PERSIST_CHUNK) {
      this.queries.markReferencesFailedByRowIds(failedCleanup.byRowId.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }
    for (let i = 0; i < failedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
      this.queries.markReferencesFailed(failedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }

    return edges.length;
  }

  /** Finalize the durable queue only AFTER its edges have been inserted. */
  private async persistDeferredReferences(phase: DeferredReferencePhase,
    deferred: UnresolvedRef[], resolved: ResolvedRef[], replay?: ReplayReferenceFeed['persistDeferred']): Promise<number> {
    for (const ref of deferred) if (ref.rowId != null) this.deferredRowIds.delete(ref.rowId);
    const matched = new Set(resolved.map((ref) => ref.original));
    const unresolved = deferred.filter((ref) => !matched.has(ref));
    const count = await this.persistResolutionResult({
      resolved,
      unresolved,
      stats: { total: deferred.length, resolved: resolved.length, unresolved: unresolved.length, byMethod: {} },
    }, createYielder(), phase, replay);
    const producers = this.resolutionProducers;
    if (producers) {
      producers.recordDeferred(phase, deferred.map(ref => ref.rowId),
        new Set(resolved.flatMap(({ original }) => original.rowId === undefined ? [] : [original.rowId])));
      producers.dependencies.flush();
    }
    if (count > 0) this.clearCaches();
    return count;
  }

  private observeDeferred<T>(ref: UnresolvedRef, settle: () => T): T {
    const dependencies = this.referenceDependencies;
    const capture = this.resolutionProducers?.dependencies ??
      (dependencies?.captureDeferred || dependencies?.outcomes.observesDeferred() ? dependencies?.capture : undefined);
    if (!capture) return settle();
    const original = this.context;
    if (this.dependencyContext?.capture !== capture) {
      this.dependencyContext = { capture, context: observeResolutionContext(original, capture) };
    }
    this.context = this.dependencyContext.context;
    this.activeDependencyCapture = capture;
    capture.begin(dependencies ? dependencies.producer(ref) : ref.rowId, ref.fromNodeId, true);
    let recorded = false;
    try {
      const result = settle();
      recorded = true;
      return result;
    } finally {
      capture.end(recorded);
      this.activeDependencyCapture = undefined;
      this.context = original;
    }
  }

  /** Same two phases as the bounded DB reader: persist wiring before calls. */
  private static isPrerequisite(ref: UnresolvedReference): boolean {
    return ref.referenceKind === 'imports' || ref.referenceKind === 'extends' || ref.referenceKind === 'implements';
  }

  private static mergeResults(first: ResolutionResult, rest: ResolutionResult): ResolutionResult {
    const byMethod = { ...first.stats.byMethod };
    for (const [method, count] of Object.entries(rest.stats.byMethod)) {
      byMethod[method] = (byMethod[method] ?? 0) + count;
    }
    return {
      resolved: first.resolved.concat(rest.resolved),
      unresolved: first.unresolved.concat(rest.unresolved),
      stats: {
        total: first.stats.total + rest.stats.total,
        resolved: first.stats.resolved + rest.stats.resolved,
        unresolved: first.stats.unresolved + rest.stats.unresolved,
        byMethod,
      },
    };
  }

  /**
   * Second resolution pass for chained static-factory / fluent calls whose
   * chained method is defined on a SUPERTYPE the receiver's type conforms to —
   * a protocol-extension / inherited / default-interface method (#750). The
   * first pass can't resolve these because `implements`/`extends` edges aren't
   * built yet; this runs AFTER edges are persisted, so `context.getSupertypes`
   * (and the conformance fallback in resolveMethodOnType) can walk them.
   *
   * Operates only on the leftover unresolved refs that have the `inner().method`
   * chain shape, for the dotted-chain languages — a small set — and is idempotent
   * (re-resolving an already-resolved ref is a no-op since it's been deleted).
   * Returns the number of newly-created edges.
   */
  async resolveChainedCallsViaConformance(replay?: ReplayReferenceFeed['persistDeferred']): Promise<number> {
    const deferred = this.deferredChainRefs;
    this.deferredChainRefs = [];
    if (deferred.length === 0) return 0;

    // Read fresh edges (the main pass built the implements/extends edges after
    // these refs were deferred). matchDottedCallChain now resolves a method on a
    // supertype via context.getSupertypes -> resolveMethodOnType's conformance walk.
    this.clearCaches();
    // This post-pass runs synchronously on the indexer's main thread; yield
    // periodically so the #850 liveness watchdog heartbeat can fire on a repo
    // with many deferred chained calls (#1091).
    const maybeYield = createYielder();
    const resolved: ResolvedRef[] = [];
    for (const ref of deferred) {
      // PHP `this->prop.method` resolves via matchMethodCall (declared-type
      // inference + resolveMethodOnType conformance walk); `::`-receiver
      // languages (Rust) split on `::` (matchScopedCallChain); other
      // dotted-receiver languages on `.` (matchDottedCallChain).
      const match = this.observeDeferred(ref, () => {
        const chainMatch = (ref.language === 'php' && PHP_PROP_SHAPE.test(ref.referenceName))
          ? matchMethodCall(ref, this.context)
          : NEW_RECEIVER_SHAPE.test(ref.referenceName)
          ? matchNewReceiverCall(ref, this.context)
          : SCOPED_CHAIN_LANGUAGES.has(ref.language)
          ? matchScopedCallChain(ref, this.context)
          : matchDottedCallChain(ref, this.context);
        return this.gateLanguage(chainMatch, ref);
      });
      if (match) resolved.push(match);
      await maybeYield();
    }
    return this.persistDeferredReferences('conformance', deferred, resolved, replay);
  }

  private readGoMethodWitness(typeName: string, methodName: string, dir: string, context: ResolutionContext) {
    return witnessGoUnreadMethod(typeName, methodName, dir, context,
      (file, limit) => readResolverSource(this.input, file, limit).bytes);
  }

  private fingerprintAmbientInputs(): string {
    if (this.ambientWitnessInputs !== undefined) return this.ambientWitnessInputs;
    const hash = createHash('sha256');
    for (const file of this.queries.getAllFilePaths()) {
      if (!isDeclarationFile(file)) continue;
      let digest = 'absent';
      try {
        const { bytes, size } = readResolverSource(this.input, file, MAX_SOURCE_FILE_SIZE_BYTES);
        if (bytes) digest = createHash('sha256').update(bytes).digest('hex');
        else if (size !== undefined) digest = `oversize:${size}`;
      } catch { /* no declaration content was readable */ }
      hash.update(JSON.stringify([file, digest]));
    }
    return (this.ambientWitnessInputs = hash.digest('hex'));
  }

  canAdmitReferenceGroups(): boolean {
    return this.referenceWitnesses?.canReuse === true &&
      this.frameworksFor('go').every(framework => framework === goResolver && framework.claimsReference === undefined) &&
      this.frameworks.every(framework => (!framework.postExtract || framework.name === 'express' || framework.name === 'react') &&
        (!framework.crossFileNodes || framework.name === 'react'));
  }

  hasPostExtractFrameworkHooks(): boolean {
    return this.frameworks.some(framework => framework.postExtract || framework.crossFileNodes);
  }

  canExecuteAffectedReferences(): boolean {
    return this.canAdmitReferenceGroups() && !this.hasPostExtractFrameworkHooks();
  }

  canExecuteTransitiveReferences(): boolean {
    return this.canExecuteAffectedReferences() && this.plainTypeScriptScope() && this.frameworksFor('typescript').length === 0;
  }

  private plainPythonScope(): boolean {
    return this.frameworksFor('python').length === 0 && this.manualMockNames() === null;
  }

  private plainJavaScriptScope(): boolean {
    return this.frameworksFor('javascript').length === 0 && this.manualMockNames() === null && this.classExpressions() === null;
  }

  private plainTypeScriptScope(): boolean {
    return this.frameworksFor('typescript').every(supportsFrameworkNoop) && this.manualMockNames() === null && this.classExpressions() === null;
  }

  private filteredTypeScriptScope(filePath: string): boolean {
    return this.frameworksFor('typescript').every(supportsFrameworkNoop) && this.manualMockNames() === null &&
      this.classExpressions() !== null && this.classExpressionSourceFiles?.has(filePath) === false;
  }

  verifyReferenceGroupProbe(probe: string, expected: string): boolean {
    const parsed = safeJsonParse<[string, unknown[]] | null>(probe, null);
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || !Array.isArray(parsed[1])) return false;
    const [method, args] = parsed;
    let result: unknown;
    switch (method) {
      case 'plainPythonScope':
        if (args.length !== 0) return false;
        result = this.referenceWitnesses?.canReusePython === true && this.plainPythonScope();
        break;
      case 'getPythonModuleLayout':
        if (args.length !== 0) return false;
        result = getPythonModuleLayout(this.context).fingerprint;
        break;
      case 'plainJavaScriptScope':
        if (args.length !== 0) return false;
        result = this.plainJavaScriptScope();
        break;
      case 'plainTypeScriptScope':
        if (args.length !== 0) return false;
        result = this.plainTypeScriptScope();
        break;
      case 'filteredTypeScriptScope':
        if (args.length !== 1 || typeof args[0] !== 'string') return false;
        result = this.filteredTypeScriptScope(args[0]);
        break;
      case 'getWorkspacePackages':
        if (args.length !== 0) return false;
        result = this.context.getWorkspacePackages?.();
        break;
      case 'frameworkClaim': {
        const name = args[1];
        const language = args[0];
        if ((language !== 'go' && language !== 'typescript' && language !== 'python') || typeof name !== 'string') return false;
        result = this.frameworksFor(language).some(framework => framework.claimsReference?.(name));
        break;
      }
      case 'frameworkOrder':
        if (args[0] !== 'go' && args[0] !== 'typescript' && args[0] !== 'python') return false;
        result = this.frameworksFor(args[0]).map(({ name }) => name);
        break;
      case 'frameworkNoopOrder':
        result = this.matchesFrameworkNoopOrder(args);
        break;
      case 'ambientInputs':
        result = this.fingerprintAmbientInputs();
        break;
      case 'getGoPackageDir':
        if (typeof args[0] !== 'string' || (args[1] != null && typeof args[1] !== 'string')) return false;
        result = this.context.getGoPackageDir?.(args[0], args[1] ?? undefined);
        break;
      case 'fileExists':
        if (args.length !== 1 || typeof args[0] !== 'string') return false;
        result = this.isIndexedFile(args[0]) || this.context.fileExists(args[0]);
        break;
      case 'readFile':
      case 'getFileLines':
      case 'getImportMappings':
      case 'getReExports':
      case 'scanFile':
      case 'fileContains': {
        const read = this.context[method] as ((...params: unknown[]) => unknown) | undefined;
        if (!read || typeof args[0] !== 'string') return false;
        result = read(...args);
        break;
      }
      default:
        if (!isPythonLookupProbe(method)) return false;
        result = readPythonLookup(this.context, method, args);
        if (result === undefined) return false;
    }
    return fingerprintReferenceProbe(result) === expected;
  }

  private matchesFrameworkNoopOrder(args: unknown[]): boolean {
    const frameworks = this.frameworksFor('typescript');
    return args[0] === FRAMEWORK_NOOP_VERSION && args.length === frameworks.length + 1 &&
      frameworks.every((framework, index) => supportsFrameworkNoop(framework) && framework.name === args[index + 1]);
  }

  private resolveWitnessed(ref: UnresolvedRef, candidates: readonly string[] | undefined,
    witnesses: ReferenceWitnesses, appended: boolean): ReferenceOutcome {
    const resolve = (selectedView?: ResolutionContext): ReferenceOutcome => {
      const result = this.resolveOneTimed(ref, selectedView);
      return { result, nameTail: result ? undefined : this.parkable(ref).nameTail };
    };
    if (appended) {
      witnesses.stats.resolved++;
      return resolve();
    }
    const base = this.context;
    const name = ref.referenceName;
    // The builtin checks can use a file binding cache or read the global
    // name table directly. Keep those references on the exact path.
    const plainPython = ref.language === 'python' && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name) &&
      !PYTHON_BUILT_INS.has(name) && !PYTHON_BUILTIN_NAMES.has(name) && !PYTHON_BUILT_IN_METHODS.has(name) &&
      !this.isPythonBuiltinNamedMethodCall(ref) && this.plainPythonScope();
    const scopedLanguage = ref.language === 'go' || ref.language === 'typescript' || ref.language === 'javascript' ||
      ref.language === 'tsx' || ref.language === 'jsx' || plainPython;
    const scopedKind = ref.referenceKind === 'calls' ||
      plainPython && ref.referenceKind === 'imports' ||
      ref.language === 'go' && (ref.referenceKind === 'references' || ref.referenceKind === 'function_ref') ||
      ref.language === 'typescript' && witnesses.canCapturePhaseReferences && (ref.referenceKind === 'imports' || ref.referenceKind === 'extends' ||
        ref.referenceKind === 'references');
    const exactReason = !scopedKind ? 'reference kind' : !scopedLanguage ? 'language'
      : this.mocklessContextFor(ref, base) !== null ? 'manual mock view' : undefined;
    const eligible = exactReason === undefined;
    const expressionLanguage = eligible && CLASS_EXPRESSION_REF_LANGUAGES.has(ref.language);
    const classView = expressionLanguage ? this.classExpressionFreeContextFor(ref, base) : null;
    const effective = classView ?? base;
    const hiddenOnly = classView ? this.classExpressionOnlyNames() : null;
    // Version 5 can supply individual bare-call witnesses under the same
    // scope. Builtins and excluded graph views still take the exact path.
    const reuseScope = ref.language !== 'python' || witnesses.canReusePython ||
      (ref.referenceKind === 'calls' && !name.includes('.'));
    if (eligible && witnesses.mode === 'reuse' && reuseScope && !this.referenceDependencies?.exact()) {
      const hit = witnesses.reuse(ref, candidates, (method, args) => {
        switch (method) {
          case 'nodeById': return this.nodeById(args[0] as string);
          case 'classExpressionView': return classView !== null;
          case 'plainPythonScope': return this.plainPythonScope();
          case 'getPythonModuleLayout': return args.length === 0 && plainPython ? getPythonModuleLayout(base).fingerprint : undefined;
          case 'plainJavaScriptScope': return this.plainJavaScriptScope();
          case 'plainTypeScriptScope': return this.plainTypeScriptScope();
          case 'filteredTypeScriptScope': return this.filteredTypeScriptScope(ref.filePath);
          case 'knownName': return this.hasKnownName(args[0] as string) && !(hiddenOnly?.has(args[0] as string) ?? false);
          case 'ambientTarget': return ambientModuleDeclarations(effective).get(args[0] as string);
          case 'ambientInputs': return this.fingerprintAmbientInputs();
          case 'frameworkClaim': return this.frameworkClaimsReference(ref);
          case 'frameworkOrder': return this.frameworksFor(ref.language).map((framework) => framework.name);
          case 'frameworkNoopOrder': return this.matchesFrameworkNoopOrder(args);
          case 'frameworkNoop': {
            const framework = this.frameworksFor(ref.language).find(({ name }) => name === args[0]);
            return !!framework && args[1] === ref.filePath && args[2] === ref.referenceName && frameworkNoop(framework, ref, effective);
          }
          case 'goUnreadMethod':
            return this.readGoMethodWitness(args[0] as string, args[1] as string, args[2] as string, base);
          case 'frameworkResult': {
            const framework = this.frameworksFor(ref.language).find(({ name }) => name === args[0]);
            return framework && hasWitnessedFrameworkReads(framework)
              ? snapshotFrameworkResult(framework.resolve(ref, effective)) : undefined;
          }
          default: {
            if (isPythonLookupProbe(method)) return plainPython ? readPythonLookup(base, method, args) : undefined;
            const inBase = method.startsWith('base:');
            const key = (inBase ? method.slice(5) : method) as keyof ResolutionContext;
            const operation = (inBase ? base : effective)[key] as ((...args: unknown[]) => unknown) | undefined;
            return operation?.(...args);
          }
        }
      }, classView !== null);
      if (hit) return hit;
    }
    witnesses.stats.resolved++;
    if (exactReason) witnesses.note(exactReason);
    if (!eligible || !witnesses.canCapture(ref)) return resolve();
    // Keep dependency memo hooks on the stable view before adding a per-reference proxy.
    const observedView = this.observeDependencyView(effective);
    const ambientDeclaration = (id: string) => {
      const answer = ambientModuleDeclarations(observedView).get(id);
      if (classView) observedView.observeDependency?.('ambient', 'declaration-files', answer === undefined);
      witnesses.observe('ambientInputs', [], this.fingerprintAmbientInputs());
      witnesses.observe('ambientTarget', [id], answer);
      return answer;
    };
    const goUnreadMethod: ResolutionContext['goUnreadMethod'] = ref.language === 'go'
      ? (typeName, methodName, dir) => {
        const evidence = this.readGoMethodWitness(typeName, methodName, dir, base);
        if (!evidence) {
          witnesses.invalidate('go-unread-input');
          return goUnreadFileDeclares(typeName, methodName, dir, base);
        }
        // The bytes of each unread file it checked decide the answer, and the
        // fact per file is kept for every reader (GO_UNREAD_WITNESSES): each
        // reader posts those files, on a hit as on the fill (ruling 190).
        for (const [file] of evidence.checked) observedView.observeDependency?.('source', file, false);
        witnesses.observe('goUnreadMethod', [typeName, methodName, dir], evidence);
        return evidence.blocked;
      }
      : undefined;
    return witnesses.capture(ref, candidates, observedView, ambientDeclaration, (observed, unfiltered) => {
      this.context = unfiltered;
      if (classView) this.classExpressionFreeBases.set(observed, unfiltered);
      if (expressionLanguage) witnesses.observe('classExpressionView', [], classView !== null);
      if (plainPython) witnesses.observe('plainPythonScope', [], true);
      if (ref.language === 'javascript' && this.plainJavaScriptScope()) witnesses.observe('plainJavaScriptScope', [], true);
      if (ref.language === 'typescript') {
        if (this.frameworksFor('typescript').every(supportsFrameworkNoop)) {
          witnesses.observe('frameworkNoopOrder', [FRAMEWORK_NOOP_VERSION, ...this.frameworksFor('typescript').map(({ name }) => name)], true);
        }
        if (classView) witnesses.observe('filteredTypeScriptScope', [ref.filePath], this.filteredTypeScriptScope(ref.filePath));
        else witnesses.observe('plainTypeScriptScope', [], this.plainTypeScriptScope());
      }
      try {
        observed.readFile(ref.filePath);
        if (plainPython) observed.getImportMappings(ref.filePath, ref.language);
        return resolve(observed);
      } finally {
        if (classView) this.classExpressionFreeBases.delete(observed);
        this.context = base;
        this.lastResolved = null;
      }
    }, goUnreadMethod, classView ? base : undefined, plainPython ? () => getPythonModuleLayout(base) : undefined);
  }

  /**
   * Resolve one batch with a yield checkpoint between EVERY ref so the #850
   * liveness heartbeat can fire on a slow/dense batch (#1091). The checkpoint
   * granularity is per-ref — not per-N-refs — because per-ref cost is unbounded
   * in the worst case (a collision-heavy method name whose candidate set misses
   * the LRU re-fetches tens of thousands of rows): any fixed N multiplies that
   * worst case into the watchdog window, which is how v1.2.0 still got killed
   * at "Resolving refs" on large Java monorepos (#1122). `maybeYield()` is a
   * ~ns time check when under budget, so per-ref checkpoints cost nothing.
   * Behaviourally identical to `resolveAll(batch)`: `warmCaches()` is
   * idempotent (guarded) and `resolveOne` is independent per ref, so yielding
   * between refs changes only timing, never which edges get created.
   */
  private async resolveBatchYielding(
    batch: UnresolvedReference[],
    maybeYield: MaybeYield,
    postExtractStart = Number.POSITIVE_INFINITY,
  ): Promise<ResolutionResult> {
    this.warmCaches();
    this.advanceSupertypeGeneration();
    this.referenceWitnesses?.beginBatch();

    const capture = this.resolutionProducers?.dependencies ?? this.referenceDependencies?.capture;
    const original = this.context;
    if (capture) {
      this.activeDependencyCapture = capture;
      if (this.dependencyContext?.capture !== capture) {
        this.dependencyContext = { capture, context: observeResolutionContext(original, capture) };
      }
      this.context = this.dependencyContext.context;
    }
    const resolved: ResolvedRef[] = [];
    const unresolved: UnresolvedRef[] = [];
    const byMethod: Record<string, number> = {};
    try {
      for (const raw of batch) {
        const previousReuse = this.referenceWitnesses?.stats.reused;
        const ref: UnresolvedRef = {
          fromNodeId: raw.fromNodeId,
          referenceName: raw.referenceName,
          referenceKind: raw.referenceKind,
          line: raw.line,
          column: raw.column,
          filePath: raw.filePath || this.getFilePathFromNodeId(raw.fromNodeId),
          language: raw.language || this.getLanguageFromNodeId(raw.fromNodeId),
          rowId: raw.rowId,
        };
        capture?.begin(this.referenceDependencies ? this.referenceDependencies.producer(ref) : raw.rowId, raw.fromNodeId);
        const outcome = this.referenceWitnesses && this.resolveWitnessed(ref, raw.candidates, this.referenceWitnesses,
          (raw.rowId ?? 0) >= postExtractStart);
        const result = outcome ? outcome.result : this.resolveOneTimed(ref);
        if (result) {
          resolved.push(result);
          byMethod[result.resolvedBy] = (byMethod[result.resolvedBy] || 0) + 1;
        } else {
          if (outcome) {
            if (outcome.nameTail !== undefined) ref.nameTail = outcome.nameTail;
            unresolved.push(ref);
          } else {
            unresolved.push(this.parkable(ref));
          }
        }
        capture?.end(this.referenceWitnesses?.stats.reused === previousReuse);
        // Fast-path the per-ref yield check: awaiting the async no-op costs a
        // microtask hop per ref, which dominates at ~10⁵ refs (see MaybeYield).
        const y = maybeYield();
        if (y) await y;
      }
      this.referenceWitnesses?.flush();
      capture?.flush();
    } finally {
      if (capture) {
        this.activeDependencyCapture = undefined;
        this.context = original;
      }
    }

    return {
      resolved,
      unresolved,
      stats: {
        total: batch.length,
        resolved: resolved.length,
        unresolved: unresolved.length,
        byMethod,
      },
    };
  }

  /**
   * Resolve a list of refs and return everything the ADMISSION side needs to
   * persist the outcome: resolutions, failures, the deferred post-pass refs
   * this run produced (drained, so the caller owns routing them), and stats.
   * This is the resolver-worker entry point — it runs the exact per-ref loop
   * of resolveBatchYielding, minus the main-thread yields (worker threads have
   * no watchdog heartbeat to starve). Results are in input order.
   */
  /**
   * CODEGRAPH_RESOLVE_PROFILE=1: per-outcome wall-clock histogram of
   * resolveOne, keyed by the winning strategy (`resolvedBy`) or
   * `fail:<referenceKind>` — the §7a.2 "profile the per-ref path" probe. The
   * kernel-scale batch loop is ~430s and CORE-INVARIANT (835.9s pooled-4-on-8
   * ≈ 812.5s sequential-on-2 for the whole superphase), so the next lever is
   * which CLASS of ref the time belongs to, not more parallelism. Off by
   * default: the hrtime pair costs ~100ns/ref only when the env is set.
   */
  private resolveProfile: Map<string, { n: number; ns: bigint }> | null =
    process.env.CODEGRAPH_RESOLVE_PROFILE ? new Map() : null;

  /**
   * CODEGRAPH_RESOLVE_PROFILE=2 additionally attributes time to the
   * STRATEGIES inside resolveOne (`stage:<name>|<refKind>|hit/miss` rows in
   * the same histogram) — i.e. WHICH machinery a failing class of refs pays
   * for, not just that it fails. =1 keeps the per-outcome rows only.
   */
  private profileStages: boolean = process.env.CODEGRAPH_RESOLVE_PROFILE === '2';

  private stageAdd(stage: string, ref: UnresolvedRef, hit: boolean, t0: bigint): void {
    if (!this.resolveProfile) return;
    const dt = process.hrtime.bigint() - t0;
    const key = `stage:${stage}|${ref.referenceKind}|${hit ? 'hit' : 'miss'}`;
    const slot = this.resolveProfile.get(key);
    if (slot) {
      slot.n++;
      slot.ns += dt;
    } else {
      this.resolveProfile.set(key, { n: 1, ns: dt });
    }
  }

  private resolveOneTimed(ref: UnresolvedRef, selectedView?: ResolutionContext): ResolvedRef | null {
    // One exact resolution attempt per reference a resolution loop takes up.
    countSyncWork('exactAttempts');
    if (!this.resolveProfile) return this.resolveOne(ref, selectedView);
    const t0 = process.hrtime.bigint();
    const result = this.resolveOne(ref, selectedView);
    const dt = process.hrtime.bigint() - t0;
    const key = result ? result.resolvedBy : `fail:${ref.referenceKind}`;
    const slot = this.resolveProfile.get(key);
    if (slot) {
      slot.n++;
      slot.ns += dt;
    } else {
      this.resolveProfile.set(key, { n: 1, ns: dt });
    }
    return result;
  }

  /** Dump the CODEGRAPH_RESOLVE_PROFILE histogram to stderr (no-op when off). */
  dumpResolveProfile(label: string): void {
    if (!this.resolveProfile || this.resolveProfile.size === 0) return;
    const rows = [...this.resolveProfile.entries()]
      .map(([k, v]) => ({ k, n: v.n, ms: Number(v.ns / 1_000_000n) }))
      .sort((a, b) => b.ms - a.ms);
    for (const r of rows) {
      console.error(
        `[resolve-profile] ${label} ${r.k}: n=${r.n} total=${(r.ms / 1000).toFixed(1)}s avg=${((r.ms * 1000) / Math.max(1, r.n)).toFixed(0)}µs`
      );
    }
    // =2 only: this thread's matchReference sub-stage table rides along.
    dumpNameMatcherProfile(label);
  }

  resolveListForAdmission(refs: UnresolvedReference[]): {
    resolved: ResolvedRef[];
    unresolved: UnresolvedRef[];
    deferredChain: UnresolvedRef[];
    deferredThisMember: UnresolvedRef[];
    byMethod: Record<string, number>;
  } {
    this.warmCaches();
    this.advanceSupertypeGeneration();
    const resolved: ResolvedRef[] = [];
    const unresolved: UnresolvedRef[] = [];
    const byMethod: Record<string, number> = {};
    for (const raw of refs) {
      const ref: UnresolvedRef = {
        fromNodeId: raw.fromNodeId,
        referenceName: raw.referenceName,
        referenceKind: raw.referenceKind,
        line: raw.line,
        column: raw.column,
        filePath: raw.filePath || this.getFilePathFromNodeId(raw.fromNodeId),
        language: raw.language || this.getLanguageFromNodeId(raw.fromNodeId),
        rowId: raw.rowId,
      };
      const result = this.resolveOneTimed(ref);
      if (result) {
        resolved.push(result);
        byMethod[result.resolvedBy] = (byMethod[result.resolvedBy] || 0) + 1;
      } else {
        unresolved.push(this.parkable(ref));
      }
    }
    this.deferredRowIds.clear(); // the admission side now owns both queues
    return {
      resolved,
      unresolved,
      deferredChain: this.deferredChainRefs.splice(0),
      deferredThisMember: this.deferredThisMemberRefs.splice(0),
      byMethod,
    };
  }

  /**
   * The resolver's live ResolutionContext — resolver-pool workers use it to
   * run synthesis passes against their own read-only connection.
   */
  getResolutionContext(): ResolutionContext {
    return this.context;
  }

  /**
   * Re-queue deferred post-pass refs produced by resolver workers, preserving
   * their admission order so resolveChainedCallsViaConformance /
   * resolveDeferredThisMemberRefs process them exactly as the sequential path
   * would have.
   */
  appendDeferredFromWorkers(deferredChain: UnresolvedRef[], deferredThisMember: UnresolvedRef[]): void {
    for (const ref of deferredChain) this.deferReference(ref, this.deferredChainRefs);
    for (const ref of deferredThisMember) this.deferReference(ref, this.deferredThisMemberRefs);
  }

  /** Resolve stored extraction output; framework and import resolution still read project files. */
  async resolveFullIndex(
    onProgress: ((progress: IndexProgress) => void) | undefined,
    runBatches: (
      onResolution: (current: number, total: number) => void,
      onLinking: (current: number, total: number) => void,
      feed: ReplayReferenceFeed | undefined,
      pendingPopulation: number,
    ) => Promise<ResolutionResult>,
    afterBatchedResolution?: () => void,
    phases?: SharedPhaseObserver,
    prepareReferences?: (canStream: boolean, appended: readonly UnresolvedReference[],
      postExtractUnchanged: boolean) => ReplayReferenceFeed | undefined,
    scopedPostExtract?: (frameworks: readonly FrameworkResolver[], context: ResolutionContext, invalidate: () => void) => void,
  ): Promise<void> {
    phases?.enter('post-extract');
    // Some framework detectors need the indexed files (for example the Swift
    // and Objective-C bridge). Detection at open can't see them on a fresh DB.
    const tReinit = Date.now();
    this.initialize();
    const feed = scopedPostExtract
      ? this.resolveScopedExtraction(scopedPostExtract, prepareReferences)
      : this.resolveFullExtraction(prepareReferences);
    phases?.checkpoint('post-extract');
    phases?.enter('resolve-and-link');
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] resolver-reinit: ${Date.now() - tReinit}ms`);

    const unresolvedCount = feed?.total ?? this.queries.getUnresolvedReferencesCount();
    onProgress?.({ phase: 'resolving', current: 0, total: unresolvedCount });
    const tResolve = Date.now();
    await runBatches(
      (current, total) => {
        phases?.sample();
        onProgress?.({ phase: 'resolving', current, total });
      },
      (current, total) => onProgress?.({ phase: 'linking', current, total }),
      feed,
      unresolvedCount,
    );
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] resolution: ${Date.now() - tResolve}ms`);
    afterBatchedResolution?.();
    phases?.checkpoint('resolve-and-link');
    phases?.enter('deferred-and-parameter-flow');

    // Deferred lookups need the conformance and inheritance edges written by
    // the batched pass (#750, #808). Parameter flow also needs its persisted call edges.
    const tChained = Date.now();
    const conformance = this.baseBuildProgress?.('deferred-conformance');
    await this.resolveChainedCallsViaConformance(feed?.persistDeferred);
    feed?.afterDeferred?.('conformance');
    conformance?.();
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[synth-timing] chainedConformance: ${Date.now() - tChained}ms`);
    const tDeferred = Date.now();
    const deferredMembers = this.baseBuildProgress?.('deferred-this-members');
    await this.resolveDeferredThisMemberRefs(feed?.persistDeferred);
    feed?.afterDeferred?.('this-member');
    deferredMembers?.();
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[synth-timing] deferredThisMember: ${Date.now() - tDeferred}ms`);
    if (this.baseDerivedDb && this.queries.hasFilesOfLanguage('ruby')) this.resolutionProducers?.captureOrdinaryBoundary();
    const parameterFlow = this.baseBuildProgress?.('parameter-flow');
    if (feed?.settleParameterFlow) await feed.settleParameterFlow(this.context);
    else await this.resolveParameterFlows();
    parameterFlow?.();
    phases?.checkpoint('final');
  }

  private resolveScopedExtraction(
    run: (frameworks: readonly FrameworkResolver[], context: ResolutionContext, invalidate: () => void) => void,
    prepare: ((canStream: boolean, appended: readonly UnresolvedReference[],
      postExtractUnchanged: boolean) => ReplayReferenceFeed | undefined) | undefined,
  ): ReplayReferenceFeed | undefined {
    run(this.frameworks, this.context, () => this.clearCaches());
    this.clearCaches();
    return prepare?.(true, [], true);
  }

  private resolveFullExtraction(
    prepare: ((canStream: boolean, appended: readonly UnresolvedReference[],
      postExtractUnchanged: boolean) => ReplayReferenceFeed | undefined) | undefined,
  ): ReplayReferenceFeed | undefined {
    // React's table reconciliation can append pending inputs or delete a node
    // whose references still live in the raw input stream. The keyed seed's
    // post-extract takes the base build's path, where a failing hook throws
    // instead of leaving the pending set unknown, so every framework streams.
    let canStream = prepare !== undefined && (this.postExtractPartitions !== undefined || !this.frameworks.some(framework =>
      (framework.crossFileNodes && framework !== reactResolver) ||
      (framework.postExtract && framework !== reactResolver && framework !== expressResolver)));
    const appended: UnresolvedReference[] = [];
    if (!canStream) prepare?.(false, appended, false);
    const fallback: { failure?: { error: unknown } } = {};
    const spillBeforeDelete = () => {
      if (!canStream) return;
      canStream = false;
      try { prepare?.(false, appended, false); }
      catch (error) { fallback.failure = { error }; throw error; }
    };
    let hookFailed = false;
    const updates = this.runPostExtract(canStream ? spillBeforeDelete : undefined, canStream ? refs => {
      if (canStream) for (const ref of refs) appended.push(ref);
      else this.queries.insertUnresolvedRefsBatch(refs);
    } : undefined, () => { hookFailed = true; });
    if (fallback.failure) throw fallback.failure.error;
    return canStream ? prepare?.(true, appended, updates === 0 && !hookFailed) : undefined;
  }

  /**
   * Resolve and persist in batches to keep memory bounded.
   * Processes unresolved references in chunks, persisting edges and cleaning
   * up resolved refs after each batch to avoid accumulating large arrays.
   */
  async resolveAndPersistBatched(
    ...args: Parameters<ReferenceResolver['resolveBatchesAndSynthesize']>
  ): Promise<ResolutionResult> {
    // Ruling 191a counts the whole scans a sync makes while resolution runs.
    const leave = enterSyncResolve();
    try {
      return await this.resolveBatchesAndSynthesize(...args);
    } finally { leave(); }
  }

  /** resolveAndPersistBatched's work, inside its whole-scan window. */
  async resolveBatchesAndSynthesize(
    onProgress?: (current: number, total: number) => void,
    batchSize: number = 5000,
    onSynthesisProgress?: (done: number, total: number) => void,
    // When provided, big batches fan out across a read-only resolver-worker
    // pool with results admitted in canonical order (see resolver-pool.ts).
    // Sequential fallback on any pool failure. CODEGRAPH_NO_PARALLEL_RESOLVE=1
    // disables entirely. bulkEdgeLoad hooks (when provided) bracket the batch
    // loop with drop/recreate of the non-unique edge indexes on big runs —
    // see DatabaseConnection.beginBulkEdgeLoad. backpressure (when provided)
    // is the WAL valve's writer-side backstop (WalCheckpointValve.backpressure):
    // called at pool-idle boundaries so a full backfill can actually complete —
    // the valve's timer-driven passive passes stay perpetually partial against
    // the pool's continuous reads, which is how a kernel-scale resolution grew
    // a 22GB WAL on a 4.6GB DB (migration plan §7a.1).
    parallel?: {
      dbPath: string;
      /**
       * A full index: the workers may take this resolver's frameworks, detected
       * on this same index, and its reads of files the parse has just read.
       */
      shareFrameworks?: boolean;
      bulkEdgeLoad?: {
        begin: () => void;
        end: () => void | Promise<void>;
        /** Indexes `end` leaves for later; built while the pool runs synthesis. */
        deferred?: () => void;
      };
      /** unresolved_refs index window for the batched loop — the loop only
       *  reads the status index + PK; dropping the sync-path ref indexes cuts
       *  each per-batch DELETE's B-tree work (DatabaseConnection.beginBulkRefLoad). */
      refIndexLoad?: { begin: () => void; end: () => void | Promise<void> };
      backpressure?: () => Promise<void> | null;
      /**
       * Called once the pool is going to start, before any worker opens the
       * database, whether it starts before the first batch or mid-run: a fresh
       * index moves its fast-init journal to WAL here, so the workers' reads
       * never wait on this thread's commits, nor its commits on their reads.
       */
      beforePool?: () => void;
    },
    synthesize: boolean = true,
    referenceFeed?: ReplayReferenceFeed,
    referenceWrites?: ReplayReferenceWrites,
  ): Promise<ResolutionResult> {
    // Resolution runs on the indexer's MAIN thread, and the #850 liveness
    // watchdog SIGKILLs a process whose event loop stalls past its window (60s
    // by default). A single dense batch's resolveAll — or the synthesis pass
    // below — can exceed that on a large repo, killing a VALID in-progress index
    // (#1091). A shared yielder lets both give the watchdog heartbeat a regular
    // window to fire; see ./cooperative-yield.
    const maybeYield = createYielder();

    if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
      console.error(`[pool-timing] backpressure hook: ${parallel?.backpressure ? 'present' : 'absent'}`);
    }

    // CODEGRAPH_RESOLVE_PROFILE loop-stage attribution: the §7a.2 kernel-scale
    // histogram showed resolveOne owns only ~93s of the ~436s batch loop —
    // these counters name where the other ~340s goes (reads, edge build+insert,
    // deletes/marks, the per-batch count guard).
    const loopProf: Record<string, number> | null = process.env.CODEGRAPH_RESOLVE_PROFILE
      ? { read: 0, settle: 0, backpressure: 0, recycle: 0, createEdges: 0, insertEdges: 0, deletes: 0, marks: 0, countGuard: 0 }
      : null;
    const lp = (k: string, t0: number): void => { if (loopProf) loopProf[k] = (loopProf[k] ?? 0) + (Date.now() - t0); };
    let tLp = 0;

    this.replayNodeName = referenceFeed?.hasNodeName;
    this.replayFoldedNodeName = referenceFeed?.hasFoldedNodeName;
    await this.warmCachesYielding(maybeYield);

    const total = referenceFeed?.total ?? this.queries.getUnresolvedReferencesCount();
    let processed = 0;
    const aggregateStats = {
      total: 0,
      resolved: 0,
      unresolved: 0,
      byMethod: {} as Record<string, number>,
    };

    // Parallel pool. A run large enough to start one up front waits for it to
    // boot (module load + readonly DB open + framework detect + cache warm ≈
    // hundreds of ms) rather than resolve on this thread meanwhile: the first
    // batch is the prerequisites, and in C++ the first qualified base class reads
    // every source file for the project's namespace aliases, one synchronous
    // stretch on the thread the liveness watchdog watches (#1091), 20 s or more
    // on a project the size of LLVM. The wait is bounded and a failure ends it
    // (poolStartSettled), and any failure downgrades to sequential permanently.
    // A full index near that bar starts the pool before its first batch too, but
    // goes on while it boots: there the first batch is the work the boot can
    // hide behind, and the pool is ready for the second, where the adaptive
    // check below would only start it after the first and have it for the third
    // (two sequential batches of a Kotlin project of 142,000 refs). A pool
    // engaged mid-loop keeps the loop running while it boots as well.
    let pool: ResolverPool | null = null;
    let poolReady = false;
    // True once pool creation has been attempted by EITHER engage site (the
    // start before the first batch, at or near the ref-count gate, or the
    // adaptive projection below) — a pool that
    // failed or was destroyed must stay down (downgrade is permanent), and
    // tryCreate's sizing probes shouldn't re-run every batch on hosts that
    // declined.
    let poolEngageTried = false;
    const createPool = (t0: number, why: string, worth?: number): ResolverPool | null => {
      poolEngageTried = true;
      if (!parallel || this.referenceWitnesses || referenceFeed) return null;
      const p = ResolverPool.tryCreate(
        parallel.dbPath,
        this.projectRoot,
        parallel.shareFrameworks ? this.getDetectedFrameworks() : undefined,
        worth,
        parallel.beforePool,
        (files) => this.adoptModuleConfigFiles(files)
      );
      if (p && parallel.shareFrameworks) {
        const scans = this.projectScans();
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] project scans: ${scans.cpp ? 'shared' : 'none'}`);
        if (scans.cpp) p.shareScans(scans);
      }
      p?.ready().then(
        () => {
          poolReady = true;
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] pool ready after ${Date.now() - t0}ms (${why})`);
        },
        () => {
          void p.destroy().catch(() => undefined);
          if (pool === p) pool = null;
        }
      );
      return p;
    };
    const startBeforeFirstBatch = parallel ? poolStartBeforeFirstBatch(total, parallel.shareFrameworks === true) : null;
    if (startBeforeFirstBatch) {
      pool = createPool(Date.now(), startBeforeFirstBatch === 'up-front' ? 'ref-count' : 'near-gate');
      if (pool && startBeforeFirstBatch === 'up-front') await poolStartSettled(pool.ready());
    }
    // Adaptive engagement bar (see the batch-loop hook): projected remaining
    // sequential settle above this boots the pool mid-loop. Boot is async and
    // fan-out waits for ready, so a marginal engage costs background boot
    // only; the bar just needs to clear the fan-out's own overhead class.
    const ADAPTIVE_ENGAGE_SETTLE_MS = 400;
    let adaptiveSeqMs = 0;
    let adaptiveSeqRefs = 0;

    // Process in PIPELINED batches (double-buffer). The enumeration is the
    // head of the pending set in rowid order; every ref a persisted batch
    // processed leaves the pending set (resolved rows are deleted,
    // unresolvable ones flip to status='failed'), shifting the remaining
    // pending rows forward.
    let prevRemaining = Number.POSITIVE_INFINITY;

    // Cadence for the worker connection recycling below — ~8 batches
    // ≈ 40k refs between recycles keeps the WAL shallow at kernel scale
    // while a small sync never recycles at all. (25 recovered only half
    // the write tax — the WAL re-deepened between recycles; reopens are
    // sub-millisecond so the shorter cadence is ~free.)
    const RECYCLE_EVERY_BATCHES = 8;
    let batchesSinceRecycle = 0;

    // Fan-out result of ResolverPool.resolveBatch, settled (never rejecting)
    // so a fan-out begun before the previous batch's persist can't produce an
    // unhandled rejection while it waits to be awaited.
    type PoolSettled =
      | { ok: true; out: Awaited<ReturnType<ResolverPool['resolveBatch']>> }
      | { ok: false; err: unknown };
    type InFlight = { mode: 'pool'; settled: Promise<PoolSettled> } | { mode: 'seq' };

    // Begin one batch: fan out to the pool when it's ready and the batch is
    // big enough — workers then resolve batch k+1 WHILE the main thread
    // persists batch k (persist measured at ~58% of resolution wall on a
    // 255k-ref repo, all of it previously spent with the pool idle).
    // Sequential batches stay lazy: they run on the main thread at settle
    // time, where an early start would only contend with the persist.
    const beginBatch = (batch: UnresolvedReference[]): InFlight => {
      if (pool && poolReady && ResolverPool.worthParallel(batch.length)) {
        return {
          mode: 'pool',
          settled: pool.resolveBatch(batch).then(
            (out) => ({ ok: true as const, out }),
            (err: unknown) => ({ ok: false as const, err })
          ),
        };
      }
      return { mode: 'seq' };
    };

    // Settle an in-flight batch to a ResolutionResult. Deferred post-pass refs
    // are appended HERE, in loop order — never inside the fan-out promise — so
    // admission order stays exactly the sequential order even while a later
    // batch resolves concurrently. A pool failure downgrades to sequential
    // permanently and re-resolves this batch on the main thread.
    const settleBatch = async (
      inFlight: InFlight,
      batch: UnresolvedReference[]
    ): Promise<ResolutionResult> => {
      if (inFlight.mode === 'pool') {
        const settled = await inFlight.settled;
        if (settled.ok) {
          this.appendDeferredFromWorkers(settled.out.deferredChain, settled.out.deferredThisMember);
          return {
            resolved: settled.out.resolved,
            unresolved: settled.out.unresolved,
            stats: {
              total: batch.length,
              resolved: settled.out.resolved.length,
              unresolved: settled.out.unresolved.length,
              byMethod: settled.out.byMethod,
            },
          };
        }
        logDebug('Parallel resolution failed; falling back to sequential', {
          error: settled.err instanceof Error ? settled.err.message : String(settled.err),
        });
        if (pool) await pool.destroy().catch(() => undefined);
        pool = null;
      }
      return this.resolveBatchYielding(batch, maybeYield, referenceFeed?.postExtractStart);
    };

    // Bulk edge load: on big runs, drop the non-unique edge indexes for the
    // duration of the batch loop (the identity index stays — OR IGNORE dedup
    // and the source-keyed supertype-walk reads both live on it). Recreated in
    // the inner finally BEFORE synthesis, whose passes read kind-keyed.
    // Measured on a 224k-edge resolution set: insert 2.8s → 1.1s + 0.3s
    // recreate. Same gate as the pool's start before the first batch, so small
    // syncs never pay the recreate cost.
    let bulkEdgesActive = false;
    if (parallel?.bulkEdgeLoad && startBeforeFirstBatch) {
      try {
        parallel.bulkEdgeLoad.begin();
        bulkEdgesActive = true;
      } catch { /* keep the indexes; inserts just pay the per-row maintenance */ }
    }
    // Same gate for the ref-index window: the loop's deletes stop maintaining
    // the five sync-path unresolved_refs indexes, and the end-of-loop rebuild
    // is near-free (only failed refs survive the loop).
    let bulkRefsActive = false;
    if (parallel?.refIndexLoad && startBeforeFirstBatch) {
      try {
        parallel.refIndexLoad.begin();
        bulkRefsActive = true;
      } catch { /* keep the indexes; deletes just pay the per-row maintenance */ }
    }

    try {
    try {
    // Orphans retain interruption/re-extraction order, not clean-index order.
    // A caller can precede its imports or supertypes by many batches (#1577).
    // Drain those prerequisites first, then start a fresh keyset cursor over
    // the remaining kinds. The disjoint filters let us prefetch across the
    // phase boundary before cleanup without re-reading the current batch.
    let prerequisites = true;
    const phaseBarrier = referenceFeed?.phaseBarrier;
    let afterRowId = 0;
    // Was the batch read last past the prerequisites?
    let readDependents = false;
    const readReferences = (after: number, prereqs: boolean): ReplayReferenceWindow => {
      if (referenceFeed?.readWindow) return referenceFeed.readWindow(after, batchSize, prereqs);
      const rows = referenceFeed ? referenceFeed.read(after, batchSize, prereqs)
        : this.queries.getUnresolvedReferencesBatchAfter(after, batchSize, prereqs);
      return { rows, groups: [], population: rows.length, cursor: rows.at(-1)?.rowId ?? after };
    };
    const readNextBatch = (): ReplayReferenceWindow => {
      let next = readReferences(afterRowId, prerequisites);
      if (next.population === 0 && prerequisites) {
        prerequisites = false;
        afterRowId = 0;
        next = readReferences(afterRowId, prerequisites);
      }
      afterRowId = next.cursor;
      readDependents = !prerequisites;
      return next;
    };
    tLp = Date.now();
    let window = readNextBatch();
    let batch = window.rows;
    lp('read', tLp);
    let batchIsDependents = readDependents;
    let batchOrdinal = 0;
    let inFlight: InFlight | null = window.population > 0 ? beginBatch(batch) : null;
    while (window.population > 0 && inFlight) {
      // Prefetch the NEXT batch before this one persists: this batch's rows
      // are still pending (nothing has mutated the table since they were
      // read), so seeking past this batch's last row id in the same rowid
      // enumeration yields the following batch (keyset — OFFSET re-walked the
      // accumulated failed prefix every read, 54.6s at kernel scale, §7a.2).
      tLp = Date.now();
      let nextWindow = phaseBarrier ? undefined : readNextBatch();
      lp('read', tLp);

      // Past the prerequisites a batch makes no edge resolving reads (see
      // RESOLUTION_READ_EDGE_KINDS below), so the next one can queue behind it
      // right away: the workers go from one to the other, rather than waiting on
      // the batch's slowest chunk with nothing to do. Should it make one after
      // all, this start is dropped and the batch starts again after the edges
      // are in. Not when the workers' connections are due for a recycle, which
      // needs them idle.
      let nextInFlight: InFlight | null = null;
      if (batchIsDependents && inFlight.mode === 'pool' && nextWindow?.rows.length && batchesSinceRecycle + 1 < RECYCLE_EVERY_BATCHES) {
        const ahead = beginBatch(nextWindow.rows);
        if (ahead.mode === 'pool') nextInFlight = ahead;
      }

      const tBatch = Date.now();
      const result = await settleBatch(inFlight, batch);
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] batch ${inFlight.mode}: ${batch.length} refs in ${Date.now() - tBatch}ms`);
      const phase = batchIsDependents ? 'dependent' : 'prerequisite';
      const freshBatch = window.batch ?? batchOrdinal;
      lp('settle', tBatch);

      // Adaptive pool engagement: the fixed ref-count gate can't see PER-REF
      // cost, and settle rates differ ~9× by language (56k Rust refs cost
      // more sequential settle than 154k Go refs — 36µs vs 4µs measured on
      // tokio/prometheus). After each sequential batch, project the remaining
      // settle from the observed rate and boot the pool mid-loop when it
      // clears the bar. The loop already switches to fan-out only when the
      // async boot reports ready, admission order is mode-independent, and
      // 2-core/low-memory hosts still decline inside tryCreate's sizing —
      // so the switch changes wall-clock, never the graph.
      if (inFlight.mode === 'seq' && parallel && pool === null && !poolEngageTried) {
        adaptiveSeqMs += Date.now() - tBatch;
        adaptiveSeqRefs += batch.length;
        const remaining = total - processed - batch.length;
        const projectedMs = (adaptiveSeqMs / Math.max(1, adaptiveSeqRefs)) * Math.max(0, remaining);
        if (shouldEngageAdaptively(projectedMs, remaining, ADAPTIVE_ENGAGE_SETTLE_MS)) {
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
            console.error(`[pool-timing] adaptive engage: projected ${Math.round(projectedMs)}ms sequential settle over ${remaining} remaining refs`);
          }
          pool = createPool(Date.now(), 'adaptive', resolveWorkersWorthStarting(projectedMs));
        }
      }

      // WAL-valve backstop at the ONE pool-idle boundary of the double-buffer
      // (this batch settled, the next not yet fanned out): past the hard cap
      // the writer parks for a full backfill here, where the pool's readers
      // are all between statements — so the backfill completes, readers
      // re-enter at SQLite's backfilled mark, and the next persist commit
      // WRAPS the WAL instead of growing it. No-op (one fstat) under the cap.
      // With a batch queued ahead the pool isn't idle, so this waits for the
      // next batch that has none, which the recycle's cadence guarantees.
      tLp = Date.now();
      const bp = nextInFlight ? null : parallel?.backpressure?.();
      if (bp) await bp;
      lp('backpressure', tLp);

      // Recycle the workers' read connections periodically at this same
      // worker-idle boundary (batch k settled, batch k+1 not yet fanned
      // out): a long-lived reader pins WAL checkpoint progress, and the
      // deep WAL that accumulates behind it taxes the writer's OWN page
      // operations — the §7a.6 writes-under-readers finding (deletes
      // 42.6s → 118.8s from 0 to 4 attached readers; an aggressive valve
      // recovered the writes but paid +129s in full-park folds). Releasing
      // the read marks every ~25 batches lets the existing checkpoints
      // advance instead, at ~milliseconds of reopen cost. A failed recycle
      // downgrades to sequential permanently, same as a failed fan-out.
      if (pool && poolReady && ++batchesSinceRecycle >= RECYCLE_EVERY_BATCHES) {
        batchesSinceRecycle = 0;
        tLp = Date.now();
        try {
          await pool.recycleWorkers();
        } catch (err) {
          logDebug('Worker connection recycle failed; falling back to sequential', {
            error: err instanceof Error ? err.message : String(err),
          });
          await pool.destroy().catch(() => undefined);
          pool = null;
        }
        lp('recycle', tLp);
      }

      // Persist in bounded sub-transactions with yields between: a whole
      // batch's edge insert / keyed deletes are otherwise one solid
      // synchronous span each on a multi-GB index, sitting BETWEEN the
      // per-ref yields — the last unyielded stretch of the resolution loop.
      // Crash semantics are unchanged (already several transactions): edges
      // land before their refs are deleted, so a kill mid-way re-resolves
      // the remainder idempotently on the next run/sweep (#1187).
      const PERSIST_CHUNK = 1000;
      const tPersist = Date.now();

      // A batch that made `extends`/`implements` edges persists them BEFORE
      // fanning out the next batch: later batches read them —
      // resolveMethodOnType walks supertype chains over edges that earlier
      // batches resolved, so a receiver typed as a subclass only reaches a
      // method declared on its base class if those edges are visible.
      // (Validated on dubbo: fanning out first downgraded exactly those
      // supertype-method resolutions from the 0.9 typed-receiver path to the
      // 0.65 word-overlap fallback.) They are the only edges resolution reads
      // (RESOLUTION_READ_EDGE_KINDS), so a batch that made none — every batch
      // after the prerequisite phase readNextBatch drains first — fans the
      // next batch out now and inserts while it resolves: the same writes in
      // the same order, and nothing the workers read differs.
      tLp = Date.now();
      const producerOrdinals: (number | undefined)[] | undefined =
        this.resolutionProducers || this.referenceDependencies || window.groups.some(group => group.edgeStart !== null) ? [] : undefined;
      const edges = this.createEdges(result.resolved, producerOrdinals);
      if (this.referenceDependencies && producerOrdinals) {
        this.referenceDependencies.outcomes.record(phase, freshBatch, result, this.deferredRowIds, edges, producerOrdinals);
      }
      lp('createEdges', tLp);
      const insertCandidates = phaseBarrier?.beforeLink(phase, edges) !== false;
      const readEdge = edges.some((e) => RESOLUTION_READ_EDGE_KINDS.includes(e.kind));
      if (readEdge) nextInFlight = null;
      else if (!nextInFlight && nextWindow?.population) nextInFlight = beginBatch(nextWindow.rows);
      tLp = Date.now();
      let edgeStart = 0;
      const insertThrough = async (end: number) => {
        if (!insertCandidates) return;
        for (let i = edgeStart; i < end; i += PERSIST_CHUNK) {
          const stop = Math.min(i + PERSIST_CHUNK, end);
          const chunk = edges.slice(i, stop);
          if (this.resolutionProducers && producerOrdinals) {
            this.resolutionProducers.recordEdges(phase, freshBatch, producerOrdinals.slice(i, stop), chunk, this.queries, i);
          } else {
            this.queries.insertEdges(chunk);
          }
          await maybeYield();
        }
        edgeStart = end;
      };
      let groupedFailed = window.retained?.failed ?? 0;
      const groupedDeferred = window.retained?.deferred ?? 0;
      let grouped = (window.retained?.resolved ?? 0) + groupedFailed + groupedDeferred;
      for (const group of window.groups) {
        if (group.batch !== freshBatch || !referenceFeed?.admit) {
          throw new Error('A proven reference group reached the wrong linking batch');
        }
        // Parked-only groups do not occupy edge order. Flushing here would
        // fragment a batch whenever exact producers alternate with misses.
        if (group.edgeStart !== null) {
          if (!producerOrdinals) throw new Error('A proven edge group has no producer order');
          let split = edgeStart;
          while (split < edges.length && (producerOrdinals[split] ?? Number.MAX_SAFE_INTEGER) < group.first) split++;
          await insertThrough(split);
        }
        referenceFeed.admit(group);
        grouped += group.population ?? group.last - group.first + 1;
        groupedFailed += group.failed;
      }
      await insertThrough(edges.length);
      lp('insertEdges', tLp);
      // An affected window's producer set depends on the edges just admitted.
      phaseBarrier?.afterLink(phase);
      nextWindow ??= readNextBatch();
      const nextBatch = nextWindow.rows;
      const nextIsDependents = readDependents;

      // NOW fan the next batch out (if not already) — workers see exactly the
      // edge state the sequential baseline would (every batch ≤ this one
      // committed), while the main thread spends the REST of the persist (ref
      // deletes + failed parking below) overlapped with their resolution —
      // the double-buffer.
      if (!nextInFlight && nextWindow.population > 0) nextInFlight = beginBatch(nextBatch);

      let removedThisBatch = 0;
      const failures = this.nonDeferredFailures(result.unresolved);
      const deferredCount = result.unresolved.length - failures.length;
      this.resolutionProducers?.recordReferences(phase, freshBatch,
        result.resolved.map((entry) => entry.original.rowId), result.unresolved.map((entry) => entry.rowId), this.deferredRowIds);
      if (referenceFeed) {
        // The feed presents every original row in fresh batch order. Only a
        // failure that stays visible (including deferred rows) needs a write.
        tLp = Date.now();
        for (let i = 0; i < result.unresolved.length; i += PERSIST_CHUNK) {
          referenceFeed.persist(result.unresolved.slice(i, i + PERSIST_CHUNK), this.deferredRowIds);
          await maybeYield();
        }
        referenceFeed.writes.omitted += result.resolved.length;
        removedThisBatch = failures.length + result.resolved.length + grouped;
        lp('marks', tLp);
      } else {
        // Cleanup is keyed by row ID so an equal key in a later batch is not
        // deleted or parked before its own resolution attempt (#1269).
        tLp = Date.now();
        const resolvedCleanup = ReferenceResolver.partitionResolvedCleanup(result.resolved);
        for (let i = 0; i < resolvedCleanup.rowIds.length; i += PERSIST_CHUNK) {
          removedThisBatch += this.queries.deleteReferencesByRowIds(resolvedCleanup.rowIds.slice(i, i + PERSIST_CHUNK));
          await maybeYield();
        }
        for (let i = 0; i < resolvedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
          removedThisBatch += this.queries.deleteSpecificResolvedReferences(resolvedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
          await maybeYield();
        }
        if (referenceWrites) referenceWrites.deleted += removedThisBatch;
        lp('deletes', tLp);
        tLp = Date.now();
        const failedCleanup = ReferenceResolver.partitionFailedCleanup(failures);
        for (let i = 0; i < failedCleanup.byRowId.length; i += PERSIST_CHUNK) {
          removedThisBatch += this.queries.markReferencesFailedByRowIds(failedCleanup.byRowId.slice(i, i + PERSIST_CHUNK));
          await maybeYield();
        }
        for (let i = 0; i < failedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
          removedThisBatch += this.queries.markReferencesFailed(failedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
          await maybeYield();
        }
        lp('marks', tLp);
      }

      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] batch persist: ${Date.now() - tPersist}ms`);

      // Aggregate stats
      aggregateStats.total += result.stats.total + grouped;
      aggregateStats.resolved += result.stats.resolved + grouped - groupedFailed - groupedDeferred;
      aggregateStats.unresolved += result.stats.unresolved + groupedFailed + groupedDeferred;
      for (const [method, count] of Object.entries(result.stats.byMethod)) {
        aggregateStats.byMethod[method] = (aggregateStats.byMethod[method] || 0) + count;
      }

      processed += window.population;
      batchOrdinal++;
      onProgress?.(processed, total);

      // Yield so progress UI can render between batches
      await new Promise(resolve => setImmediate(resolve));

      // NOTE: there used to be an extra early break here when a batch resolved
      // nothing (`result.unresolved.length === batch.length`). That was wrong:
      // an all-unresolvable batch still DELETES its rows (progress), yet the
      // break abandoned every batch after it in the same run — on a repo whose
      // first 5000 refs are all external/stdlib calls, resolution stopped at
      // batch one and left the rest of the table as permanent orphans (#1187).
      // The count-based guard below catches the true no-progress case.

      // Non-progress guard (defense-in-depth). Ordinary attempts must leave
      // the pending set; a mismatched original reference can make legacy-key
      // cleanup a no-op. Keep the guard against that broken persistence even
      // though keyset pagination now advances independently of row cleanup.
      // An abandoned prefetched batch has no side effects until settleBatch.
      // Non-progress signal, now O(1): `changes` summed across this batch's
      // deletes + failed-parks is the DIRECT evidence the guard's old count
      // diff inferred — a resolver returning a mismatched name makes the keyed
      // cleanup no-op, which shows up here as zero removals. The per-batch
      // COUNT(*) it replaces walked every remaining pending row — O(N²/batch)
      // over a run, 93.9s of the kernel-scale batch loop (§7a.2). A REAL count
      // runs only on the suspicious path (claimed-work batch removed nothing —
      // e.g. every row was a sibling a legacy-key sweep already consumed),
      // where it arbitrates stop-vs-continue exactly as before.
      // Deferred refs legitimately remain pending for the post-pass. The
      // keyset cursor advances past them; they must not trigger this guard.
      if (removedThisBatch + deferredCount <= 0 && batch.length > 0) {
        tLp = Date.now();
        const remaining = this.queries.getUnresolvedReferencesCount();
        lp('countGuard', tLp);
        if (remaining >= prevRemaining) break;
        prevRemaining = remaining;
      }

      // Advance the pipeline: the prefetched batch (already fanned out when
      // the pool is on) becomes the current one.
      batch = nextBatch;
      window = nextWindow;
      batchIsDependents = nextIsDependents;
      inFlight = nextInFlight;
    }
    } finally {
      // Recreate the edge indexes BEFORE synthesis (kind-keyed reads) and on
      // any error path. A crash before this line is healed by the next
      // DatabaseConnection open (schema.sql re-applies IF NOT EXISTS).
      if (bulkRefsActive) {
        const tRef = Date.now();
        await parallel!.refIndexLoad!.end();
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] ref-index-recreate: ${Date.now() - tRef}ms`);
      }
      if (bulkEdgesActive) {
        const tIdx = Date.now();
        await parallel!.bulkEdgeLoad!.end();
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] edge-index-recreate: ${Date.now() - tIdx}ms`);
        // The recreate just wrote every non-unique edge index into the WAL
        // (multi-GB at kernel scale) with the pool idle — fold before the
        // synthesis passes pin readers against it for minutes.
        const bp = parallel?.backpressure?.();
        if (bp) await bp;
      }
    }

    // Indexes the bulk-edge window's end deferred: built once, while the pool
    // is busy with synthesis when it is, and in any case before this returns.
    let deferredBuilt = !bulkEdgesActive || !parallel?.bulkEdgeLoad?.deferred;
    const buildDeferredIndexes = (): void => {
      if (deferredBuilt) return;
      deferredBuilt = true;
      const tDeferred = Date.now();
      const finish = this.baseBuildProgress?.('deferred-edge-indexes');
      try {
        parallel!.bulkEdgeLoad!.deferred!();
      } catch { /* healed by schema.sql on the next open, like a crash in the window */ }
      finish?.();
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] deferred-edge-index: ${Date.now() - tDeferred}ms`);
    };

    // Dynamic-edge synthesis: now that all base `calls` edges are persisted,
    // synthesize observer/callback dispatch edges (dispatcher → registered
    // callbacks) that static parsing leaves out. Best-effort — never fail the
    // index on it. The pool (when it survived resolution) is REUSED to fan the
    // independent passes across its read-only workers — that's why its destroy
    // lives in the finally below, after synthesis, not at the end of the batch
    // loop. See docs/design/callback-edge-synthesis.md.
    const tSynth = Date.now();
    const synthesis = synthesize ? this.baseBuildProgress?.('callback-synthesis') : undefined;
    try {
      // A synthesis pass's input reads (cFnPtr's include probes) post under SYNTHESIS_INPUT_PRODUCER.
      const inputCapture = this.resolutionProducers?.dependencies ?? this.referenceDependencies?.capture;
      const synthesizeAll = async (): Promise<void> => {
        if (synthesize) await this.runHarnessWholeGraphSynthesis();
        if (synthesize) aggregateStats.byMethod['callback-synthesis'] = referenceFeed?.settleSynthesis
          ? await referenceFeed.settleSynthesis(this.context) : await synthesizeCallbackEdges(
          this.queries,
          this.context,
          onSynthesisProgress,
          pool,
          parallel?.backpressure,
          buildDeferredIndexes,
          this.goFuncFieldSynthesis
        );
      };
      await (inputCapture ? inputCapture.synthesisInputReads(synthesizeAll) : synthesizeAll());
    } catch (error) {
      this.referenceDependencies?.rejectDerivedReplay?.('synthesis', error);
      if (referenceFeed?.settleSynthesis) throw error;
      // A shared base build seals the synthesis proposal receipt last. A base
      // published without it would rebuild every sync's overlay, reported as an
      // older receipt format, so its synthesis is not optional (B1Lead decision D-c).
      if (this.goFuncFieldSynthesis?.sealProposals) throw error;
      // synthesis is additive and optional; ignore failures
    }
    synthesis?.();
    buildDeferredIndexes();
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] callback-synthesis: ${Date.now() - tSynth}ms`);
    } finally {
      if (pool) await pool.destroy().catch(() => undefined);
    }

    if (loopProf) {
      const parts = Object.entries(loopProf).map(([k, v]) => `${k}=${(v / 1000).toFixed(1)}s`).join(' ');
      console.error(`[resolve-profile] loop-stages ${parts}`);
    }
    this.dumpResolveProfile('main');
    this.referenceWitnesses?.reportDiagnostics();

    return {
      resolved: [],
      unresolved: [],
      stats: aggregateStats,
    };
  }

  /** What a sync has to tell the parameter-flow pass of the files it changes. */
  trackParameterFlows(): FlowChange {
    return new FlowChange(this.queries);
  }

  /**
   * Move each call on a parameter whose class its call sites settle to that
   * class's method, and put back through resolution a call whose flow is gone
   * (see ./parameter-flow). The last pass on `calls` edges, once every call has
   * an answer and the resolver pool is gone: what it holds is off the index's
   * peak. A sync hands in what it changed, and the pass goes only as far as
   * that reaches.
   */
  async resolveParameterFlows(change?: FlowChange): Promise<number> {
    const t0 = Date.now();
    let changed = 0;
    try {
      const flows = this.queries.parameterFlows;
      const sharedDb = this.baseDerivedDb ?? this.sharedFlowCapture?.db;
      const basePlan = sharedDb && await planSharedParameterFlows(this.queries, this.context, sharedDb);
      const plans = basePlan ? [basePlan.plan] : await planParameterFlows(this.queries, this.context, change);
      // The shared planner keeps its flow state in receipts and leaves no record. The record is what a
      // stock pass leaves for a stock sync, and a fresh index of the tree writes it (c-r2 parity): plan it
      // here, on the graph before any flow write, as the fresh index does. A stock plan that fails writes
      // no record in a fresh index, so it changes nothing here either.
      const stockRecords = basePlan ? await stockParameterFlowRecords(this.queries, this.context) : undefined;
      for (const { retarget, drop, restore, stats, language, record } of plans) {
        if (this.referenceDependencies?.rejectDerivedReplay && retarget.length + drop.length + restore.length > 0) {
          // Keyed replay cannot rewrite references a resolved parameter flow moves.
          throw new EditShapeRefusal('unsupported-derived-reference-mutation');
        }
        flows.retargetCalls(
          retarget.flatMap((r) => (r.edgeId === undefined ? [] : [r.edgeId])),
          retarget.flatMap((r) => (r.rowId === undefined ? [] : [r.rowId])),
          this.createEdges(retarget.map((r) => r.resolved)),
        );
        flows.replaceEdgesWithFlowMarkedRefs(drop.flatMap(d => d.edgeId === undefined ? [] : [d.edgeId]), drop.map(d => d.reference));
        if (retarget.length + drop.length > 0) flows.noteParameterFlows();
        if (restore.length > 0) {
          flows.restoreCalls(
            restore.flatMap((r) => (r.edgeId === undefined ? [] : [r.edgeId])),
            restore.flatMap((r) => (r.rowId === undefined ? [] : [r.rowId])),
            restore.map((r) => r.reference),
          );
          const files = new Set(restore.flatMap((r) => (r.reference.filePath === undefined ? [] : [r.reference.filePath])));
          await this.resolveAndPersistListYielding(this.queries.getUnresolvedReferencesByFiles([...files]));
        }
        flows.setRecord(language, stockRecords?.get(language) ?? record);
        changed += retarget.length + drop.length + restore.length;
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] parameter-flow: ${Date.now() - t0}ms ${JSON.stringify(stats)}`);
      }
      if (basePlan && this.baseDerivedDb) {
        const maybeYield = createYielder();
        const chunk = 1000;
        for (let start = 0; start < basePlan.partitions.length; start += chunk) {
          writeDerivedReads(this.baseDerivedDb, basePlan.partitions.slice(start, start + chunk).flatMap(update => update.reads));
          await maybeYield();
        }
      } else if (basePlan && this.sharedFlowCapture) {
        this.sharedFlowCapture.partitions = basePlan.partitions;
      }
    } catch (error) {
      // The base build and an exact replay that seeds keyed receipts publish the shared planner's flow:
      // a failed plan there refuses (an unreadable input) or is a defect, never a graph without flow.
      if (this.baseDerivedDb || this.sharedFlowCapture) throw error;
      this.referenceDependencies?.rejectDerivedReplay?.('parameter-flow', error);
      logDebug('Parameter flows failed', { error: String(error) });
    }
    return changed;
  }

  /**
   * Test-only control of ruling 191a (CODEGRAPH_HARNESS_FAULT wholeGraphSynthesis):
   * run the normal whole-graph synthesis inside this synthesis step, on a fresh
   * resolver over a view of the same database that drops its writes, so the
   * graph and the step's own captured reads stay as they were.
   */
  private async runHarnessWholeGraphSynthesis(): Promise<void> {
    const calls = harnessWholeGraphSynthesis();
    if (calls === 0) return;
    const readOnly = new Proxy(this.queries, {
      get: (target, key) => key === 'insertEdges' || key === 'replaceSynthesisInputs'
        ? () => undefined : Reflect.get(target, key, target),
    });
    for (let i = 0; i < calls; i++) {
      await synthesizeCallbackEdges(readOnly, new ReferenceResolver(this.projectRoot, readOnly).context);
    }
  }

  /** Replace synthesis only after every base-resolution pass has finished. */
  async refreshSynthesis(
    dbPath: string,
    onProgress?: (done: number, total: number) => void,
    backpressure?: () => Promise<void> | null
  ): Promise<number> {
    this.clearCaches();
    const stage = new SynthesisStage(dbPath);
    try {
      const fresh = new ReferenceResolver(this.projectRoot, stage.queries);
      const count = await synthesizeCallbackEdges(stage.queries, fresh.context, onProgress, null, backpressure);
      await stage.publish(backpressure);
      return count;
    } finally {
      stage.close();
      this.clearCaches();
    }
  }

  /**
   * Digest of the package roots Python import resolution rests on (see
   * `pythonRootFingerprint`). Build configs are read from disk rather than
   * the file cache, so a sync after an edit sees the edit. Empty for a
   * project with no Python. `onRoots` receives the root set it digests.
   */
  getPythonRootFingerprint(discoveredPythonFiles?: readonly string[], onRoots?: (roots: PythonRoots) => void): string {
    // A pass over the whole discovered Python list, or the whole index (M2).
    if (!discoveredPythonFiles || discoveredPythonFiles.length > 0) countSyncWork('wholeProjectPythonFingerprints');
    const context = this.diskContext();
    if (discoveredPythonFiles) {
      // Disjoint claims on the same root keep the first reach. Match SQLite's BINARY path order.
      context.getAllFiles = () => discoveredPythonFiles
        .filter(file => this.isIndexedFile(file))
        .map(file => ({ file, bytes: Buffer.from(file, 'utf8') }))
        .sort((a, b) => a.bytes.compare(b.bytes))
        .map(({ file }) => file);
    }
    // The stamp's config reads are the root discovery's, proved by ('python-root-set','').
    return pythonRootSetReads(this.input, () => pythonRootFingerprint(context, onRoots));
  }

  /**
   * The workspace packages and path dependencies as package.json files
   * declare them now, read again from disk, and their fingerprint (see
   * `workspaceFingerprint`). The resolver keeps the map for its lifetime, so
   * a sync calls this to see a manifest edit; when the map moved, the
   * resolver takes the new one and drops every memo resolved through the old
   * one, and the caller re-opens what was linked by it.
   */
  refreshWorkspacePackages(knownManifests?: readonly string[]): string {
    // `knownManifests`: where the manifests are, when the caller can tell that
    // a walk would find the ones it found last time (see trustedManifestList).
    // Each is read again all the same, so an edit to one is seen.
    const { packages: fresh, discovery } = knownManifests
      ? loadWorkspacePackagesAndManifests(this.projectRoot, knownManifests, this.input)
      : { packages: this.input.derived('workspace-fingerprint', '.'), discovery: lastWorkspaceDiscovery(this.input) };
    if (discovery) this.workspaceDiscovery = discovery;
    const fingerprint = workspaceFingerprint(fresh);
    if (this.workspacePackages === undefined || workspaceFingerprint(this.workspacePackages) !== fingerprint) {
      this.workspacePackages = fresh;
      this.clearCaches();
    }
    return fingerprint;
  }

  /** The walk the workspace map was last read by (see ManifestDiscovery), or null before any. */
  getWorkspaceDiscovery(): ManifestDiscovery | null {
    return this.workspaceDiscovery;
  }

  /**
   * The module-config files the index was resolved by, with a digest of each
   * (see `moduleConfigSnapshot`): every tsconfig / jsconfig this resolver read
   * (`extends` chains included), every go.mod, and the root's candidates
   * whether present or not, so one that appears is seen too. `previous` is the
   * snapshot the index was stamped with; its files are read again, so a config
   * this process never loaded still counts. `treeMoved` says files came or went
   * since this resolver last looked: a crate under a `crates/*` member names no
   * file the snapshot holds, and a new top folder of headers can be an include
   * directory, so what is read from the tree's layout is read again. A
   * snapshot from before manifests counted has its members to learn too.
   */
  getModuleConfigSnapshot(previous: string | null, treeMoved = false): ModuleConfigSnapshot {
    const was = parseModuleConfigSnapshot(previous);
    if (treeMoved || !('Cargo.toml' in was)) {
      this.cargoCrates = undefined;
      this.cppIncludeDirs = undefined;
      this.readCargoCrates();
    }
    const files = new Set<string>(this.moduleConfigFiles);
    for (const name of MODULE_CONFIG_ROOT_FILES) files.add(path.join(this.projectRoot, name));
    for (const rel of Object.keys(was)) files.add(path.join(this.projectRoot, rel));
    for (const listing of this.projectFileListings()) files.add(listing);
    return moduleConfigSnapshot(this.projectRoot, files, was);
  }

  /**
   * The module-config files this resolver read since the last call. A resolver
   * worker sends them with each result and the main thread's resolver adopts
   * them (`adoptModuleConfigFiles`), so an index resolved on the pool stamps
   * the snapshot an index resolved on one thread stamps: the workers' reads of
   * a go.mod, a tsconfig's `paths` or a folder's package.json were lost, and a
   * sync after an edit to one of them did not re-resolve what it governs.
   */
  takeModuleConfigFiles(): string[] {
    const files = [...this.moduleConfigFiles].filter((file) => !this.sentModuleConfigFiles.has(file));
    for (const file of files) this.sentModuleConfigFiles.add(file);
    return files;
  }

  /** Module-config files a resolver worker read for this resolver's work (see `takeModuleConfigFiles`). */
  adoptModuleConfigFiles(files: readonly string[]): void {
    for (const file of files) this.moduleConfigFiles.add(file);
  }

  /**
   * The folders C# and VB.NET resolution read project files from, as listing
   * paths (see CSHARP_PROJECT_LISTING): the folder of every indexed file of
   * the language and each folder above it. Taken from the index, not from
   * what this process resolved, so a later process and the resolver workers'
   * reads count alike; a project without such files costs one indexed seek
   * per language.
   */
  private projectFileListings(): string[] {
    const listings: string[] = [];
    for (const [language, listing] of [['csharp', CSHARP_PROJECT_LISTING], ['vbnet', VB_PROJECT_LISTING]] as const) {
      const folders = new Set<string>();
      for (const file of this.queries.getFilePathsOfLanguage(language)) {
        for (let dir = path.posix.dirname(file); !folders.has(dir); dir = path.posix.dirname(dir)) {
          folders.add(dir);
          if (dir === '.') break;
        }
      }
      for (const dir of folders) listings.push(path.join(this.projectRoot, dir, listing));
    }
    return listings;
  }

  /** The Cargo workspace's crates, read from disk the first time; every member's manifest joins the snapshot. */
  private readCargoCrates(): Map<string, string> {
    if (!this.cargoCrates) {
      this.cargoCrates = captureInputMemo(this.input, this, 'cargoCrates', () => this.input.derived('cargo-aliases', '.'));
      for (const dir of this.cargoCrates.values()) this.moduleConfigFiles.add(path.join(this.projectRoot, dir, 'Cargo.toml'));
    } else {
      replayInputMemo(this.input, this, 'cargoCrates');
    }
    return this.cargoCrates;
  }

  /**
   * Forget the tsconfig / jsconfig alias maps, the go.mod modules, the Cargo
   * crates and the compile database's directories this resolver read, and
   * every memo resolved through them, so the next reference reads the files as
   * they are now (#2977). The caller re-opens the imports the old maps resolved.
   */
  resetModuleConfig(): void {
    this.projectAliases = undefined;
    this.dirAliases.clear();
    this.goModuleByDir.clear();
    this.goPackageDirs.clear();
    this.cargoCrates = undefined;
    this.cppIncludeDirs = undefined;
    this.moduleConfigFiles.clear();
    this.sentModuleConfigFiles.clear();
    this.clearCaches();
    // Its manifests stay in the snapshot, whatever this sync resolves.
    this.readCargoCrates();
  }

  /** The fingerprint of the workspace map this resolver resolves by (see `workspaceFingerprint`). */
  getWorkspaceFingerprint(): string {
    return workspaceFingerprint(this.context.getWorkspacePackages?.() ?? null);
  }

  /**
   * The folder `$_SERVER['DOCUMENT_ROOT']` names for a PHP include in
   * `fromFile` (#3298): the project's `codegraph.json` `webRoot`, else the one
   * the project's own includes agree on for the file's folder (see
   * php-web-root.ts), else null.
   */
  phpWebRootOf(fromFile: string): string | null {
    const configured = webRootFromText(this.input.readText(PROJECT_CONFIG_FILENAME), path.join(this.projectRoot, PROJECT_CONFIG_FILENAME));
    if (configured !== null) return configured;
    return this.inferredPhpWebRoots().get(folderOf(fromFile)) ?? null;
  }

  /** Every folder holding a `$_SERVER['DOCUMENT_ROOT']` include → the web root inferred for it, read once a pass. */
  private inferredPhpWebRoots(): Map<string, string | null> {
    const context = this.context;
    const held = this.phpWebRoots;
    // Every reader posts the reads of the fill it takes. A fill made outside
    // the observed context saved none, so an observed reader reads again.
    if (held && (held.observed || !context.captureDependencyMemo)) {
      context.replayDependencyMemo?.(held, 'phpWebRoots');
      return held.roots;
    }
    const read = (): Map<string, string | null> => {
      const prefix = `${PHP_DOCUMENT_ROOT}/`;
      const includes = this.queries.getPhpDocumentRootIncludes(prefix)
        .map((row) => ({ filePath: row.filePath, written: row.name.slice(prefix.length) }));
      // The query reads PHP's import nodes: a changed one touches this key.
      context.observeDependency?.('language-kind', JSON.stringify(['php', 'import']), includes.length === 0);
      return includes.length === 0
        ? new Map()
        : unownedInputReads(this.input, () => inferPhpWebRoots(includes, relPath => context.fileExists(relPath)));
    };
    const memo = { roots: new Map<string, string | null>(), observed: context.captureDependencyMemo !== undefined };
    memo.roots = context.captureDependencyMemo ? context.captureDependencyMemo(memo, 'phpWebRoots', read) : read();
    this.phpWebRoots = memo;
    return memo.roots;
  }

  /**
   * The web roots PHP's `$_SERVER['DOCUMENT_ROOT']` includes go under now,
   * for a sync to compare with the index's (#3298; see phpWebRootSnapshot).
   */
  getPhpWebRootSnapshot(): string {
    return phpWebRootSnapshot(loadWebRoot(this.projectRoot), this.inferredPhpWebRoots());
  }

  /** Whether files a sync never touched must take another web root (see phpWebRootsMoved). */
  phpWebRootsMoved(before: string, now: string): boolean {
    return phpWebRootsMoved(before, now);
  }

  /** The folder of the workspace package or path dependency `file` is in (see `workspacePackageDirOf`), or null. */
  workspacePackageDirOf(file: string): string | null {
    const ws = this.context.getWorkspacePackages?.();
    return ws ? workspacePackageDirOf(ws, file) : null;
  }

  /**
   * The Python root-set key over this resolver's tree: the roots fingerprint each
   * root-set reader posts (`python-root-set`, dependency-reads.ts). The keyed selection
   * touches only the posted keys that differ from it.
   */
  pythonRootSetKey(): string {
    return getPythonModuleLayout(this.context).rootsFingerprint;
  }

  /** What a sync must re-open after these Python files were added or removed (see `pythonReopenScope`). */
  getPythonReopenScope(changedFiles: string[]): ReturnType<typeof pythonReopenScope> {
    return pythonReopenScope(this.diskContext(), changedFiles);
  }

  /** What a sync must re-open after these Python files were edited (see `pythonScriptModuleScope`). */
  getPythonScriptModuleScope(editedFiles: string[]): ReturnType<typeof pythonScriptModuleScope> {
    return pythonScriptModuleScope(this.context, editedFiles);
  }

  /** Importers of Python packages whose `__init__.py` was edited, with the names they bind (see `pythonPackageImporters`). */
  getPythonPackageImporters(initFiles: string[]): Map<string, Map<string, string | null>> {
    return pythonPackageImporters(this.context, initFiles);
  }

  /**
   * The resolution context, reading build configs from disk rather than the
   * file cache. Whether the top of the project has a Python tool's own config
   * file (`PYTHON_TOOL_CONFIGS`) is asked of the disk too, not of the memo of
   * a pass before: a `pytest.ini` created or removed since then is what a
   * sync is looking for (#3470). Six probes; every other one keeps the memo,
   * which a sync that changes a file clears.
   */
  private diskContext(): ResolutionContext {
    return {
      ...this.context,
      fileExists: file => PYTHON_TOOL_CONFIGS.has(file) ? this.diskReads.fileExists(file) : this.context.fileExists(file),
      readFile: file => this.input.readText(file),
    };
  }


  /**
   * Get detected frameworks
   */
  getDetectedFrameworks(): string[] {
    return this.frameworks.map((f) => f.name);
  }

  /** The project file a module specifier written in `fromFile` names, as its import resolves it; null when none. */
  resolveModuleFile(specifier: string, fromFile: string, language: Language): string | null {
    return resolveImportPath(specifier, fromFile, language, this.context);
  }

  /**
   * What `ref` resolves to against the graph as it is now, writing nothing:
   * its target and how it was found, or null. A sync compares it with the
   * edge the reference made before, to re-open only an edge an edit moved.
   */
  resolveNow(ref: UnresolvedReference): { targetNodeId: string; resolvedBy: string } | null {
    if (!ref.filePath || !ref.language) return null;
    const resolved = this.resolveOne({ ...ref, filePath: ref.filePath, language: ref.language });
    return resolved ? { targetNodeId: resolved.targetNodeId, resolvedBy: resolved.resolvedBy } : null;
  }

  /** True when a detected router binds navigation calls to its routes (see {@link reopenNavigationsFor}). */
  hasNavigationRouters(): boolean {
    return this.frameworks.some((f) => f.navigation !== undefined);
  }

  /**
   * Put back in the pending set the navigation calls `routes` — route nodes a
   * sync added, removed or renamed ({@link changedRoutes}) — may now resolve
   * differently, for the sync's resolution sweep: the calls parked as failed,
   * and the calls whose `navigates` edges a router's resolver made. Calls in
   * `changedFilePaths` are left alone; the sync resolved them against the new
   * routes already. Returns the number of references put back.
   *
   * A navigation call names its route by path (`navigate('/login')`) and its
   * reference by the router's method (`navigate`, `history.push`), so a route
   * table that changed in another file is invisible to the rest of sync. A
   * call parked as failed while its route was missing is keyed on `push`,
   * which no synced file defines, and a resolved call keeps the route it bound
   * to while a better one was missing (a catch-all, a parameter route, one arm
   * of a conditional) or a route renamed under it. A full index resolves every
   * call against the final table. Each router says which calls a route of its
   * own can answer (`FrameworkResolver.navigation`): the method tails, and the
   * apps whose files match against that route's table. A name more of those
   * calls share than `perNameCeiling` is skipped, as the symbol retry skips a
   * common tail.
   */
  reopenNavigationsFor(routes: readonly Node[], changedFilePaths: readonly string[] = [], perNameCeiling: number = 500): number {
    if (routes.length === 0) return 0;
    const plans: Array<{ router: FrameworkResolver; scopes: string[] }> = [];
    const tails = new Set<string>();
    for (const router of this.frameworks) {
      if (!router.navigation) continue;
      const scopes = new Set<string>();
      for (const route of routes) {
        for (const scope of router.navigation.scope(route, this.context) ?? []) scopes.add(scope);
      }
      if (scopes.size === 0) continue;
      plans.push({ router, scopes: [...scopes] });
      for (const tail of router.navigation.tails) tails.add(tail);
    }
    if (plans.length === 0) return 0;
    const claimed = (name: string, filePath: string): boolean =>
      plans.some(({ router, scopes }) => scopes.some((scope) => filePath.startsWith(scope)) && router.claimsReference?.(name) === true);

    const fresh = new Set(changedFilePaths);
    const failed = new Map<string, number[]>();
    for (const ref of this.queries.getFailedCallsByTail([...tails])) {
      if (fresh.has(ref.filePath) || !claimed(ref.referenceName, ref.filePath)) continue;
      const rowIds = failed.get(ref.referenceName);
      if (rowIds) rowIds.push(ref.rowId);
      else failed.set(ref.referenceName, [ref.rowId]);
    }
    const resolved = new Map<string, Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }>>();
    for (const edge of this.queries.getResolvedNavigations()) {
      const name = edge.metadata?.refName;
      if (typeof name !== 'string' || fresh.has(edge.sourceFilePath) || !claimed(name, edge.sourceFilePath)) continue;
      const edges = resolved.get(name);
      if (edges) edges.push(edge);
      else resolved.set(name, [edge]);
    }

    const rowIds: number[] = [];
    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    // A conditional's arms are edges of one call: it goes back as one reference.
    const sites = new Set<string>();
    for (const name of new Set([...failed.keys(), ...resolved.keys()])) {
      const rows = failed.get(name) ?? [];
      const edges = resolved.get(name) ?? [];
      if (rows.length + edges.length > perNameCeiling) continue;
      for (const rowId of rows) rowIds.push(rowId);
      for (const edge of edges) {
        const ref = resurrectRefFromDroppedEdge(edge);
        if (!ref) continue;
        edgeIds.push(edge.edgeId);
        const site = `${ref.fromNodeId}\0${ref.referenceName}\0${ref.line}\0${ref.column}`;
        if (sites.has(site)) continue;
        sites.add(site);
        refs.push(ref);
      }
    }
    if (edgeIds.length > 0) this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return this.queries.reopenFailedReferences(rowIds) + refs.length;
  }

  /**
   * The edited modules among `modifiedFilePaths` whose default export moved:
   * an edit made `export default A` into `export default B`, or took the
   * default away, while `A` stayed declared. A sync moves the edges other
   * files made into a changed file onto the node that replaces each target, so
   * `new Y()` after `import Y from './x'` kept `A` where a full index links
   * `B`. An `export default` statement is no node, so neither the definition
   * delta nor a failed-reference retry sees it change.
   *
   * The default a module had is read off the edges into it, with no file read:
   * a default or namespace import of it is an `imports` edge into its file
   * node named for the binding, and a whole-name reference through that
   * binding (`Y`, not `Y.run`) that resolved through the import names exactly
   * its default (a namespace binding's `NS` names the file). Only edges bound
   * before this sync resolved anything count (up to `resolvedUpToEdgeId`), and
   * only from files it left alone. A module that forwards its default from
   * another file (`export { default } from './impl'`) has those edges there,
   * so a few of its importers' are read instead. An edit that leaves the
   * default alone, nearly every one, finds them all still on it. Each module
   * comes with the declarations its default was (`was`), as those edges say.
   */
  changedDefaultExports(
    modifiedFilePaths: readonly string[],
    changedFilePaths: readonly string[],
    resolvedUpToEdgeId: number,
  ): Array<{ path: string; language: Language; was: string[] }> {
    const fresh = new Set(changedFilePaths);
    const moved: Array<{ path: string; language: Language; was: string[] }> = [];
    for (const filePath of modifiedFilePaths) {
      if (!isJsFamilyFile(filePath)) continue;
      const bindings = new Map<string, Set<string>>();
      for (const i of this.queries.getImportsInto(`file:${filePath}`, filePath)) {
        if (i.refName === null || fresh.has(i.filePath) || !isModuleBindingName(i.refName)) continue;
        const names = bindings.get(i.filePath) ?? new Set<string>();
        names.add(i.refName);
        bindings.set(i.filePath, names);
      }
      if (bindings.size === 0) continue;
      const language = this.queries.getFileByPath(filePath)?.language;
      if (!language) continue;
      const readsDefault = (e: Edge & { edgeId: number; sourceFilePath: string }): boolean => {
        const name = e.metadata?.refName;
        return typeof name === 'string' && e.metadata?.resolvedBy === 'import' && e.edgeId <= resolvedUpToEdgeId &&
          !e.target.startsWith('file:') && bindings.get(e.sourceFilePath)?.has(name) === true;
      };
      let readers: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> =
        this.queries.getCrossFileIncomingEdgesWithTarget(filePath).filter(readsDefault);
      if (readers.length === 0) {
        const now = moduleDefaultExport(filePath, language, this.context);
        if (!now || now.filePath === filePath) continue;
        readers = [...bindings].slice(0, DEFAULT_READER_SAMPLE_FILES)
          .flatMap(([file, names]) => this.queries.getResolutionEdgesThrough(file, [...names]))
          .filter(readsDefault);
      }
      const was = new Set<string>();
      for (const e of readers) {
        const now = moduleDefaultExport(filePath, e.sourceLanguage, this.context);
        // A call that lands on an alias binding goes on to the callable it names (resolveOne).
        if (now && (e.target === now.id || (e.kind === 'calls' && resolveAliasBinding(now, null, this.context)?.id === e.target))) continue;
        was.add(e.target);
      }
      if (was.size > 0) moved.push({ path: filePath, language, was: [...was] });
    }
    return moved;
  }

  /**
   * Whether a failed import could name one of `files`, the files a sync just
   * added: the test the import retry puts a crowded key's imports to
   * (`QueryBuilder.getRetryableFailedImports`). `utils` is the path stem of a
   * project's own `./utils` and of every `jotai/utils` and `@scope/pkg/utils`
   * import alike, and `assert` the name of every binding of `import * as
   * assert from 'assert'`, so past the retry's ceiling a key holds the few
   * imports an added `utils.ts` or `assert.ts` is for among hundreds that no
   * file of the project is.
   *
   * A JavaScript or TypeScript import reaches a file by the module it is
   * written as (a path, a tsconfig alias or a workspace package, an `index`
   * file and the emitted `.js` of a `.ts` included), by a framework's alias
   * (SvelteKit's `$lib/…`) or by the file's own name (`…/utils.js`). One that
   * none of those lead to an added file — a package, an import binding, a
   * workspace package's subpath only its `exports` map resolves — names none
   * of them. Of an import written in another language this knows nothing, so
   * a crowded key skips it, as it always has.
   */
  couldNameAnyOf(files: readonly string[]): (reference: UnresolvedReference) => boolean {
    const added = new Set(files);
    const names = new Set(files.map((file) => file.slice(file.lastIndexOf('/') + 1)));
    return (reference) => {
      const language = reference.language || this.getLanguageFromNodeId(reference.fromNodeId);
      if (!ESM_IMPORT_LANGUAGES.has(language)) return false;
      const ref: UnresolvedRef = {
        fromNodeId: reference.fromNodeId,
        referenceName: reference.referenceName,
        referenceKind: reference.referenceKind,
        line: reference.line,
        column: reference.column,
        filePath: reference.filePath || this.getFilePathFromNodeId(reference.fromNodeId),
        language,
        rowId: reference.rowId,
      };
      const name = ref.referenceName;
      if (names.has(name.slice(name.lastIndexOf('/') + 1))) return true;
      // Where the specifier leads first: a package's leads nowhere, and only
      // then is it worth asking whether the resolver reads the reference as a
      // module, which for a bare name means reading the file's imports.
      const target = resolveImportPath(name, ref.filePath, language, this.context);
      if (target !== null && added.has(target) && jsModuleFile(ref, this.context) === target) return true;
      // A framework's alias is a path (`$lib/x`, `~/x`); a bare name, which
      // every binding is, is no alias, and asking reads the file.
      return name.includes('/') && this.frameworksFor(language).some((framework) => {
        const result = framework.resolve(ref, this.context);
        return result !== null && added.has(this.nodeById(result.targetNodeId)?.filePath ?? '');
      });
    };
  }

  /**
   * True when `receiver` is a local name bound by an import that resolves to a
   * file IN THIS PROJECT — the only case where letting a python
   * built-in-method name through the filter is safe (#1681).
   *
   * Asking only whether SOME import bound the local name is not enough: every
   * import produces a mapping, stdlib and PyPI included, so that would also be
   * true for `os`, `requests`, `np`. Opening the filter for them lets
   * resolveViaImport find no project file, fall through to bare-name matching,
   * and bind `os.remove(p)` to whatever project method happens to be named
   * `remove` — reintroducing, through its own escape hatch, the fabricated-edge
   * class this filter exists to prevent.
   *
   * Resolving the specifier is the same question resolveViaImport will ask
   * next, so a receiver that passes here is one the qualified path can actually
   * serve; anything else stays a silent miss rather than a wrong edge.
   *
   * Asked of the binding the reference reads, as resolveViaImport asks it, for
   * a receiver the file imports at all: an `import a.b as receiver` inside the
   * calling function (#2600), or the file's imports of the name unless the
   * function binds it itself — a parameter or local named like the module
   * (`def save(store): store.write()`) is a value, and its builtin-named call
   * stays filtered.
   */
  private isPythonProjectModule(ref: UnresolvedRef, receiver: string): boolean {
    const imports = this.context.getImportMappings(ref.filePath, ref.language);
    if (!imports.some((imp) => imp.localName === receiver)) return false;
    const local = pythonFunctionModuleAlias(receiver, ref, this.context);
    if (local) return resolveImportPath(local, ref.filePath, ref.language!, this.context) !== null;
    for (const imp of pythonImportsInScope(ref, imports, this.context)) {
      if (imp.localName !== receiver) continue;
      // `import pkg.mod` / `import pkg.mod as m` binds the module `source`
      // names. `from pkg import mod` binds `pkg.mod`, and `from . import mod`
      // binds `.mod` — join without doubling the dot that makes `.` mean the
      // current package.
      const specifier = imp.isNamespace
        ? imp.source
        : imp.source.endsWith('.')
          ? `${imp.source}${imp.exportedName}`
          : `${imp.source}.${imp.exportedName}`;
      if (resolveImportPath(specifier, ref.filePath, ref.language!, this.context)) {
        return true;
      }
    }
    return false;
  }

  /** A python call `x.get(…)` of a method named like a builtin collection, string or file method. */
  private isPythonBuiltinNamedMethodCall(ref: UnresolvedRef): boolean {
    if (ref.language !== 'python' || ref.referenceKind !== 'calls') return false;
    const dot = ref.referenceName.indexOf('.');
    return dot > 0 && PYTHON_BUILT_IN_METHODS.has(ref.referenceName.slice(dot + 1)) &&
      !PYTHON_BUILT_IN_TYPES.has(ref.referenceName.slice(0, dot));
  }

  /**
   * The file isUnboundPythonBuiltin read last: every name its nodes have and
   * its imports bind, and whether it star-imports a module. References arrive
   * grouped by file, so one slot serves them all.
   */
  private pythonFileBindings: { filePath: string; names: Set<string>; star: boolean } | null = null;

  /**
   * Whether a Python reference to a builtin's name (PYTHON_BUILTIN_NAMES) can
   * only mean the builtin: written bare (`self.format()` and `errors.Timeout`
   * name a member), in a file that defines nothing of that name, imports
   * nothing under it and star-imports no module that might export it.
   */
  private isUnboundPythonBuiltin(ref: UnresolvedRef): boolean {
    const line = (this.context.getFileLines?.(ref.filePath) ?? this.context.readFile(ref.filePath)?.split(/\r?\n/))?.[ref.line - 1];
    if (line === undefined || !line.startsWith(ref.referenceName, ref.column) || /\.\s*$/.test(line.slice(0, ref.column))) return false;
    let file = this.pythonFileBindings;
    if (file?.filePath !== ref.filePath) {
      const names = new Set(this.context.getNodesInFile(ref.filePath).map((n) => n.name));
      for (const m of this.context.getImportMappings(ref.filePath, 'python')) names.add(m.localName);
      const star = /^[ \t]*from[ \t]+[\w.]+[ \t]+import[ \t(]*\*/m.test(this.context.readFile(ref.filePath) ?? '');
      this.pythonFileBindings = file = { filePath: ref.filePath, names, star };
    }
    return !file.star && !file.names.has(ref.referenceName);
  }

  /**
   * True when the Go file imports `qualifier` — by its last path segment or
   * an alias — from a package of one of the project's own modules.
   */
  private isGoProjectPackage(ref: UnresolvedRef, qualifier: string): boolean {
    return importsBoundTo(this.context.getImportMappings(ref.filePath, ref.language), qualifier)
      .some((imp) => this.context.getGoPackageDir?.(imp.source, ref.filePath) != null);
  }

  /**
   * Check if reference is to a built-in or external symbol
   */
  private isBuiltInOrExternal(ref: UnresolvedRef): boolean {
    const name = ref.referenceName;
    const isJsTs = ref.language === 'typescript' || ref.language === 'javascript'
      || ref.language === 'tsx' || ref.language === 'jsx' || ref.language === 'arkts'
      || ref.language === 'vue' || ref.language === 'svelte' || ref.language === 'astro';

    // JavaScript/TypeScript built-ins — unless the file imports its own
    // binding of that name (`import Map from './Map.svelte'`).
    if (isJsTs && JS_BUILT_INS.has(name) &&
        importsBoundTo(this.context.getImportMappings(ref.filePath, ref.language), name).length === 0) {
      return true;
    }

    // ArkTS resource-reference intrinsics — `$r('app.string.x')` /
    // `$rawfile('x.png')` are framework-provided and appear dozens of times
    // per UI file; without this they can resolve to a stray same-named
    // symbol (e.g. a checked-in hvigor wrapper's `$r`).
    if (ref.language === 'arkts' && (name === '$r' || name === '$rawfile')) {
      return true;
    }

    // Common JS/TS library calls (console.log, Math.floor, JSON.parse)
    if (isJsTs && (name.startsWith('console.') || name.startsWith('Math.') || name.startsWith('JSON.'))) {
      return true;
    }

    // React hooks from React itself
    if (isJsTs && REACT_HOOKS.has(name)) {
      return true;
    }

    // Python built-ins (bare calls only — dotted calls like console.print are method calls)
    if (ref.language === 'python' && PYTHON_BUILT_INS.has(name)) {
      return true;
    }
    // The rest of them, `raise TimeoutError(…)` or `sorted(xs)`, written bare in
    // a file that neither defines nor imports the name, nor star-imports a module
    // that could: there it can only be the builtin, never a project class or
    // function of that name in a file it doesn't import (#3232).
    if (ref.language === 'python' && PYTHON_BUILTIN_NAMES.has(name) && this.isUnboundPythonBuiltin(ref)) {
      return true;
    }

    // Python built-in method calls (e.g., list.extend, dict.update)
    if (ref.language === 'python') {
      const dotIdx = name.indexOf('.');
      if (dotIdx > 0) {
        const receiver = name.substring(0, dotIdx);
        const method = name.substring(dotIdx + 1);
        // Filter calls on built-in types (list.append, dict.update, etc.)
        if (PYTHON_BUILT_IN_TYPES.has(receiver)) {
          return true;
        }
        // Filter built-in methods on non-class receivers
        // (e.g., items.append where items is a local list variable)
        // But allow if the capitalized receiver matches a known codebase class,
        // OR the receiver is itself an imported project module — a module can
        // export a top-level function sharing a common collection-method name
        // (`ledger.append`, `from . import ledger`), and that call is a real
        // project dependency, not `list.append` (#1681). Without this, the
        // qualified ref never reaches resolveViaImport / resolvePythonModuleMember.
        if (PYTHON_BUILT_IN_METHODS.has(method)) {
          // A module-scope collection binding is stronger evidence than a
          // coincidentally matching class name (#1652). Only use this file's
          // binding: an unrelated module may reuse the receiver for a collection.
          const isCollection = this.context.getNodesByName(receiver).some((node) =>
            node.language === 'python' && node.filePath === ref.filePath &&
            (node.kind === 'variable' || node.kind === 'constant') &&
            node.qualifiedName === receiver &&
            /^=\s*(?:[\[{]|(?:dict|list|set|tuple|frozenset)\s*\(|\(\s*\)|\([^()]*,)/.test(node.signature ?? '')
          );
          if (isCollection) return true;

          const capitalized = receiver.charAt(0).toUpperCase() + receiver.slice(1);
          const isKnownClass = this.context.getNodesByName(capitalized).some((node) =>
            node.language === 'python' &&
            (node.kind === 'class' || node.kind === 'struct' || node.kind === 'interface')
          );
          const isProjectModule =
            !isKnownClass && this.isPythonProjectModule(ref, receiver);
          if (!isKnownClass && !isProjectModule) {
            return true;
          }
        }
      }
      // A bare name colliding with a builtin method (index, get, update, count…)
      // is only a builtin when NOTHING in the codebase declares it. A declared
      // symbol with that exact name — e.g. a Flask/FastAPI view `def index()` or
      // `def get()` — is a real reference target. Without this guard, every
      // handler named after a builtin method silently loses its route→handler edge.
      if (PYTHON_BUILT_IN_METHODS.has(name) && !this.hasKnownName(name)) {
        return true;
      }
    }

    // Go standard library packages — refs like "fmt.Println", "http.ListenAndServe", etc.
    if (ref.language === 'go') {
      const dotIdx = name.indexOf('.');
      // What the file imports decides before the name does: a project package
      // may be called `errors`, `log` or `types` too.
      if (dotIdx > 0 && !this.isGoProjectPackage(ref, name.substring(0, dotIdx))) {
        const pkg = name.substring(0, dotIdx);
        // Not a local bound from a type assertion that is named like one:
        // grpc-go's `parser.ParseConfig(…)` after `parser, ok :=
        // b.(balancer.ConfigParser)`. Nor a call on any other parameter or
        // local of the name that can hold one of the project's values: gin's
        // `context.AbortWithError(…)` in `func(context *Context)`.
        if (GO_STDLIB_PACKAGES.has(pkg) && !isGoAssertedLocal(pkg, ref, this.context) &&
            !isGoProjectLocalCall(ref, this.context)) {
          return true;
        }
      }
      if (GO_BUILT_INS.has(name)) {
        return true;
      }
    }

    // Pascal/Delphi built-ins, whatever their case: Pascal names ignore it
    // (`length(S)`, `system.TypeInfo(T)`). And standard library units.
    if (ref.language === 'pascal') {
      const lower = name.toLowerCase();
      if (PASCAL_UNIT_PREFIXES.some((p) => name.startsWith(p)) || lower.startsWith('system.')) {
        return true;
      }
      if (PASCAL_BUILT_INS.has(lower)) {
        return true;
      }
    }

    // C/C++ standard library symbols (printf, malloc, std::vector, etc.).
    // Names that collide with user-defined symbols are NOT filtered —
    // C and C++ projects routinely shadow stdlib names (custom allocators
    // define `malloc`/`free`, stream wrappers define `read`/`write`/`open`,
    // containers define `move`/`swap`, logging libs wrap `printf`). Killing
    // those resolutions makes the graph wrong, not cleaner. We only filter
    // when there's no user node with this name — then name-matching would
    // produce zero edges anyway and the filter just short-circuits work.
    if (ref.language === 'c' || ref.language === 'cpp') {
      // A leading `::` names the global scope: `::std::move` is `std::move`,
      // `::memset` is `memset`.
      const scoped = name.startsWith('::') ? name.slice(2) : name;
      // C++ std:: namespace prefix — safe to filter unconditionally,
      // since `std::foo` is never a user-defined qualified name in
      // tree-sitter output.
      if (scoped.startsWith('std::')) return true;
      if (C_BUILT_INS.has(scoped) || CPP_BUILT_INS.has(scoped)) {
        return !this.hasAnyPossibleMatch(scoped);
      }
    }

    return false;
  }

  /**
   * Get file path from node ID
   */
  private getFilePathFromNodeId(nodeId: string): string {
    const node = this.nodeById(nodeId);
    return node?.filePath || '';
  }

  /**
   * Get language from node ID
   */
  private getLanguageFromNodeId(nodeId: string): UnresolvedRef['language'] {
    const node = this.nodeById(nodeId);
    return node?.language || 'unknown';
  }

  /**
   * Collect the `@using` namespaces in scope for a `.razor`/`.cshtml` file: its
   * own `@using` directives plus every `_Imports.razor` from the file's folder up
   * to the project root (Razor `_Imports` cascade). Cached per file.
   */
  private getRazorUsings(filePath: string): string[] {
    // Another reference in the same file hits this entry: it posts the files
    // the fill read (ruling 190), as the fill's own reference did. A fill made
    // outside the observed context saved no reads, so an observed reader reads
    // again (as inferredPhpWebRoots does; C2Review M2).
    const context = this.context;
    const cached = this.razorUsingsCache.get(filePath);
    if (cached && (cached.observed || !context.captureDependencyMemo)) {
      context.replayDependencyMemo?.(this.razorUsingsCache, filePath);
      return cached.usings;
    }
    const read = (): string[] => {
      const usings = new Set<string>();
      const addFrom = (src: string | null): void => {
        if (!src) return;
        for (const m of src.matchAll(/^\s*@using\s+(?:static\s+)?([A-Za-z_][\w.]*)/gm)) usings.add(m[1]!);
      };
      addFrom(this.context.readFile(filePath));
      let dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
      // Walk up to the project root, reading each level's _Imports.razor.
      for (;;) {
        addFrom(this.context.readFile(dir ? `${dir}/_Imports.razor` : '_Imports.razor'));
        if (!dir) break;
        const slash = dir.lastIndexOf('/');
        dir = slash >= 0 ? dir.slice(0, slash) : '';
      }
      return [...usings];
    };
    const answer = context.captureDependencyMemo
      ? context.captureDependencyMemo(this.razorUsingsCache, filePath, read) : read();
    this.razorUsingsCache.set(filePath, { usings: answer, observed: context.captureDependencyMemo !== undefined });
    return answer;
  }

  /**
   * Resolve a Razor/Blazor simple type ref through the file's `@using`
   * namespaces: `CatalogBrand` + `@using BlazorShared.Models` → the node whose
   * qualified name is `BlazorShared.Models::CatalogBrand`. Only resolves when the
   * `@using` set yields exactly ONE type (otherwise it stays ambiguous and falls
   * through to name-matching).
   */
  private resolveRazorUsing(ref: UnresolvedRef): ResolvedRef | null {
    if (ref.referenceName.includes('.') || ref.referenceName.includes('::')) return null;
    const usings = this.getRazorUsings(ref.filePath);
    if (usings.length === 0) return null;
    const found = new Map<string, Node>();
    for (const ns of usings) {
      for (const cand of this.context.getNodesByQualifiedName(`${ns}::${ref.referenceName}`)) {
        found.set(cand.id, cand);
      }
    }
    if (found.size !== 1) return null;
    const target = found.values().next().value!;
    return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'import' };
  }

  /**
   * Resolve a CFML inheritance reference written as a component path (#1152).
   * Two forms exist in real code:
   *
   * - Dotted: `extends="coldbox.system.web.Controller"` — dots are directory
   *   separators from the webroot or a CFML mapping. Mappings live in server
   *   config / Application.cfc, so the leading segments may not exist in the
   *   repo at all (in the coldbox repo itself the path is `system/web/
   *   Controller.cfc` — the `coldbox.` root IS the repo). Matched by final
   *   segment (the class), corroborated right-to-left against the candidate's
   *   parent directories.
   * - Relative: `extends="../base"` / `extends="./base"` (the FW/1 style) —
   *   resolved against the referencing file's own directory.
   *
   * Conservative by design: a candidate needs at least one corroborating
   * directory segment (a dotted path whose only same-named class sits in an
   * unrelated directory is almost always an out-of-repo library supertype —
   * mxunit/testbox/coldbox-as-dependency), and a corroboration tie yields no
   * edge. Directory comparison is case-insensitive (CFML path resolution is);
   * the class segment itself is matched exactly, which real code satisfies —
   * dotted paths are written to match the on-disk file name.
   *
   * A test suite is no candidate for production code (#2209's rule), and on a
   * tie it yields to the one component outside the test suites (#2650): a
   * TestBox spec mirroring the component's path (`tests/specs/unit/core/
   * basecore.cfc` beside `core/basecore.cfc`) corroborates the same segments,
   * and a mapping root like `contenscms` (onto `contens/`) matches neither.
   *
   * The one exception to corroboration is a path with a single folder segment
   * and a component at the project root (#2652): `wheels.JobWorker` in Wheels'
   * own source, where `wheels` is the mapping onto the root, has no folder of
   * the file's to corroborate. It ranks below any candidate a folder
   * corroborates, and the file must be named like the component.
   */
  private resolveCfmlComponentPath(ref: UnresolvedRef): ResolvedRef | null {
    const cfmlCandidates = (name: string): Node[] =>
      this.context
        .getNodesByName(name)
        .filter(
          (n) =>
            (n.kind === 'class' || n.kind === 'interface') &&
            (n.language === 'cfml' || n.language === 'cfscript')
        );
    const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

    // Relative-path form: `../base`, `./base`, `sub/thing` — resolve against
    // the referencing file's directory and require an exact (case-insensitive)
    // file match.
    if (ref.referenceName.includes('/')) {
      const rel = ref.referenceName.replace(/\.cfc$/i, '');
      const fromDir = ref.filePath.replace(/\\/g, '/').split('/').slice(0, -1);
      const parts = [...fromDir];
      for (const seg of rel.split('/')) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') {
          if (parts.length === 0) return null; // escapes the project root
          parts.pop();
        } else {
          parts.push(seg);
        }
      }
      const wantPath = norm(parts.join('/') + '.cfc');
      const className = parts[parts.length - 1];
      if (!className) return null;
      const target = cfmlCandidates(className).find((c) => norm(c.filePath) === wantPath);
      return target
        ? { original: ref, targetNodeId: target.id, confidence: 0.95, resolvedBy: 'file-path' }
        : null;
    }

    // Dotted form.
    const segments = ref.referenceName.split('.').map((s) => s.trim()).filter(Boolean);
    if (segments.length < 2) return null;
    const className = segments[segments.length - 1]!;
    const dirSegments = segments.slice(0, -1);

    // Production code never names a component in a test suite; a test can
    // name one, by the path to it.
    const fromTest = isTestPath(ref.filePath);
    let bestScore = 0;
    let tied: Node[] = [];
    for (const cand of cfmlCandidates(className)) {
      if (!fromTest && isTestSuitePath(cand.filePath)) continue;
      const dirs = cand.filePath.replace(/\\/g, '/').split('/').slice(0, -1);
      // Count matching directory segments right-to-left: for
      // `coldbox.system.web.Controller` vs `system/web/Controller.cfc`,
      // `web` and `system` match, then the repo root ends the run → score 2.
      let score = 0;
      while (
        score < dirSegments.length &&
        score < dirs.length &&
        dirSegments[dirSegments.length - 1 - score]!.toLowerCase() ===
          dirs[dirs.length - 1 - score]!.toLowerCase()
      ) {
        score++;
      }
      if (
        score === 0 && dirs.length === 0 && dirSegments.length === 1 &&
        cand.filePath.replace(/\.cfc$/i, '').toLowerCase() === className.toLowerCase()
      ) {
        score = 0.5; // a root component, named by the mapping onto the root
      }
      if (score > bestScore) {
        bestScore = score;
        tied = [cand];
      } else if (score === bestScore && score > 0) {
        tied.push(cand);
      }
    }
    // A test's tie between a component and a suite mirroring its path: the
    // path names the component, as it does from production code.
    if (tied.length > 1) tied = tied.filter((c) => !isTestSuitePath(c.filePath));
    if (bestScore === 0 || tied.length !== 1) return null;
    return { original: ref, targetNodeId: tied[0]!.id, confidence: bestScore >= 1 ? 0.9 : 0.8, resolvedBy: 'qualified-name' };
  }

  /**
   * A CFML call chained onto a construction (#2652): `createObject("component",
   * "a.b.Batch").init()` or `new a.b.Batch().init()`, encoded
   * `a.b.Batch().init`. The component is the one its path names, by
   * resolveCfmlComponentPath's rules, or for a bare name the one beside the
   * calling file (where CFML looks first), else the only one of that name. The
   * method is the component's own or one it inherits — inheritance is wired
   * before calls are resolved. Null when either is missing: the bare `init`
   * such a call used to emit matched whichever component's `init` came first.
   */
  private resolveCfmlConstructedCall(ref: UnresolvedRef): ResolvedRef | null {
    const match = CFML_CONSTRUCTED_CALL.exec(ref.referenceName);
    if (!match) return null;
    const component = match[1]!;
    const cls = component.includes('.')
      ? this.nodeById(this.resolveCfmlComponentPath({ ...ref, referenceName: component, referenceKind: 'instantiates' })?.targetNodeId ?? '')
      : this.cfmlComponentByName(component, ref.filePath);
    const method = cls ? this.cfmlMethodOf(cls, match[2]!.toLowerCase(), new Set()) : undefined;
    return method ? { original: ref, targetNodeId: method.id, confidence: 0.9, resolvedBy: 'instance-method' } : null;
  }

  /** The CFML component a bare name reaches from `fromFile`: the one in its directory, else the only one so named. */
  private cfmlComponentByName(name: string, fromFile: string): Node | undefined {
    const components = this.context
      .getNodesByLowerName(name.toLowerCase())
      .filter((n) => (n.kind === 'class' || n.kind === 'interface') && (n.language === 'cfml' || n.language === 'cfscript'));
    const dirOf = (p: string): string => p.slice(0, p.lastIndexOf('/') + 1);
    const beside = components.filter((n) => dirOf(n.filePath) === dirOf(fromFile));
    if (beside.length === 1) return beside[0];
    return components.length === 1 ? components[0] : undefined;
  }

  /** A CFML component's method by its lowercased name (CFML names ignore case): its own, else one a supertype has. */
  private cfmlMethodOf(cls: Node, lowerName: string, seen: Set<string>): Node | undefined {
    if (seen.has(cls.id) || seen.size >= 8) return undefined;
    seen.add(cls.id);
    const own = this.context.getNodesInFile(cls.filePath).find((n) =>
      n.kind === 'method' &&
      n.name.toLowerCase() === lowerName &&
      n.qualifiedName.toLowerCase() === `${cls.name}::${n.name}`.toLowerCase() &&
      n.startLine >= cls.startLine && n.endLine <= cls.endLine
    );
    if (own) return own;
    for (const supertype of this.context.getSupertypeNodes?.(cls.id) ?? []) {
      const inherited = this.cfmlMethodOf(supertype, lowerName, seen);
      if (inherited) return inherited;
    }
    return undefined;
  }

  /**
   * The file a CFML include names (#2651) — `include "x.cfm";`,
   * `<cfinclude template="x.cfm">`, `cfinclude(template="x.cfm")`. A template
   * path is relative to the directory of the file that includes it
   * (`formlistshared.cfm`, `../shared/helpers.cfm`), or to the web root when
   * it starts with `/`: the project root, when the project is the web root —
   * an assumption, so such a match is less sure. Null when no indexed file is
   * there. CFML code written on a case-blind file system often spells a path
   * in another case, so a single file that matches ignoring case counts too.
   */
  private resolveCfmlIncludePath(ref: UnresolvedRef): ResolvedRef | null {
    const written = ref.referenceName.trim().replace(/\\/g, '/');
    const fromRoot = written.startsWith('/');
    const parts = fromRoot ? [] : ref.filePath.replace(/\\/g, '/').split('/').slice(0, -1);
    for (const seg of written.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (parts.length === 0) return null; // above the project root
        parts.pop();
      } else {
        parts.push(seg);
      }
    }
    const fileName = parts[parts.length - 1];
    if (!fileName) return null;
    const wanted = parts.join('/');
    const files = this.context.getNodesByLowerName(fileName.toLowerCase()).filter((n) => n.kind === 'file');
    const exact = files.find((n) => n.filePath === wanted);
    if (exact) return { original: ref, targetNodeId: exact.id, confidence: fromRoot ? 0.85 : 0.95, resolvedBy: 'file-path' };
    const folded = files.filter((n) => n.filePath.toLowerCase() === wanted.toLowerCase());
    return folded.length === 1
      ? { original: ref, targetNodeId: folded[0]!.id, confidence: fromRoot ? 0.8 : 0.9, resolvedBy: 'file-path' }
      : null;
  }

  /**
   * Resolve a `this.<member>` function-as-value reference (#756/#808) to the
   * ENCLOSING CLASS's own member — never a same-named symbol elsewhere. The
   * registration idiom (`btn.on('click', this.handleClick)`) names a member
   * of the class being defined, so the only valid target shares the
   * from-symbol's qualified-name scope. Function/method targets only — a
   * property (a data field, post-#808 classification) yields no edge — same
   * file required, no fallback of any kind.
   */
  private resolveThisMemberFnRef(ref: UnresolvedRef): ResolvedRef | null {
    const member = ref.referenceName.slice('this.'.length);
    if (!member) return null;
    const written = this.nodeById(ref.fromNodeId);
    if (!written) return null;
    // Inside an object literal: its own method's `this` is the object, an
    // arrow member's is the method around the literal (#2300).
    const fromNode = thisScopeCaller(written, this.context);
    // A hook declared at class-body level (Ruby `before_action :authenticate`)
    // attributes to the CLASS node itself — its qualified name IS the scope.
    // For members, strip the member segment.
    let classPrefix: string;
    if (SUPERTYPE_BEARING_KINDS.has(fromNode.kind) || fromNode.kind === 'module') {
      classPrefix = fromNode.qualifiedName;
    } else {
      const sep = fromNode.qualifiedName.lastIndexOf('::');
      if (sep <= 0) return null; // not inside a class scope
      classPrefix = fromNode.qualifiedName.slice(0, sep);
    }
    const candidates = this.context
      .getNodesByQualifiedName(`${classPrefix}::${member}`)
      .filter(
        (n) =>
          (n.kind === 'function' || n.kind === 'method') &&
          n.filePath === ref.filePath &&
          n.id !== ref.fromNodeId
      );
    if (candidates.length === 0) {
      // Not on the class itself — possibly INHERITED. implements/extends
      // edges don't exist yet in this pass, so retry in the supertype pass
      // (resolveDeferredThisMemberRefs) instead of giving up.
      this.deferReference(ref, this.deferredThisMemberRefs);
      return null;
    }
    const target = candidates.reduce((a, b) => (a.startLine <= b.startLine ? a : b));
    return {
      original: ref,
      targetNodeId: target.id,
      confidence: 0.95,
      resolvedBy: 'function-ref',
    };
  }

  /**
   * Second pass for `this.<member>` refs whose member wasn't on the enclosing
   * class itself (#808): once implements/extends edges exist, walk the
   * class's supertypes (transitively, depth-capped) and resolve the member on
   * the nearest one that declares it — `this.handleSubmit` registered in a
   * subclass resolves to `FormBase::handleSubmit`. Validated targets only
   * (function/method kind, same language family); no match → no edge.
   * Mirrors resolveChainedCallsViaConformance's lifecycle. Returns the number
   * of newly-created edges.
   */
  async resolveDeferredThisMemberRefs(replay?: ReplayReferenceFeed['persistDeferred']): Promise<number> {
    const deferred = this.deferredThisMemberRefs;
    this.deferredThisMemberRefs = [];
    if (deferred.length === 0) return 0;

    this.clearCaches();
    // Synchronous main-thread post-pass with a per-ref supertype BFS — yield
    // periodically so the #850 liveness watchdog heartbeat can fire (#1091).
    const maybeYield = createYielder();
    const resolved: ResolvedRef[] = [];
    // Refs share supertypes (every `this.dispose` walks the same chain), and
    // nothing is written until the loop ends: read each type's supertype
    // edges, and each supertype's callable members by name, once.
    const supertypeEdges = new Map<string, Edge[]>();
    const callableMembers = new Map<string, Map<string, Node[]>>();
    // Per owner, the reads its members take outside its own file: the file of
    // a member declared elsewhere, the node of a member that is missing.
    const membersReadOutsideOwner = new Map<string, ReadonlyArray<readonly [kind: string, key: string, empty: boolean]>>();
    const supertypesOf = (id: string): Edge[] => {
      let edges = supertypeEdges.get(id);
      if (!edges) {
        edges = this.queries.getOutgoingEdges(id, ['implements', 'extends']);
        supertypeEdges.set(id, edges);
      }
      this.activeDependencyCapture?.read('hierarchy', id, edges.length === 0);
      this.activeDependencyCapture?.readHierarchy('supertype', id, edges.length === 0);
      return edges;
    };
    const callableMembersOf = (owner: Node): Map<string, Node[]> => {
      const id = owner.id;
      this.activeDependencyCapture?.read('deferred-member-file', owner.filePath);
      let byName = callableMembers.get(id);
      if (!byName) {
        byName = new Map();
        const outside: Array<readonly [kind: string, key: string, empty: boolean]> = [];
        for (const c of this.queries.getOutgoingEdges(id, ['contains'])) {
          const m = this.nodeById(c.target);
          if (!m) outside.push(['node', c.target, true]);
          else if (m.filePath !== owner.filePath) outside.push(['deferred-member-file', m.filePath, false]);
          if (!m || (m.kind !== 'function' && m.kind !== 'method')) continue;
          const list = byName.get(m.name);
          if (list) list.push(m);
          else byName.set(m.name, [m]);
        }
        callableMembers.set(id, byName);
        if (outside.length > 0) membersReadOutsideOwner.set(id, outside);
      }
      for (const [kind, key, empty] of membersReadOutsideOwner.get(id) ?? []) this.activeDependencyCapture?.read(kind, key, empty);
      return byName;
    };
    const settle = (ref: UnresolvedRef): ResolvedRef | null => {
      const member = ref.referenceName.slice('this.'.length);
      const written = this.nodeById(ref.fromNodeId);
      if (!written || !member) return null;
      const fromNode = thisScopeCaller(written, this.context);
      // Class-body-level hooks (Ruby) attribute to the CLASS node itself.
      let className: string;
      if (SUPERTYPE_BEARING_KINDS.has(fromNode.kind) || fromNode.kind === 'module') {
        className = fromNode.name;
      } else {
        const sep = fromNode.qualifiedName.lastIndexOf('::');
        if (sep <= 0) return null;
        const classPrefix = fromNode.qualifiedName.slice(0, sep);
        className = classPrefix.includes('::')
          ? classPrefix.slice(classPrefix.lastIndexOf('::') + 2)
          : classPrefix;
      }

      // NODE-anchored BFS up the supertype graph: start from the class node
      // in the ref's own file (never a same-named class elsewhere — rails has
      // a dozen `Engine`s), follow implements/extends EDGES to supertype
      // NODES, and look members up through `contains` edges. No name-based
      // unions anywhere — a name-keyed getSupertypes('Engine') merged every
      // Engine's parents and produced a cross-class wrong edge on rails.
      let frontierNodes = this.context
        .getNodesByName(className)
        .filter(
          (n) =>
            SUPERTYPE_BEARING_KINDS.has(n.kind) &&
            n.filePath === ref.filePath
        );
      if (frontierNodes.length === 0) {
        // The class itself may be declared in another file (partial/reopened
        // classes); fall back to same-family nodes of that name.
        frontierNodes = this.context
          .getNodesByName(className)
          .filter(
            (n) =>
              SUPERTYPE_BEARING_KINDS.has(n.kind) &&
              sameLanguageFamily(n.language, ref.language)
          );
      }
      const seenNodes = new Set<string>(frontierNodes.map((n) => n.id));
      let target: Node | null = null;
      for (let depth = 0; depth < 5 && frontierNodes.length > 0 && !target; depth++) {
        const next: Node[] = [];
        for (const typeNode of frontierNodes) {
          for (const edge of supertypesOf(typeNode.id)) {
            const superNode = this.nodeById(edge.target);
            if (!superNode || seenNodes.has(superNode.id)) continue;
            seenNodes.add(superNode.id);
            if (!SUPERTYPE_BEARING_KINDS.has(superNode.kind)) continue;
            // Member lookup anchored on the supertype's contains edges.
            target =
              callableMembersOf(superNode)
                .get(member)
                ?.find((m) => sameLanguageFamily(m.language, ref.language)) ?? null;
            if (target) break;
            next.push(superNode);
          }
          if (target) break;
        }
        frontierNodes = next;
      }

      if (!target) return null;
      this.activeDependencyCapture?.read('node', target.id);
      return { original: ref, targetNodeId: target.id, confidence: 0.85, resolvedBy: 'function-ref' };
    };
    for (const ref of deferred) {
      await maybeYield();
      const match = this.observeDeferred(ref, () => settle(ref));
      if (match) resolved.push(match);
    }
    return this.persistDeferredReferences('this-member', deferred, resolved, replay);
  }

  /**
   * Drop a resolution whose target cannot be what the reference names.
   * Applied at the `resolveOne` seam so it covers every strategy uniformly —
   * framework, import, name-match, chain, CFML component path.
   *
   * For `imports`: the target must be importable. A member that only exists
   * inside a type never is, and neither is the import statement the reference
   * was written in.
   *
   * For a Go type position: the target is a type of the package Go reads the
   * name from, moved there when a strategy found a method, a function or
   * another package's type (see goTypePositionTarget).
   *
   * For `extends`/`implements`, it cannot be describing a real supertype when:
   *
   *  1. The target's kind can never be a supertype (an enum member, a method,
   *     a variable). `matchByExactName` additionally narrows its candidate
   *     pool by the same set, so a legitimate supertype outranks a same-named
   *     non-type rather than merely losing its edge.
   *  2. The name is imported from outside the repo, so NO local node is the
   *     referent. Without this, filtering by kind alone just relocates the
   *     false edge onto the next same-named local type.
   *
   * One exception to (1): a TypeScript VALUE that shares its name with a type
   * in the same file. `export const IFoo = createDecorator<IFoo>('foo')` beside
   * `export interface IFoo` is how VS Code declares every service, and an
   * import of `IFoo` resolves to the file with both — a strategy that takes the
   * first export of that name gets the value. The strategy found the right
   * file and name; the type declared there is the supertype, so the edge moves
   * to it rather than being dropped (dropping it lost ~900 `implements` edges
   * on vscode).
   *
   * Otherwise this only ever REMOVES an edge, never adds one. A dropped ref
   * stays in `unresolved_refs` as `failed`, which is the honest record for a
   * supertype that lives outside the repo — silent beats wrong.
   */
  private gateTargetKind(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result) return result;

    // A Go name called or passed bare that the function around it binds
    // itself — a parameter, a `:=`, a `var` — is that binding, never a
    // declaration of the package: client-go's `init := func(…)` then
    // `init(t)` calls no `func init()`.
    if (ref.language === 'go' && (ref.referenceKind === 'calls' || ref.referenceKind === 'function_ref') &&
        isGoBareName(ref, this.context) && isGoLocallyBound(ref, this.context)) return null;

    // A `#define` is a value, never a callee (#1838): a macro defined only in
    // an unrelated file is not what `NAME(x)` here expands to either.
    if (ref.referenceKind === 'calls') {
      const target = this.nodeById(result.targetNodeId);
      if (target?.kind === 'constant' && CPP_DEFINE_SIGNATURE.test(target.signature ?? '')) return null;
      // A Go call made through an expression — `h.Validate().Error()`, a
      // `.Metrics()` chained onto the line above — calls a method of whatever
      // the expression is. A type is called only bare (`T(x)`, `(*T)(x)`) or
      // through its package; as a struct here it read as an instantiation.
      if (target && ref.language === 'go' && GO_TYPE_KINDS.has(target.kind) &&
          !ref.referenceName.includes('.') && !isGoBareName(ref, this.context)) return null;
      // A JS/TS call written on `this` reads a property of the object: a
      // `const`/`let`/`var` or a `function` declaration is a lexical binding,
      // never what `this.cast()` names (see isLexicalBindingOfJsThisCall).
      if (target && isLexicalBindingOfJsThisCall(target, ref, this.context)) return null;
    }

    // A TypeScript interface or type alias is no value: nothing calls one or
    // makes an instance of it. A strategy that found one by name meant the
    // value its file declares beside it (`interface Ok` and `function Ok` in a
    // result module); with none there, the name is a value from elsewhere
    // that the project only types (`new Response()`, `new Worker()`), and
    // links nothing.
    if ((ref.referenceKind === 'calls' || ref.referenceKind === 'instantiates') && ESM_IMPORT_LANGUAGES.has(ref.language)) {
      const target = this.nodeById(result.targetNodeId);
      if (target && (target.kind === 'interface' || target.kind === 'type_alias')) {
        const value = this.sameNamedValueOfType(target);
        if (!value) return null;
        result = { ...result, targetNodeId: value.id };
      }
    }

    // An `imports` reference names something importable — never a member that
    // only exists inside a type, nor its own import statement. A module path
    // that names no file (`./missing`, `stdio.h`, `pkg.mod`, a C# `using` of
    // an outside namespace) reaches the statement by its qualified name; as an
    // edge to itself it is never retried, while a failed ref is retried by the
    // sync that adds the file it names.
    if (ref.referenceKind === 'imports') {
      const target = this.nodeById(result.targetNodeId);
      if (target?.kind === 'import' && target.filePath === ref.filePath) return null;
      return target && !isImportableKind(target.kind) ? null : result;
    }

    // A Go type declaration — an alias, a defined type, a struct's fields —
    // names its types as an embedding does (below): written through a package
    // that is none of the file's imports as indexed, the type found by its
    // bare name is another package's namesake, or the declaration itself
    // (`op clientv3.Op` beside the file's own `Op`).
    if (ref.language === 'go' && ref.referenceKind === 'references' &&
        GO_TYPE_KINDS.has(this.nodeById(ref.fromNodeId)?.kind ?? '') && isGoUnknownQualified(ref, this.context)) return null;

    // A Go type position — a parameter or result type, a composite literal's
    // type — names a type of the package Go reads it from (route handlers are
    // `references` too, but values).
    if (ref.language === 'go' && (ref.referenceKind === 'instantiates' ||
        (ref.referenceKind === 'references' && this.nodeById(ref.fromNodeId)?.kind !== 'route'))) {
      return goTypePositionTarget(result, ref, this.context);
    }

    if (!isInheritanceRef(ref)) return result;
    const target = this.nodeById(result.targetNodeId);
    if (target && !isSupertypeTarget(target)) {
      const type = this.sameNamedTypeOfValue(target);
      if (!type) return null;
      result = { ...result, targetNodeId: type.id };
    }
    if (isBoundToOutOfRepoImport(ref, this.context, target)) return null;
    // A Go type embedded through a package (`clientv3.KV`) is that package's.
    // When the package is none of the file's imports as indexed (clientv3
    // imported unaliased as `go.etcd.io/etcd/client/v3`), a type found by its
    // bare name is some other package's namesake.
    if (ref.language === 'go' && isGoUnknownQualified(ref, this.context)) return null;
    // One embedded bare that only a package the file dot-imports declares is
    // that package's, not a namesake as near the file.
    if (ref.language === 'go') return goDotImportedSupertype(result, ref, this.context);
    return result;
  }

  /**
   * `super.didMoveToWindow()` inside an override of `didMoveToWindow` calls
   * the PARENT's implementation, never the method making the call. Extraction
   * keeps a `super` call under the bare method name, so every strategy found
   * the enclosing method itself: one expo-camera view had eleven of its
   * overrides "calling" themselves. The parent's method is usually a
   * framework's (UIKit, Android, React); a self-edge is never it. Real
   * recursion keeps its edge — only a call written through `super` / `base`
   * (C#) / `[super …]` (Objective-C) / `parent::` (PHP) / `super().` (Python)
   * is declined.
   */
  private gateSuperSelfCall(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result || ref.referenceKind !== 'calls' || result.targetNodeId !== ref.fromNodeId) return result;
    // A TS/JS call is read where it starts, so a `this.run()` that shares its
    // line with a `super.run()` keeps its edge (#2497).
    if (isJsSuperCallLanguage(ref.language)) return isJsSuperCallSite(ref, this.context) ? null : result;
    const name = ref.referenceName.slice(Math.max(ref.referenceName.lastIndexOf('.'), ref.referenceName.lastIndexOf(':')) + 1);
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return result;
    const line = (this.context.getFileLines?.(ref.filePath) ?? this.context.readFile(ref.filePath)?.split(/\r?\n/))?.[ref.line - 1];
    if (!line) return result;
    const escaped = name.replace(/\$/g, '\\$');
    const viaSuper = new RegExp(
      String.raw`(?:\b(?:super|base)\s*(?:\(\s*(?:[\w.]+\s*,\s*\w+)?\s*\))?\s*\??\.\s*|\[\s*super\s+|\bparent\s*::\s*)` + escaped + String.raw`\b`,
    );
    return viaSuper.test(line) ? null : result;
  }

  /**
   * A bare Rust name reaches only what is in scope — every strategy's result,
   * a framework resolver's `Ok(x)` → `struct Ok` construction included (see
   * isRustNameInScope). A call through a path whose type is from outside the
   * project reaches only the project's impls for that type (or of that trait,
   * isRustPathCallReachable). And a call, however written, reaches a project
   * impl on a std type only as Rust would pick it (isRustForeignImplCallable).
   */
  private gateRustScope(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result || ref.language !== 'rust') return result;
    const bare = /^[A-Za-z_]\w*$/.test(ref.referenceName);
    if (!bare && ref.referenceKind !== 'calls') return result;
    const target = this.nodeById(result.targetNodeId);
    if (!target) return result;
    if (bare && !isRustNameInScope(target, ref, this.context)) return null;
    if (ref.referenceKind !== 'calls') return result;
    if (!bare && !isRustPathCallReachable(target, ref, this.context)) return null;
    // What the name alone can't reach: an associated function by a method
    // call, an outside trait's impl or another type's method by a guess (#3252).
    const guessed = result.byName === true || result.resolvedBy === 'exact-match' || result.resolvedBy === 'fuzzy';
    if (isRustCallUnreachable(target, ref, guessed, this.context)) return null;
    return isRustForeignImplCallable(target, ref, this.context) ? result : null;
  }

  /**
   * The context production code is resolved in when the project has Jest or
   * Vitest manual mocks (`__mocks__/`): the graph without them. A mock
   * re-declares its module's names by design and stands in for the module
   * only while a test runs, so production code means what it would mean were
   * the mocks not there (#2455): `formatLabel(name)`, whose import of a
   * workspace package was not followed, is the package's `formatLabel`, never
   * the nearer mock's. Adding or deleting a mock then changes nothing for
   * production code, as a fresh index would have it. Test code, a mock
   * included, keeps the whole graph: a mock is what Jest hands it. Null when
   * the whole graph applies.
   */
  private mocklessContextFor(ref: UnresolvedRef, base: ResolutionContext): ResolutionContext | null {
    if (isTestPath(ref.filePath)) return null;
    const mocks = this.manualMockNames();
    if (!mocks) return null;
    if (this.mocklessContext && this.mocklessBase === base) return this.mocklessContext;
    const isMock = (n: Node): boolean => isManualMockPath(n.filePath);
    const real = (nodes: Node[]): Node[] => (nodes.some(isMock) ? nodes.filter((n) => !isMock(n)) : nodes);
    // Only a name some mock declares can lose a node: other lookups pass
    // straight through, and the filtered answers are kept.
    const byName = new Map<string, Node[]>();
    const byLowerName = new Map<string, Node[]>();
    const byKind = new Map<Node['kind'], Node[]>();
    const getMethodMatches = base.getMethodMatches;
    const iterateNodesByKind = base.iterateNodesByKind;
    this.mocklessBase = base;
    this.mocklessContext = {
      ...base,
      getDeclarationFiles: base.getDeclarationFiles,
      getNodesByName: (name) => {
        if (!mocks.names.has(name)) return base.getNodesByName(name);
        let nodes = byName.get(name);
        if (!nodes) byName.set(name, (nodes = real(base.getNodesByName(name))));
        return nodes;
      },
      getNodesByLowerName: (lowerName) => {
        if (!mocks.lowerNames.has(lowerName)) return base.getNodesByLowerName(lowerName);
        let nodes = byLowerName.get(lowerName);
        if (!nodes) byLowerName.set(lowerName, (nodes = real(base.getNodesByLowerName(lowerName))));
        return nodes;
      },
      getNodesByQualifiedName: (qualifiedName) => real(base.getNodesByQualifiedName(qualifiedName)),
      getNodesByKind: (kind) => {
        let nodes = byKind.get(kind);
        if (!nodes) byKind.set(kind, (nodes = real(base.getNodesByKind(kind))));
        return nodes;
      },
      getMethodMatches: getMethodMatches
        ? (typeName, methodName, language) => {
          const nodes = getMethodMatches(typeName, methodName, language);
          return mocks.names.has(methodName) ? real(nodes) : nodes;
        }
        : undefined,
      iterateNodesByKind: iterateNodesByKind
        ? function* (kind) {
          for (const n of iterateNodesByKind(kind)) if (!isMock(n)) yield n;
        }
        : undefined,
    };
    return this.mocklessContext;
  }

  /** Built on first use from `mocklessBase`; clearCaches drops it, and the memos keyed by it go with it. */
  private mocklessContext: ResolutionContext | null = null;
  private mocklessBase: ResolutionContext | null = null;
  /** The names the project's manual mocks declare, null when they hold no node; read once per cache window. */
  private manualMocks: { names: Set<string>; lowerNames: Set<string> } | null | undefined;

  /**
   * The mock files are a content class (MANUAL_MOCKS_CLASS): a keyed sync
   * stages them, never scanning every path. No reader posts a read of this
   * set, because no answer depends on it. Through mocklessContextFor a
   * production reference sees the graph without mock nodes whatever the
   * set holds: the qualified-name and kind lookups drop every mock path; the
   * name, lower-name and method lookups drop mock nodes under the names
   * listed here, and a name enters or leaves the list only when a mock node
   * of that name changes, which touches the name keys a lookup of it
   * posted. With no mock node the view is off and the graph holds no mock
   * node to drop. Test code never asks, and the scope checks that read the
   * set (plainPythonScope and the like, the scoped "manual mock view" exit)
   * choose a route or a proof, not an answer.
   */
  private manualMockNames(): { names: Set<string>; lowerNames: Set<string> } | null {
    if (this.manualMocks !== undefined) return this.manualMocks;
    const files = this.filesInContentClass(MANUAL_MOCKS_CLASS);
    const nodes = files.length > 0 ? this.queries.getNodesByFiles(files) : [];
    const names = new Set<string>();
    const lowerNames = new Set<string>();
    for (const n of withoutObjectDataMembers(nodes)) {
      names.add(n.name);
      lowerNames.add(n.name.toLowerCase());
    }
    this.manualMocks = nodes.length > 0 ? { names, lowerNames } : null;
    return this.manualMocks;
  }

  /**
   * The context a TS/JS reference is resolved in outside the named class
   * expressions (#2499): one without the classes they declare or their
   * members. An expression's name is bound inside it alone, and its class's
   * value travels in ways resolution doesn't follow. So outside, a reference
   * means what it would were those classes not indexed, with the confidence
   * it had: `const Panel = class Panel {…}` keeps `new Panel()` on the
   * constant, an interface beside a same-named class expression keeps its
   * typed calls, and an `HTMLElement` type stays clear of lit's
   * `HTMLElementShim = class HTMLElement {…}`. A class a CommonJS module
   * exports isn't among them (classExpressions). Null inside a class
   * expression, where the whole graph applies.
   */
  private classExpressionFreeContextFor(ref: UnresolvedRef, base: ResolutionContext): ResolutionContext | null {
    if (!CLASS_EXPRESSION_REF_LANGUAGES.has(ref.language)) return null;
    const expressions = this.classExpressions();
    if (!expressions) return null;
    const dot = ref.referenceName.indexOf('.');
    const named = expressions.byName.get(dot > 0 ? ref.referenceName.slice(0, dot) : ref.referenceName);
    // Written in a class expression, a reference sees its class and the
    // classes around it, as JavaScript scopes them, unless it names another
    // one, which is bound only inside that one.
    const inside = expressions.byFile.get(ref.filePath)?.some((n) => writtenIn(n, ref)) ?? false;
    if (inside && !(named && !named.some((n) => writtenIn(n, ref)))) return null;
    let view = this.classExpressionFreeViews.get(base);
    if (!view) {
      view = this.classExpressionFreeView(base);
      this.classExpressionFreeViews.set(base, view);
      this.classExpressionFreeBases.set(view, base);
    }
    return view;
  }

  /**
   * `base` without the classes class expressions declare and their members.
   * The lookups an import reads a module's exports by (getNodesInFileNamed,
   * getExportedNodesInFile) are left whole.
   */
  private classExpressionFreeView(base: ResolutionContext): ResolutionContext {
    const { hiddenIds } = this.classExpressions()!;
    const hidden = (n: Node): boolean => hiddenIds.has(n.id);
    const keep = (nodes: Node[]): Node[] => (nodes.some(hidden) ? nodes.filter((n) => !hidden(n)) : nodes);
    const byKind = new Map<Node['kind'], Node[]>();
    const getMethodMatches = base.getMethodMatches;
    const iterateNodesByKind = base.iterateNodesByKind;
    const { files } = this.classExpressions()!;
    return {
      ...base,
      getDeclarationFiles: base.getDeclarationFiles,
      getNodesByName: (name) => keep(base.getNodesByName(name)),
      getNodesByLowerName: (lowerName) => keep(base.getNodesByLowerName(lowerName)),
      getNodesByQualifiedName: (qualifiedName) => keep(base.getNodesByQualifiedName(qualifiedName)),
      getNodesInFile: (filePath) => (files.has(filePath) ? keep(base.getNodesInFile(filePath)) : base.getNodesInFile(filePath)),
      getNodesByKind: (kind) => {
        let nodes = byKind.get(kind);
        if (!nodes) byKind.set(kind, (nodes = keep(base.getNodesByKind(kind))));
        return nodes;
      },
      getMethodMatches: getMethodMatches
        ? (typeName, methodName, language) => keep(getMethodMatches(typeName, methodName, language))
        : undefined,
      iterateNodesByKind: iterateNodesByKind
        ? function* (kind) {
          for (const n of iterateNodesByKind(kind)) if (!hidden(n)) yield n;
        }
        : undefined,
    };
  }

  /** classExpressionFreeContextFor's views, by the context each hides from and what it hides, and each view's context; clearCaches drops both. */
  private classExpressionFreeViews = new WeakMap<ResolutionContext, ResolutionContext>();
  private classExpressionFreeBases = new WeakMap<ResolutionContext, ResolutionContext>();
  /**
   * The names that only class expressions' classes and members carry, which
   * name nothing where classExpressionFreeView hides those: lit's DOM shims
   * (`class HTMLElement`, `class Event`) would otherwise send every
   * `HTMLElement` and `new Event()` across the project through the whole
   * resolution only to find nothing, where before the name pre-filter
   * dropped them. Read once per cache window.
   */
  private classExpressionOnlyNames(): Set<string> {
    if (this.classExpressionOnlyNameSet) return this.classExpressionOnlyNameSet;
    const only = new Set<string>();
    const expressions = this.classExpressions();
    if (expressions) {
      const names = new Set<string>();
      for (const id of expressions.hiddenIds) {
        const n = this.nodeById(id);
        if (n) names.add(n.name);
      }
      for (const name of names) {
        if (!withoutObjectDataMembers(this.queries.getNodesByName(name)).some((n) => !expressions.hiddenIds.has(n.id))) only.add(name);
      }
    }
    this.classExpressionOnlyNameSet = only;
    return only;
  }

  /** classExpressionOnlyNames' answer; clearCaches drops it. */
  private classExpressionOnlyNameSet: Set<string> | null = null;

  /**
   * The classes named class expressions declare: by name, the files holding
   * them, the ids of them and their members, and the one a member belongs
   * to. Null when there are none. Read once per cache window. A class a
   * CommonJS module exports is left out: the module binds it, so it is read
   * as a declaration is.
   */
  private classExpressionIndex: ClassExpressionIndex | null | undefined;
  private classExpressionSourceFiles?: ReadonlySet<string>;

  private classExpressions(): ClassExpressionIndex | null {
    this.activeDependencyCapture?.read('class-expressions', '');
    if (this.classExpressionIndex !== undefined) return this.classExpressionIndex;
    const byName = new Map<string, Node[]>();
    const byFile = new Map<string, Node[]>();
    const byKey = new Map<string, Node>();
    const expressionFiles = new Set<string>();
    const files = new Set<string>();
    const hiddenIds = new Set<string>();
    const linesOf = (file: string): readonly string[] =>
      this.context.getFileLines?.(file) ?? this.context.readFile(file)?.split(/\r?\n/) ?? [];
    for (const n of this.queries.getNodesByKind('class')) {
      if (!isJsClassExpression(n)) continue;
      expressionFiles.add(n.filePath);
      if (isCommonJsExportedClass(n, linesOf(n.filePath))) continue;
      const named = byName.get(n.name);
      if (named) named.push(n); else byName.set(n.name, [n]);
      const inFile = byFile.get(n.filePath);
      if (inFile) inFile.push(n); else byFile.set(n.filePath, [n]);
      byKey.set(`${n.filePath}\0${n.qualifiedName}`, n);
      files.add(n.filePath);
      hiddenIds.add(n.id);
    }
    // A member is its class's when it is declared in its file under its
    // qualified name (`Widget::run` of `Widget`).
    const ownerOf = (member: Node): Node | undefined => {
      const cut = member.qualifiedName.lastIndexOf('::');
      return cut > 0 ? byKey.get(`${member.filePath}\0${member.qualifiedName.slice(0, cut)}`) : undefined;
    };
    if (files.size > 0) {
      for (const n of withoutObjectDataMembers(this.queries.getNodesByFiles([...files]))) {
        if ((n.kind === 'method' || n.kind === 'property' || n.kind === 'field') && ownerOf(n)) hiddenIds.add(n.id);
      }
    }
    this.classExpressionSourceFiles = expressionFiles;
    this.classExpressionIndex = byName.size > 0 ? { byName, byFile, files, hiddenIds, ownerOf } : null;
    return this.classExpressionIndex;
  }

  /** Is `filePath` (project-relative) one of the files the index holds? */
  private isIndexedFile(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/');
    return this.knownFiles ? this.knownFiles.has(normalized) : this.queries.getFileByPath(normalized) !== null;
  }

  /** The repository's own package name, from its root package.json; null without one. */
  /** Per directory: the package names its package.json and every enclosing one own and depend on. */
  private manifestScopes = new Map<string, { own: Set<string>; deps: Set<string> }>();
  /** Per scope manifest (package.json, deno.json, deno.jsonc): the names it gives, see manifestNames. */
  private manifestFileNames = new Map<string, ManifestNames>();
  /** Registry package locations keyed by importing folder and package name. */
  private installedPackages = new Map<string, { location: string | null; from: string }>();
  /** The package names the project's own manifests give (see projectPackageNames). */
  private ownPackageNames: Set<string> | null = null;

  /**
   * Is `source` a package from outside the repository? Only when the importing
   * file's package.json (or an enclosing one) declares it, or it is a Node
   * built-in or a runtime's virtual module. A specifier nothing declares is
   * an alias this resolver does not know — SvelteKit's `$lib/…`, Nuxt's
   * `~/…`, a nested app's own `@/…` — and stays the project's.
   */
  private isDeclaredOutsidePackage(source: string, fromFile: string, observed?: ResolutionContext): boolean {
    // Deno's standard library is `@std/…` from JSR.
    if (/^(?:node|bun|jsr|npm|https?):/.test(source) || source.startsWith('@std/') || NODE_BUILTINS.has(source)) return true;
    const name = source.startsWith('@') ? source.split('/').slice(0, 2).join('/') : source.split('/')[0]!;
    const normalized = fromFile.replace(/\\/g, '/');
    const dir = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
    this.observeDeclaredPackage(dir, name, observed);
    const scope = this.manifestScope(dir);
    if (scope.own.has(name)) return false;
    if (scope.deps.has(name)) return true;
    // SvelteKit's `$app/…` and Astro's `astro:…` belong to the framework —
    // unless this repository is that framework.
    const provider = source.startsWith('astro:') ? 'astro' : /^\$(?:app|env|service-worker)(?:\/|$)/.test(source) ? '@sveltejs/kit' : null;
    if (provider === null) return false;
    this.observeDeclaredPackage(dir, provider, observed);
    return !scope.own.has(provider) && !(observed ?? this.context).getWorkspacePackages?.()?.byName.has(provider);
  }

  /**
   * Is `source`, a package name no manifest declares, one the project has
   * installed? A dependency the manifest doesn't list is still a package when
   * it sits in a `node_modules` folder the import would search: hoisted in a
   * monorepo, or pulled in by another package (#3271). An alias this resolver
   * doesn't read (a bundler's `ui`, an import map's `helpers`) has no such
   * folder, so it keeps the project's. So does a package of the project's
   * own: one a `node_modules` entry links to (see isRegistryCopy), or a copy
   * of one (see projectPackageNames). Only a valid npm package name
   * qualifies, so `$lib/…`, `~/…`, `@/…` and `#…` keep the project's.
   */
  private isInstalledPackage(source: string, fromFile: string, observed?: ResolutionContext): boolean {
    const segments = source.split('/');
    const name = source.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]!;
    // Capitals only in a name npm accepted before it stopped, like `JSONStream`:
    // the folder listing below matches the spelling exactly.
    if (!isNpmPackageName(name)) return false;
    const normalized = fromFile.replace(/\\/g, '/');
    const fromDir = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
    this.observeDeclaredPackage(fromDir, name, observed);
    const scope = this.manifestScope(fromDir);
    if (scope.own.has(name) || (observed ?? this.context).getWorkspacePackages?.()?.byName.has(name)) return false;
    const key = `${fromDir}\0${name}`;
    const { location: packageLocation, from } = readInputMemo(this.input, this.installedPackages, key, () => ({
      location: this.input.derived('package-location', normalized, { packageName: name }), from: normalized,
    }));
    if (observed?.observeDependency) {
      observed.observeDependency(INPUT_OPERATION_POSTING_KIND, inputOperationKey({
        op: 'derived', name: 'package-location', path: path.posix.normalize(from), profile: 'resolver', packageName: name,
      }), packageLocation === null);
    }
    if (packageLocation === null) return false;
    // The cached answer also depends on the indexed directory and manifest population: each name
    // read posts whether the project's own names held it (inventoryKey). Every reader of the
    // memoized names posts it, not only the one that fills the memo (ruling 190).
    observed?.observeDependency?.('source-order', '');
    const own = this.projectPackageNames();
    for (const owned of packageLocation === '' ? [name] : [name, packageLocation]) {
      observed?.observeDependency?.(PACKAGE_INVENTORY_KIND, inventoryKey(owned, own.has(owned)), !own.has(owned));
    }
    return !own.has(name) && (packageLocation === '' || !own.has(packageLocation));
  }


  /**
   * The names of the project's own packages: the `name` of every package.json
   * at or above a directory the index holds files in, and every dependency
   * one of them takes from the project (`workspace:`, `file:`, `link:`,
   * `portal:`, which can install it under another name). An installed copy of
   * one stays the project's: an install that copies a sibling instead of
   * linking it (yarn's `file:`, npm's install-links), or a project that lives
   * inside a `node_modules` folder. Read only when a name would otherwise
   * count as installed.
   */
  private projectPackageNames(): Set<string> {
    if (this.ownPackageNames) return this.ownPackageNames;
    const names = new Set<string>();
    const dirs = new Set<string>();
    for (const file of this.knownFiles ?? this.queries.getAllFilePaths()) {
      let dir = file.replace(/\\/g, '/');
      do {
        dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
        if (dirs.has(dir)) break;
        dirs.add(dir);
      } while (dir !== '');
    }
    for (const dir of dirs) {
      // Read directly: a sweep of every directory would push source text out of the read cache.
      const text = unownedInputReads(this.input, () => readInputText(this.input, path.join(dir, 'package.json')));
      for (const name of inventoryNames(text)) names.add(name);
    }
    this.ownPackageNames = names;
    return names;
  }

  /**
   * The names one scope manifest gives (see manifestNames). Read past the observed context:
   * a reader posts what the manifest says of its name (observeDeclaredPackage), not the text.
   */
  private scopeManifestNames(file: string): ManifestNames {
    return readInputMemo(this.input, this.manifestFileNames, file, () => manifestNames(file, readInputText(this.input, file)));
  }

  /**
   * Post what each scope manifest of `dir` and the folders above it says of `name`
   * (declaredPackageKey): the reader's answer changes only when one of those classes
   * does. Posted on every call, also when manifestScope answers from its memo.
   */
  private observeDeclaredPackage(dir: string, name: string, observed?: ResolutionContext): void {
    if (!observed?.observeDependency) return;
    for (let at = dir; ; at = at.includes('/') ? at.slice(0, at.lastIndexOf('/')) : '') {
      for (const manifest of SCOPE_MANIFESTS) {
        const file = at ? `${at}/${manifest}` : manifest;
        const declared = declaredClass(this.scopeManifestNames(file), name);
        observed.observeDependency(DECLARED_PACKAGE_KIND, declaredPackageKey(file, name, declared), declared === null);
      }
      if (!at) break;
    }
  }

  private manifestScope(dir: string): { own: Set<string>; deps: Set<string> } {
    return readInputMemo(this.input, this.manifestScopes, dir, () => {
      const parent = dir === '' ? null : this.manifestScope(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '');
      const scope = { own: new Set(parent?.own), deps: new Set(parent?.deps) };
      for (const manifest of SCOPE_MANIFESTS) {
        const names = this.scopeManifestNames(dir ? `${dir}/${manifest}` : manifest);
        for (const name of names.own) scope.own.add(name);
        for (const name of names.deps) scope.deps.add(name);
      }
      return scope;
    });
  }

  /** The one supertype-kind node a TypeScript value shares its name and file with. */
  /**
   * The value a file declares beside a type of the same name — `export
   * function Ok()` beside `export interface Ok`, a class merged with an
   * interface — which a call or `new` written with the name reaches. The
   * first by position; null when the file declares none.
   */
  private sameNamedValueOfType(type: Node): Node | null {
    return nodesNamed(this.context, type.filePath, type.name)
      .filter((n) => n.name === type.name && TYPE_COMPANION_VALUE_KINDS.has(n.kind))
      .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn)[0] ?? null;
  }

  private sameNamedTypeOfValue(value: Node): Node | null {
    if (value.kind !== 'constant' && value.kind !== 'variable') return null;
    if (value.language !== 'typescript' && value.language !== 'tsx') return null;
    const types = nodesNamed(this.context, value.filePath, value.name)
      .filter((n) => n.name === value.name && isSupertypeTarget(n));
    return types.length === 1 ? types[0]! : null;
  }

  private gateLanguage(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result) return result;
    return gateLanguageMatch(result, ref, this.context);
  }

  /**
   * Framework calls carry bridge evidence (RN/Expo JS → native). Other
   * framework results obey the same code-family boundary as name matches;
   * markup/config transitions remain open.
   */
  private gateFrameworkLanguage(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result) return result;
    if (ref.referenceKind === 'calls') return result;
    const tgt = this.getLanguageFromNodeId(result.targetNodeId);
    // Package imports cannot target prose found by a framework's name lookup.
    if (ref.referenceKind === 'imports' && (tgt as string) === 'markdown' && (ref.language as string) !== 'markdown') return null;
    if (tgt && ref.language && crossesCodeBoundary(tgt, ref.language)) return null;
    return result;
  }
}

/**
 * Whether a CFML `imports` name is the path of a template an include names
 * (`formlistshared.cfm`, `../shared/helpers.cfm`, `/app/x.cfm`), not a
 * cfscript `import com.foo.Bar;` or `import "java:…";` (#2651).
 */
function isCfmlTemplatePath(name: string): boolean {
  return !name.includes(':') && (name.includes('/') || name.includes('\\') || /\.(?:cfml?|cfc|cfs)$/i.test(name.trim()));
}

/** The project-relative directory holding `p` ('' for the project root). */
function goDirOf(p: string): string {
  const dir = path.posix.dirname(p.replace(/\\/g, '/'));
  return dir === '.' || dir === '/' ? '' : dir;
}

/**
 * The routes a sync added, removed or renamed: `before` is every route node
 * before the sync changed a file, `after` every one after its post-extract
 * pass, and a route whose file and path are on one side only changed. A route
 * renamed in place — the same node under a new path — is in the result twice,
 * as its old self and its new one.
 */
export function changedRoutes(before: readonly Node[], after: readonly Node[]): Node[] {
  const key = (route: Node): string => `${route.filePath}\0${route.name}`;
  const beforeKeys = new Set(before.map(key));
  const afterKeys = new Set(after.map(key));
  return [...before.filter((route) => !afterKeys.has(key(route))), ...after.filter((route) => !beforeKeys.has(key(route)))];
}

/**
 * Create a reference resolver instance
 */
export function createResolver(projectRoot: string, queries: QueryBuilder): ReferenceResolver {
  const resolver = new ReferenceResolver(projectRoot, queries);
  resolver.initialize();
  return resolver;
}
