/**
 * R9 repair plan PR c2, D4 (INFRA-6812): a framework's step of the resolver
 * loop posts the keys of what it reads, never ('scope','project'). That key
 * selects its reader for every edit, so an unrelated edit re-resolves every
 * reference a detected framework looks at, and the work grows with the
 * project. Each test grows unrelated background files, edits one Python
 * provider read by one reader, and counts the background references the
 * keyed sync resolves again. The fixture helpers are copies of the ones in
 * `shared-r9-review-controls.test.ts` (B3 is the Django case of the same
 * defect).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { generationDirectory } from '../src/shared/store';

const repo = 'github.com/example/d4-framework-scope';
const readerPath = 'reader.py';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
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

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

/** A shared checkout with a built base, `files` beside the Python reader and provider, and one established sync. */
async function fixture(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d4-framework-scope-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, readerPath, reader);
  write(root, providerPath, provider);
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  expect(await syncShared(checkout)).toBe(generation);
  return { checkout, base: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db') };
}

interface DependencyExecution {
  route: 'keyed' | 'fallback';
  producerVisits: number;
  postingReads: number;
  exactAttempts: number;
  donorBytes: number;
  reason?: string;
}

function dependencyExecution(result: replay.OverlayReplay): DependencyExecution | undefined {
  const work: typeof result.replayWork & { dependencyExecution?: DependencyExecution } = result.replayWork;
  return work.dependencyExecution;
}

async function observeSync(checkout: SharedCheckout) {
  const runs: { result: replay.OverlayReplay }[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    runs.push({ result });
    return result;
  });
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  try {
    const outcome = await syncShared(checkout).then(
      generation => ({ kind: 'ready' as const, generation }),
      (error: unknown) => ({ kind: 'refused' as const, error }),
    );
    const attempts = resolve.mock.calls.map(([ref]) => ({ path: ref.filePath, name: ref.referenceName, kind: ref.referenceKind }));
    return { outcome, runs, attempts };
  } finally { resolve.mockRestore(); observed.mockRestore(); }
}

/** Base `calls` edges from a background file (`bg<i>.ts`) to a node in a file matching `targetGlob`. */
function backgroundCalls(base: string, targetGlob: string): number {
  const db = createDatabase(base, { readOnly: true }).db;
  try {
    return Number(db.prepare(`SELECT count(*) AS n FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND s.file_path GLOB 'bg[0-9]*.ts' AND t.file_path GLOB ?`).get(targetGlob)?.n);
  } finally { db.close(); }
}

/** Grows the background, edits the provider, and measures the keyed sync at each size. */
async function measure(background: (size: number) => Record<string, string>, targets: Record<string, string>) {
  const arms = [];
  for (const size of [4, 32]) {
    const { checkout, base } = await fixture(background(size));
    const baseCalls = Object.fromEntries(Object.entries(targets).map(([name, glob]) => [name, backgroundCalls(base, glob)]));
    write(checkout.root, providerPath, `${provider}\ndef new_action():\n    return 2\n`);
    const measured = await observeSync(checkout);
    if (measured.outcome.kind === 'refused') throw measured.outcome.error;
    const result = measured.runs.at(-1)!.result;
    const inBackground = measured.attempts.filter(attempt => /^bg\d+\.ts$/.test(attempt.path ?? ''));
    arms.push({ size, baseCalls, route: dependencyExecution(result) ?? null, runs: measured.runs.length,
      attempts: measured.attempts.length, backgroundAttempts: inBackground.length,
      backgroundKinds: [...new Set(inBackground.map(attempt => attempt.kind))].sort() });
  }
  return arms;
}

// index.ts framework resolve: Express resolves TS imports and references; its
// no-op shortcut covers only TS calls, so before D4 each import posted
// ('scope','project').
test.runIf(process.platform === 'linux')('D4 Express: an unrelated edit re-resolves no background TS import', async () => {
  const arms = await measure(size => {
    const files: Record<string, string> = { 'package.json': JSON.stringify({ dependencies: { express: '^4.18.0' } }) };
    for (let i = 0; i < size; i++) {
      files[`lib${i}.ts`] = `export function helper${i}() {\n  return ${i};\n}\n`;
      files[`bg${i}.ts`] = `import { helper${i} } from './lib${i}';\n\nexport function caller${i}() {\n  return helper${i}();\n}\n`;
    }
    return files;
  }, { helpers: 'lib[0-9]*.ts' });
  console.log(`D4_FRAMEWORK_SCOPE express ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  // The background is indexed and resolved in the base: each caller calls its helper.
  for (const arm of arms) expect(arm.baseCalls.helpers, evidence).toBe(arm.size);
  for (const arm of arms) expect(arm.route, evidence).toMatchObject({ route: 'keyed' });
  for (const arm of arms) expect(arm.backgroundAttempts, evidence).toBe(0);
}, 300_000);

// index.ts framework ownership: Nuxt owns `navigateTo` (frameworks/vue.ts,
// ownsReference), and before D4 the resolver posted ('scope','project') for
// every reference it asked. Nuxt declares no languages, so it is asked about
// every reference that no framework answers first. A project `navigateTo`
// (plugins/elk.ts) is the namesake Nuxt's ownership keeps the calls from.
test.runIf(process.platform === 'linux')('D4 Nuxt: an unrelated edit re-resolves no background reference', async () => {
  const arms = await measure(size => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ dependencies: { nuxt: '^3.12.0' } }),
      'plugins/elk.ts': 'export function navigateTo(destination: string) {\n  return destination;\n}\n',
    };
    for (let i = 0; i < size; i++) {
      files[`bg${i}.ts`] = `function helper${i}() {\n  return ${i};\n}\n\nexport function go${i}() {\n  helper${i}();\n  navigateTo('/nowhere${i}');\n}\n`;
    }
    return files;
  }, { helpers: 'bg[0-9]*.ts', namesake: 'plugins/elk.ts' });
  console.log(`D4_FRAMEWORK_SCOPE nuxt ${JSON.stringify(arms)}`);
  const evidence = JSON.stringify(arms);
  // The background is resolved in the base (each go<i> calls its helper<i>), and Nuxt owns
  // every navigateTo: no background call reaches the namesake.
  for (const arm of arms) expect(arm.baseCalls.helpers, evidence).toBe(arm.size);
  for (const arm of arms) expect(arm.baseCalls.namesake, evidence).toBe(0);
  for (const arm of arms) expect(arm.route, evidence).toMatchObject({ route: 'keyed' });
  for (const arm of arms) expect(arm.backgroundAttempts, evidence).toBe(0);
}, 300_000);
