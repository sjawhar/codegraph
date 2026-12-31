/**
 * Growth test (c) of the R9 repair plan (INFRA-6812, Requirement 9, PR c2;
 * repair plan 1.4 and 2.1 rows B3, M2, M6 and B8; ruling 136 line 20).
 *
 * An ordinary edit on a healthy base must cost the same keyed work however
 * many unrelated files sit beside it. Each row builds one shared fixture per
 * background size (SIZES files the edit does not reach), makes the same edit,
 * and measures that one sync: its route, its keyed work (exact attempts,
 * producer visits, posting rows, candidate rows, selected producers,
 * `resolveOne` calls), the whole-population scans it makes while resolution
 * runs, and the whole-project Python fingerprint (M2). Keyed work must stay at
 * the smallest size's value and under a stated bound; a keyed sync makes no
 * whole scan and no whole-project Python fingerprint. Discovery, revalidation
 * and the CLI's maxRSS (M6) are recorded beside the keyed work, not asserted.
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
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as snapshot from '../src/shared/snapshot';
import { generationDirectory } from '../src/shared/store';
import { shapes } from './shared-scoped-sync-matrix-shapes';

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
// M6: the CLI's maxRSS for the next edit may not grow by more than this factor from the smallest
// background to the largest. At c2's base (red Job UID a1a4bdf7-5637-42a6-8575-04bb44eac5f6) the
// rows whose keyed work stays flat stayed within 5%; five rows whose keyed work grows with the
// background (Express, CodeIgniter, Rust, Scala, the batch boundary) grew 18-37%.
const RSS_GROWTH_BOUND = 1.15;
// The five QueryBuilder scans ruling 191a counts while resolution runs (plan 4.2).
// When b1's record is present its own scan names are checked against these.
const WHOLE_SCANS = ['getAllFilePaths', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes', 'getAllFiles'] as const;
type WholeScan = (typeof WHOLE_SCANS)[number];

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
  /** A fallback another pull request owns: the row then asserts only its keyed samples. */
  fallbackOwner?: { pr: string; reason: RegExp };
}

// Languages whose rows fall back at c2's base for a synthesis pass PR c3 proves (red Job
// infra-6812-r9-public-c2-growth-red-1-sg4z9, UID a1a4bdf7-5637-42a6-8575-04bb44eac5f6, route
// `fallback`, reason `unproved-synthesis-passes: <passes>`). c2 owns only their keyed work, which
// these rows measure once c3 keeps them keyed; any other route or reason still fails them.
const C3_SYNTHESIS_FALLBACK = new Set(['cpp', 'csharp', 'dart', 'java', 'kotlin', 'ruby', 'swift']);

function numbered(size: number, name: (i: number) => string, text: (i: number) => string): Record<string, string> {
  return Object.fromEntries(Array.from({ length: size }, (_, i) => [name(i), text(i)]));
}

