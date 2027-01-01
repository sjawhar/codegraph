/**
 * Resolution and framework detection read the project only through an input
 * reader (src/resolution/input-reader.ts), so a recorder sees every answer
 * they read. This test scans every file they load, and each file those load,
 * for the other ways to reach the disk or load code: an `fs` call, a disk
 * helper, a call of another module's exported function that reads the disk,
 * any module load but an import of a literal name, and a new input reader.
 * Each must be listed below with the reason it is allowed, and each listed
 * entry must still be found, so the list cannot outlive the code.
 */

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanBoundary, scanFixture, type AllowList, type BoundaryPolicy } from './resolver-input-scan';

const READER = 'The input reader: each method makes the one call it is named after.';
const HELPER = 'The disk helper itself. A scanned file that calls it is listed as a read of its own.';
const STAMP = 'Standalone sync stamp, not a resolver answer.';
const STAGED = 'Source bytes extraction already read through its own descriptor, handed to resolution in the same sync, and the stat that checks the file still matches them.';
const INDEXING = 'Indexing the checkout: the scan, git listings and the reads extraction parses. Not resolution or framework detection.';
const INDEX_FOLDER = 'The .codegraph folder and the index root\'s bookkeeping, not project input.';
const OWN_FILES = 'CodeGraph\'s own files (the native addon, grammar wasm, the compile cache), not project input.';
const WORKER_SIZING = 'The resolver worker script, and the index database\'s size to size the workers. Not project input.';
const CONFIG = 'codegraph.json for every caller but resolution: scanning\'s extensions and patterns, and the PHP web-root sync stamps. Resolution passes its reader to loadWebRoot; both use the one cache, by the same key.';
const WRITE = 'A codegraph.json edit the init command asks for.';
const DIAGNOSTICS = 'Written only when CODEGRAPH_KERNEL_RESOLVE_STATS names a file.';
const HOST = 'Host facts (cgroup memory limits, WSL), not project input.';
const SEARCH = 'The project\'s name for search ranking, not resolution.';
const LOCKS = 'Index lock files.';
const PROJECT_PATH = 'Checks of the project root a command names, and of the index root against sensitive folders.';
const UNCALLED = 'A chunked file read no scanned file calls; a call would be listed as a read of its caller.';

/** The same reason for each of `operations`. */
function reasons(reason: string, ...operations: string[]): Record<string, string> {
  return Object.fromEntries(operations.map((operation) => [operation, reason]));
}

