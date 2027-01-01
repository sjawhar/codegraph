/**
 * INFRA-6812 R9 repair plan, PR c2 (twelfth change log; ruling 200): a keyed
 * shared sync does no framework-detection work that grows with the
 * background population, and heals zero-node rows only for the files it
 * extracts.
 *
 * Framework detection runs twice on a keyed sync: extraction
 * (`ExtractionOrchestrator.ensureDetectedFrameworks`, every detector over the
 * scanned file list and the files it reads) and resolution
 * (`ReferenceResolver.initialize` -> `detectFrameworks`, every detector over
 * `QueryBuilder.getAllFilePaths`). The count is taken over the whole
 * `syncShared` call: the QueryBuilder whole scans by origin (from the stack),
 * every framework `detect` call, every `detectFrameworks` call and every
 * direct `declaredDependencies` call, each by side.
 *
 * An edit outside every detection input must reuse the predecessor's
 * detection: no detector runs, no whole scan, the keyed route, and the graph
 * and framework metadata of a fresh index of the target. Each re-detection
 * trigger has a test whose change moves the framework set: the sync re-detects,
 * keeps today's exit for a framework-set change, and matches a fresh index.
 * The positive control forces exact replay on the same edits, so a zero is not
 * the reading of a blind instrument.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import * as frameworks from '../src/resolution/frameworks';
import * as packageDeps from '../src/resolution/frameworks/package-deps';
import type { FrameworkResolver } from '../src/resolution/types';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import * as init from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { generationDirectory, openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/keyed-detection-scans';
const RECORD_KEY = 'shared_framework_detection';
const FRAMEWORK_KEYS = ['frameworks_at_index', 'resolver_frameworks_at_index'] as const;
const BACKGROUND = 12;

type Side = 'extraction' | 'resolver' | 'other';
type Origin = 'detection' | 'heal' | 'other';

interface Scan { name: 'getAllFilePaths' | 'getAllFiles'; origin: Origin; rows: number; stack: string }
interface DetectionWork {
  syncs: number;
  scans: Scan[];
  detects: { framework: string; side: Side }[];
  detectFrameworks: Side[];
  declared: Side[];
  /** Each whole file-list read a detection made through its context, with the rows it returned. */
  fileLists: { side: Side; rows: number }[];
  /** `ExtractionOrchestrator.indexAll` calls: a sync that makes none extracted no file. */
  extractions: number;
  /** `ExtractionOrchestrator.detectFrameworkNames` calls: the frameworks a replay stamps (part a, b52f5b30d). */
  stamps: number;
}

function stackOf(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const stack = (new Error().stack ?? '').split('\n').slice(2).map(line => line.trim()).join(' < ');
  Error.stackTraceLimit = limit;
  return stack;
}

