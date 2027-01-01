/**
 * A shared checkout of a small public tree, published through the
 * real shared store, and stock indexes of the same tree, for the
 * `project_metadata` parity tests (INFRA-6812, R9 repair plan 1.2, part a).
 *
 * Every index here is built by the product: `buildBase` and `initShared` for
 * the published side, `CodeGraph.init` and `indexAll` for a fresh index. A
 * test compares what the readers answer on both sides; nothing is copied from
 * the code that writes the values.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { SHARED_HAS_DELTA_KEY } from '../src/shared/attachment';
import { openSharedIndex } from '../src/shared/store';

export type Environment = Record<string, string | undefined>;

export const GO_MODULE = 'example.invalid/metadata';
/** A go.mod; `extra` is appended after the `go` line. */
export const goMod = (module = GO_MODULE, extra = '') => `module ${module}\n\ngo 1.21\n${extra}`;
/** A Go module with a Python and a TypeScript anchor: a go.mod-only edit of it can take the keyed route. */
export const GO_TREE: Record<string, string> = {
  '.gitignore': '.codegraph*/\n',
  'fixture_anchor.py': 'def fixtureAnchor():\n    return 9\n',
  'fixture_object.ts': `export const fixtureObject = {\n${Array.from({ length: 12 }, (_, i) => `  fixtureMember${i}: ${i},`).join('\n')}\n};\n`,
  'go.mod': goMod(),
  'main.go': `package main\n\nimport "${GO_MODULE}/pkg/util"\n\nfunc main() {\n\tutil.Helper()\n}\n`,
  'pkg/util/util.go': 'package util\n\n// Helper answers one.\nfunc Helper() int {\n\treturn 1\n}\n',
};
/** A C# project: resolution stamps its project file and its folder's listing with size, times and mode. */
export const CSHARP_PROJECT: Record<string, string> = {
  'app.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n',
  'Program.cs': 'namespace App;\n\npublic static class Program\n{\n    public static int Main() => Helper.One();\n}\n\n'
    + 'public static class Helper\n{\n    public static int One() => 1;\n}\n',
};

export async function withEnv<T>(mapping: Environment, run: () => T | Promise<T>): Promise<T> {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(mapping)) {
    prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await run(); } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

const gitIn = (root: string, args: string[]) => git(root, ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
  '-c', 'user.email=fixture@example.invalid', ...args]).trim();

export interface SharedFixture {
  directory: string;
  root: string;
  checkout: SharedCheckout;
  generation: string;
  /** The environment the shared checkout is read and synced under. */
  environment: Environment;
  /** An environment with no shared store, where `CODEGRAPH_DIR` names a stock index. */
  stock(dir: string): Environment;
}

/** A git checkout of `files`, bound to its own shared store, with the base built and the clean overlay published. */
export async function sharedFixture(directory: string, id: string, files: Record<string, string>): Promise<SharedFixture> {
  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = `example.invalid/codegraph/${id}`;
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'empty-config'));
  fs.mkdirSync(store);
  fs.mkdirSync(root);
  writeFiles(root, files);
  gitIn(root, ['init', '-q', '--initial-branch=main']);
  gitIn(root, ['config', 'core.autocrlf', 'false']);
  gitIn(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  gitIn(root, ['add', '--all']);
  gitIn(root, ['commit', '-qm', 'Public synthetic fixture']);
  gitIn(root, ['update-ref', 'refs/remotes/origin/main', gitIn(root, ['rev-parse', 'HEAD'])]);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'),
    JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));
  const environment: Environment = { XDG_CONFIG_HOME: config, CODEGRAPH_SHARED_DIR: store, CODEGRAPH_DIR: '.codegraph',
    CODEGRAPH_TRACE_SHARED_PHASES: undefined, CODEGRAPH_SHARED_PHASE_SNAPSHOTS: undefined, CODEGRAPH_TRACE_REPLAY_WORK: undefined };
  const { checkout, generation } = await withEnv(environment, async () => {
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('UNKNOWN: the fixture did not bind to its shared store');
    const { generation } = await buildBase(repo);
    const published = await initShared(checkout);
    if (published !== generation) throw new Error(`UNKNOWN: init published ${published}, the base is ${generation}`);
    return { checkout, generation };
  });
  const stock = (dir: string): Environment => ({ XDG_CONFIG_HOME: path.join(directory, 'empty-config'),
    CODEGRAPH_SHARED_DIR: path.join(directory, 'empty-store'), CODEGRAPH_DIR: dir,
    CODEGRAPH_TRACE_SHARED_PHASES: undefined, CODEGRAPH_SHARED_PHASE_SNAPSHOTS: undefined });
  return { directory, root, checkout, generation, environment, stock };
}

