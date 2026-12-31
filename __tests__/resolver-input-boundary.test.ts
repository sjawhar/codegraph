import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/;
const INPUT_READER = 'src/resolution/input-reader.ts';
const NATIVE_LOADER = 'src/extraction/kernel/loader.ts';

// Shared checkout lifecycle code calls the public engine entry to open or build
// an index. Its protocol server and query dependencies sit outside this scan.
const lifecycleImports: Record<string, true> = {
  'src/shared/build.ts': true,
  'src/shared/replay.ts': true,
  'src/shared/replay-dependency-patch.ts': true,
};

// These bindings do installation, host sizing, diagnostics, ordinary checkout indexing,
// or standalone configuration. Each allowance applies to the named operation and owner.
const filesystemOperations: Record<string, Record<string, readonly string[]>> = {
  'src/compile-cache.ts': { '': ['existsSync'] },
  'src/db/index.ts': {
    'DatabaseConnection.initialize': ['existsSync', 'mkdirSync'],
    'DatabaseConnection.initializeOn': ['readFileSync'],
    'DatabaseConnection.open': ['existsSync'],
    'DatabaseConnection.endBulkParseLoad': ['readFileSync'],
    'DatabaseConnection.endBulkRefLoad': ['readFileSync'],
    'DatabaseConnection.endBulkEdgeLoad': ['readFileSync'],
    'DatabaseConnection.createSynthesisSiteIndex': ['readFileSync'],
    'DatabaseConnection.missingBulkSecondaryIndexDdls': ['readFileSync'],
    'DatabaseConnection.recreateFtsTriggers': ['readFileSync'],
    'DatabaseConnection.getSize': ['statSync'],
    'DatabaseConnection.getWalSizeBytes': ['statSync'],
    'DatabaseConnection.getDbFileSizeBytes': ['statSync'],
    removeDatabaseFiles: ['rmSync'],
  },
  'src/directory.ts': {
    codeGraphDirNameFor: ['statSync', 'existsSync'],
    isInitialized: ['statSync', 'existsSync'],
    hasSchemalessDb: ['statSync'],
    hasForeignDbFile: ['statSync'],
    unsafeIndexRootReason: ['realpathSync'],
    statInode: ['statSync'],
    canonicalProjectRoot: ['realpathSync'],
    isSameIndexRoot: ['realpathSync'],
    looksLikeProjectRoot: ['existsSync'],
    findIndexedSubprojectRoots: ['readdirSync'],
    eligibleForSubprojectScan: ['existsSync'],
    resolveServerRoot: ['existsSync'],
    ensureGitignore: ['readRegularFileSync', 'writeRegularFileSync'],
    makeGitignoreLocalOnly: ['readRegularFileSync', 'writeRegularFileSync'],
    createDirectory: ['mkdirSync'],
    removeDirectory: ['existsSync', 'lstatSync', 'unlinkSync', 'rmSync'],
    listDirectoryContents: ['existsSync', 'readdirSync'],
    getDirectorySize: ['existsSync', 'readdirSync', 'statSync'],
    ensureSubdirectory: ['existsSync', 'mkdirSync'],
    validateDirectory: ['existsSync', 'statSync'],
  },
  'src/extraction/grammars.ts': {
    isShopifyThemeMarkerFile: ['statSync'],
    createShopifyJsonClassifier: ['statSync'],
    isShopifyLiquidJson: ['existsSync'],
    readGrammarWasmBytes: ['readFile'],
  },
  'src/extraction/index.ts': {
    readSourceOrStamp: ['statSync', 'readBoundedSourceSync'],
    readGitignorePatterns: ['readRegularFileSync'],
    resolveGitDir: ['statSync', 'readFileSync'],
    sparseCheckoutStamp: ['existsSync', 'readRegularFileSync'],
    readGitExcludeExtraPatterns: ['existsSync'],
    buildDefaultIgnore: ['existsSync'],
    walkRealpath: ['realpathSync'],
    probeSyncFile: ['statSync'],
    collectIncludedFiles: ['readdirSync', 'statSync', 'realpathSync'],
    classifyGitDir: ['statSync'],
    gitFileNamesWorktree: ['readFileSync'],
    'LinkedWorktreeProbe.isLinkedWorktree': ['statSync'],
    findNestedGitRepos: ['readdirSync'],
    'GitScanOmissions.probeDirectory': ['lstatSync', 'accessSync', 'constants', 'opendirSync'],
    collectGitFiles: ['existsSync'],
    gitRepoPrefix: ['existsSync'],
    getGitVisibleFiles: ['existsSync'],
    scanDirectoryWalk: ['existsSync', 'realpathSync', 'readdirSync', 'statSync'],
    'ExtractionOrchestrator.scopedSyncMatcher': ['statSync'],
    'ExtractionOrchestrator.buildDetectionContext': ['validatePathWithinRoot'],
    'ExtractionOrchestrator.indexAll': ['existsSync', 'validatePathWithinRoot', 'readBoundedSource', 'stat'],
    'ExtractionOrchestrator.indexFile': ['validatePathWithinRoot', 'readBoundedSource', 'closeSync', 'openSync', 'constants'],
    'ExtractionOrchestrator.indexFileWithContent': ['validatePathWithinRoot'],
    'ExtractionOrchestrator.canRebindCaller': ['openSync', 'constants', 'fstatSync', 'closeSync'],
    'ExtractionOrchestrator.sync': ['closeSync', 'openSync', 'constants', 'existsSync', 'statSync'],
    'ExtractionOrchestrator.includedFileChanges': ['statSync', 'existsSync'],
    'ExtractionOrchestrator.getChangedFiles': ['existsSync'],
  },
  'src/extraction/parse-trace.ts': { traceParse: ['appendFileSync'] },
  [NATIVE_LOADER]: { getKernel: ['existsSync'] },
  'src/file-limits.ts': {
    readSourceText: ['openSync', 'constants', 'fstatSync', 'readFileSync', 'closeSync'],
    readRegularFileSync: ['openSync', 'constants', 'fstatSync', 'readSync', 'readFileSync', 'closeSync'],
    writeRegularFileSync: ['openSync', 'constants', 'fstatSync', 'ftruncateSync', 'writeFileSync', 'closeSync'],
    readBoundedSource: ['stat', 'open'],
    readBoundedSourceSync: ['statSync', 'openSync', 'fstatSync', 'readSync', 'closeSync'],
  },
  'src/mcp/version.ts': { readPackageVersion: ['readFileSync'] },
  'src/project-config.ts': {
    parseConfig: ['readRegularFileSync'],
    loadParsedConfig: ['statSync'],
    addIncludeIgnoredPatterns: ['readRegularFileSync', 'writeRegularFileSync'],
  },
  'src/resolution/go-module.ts': { loadGoModule: ['readRegularFileSync'] },
  'src/resolution/kernel-route.ts': { flushKernelRouteCounts: ['appendFileSync'] },
  'src/resolution/memory-budget.ts': { readCgroupBytes: ['readFileSync'], readInactiveFile: ['readFileSync'] },
  'src/resolution/resolver-pool.ts': { 'ResolverPool.tryCreate': ['existsSync', 'statSync'] },
  'src/search/query-utils.ts': { deriveProjectNameTokens: ['readRegularFileSync'] },
  'src/shared/config.ts': { readSharedConfig: ['readFileSync'], sharedCheckout: ['realpathSync'] },
  'src/shared/files.ts': {
    ownedEntry: ['lstatSync'],
    ownedDirectory: ['mkdirSync'],
    holdLock: ['constants', 'openSync', 'fstatSync', 'closeSync'],
    fsyncPath: ['openSync', 'fsyncSync', 'closeSync'],
    atomicWrite: ['writeFileSync', 'renameSync', 'rmSync'],
  },
  'src/shared/go-overlay-patch-proof.ts': {
    patchBaseFileIdentity: ['statSync'],
    sealGoOverlayPatchProof: ['lstatSync', 'readBoundedSourceSync'],
  },
  'src/shared/phases.ts': {
    startSharedPhase: ['appendFileSync'],
    reportVerificationWindow: ['appendFileSync'],
    observeSharedPhases: ['statSync'],
  },
  'src/shared/replay-dependency-patch.ts': {
    tryDependencyPatch: ['mkdtempSync', 'unlinkSync', 'statSync', 'closeSync', 'openSync'],
  },
  'src/shared/replay-patch-phases.ts': { observePatchedPhases: ['closeSync', 'openSync', 'rmSync'] },
  'src/shared/replay-patch.ts': {
    tryPatchOverlay: ['lstatSync', 'readBoundedSourceSync', 'mkdtempSync', 'copyFileSync', 'constants', 'rmSync'],
  },
  'src/shared/replay.ts': { buildReplayOverlay: ['mkdtempSync', 'unlinkSync', 'rmSync'] },
  'src/shared/snapshot.ts': {
    verifySourceReads: ['lstatSync', 'readlinkSync'],
    readSnapshot: ['existsSync'],
    hashEntry: ['lstatSync', 'readlinkSync', 'realpathSync', 'openSync', 'constants', 'fstatSync', 'readSync', 'closeSync'],
  },
  'src/shared/store.ts': {
    newest: ['readFileSync'],
    readManifestFile: ['readFileSync'],
    readRefusalMarker: ['readFileSync'],
    clearRefusalMarker: ['unlinkSync'],
  },
  'src/shared/witnesses.ts': {
    prepareInputRecording: ['writeFileSync'],
    openInputRecording: ['readFileSync', 'openSync', 'constants', 'writeFileSync', 'closeSync'],
    readInputRecording: ['readFileSync'],
    'ReplayInputChecks.probe': ['existsSync', 'writeFileSync'],
  },
  'src/sync/watch-policy.ts': { detectWsl: ['readFileSync'] },
  'src/utils.ts': {
    validatePathWithinRoot: ['realpathSync'],
    nativeRealPath: ['realpathSync'],
    validateProjectPath: ['statSync'],
    releaseOwnedFileSync: ['unlinkSync'],
    linkLockFile: ['lstatSync', 'openSync', 'fstatSync', 'writeFileSync', 'closeSync', 'linkSync'],
    'FileLock.tryAcquire': ['unlinkSync'],
    'FileLock.create': ['writeFileSync', 'linkSync', 'unlinkSync'],
    'FileLock.readHolder': ['readRegularFileSync', 'statSync'],
    'FileLock.release': ['readRegularFileSync', 'unlinkSync'],
    'FileLock.releaseTaggedGuard': ['readRegularFileSync', 'unlinkSync'],
    readFileInChunks: ['import:fs'],
  },
};