function sideOf(stack: string): Side {
  if (/\.ensureDetectedFrameworks \(/.test(stack)) return 'extraction';
  if (/ReferenceResolver\.initialize \(/.test(stack)) return 'resolver';
  return 'other';
}

function originOf(stack: string): Origin {
  if (/\.healZeroNodeRows \(/.test(stack)) return 'heal';
  if (/\bdetectFrameworks \(|\.ensureDetectedFrameworks \(|\bdeclaredDependencies \(|ReferenceResolver\.initialize \(/.test(stack)) {
    return 'detection';
  }
  return 'other';
}

/** Count detection work while a shared sync runs, by wrapping each reader; every wrapper returns the original answer. */
function countDetectionWork(): DetectionWork {
  let open = 0;
  const work: DetectionWork = {
    syncs: 0, scans: [], detects: [], detectFrameworks: [], declared: [], fileLists: [], extractions: 0, stamps: 0,
  };
  for (const name of ['getAllFilePaths', 'getAllFiles'] as const) {
    const original = QueryBuilder.prototype[name] as (this: QueryBuilder) => unknown[];
    vi.spyOn(QueryBuilder.prototype, name).mockImplementation(function (this: QueryBuilder) {
      const answer = original.apply(this);
      if (open > 0) {
        const stack = stackOf();
        work.scans.push({ name, origin: originOf(stack), rows: answer.length, stack });
      }
      return answer as never;
    });
  }
  for (const framework of frameworks.getAllFrameworkResolvers()) {
    const detect = framework.detect;
    vi.spyOn(framework, 'detect').mockImplementation(function (this: FrameworkResolver, context) {
      if (open > 0) work.detects.push({ framework: framework.name, side: sideOf(stackOf()) });
      return detect.call(this, context);
    });
  }
  const detectAll = frameworks.detectFrameworks;
  vi.spyOn(frameworks, 'detectFrameworks').mockImplementation(context => {
    if (open === 0) return detectAll(context);
    const side = sideOf(stackOf());
    work.detectFrameworks.push(side);
    // Every detector reads the file list through this context: count each whole-list read and its rows.
    const listed = new Proxy(context, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (property !== 'getAllFiles' || typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const files = Reflect.apply(value, target, args) as readonly string[];
          work.fileLists.push({ side, rows: files.length });
          return files;
        };
      },
    });
    return detectAll(listed);
  });
  const declared = packageDeps.declaredDependencies;
  vi.spyOn(packageDeps, 'declaredDependencies').mockImplementation(context => {
    if (open > 0) work.declared.push(sideOf(stackOf()));
    return declared(context);
  });
  const indexAll = ExtractionOrchestrator.prototype.indexAll;
  vi.spyOn(ExtractionOrchestrator.prototype, 'indexAll').mockImplementation(function (
    this: ExtractionOrchestrator, ...args: Parameters<ExtractionOrchestrator['indexAll']>) {
    if (open > 0) work.extractions++;
    return indexAll.apply(this, args);
  });
  const detectFrameworkNames = ExtractionOrchestrator.prototype.detectFrameworkNames;
  vi.spyOn(ExtractionOrchestrator.prototype, 'detectFrameworkNames').mockImplementation(function (
    this: ExtractionOrchestrator, ...args: Parameters<ExtractionOrchestrator['detectFrameworkNames']>) {
    if (open > 0) work.stamps++;
    return detectFrameworkNames.apply(this, args);
  });
  const sync = init.syncShared;
  vi.spyOn(init, 'syncShared').mockImplementation(async (...args) => {
    work.syncs++;
    open++;
    try { return await sync(...args); } finally { open--; }
  });
  return work;
}

interface Exit { route?: string; reason?: string; publicationFallback?: string }
const exitOf = (exit: Exit) => exit.route === 'keyed' && !exit.reason ? 'keyed' : exit.reason ?? exit.publicationFallback ?? 'unknown';

interface Graph { edges: string[]; refs: string[]; frameworks: Record<string, string | null> }
const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;

function readGraph(db: SqliteDatabase): Graph {
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  const metadata = db.prepare('SELECT value FROM project_metadata WHERE key = ?');
  return {
    edges: rows(EDGES), refs: rows(REFS),
    frameworks: Object.fromEntries(FRAMEWORK_KEYS.map(key => [key, (metadata.get(key)?.value as string | undefined) ?? null])),
  };
}

interface Case {
  files: Record<string, string>;
  change: Record<string, string | null>;
  /** Detectors registered for the whole case: base build, sync and the fresh index. */
  detectors?: FrameworkResolver[];
  /** Remove the detection record from the base before the checkout opens it (a base an older engine built). */
  withoutRecord?: boolean;
  /** A framework neither the base nor the fresh index of the changed tree detects. */
  absent?: string;
}

/** The resolver's framework set as `resolver_frameworks_at_index` stores it. */
const frameworkSet = (value: string | null | undefined): string[] => JSON.parse(value ?? '[]') as string[];

interface CaseRun {
  exits: Exit[];
  work: DetectionWork;
  synced: Graph;
  target: Graph;
  baseFrameworks: string | null;
  baseRecord: string | null;
  syncedRecord: string | null;
}

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) { fs.rmSync(target); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

/** A committed checkout of `files` in a configured shared store, and the base the base build made of it. */
async function buildFixtureBase(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-keyed-detection-'));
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
  writeFiles(root, files);
  git(root, ['add', '--all', '--force']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('The shared fixture was not configured');
  const { generation } = await buildBase(repo);
  const basePath = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  return { directory, root, checkout, generation, basePath };
}

async function runCase(spec: Case, mode: 'keyed' | 'forced-exact' = 'keyed'): Promise<CaseRun> {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const registry = frameworks.getAllFrameworkResolvers();
  for (const detector of spec.detectors ?? []) frameworks.registerFrameworkResolver(detector);
  try {
    const { directory, root, checkout, generation, basePath } = await buildFixtureBase(spec.files);
    const mode0 = fs.statSync(basePath).mode & 0o777;
    fs.chmodSync(basePath, mode0 | 0o200);
    let baseFrameworks: string | null;
    let baseRecord: string | null;
    try {
      const base = createDatabase(basePath).db;
      try {
        const metadata = base.prepare('SELECT value FROM project_metadata WHERE key = ?');
        baseFrameworks = (metadata.get('resolver_frameworks_at_index')?.value as string | undefined) ?? null;
        baseRecord = (metadata.get(RECORD_KEY)?.value as string | undefined) ?? null;
        if (spec.withoutRecord) base.prepare('DELETE FROM project_metadata WHERE key = ?').run(RECORD_KEY);
      } finally { base.close(); }
    } finally { fs.chmodSync(basePath, mode0); }
    expect(await init.initShared(checkout)).toBe(generation);

    writeFiles(root, spec.change);
    const exits: Exit[] = [];
    const original = replay.replayOverlay;
    vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await original({ ...options, measureReplayWork: true, ...(mode === 'forced-exact' ? { forceExactReplay: true } : {}) });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
      exits.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason,
        publicationFallback: work.sparsePublicationFallback });
      return result;
    });
    const work = countDetectionWork();
    expect(await init.syncShared(checkout)).toBe(generation);
    vi.restoreAllMocks();
    vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));

    const { connection, status } = openSharedIndex(checkout);
    if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
    let synced: Graph;
    let syncedRecord: string | null;
    try {
      synced = readGraph(connection.getDb());
      syncedRecord = (connection.getDb().prepare('SELECT value FROM project_metadata WHERE key = ?')
        .get(RECORD_KEY)?.value as string | undefined) ?? null;
    } finally { connection.close(); }

    // A fresh plain index of the target: a clone of the commit plus the change.
    const oracle = path.join(directory, 'oracle');
    git(directory, ['clone', '-q', '--no-hardlinks', root, oracle]);
    writeFiles(oracle, spec.change);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, 'unused-store'));
    const graph = await CodeGraph.init(oracle);
    try {
      expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    } finally { graph.close(); }
    const db = createDatabase(getDatabasePath(oracle), { readOnly: true }).db;
    let target: Graph;
    try { target = readGraph(db); } finally { db.close(); }
    return { exits, work, synced, target, baseFrameworks, baseRecord, syncedRecord };
  } finally {
    for (const detector of spec.detectors ?? []) {
      const index = registry.indexOf(detector);
      if (index >= 0) registry.splice(index, 1);
    }
  }
}

