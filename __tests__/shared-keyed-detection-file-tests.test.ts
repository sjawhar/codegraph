/**
 * INFRA-6812 R9 PR c2, ruling 214: detection records the file test of each
 * file-list read.
 *
 * A detector states its file test (a path suffix or a path pattern) as the
 * argument of its file-list read (`filesPassing`). The detection context
 * applies that test itself, returns only the paths that pass it, and keeps the
 * same value in the record (`fileTests`). A keyed sync detects again for a
 * path that enters, leaves or moves in the indexed list only when it passes a
 * recorded test of that part, or the part read the whole list (`files`) or
 * made an opaque read.
 *
 * The rows below: the context and the record (no sync); and, for each
 * converted detector, a keyed sync that adds a file which passes a test the
 * base's record holds and which adds the detector's framework to a fresh
 * index's framework set. The sync must detect again and publish the graph
 * and framework metadata of a fresh index of the target.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { astroResolver } from '../src/resolution/frameworks/astro';
import { codeigniterResolver } from '../src/resolution/frameworks/codeigniter';
import { aspnetResolver } from '../src/resolution/frameworks/csharp';
import { drupalResolver } from '../src/resolution/frameworks/drupal';
import { expoModulesResolver } from '../src/resolution/frameworks/expo-modules';
import { expoRouterResolver } from '../src/resolution/frameworks/expo-router';
import { goResolver } from '../src/resolution/frameworks/go';
import { nestjsResolver } from '../src/resolution/frameworks/nestjs';
import { nextjsResolver } from '../src/resolution/frameworks/nextjs';
import { playResolver } from '../src/resolution/frameworks/play';
import { fastapiResolver, flaskResolver } from '../src/resolution/frameworks/python';
import { reactResolver } from '../src/resolution/frameworks/react';
import { railsResolver } from '../src/resolution/frameworks/ruby';
import { svelteResolver } from '../src/resolution/frameworks/svelte';
import { swiftObjcBridgeResolver } from '../src/resolution/frameworks/swift-objc';
import { swiftUIResolver, uikitResolver, vaporResolver } from '../src/resolution/frameworks/swift';
import { terraformResolver } from '../src/resolution/frameworks/terraform';
import { nuxtResolver, vueResolver } from '../src/resolution/frameworks/vue';
import type { FrameworkResolver, ResolutionContext } from '../src/resolution/types';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import * as detection from '../src/shared/framework-detection';
import * as init from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { generationDirectory, openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/keyed-detection-file-tests';
const RECORD_KEY = 'shared_framework_detection';
const FRAMEWORK_KEYS = ['frameworks_at_index', 'resolver_frameworks_at_index'] as const;

/** A file test as the record stores it. */
type StoredTest = { suffix?: string; pattern?: string };
type StoredPart = { files: boolean; opaque: boolean; fileTests?: StoredTest[] } & Record<string, unknown>;

/** Whether `file` passes `test`, read as ruling 214 states a test: a path suffix, or a RegExp source. */
function passes(test: StoredTest, file: string): boolean {
  if (typeof test.suffix === 'string') return file.endsWith(test.suffix);
  return typeof test.pattern === 'string' && new RegExp(test.pattern).test(file);
}

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A context that answers the file list and nothing else. */
function listContext(files: readonly string[]): ResolutionContext {
  return {
    getAllFiles: () => [...files],
    getProjectRoot: () => '/project',
    readFile: () => null,
    fileExists: () => false,
  } as unknown as ResolutionContext;
}

const EMPTY_PART = {
  frameworks: [], files: false, fileTests: [], sources: [], dirs: [], kinds: [], classes: [], opaque: false,
} as unknown as detection.DetectionPart;

/** What a keyed sync changed, where every path in `fileList` entered, left or moved in the indexed list. */
const listChanges = (fileList: string[]): detection.DetectionChanges => ({
  touched: fileList, listed: fileList, fileList, classesOf: () => [],
} as unknown as detection.DetectionChanges);