// These shared modules also export pure helpers. Inspect uses of their disk operations.
const filesystemExports: Record<string, readonly string[]> = {
  'src/file-limits.ts': Object.keys(filesystemOperations['src/file-limits.ts']!),
  'src/utils.ts': ['validatePathWithinRoot', 'validateProjectPath', 'readFileInChunks'],
};

function withinOperation(node: ts.Node, allowed: (owner: string) => boolean): boolean {
  let inFunction = false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) inFunction = true;
    if (ts.isFunctionDeclaration(parent) && ts.isSourceFile(parent.parent) && parent.name &&
      allowed(parent.name.text)) return true;
    if ((ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && ts.isIdentifier(parent.name) &&
      ts.isClassDeclaration(parent.parent) && ts.isSourceFile(parent.parent.parent) && parent.parent.name &&
      allowed(`${parent.parent.name.text}.${parent.name.text}`)) return true;
  }
  return !inFunction && allowed('');
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
    node = node.expression;
  }
  return node;
}

function memberName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return undefined;
}

const compilerOptions: ts.CompilerOptions = {
  allowJs: true,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  noLib: true,
  noResolve: true,
  types: [],
};

function inspectSource(file: string, source: ts.SourceFile, localDependency: (name: string) => string | undefined): number[] {
  const lines = new Set<number>();
  const bindings = new Map<string, {
    declaration: ts.Node;
    operation?: string;
    restricted?: readonly string[];
  }>();
  const requireFactories = new Map<string, ts.ImportSpecifier>();

  // Bind only this file, so nested constants and shadowed `require` parameters resolve in their own scopes.
  let checker: ts.TypeChecker | undefined;
  function symbol(identifier: ts.Identifier): ts.Symbol | undefined {
    if (!checker) {
      const host = ts.createCompilerHost(compilerOptions);
      host.getSourceFile = name => name === source.fileName ? source : undefined;
      checker = ts.createProgram([source.fileName], compilerOptions, host).getTypeChecker();
    }
    if (ts.isShorthandPropertyAssignment(identifier.parent)) {
      return checker.getShorthandAssignmentValueSymbol(identifier.parent);
    }
    return checker.getSymbolAtLocation(identifier);
  }

  function staticString(expr: ts.Expression, seen = new Set<ts.Node>()): string | undefined {
    const node = unwrap(expr);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticString(node.left, seen);
      const right = staticString(node.right, seen);
      return left !== undefined && right !== undefined ? left + right : undefined;
    }
    if (!ts.isIdentifier(node)) return undefined;
    const declaration = symbol(node)?.valueDeclaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
      !(declaration.parent.flags & ts.NodeFlags.Const) || seen.has(declaration)) return undefined;
    seen.add(declaration);
    const result = staticString(declaration.initializer, seen);
    seen.delete(declaration);
    return result;
  }

  function fromCreateRequire(node: ts.Expression): boolean {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return false;
    const factory = requireFactories.get(node.expression.text);
    return !!factory && !!symbol(node.expression)?.declarations?.includes(factory);
  }

  function isModuleLoad(expr: ts.Expression): boolean {
    const callee = unwrap(expr);
    if (callee.kind === ts.SyntaxKind.ImportKeyword || fromCreateRequire(callee)) return true;
    if (ts.isIdentifier(callee)) {
      if (callee.text === 'require' && !symbol(callee)?.declarations?.length) return true;
      if (requireFactories.size === 0) return false;
      const declared = symbol(callee)?.valueDeclaration;
      return !!declared && ts.isVariableDeclaration(declared) && !!declared.initializer &&
        fromCreateRequire(unwrap(declared.initializer));
    }
    return (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
      memberName(callee) === 'require' && ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'module' && !symbol(callee.expression)?.declarations?.length;
  }

  function report(node: ts.Node): void {
    lines.add(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
  }

  function approved(node: ts.Node, operation: string): boolean {
    return withinOperation(node, owner => {
      const operations = filesystemOperations[file]?.[owner];
      return Array.isArray(operations) && operations.includes(operation);
    });
  }

  function inspectImport(node: ts.ImportDeclaration): void {
    const clause = node.importClause;
    if (clause?.isTypeOnly || !ts.isStringLiteralLike(node.moduleSpecifier)) return;
    const named = clause?.namedBindings;
    const imports = named && ts.isNamedImports(named) ? named.elements.filter(element => !element.isTypeOnly) : [];
    if (!clause?.name && named && ts.isNamedImports(named) && named.elements.length > 0 && imports.length === 0) return;

    const specifier = node.moduleSpecifier.text;
    if (/^(?:node:)?module$/.test(specifier)) {
      for (const entry of imports) {
        if ((entry.propertyName ?? entry.name).text === 'createRequire') requireFactories.set(entry.name.text, entry);
      }
    }
    const local = localDependency(specifier);
    const direct = FS_MODULE.test(specifier);
    const restricted = local ? filesystemExports[local] : undefined;
    if (file === INPUT_READER || (!direct && !restricted)) return;
    const hasBinding = clause?.name || (named && ts.isNamespaceImport(named)) || imports.length > 0;
    if (direct && (!hasBinding || !filesystemOperations[file])) {
      report(node.moduleSpecifier);
      return;
    }
    if (clause?.name) bindings.set(clause.name.text, { declaration: clause, restricted });
    if (named && ts.isNamespaceImport(named)) bindings.set(named.name.text, { declaration: named, restricted });
    for (const entry of imports) {
      const operation = (entry.propertyName ?? entry.name).text;
      if (direct || restricted?.includes(operation)) {
        bindings.set(entry.name.text, { declaration: entry, operation });
      }
    }
  }

  // Collect bindings before visiting uses, including uses before an import declaration.
  source.forEachChild(node => {
    if (ts.isImportDeclaration(node)) inspectImport(node);
  });

  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) return;
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined;
      if (named?.length && named.every(entry => entry.isTypeOnly)) return;
      const specifier = node.moduleSpecifier.text;
      const local = localDependency(specifier);
      const restricted = local ? filesystemExports[local] : undefined;
      if (FS_MODULE.test(specifier) || (restricted && (!named ||
        named.some(entry => !entry.isTypeOnly && restricted.includes((entry.propertyName ?? entry.name).text))))) {
        report(node.moduleSpecifier);
      }
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      inspectLoad(node.moduleReference.expression, node);
    } else if (ts.isCallExpression(node) && isModuleLoad(node.expression)) {
      inspectLoad(node.arguments[0], node);
    } else if (ts.isIdentifier(node)) {
      const binding = bindings.get(node.text);
      if (binding && symbol(node)?.declarations?.includes(binding.declaration)) {
        const parent = node.parent;
        const member = (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
          parent.expression === node ? memberName(parent) : undefined;
        const operation = binding.operation ?? member;
        if ((!binding.restricted || operation === undefined || binding.restricted.includes(operation)) &&
          (operation === undefined || !approved(node, operation))) report(node);
      }
    }
    ts.forEachChild(node, visit);
  }

  function inspectLoad(argument: ts.Expression | undefined, load: ts.Node): void {
    const specifier = argument && staticString(argument);
    if (specifier === undefined) {
      // The installed kernel addon path comes from getKernel's candidate list.
      if (file === NATIVE_LOADER && ts.isCallExpression(load) && ts.isIdentifier(load.expression) && load.expression.text === 'req' &&
        argument && ts.isIdentifier(argument) && argument.text === 'candidate' &&
        withinOperation(load, owner => owner === 'getKernel')) return;
      report(argument ?? load);
    } else if (FS_MODULE.test(specifier)) {
      if (file !== INPUT_READER && !(argument && ts.isStringLiteralLike(argument) && approved(load, `import:${specifier}`))) {
        report(argument ?? load);
      }
    } else {
      const local = localDependency(specifier);
      if (local && filesystemExports[local]) report(argument ?? load);
    }
  }

  visit(source);
  return [...lines].sort((a, b) => a - b);
}