function log(check: string, label: string, run: CaseRun): void {
  console.log(JSON.stringify({
    check, label, exits: run.exits, syncs: run.work.syncs,
    scans: run.work.scans.map(({ name, origin, rows }) => ({ name, origin, rows })),
    detects: run.work.detects.length, detectSides: [...new Set(run.work.detects.map(d => d.side))],
    detectFrameworks: run.work.detectFrameworks, declared: run.work.declared,
    fileLists: run.work.fileLists, extractions: run.work.extractions, stamps: run.work.stamps,
    baseFrameworks: run.baseFrameworks, targetFrameworks: run.target.frameworks, syncedFrameworks: run.synced.frameworks,
    baseRecord: run.baseRecord, syncedRecord: run.syncedRecord,
    calls: run.work.scans.filter(scan => scan.origin !== 'other').map(scan => `${scan.name} [${scan.origin}] < ${scan.stack}`),
  }));
}

/** The published graph and framework metadata equal a fresh index of the target. */
function expectFreshParity(run: CaseRun): void {
  expect(run.target.edges.length, 'the target oracle has edges').toBeGreaterThan(0);
  expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
  expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
  expect(run.synced.frameworks, 'published framework metadata against a fresh index of the target').toEqual(run.target.frameworks);
}

const detectionScans = (work: DetectionWork, origin: Origin) =>
  work.scans.filter(scan => scan.origin === origin).map(scan => `${scan.name} (${scan.rows} rows) < ${scan.stack}`);

// Background files every case carries: a Go package of unrelated calls.
const background: Record<string, string> = { 'go.mod': 'module example.com/background\n\ngo 1.22\n' };
for (let i = 0; i < BACKGROUND; i++) {
  background[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\nfunc unrelatedTarget${i}() {}\n`;
}
const provider = 'def existing_action():\n    return 1\n';
const python = {
  'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
  'changing_provider.py': provider,
};
const providerEdit = { 'changing_provider.py': `${provider}\ndef new_action():\n    return 2\n` };
const mount = (prefix: string) => `import express from 'express';
import routes from './routes';
const app = express();
app.use('${prefix}', routes);
`;

// Growth test (c)'s TypeScript and Scala rows (Job c2-integ-growth1 at 118e698c, UID
// 0faa0a34-cdda-406b-bad4-d201ba1a11f4): files of functions that call the one before them.
const typescriptFile = (name: string, count: number) => Array.from({ length: count }, (_, i) =>
  `export function ${name}${i}(x: string): string {\n  return ${i ? `${name}${i - 1}(x)` : 'x'};\n}\n`).join('\n');
const scalaObject = (name: string, count: number) => `object ${name} {\n${Array.from({ length: count }, (_, i) =>
  `  def thing${i}(x: String): String = ${i ? `thing${i - 1}(x)` : 'x'}\n`).join('')}}\n`;
const typescriptProject = (count: number): Record<string, string> => Object.fromEntries(
  Array.from({ length: count }, (_, i) => [`lib/big${i}.ts`, typescriptFile(`big${i}_`, 3)]));
// Growth test (c)'s angularRouteTable row: an Angular app whose route files are named `*.routes.ts`.
// Express's detector read every file whose path holds `routes`, so each was a detection source.
const angularRoutes = (name: string, page: string) => `import { Routes } from '@angular/router';\n\n` +
  `export class ${page} {}\n\nexport const ${name}Routes: Routes = [\n  { path: '${name}', component: ${page} },\n];\n`;
const angularProject = (count: number): Record<string, string> => ({
  'package.json': '{"dependencies":{"@angular/core":"*","@angular/router":"*"}}\n',
  ...Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/app/pad${i}.routes.ts`, angularRoutes(`pad${i}`, `Pad${i}Page`)])),
});

