/**
 * Growth test (c) of the R9 repair plan (INFRA-6812, Requirement 9, PR c2;
 * repair plan 1.4 and 2.1 rows B3, M2, M6 and B8; ruling 136 line 20).
 *
 * An ordinary edit on a healthy base must cost the same keyed work however
 * many unrelated files sit beside it. Each row builds one shared fixture per
 * background size (SIZES files the edit does not reach), makes the same edit,
 * and measures that one sync: its route, its keyed work (exact attempts,
 * producer visits, posting rows, candidate rows, selected producers,
 * `resolveOne` calls) and the whole-population reads it makes. Keyed work
 * must stay at the smallest size's value and under a stated bound. A keyed
 * sync makes no whole-population read anywhere in `syncShared` (the repair
 * plan's twelfth change log): no QueryBuilder whole scan, no read of the
 * resolution context's whole file list, no whole-project Python fingerprint
 * (M2), and none of the scan sites red Job 2 found; the counts inside b1's
 * resolve window are kept as a separate field. The postings each background
 * reference holds in the base may not grow with the background (c1 review
 * M1: a memo that scans the whole project posts every scanned file for every
 * reader). The CLI's peak RSS (M6) may grow by at most RSS_GROWTH on a row
 * whose CLI runs with its passes. Discovery and revalidation are recorded
 * beside the keyed work, not asserted.
 *
 * Counters come from b1's sync record (CODEGRAPH_SYNC_RECORD) when the build
 * writes one, else from counts of the same product methods taken here; each
 * sample names its source. Two controls show the instrument sees growth: a
 * forced exact replay grows every counter it reaches, and a real keyed
 * fan-out (more readers and more same-name definitions of the changed name)
 * grows every bounded keyed counter.
 *
 * Each row logs one `R9_GROWTH <title> <json>` line and puts the same samples
 * in the test's `meta.growth`, so the JSON report keeps them.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, TestRunner, vi } from 'vitest';
import { more } from '../scripts/benchmarks/large-files/kernel-shapes.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { EXTENSION_MAP } from '../src/extraction/grammars';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { ReferenceResolver } from '../src/resolution';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { angularRouterResolver } from '../src/resolution/frameworks/angular-router';
import { codeigniterResolver } from '../src/resolution/frameworks/codeigniter';
import { expressResolver } from '../src/resolution/frameworks/express';
import { djangoResolver } from '../src/resolution/frameworks/python';
import { reactNativeBridgeResolver } from '../src/resolution/frameworks/react-native';
import type { ResolutionContext } from '../src/resolution/types';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as snapshot from '../src/shared/snapshot';
import { generationDirectory } from '../src/shared/store';
import { shapes } from './shared-scoped-sync-matrix-shapes';
import { synthPassSplit } from './shared-synthesis-pass-fixtures';

const repo = 'github.com/example/scoped-sync-growth';
const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
/** Background files beside the edit, per fixture. */
const SIZES = [4, 16, 64] as const;
/** Units (functions) per generated file. */
const UNITS = 3;
// The stated bound on keyed work (ruling 136 section 5: a sync does the work
// its edit reaches). Every edit here touches one file of a few references, so
// a keyed sync visits at most this many producers and attempts, and reads at
// most this many posting or candidate rows, at any population.
const KEYED_VISIT_BOUND = 64;
const KEYED_ROW_BOUND = 512;
// c1 review M1: the postings each background reference holds in the base may grow by at most this
// factor from the smallest background to the largest. A memo that posts every scanned file for every
// reader grows them with the number of files (Jobs c67c1675-9f1e-4237-84e0-fc6ca076785b and
// ca9c085e-721b-4981-a369-eb90619721ec: 12 readers x 30 more headers gave 360 more rows).
const POSTINGS_PER_REFERENCE_GROWTH = 1.5;
// M6 (plan 2.1, C2Lead2's decision on 2027-01-01): the CLI's peak RSS (VmHWM) for the next edit may
// grow by at most this factor from the smallest background to the largest, on each row whose CLI
// runs with the row's passes. Growth Job c2l2-detect2-growth2 at b59bbca1 (UID
// b4c46472-b475-41c0-97b9-42ab60221d3b) read 1.139x on the angular row (finding F1) and at most
// 1.036x on every other row. Set to 1.01, the bound failed the django, javascript, java and dart
// rows (control Job c2l2-detect2-ctl-m6, UID 45f8779b-1a1f-48e3-9d7e-46936b3e6cfb). Red Job 2
// (UID 810de657-77ea-47c3-a77d-9a4aeba23c64) once read the batch boundary at 1.18x and a later run
// with the same counters at 1.04x. A row whose passes are disabled in this process, and a control
// row, which runs no CLI, have no comparable reading: each records why and asserts nothing.
const RSS_GROWTH = 1.15;
// The five QueryBuilder scans ruling 191a counts while resolution runs (plan 4.2).
// When b1's record is present its own scan names are checked against these.
const WHOLE_SCANS = ['getAllFilePaths', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes', 'getAllFiles'] as const;
// Whole-population reads a keyed sync may not make, counted across the whole `syncShared` call (the
// repair plan's twelfth change log; Job UID 66828771-77a1-4318-998a-5f819ef5545b): the five scans, the
// resolution context's whole file list, the whole-project Python fingerprint (b1's rule), and the scan
// sites red Job 2 found, each counted as the whole file-list reads made with that function on the stack.
const CONTEXT_FILES = 'context.getAllFiles';
const FINGERPRINT = 'pythonRootFingerprint';
// rustFilesIn is not one: it lists one directory (getFilesInDirectory, 285801d9), so a whole list read
// under it is counted by the context and scan counters, and it is kept in ORIGINS to name one.
const SITE_COUNTERS = ['buildPythonModuleIndex', 'scalaPackageObjects', 'rustPathLoads', 'csharpProjectStaticUsings'] as const;
const COUNTERS = [...WHOLE_SCANS, CONTEXT_FILES, FINGERPRINT, ...SITE_COUNTERS] as const;
type Counter = (typeof COUNTERS)[number];
// Functions that name where a counted read came from in the failure messages (reporting only): the
// innermost frame that names one of them labels the call.
const ORIGINS: readonly string[] = [...SITE_COUNTERS, 'rustFilesIn', 'manualMockNames', 'scanDeclarationFiles', 'detectFrameworks',
  'ensureDetectedFrameworks', 'healZeroNodeRows', 'warmCachesYielding', 'warmCaches', 'getPythonRootFingerprint'];
const SRC = `${path.resolve(__dirname, '../src')}${path.sep}`;

const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Sources: the languages and their text come from the large-file benchmark's
// `mixed` shapes, the extension from EXTENSION_MAP, the batch boundary from the
// scoped-sync matrix. Nothing here lists a language.

type Unit = (i: number) => string;
type Shapes = Record<string, Record<string, () => string>>;

/** `count` units of a language's `mixed` shape, numbered from `offset`: unit i calls unit i - 1. */
function mixed(language: string, offset: number, count: number): string {
  const fill = (unit: Unit, head = '', tail = '') =>
    head + Array.from({ length: count }, (_, j) => unit(offset + j)).join('') + tail;
  const shape = (more(fill, 0) as Shapes)[language]?.mixed;
  if (!shape) throw new Error(`UNKNOWN: no mixed shape for ${language}`);
  return shape();
}

const LANGUAGES = Object.entries(more(() => '', 0) as Shapes)
  .filter(([, table]) => typeof table.mixed === 'function').map(([language]) => language);

/** Background file k: its units continue file k - 1's numbering (its first unit calls k - 1's last), with its own helper and class. */
function backgroundSource(language: string, k: number): string {
  return mixed(language, k * UNITS, UNITS)
    .replace(/\bhelper\b/g, `bgHelper${k}`).replace(/\bHelper\b/g, `BgHelper${k}`).replace(/\bBig\b/g, `Big${k}`);
}

/** The edited file: the same shape under names no background file uses. */
function editedSource(language: string, count: number): string {
  return mixed(language, 0, count)
    .replace(/\bthing(\d+)/g, 'solo$1').replace(/\bThing(\d+)/g, 'Solo$1')
    .replace(/\bhelper\b/g, 'soloHelper').replace(/\bHelper\b/g, 'SoloHelper').replace(/\bBig\b/g, 'Solo')
    .replace(/^package big$/m, 'package solo');
}

type Files = Readonly<Record<string, string | null>>;

interface Built {
  files: Record<string, string>;
  /** The files whose number grows with the size; none is edited, and none shares a name with an edited file. */
  background: string[];
  /** The measured edit, then the edit the CLI run syncs (M6). */
  edits: [Files, Files];
}

interface Row {
  title: string;
  build(size: number): Built;
  /**
   * A fallback another pull request owns: the row then asserts only its keyed samples.
   * `pr` names that pull request from the reason the run saw.
   */
  fallbackOwner?: { pr(reason: string): string; reason: RegExp };
  /** The framework the fixture is written for (the resolver's own name): the sync must detect it, else UNKNOWN. */
  framework?: string;
  /** Synthesis passes whose gate is off for the whole row (base, init and both syncs), as runMemoCase does. */
  disabledPasses?: readonly string[];
}

// Languages whose rows fall back at c2's base for a synthesis pass (red Job
// infra-6812-r9-public-c2-growth-red-1-sg4z9, UID a1a4bdf7-5637-42a6-8575-04bb44eac5f6, route
// `fallback`, reason `unproved-synthesis-passes: <passes>`). c2 owns only their keyed work, which
// these rows measure once the passes stay keyed; any other route or reason still fails them.
// With synthesis activity by lookup (c3, Job c3-act2-fbprobe) the dart row is keyed; each
// other row's added unit meets a read of a pass with no partitioner yet.
const SYNTHESIS_FALLBACK = new Set(['cpp', 'csharp', 'java', 'kotlin', 'ruby', 'swift']);
const UNPROVED_SYNTHESIS = /^unproved-synthesis-passes: /;

/** c4 owns a refusal when every pass it names is on the c4 side of the split (at run time), else c3. */
function synthesisFallbackPr(reason: string): string {
  const c4 = new Set(synthPassSplit().c4);
  return reason.replace(UNPROVED_SYNTHESIS, '').split(', ').every(pass => c4.has(pass)) ? 'c4' : 'c3';
}

function numbered(size: number, name: (i: number) => string, text: (i: number) => string): Record<string, string> {
  return Object.fromEntries(Array.from({ length: size }, (_, i) => [name(i), text(i)]));
}

function languageRow(language: string): Row {
  return {
    title: `language ${language}`,
    ...(SYNTHESIS_FALLBACK.has(language) ? { fallbackOwner: { pr: synthesisFallbackPr, reason: UNPROVED_SYNTHESIS } } : {}),
    build(size) {
      const extension = Object.entries(EXTENSION_MAP).find(([, value]) => value === language)?.[0];
      if (!extension) throw new Error(`UNKNOWN: no EXTENSION_MAP entry names ${language}`);
      const edited = `app/Solo${extension}`;
      const background = numbered(size, k => `bg/Big${k}${extension}`, k => backgroundSource(language, k));
      return {
        files: { ...background, [edited]: editedSource(language, UNITS) },
        background: Object.keys(background),
        edits: [{ [edited]: editedSource(language, UNITS + 1) }, { [edited]: editedSource(language, UNITS + 2) }],
      };
    },
  };
}

// B3's fixture (`shared-r9-review-controls.test.ts`, `fixture(0, false, files)`): a Python
// provider gains the function a reader calls, beside `bg<i>.py` files that call their own helper.
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const providerEdits: [Files, Files] = [
  { 'changing_provider.py': `${provider}\ndef new_action():\n    return 2\n` },
  { 'changing_provider.py': `${provider}\ndef new_action():\n    return 3\n` },
];
const goModule = { 'go.mod': 'module example.com/background\n\ngo 1.22\n' };

function pythonRow(title: string, django: boolean): Row {
  return {
    title,
    ...(django ? { framework: djangoResolver.name } : {}),
    build(size) {
      const background = numbered(size, i => `bg${i}.py`, i => `def helper${i}():\n    return ${i}\n\ndef caller${i}():\n    helper${i}()\n`);
      return {
        files: { ...goModule, 'reader.py': reader, 'changing_provider.py': provider,
          ...(django ? { 'manage.py': 'import os\n' } : {}), ...background },
        background: Object.keys(background),
        edits: providerEdits,
      };
    },
  };
}

const expressRow: Row = {
  title: 'framework express',
  framework: expressResolver.name,
  build(size) {
    const background = numbered(size, k => `routes/bg${k}.js`, k => "const express = require('express');\n" +
      `const router = express.Router();\n\nfunction bgHandler${k}(req, res) {\n  res.send('bg${k}');\n}\n\n` +
      `router.get('/bg${k}', bgHandler${k});\n\nmodule.exports = router;\n`);
    return {
      files: { 'package.json': `${JSON.stringify({ name: 'growth-express', dependencies: { express: '^4.21.0' } })}\n`,
        'app/solo.js': editedSource('javascript', UNITS), ...background },
      background: Object.keys(background),
      edits: [{ 'app/solo.js': editedSource('javascript', UNITS + 1) }, { 'app/solo.js': editedSource('javascript', UNITS + 2) }],
    };
  },
};

function codeIgniterControllers(size: number): Record<string, string> {
  return numbered(size, k => `application/controllers/Bg${k}.php`, k =>
    `<?php\nclass Bg${k} extends CI_Controller {\n    public function show${k}() {\n        return bgHelper${k}();\n    }\n}\n\n` +
    `function bgHelper${k}() {\n    return ${k};\n}\n`);
}

const codeIgniterRow: Row = {
  title: 'framework codeigniter',
  framework: codeigniterResolver.name,
  build(size) {
    const background = codeIgniterControllers(size);
    const edited = 'application/libraries/Solo.php';
    return {
      files: { 'application/config/routes.php': "<?php\n$route['default_controller'] = 'welcome';\n",
        [edited]: editedSource('php', UNITS), ...background },
      background: Object.keys(background),
      edits: [{ [edited]: editedSource('php', UNITS + 1) }, { [edited]: editedSource('php', UNITS + 2) }],
    };
  },
};

// b1's Go fixture (`shared-sync-record.test.ts`, `goFiles` and `goEdit`), an ambient TypeScript
// module, and a Go package of background files in its own directory.
const goFiles = {
  'go.mod': 'module example.com/hooks\n\ngo 1.22\n',
  'hook.go': 'package hooks\n\ntype Hook struct {\n    Run any\n}\n\nfunc checkHook() { checkWiring() }\n',
  'dispatch.go': 'package hooks\nfunc dispatchLater(h *Hook) { h.Run() }\nfunc dispatchEarlier(h *Hook) { h.Run() }\nfunc checkWiring() {}\n',
  'wiring.go': 'package hooks\nfunc first() {}\nfunc second() {}\nfunc newHook() *Hook {\n    checkWiring()\n    return &Hook{Run: first}\n}\n',
};
const ambientGoRow: Row = {
  title: 'whole scans ambient + go',
  build(size) {
    const background = numbered(size, k => `bg/background${k}.go`, k =>
      `package bg\n\nfunc BgCaller${k}() { bgTarget${k}() }\n\nfunc bgTarget${k}() {}\n`);
    return {
      files: { ...goFiles, 'types/ambient.d.ts': 'declare module "ambient-growth" {\n  export function ambientGrowth(): void;\n}\n',
        ...background },
      background: Object.keys(background),
      edits: [{ 'hook.go': goFiles['hook.go'].replace('Run any', 'Run func()') },
        { 'dispatch.go': `${goFiles['dispatch.go']}func later() {}\n` }],
    };
  },
};

// The matrix's batch-boundary shape (4,998 pads under a CodeIgniter routes file) with CodeIgniter
// controllers on top; the pads stay fixed, the controllers grow.
const batchBoundaryRow: Row = {
  title: 'batch boundary',
  framework: codeigniterResolver.name,
  build(size) {
    const shape = shapes.find(candidate => candidate.id === 'prerequisite-batch-boundary');
    if (!shape || shape.edits.length < 2) throw new Error('UNKNOWN: no prerequisite-batch-boundary shape with two edits');
    const initial = Object.fromEntries(Object.entries(shape.initial));
    const background = codeIgniterControllers(size);
    for (const file of Object.keys(background)) if (file in initial) throw new Error(`UNKNOWN: background ${file} is a shape file`);
    return { files: { ...initial, ...background }, background: Object.keys(background), edits: [shape.edits[0]!, shape.edits[1]!] };
  },
};

// c1 review M1 (`/work/c1lead2.veogjj/review.md`; Jobs c67c1675-9f1e-4237-84e0-fc6ca076785b and
// ca9c085e-721b-4981-a369-eb90619721ec): a memo that scans the whole project posts every file its
// fill read for every reader that hits it, so the base's rows grow as readers x files, and an edit
// to any scanned file selects every reader even when it cannot change the scan's answer. Each row
// grows both the readers that reach one such memo and the files its scan reads without depending
// on them (`size` of each), and adds one comment line to a fixed file the scan reads.
interface MemoShape {
  memo: string;
  fixed: Record<string, string>;
  /** Reader i: a file whose reference reaches the memo. */
  reader(i: number): [string, string];
  /** Pad i: a file the memo's scan reads and its answer does not depend on. */
  pad(i: number): [string, string];
  /** A fixed file of the pads' kind: the one-line edit appends a comment to it. */
  edited: string;
  framework?: string;
  disabledPasses: readonly string[];
}

function memoRow(shape: MemoShape): Row {
  return {
    title: `memo ${shape.memo}`,
    disabledPasses: shape.disabledPasses,
    ...(shape.framework ? { framework: shape.framework } : {}),
    build(size) {
      const readers = Object.fromEntries(Array.from({ length: size }, (_, i) => shape.reader(i)));
      const pads = Object.fromEntries(Array.from({ length: size }, (_, i) => shape.pad(i)));
      const text = shape.fixed[shape.edited];
      if (text === undefined) throw new Error(`UNKNOWN: ${shape.memo}: the edited file ${shape.edited} is not a fixed file`);
      return {
        files: { ...shape.fixed, ...readers, ...pads },
        background: [...Object.keys(readers), ...Object.keys(pads)],
        edits: [{ [shape.edited]: `${text}/* edit 1 */\n` }, { [shape.edited]: `${text}/* edit 2 */\n` }],
      };
    },
  };
}

const CPP_PASSES_OFF = ['cppEdges', 'cppTemplateEdges'];
const cppPad = (i: number): [string, string] => [`pad/p${i}.h`, `namespace pad${i} { int f${i}(); }\n`];
const angularRoutes = (name: string, page: string) =>
  `import { Routes } from '@angular/router';\n\nexport class ${page} {}\n\nexport const ${name}Routes: Routes = [\n  { path: '${name}', component: ${page} },\n];\n`;
const memoRows: Row[] = [
  // cpp-namespaces.ts cppNamespaceAliases: the fill reads every C and C++ file (the M1 fixture).
  memoRow({
    memo: 'cppNamespaceAliases',
    fixed: { 'lib.h': 'namespace lib { class buffer {}; }\n', 'alias.h': 'namespace al = lib;\n', 'edit.h': 'namespace edit { int fe(); }\n' },
    reader: i => [`src/c${i}.cpp`, `#include "../lib.h"\nclass C${i} : public al::buffer {};\n`],
    pad: cppPad,
    edited: 'edit.h',
    disabledPasses: CPP_PASSES_OFF,
  }),
  // cpp-namespaces.ts cppNamespaceMacros: the fill reads every header for namespace-opening macros
  // (shared-memo-deps-c.test.ts, CPP_NS_MACROS).
  memoRow({
    memo: 'cppNamespaceMacros',
    fixed: { 'ns.h': '#define NS_BEGIN namespace fmt {\n#define NS_END }\n', 'buf.h': 'NS_BEGIN\nnamespace detail { class buffer {}; }\nNS_END\n',
      'edit.h': 'namespace edit { int fe(); }\n' },
    reader: i => [`src/c${i}.cpp`, `#include "../buf.h"\nclass C${i} : public fmt::detail::buffer {};\n`],
    pad: cppPad,
    edited: 'edit.h',
    disabledPasses: CPP_PASSES_OFF,
  }),
  // c-feature-variants.ts cFilesOf with isDefinedIn: with no build file, whether USE_X is defined is
  // read from every C file (shared-memo-deps-c.test.ts, the C feature variant case).
  memoRow({
    memo: 'cFilesOf (c-feature-variants)',
    fixed: { 'v.h': '#ifdef USE_X\nstatic inline void vinit(void) {}\n#else\nextern void vinit(void);\n#endif\n',
      'impl.c': 'void vinit(void) {}\n', 'edit.h': '#define EDIT_FLAG 1\n' },
    reader: i => [`src/c${i}.c`, `#include "../v.h"\nvoid c${i}(void) { vinit(); }\n`],
    pad: i => [`pad/p${i}.h`, `#define PAD_FLAG${i} 1\n`],
    edited: 'edit.h',
    disabledPasses: [],
  }),
  // react-native.ts buildRNMaps: the fill reads every native and JS file (shared-memo-deps-d.test.ts, rnAliases).
  memoRow({
    memo: 'buildRNMaps',
    fixed: {
      'ios/Zgeo.m': '#import <React/RCTBridgeModule.h>\n\n@interface Geo : NSObject <RCTBridgeModule>\n@end\n\n@implementation Geo\n' +
        'RCT_EXPORT_MODULE(Geo)\nRCT_EXPORT_METHOD(locate:(RCTResponseSenderBlock)callback) {}\n@end\n',
      'native.js': 'export const geo = NativeModules.Geo;\n',
      'edit.js': 'export function edit() {}\n',
    },
    reader: i => [`src/r${i}.js`, `export function r${i}(cb) {\n  geo.locate(cb);\n}\n`],
    pad: i => [`pad/p${i}.js`, `export function pad${i}() {}\n`],
    edited: 'edit.js',
    framework: reactNativeBridgeResolver.name,
    disabledPasses: ['rnEventEdgesList', 'rnXPlatEdges'],
  }),
  // angular-router.ts angularRouteTable: the fill reads every file that holds routes
  // (shared-memo-deps-d.test.ts, angularRedirect).
  memoRow({
    memo: 'angularRouteTable',
    fixed: {
      'package.json': '{"dependencies":{"@angular/core":"*","@angular/router":"*"}}\n',
      'src/app/app.routes.ts': "import { Routes } from '@angular/router';\nimport { HomePage } from './home.page';\n\n" +
        "export const routes: Routes = [\n  { path: '', redirectTo: 'home', pathMatch: 'full' },\n  { path: 'home', component: HomePage },\n];\n",
      'src/app/home.page.ts': 'export class HomePage {}\n',
      'src/app/edit.routes.ts': angularRoutes('edit', 'EditPage'),
    },
    reader: i => [`src/app/nav${i}.ts`, "import { Router } from '@angular/router';\n\n" +
      `export class Nav${i} {\n  constructor(private router: Router) {}\n  go() { this.router.navigate(['/']); }\n}\n`],
    pad: i => [`src/app/pad${i}.routes.ts`, angularRoutes(`pad${i}`, `Pad${i}Page`)],
    edited: 'src/app/edit.routes.ts',
    framework: angularRouterResolver.name,
    disabledPasses: [],
  }),
  // name-matcher.ts rustPathLoads: the fill reads every Rust file's `#[path]` declarations
  // (shared-memo-deps-a1.test.ts, RUST_PATH_LOADS).
  memoRow({
    memo: 'rustPathLoads',
    fixed: { 'src/lib.rs': 'mod impl_x;\n', 'src/impl_x.rs': 'pub fn helper1() {}\n', 'src/edit.rs': 'pub fn edit() {}\n' },
    reader: i => [`src/r${i}.rs`, `pub fn r${i}() {\n    use super::impl_x::helper1 as pick;\n    pick();\n}\n`],
    pad: i => [`pad/p${i}.rs`, `pub fn pad${i}() {}\n`],
    edited: 'src/edit.rs',
    disabledPasses: ['tauriEdges'],
  }),
];

const ROWS: Row[] = [
  pythonRow('framework django (B3)', true),
  pythonRow('M2 python files grow', false),
  expressRow,
  codeIgniterRow,
  ambientGoRow,
  ...LANGUAGES.map(languageRow),
  ...memoRows,
];

// ---------------------------------------------------------------------------
// Fixture and measurement.

function apply(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) { fs.rmSync(target, { force: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

// After `fixture` in shared-r9-review-controls.test.ts: a committed checkout, its base, the
// checkout's overlay, and one established predecessor sync before the measured edit.
async function fixture(files: Files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scoped-growth-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  apply(root, files);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  expect(await syncShared(checkout)).toBe(generation);
  return { checkout, directory, base: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db') };
}

interface Tally { calls: number; rows: number }
/**
 * One whole-population counter: calls and rows read across all of `syncShared`, the calls and rows
 * inside b1's resolve window (`resolveAndPersistBatched`, kept apart), and the calls by where they came from.
 */
interface Count extends Tally { resolveCalls: number; resolveRows: number; sites: Record<string, number> }
type Counts = Record<Counter, Count>;
const emptyCounts = (): Counts => Object.fromEntries(COUNTERS.map(name =>
  [name, { calls: 0, rows: 0, resolveCalls: 0, resolveRows: 0, sites: {} }])) as Counts;

/** The product's frames on the current stack, innermost first, as `function (src/file.ts:line)`. */
function sourceFrames(): string[] {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 80;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  return stack.split('\n').slice(1).map(line => line.trim()).filter(line => line.includes(SRC))
    .map(line => line.replace(/^at (?:async )?/, '').replace(SRC, 'src/').replace(/:(\d+):\d+(\)?)$/, ':$1$2'));
}
const frameNames = (frame: string, name: string) => frame.startsWith(`${name} (`) || frame.includes(`.${name} (`);
/** Where a counted read came from: the innermost frame that names an origin, else the first three product frames. */
function siteOf(frames: readonly string[]): string {
  for (const frame of frames) if (ORIGINS.some(name => frameNames(frame, name))) return frame;
  return frames.slice(0, 3).join(' < ') || 'no product frame';
}

interface SyncRecord {
  route: string | null;
  reason: string | null;
  counters: Record<string, number> & { wholeScansDuringResolve: Record<string, number> };
  visited: number | null;
  population: number | null;
}

interface DependencyExecution { route: string; producerVisits: number; postingReads: number; exactAttempts: number; reason?: string }
type MeasuredWork = replay.OverlayReplay['replayWork'] & {
  dependencyExecution?: DependencyExecution; sparsePublicationFallback?: string;
};

const BOUNDED = [
  ['attempts', KEYED_VISIT_BOUND],
  ['resolveOneCalls', KEYED_VISIT_BOUND],
  ['producerVisits', KEYED_VISIT_BOUND],
  ['selectedProducers', KEYED_VISIT_BOUND],
  ['postingRows', KEYED_ROW_BOUND],
  ['selectionCandidateRows', KEYED_ROW_BOUND],
  ['edgeCandidateRows', KEYED_ROW_BOUND],
] as const;
type Bounded = (typeof BOUNDED)[number][0];

type Sample = Record<Bounded, number | null> & {
  size: number;
  source: 'record' | 'methods';
  refused: string | null;
  route: string | null;
  reason: string | null;
  runs: { route: string | null; reason: string | null }[];
  exactReplays: number;
  backgroundAttempts: number;
  keyedExactAttempts: number | null;
  selectionKeys: number | null;
  rawReferencePopulation: number | null;
  rawReferencesVisited: number | null;
  pythonFingerprints: number;
  pythonFingerprintPaths: number;
  /** The five scans inside the resolve window (b1's record window), calls and rows. */
  wholeScanCalls: number;
  wholeScanRows: number;
  /** Every whole-population counter across the whole sync, with its resolve-window share and sites. */
  counts: Counts;
  /** The same counters inside the resolve window only (recorded, not asserted). */
  inWindow: Record<Counter, Tally>;
  /** Every QueryBuilder method the sync called, by calls and rows of the arrays it returned (recorded). */
  queries: Record<string, Tally>;
  /** Frameworks the sync's resolvers detected (null when the sync initialized none), and contexts counted. */
  frameworks: { sync: string[] | null; initializations: number };
  contexts: number;
  contextsUncounted: string | null;
  selectedBy: unknown[];
  discovery: { inputsHashed: number[]; replay: unknown[] };
  revalidation: { witnessesChecked: number[]; snapshots: number };
  methods: { attempts: number; resolveOneCalls: number; pythonFingerprints: number; wholeScanCalls: number; route: string | null };
  record: SyncRecord | null;
  recordScanNames: string[] | null;
  population: ReturnType<typeof population>;
  cli: unknown;
  ms: number;
};

function readRecord(file: string): SyncRecord | null {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as SyncRecord;
}

/**
 * One measured shared sync. The product's own counters (replay work with
 * `measureReplayWork`) give the keyed work; the method counts here, or b1's
 * record when the build writes one, give attempts and `resolveOne` calls.
 * The whole-population counters are counted here across the whole
 * `syncShared` call, with their share inside `resolveAndPersistBatched` (b1's
 * resolve window) kept apart: each QueryBuilder whole scan; each read of a
 * resolution context's whole file list (`getAllFiles` of every context the
 * sync's resolvers create, views and copies included); each whole-project
 * Python fingerprint (b1's rule: a call with no list or a nonempty one); and
 * each whole file-list read made with a named scan site on the stack.
 */
async function measuredSync(checkout: SharedCheckout, directory: string, base: string, label: string,
  background: ReadonlySet<string>, forceExact: boolean) {
  const recordPath = path.join(directory, `record-${label}.json`);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', recordPath);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD_ID', label);
  const runs: replay.OverlayReplay[] = [];
  const discoveries: unknown[] = [];
  const inputsHashed: number[] = [];
  const witnessesChecked: number[] = [];
  let snapshots = 0;
  let resolving = 0;
  let syncing = false;
  // Depth of context file-list reads in progress: the QueryBuilder scan under one is not attributed to a site twice.
  let listing = 0;
  const counts = emptyCounts();
  const queries: Record<string, Tally> = {};
  const detected = new Set<string>();
  let initializations = 0;
  let contexts = 0;
  let contextsUncounted: string | null = null;
  const python = { calls: 0, paths: 0 };
  const restore: (() => void)[] = [];
  const track = <T extends { mockRestore(): void }>(spy: T): T => { restore.push(() => spy.mockRestore()); return spy; };
  /** Count one call of `name`; the returned function adds the rows it read. */
  const count = (name: Counter, frames: readonly string[], inResolve: boolean) => {
    const tally = counts[name];
    tally.calls++;
    if (inResolve) tally.resolveCalls++;
    const site = siteOf(frames);
    tally.sites[site] = (tally.sites[site] ?? 0) + 1;
    return (rows: number) => { tally.rows += rows; if (inResolve) tally.resolveRows += rows; };
  };
  /** A whole file-list read is also counted under the innermost named scan site on its stack. */
  const attribute = (frames: readonly string[], inResolve: boolean) => {
    for (const frame of frames) {
      const site = SITE_COUNTERS.find(name => frameNames(frame, name));
      if (site) return count(site, frames, inResolve);
    }
    return null;
  };
  try {
    const replayOverlay = replay.replayOverlay;
    track(vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const found = options.discovery;
      discoveries.push(found ? { paths: found.paths.length, comparisons: found.comparisons, branchesCompared: found.branchesCompared ?? null,
        nodesVisited: found.nodesVisited ?? null, priorRowsRead: found.priorRowsRead ?? null } : null);
      const result = await replayOverlay({ ...options, measureReplayWork: true, ...(forceExact ? { forceExactReplay: true } : {}) });
      runs.push(result);
      return result;
    }));
    const compareSnapshot = snapshot.compareSnapshot;
    track(vi.spyOn(snapshot, 'compareSnapshot').mockImplementation((root, base) => {
      const delta = compareSnapshot(root, base);
      inputsHashed.push(delta.snapshot.inputs.length);
      return delta;
    }));
    const readSnapshot = snapshot.snapshot;
    track(vi.spyOn(snapshot, 'snapshot').mockImplementation((root, prior) => { snapshots++; return readSnapshot(root, prior); }));
    const verifyReplayWitnesses = replay.verifyReplayWitnesses;
    track(vi.spyOn(replay, 'verifyReplayWitnesses').mockImplementation((root, witnesses) => {
      witnessesChecked.push(witnesses.length);
      return verifyReplayWitnesses(root, witnesses);
    }));
    const persist = ReferenceResolver.prototype.resolveAndPersistBatched;
    track(vi.spyOn(ReferenceResolver.prototype, 'resolveAndPersistBatched').mockImplementation(async function (
      this: ReferenceResolver, ...args: Parameters<ReferenceResolver['resolveAndPersistBatched']>) {
      resolving++;
      try { return await persist.apply(this, args); } finally { resolving--; }
    }));
    // Every QueryBuilder method by calls and rows (recorded, not asserted): a whole read under
    // another name shows here as a method whose rows grow with the background.
    const queryPrototype = QueryBuilder.prototype as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(QueryBuilder.prototype)) {
      const descriptor = Object.getOwnPropertyDescriptor(QueryBuilder.prototype, name);
      if (name === 'constructor' || typeof descriptor?.value !== 'function') continue;
      const method = descriptor.value as (this: QueryBuilder, ...args: unknown[]) => unknown;
      queryPrototype[name] = function (this: QueryBuilder, ...args: unknown[]) {
        const value = method.apply(this, args);
        if (syncing) {
          const tally = (queries[name] ??= { calls: 0, rows: 0 });
          tally.calls++;
          if (Array.isArray(value)) tally.rows += value.length;
        }
        return value;
      };
      restore.push(() => { queryPrototype[name] = method; });
    }
    for (const scan of WHOLE_SCANS) {
      const original = QueryBuilder.prototype[scan] as (this: QueryBuilder, ...args: unknown[]) => unknown;
      track(vi.spyOn(QueryBuilder.prototype, scan).mockImplementation(function (this: QueryBuilder, ...args: unknown[]) {
        const value = original.apply(this, args);
        if (!syncing) return value;
        const frames = sourceFrames();
        const inResolve = resolving > 0;
        const adds = [count(scan, frames, inResolve), listing > 0 ? null : attribute(frames, inResolve)]
          .filter((add): add is (rows: number) => void => add !== null);
        const add = (rows: number) => { for (const one of adds) one(rows); };
        if (Array.isArray(value)) { add(value.length); return value; }
        return (function* () { for (const item of value as Iterable<unknown>) { add(1); yield item; } })();
      } as never));
    }
    // The resolution context's whole file list: wrap `getAllFiles` of each context a resolver creates
    // during the sync (views and copies of it call or carry the wrapper).
    const contextPrototype = ReferenceResolver.prototype as unknown as { createContext(): ResolutionContext };
    const createContext = contextPrototype.createContext as ((this: unknown) => ResolutionContext) | undefined;
    if (typeof createContext !== 'function') contextsUncounted = 'ReferenceResolver.prototype.createContext is not a function';
    else {
      track(vi.spyOn(contextPrototype, 'createContext').mockImplementation(function (this: unknown) {
        const context = createContext.call(this);
        const getAllFiles = context.getAllFiles as ((...args: unknown[]) => readonly string[]) | undefined;
        if (typeof getAllFiles !== 'function') { contextsUncounted = 'a resolution context has no getAllFiles'; return context; }
        contexts++;
        context.getAllFiles = ((...args: unknown[]) => {
          if (!syncing) return getAllFiles.apply(context, args);
          const frames = sourceFrames();
          const inResolve = resolving > 0;
          listing++;
          try {
            const files = getAllFiles.apply(context, args);
            count(CONTEXT_FILES, frames, inResolve)(files.length);
            attribute(frames, inResolve)?.(files.length);
            return files;
          } finally { listing--; }
        }) as ResolutionContext['getAllFiles'];
        return context;
      }));
    }
    const initialize = ReferenceResolver.prototype.initialize;
    track(vi.spyOn(ReferenceResolver.prototype, 'initialize').mockImplementation(function (
      this: ReferenceResolver, ...args: Parameters<ReferenceResolver['initialize']>) {
      const value = initialize.apply(this, args);
      if (syncing) {
        initializations++;
        for (const name of this.getDetectedFrameworks()) detected.add(name);
      }
      return value;
    }));
    const fingerprint = ReferenceResolver.prototype.getPythonRootFingerprint;
    track(vi.spyOn(ReferenceResolver.prototype, 'getPythonRootFingerprint').mockImplementation(function (
      this: ReferenceResolver, list?: readonly string[]) {
      if (syncing && (!list || list.length > 0)) {
        python.calls++;
        count(FINGERPRINT, sourceFrames(), resolving > 0)(list?.length ?? 0);
      }
      python.paths += list?.length ?? 0;
      return fingerprint.call(this, list);
    }));
    const timed = track(vi.spyOn(ReferenceResolver.prototype as unknown as { resolveOneTimed(...args: unknown[]): unknown }, 'resolveOneTimed'));
    const resolveOne = track(vi.spyOn(ReferenceResolver.prototype, 'resolveOne'));

    const started = performance.now();
    syncing = true;
    let refused: string | null;
    try {
      refused = await syncShared(checkout).then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)));
    } finally {
      syncing = false;
    }
    const ms = Math.round(performance.now() - started);
    const attempts = timed.mock.calls.length;
    const resolveOneCalls = resolveOne.mock.calls.length;
    const backgroundAttempts = resolveOne.mock.calls.filter(([ref]) => background.has(ref.filePath)).length;

    const executionOf = (run: replay.OverlayReplay) => (run.replayWork as MeasuredWork).dependencyExecution;
    const work = runs.at(-1)?.replayWork as MeasuredWork | undefined;
    const execution = work?.dependencyExecution;
    const selection = work?.dependencySelection;
    const runRoutes = runs.map(run => {
      const ran = executionOf(run);
      return { route: ran?.route ?? null, reason: ran?.reason ?? (run.replayWork as MeasuredWork).sparsePublicationFallback ?? null };
    });
    const methodRoute = !runs.length ? null : execution?.route === 'keyed' ? 'keyed' : 'fallback';
    const record = readRecord(recordPath);
    const inWindow = Object.fromEntries(COUNTERS.map(name =>
      [name, { calls: counts[name].resolveCalls, rows: counts[name].resolveRows }])) as Record<Counter, Tally>;
    const windowCalls = WHOLE_SCANS.reduce((sum, scan) => sum + inWindow[scan].calls, 0);
    const methods = { attempts, resolveOneCalls, pythonFingerprints: python.calls, wholeScanCalls: windowCalls, route: methodRoute };
    const fromRecord = record !== null && record.route !== null;
    const recordScans = record?.counters.wholeScansDuringResolve;
    return {
      source: fromRecord ? 'record' as const : 'methods' as const,
      refused,
      route: fromRecord ? record.route : methodRoute,
      reason: fromRecord ? record.reason : runRoutes.at(-1)?.reason ?? null,
      runs: runRoutes,
      exactReplays: fromRecord ? record.counters.exactReplays ?? 0 : runRoutes.filter(run => run.route !== 'keyed').length,
      attempts: fromRecord ? record.counters.exactAttempts ?? null : attempts,
      resolveOneCalls: fromRecord ? record.counters.resolveOneCalls ?? null : resolveOneCalls,
      backgroundAttempts,
      producerVisits: execution?.producerVisits ?? null,
      keyedExactAttempts: execution?.exactAttempts ?? null,
      postingRows: execution?.postingReads ?? (selection ? selection.basePostings + selection.overlayPostings : null),
      selectionKeys: selection?.keys ?? null,
      selectedProducers: selection?.producers.length ?? null,
      selectionCandidateRows: selection?.candidateRows ?? null,
      edgeCandidateRows: work ? work.sealEdgesVisited : null,
      rawReferencePopulation: work ? work.rawReferencePopulation : null,
      rawReferencesVisited: work ? work.rawReferencesVisited : null,
      pythonFingerprints: fromRecord ? record.counters.wholeProjectPythonFingerprints ?? 0 : python.calls,
      pythonFingerprintPaths: python.paths,
      wholeScanCalls: fromRecord && recordScans ? Object.values(recordScans).reduce((sum, n) => sum + n, 0) : windowCalls,
      wholeScanRows: WHOLE_SCANS.reduce((sum, scan) => sum + inWindow[scan].rows, 0),
      counts,
      inWindow,
      queries,
      frameworks: { sync: initializations ? [...detected].sort() : null, initializations },
      contexts,
      contextsUncounted,
      selectedBy: selection ? selectedBy(base, selection.producers,
        (selection as { changedLookups?: readonly (readonly [string, string])[] }).changedLookups ?? [], background) : [],
      discovery: { inputsHashed, replay: discoveries },
      revalidation: { witnessesChecked, snapshots },
      methods,
      record,
      recordScanNames: recordScans ? Object.keys(recordScans).sort() : null,
      ms,
    };
  } finally {
    for (const undo of restore.reverse()) undo();
    vi.stubEnv('CODEGRAPH_SYNC_RECORD', '');
    vi.stubEnv('CODEGRAPH_SYNC_RECORD_ID', '');
  }
}