/** A git clone of the fixture's checkout at its commit, in a directory of its own (another checkout of the same tree). */
export function cloneCheckout(fixture: SharedFixture, name: string): string {
  const root = path.join(fixture.directory, name);
  gitIn(fixture.directory, ['clone', '-q', fixture.root, root]);
  return root;
}

/** A fresh stock index of `root` under `environment`; returns its database path. */
export async function stockIndex(root: string, environment: Environment): Promise<string> {
  return withEnv(environment, async () => {
    const graph = await CodeGraph.init(root);
    try {
      const result = await graph.indexAll();
      if (!(result.success && result.filesIndexed > 0 && result.filesErrored === 0)) {
        throw new Error(`UNKNOWN: the stock index of ${root} indexed ${result.filesIndexed}, errored ${result.filesErrored}`);
      }
      return getDatabasePath(root);
    } finally { graph.close(); }
  });
}

export function openReadOnly(file: string): SqliteDatabase {
  return createDatabase(file, { readOnly: true }).db;
}

/** The published shared reader of the fixture's checkout; the caller closes it. */
export async function openPublished(fixture: SharedFixture): Promise<DatabaseConnection> {
  return withEnv(fixture.environment, () => {
    const { connection, status } = openSharedIndex(fixture.checkout);
    if (!connection) throw new Error(`UNKNOWN: the published reader did not open (${status.state}: ${status.refusal ?? ''})`);
    if (status.state !== 'ready' || status.generation !== fixture.generation) {
      connection.close();
      throw new Error(`UNKNOWN: the published reader is ${status.state} at ${status.generation}`);
    }
    return connection;
  });
}

/** The rows check's search options for a published reader, as the scoped sync matrix sets them. */
export function publishedSearchOptions(db: SqliteDatabase) {
  const baseOnlySearch = !db.prepare('SELECT 1 FROM main.project_metadata WHERE key = ?').get(SHARED_HAS_DELTA_KEY);
  return { baseOnlySearch, requireSearchPopulation: 'verify-empty' as const };
}

/** `keyed` is the route the sync chooses; `exact` forces the exact replay a section 5 rebuild takes. */
export type Route = 'keyed' | 'exact';

/** Syncs the checkout once and reports the replay's route and the files it parsed. */
export async function syncOnce(fixture: SharedFixture, route: Route) {
  const runs: replay.OverlayReplay[] = [];
  const parsed: string[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true,
      onParse: file => { parsed.push(file); options.onParse?.(file); },
      ...(route === 'exact' ? { forceExactReplay: true } : {}) });
    runs.push(result);
    return result;
  });
  let generation: string;
  try { generation = await withEnv(fixture.environment, () => syncShared(fixture.checkout)); } finally { observed.mockRestore(); }
  if (generation !== fixture.generation) throw new Error(`UNKNOWN: the sync published ${generation}, the base is ${fixture.generation}`);
  const work: { dependencyExecution?: { route: string; reason?: string } } | undefined = runs.at(-1)?.replayWork;
  return { replays: runs.length, route: work?.dependencyExecution?.route ?? null, reason: work?.dependencyExecution?.reason ?? null,
    patched: runs.at(-1)?.publication?.kind ?? null, parsed };
}

/** `codegraph status --json` of the built CLI in `root` under `environment`. */
export function cliStatus(root: string, environment: Environment): Record<string, unknown> {
  const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...environment, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' })) {
    if (value !== undefined) env[key] = value;
  }
  const run = spawnSync(process.execPath, [bin, 'status', '--json'], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  if (run.status !== 0) throw new Error(`UNKNOWN: status exited ${run.status}: ${run.stderr}`);
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

export function scratch(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