/** Edits outside every detection input, each in a project with a detected framework. */
const unrelated: Record<string, Case> = {
  // The keyed Go sync of b1's record test, beside the background package (framework `go`).
  Go: {
    files: {
      ...background,
      'hook.go': 'package background\n\ntype Hook struct {\n    Run any\n}\n\nfunc checkHook() { checkWiring() }\n',
      'dispatch.go': 'package background\nfunc dispatchLater(h *Hook) { h.Run() }\nfunc dispatchEarlier(h *Hook) { h.Run() }\nfunc checkWiring() {}\n',
      'wiring.go': 'package background\nfunc first() {}\nfunc second() {}\nfunc newHook() *Hook {\n    checkWiring()\n    return &Hook{Run: first}\n}\n',
    },
    change: { 'hook.go': 'package background\n\ntype Hook struct {\n    Run func()\n}\n\nfunc checkHook() { checkWiring() }\n' },
  },
  // Django by `manage.py` (review control B3's shape): the provider gains the function the reader calls.
  Django: { files: { ...background, ...python, 'manage.py': 'import os\n' }, change: providerEdit },
  // Express and React by package.json (review control B7's shape), with a Python edit.
  Express: {
    files: {
      ...background, ...python,
      'package.json': JSON.stringify({ dependencies: { express: '^5.0.0', react: '^19.0.0' } }),
      'app.ts': mount('/'),
      'routes.ts': "import { Router } from 'express';\nconst routes = Router();\nfunction item(req, res) { res.send('item'); }\n" +
        "routes.get('/item', item);\nexport default routes;\n",
    },
    change: providerEdit,
  },
  // A TypeScript edit: React Native's detector read every `.ts` file among the first 200, so the edited
  // file was a detection source and both sides detected again. No file holds a bridge marker.
  TypeScript: {
    files: { ...background, ...typescriptProject(3), 'app/solo.ts': typescriptFile('solo', 3) },
    change: { 'app/solo.ts': typescriptFile('solo', 4) },
    absent: 'react-native-bridge',
  },
  // A Scala edit that changes the `object Solo` row: cics read every `module` node to find a COBOL
  // one, and a Scala `object` is a `module` node, so the resolver detected again. cics detects on a
  // COBOL module only, so it is in neither set.
  Scala: {
    files: { ...background, 'lib/Big0.scala': scalaObject('Big0', 3), 'app/Solo.scala': scalaObject('Solo', 3) },
    change: { 'app/Solo.scala': scalaObject('Solo', 4) },
    absent: 'cics',
  },
  // Growth test (c)'s angularRouteTable edit (diagnostic Job c2l2-detect2-diag2, UID
  // 7704acc8-414f-4c55-b906-d61211300796): a comment appended to a route file, which Express's
  // detector read because its path holds `routes`. No file holds an Express marker.
  Angular: {
    files: { ...background, ...angularProject(3), 'src/app/edit.routes.ts': angularRoutes('edit', 'EditPage') },
    change: { 'src/app/edit.routes.ts': `${angularRoutes('edit', 'EditPage')}/* edit 1 */\n` },
    absent: 'express',
  },
};

describe.runIf(process.platform === 'linux')('a keyed sync outside every detection input reuses the detection', () => {
  test.each(Object.keys(unrelated))('a keyed %s sync runs no detector, scans no file list and matches a fresh index', async name => {
    const run = await runCase(unrelated[name]!);
    log('keyed-detection-scans', name, run);
    expect(run.work.syncs, 'shared syncs inside the count').toBe(1);
    expect.soft({
      detectionScans: detectionScans(run.work, 'detection'),
      healScans: detectionScans(run.work, 'heal'),
      detects: run.work.detects.map(({ framework, side }) => `${side}:${framework}`),
      detectFrameworks: run.work.detectFrameworks,
      declared: run.work.declared,
    }, 'detection and heal work while the keyed sync ran').toEqual({
      detectionScans: [], healScans: [], detects: [], detectFrameworks: [], declared: [],
    });
    expect(run.exits.map(exitOf), JSON.stringify(run.exits)).toEqual(['keyed']);
    expectFreshParity(run);
    expect(run.target.frameworks.resolver_frameworks_at_index, 'the fixture detects a framework').not.toBe('[]');
    const absent = unrelated[name]!.absent;
    if (absent) {
      expect(frameworkSet(run.baseFrameworks), `${absent} before the change`).not.toContain(absent);
      expect(frameworkSet(run.target.frameworks.resolver_frameworks_at_index), `${absent} after the change`).not.toContain(absent);
    }
  }, 240_000);
});