describe('the detection context applies a stated file test and the record keeps it', () => {
  const files = ['b.go', 'a.ts', 'cmd/d.go', 'conf/routes', 'x/conf/routes', 'conf/routes.bak'];

  test('a suffix read returns the passing paths in list order and records the same test value', () => {
    const suffix: detection.FileTest = { suffix: '.go' };
    const reads = new detection.DetectionReads();
    const context = detection.recordDetection(listContext(files), reads);
    expect(detection.filesPassing(context, suffix)).toEqual(['b.go', 'cmd/d.go']);
    const part = reads.part([]);
    expect(part.files, 'a read that stated a test is no whole-list read').toBe(false);
    expect(part.fileTests, 'the recorded tests').toEqual([{ suffix: '.go' }]);
    expect(part.fileTests[0], 'the recorded test is the value the detector stated').toBe(suffix);
    expect(part.opaque).toBe(false);
  });

  test('a pattern read returns the passing paths and records the pattern', () => {
    const pattern: detection.FileTest = { pattern: '(?:^|/)conf/routes$' };
    const reads = new detection.DetectionReads();
    const context = detection.recordDetection(listContext(files), reads);
    expect(detection.filesPassing(context, pattern)).toEqual(['conf/routes', 'x/conf/routes']);
    expect(reads.part([]).fileTests[0], 'the recorded test is the value the detector stated').toBe(pattern);
    expect(reads.part([]).files).toBe(false);
  });

  test('a whole-list read still sets files', () => {
    const reads = new detection.DetectionReads();
    detection.recordDetection(listContext(files), reads).getAllFiles();
    expect(reads.part([]).files).toBe(true);
    expect(reads.part([]).fileTests).toEqual([]);
  });

  test('a context that records nothing filters its whole list with the same test', () => {
    const context = listContext(files);
    const whole = vi.spyOn(context, 'getAllFiles');
    expect(detection.filesPassing(context, { suffix: '.go' })).toEqual(['b.go', 'cmd/d.go']);
    expect(whole, 'the file list the context answered').toHaveBeenCalledTimes(1);
  });

  test('a value that is no file test makes the part opaque', () => {
    const reads = new detection.DetectionReads();
    const context = detection.recordDetection(listContext(files), reads);
    let thrown: unknown;
    try { detection.filesPassing(context, { pattern: '(' }); } catch (error) { thrown = error; }
    expect(String(thrown), 'the read refuses the value').toMatch(/Not a file test/);
    expect(reads.part([]).opaque).toBe(true);
  });

  test('the record keeps the file tests, and a part without them reads as missing', () => {
    const part = { ...EMPTY_PART, fileTests: [{ pattern: '\\.tf$' }, { suffix: '.go' }] };
    const parsed = detection.parseDetectionRecord(JSON.stringify({ version: 1, extraction: part, resolver: part }));
    expect(parsed?.extraction?.fileTests, 'the parsed tests').toEqual(part.fileTests);
    const { fileTests: _dropped, ...older } = part;
    const old = detection.parseDetectionRecord(JSON.stringify({ version: 1, extraction: older, resolver: older }));
    expect(old?.extraction ?? null, 'a part an engine before ruling 214 wrote').toBeNull();
    expect(detection.detectionStale(old?.extraction ?? null, listChanges([]), new Set())).toBe('missing');
  });

  test('a path that enters or leaves detects again only when it passes a recorded test', () => {
    const part = { ...EMPTY_PART, fileTests: [{ suffix: '.go' }, { pattern: '(?:^|/)conf/routes$' }] };
    const none = new Set<string>();
    expect(detection.detectionStale(part, listChanges(['grown/x.go']), none), 'a .go path').toBe('fileTests');
    expect(detection.detectionStale(part, listChanges(['grown/conf/routes']), none), 'a routes path').toBe('fileTests');
    expect(detection.detectionStale(part, listChanges(['grown/x.ts', 'grown/conf/routes.bak']), none),
      'paths that pass no test').toBeUndefined();
    expect(detection.detectionStale({ ...part, files: true }, listChanges(['grown/x.ts']), none),
      'a part that read the whole list').toBe('files');
    expect(detection.detectionStale({ ...part, files: true }, listChanges([]), none),
      'a part that read the whole list, when the list did not change').toBeUndefined();
  });
});

/**
 * The Expo Modules window (ruling 214 item 3, C2Lead3's condition): detection
 * reads the first 200 files that pass its test, not the first 200 of the whole
 * list. A path that passes no test, added or deleted, then changes neither what
 * detection reads nor whether its part is current.
 */