/**
 * The background's share of the base: files, nodes and raw references (all of them, resolved or not)
 * in those files; the dependency postings those references hold; every posting row of the base; how
 * many background references post the source of an edited file (the readers its edit selects, c1
 * review M1); and the frameworks the base build detected.
 */
function population(base: string, background: readonly string[], edited: readonly string[]) {
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const marks = background.map(() => '?').join(',');
    const count = (sql: string, ...values: string[]) => Number(db.prepare(sql).get(...values, ...background)?.n ?? 0);
    const unknown = (error: unknown) => `UNKNOWN: ${error instanceof Error ? error.message : String(error)}`;
    const counted = (sql: string, ...values: string[]): number | string => {
      try { return count(sql, ...values); } catch (error) { return unknown(error); }
    };
    const frameworks = (() => {
      try {
        const value = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get('resolver_frameworks_at_index')?.value;
        return typeof value === 'string' ? JSON.parse(value) as string[] : null;
      } catch { return null; }
    })();
    return {
      files: count(`SELECT COUNT(*) AS n FROM files WHERE path IN (${marks})`),
      nodes: count(`SELECT COUNT(*) AS n FROM nodes WHERE file_path IN (${marks})`),
      references: count(`SELECT COUNT(*) AS n FROM raw_unresolved_refs WHERE file_path IN (${marks})`),
      postings: counted(`SELECT COUNT(*) AS n FROM resolution_dependency_posting p JOIN raw_unresolved_refs r ON r.rowid = p.producer
        WHERE r.file_path IN (${marks})`),
      basePostings: (() => {
        try { return Number(db.prepare('SELECT COUNT(*) AS n FROM resolution_dependency_posting').get()?.n ?? 0); } catch (error) { return unknown(error); }
      })(),
      editedSourceReaders: counted(`SELECT COUNT(DISTINCT p.producer) AS n FROM resolution_dependency_posting p
        JOIN raw_unresolved_refs r ON r.rowid = p.producer
        WHERE p.kind = 'source' AND p.key IN (${edited.map(() => '?').join(',')}) AND r.file_path IN (${marks})`, ...edited),
      frameworksAtIndex: frameworks,
    };
  } finally { db.close(); }
}