describe.runIf(process.platform === 'linux')('control: forced exact replay reaches the counters', () => {
  test.each(Object.keys(unrelated))('control: a forced exact %s sync counts detection work', async name => {
    const run = await runCase(unrelated[name]!, 'forced-exact');
    log('forced-exact-detection-scans', name, run);
    expect(run.work.syncs).toBe(1);
    expect(detectionScans(run.work, 'detection').length, 'detection getAllFilePaths and getAllFiles').toBeGreaterThan(0);
    // healZeroNodeRows no longer scans on any selectFiles stage; its instrument control is the orchestrator-level test below.
    expect(new Set(run.work.detects.map(d => d.side)), 'detectors ran on both sides').toEqual(new Set(['extraction', 'resolver']));
    expect(run.work.detectFrameworks).toEqual(expect.arrayContaining(['extraction', 'resolver']));
    expect(run.work.declared).toContain('extraction');
    expectFreshParity(run);
  }, 240_000);
});

/**
 * A keyed sync whose change is a tracked file that is no source extracts no
 * file, yet stamps the frameworks a fresh index writes (part a, b52f5b30d:
 * `stampReplayMetadata` -> `ExtractionOrchestrator.detectFrameworkNames` over
 * the scanned source list). When no detection input changed, that stamp takes
 * the detection the sync reused (`useDetection`) instead of running every
 * detector over the whole list, and the record it keeps is the reused one.
 */
const notes = (text: string) => ({ 'docs/notes.txt': `${text}\n` });
const unextracted: Record<string, Case> = Object.fromEntries((['Django', 'Express'] as const).map(name => [name, {
  files: { ...unrelated[name]!.files, ...notes('Release notes') },
  change: notes('Release notes, second draft'),
}]));
const extractionPart = (record: string | null) => (JSON.parse(record ?? 'null') as { extraction?: unknown } | null)?.extraction;

describe.runIf(process.platform === 'linux')('a keyed sync that extracts no file stamps the reused detection', () => {
  test.each(Object.keys(unextracted))('a keyed %s sync of a non-source file runs no detector and keeps the reused record', async name => {
    const run = await runCase(unextracted[name]!);
    log('keyed-unextracted-detection', name, run);
    expect(run.work.syncs, 'shared syncs inside the count').toBe(1);
    expect(run.exits.map(exitOf), JSON.stringify(run.exits)).toEqual(['keyed']);
    expect(run.work.extractions, 'extraction runs while the keyed sync ran (none: it extracts no file)').toBe(0);
    expect(run.work.stamps, 'UNKNOWN: the sync never stamped frameworks through detectFrameworkNames').toBeGreaterThan(0);
    expect.soft({
      fileLists: run.work.fileLists,
      detectionScans: detectionScans(run.work, 'detection'),
      detects: run.work.detects.map(({ framework, side }) => `${side}:${framework}`),
      detectFrameworks: run.work.detectFrameworks,
      declared: run.work.declared,
    }, 'detection work while the keyed sync ran').toEqual({
      fileLists: [], detectionScans: [], detects: [], detectFrameworks: [], declared: [],
    });
    expect(extractionPart(run.baseRecord), "the base's extraction detection record").toBeTruthy();
    expect(extractionPart(run.syncedRecord), 'the published extraction record against the one the sync reused')
      .toEqual(extractionPart(run.baseRecord));
    expectFreshParity(run);
    expect(run.target.frameworks.resolver_frameworks_at_index, 'the fixture detects a framework').not.toBe('[]');
  }, 240_000);

  test.each(Object.keys(unextracted))('control: a forced exact %s sync of the same file reads the list in extraction detection', async name => {
    const run = await runCase(unextracted[name]!, 'forced-exact');
    log('forced-exact-unextracted-detection', name, run);
    expect(run.work.syncs).toBe(1);
    expect(run.work.fileLists.filter(list => list.side === 'extraction' && list.rows > 0).length,
      "whole file-list reads by extraction's detection").toBeGreaterThan(0);
    expectFreshParity(run);
  }, 240_000);
});

// Detectors registered by the trigger tests below, each reading the project one way.
const directoryProbe: FrameworkResolver = {
  name: 'detection-probe-directory',
  detect: context => (context.listDirectories?.('plugins') ?? []).length > 0,
  resolve: () => null,
};
const kindProbe: FrameworkResolver = {
  name: 'detection-probe-kind',
  detect: context => context.getNodesByKind('class').some(node => node.name === 'DetectionProbe'),
  resolve: () => null,
};
const opaqueProbe: FrameworkResolver = {
  name: 'detection-probe-opaque',
  detect: context => context.getNodesByName('OpaqueProbe').length > 0,
  resolve: () => null,
};
const languageKindProbe: FrameworkResolver = {
  name: 'detection-probe-language-kind',
  detect: context => (context.getNodeNamesOfKinds?.('python', ['class']) ?? []).includes('DetectionProbe'),
  resolve: () => null,
};

const setupPy = (requires: string) => `from setuptools import setup\n\nsetup(name="example", install_requires=[${requires}])\n`;
const terraform = 'variable "region" {\n  default = "us-east-1"\n}\n\nlocals {\n  zone = var.region\n}\n';
// A Java package without Spring: each class calls its own helper.
const javaClass = (i: number, annotation = '') =>
  `package example;\n\n${annotation}public class Plain${i} {\n    void run${i}() { helper${i}(); }\n    void helper${i}() {}\n}\n`;