describe('the Expo Modules window reads the first 200 files that pass its test', () => {
  const MODULE = 'ios/HapticsModule.swift';
  const MODULE_SOURCE = [
    'import ExpoModulesCore',
    'public class HapticsModule: Module {',
    '  public func definition() -> ModuleDefinition {',
    '    Name("ExpoHaptics")',
    '    AsyncFunction("notificationAsync") { (kind: String) in }',
    '  }',
    '}',
  ].join('\n');
  const scripts = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `src/${prefix}${i}.ts`);
  const registered = new Set([expoModulesResolver.name]);

  /** Expo Modules detection over `files` through a detection context, and its record part. */
  function detectExpo(files: readonly string[]): { detected: boolean; part: detection.DetectionPart } {
    const context = { ...listContext(files), readFile: (file: string) => file === MODULE ? MODULE_SOURCE : null };
    const reads = new detection.DetectionReads();
    const detected = !!expoModulesResolver.detect(detection.recordDetection(context as unknown as ResolutionContext, reads));
    return { detected, part: reads.part(detected ? [expoModulesResolver.name] : []) };
  }

  test('an unrelated add and delete that shift the whole list leave the part current', () => {
    // The module source is the 200th path of the whole list; the change adds two scripts before it and deletes one.
    const before = [...scripts(199, 'f'), MODULE];
    const after = ['src/a.ts', 'src/b.ts', ...before.slice(1)];
    const base = detectExpo(before);
    expect(base.detected, 'the base detects Expo Modules').toBe(true);
    expect.soft(detectExpo(after).detected, 'a fresh detection of the changed list').toBe(base.detected);
    expect.soft(detection.detectionStale(base.part, listChanges(['src/a.ts', 'src/b.ts', 'src/f0.ts']), registered),
      'the stale reason for paths that pass no recorded test').toBeUndefined();
    const kotlin = 'android/src/main/java/expo/NewModule.kt';
    expect.soft(base.part.fileTests.some(test => passes(test, kotlin)), 'a recorded test a Kotlin source passes').toBe(true);
    expect(detection.detectionStale(base.part, listChanges([kotlin]), registered), 'an entering Kotlin source')
      .toBe('fileTests');
  });

  test('a module source past position 200 of the whole list is found', () => {
    const { detected, part } = detectExpo([...scripts(250, 'f'), MODULE]);
    expect.soft(detected, 'one module source, after 250 scripts').toBe(true);
    expect(part.files, 'the read stated its test').toBe(false);
  });
});

interface Exit { route?: string; reason?: string; publicationFallback?: string }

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

function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) { fs.rmSync(target); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

interface Case { files: Record<string, string>; change: Record<string, string | null> }

interface CaseRun {
  exits: Exit[];
  /** The reason each detection part was stale ('' for reused), in the order the sync decided them. */
  reasons: string[];
  synced: Graph;
  target: Graph;
  baseFrameworks: string | null;
  baseRecord: string | null;
}

/** A committed checkout of `spec.files` in a shared store, its base, one keyed sync of `spec.change`, and a fresh index. */
async function runCase(spec: Case): Promise<CaseRun> {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-detection-file-tests-'));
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
  writeFiles(root, spec.files);
  git(root, ['add', '--all', '--force']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('The shared fixture was not configured');
  const { generation } = await buildBase(repo);
  const base = createDatabase(path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
  let baseFrameworks: string | null;
  let baseRecord: string | null;
  try {
    const metadata = base.prepare('SELECT value FROM project_metadata WHERE key = ?');
    baseFrameworks = (metadata.get('resolver_frameworks_at_index')?.value as string | undefined) ?? null;
    baseRecord = (metadata.get(RECORD_KEY)?.value as string | undefined) ?? null;
  } finally { base.close(); }
  expect(await init.initShared(checkout)).toBe(generation);

  writeFiles(root, spec.change);
  const exits: Exit[] = [];
  const original = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
    exits.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason,
      publicationFallback: work.sparsePublicationFallback });
    return result;
  });
  const reasons: string[] = [];
  const stale = detection.detectionStale;
  vi.spyOn(detection, 'detectionStale').mockImplementation((...args) => {
    const reason = stale(...args);
    reasons.push(reason ?? '');
    return reason;
  });
  expect(await init.syncShared(checkout)).toBe(generation);
  vi.restoreAllMocks();
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));

  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
  let synced: Graph;
  try { synced = readGraph(connection.getDb()); } finally { connection.close(); }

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
  return { exits, reasons, synced, target, baseFrameworks, baseRecord };
}

/** The published graph and framework metadata equal a fresh index of the target. */
function expectFreshParity(run: CaseRun): void {
  expect(run.target.edges.length, 'the target oracle has edges').toBeGreaterThan(0);
  expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
  expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
  expect(run.synced.frameworks, 'published framework metadata against a fresh index of the target').toEqual(run.target.frameworks);
}