const filesystem: AllowList = {
  'src/compile-cache.ts': {
    '': reasons(OWN_FILES, 'existsSync'),
  },
  'src/directory.ts': {
    'codeGraphDirNameFor': reasons(INDEX_FOLDER, 'existsSync', 'statSync'),
    'isInitialized': reasons(INDEX_FOLDER, 'existsSync', 'statSync'),
    'hasSchemalessDb': reasons(INDEX_FOLDER, 'statSync'),
    'hasForeignDbFile': reasons(INDEX_FOLDER, 'statSync'),
    'unsafeIndexRootReason': reasons(INDEX_FOLDER, 'realpathSync'),
    'statInode': reasons(INDEX_FOLDER, 'statSync'),
    'canonicalProjectRoot': reasons(INDEX_FOLDER, 'realpathSync'),
    'isSameIndexRoot': reasons(INDEX_FOLDER, 'realpathSync'),
    'looksLikeProjectRoot': reasons(INDEX_FOLDER, 'existsSync'),
    'findIndexedSubprojectRoots': reasons(INDEX_FOLDER, 'readdirSync'),
    'eligibleForSubprojectScan': reasons(INDEX_FOLDER, 'existsSync'),
    'resolveServerRoot': reasons(INDEX_FOLDER, 'existsSync'),
    'ensureGitignore': reasons(INDEX_FOLDER, 'lstatSync'),
    'createGitignoreExclusively': reasons(INDEX_FOLDER, 'closeSync', 'constants', 'openSync', 'writeFileSync'),
    'createGitignore': reasons(INDEX_FOLDER, 'fstatSync', 'linkSync', 'lstatSync', 'unlinkSync'),
    'updateGitignore': reasons(INDEX_FOLDER, 'closeSync', 'constants', 'fstatSync', 'ftruncateSync', 'lstatSync', 'openSync', 'readFileSync', 'writeFileSync'),
    'createDirectory': reasons(INDEX_FOLDER, 'mkdirSync'),
    'removeDirectory': reasons(INDEX_FOLDER, 'existsSync', 'lstatSync', 'rmSync', 'unlinkSync'),
    'listDirectoryContents': reasons(INDEX_FOLDER, 'existsSync', 'readdirSync'),
    'getDirectorySize': reasons(INDEX_FOLDER, 'existsSync', 'readdirSync', 'statSync'),
    'ensureSubdirectory': reasons(INDEX_FOLDER, 'existsSync', 'mkdirSync'),
    'validateDirectory': reasons(INDEX_FOLDER, 'existsSync', 'statSync'),
  },
  'src/extraction/grammars.ts': {
    'isShopifyThemeMarkerFile': reasons(INDEXING, 'statSync'),
    'createShopifyJsonClassifier': reasons(INDEXING, 'statSync'),
    'readGrammarWasmBytes': reasons(OWN_FILES, 'readFile'),
  },
  'src/extraction/index.ts': {
    'readSourceOrStamp': reasons(INDEXING, 'readBoundedSourceSync', 'statSync'),
    'diskSignature': reasons(STAMP, 'readdirSync', 'statSync'),
    'readGitignorePatterns': reasons(INDEXING, 'readRegularFileSync'),
    'resolveGitDir': reasons(INDEXING, 'readFileSync', 'statSync'),
    'sparseCheckoutStamp': reasons(INDEXING, 'existsSync', 'readRegularFileSync'),
    'readGitExcludeExtraPatterns': reasons(INDEXING, 'existsSync'),
    'buildDefaultIgnore': reasons(INDEXING, 'existsSync'),
    'walkRealpath': reasons(INDEXING, 'realpathSync'),
    'probeSyncFile': reasons(INDEXING, 'statSync'),
    'collectIncludedFiles': reasons(INDEXING, 'readdirSync', 'realpathSync', 'statSync'),
    'classifyGitDir': reasons(INDEXING, 'statSync'),
    'gitFileNamesWorktree': reasons(INDEXING, 'readFileSync'),
    'LinkedWorktreeProbe.isLinkedWorktree': reasons(INDEXING, 'statSync'),
    'findNestedGitRepos': reasons(INDEXING, 'readdirSync'),
    'GitScanOmissions.probeDirectory': reasons(INDEXING, 'accessSync', 'constants', 'lstatSync', 'opendirSync'),
    'collectGitFiles': reasons(INDEXING, 'existsSync'),
    'gitRepoPrefix': reasons(INDEXING, 'existsSync'),
    'getGitVisibleFiles': reasons(INDEXING, 'existsSync', 'manifestEvidence'),
    'scanDirectoryWalk': reasons(INDEXING, 'existsSync', 'readdirSync', 'realpathSync', 'statSync'),
    'ExtractionOrchestrator.scopedSyncMatcher': reasons(INDEXING, 'statSync'),
    'ExtractionOrchestrator.indexAll': reasons(INDEXING, 'existsSync', 'readBoundedSource', 'readGrammarWasmBytes', 'stat', 'validatePathWithinRoot'),
    'ExtractionOrchestrator.indexFile': reasons(INDEXING, 'closeSync', 'constants', 'openSync', 'readBoundedSource', 'validatePathWithinRoot'),
    'ExtractionOrchestrator.indexFileWithContent': reasons(INDEXING, 'validatePathWithinRoot'),
    'ExtractionOrchestrator.canRebindCaller': reasons(INDEXING, 'closeSync', 'constants', 'fstatSync', 'openSync'),
    'ExtractionOrchestrator.trackReindexedTemplates': reasons(INDEXING, 'createShopifyJsonClassifier'),
    'ExtractionOrchestrator.snapshotShopifyOwners': reasons(INDEXING, 'createShopifyJsonClassifier'),
    'ExtractionOrchestrator.sync': reasons(INDEXING, 'closeSync', 'constants', 'createShopifyJsonClassifier', 'existsSync', 'openSync', 'statSync'),
    'ExtractionOrchestrator.includedFileChanges': reasons(INDEXING, 'statSync'),
    'ExtractionOrchestrator.getChangedFiles': reasons(INDEXING, 'createShopifyJsonClassifier'),
  },
  'src/extraction/kernel/loader.ts': {
    'getKernel': reasons(OWN_FILES, 'existsSync'),
  },
  'src/file-limits.ts': {
    'readSourceText': reasons(HELPER, 'closeSync', 'constants', 'fstatSync', 'openSync', 'readFileSync'),
    'readRegularFileSync': reasons(HELPER, 'closeSync', 'constants', 'fstatSync', 'openSync', 'readFileSync', 'readSync'),
    'writeRegularFileSync': reasons(HELPER, 'closeSync', 'constants', 'fstatSync', 'ftruncateSync', 'openSync', 'writeFileSync'),
    'readBoundedSource': reasons(HELPER, 'open', 'stat'),
    'readBoundedSourceSync': reasons(HELPER, 'closeSync', 'fstatSync', 'openSync', 'readSync', 'statSync'),
  },
  'src/project-config.ts': {
    'DISK': reasons(CONFIG, 'readRegularFileSync', 'statSync'),
    'addIncludeIgnoredPatterns': reasons(WRITE, 'readRegularFileSync', 'writeRegularFileSync'),
  },
  'src/resolution/index.ts': {
    'moduleConfigEntry': reasons(STAMP, 'statSync'),
    'packageJsonMainOf': reasons(STAMP, 'readFileSync'),
    'cargoManifestDigestText': reasons(STAMP, 'readFileSync'),
    'ReferenceResolver.stageCallerSource': reasons(STAGED, 'readSync'),
    'ReferenceResolver.readStagedCallerSource': reasons(STAGED, 'statSync'),
  },
  'src/resolution/input-reader.ts': {
    'Reader.readFileSync': reasons(READER, 'readFileSync'),
    'Reader.readRegularFileSync': reasons(READER, 'readRegularFileSync'),
    'Reader.readSourceText': reasons(READER, 'readSourceText'),
    'Reader.readBoundedSourceSync': reasons(READER, 'readBoundedSourceSync'),
    'Reader.statSync': reasons(READER, 'statSync'),
    'Reader.existsSync': reasons(READER, 'existsSync'),
    'Reader.readdirSync': reasons(READER, 'readdirSync'),
    'Reader.realpathSync': reasons(READER, 'realpathSync'),
    'Reader.validatePathWithinRoot': reasons(READER, 'validatePathWithinRoot'),
  },
  'src/resolution/kernel-route.ts': {
    'flushKernelRouteCounts': reasons(DIAGNOSTICS, 'appendFileSync'),
  },
  'src/resolution/memory-budget.ts': {
    'readCgroupBytes': reasons(HOST, 'readFileSync'),
    'readInactiveFile': reasons(HOST, 'readFileSync'),
  },
  'src/resolution/resolver-pool.ts': {
    'ResolverPool.tryCreate': reasons(WORKER_SIZING, 'existsSync', 'statSync'),
  },
  'src/resolution/workspace-packages.ts': {
    'manifestEvidence': reasons(STAMP, 'existsSync'),
    'trustedManifestList': reasons(STAMP, 'readdirSync'),
  },
  'src/search/query-utils.ts': {
    'deriveProjectNameTokens': reasons(SEARCH, 'readRegularFileSync'),
  },
  'src/sync/watch-policy.ts': {
    'detectWsl': reasons(HOST, 'readFileSync'),
  },
  'src/utils.ts': {
    'validatePathWithinRoot': reasons(HELPER, 'realpathSync'),
    'nativeRealPath': reasons(PROJECT_PATH, 'realpathSync'),
    'validateProjectPath': reasons(PROJECT_PATH, 'statSync'),
    'releaseOwnedFileSync': reasons(LOCKS, 'unlinkSync'),
    'linkLockFile': reasons(LOCKS, 'closeSync', 'fstatSync', 'linkSync', 'lstatSync', 'openSync', 'writeFileSync'),
    'FileLock.tryAcquire': reasons(LOCKS, 'unlinkSync'),
    'FileLock.create': reasons(LOCKS, 'writeFileSync'),
    'FileLock.readHolder': reasons(LOCKS, 'readRegularFileSync', 'statSync'),
    'FileLock.release': reasons(LOCKS, 'readRegularFileSync'),
    'FileLock.releaseTaggedGuard': reasons(LOCKS, 'readRegularFileSync', 'unlinkSync'),
    'readFileInChunks': reasons(UNCALLED, 'import:fs'),
  },
};