/**
 * Evidence for a selection: the changed lookups (kind, key) through which the base's postings
 * selected producers, with how many of those producers are background references.
 */
function selectedBy(base: string, producers: readonly number[], lookups: readonly (readonly [string, string])[],
  background: ReadonlySet<string>) {
  if (!producers.length) return [];
  const changed = new Set(lookups.map(([kind, key]) => `${kind}\0${key}`));
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const tally = new Map<string, { kind: string; key: string; producers: number; background: number }>();
    const rows = db.prepare(`SELECT p.kind AS kind, p.key AS key, r.file_path AS file
      FROM resolution_dependency_posting p JOIN raw_unresolved_refs r ON r.rowid = p.producer
      WHERE p.producer IN (SELECT value FROM json_each(?))`).all(JSON.stringify(producers));
    for (const row of rows) {
      const id = `${String(row.kind)}\0${String(row.key)}`;
      if (!changed.has(id)) continue;
      const entry = tally.get(id) ?? { kind: String(row.kind), key: String(row.key), producers: 0, background: 0 };
      entry.producers++;
      if (background.has(String(row.file))) entry.background++;
      tally.set(id, entry);
    }
    return [...tally.values()].sort((a, b) => b.producers - a.producers).slice(0, 8);
  } catch (error) {
    return [{ error: error instanceof Error ? error.message : String(error) }];
  } finally { db.close(); }
}