// Background files every row carries: TypeScript functions that call the one before them (no framework).
const typescriptFile = (name: string, count: number) => Array.from({ length: count }, (_, i) =>
  `export function ${name}${i}(x: string): string {\n  return ${i ? `${name}${i - 1}(x)` : 'x'};\n}\n`).join('\n');
const background: Record<string, string> = Object.fromEntries(
  Array.from({ length: 3 }, (_, i) => [`lib/big${i}.ts`, typescriptFile(`big${i}_`, 3)]));

interface DetectorRow {
  /** The detector whose framework the added file adds. */
  detector: FrameworkResolver;
  /** Files beside the background in the base. */
  before?: Record<string, string>;
  /** The one added path and its text. */
  added: readonly [string, string];
}

/**
 * One row per converted detector, and one more for each second read a
 * detector makes only after its first passed (Drupal, Next.js, Expo Router,
 * Swift/Objective-C). The added path passes the test of the read named in the
 * row's title; the expected framework set comes from the fresh index.
 */
const detectorRows: Record<string, DetectorRow> = {
  'Astro (.astro)': { detector: astroResolver, added: ['src/pages/index.astro', '---\nconst title = "home";\n---\n<h1>{title}</h1>\n'] },
  'CodeIgniter (application/config/routes.php)': {
    detector: codeigniterResolver,
    added: ['site/application/config/routes.php', "<?php\n$route['default_controller'] = 'welcome';\n"],
  },
  'ASP.NET (a controller source)': {
    detector: aspnetResolver,
    added: ['Features/HomeController.cs', 'using Microsoft.AspNetCore.Mvc;\n\n[ApiController]\npublic class HomeController : ControllerBase\n{\n}\n'],
  },
  'Drupal (a module file beside .info.yml)': {
    detector: drupalResolver, before: { 'mymod/mymod.info.yml': 'name: My module\ntype: module\n' },
    added: ['mymod/mymod.module', '<?php\n\nfunction mymod_help() {\n  return 1;\n}\n'],
  },
  'Drupal (.info.yml beside a module file)': {
    detector: drupalResolver, before: { 'mymod/mymod.module': '<?php\n\nfunction mymod_help() {\n  return 1;\n}\n' },
    added: ['mymod/mymod.info.yml', 'name: My module\ntype: module\n'],
  },
  'Expo Router (app config beside a layout)': {
    detector: expoRouterResolver, before: { 'app/_layout.tsx': 'export default function Layout() {\n  return null;\n}\n' },
    added: ['app.config.ts', 'export default { name: "example" };\n'],
  },
  'Expo Router (layout beside an app config)': {
    detector: expoRouterResolver, before: { 'app.config.ts': 'export default { name: "example" };\n' },
    added: ['app/_layout.tsx', 'export default function Layout() {\n  return null;\n}\n'],
  },
  'Go (.go)': { detector: goResolver, added: ['cmd/tool/main.go', 'package main\n\nfunc main() {\n\thelper()\n}\n\nfunc helper() {}\n'] },
  'NestJS (a controller source)': {
    detector: nestjsResolver,
    added: ['src/cats.controller.ts', "import { Controller } from '@nestjs/common';\n\n@Controller('cats')\nexport class CatsController {}\n"],
  },
  'Next.js (next.config beside a route)': {
    detector: nextjsResolver, before: { 'app/page.tsx': 'export default function Page() {\n  return null;\n}\n' },
    added: ['next.config.js', 'module.exports = {};\n'],
  },
  'Next.js (a route beside next.config)': {
    detector: nextjsResolver, before: { 'next.config.js': 'module.exports = {};\n' },
    added: ['app/page.tsx', 'export default function Page() {\n  return null;\n}\n'],
  },
  'Play (conf/routes below the root)': {
    detector: playResolver, added: ['sample/conf/routes', 'GET     /      controllers.HomeController.index\n'],
  },
  'Flask (an app entrypoint)': {
    detector: flaskResolver, added: ['svc/app.py', 'from flask import Flask\n\napp = Flask(__name__)\n'],
  },
  'FastAPI (a main module below the root)': {
    detector: fastapiResolver, added: ['backend/main.py', 'from fastapi import FastAPI\n\napp = FastAPI()\n'],
  },
  'React (.tsx)': { detector: reactResolver, added: ['src/App.tsx', 'export function App() {\n  return <div />;\n}\n'] },
  'Rails (an engine routes file)': {
    detector: railsResolver, added: ['engine/config/routes.rb', 'Rails.application.routes.draw do\nend\n'],
  },
  'Svelte (.svelte)': { detector: svelteResolver, added: ['src/App.svelte', '<script>\n  let count = 1;\n</script>\n\n<p>{count}</p>\n'] },
  'Swift/Objective-C bridge (.m beside .swift)': {
    detector: swiftObjcBridgeResolver, before: { 'ios/App.swift': 'class App {\n  func run() {}\n}\n' },
    added: ['ios/Legacy.m', '#import <Foundation/Foundation.h>\n\n@implementation Legacy\n@end\n'],
  },
  'Swift/Objective-C bridge (.swift beside .m)': {
    detector: swiftObjcBridgeResolver, before: { 'ios/Legacy.m': '#import <Foundation/Foundation.h>\n\n@implementation Legacy\n@end\n' },
    added: ['ios/App.swift', 'class App {\n  func run() {}\n}\n'],
  },
  'SwiftUI (.swift)': {
    detector: swiftUIResolver, added: ['ios/ContentView.swift', 'import SwiftUI\n\nstruct ContentView: View {\n  var body: some View { Text("hi") }\n}\n'],
  },
  'UIKit (.swift)': { detector: uikitResolver, added: ['ios/Screen.swift', 'import UIKit\n\nclass Screen: UIViewController {}\n'] },
  'Vapor (.swift)': { detector: vaporResolver, added: ['Sources/App/routes.swift', 'import Vapor\n\nfunc routes(_ app: Application) {}\n'] },
  'Terraform (.tf)': { detector: terraformResolver, added: ['infra/main.tf', 'variable "region" {\n  default = "us-east-1"\n}\n'] },
  'Vue (.vue)': { detector: vueResolver, added: ['src/App.vue', '<template>\n  <div />\n</template>\n\n<script>\nexport default {};\n</script>\n'] },
  'Nuxt (nuxt.config)': { detector: nuxtResolver, added: ['nuxt.config.ts', 'export default defineNuxtConfig({});\n'] },
};