const loaders: AllowList = {
  'src/compile-cache.ts': {
    '': { require: "node:module by its literal name, to turn on Node's compile cache before anything else loads." },
  },
  'src/db/node-sqlite.ts': {
    loadNodeSqlite: { require: 'node:sqlite by its literal name, loaded when first needed so a Node without it gets a clear error.' },
  },
  'src/extraction/grammars.ts': {
    resolveWasmPath: { require: 'require.resolve of a grammar wasm in the tree-sitter-wasms package: a path, not a load.' },
  },
  'src/extraction/kernel/loader.ts': {
    getKernel: { createRequire: 'The native addon, loaded from its installed candidate paths.' },
  },
  'src/extraction/lazy-frameworks.ts': {
    frameworks: { require: 'The framework resolvers by their literal path, loaded on first use (see lazy-engine.test.ts).' },
  },
  'src/resolution/workspace-packages.ts': {
    readOhpmMain: { require: 'jsonc-parser by its literal name, loaded when an ohpm manifest is parsed.' },
    readOhpmFileDeps: { require: 'jsonc-parser by its literal name, loaded when an ohpm manifest is parsed.' },
  },
  'src/worker-teardown.ts': {
    collectBeforeExit: { require: 'v8 and vm by their literal names, to collect garbage before a worker exits.' },
  },
};