const root = path.join(__dirname, '..');

function sourceFiles(project: string, folder: string): string[] {
  return fs.readdirSync(path.join(project, folder), { withFileTypes: true }).flatMap(entry => {
    const file = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(project, file);
    return entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) ? [file] : [];
  });
}

interface BoundaryScan {
  files: string[];
  violations: string[];
}

function scanBoundary(project: string): BoundaryScan {
  const pending = [...sourceFiles(project, 'src/resolution'), ...sourceFiles(project, 'src/extraction')];
  const scanned = new Map<string, number[]>();
  const cache = ts.createModuleResolutionCache(project, ts.createCompilerHost(compilerOptions).getCanonicalFileName, compilerOptions);
  for (const file of pending) {
    if (scanned.has(file)) continue;
    const absolute = path.join(project, file).split(path.sep).join('/');
    const source = ts.createSourceFile(absolute, fs.readFileSync(absolute, 'utf8'), ts.ScriptTarget.Latest, true);
    if (source.isDeclarationFile) continue;

    const lines = inspectSource(file, source, specifier => {
      if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return undefined;
      const resolved = ts.resolveModuleName(specifier, absolute, compilerOptions, ts.sys, cache).resolvedModule;
      if (!resolved) return undefined;
      const local = path.relative(project, resolved.resolvedFileName).split(path.sep).join('/');
      if (local === 'src/index.ts' && Object.hasOwn(lifecycleImports, file)) return undefined;
      if (!local.startsWith('src/')) return undefined;
      if (!scanned.has(local)) pending.push(local);
      return local;
    });
    scanned.set(file, lines);
  }
  const files = [...scanned.keys()].sort();
  return { files, violations: files.flatMap(file => scanned.get(file)!.map(line => `${file}:${line}`)) };
}