function languageRow(language: string): Row {
  return {
    title: `language ${language}`,
    ...(C3_SYNTHESIS_FALLBACK.has(language) ? { fallbackOwner: { pr: 'c3', reason: /^unproved-synthesis-passes: / } } : {}),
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
  build(size) {
    const shape = shapes.find(candidate => candidate.id === 'prerequisite-batch-boundary');
    if (!shape || shape.edits.length < 2) throw new Error('UNKNOWN: no prerequisite-batch-boundary shape with two edits');
    const initial = Object.fromEntries(Object.entries(shape.initial));
    const background = codeIgniterControllers(size);
    for (const file of Object.keys(background)) if (file in initial) throw new Error(`UNKNOWN: background ${file} is a shape file`);
    return { files: { ...initial, ...background }, background: Object.keys(background), edits: [shape.edits[0]!, shape.edits[1]!] };
  },
};

const ROWS: Row[] = [
  pythonRow('framework django (B3)', true),
  pythonRow('M2 python files grow', false),
  expressRow,
  codeIgniterRow,
  ambientGoRow,
  ...LANGUAGES.map(languageRow),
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
type Scans = Record<WholeScan, Tally>;
const emptyScans = (): Scans => Object.fromEntries(WHOLE_SCANS.map(scan => [scan, { calls: 0, rows: 0 }])) as Scans;
const total = (scans: Scans, field: keyof Tally) => WHOLE_SCANS.reduce((sum, scan) => sum + scans[scan][field], 0);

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
  wholeScanCalls: number;
  wholeScanRows: number;
  scans: { resolve: Scans; outside: Scans };
  scanSites: Record<string, number>;
  selectedBy: unknown[];
  discovery: { inputsHashed: number[]; replay: unknown[] };
  revalidation: { witnessesChecked: number[]; snapshots: number };
  methods: { attempts: number; resolveOneCalls: number; pythonFingerprints: number; wholeScanCalls: number; route: string | null };
  record: SyncRecord | null;
  recordScanNames: string[] | null;
  population: { files: number; nodes: number; references: number | null };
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
 * record when the build writes one, give attempts, `resolveOne` calls, whole
 * scans inside `resolveAndPersistBatched` (b1's resolve window) and Python
 * fingerprints (b1's rule: a call with no list or a nonempty one).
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
  const scans = { resolve: emptyScans(), outside: emptyScans() };
  /** Where each whole scan inside the resolve window was called from: the first source frames past QueryBuilder. */
  const scanSites: Record<string, number> = {};
  const python = { calls: 0, paths: 0 };
  const restore: (() => void)[] = [];
  const track = <T extends { mockRestore(): void }>(spy: T): T => { restore.push(() => spy.mockRestore()); return spy; };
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
    for (const scan of WHOLE_SCANS) {
      const original = QueryBuilder.prototype[scan] as (this: QueryBuilder, ...args: unknown[]) => unknown;
      track(vi.spyOn(QueryBuilder.prototype, scan).mockImplementation(function (this: QueryBuilder, ...args: unknown[]) {
        const tally = (resolving > 0 ? scans.resolve : scans.outside)[scan];
        tally.calls++;
        if (resolving > 0) {
          const site = (new Error().stack ?? '').split('\n').slice(2).map(line => line.trim())
            .filter(line => line.includes('/src/') && !line.includes('/src/db/queries.')).slice(0, 3)
            .map(line => line.replace(/\(.*?\/src\//, '(src/')).join(' < ');
          scanSites[`${scan} < ${site}`] = (scanSites[`${scan} < ${site}`] ?? 0) + 1;
        }
        const value = original.apply(this, args);
        if (Array.isArray(value)) { tally.rows += value.length; return value; }
        return (function* () { for (const item of value as Iterable<unknown>) { tally.rows++; yield item; } })();
      } as never));
    }
    const fingerprint = ReferenceResolver.prototype.getPythonRootFingerprint;
    track(vi.spyOn(ReferenceResolver.prototype, 'getPythonRootFingerprint').mockImplementation(function (
      this: ReferenceResolver, list?: readonly string[]) {
      if (!list || list.length > 0) python.calls++;
      python.paths += list?.length ?? 0;
      return fingerprint.call(this, list);
    }));
    const timed = track(vi.spyOn(ReferenceResolver.prototype as unknown as { resolveOneTimed(...args: unknown[]): unknown }, 'resolveOneTimed'));
    const resolveOne = track(vi.spyOn(ReferenceResolver.prototype, 'resolveOne'));

    const started = performance.now();
    const refused = await syncShared(checkout).then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)));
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
    const methods = { attempts, resolveOneCalls, pythonFingerprints: python.calls, wholeScanCalls: total(scans.resolve, 'calls'), route: methodRoute };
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
      wholeScanCalls: fromRecord && recordScans ? Object.values(recordScans).reduce((sum, n) => sum + n, 0) : total(scans.resolve, 'calls'),
      wholeScanRows: total(scans.resolve, 'rows'),
      scans,
      scanSites,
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

/** The background's share of the base: files, nodes and raw references (all of them, resolved or not) in those files. */
function population(base: string, background: readonly string[]) {
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    const marks = background.map(() => '?').join(',');
    const count = (sql: string) => Number(db.prepare(sql).get(...background)?.n ?? 0);
    return {
      files: count(`SELECT COUNT(*) AS n FROM files WHERE path IN (${marks})`),
      nodes: count(`SELECT COUNT(*) AS n FROM nodes WHERE file_path IN (${marks})`),
      references: count(`SELECT COUNT(*) AS n FROM raw_unresolved_refs WHERE file_path IN (${marks})`),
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

/** M6: the built CLI syncs one more edit; a preload writes the process's maxRSS (KiB) on exit. */
function cliMaxRss(root: string, directory: string) {
  if (!fs.existsSync(BIN)) return { skipped: `no ${path.relative(process.cwd(), BIN)}` };
  const out = path.join(directory, 'max-rss.txt');
  const preload = path.join(directory, 'max-rss.cjs');
  fs.writeFileSync(preload, `process.on('exit', () => { require('node:fs').writeFileSync(${JSON.stringify(out)}, String(process.resourceUsage().maxRSS)); });\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1', CODEGRAPH_TELEMETRY: '0',
    DO_NOT_TRACK: '1', NO_COLOR: '1' };
  delete env.CODEGRAPH_SYNC_RECORD;
  delete env.CODEGRAPH_SYNC_RECORD_ID;
  const started = Date.now();
  const run = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, BIN, 'sync', root], { env, encoding: 'utf8', timeout: 180_000 });
  return {
    status: run.status, maxRSSKiB: fs.existsSync(out) ? Number(fs.readFileSync(out, 'utf8')) : null, ms: Date.now() - started,
    ...(run.status === 0 ? {} : { output: `${run.stdout ?? ''}${run.stderr ?? ''}`.slice(-600) }),
  };
}

async function measureRow(row: Row, options: { forceExact?: boolean; rss?: boolean } = {}): Promise<Sample[]> {
  const samples: Sample[] = [];
  for (const size of SIZES) {
    const built = row.build(size);
    const { checkout, directory, base } = await fixture(built.files);
    apply(checkout.root, built.edits[0]);
    const measured = await measuredSync(checkout, directory, base, String(size), new Set(built.background), options.forceExact ?? false);
    const counted = population(base, built.background);
    let cli: unknown = null;
    if (options.rss !== false && measured.refused === null) {
      apply(checkout.root, built.edits[1]);
      cli = cliMaxRss(checkout.root, directory);
    }
    samples.push({ size, ...measured, population: counted, cli });
  }
  return samples;
}

function publish(title: string, samples: Sample[]): string {
  const evidence = JSON.stringify(samples);
  console.log(`R9_GROWTH ${title} ${evidence}`);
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

/** Everything a row fails on, so one run shows every reason at once. */
function keyedProblems(row: Row, samples: Sample[]): string[] {
  const problems = [...populationProblems(samples), ...recordProblems(samples)];
  for (const sample of samples) {
    if (sample.refused !== null) problems.push(`sync refused at ${sample.size}: ${sample.refused}`);
    else if (sample.route !== 'keyed' && !(row.fallbackOwner?.reason.test(sample.reason ?? '') ?? false)) {
      problems.push(`route at ${sample.size}: ${sample.route} (${sample.reason})`);
    }
  }
  const keyed = samples.filter(sample => sample.refused === null && sample.route === 'keyed');
  if (keyed.length === samples.length) {
    const runs = samples.map(sample => sample.cli as { status?: number | null; maxRSSKiB?: number | null; skipped?: string } | null);
    for (const [i, run] of runs.entries()) {
      if (run && !run.skipped && (run.status !== 0 || !run.maxRSSKiB)) problems.push(`UNKNOWN: CLI sync at ${samples[i]!.size}: ${JSON.stringify(run)}`);
    }
    const rss = runs.map(run => run?.maxRSSKiB ?? null);
    if (rss.every(value => value) && rss.at(-1)! > rss[0]! * RSS_GROWTH_BOUND) {
      problems.push(`maxRSS grows with the background by more than ${RSS_GROWTH_BOUND}x: ${JSON.stringify(samples.map((sample, i) => [sample.size, rss[i]]))}`);
    }
  }
  for (const [counter, bound] of BOUNDED) {
    for (const sample of keyed) if (sample[counter] === null) problems.push(`UNKNOWN: ${counter} not measured at ${sample.size}`);
    const values = keyed.map(sample => sample[counter]);
    const first = keyed[0]?.size === SIZES[0] ? values[0] ?? null : null;
    if (first !== null && values.some(value => value !== null && value > first)) {
      problems.push(`${counter} grows with the background: ${JSON.stringify(samples.map(sample => [sample.size, sample[counter]]))}`);
    }
    const over = keyed.filter(sample => (sample[counter] ?? 0) > bound);
    if (over.length) problems.push(`${counter} above bound ${bound}: ${over.map(sample => `${sample[counter]} at ${sample.size}`).join(', ')}`);
  }
  for (const sample of keyed) {
    if (sample.wholeScanCalls > 0) {
      const scans = sample.scans.resolve;
      const named = WHOLE_SCANS.filter(scan => scans[scan].calls).map(scan => `${scan} ${scans[scan].calls} calls/${scans[scan].rows} rows`);
      problems.push(`whole scans during resolve at ${sample.size}: ${sample.wholeScanCalls} calls (${named.join(', ')})`);
    }
    if (sample.pythonFingerprints > 0) {
      problems.push(`wholeProjectPythonFingerprints at ${sample.size}: ${sample.pythonFingerprints} (paths ${sample.pythonFingerprintPaths})`);
    }
  }
  return problems;
}

function fail(problems: string[], evidence: string): void {
  if (problems.length) throw new Error(`${problems.join('\n')}\nevidence ${evidence}`);
}

// ---------------------------------------------------------------------------
// Rows.

test.runIf(process.platform === 'linux').each(ROWS.map(row => [row.title, row] as const))('%s', async (title, row) => {
  const samples = await measureRow(row);
  fail(keyedProblems(row, samples), publish(title, samples));
}, 900_000);

test.runIf(process.platform === 'linux')('batch boundary', async () => {
  const samples = await measureRow(batchBoundaryRow);
  fail(keyedProblems(batchBoundaryRow, samples), publish(batchBoundaryRow.title, samples));
}, 1_200_000);

// ---------------------------------------------------------------------------
// Controls: each must see growth, or the bounds above prove nothing.

// C1: the same rows forced onto exact replay re-resolve the background, so every counter it
// reaches grows with the size: attempts, `resolveOne` calls, background attempts, and the
// whole-scan rows inside the resolve window. The exact path fingerprints the Python roots with
// no list (no paths to count), which b1's rule counts as whole-project: it must be seen at every
// size, as the scan calls must.
const forcedRows = [
  ['python', ROWS[1]!, ['attempts', 'resolveOneCalls', 'backgroundAttempts', 'pythonFingerprints']],
  ['go', ambientGoRow, ['attempts', 'resolveOneCalls', 'backgroundAttempts', 'wholeScanRows', 'wholeScanCalls']],
] as const;

test.runIf(process.platform === 'linux').each(forcedRows)('control: forced exact grows (%s)', async (name, row, counters) => {
  const samples = await measureRow(row, { forceExact: true, rss: false });
  const problems = [...populationProblems(samples)];
  for (const sample of samples) {
    if (sample.refused !== null) problems.push(`sync refused at ${sample.size}: ${sample.refused}`);
    else if (!sample.runs.length || sample.runs.some(run => run.route === 'keyed')) {
      problems.push(`UNKNOWN: forced replay did not run exact at ${sample.size}: ${JSON.stringify(sample.runs)}`);
    }
  }
  for (const counter of counters) {
    const values = samples.map(sample => sample[counter]);
    if (counter === 'pythonFingerprints' || counter === 'wholeScanCalls') {
      if (!values.every(value => value > 0)) problems.push(`control saw no ${counter}: ${JSON.stringify(values)}`);
    } else if (!strictlyGrowing(values)) {
      problems.push(`control did not grow: ${counter} ${JSON.stringify(values)}`);
    }
  }
  fail(problems, publish(`control forced exact ${name}`, samples));
}, 900_000);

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
  fail(problems, publish(fanOutRow.title, samples));
}, 900_000);