const readers: AllowList = {
  'src/resolution/index.ts': {
    'ReferenceResolver.constructor': { createInputReader: "The resolver's reader, told to the resolver's recorder." },
    moduleConfigDigest: { createInputReader: 'An unrecorded reader for the module-config snapshot: a stamp, not an answer.' },
  },
  'src/extraction/index.ts': {
    'ExtractionOrchestrator.constructor': { createInputReader: "Framework detection's reader, told to the orchestrator's recorder." },
    'ExtractionOrchestrator.sync': { createInputReader: "The reader of a sync's import reader, told to the orchestrator's recorder." },
  },
};

const POLICY: BoundaryPolicy = {
  roots: ['src/resolution', 'src/extraction'],
  diskHelpers: {
    'src/file-limits.ts': ['readSourceText', 'readRegularFileSync', 'writeRegularFileSync', 'readBoundedSource', 'readBoundedSourceSync'],
    'src/utils.ts': ['validatePathWithinRoot', 'validateProjectPath', 'releaseOwnedFileSync', 'linkLockFile', 'FileLock', 'Mutex'],
  },
  callable: {
    'src/extraction/kernel/loader.ts': { getKernel: "Loads CodeGraph's native addon; its one read asks whether an install path exists." },
    'src/resolution/kernel-route.ts': { flushKernelRouteCounts: DIAGNOSTICS },
  },
  filesystem,
  loaders,
  readers,
};

/** A policy that allows nothing, over the same folders and helpers. */
const STRICT: BoundaryPolicy = { ...POLICY, filesystem: {}, loaders: {}, readers: {}, callable: {} };