describe.runIf(process.platform === 'linux')('a path that passes a recorded file test re-detects with parity (ruling 214)', () => {
  test.each(Object.keys(detectorRows))('%s', async name => {
    const row = detectorRows[name]!;
    const [added, text] = row.added;
    const run = await runCase({ files: { ...background, ...row.before }, change: { [added]: text } });
    const record = JSON.parse(run.baseRecord ?? 'null') as { extraction?: StoredPart | null; resolver?: StoredPart | null } | null;
    const parts = [record?.extraction ?? null, record?.resolver ?? null];
    console.log(JSON.stringify({
      check: 'detection-file-test-row', row: name, exits: run.exits, reasons: run.reasons,
      baseFrameworks: run.baseFrameworks, targetFrameworks: run.target.frameworks, syncedFrameworks: run.synced.frameworks,
      parts: parts.map(part => part && { files: part.files, opaque: part.opaque, fileTests: part.fileTests }),
    }));
    const framework = row.detector.name;
    const baseSet = JSON.parse(run.baseFrameworks ?? '[]') as string[];
    const targetSet = JSON.parse(run.target.frameworks.resolver_frameworks_at_index ?? '[]') as string[];
    expect(baseSet, `${framework} before the change`).not.toContain(framework);
    expect(targetSet, `${framework} in a fresh index after the change`).toContain(framework);
    parts.forEach((part, index) => {
      const side = index ? 'resolver' : 'extraction';
      expect(part, `the base's ${side} detection part`).toBeTruthy();
      expect.soft((part?.fileTests ?? []).filter(test => passes(test, added)), `${side}: the recorded tests ${added} passes`)
        .not.toEqual([]);
    });
    // A part that read the whole list or made an opaque read detects again for that reason first.
    expect(run.reasons, 'the reason each detection part was stale').toEqual(
      parts.map(part => part?.opaque ? 'opaque' : part?.files ? 'files' : 'fileTests'));
    expect(run.exits.map(exit => exit.reason ?? exit.publicationFallback ?? exit.route ?? 'unknown'),
      `a framework-set change keeps today's exits: ${JSON.stringify(run.exits)}`)
      .toEqual([expect.stringMatching(/^changed-(?:post-extract-scope|inherited-resolver-input)$/)]);
    expectFreshParity(run);
  }, 240_000);
});