const javaProject = (count: number): Record<string, string> => Object.fromEntries(
  Array.from({ length: count }, (_, i) => [`src/main/java/example/Plain${i}.java`, javaClass(i)]));
// A COBOL copybook (data items, no program) and the same file as a program: cics detects a COBOL `module` node.
const copybook = '       01  WS-VARS.\n           05  WS-NAME            PIC X(04).\n';
const cobolProgram = '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PROGA.\n       PROCEDURE DIVISION.\n       P1.\n' +
  '           DISPLAY "HI".\n';
const turboModuleSpec = "import { TurboModuleRegistry } from 'react-native';\n\nexport interface Spec {}\n\n" +
  "export default TurboModuleRegistry.get<Spec>('Geo');\n";

/** Changes that move the framework set, one per re-detection trigger, with the exit today's code takes. */
const triggers: Record<string, Case & { exit: string; adds?: string }> = {
  // Detection read `requirements.txt` while it was absent.
  'an absent manifest that appears': {
    files: { ...background, ...python }, change: { 'requirements.txt': 'django\n' }, exit: 'changed-inherited-resolver-input',
  },
  // Detection read the whole file list; `.tf` files add Terraform.
  'a path added to the indexed list': {
    files: { ...background, ...python }, change: { 'infra/main.tf': terraform }, exit: 'changed-post-extract-scope',
  },
  // Detection listed `plugins/`; a directory added under it adds the probe framework. The listing is a
  // witnessed input (input-reader.ts `listDirectories` -> `input.list`), so the sync leaves for exact replay.
  'a path added under a listed directory': {
    files: { ...background, ...python, 'plugins/README.go': 'package plugins\n' },
    change: { 'plugins/first/plugin.go': 'package first\nfunc Plugin() {}\n' },
    detectors: [directoryProbe], exit: 'changed-inherited-resolver-input',
  },
  // `.gitignore` stops excluding `infra/`, so a tracked `.tf` file becomes indexed.
  'a path that becomes indexed': {
    files: { ...background, ...python, '.gitignore': 'infra/\n', 'infra/main.tf': terraform },
    change: { '.gitignore': '# nothing ignored\n' }, exit: 'changed-post-extract-scope',
  },
  // Detection read `setup.py`, an indexed source; it now requires Django.
  'a changed source': {
    files: { ...background, ...python, 'setup.py': setupPy('') }, change: { 'setup.py': setupPy('"django"') },
    exit: 'changed-post-extract-scope',
  },
  // Detection read every `class` node; the provider gains the class the probe looks for.
  'a changed row of a read kind': {
    files: { ...background, ...python }, change: { 'changing_provider.py': `${provider}\nclass DetectionProbe:\n    pass\n` },
    detectors: [kindProbe], exit: 'changed-post-extract-scope',
  },
  // Detection read the Python `class` nodes' names; the provider gains the class the probe looks for.
  'a changed row of a kind read in one language': {
    files: { ...background, ...python }, change: { 'changing_provider.py': `${provider}\nclass DetectionProbe:\n    pass\n` },
    detectors: [languageKindProbe], exit: 'changed-post-extract-scope', adds: 'detection-probe-language-kind',
  },
  // cics read the COBOL `module` nodes; a copybook that becomes a program adds one.
  'a COBOL program that appears in an indexed file': {
    files: { ...background, 'cobol/WSVARS.cpy': copybook }, change: { 'cobol/WSVARS.cpy': cobolProgram },
    exit: 'changed-post-extract-scope', adds: 'cics',
  },
  // Detection asked for nodes by name, a read the record cannot key.
  'an opaque read': {
    files: { ...background, ...python }, change: { 'changing_provider.py': `${provider}\ndef OpaqueProbe():\n    return 3\n` },
    detectors: [opaqueProbe], exit: 'changed-post-extract-scope',
  },
  // Spring's detector asked which `.java` files carry one of its markers; a file that gains `@Service` adds Spring.
  'a .java file that gains a Spring marker': {
    files: { ...background, ...javaProject(3) },
    change: { 'src/main/java/example/Plain1.java': javaClass(1, '@Service\n') },
    exit: 'changed-post-extract-scope',
  },
  // React Native's detector asked which `.ts` files among the first 200 carry a TurboModule spec;
  // a file that gains one joins the react-native-bridge class and adds React Native.
  'a .ts file that gains a TurboModule spec': {
    files: { ...background, ...typescriptProject(3), 'src/NativeGeo.ts': 'export interface Spec {}\n' },
    change: { 'src/NativeGeo.ts': turboModuleSpec },
    exit: 'changed-post-extract-scope', adds: 'react-native-bridge',
  },
  // Express's detector read the files whose path holds `routes`, `controllers` or `middleware` for
  // an Express marker; a route file that gains one adds Express.
  'a route file that gains an Express marker': {
    files: { ...background, 'src/routes/api.ts': 'export const api = 1;\n' },
    change: { 'src/routes/api.ts': "import express from 'express';\n\nexport const api = express.Router();\n" },
    exit: 'changed-post-extract-scope', adds: 'express',
  },
  // A base built before the record: detection runs as today.
  'a base without the detection record': {
    files: { ...background, ...python, 'setup.py': setupPy('') }, change: { 'setup.py': setupPy('"django"') },
    withoutRecord: true, exit: 'changed-post-extract-scope',
  },
};