describe('resolution input boundary', () => {
  it('lists every disk read, module load and reader of resolution and detection, and nothing stale', () => {
    const scan = scanBoundary(path.join(__dirname, '..'), POLICY);
    expect(scan.files).toEqual(expect.arrayContaining([
      'src/project-config.ts',
      'src/resolution/input-reader.ts',
      'src/resolution/resolver-worker.ts',
      'src/extraction/parse-worker.ts',
    ]));
    expect(scan.violations).toEqual([]);
    expect(scan.stale).toEqual([]);
  });

  it('accepts imports of literal names and type-only uses of fs', () => {
    expect(scanFixture({
      'src/resolution/allowed.ts': [
        "import type * as fs from 'node:fs';",
        "import * as path from 'node:path';",
        "import { helper } from './helper';",
        'export const size = (stats: fs.Stats): number => stats.size;',
        "export const lazy = () => import('node:path');",
        'export const joined = (a: string) => path.join(a, helper());',
        'export function load(require: (name: string) => unknown, name: string) { return require(name); }',
      ],
      'src/resolution/helper.ts': ["export const helper = () => 'x';"],
    }, STRICT)).toEqual({ files: ['src/resolution/allowed.ts', 'src/resolution/helper.ts'], violations: [], stale: [] });
  });

  it('reports every other way to load a module', () => {
    const file = 'src/extraction/loads.ts';
    expect(scanFixture({
      [file]: [
        "import { createRequire } from 'node:module';",
        'const fromHere = createRequire(__filename);',
        "export const a = () => require('jsonc-parser');",
        'export const b = (name: string) => import(name);',
        'export const c = (name: string) => module.require(name);',
        'export const d = (name: string) => fromHere(name);',
        "export const e = () => process.getBuiltinModule('node:fs');",
        "export const f = () => process.binding('fs');",
        'export const g = (code: string) => eval(code);',
        'export const h = (code: string) => new Function(code);',
        'export const i = () => globalThis.require;',
        'const load = require;',
        "export const j = () => import(`node:${'fs'}`);",
      ],
    }, STRICT).violations).toEqual([
      `loader ${file}:2 fromHere createRequire`,
      `loader ${file}:3 a require`,
      `loader ${file}:4 b import()`,
      `loader ${file}:5 c module`,
      `loader ${file}:7 e process.getBuiltinModule`,
      `loader ${file}:8 f process.binding`,
      `loader ${file}:9 g eval`,
      `loader ${file}:10 h Function`,
      `loader ${file}:11 i globalThis.require`,
      `loader ${file}:12 load require`,
      `loader ${file}:13 j import()`,
    ]);
  });

  // The probe a review of an earlier version planted, which its test passed.
  it('reports a read moved to a helper outside the scanned folders, and a load by a constant name', () => {
    expect(scanFixture({
      'src/resolution/review-boundary-probe.ts': [
        "import { read } from '../review-boundary-helper';",
        'export const delegated = () => read(__filename);',
        "const moduleName = 'node:fs' as const;",
        'export const readA = () => require(moduleName).readFileSync(__filename);',
        'export const readB = async () => (await import(moduleName)).readFileSync(__filename);',
      ],
      'src/review-boundary-helper.ts': [
        "import { readFileSync } from 'node:fs';",
        'export const read = (file: string) => readFileSync(file);',
      ],
    }, STRICT).violations).toEqual([
      'filesystem src/resolution/review-boundary-probe.ts:2 delegated read',
      'loader src/resolution/review-boundary-probe.ts:4 readA require',
      'loader src/resolution/review-boundary-probe.ts:5 readB import()',
      'filesystem src/review-boundary-helper.ts:2 read readFileSync',
    ]);
  });

  // The probe a later review planted, with the two forms that test missed.
  it('reports a built-in module load and an alias of require', () => {
    expect(scanFixture({
      'src/resolution/review-probe.ts': [
        "import { direct } from '../review-helper';",
        'export { direct };',
        "const moduleName = 'node:fs' as const;",
        'export const variableRequire = () => require(moduleName).readFileSync(__filename);',
        'export const variableImport = async () => (await import(moduleName)).readFileSync(__filename);',
        "export const builtin = () => process.getBuiltinModule('node:fs')!.readFileSync(__filename);",
        'const load = require;',
        "export const alias = () => load('node:fs').readFileSync(__filename);",
      ],
      'src/review-helper.ts': [
        "import { readFileSync } from 'node:fs';",
        'export const direct = () => readFileSync(__filename);',
      ],
    }, STRICT).violations).toEqual([
      'loader src/resolution/review-probe.ts:4 variableRequire require',
      'loader src/resolution/review-probe.ts:5 variableImport import()',
      'loader src/resolution/review-probe.ts:6 builtin process.getBuiltinModule',
      'loader src/resolution/review-probe.ts:7 load require',
      'filesystem src/review-helper.ts:2 direct readFileSync',
    ]);
  });

  it('reports fs and disk helpers, re-exported or loaded by a literal name, and a call of a function that reads', () => {
    expect(scanFixture({
      'src/resolution/reads.ts': [
        "import * as disk from 'fs';",
        "import { readRegularFileSync as raw } from '../file-limits';",
        "import { isMarker } from '../extraction/markers';",
        "export { statSync } from 'node:fs';",
        "export { readSourceText } from '../file-limits';",
        'export function listed(file: string) { return disk.existsSync(file) && raw(file, "utf8"); }',
        'export const passed = () => disk;',
        'export const marker = (file: string) => isMarker(file);',
        "export const literal = () => require('node:fs');",
      ],
      'src/extraction/markers.ts': [
        "import * as fs from 'node:fs';",
        'export function isMarker(file: string) { return fs.statSync(file).isFile(); }',
      ],
      'src/file-limits.ts': [
        "import * as fs from 'fs';",
        'export function readRegularFileSync(file: string, encoding: BufferEncoding) { return fs.readFileSync(file, encoding); }',
        'export function readSourceText(file: string) { return fs.readFileSync(file, "utf8"); }',
      ],
    }, { ...STRICT, filesystem: { 'src/extraction/markers.ts': { isMarker: { statSync: 'fixture' } } } }).violations).toEqual([
      'filesystem src/file-limits.ts:2 readRegularFileSync readFileSync',
      'filesystem src/file-limits.ts:3 readSourceText readFileSync',
      'filesystem src/resolution/reads.ts:4 <top> export:node:fs',
      'filesystem src/resolution/reads.ts:5 <top> export:readSourceText',
      'filesystem src/resolution/reads.ts:6 listed existsSync',
      'filesystem src/resolution/reads.ts:6 listed readRegularFileSync',
      'filesystem src/resolution/reads.ts:7 passed fs',
      'filesystem src/resolution/reads.ts:8 marker isMarker',
      'loader src/resolution/reads.ts:9 literal require',
      'filesystem src/resolution/reads.ts:9 literal import:node:fs',
    ]);
  });

  it('allows an input reader only where one is listed, a default parameter included', () => {
    expect(scanFixture({
      'src/resolution/input-reader.ts': ['export function createInputReader(root: string) { return { root }; }'],
      'src/resolution/helper.ts': [
        "import { createInputReader } from './input-reader';",
        'export function listed(root: string) { return createInputReader(root); }',
        'export function loadThing(root: string, input = createInputReader(root)) { return input; }',
      ],
    }, { ...STRICT, readers: { 'src/resolution/helper.ts': { listed: { createInputReader: 'fixture' } } } }).violations).toEqual([
      'reader src/resolution/helper.ts:3 loadThing createInputReader',
    ]);
  });

  it('reports each listed entry the code no longer has', () => {
    const files = {
      'src/resolution/reads.ts': [
        "import * as fs from 'fs';",
        'export function kept(file: string) { return fs.existsSync(file); }',
        'export function renamed(file: string) { return file; }',
      ],
    };
    expect(scanFixture(files, {
      ...STRICT,
      filesystem: {
        'src/resolution/reads.ts': { kept: { existsSync: 'fixture', statSync: 'fixture' }, removed: { readFileSync: 'fixture' }, renamed: { readFileSync: 'fixture' } },
        'src/resolution/gone.ts': { '': { existsSync: 'fixture' } },
      },
      loaders: { 'src/resolution/reads.ts': { kept: { require: 'fixture' } } },
      readers: { 'src/resolution/reads.ts': { '': { createInputReader: 'fixture' } } },
      callable: { 'src/resolution/reads.ts': { renamed: 'fixture', missing: 'fixture', kept: 'fixture' } },
    }).stale).toEqual([
      'filesystem src/resolution/reads.ts kept statSync: the owner makes no such use',
      'filesystem src/resolution/reads.ts removed readFileSync: the file has no such owner',
      'filesystem src/resolution/reads.ts renamed readFileSync: the owner makes no such use',
      'filesystem src/resolution/gone.ts <top> existsSync: the file is not scanned',
      'loader src/resolution/reads.ts kept require: the owner makes no such use',
      'reader src/resolution/reads.ts <top> createInputReader: the owner makes no such use',
      'callable src/resolution/reads.ts renamed: the function reads nothing',
      'callable src/resolution/reads.ts missing: the file exports no such function',
    ]);
  });
});