/**
 * M6: the built CLI syncs one more edit; a preload writes the process's peak RSS (KiB) on exit.
 * `maxRSSKiB` is VmHWM from /proc/self/status, the peak of the CLI's own address space.
 * `ruMaxRSSKiB` is getrusage's maxRSS, kept to show why it is not used: Linux carries it across
 * execve from the address space the child was forked from, so it reads at least the test
 * process's own RSS at the spawn (red Job UID 6f982523-39e7-4189-b019-e5fe8c81039c: 199368 KiB
 * at every size of four different rows, and about 600 MB after the 5,000-file batch boundary base).
 */
function cliMaxRss(root: string, directory: string) {
  if (!fs.existsSync(BIN)) return { skipped: `no ${path.relative(process.cwd(), BIN)}` };
  const out = path.join(directory, 'max-rss.json');
  const preload = path.join(directory, 'max-rss.cjs');
  fs.writeFileSync(preload, `process.on('exit', () => { const fs = require('node:fs'); ` +
    `const hwm = /^VmHWM:\\s+(\\d+) kB$/m.exec(fs.readFileSync('/proc/self/status', 'utf8')); ` +
    `fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ hwm: hwm ? Number(hwm[1]) : null, ru: process.resourceUsage().maxRSS })); });\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1', CODEGRAPH_TELEMETRY: '0',
    DO_NOT_TRACK: '1', NO_COLOR: '1' };
  delete env.CODEGRAPH_SYNC_RECORD;
  delete env.CODEGRAPH_SYNC_RECORD_ID;
  const started = Date.now();
  const run = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, BIN, 'sync', root], { env, encoding: 'utf8', timeout: 180_000 });
  const peak = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) as { hwm: number | null; ru: number } : null;
  return {
    status: run.status, maxRSSKiB: peak?.hwm ?? null, ruMaxRSSKiB: peak?.ru ?? null, ms: Date.now() - started,
    ...(run.status === 0 ? {} : { output: `${run.stdout ?? ''}${run.stderr ?? ''}`.slice(-600) }),
  };
}

/** Turn off the named synthesis passes' gates (as runMemoCase's disabledPasses does); returns the undo. */
function disablePasses(names: readonly string[]): () => void {
  const restore: (() => void)[] = [];
  for (const name of names) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) {
      for (const undo of restore) undo();
      throw new Error(`UNKNOWN: no synthesis pass named ${name}`);
    }
    const gate = pass.gate;
    pass.gate = () => false;
    restore.push(() => { pass.gate = gate; });
  }
  return () => { for (const undo of restore) undo(); };
}

async function measureRow(row: Row, options: { forceExact?: boolean; rss?: boolean } = {}): Promise<Sample[]> {
  const samples: Sample[] = [];
  const restorePasses = disablePasses(row.disabledPasses ?? []);
  try {
    for (const size of SIZES) {
      const built = row.build(size);
      const { checkout, directory, base } = await fixture(built.files);
      apply(checkout.root, built.edits[0]);
      const measured = await measuredSync(checkout, directory, base, String(size), new Set(built.background), options.forceExact ?? false);
      const counted = population(base, built.background, Object.keys(built.edits[0]));
      let cli: unknown = null;
      // The CLI runs in its own process, where the row's disabled passes are on again: no comparable reading.
      if (row.disabledPasses?.length) cli = { skipped: `passes disabled in this process only: ${row.disabledPasses.join(', ')}` };
      // A control checks counters on a forced or fanned-out sync and runs no CLI.
      else if (options.rss === false) cli = { skipped: 'control row: the CLI is not run' };
      else if (measured.refused === null) {
        apply(checkout.root, built.edits[1]);
        cli = cliMaxRss(checkout.root, directory);
      }
      samples.push({ size, ...measured, population: counted, cli });
    }
  } finally {
    restorePasses();
  }
  return samples;
}

/** Each counter's calls (whole sync) at each size, for the printed summary. */
const counterLine = (samples: Sample[]) => Object.fromEntries(COUNTERS
  .map(name => [name, samples.map(sample => sample.counts[name].calls)] as const)
  .filter(([, calls]) => calls.some(n => n > 0)));

function publish(title: string, samples: Sample[]): string {
  const evidence = JSON.stringify(samples);
  console.log(`R9_GROWTH ${title} ${evidence}`);
  // M6: printed here; rssProblems asserts the bound.
  console.log(`R9_GROWTH_RSS ${title} ${JSON.stringify(samples.map(sample => {
    const cli = sample.cli as { maxRSSKiB?: number | null; ruMaxRSSKiB?: number | null; skipped?: string } | null;
    return [sample.size, cli?.maxRSSKiB ?? cli?.skipped ?? null, cli?.ruMaxRSSKiB ?? null];
  }))}`);
  console.log(`R9_GROWTH_COUNTERS ${title} ${JSON.stringify({ sizes: samples.map(sample => sample.size),
    routes: samples.map(sample => sample.route), wholeSync: counterLine(samples),
    inWindow: Object.fromEntries(COUNTERS.map(name => [name, samples.map(sample => sample.inWindow[name].calls)] as const)
      .filter(([, calls]) => calls.some(n => n > 0))),
    postings: samples.map(sample => [sample.population.postings, sample.population.references, sample.population.basePostings,
      sample.population.editedSourceReaders]),
    producerVisits: samples.map(sample => sample.producerVisits), frameworks: samples.map(sample => sample.frameworks.sync) })}`);
  const task = TestRunner.getCurrentTest() as unknown as { meta: Record<string, unknown> } | undefined;
  if (task) task.meta.growth = samples;
  return evidence;
}

const strictlyGrowing = (values: readonly (number | null)[]) =>
  values.every((value, i) => value !== null && (i === 0 || value > values[i - 1]!));

/** UNKNOWN unless every size indexed its background, with references, and the background grew with the size. */
function populationProblems(samples: Sample[]): string[] {
  const counts = (['files', 'nodes', 'references'] as const).map(field => samples.map(sample => sample.population[field]));
  return counts.every(values => values[0]! > 0 && strictlyGrowing(values)) ? []
    : [`UNKNOWN: background not indexed or not growing: files, nodes, raw references ${JSON.stringify(counts)}`];
}

function recordProblems(samples: Sample[]): string[] {
  const names = samples.find(sample => sample.recordScanNames)?.recordScanNames;
  return names && JSON.stringify(names) !== JSON.stringify([...WHOLE_SCANS].sort())
    ? [`UNKNOWN: the record counts whole scans ${JSON.stringify(names)}, this test spies ${JSON.stringify(WHOLE_SCANS)}`] : [];
}

/** Calls per size of each site, largest first: `site ×a/b/c`. */
function siteSummary(counts: readonly Count[]): string {
  const sites = new Map<string, number[]>();
  for (const [i, count] of counts.entries()) {
    for (const [site, calls] of Object.entries(count.sites)) {
      const row = sites.get(site) ?? counts.map(() => 0);
      row[i] = calls;
      sites.set(site, row);
    }
  }
  return [...sites].sort((x, y) => y[1].at(-1)! - x[1].at(-1)! || x[0].localeCompare(y[0]))
    .map(([site, calls]) => `${site} x${calls.join('/')}`).join('; ');
}

const ratio = (part: number | string | null, whole: number | string | null) =>
  typeof part === 'number' && typeof whole === 'number' && whole > 0 ? Math.round((part / whole) * 100) / 100 : null;

/** c1 review M1: the postings each background reference holds in the base may not grow with the background. */
function postingProblems(samples: Sample[]): string[] {
  const perReference = samples.map(sample => ratio(sample.population.postings, sample.population.references));
  const table = samples.map((sample, i) => ({ size: sample.size, backgroundPostings: sample.population.postings,
    backgroundReferences: sample.population.references, perReference: perReference[i], basePostings: sample.population.basePostings,
    readersPostingEditedSource: sample.population.editedSourceReaders, producerVisits: sample.producerVisits }));
  if (perReference.some(value => value === null)) return [`UNKNOWN: background postings not read: ${JSON.stringify(table)}`];
  return perReference.at(-1)! > perReference[0]! * POSTINGS_PER_REFERENCE_GROWTH
    ? [`postings per background reference grow with the background (more than ${POSTINGS_PER_REFERENCE_GROWTH}x): ${JSON.stringify(table)}`]
    : [];
}

/** Everything a row fails on, so one run shows every reason at once. */
function keyedProblems(row: Row, samples: Sample[]): string[] {
  const problems = [...populationProblems(samples), ...recordProblems(samples), ...postingProblems(samples)];
  for (const sample of samples) {
    if (sample.refused !== null) problems.push(`sync refused at ${sample.size}: ${sample.refused}`);
    else if (sample.route !== 'keyed' && !(row.fallbackOwner?.reason.test(sample.reason ?? '') ?? false)) {
      problems.push(`route at ${sample.size}: ${sample.route} (${sample.reason})`);
    } else if (sample.route !== 'keyed') {
      console.log(`R9_GROWTH_FALLBACK_OWNER ${row.title} ${sample.size} ${row.fallbackOwner!.pr(sample.reason ?? '')} ${sample.reason}`);
    }
    if (row.framework) {
      const seen = sample.frameworks.sync ?? sample.population.frameworksAtIndex;
      if (!seen?.includes(row.framework)) {
        problems.push(`UNKNOWN: framework ${row.framework} not detected at ${sample.size}: sync ${JSON.stringify(sample.frameworks.sync)}, ` +
          `base ${JSON.stringify(sample.population.frameworksAtIndex)}`);
      }
    }
  }
  const keyed = samples.filter(sample => sample.refused === null && sample.route === 'keyed');
  for (const [counter, bound] of BOUNDED) {
    for (const sample of keyed) if (sample[counter] === null) problems.push(`UNKNOWN: ${counter} not measured at ${sample.size}`);
    const values = keyed.map(sample => sample[counter]);
    const first = keyed[0]?.size === SIZES[0] ? values[0] ?? null : null;
    if (first !== null && values.some(value => value !== null && value > first)) {
      problems.push(`${counter} grows with the background: ${JSON.stringify(samples.map(sample => [sample.size, sample[counter]]))}`);
    }
    const over = keyed.filter(sample => (sample[counter] ?? 0) > bound);
    if (over.length) problems.push(`${counter} above bound ${bound}: ${over.map(sample => `${sample.size}: ${sample[counter]}`).join(', ')}`);
  }
  // The twelfth change log: every whole-population counter is 0 on a keyed sync, across all of syncShared.
  for (const sample of keyed) {
    if (sample.contextsUncounted !== null) problems.push(`UNKNOWN: context file lists not counted at ${sample.size}: ${sample.contextsUncounted}`);
    else if (sample.contexts === 0 && (sample.resolveOneCalls ?? 0) > 0) {
      problems.push(`UNKNOWN: the sync resolved ${sample.resolveOneCalls} references with no resolution context counted at ${sample.size}`);
    }
  }
  if (keyed.length) {
    const sizes = keyed.map(sample => sample.size).join('/');
    for (const counter of COUNTERS) {
      const per = keyed.map(sample => sample.counts[counter]);
      if (!per.some(count => count.calls > 0)) continue;
      problems.push(`${counter} on keyed syncs (whole syncShared), sizes ${sizes}: calls ${per.map(count => count.calls).join('/')}, ` +
        `rows ${per.map(count => count.rows).join('/')}, in the resolve window ${per.map(count => count.resolveCalls).join('/')}; ` +
        `sites: ${siteSummary(per)}`);
    }
  }
  return problems;
}

function fail(problems: string[], evidence: string): void {
  if (problems.length) throw new Error(`${problems.join('\n')}\nevidence ${evidence}`);
}

/**
 * M6: the CLI's VmHWM at the largest background over the smallest, at most RSS_GROWTH. A row whose
 * passes are disabled in this process, or a control that runs no CLI, records why and asserts
 * nothing; a row whose CLI gave no reading at some size is UNKNOWN, not a pass.
 */
function rssProblems(title: string, samples: Sample[]): string[] {
  const clis = samples.map(sample => sample.cli as { status?: number | null; maxRSSKiB?: number | null; skipped?: string } | null);
  const skipped = clis.find(cli => cli?.skipped)?.skipped;
  if (skipped) {
    console.log(`R9_GROWTH_RSS_BOUND ${title} record-only: ${skipped}`);
    return [];
  }
  const unread = samples.filter((_, i) => clis[i]?.status !== 0 || typeof clis[i]?.maxRSSKiB !== 'number');
  if (unread.length) return unread.map(sample => `UNKNOWN: no VmHWM reading at ${sample.size}: ${JSON.stringify(sample.cli)}`);
  const first = clis[0]!.maxRSSKiB!;
  const last = clis[clis.length - 1]!.maxRSSKiB!;
  const ratio = last / first;
  console.log(`R9_GROWTH_RSS_BOUND ${title} ${ratio.toFixed(3)}x (bound ${RSS_GROWTH})`);
  return ratio > RSS_GROWTH ? [`VmHWM grows with the background: ${first} KiB at ${samples[0]!.size}, ` +
    `${last} KiB at ${samples[samples.length - 1]!.size}, ${ratio.toFixed(3)}x above ${RSS_GROWTH}`] : [];
}

// ---------------------------------------------------------------------------
// Rows.

test.runIf(process.platform === 'linux').each(ROWS.map(row => [row.title, row] as const))('%s', async (title, row) => {
  const samples = await measureRow(row);
  fail([...keyedProblems(row, samples), ...rssProblems(title, samples)], publish(title, samples));
}, 900_000);

test.runIf(process.platform === 'linux')('batch boundary', async () => {
  const samples = await measureRow(batchBoundaryRow);
  fail([...keyedProblems(batchBoundaryRow, samples), ...rssProblems(batchBoundaryRow.title, samples)],
    publish(batchBoundaryRow.title, samples));
}, 1_200_000);

// ---------------------------------------------------------------------------
// Controls: each must see growth, or the bounds above prove nothing.

// C1: the same rows forced onto exact replay re-resolve the background, so every counter it
// reaches grows with the size: attempts, `resolveOne` calls and background attempts strictly grow,
// each whole-population counter the row reaches is seen at every size across the whole sync, and
// those whose rows are a whole list (file paths, node names) strictly grow in rows. The exact path
// fingerprints the Python roots with no list (no paths to count), which b1's rule counts as
// whole-project. `getAllFiles` is not reached: its one caller on this route was the zero-node heal,
// which a selected-files run no longer makes (cafb43e97), so the growth Job at 118e698c (UID
// 0faa0a34-cdda-406b-bad4-d201ba1a11f4) saw 0 calls at every size; a whole list read is still
// counted by the scan and context counters.
// Scala, Rust and C# reach the scan sites red Job 2 found (C# only on this route at c2's base).
const forcedRows: readonly (readonly [string, Row, readonly Counter[], readonly Counter[]])[] = [
  ['python', ROWS[1]!, [FINGERPRINT, 'getAllFilePaths', 'iterateNodeNames', CONTEXT_FILES, 'buildPythonModuleIndex'],
    ['getAllFilePaths', 'iterateNodeNames', CONTEXT_FILES, 'buildPythonModuleIndex']],
  ['go', ambientGoRow, ['getAllFilePaths', 'iterateNodeNames', CONTEXT_FILES],
    ['getAllFilePaths', 'iterateNodeNames', CONTEXT_FILES]],
  ['scala', languageRow('scala'), ['scalaPackageObjects'], ['scalaPackageObjects']],
  ['rust', languageRow('rust'), ['rustPathLoads'], ['rustPathLoads']],
  ['csharp', languageRow('csharp'), ['csharpProjectStaticUsings'], ['csharpProjectStaticUsings']],
];

test.runIf(process.platform === 'linux').each(forcedRows)('control: forced exact grows (%s)', async (name, row, reaches, grows) => {
  const samples = await measureRow(row, { forceExact: true, rss: false });
  const problems = [...populationProblems(samples)];
  for (const sample of samples) {
    if (sample.refused !== null) problems.push(`sync refused at ${sample.size}: ${sample.refused}`);
    else if (!sample.runs.length || sample.runs.some(run => run.route === 'keyed')) {
      problems.push(`UNKNOWN: forced replay did not run exact at ${sample.size}: ${JSON.stringify(sample.runs)}`);
    }
    if (sample.contextsUncounted !== null || sample.contexts === 0) {
      problems.push(`UNKNOWN: no resolution context counted at ${sample.size}: ${sample.contextsUncounted ?? 'none created'}`);
    }
  }
  for (const counter of ['attempts', 'resolveOneCalls', 'backgroundAttempts'] as const) {
    const values = samples.map(sample => sample[counter]);
    if (!strictlyGrowing(values)) problems.push(`control did not grow: ${counter} ${JSON.stringify(values)}`);
  }
  for (const counter of reaches) {
    const per = samples.map(sample => sample.counts[counter]);
    if (!per.every(count => count.calls > 0)) {
      problems.push(`control saw no ${counter} at some size: calls ${JSON.stringify(per.map(count => count.calls))}; sites: ${siteSummary(per)}`);
    }
    if (grows.includes(counter) && !strictlyGrowing(per.map(count => count.rows))) {
      problems.push(`control did not grow: ${counter} rows ${JSON.stringify(per.map(count => count.rows))}`);
    }
  }
  const title = `control forced exact ${name}`;
  fail([...problems, ...rssProblems(title, samples)], publish(title, samples));
}, 1_200_000);

// C2 (ruling 136 line 20): a keyed sync whose edit really reaches more: N readers of the changed
// name and N same-name definitions. Every bounded keyed counter must grow with N on the keyed
// route; posting and candidate rows have no other control (exact replay runs no selection).
const fanOutRow: Row = {
  title: 'control: keyed fan-out grows',
  build(size) {
    const readers = numbered(size, i => `fan_reader${i}.py`, i =>
      `import changing_provider\n\ndef read_provider${i}():\n    return changing_provider.new_action()\n`);
    // Named to sort before changing_provider.py: the selection compares the changed name's
    // candidates in path order, so the added definition is met after all N same-name ones.
    const definitions = numbered(size, i => `a_definition${i}.py`, i => `def new_action():\n    return ${i}\n`);
    return {
      files: { ...goModule, 'reader.py': reader, 'changing_provider.py': provider, ...readers, ...definitions },
      background: [...Object.keys(readers), ...Object.keys(definitions)],
      edits: providerEdits,
    };
  },
};

test.runIf(process.platform === 'linux')('control: keyed fan-out grows', async () => {
  const samples = await measureRow(fanOutRow, { rss: false });
  const problems = [...populationProblems(samples), ...recordProblems(samples)];
  for (const sample of samples) {
    if (sample.refused !== null) problems.push(`sync refused at ${sample.size}: ${sample.refused}`);
    else if (sample.route !== 'keyed') problems.push(`UNKNOWN: control off the keyed route at ${sample.size}: ${sample.route} (${sample.reason})`);
  }
  for (const [counter] of BOUNDED) {
    const values = samples.map(sample => sample[counter]);
    if (!strictlyGrowing(values)) problems.push(`control did not grow: ${counter} ${JSON.stringify(values)}`);
  }
  fail([...problems, ...rssProblems(fanOutRow.title, samples)], publish(fanOutRow.title, samples));
}, 900_000);