describe.runIf(process.platform === 'linux')('each re-detection trigger moves the framework set with parity', () => {
  test.each(Object.keys(triggers))('re-detects after %s', async name => {
    const spec = triggers[name]!;
    const run = await runCase(spec);
    log('detection-trigger', name, run);
    expect(run.work.syncs).toBe(1);
    expect(run.target.frameworks.resolver_frameworks_at_index, 'the change moves the fresh framework set')
      .not.toBe(run.baseFrameworks);
    if (spec.adds) {
      expect(frameworkSet(run.baseFrameworks), `${spec.adds} before the change`).not.toContain(spec.adds);
      expect(frameworkSet(run.target.frameworks.resolver_frameworks_at_index), `${spec.adds} after the change`).toContain(spec.adds);
    }
    expect(run.exits.map(exitOf), JSON.stringify(run.exits)).toEqual([spec.exit]);
    expectFreshParity(run);
  }, 240_000);

  test.runIf(process.platform === 'linux')('a keyed sync on a base without the record detects as today', async () => {
    const run = await runCase({ ...unrelated.Django!, withoutRecord: true });
    log('detection-without-record', 'Django', run);
    expect(run.exits.map(exitOf), JSON.stringify(run.exits)).toEqual(['keyed']);
    expect(new Set(run.work.detects.map(d => d.side)), 'detectors ran on both sides').toEqual(new Set(['extraction', 'resolver']));
    expectFreshParity(run);
  }, 240_000);
});

/** Every string in `value`, at any depth, that names a file ending in `ending`. */
function pathStrings(value: unknown, ending: string): string[] {
  if (typeof value === 'string') return value.endsWith(ending) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(item => pathStrings(item, ending));
  if (value && typeof value === 'object') return Object.values(value).flatMap(item => pathStrings(item, ending));
  return [];
}

interface RecordRow { size: number; indexed: number; entries: number; recordBytes: number; frameworks: string[] }

/** The detection record a base build wrote for `project(size)` beside the background, at 4, 16 and 64 files. */
async function recordGrowth(project: (size: number) => Record<string, string>, ending: string): Promise<RecordRow[]> {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const rows: RecordRow[] = [];
  for (const size of [4, 16, 64]) {
    const { basePath } = await buildFixtureBase({ ...background, ...project(size) });
    const db = createDatabase(basePath, { readOnly: true }).db;
    try {
      const metadata = db.prepare('SELECT value FROM project_metadata WHERE key = ?');
      const value = (metadata.get(RECORD_KEY)?.value as string | undefined) ?? 'null';
      const record = JSON.parse(value) as { extraction?: unknown; resolver?: unknown } | null;
      expect(record?.extraction, `the base's extraction detection record at ${size} files`).toBeTruthy();
      expect(record?.resolver, `the base's resolver detection record at ${size} files`).toBeTruthy();
      rows.push({
        size,
        indexed: (db.prepare('SELECT count(*) AS n FROM files WHERE path LIKE ?').get(`%${ending}`) as { n: number }).n,
        entries: pathStrings(record, ending).length,
        recordBytes: value.length,
        frameworks: JSON.parse((metadata.get('resolver_frameworks_at_index')?.value as string | undefined) ?? '[]') as string[],
      });
    } finally { db.close(); }
  }
  return rows;
}

/**
 * Java without Spring (twelfth change log): Spring's detector asks whether any
 * `.java` file carries one of its markers. The record each keyed sync parses
 * must not hold every `.java` path, or it grows with the Java population.
 * Growth test (c) cannot see this until c3 (a keyed Java sync falls back for
 * springEdges), so this reads the record detection wrote into the base, at
 * three sizes.
 */
describe.runIf(process.platform === 'linux')('a Java project without Spring', () => {
  test('the detection record holds as many .java entries at 4, 16 and 64 files', async () => {
    const rows = await recordGrowth(javaProject, '.java');
    console.log(JSON.stringify({ check: 'java-detection-record-growth', rows }));
    expect(rows.map(row => row.indexed), 'the base indexes every .java file').toEqual([4, 16, 64]);
    for (const row of rows) expect(row.frameworks, `no Spring in the fixture at ${row.size} files`).not.toContain('spring');
    expect(rows.map(row => row.entries), '.java entries in the detection record at 4, 16 and 64 files')
      .toEqual(rows.map(() => rows[0]!.entries));
  }, 240_000);
});