function scanFixture(files: Record<string, readonly string[]>): BoundaryScan {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'resolver-input-boundary-'));
  try {
    fs.mkdirSync(path.join(fixture, 'src', 'resolution'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'src', 'extraction'), { recursive: true });
    for (const [file, lines] of Object.entries(files)) {
      const output = path.join(fixture, file);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, lines.join('\n'));
    }
    return scanBoundary(fixture);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

describe('resolution input boundary', () => {
  it('reports literal filesystem loads and re-exports at their source lines', () => {
    const file = 'src/resolution/literal-loads.ts';
    expect(scanFixture({
      [file]: [
        "import { statSync } from 'fs';",
        "const fs = require('node:fs');",
        "const pending = import('fs/promises');",
        "import fsp = require('node:fs/promises');",
        "import notFs from 'safe-fs';",
        "export { readFileSync } from 'node:fs';",
      ],
    }).violations).toEqual([`${file}:1`, `${file}:2`, `${file}:3`, `${file}:4`, `${file}:6`]);
  });

  it('reports constant filesystem module loads and accepts constants naming other modules', () => {
    const file = 'src/resolution/constant-loads.ts';
    expect(scanFixture({
      [file]: [
        "const moduleName = 'node:fs' as const;",
        'const alias = (moduleName);',
        "export const read = (file: string) => require(alias).readFileSync(file, 'utf8');",
        'export const stat = (file: string) => import(moduleName).then(fs => fs.statSync(file));',
        "export const promises = () => module.require('node:' + ('fs/promises' as const));",
        "const promiseModule = 'fs/promises' as const;",
        "export const readAsync = () => module['require'](promiseModule);",
        "const safeName = 'node:path' as const;",
        'export const lazyPath = () => import(safeName);',
        "export function localPath() { const moduleName = 'node:path'; return require(moduleName); }",
      ],
    }).violations).toEqual([`${file}:3`, `${file}:4`, `${file}:5`, `${file}:7`]);
  });

  it('reports runtime module names and accepts literal lazy loads and shadowed loaders', () => {
    const file = 'src/extraction/dynamic-loads.ts';
    expect(scanFixture({
      [file]: [
        "import { createRequire as makeRequire } from 'node:module';",
        'const fromHere = makeRequire(__filename);',
        'export const a = (name: string) => require(name);',
        'export const b = (name: string) => import(name);',
        'export const c = (name: string) => module.require(name);',
        'export const d = (name: string) => fromHere(name);',
        "export const lazy = () => import('node:path');",
        'export const use = (require: (value: string) => unknown, name: string) => require(name);',
      ],
    }).violations).toEqual([`${file}:3`, `${file}:4`, `${file}:5`, `${file}:6`]);
  });

  it('follows resolver and detector dependencies outside their directories', () => {
    expect(scanFixture({
      'src/resolution/consumer.ts': ["export { read, good } from '../helpers/bridge.js';"],
      'src/extraction/detector.ts': ["export const load = () => import('../helpers/detect.js');"],
      'src/helpers/bridge.ts': ["export { read } from './reader';", "export { good } from './good';"],
      'src/helpers/reader/index.ts': [
        '// The resolver reaches this file through a re-export.',
        "import { readFileSync } from 'node:fs';",
        "export const read = (file: string) => readFileSync(file, 'utf8');",
      ],
      'src/helpers/detect.js': [
        "const specifier = './probe';",
        'exports.probe = () => require(specifier);',
      ],
      'src/helpers/probe.ts': [
        "import { existsSync } from 'node:fs';",
        'export const probe = (file: string) => existsSync(file);',
      ],
      'src/helpers/good.ts': [
        "import type { Unrelated } from './unrelated';",
        'export const good = (input: Unrelated, file: string) => input.readText(file);',
      ],
      'src/helpers/unrelated.ts': [
        "export { readFileSync } from 'node:fs';",
        'export type Unrelated = { readText(file: string): string };',
      ],
    }).violations).toEqual(['src/helpers/probe.ts:1', 'src/helpers/reader/index.ts:2']);
  });

  it('limits mixed-module filesystem imports to reviewed operations', () => {
    expect(scanFixture({
      'src/extraction/index.ts': [
        "import * as disk from 'fs';",
        "import { loadWebRoot } from '../project-config';",
        'function readSourceOrStamp(file: string) { return disk.statSync(file).size; }',
        'export function detect(file: string) { return loadWebRoot(file) ?? disk.readFileSync(file); }',
      ],
      'src/project-config.ts': [
        "import * as disk from 'fs';",
        'function loadParsedConfig(file: string) {',
        '  const stamp = disk.statSync(file).mtimeMs;',
        '  return stamp || Number(disk.readFileSync(file));',
        '}',
        'export function loadWebRoot(file: string) { return disk.statSync(file).isDirectory(); }',
      ],
      'src/resolution/kernel-route.ts': [
        "import * as disk from 'fs';",
        'export function flushKernelRouteCounts(file: string) {',
        "  disk.appendFileSync(file, 'counts');",
        '  return disk.readFileSync(file);',
        '}',
      ],
    }).violations).toEqual([
      'src/extraction/index.ts:4',
      'src/project-config.ts:4',
      'src/project-config.ts:6',
      'src/resolution/kernel-route.ts:4',
    ]);
  });

  it('reports delegated use of a low-level disk helper outside InputReader', () => {
    expect(scanFixture({
      'src/resolution/consumer.ts': ["export { read } from '../helpers/read';"],
      [INPUT_READER]: [
        "import { readRegularFileSync } from '../file-limits';",
        "export const readText = (file: string) => readRegularFileSync(file, 'utf8');",
      ],
      'src/file-limits.ts': [
        "import * as fs from 'fs';",
        'export function readRegularFileSync(file: string, encoding: BufferEncoding) {',
        '  return fs.readFileSync(file, encoding);',
        '}',
      ],
      'src/helpers/read.ts': [
        "import { readRegularFileSync as raw } from '../file-limits';",
        "export const read = (file: string) => raw(file, 'utf8');",
      ],
    }).violations).toEqual(['src/helpers/read.ts:2']);
  });

  it('only accepts the kernel addon loader at its installed-candidate call', () => {
    expect(scanFixture({
      [NATIVE_LOADER]: [
        "import { createRequire } from 'module';",
        'export function getKernel(candidates: string[]) {',
        '  const req = createRequire(__filename);',
        '  for (const candidate of candidates) return req(candidate);',
        '}',
        'export function loadFromCaller(name: string) {',
        '  const req = createRequire(__filename);',
        '  return req(name);',
        '}',
      ],
    }).violations).toEqual([`${NATIVE_LOADER}:8`]);
  });

  it('routes filesystem reads in resolution and detection through the reviewed boundaries', () => {
    const { files, violations } = scanBoundary(root);
    expect(files).toContain('src/resolution/resolver-worker.ts');
    expect(files).toContain('src/extraction/parse-worker.ts');
    expect(files).toContain('src/project-config.ts');
    expect(violations).toEqual([]);
  });
});