/**
 * TypeScript without React Native: React Native's detector asks whether any
 * `.ts` file among the first 200 of the file list carries a TurboModule spec.
 * The record must not hold each of those paths, or every keyed sync of a
 * TypeScript edit detects again (growth test (c)'s TypeScript row) and the
 * record grows with the TypeScript population.
 */
describe.runIf(process.platform === 'linux')('a TypeScript project without React Native', () => {
  test('the detection record holds as many .ts entries at 4, 16 and 64 files', async () => {
    const rows = await recordGrowth(typescriptProject, '.ts');
    console.log(JSON.stringify({ check: 'typescript-detection-record-growth', rows }));
    expect(rows.map(row => row.indexed), 'the base indexes every .ts file').toEqual([4, 16, 64]);
    for (const row of rows) {
      expect(row.frameworks, `no React Native in the fixture at ${row.size} files`).not.toContain('react-native-bridge');
    }
    expect(rows.map(row => row.entries), '.ts entries in the detection record at 4, 16 and 64 files')
      .toEqual(rows.map(() => rows[0]!.entries));
  }, 240_000);
});

/**
 * Angular without Express: Express's detector asks whether any file whose path
 * holds `routes`, `controllers` or `middleware` carries an Express marker. The
 * record must not hold each of those paths, or every keyed sync of a route
 * file detects again (growth test (c)'s angularRouteTable row) and the record
 * grows with the route files.
 */
describe.runIf(process.platform === 'linux')('an Angular project without Express', () => {
  test('the detection record holds as many .routes.ts entries at 4, 16 and 64 files', async () => {
    const rows = await recordGrowth(angularProject, '.routes.ts');
    console.log(JSON.stringify({ check: 'angular-detection-record-growth', rows }));
    expect(rows.map(row => row.indexed), 'the base indexes every route file').toEqual([4, 16, 64]);
    for (const row of rows) expect(row.frameworks, `no Express in the fixture at ${row.size} files`).not.toContain('express');
    expect(rows.map(row => row.entries), '.routes.ts entries in the detection record at 4, 16 and 64 files')
      .toEqual(rows.map(() => rows[0]!.entries));
  }, 240_000);
});

/**
 * `healZeroNodeRows` (#1541) under a file selection: a shared replay stage
 * extracts only its selected files, so it heals only their rows, one probe
 * each, and leaves every other row as it found it. The wipe is simulated at
 * the DB, as the zero-node self-heal test in kernel-retry-materialize does.
 */
describe('a run told which files to extract heals only their zero-node rows', () => {
  const adapter = 'def target_fn(root, mission_path):\n    return (root, mission_path)\n\n' +
    'class Adapter:\n    def adapt(self):\n        return target_fn(1, 2)\n';

  async function wipedProject(): Promise<CodeGraph> {
    vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-selected-heal-'));
    directories.push(directory);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, 'unused-store'));
    writeFiles(directory, { 'adapter.py': adapter, 'other.py': 'def other_fn():\n    return 3\n' });
    const graph = await CodeGraph.init(directory);
    expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const db = (graph as unknown as { db: { getDb(): SqliteDatabase } }).db.getDb();
    for (const file of ['adapter.py', 'other.py']) {
      expect(graph.getFile(file)?.nodeCount, `${file} is indexed before the wipe`).toBeGreaterThan(0);
      db.prepare('DELETE FROM nodes WHERE file_path = ?').run(file);
      db.prepare('UPDATE files SET node_count = 0 WHERE path = ?').run(file);
    }
    return graph;
  }

  test('indexAll with selectFiles heals the selected wiped row without a scan of every row', async () => {
    const graph = await wipedProject();
    try {
      const heals: string[] = [];
      const original = QueryBuilder.prototype.getAllFiles;
      vi.spyOn(QueryBuilder.prototype, 'getAllFiles').mockImplementation(function (this: QueryBuilder) {
        const stack = stackOf();
        if (originOf(stack) === 'heal') heals.push(stack);
        return original.apply(this);
      });
      const orchestrator = (graph as unknown as { orchestrator: ExtractionOrchestrator }).orchestrator;
      const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined, {
        selectFiles: files => files.filter(file => file === 'adapter.py'),
      });
      expect(result).toMatchObject({ success: true, filesErrored: 0 });
      expect(heals, 'healZeroNodeRows scans of every row').toEqual([]);
      expect(graph.getFile('adapter.py')?.nodeCount, 'the selected wiped row is healed and re-indexed').toBeGreaterThan(0);
      expect(graph.getNodesInFile('adapter.py').map(node => node.name)).toContain('target_fn');
      expect(graph.getFile('other.py')?.nodeCount, 'the unselected row is left as it was').toBe(0);
    } finally { graph.close(); }
  }, 120_000);

  test('control: indexAll without a selection still heals every wiped row', async () => {
    const graph = await wipedProject();
    try {
      expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      for (const file of ['adapter.py', 'other.py']) {
        expect(graph.getFile(file)?.nodeCount, `${file} is healed`).toBeGreaterThan(0);
      }
    } finally { graph.close(); }
  }, 120_000);
});
