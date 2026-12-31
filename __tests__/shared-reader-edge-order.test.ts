/**
 * Tester item 3 (INFRA-6812, R9 repair plan 1.2 item 4; tester T9): after the
 * rebuild that ruling 136 section 5 keeps for a damaged receipt, the shared
 * overlay must answer reads exactly as a fresh standalone index of the same
 * tree does.
 *
 * The CLI flow at 39a206ad (Job infra-6812-r9-public-cli-flow2-7sfvf) saw
 * `context "<query>" --format json --no-code` list the same edges as a fresh
 * index in a different order. Storage order is not the oracle (ruling 136 item
 * 6): this file compares what the readers return, through the reader call that
 * `context` and `explore` share (`findEdgesBetweenNodes`, the edge recovery in
 * `ContextBuilder`) and through the built CLI with the repository's comparator
 * (`scripts/shared-graph/cli-compare.mjs`).
 *
 * The fixture is eight TypeScript modules in a ring, each with an interface and
 * three functions that call and reference their neighbours, beside 520 one-line
 * files (an index of 500 files or more gets explore's relationships section).
 * One module changes; a sync publishes an overlay; the overlay's replay-input
 * receipt is then removed (a damaged receipt), so the next sync drops the prior
 * overlay and rebuilds it from the base on the keyed route (repair plan D2).
 * That rebuild wrote the rows the reads below see.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as cliCompare from '../scripts/shared-graph/cli-compare.mjs';
import CodeGraph, { DatabaseConnection, getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex, overlayPath } from '../src/shared/store';
import type { EdgeKind } from '../src/types';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const MODULES = 8;
const EDITED = 4;
const FILLER = 520;
/** The replay-input receipt `publishOverlay` reads from a prior overlay (src/shared/init.ts). */
const WITNESS_RECEIPT = 'shared_replay_input_witnesses';
/** The edge kinds ContextBuilder recovers between selected nodes. */
const RECOVERY_KINDS: EdgeKind[] = ['calls', 'extends', 'implements', 'references', 'overrides', 'navigates'];
const READS = [
  ['context', 'mod4Step mod3Check mod5Leaf', '--format', 'json', '--no-code'],
  ['context', 'step check leaf', '--format', 'json', '--no-code'],
  ['explore', 'step check leaf'],
  ['explore', 'mod4Step', 'mod3Check', 'mod5Leaf'],
].map(args => cliCompare.readSpec(args));

type Environment = Record<string, string | undefined>;

interface ReplayRun { forced: boolean; previousOverlay: boolean; fallback?: string; rebuildReason?: string; error?: string }

const cap = (name: string) => name[0]!.toUpperCase() + name.slice(1);

/** One module of the ring; `edited` changes one statement of the leaf. */
function moduleSource(i: number, edited: boolean): string {
  const m = `mod${i}`;
  const next = `mod${(i + 1) % MODULES}`;
  const prev = `mod${(i + MODULES - 1) % MODULES}`;
  return [
    `import { ${next}Step, ${next}Check, type ${cap(next)}Box } from './${next}';`,
    `import { ${prev}Check, type ${cap(prev)}Box } from './${prev}';`,
    `export interface ${cap(m)}Box { value: number }`,
    `export function ${m}Step(input: ${cap(prev)}Box): ${cap(next)}Box {`,
    `  return { value: ${next}Step({ value: input.value - 1 }).value + ${m}Check(input) + ${prev}Check(input) };`,
    '}',
    `export function ${m}Check(input: ${cap(prev)}Box): number {`,
    `  return ${next}Check({ value: input.value }) > 0 ? 1 : ${m}Leaf(input);`,
    '}',
    `export function ${m}Leaf(input: ${cap(m)}Box | ${cap(next)}Box): number {`,
    edited ? `  return input.value * ${i + 2} + 1;` : `  return input.value * ${i + 2};`,
    '}',
    '',
  ].join('\n');
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

async function withEnv<T>(mapping: Environment, run: () => T | Promise<T>): Promise<T> {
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

let directory: string;
let root: string;
let checkout: SharedCheckout;
let environment: Environment;
let freshEnvironment: Environment;
let generation: string;
let freshDb: string;
const problems: string[] = [];
let runs: ReplayRun[] | undefined;

beforeAll(async () => {
  // In-process opens use SQLite without the native scorer; the CLI loads its own.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const originalReplay = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const run: ReplayRun = { forced: Boolean(options.forceExactReplay), previousOverlay: Boolean(options.previousOverlayPath),
      fallback: options.sparsePublicationFallback, rebuildReason: options.rebuildReason };
    runs?.push(run);
    try { return await originalReplay(options); } catch (error) { run.error = String(error); throw error; }
  });

  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reader-edge-order-'));
  root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = 'example.invalid/codegraph/reader-edge-order';
  environment = { XDG_CONFIG_HOME: config, CODEGRAPH_SHARED_DIR: store, CODEGRAPH_DIR: '.codegraph' };
  freshEnvironment = { XDG_CONFIG_HOME: path.join(directory, 'empty-config'), CODEGRAPH_SHARED_DIR: path.join(directory, 'empty-store'),
    CODEGRAPH_DIR: '.codegraph-fresh' };
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  fs.mkdirSync(store);
  const files: Record<string, string> = { '.gitignore': '.codegraph*/\n' };
  for (let i = 0; i < MODULES; i++) files[`src/mod${i}.ts`] = moduleSource(i, false);
  for (let k = 0; k < FILLER; k++) files[`filler/f${String(k).padStart(4, '0')}.ts`] = `export const filler${k} = ${k};\n`;
  writeFiles(root, files);
  const runGit = (...args: string[]) => git(root, ['-c', 'core.hooksPath=/dev/null', ...args]).trim();
  runGit('init', '-q', '--initial-branch=main');
  runGit('remote', 'add', 'origin', `https://${repo}.git`);
  runGit('add', '--all');
  runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Public synthetic fixture');
  runGit('update-ref', 'refs/remotes/origin/main', runGit('rev-parse', 'HEAD'));
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'),
    JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));

  await withEnv(environment, async () => {
    const bound = sharedCheckout(root);
    if (!bound) throw new Error('UNKNOWN: the fixture did not bind to the shared store');
    checkout = bound;
    generation = (await buildBase(repo)).generation;
    expect(await initShared(checkout)).toBe(generation);
    writeFiles(root, { [`src/mod${EDITED}.ts`]: moduleSource(EDITED, true) });
    expect(await syncShared(checkout)).toBe(generation);

    // A damaged receipt: the prior overlay no longer holds its replay-input witnesses.
    const overlay = new DatabaseSync(overlayPath(checkout));
    try {
      const removed = overlay.prepare('DELETE FROM project_metadata WHERE key = ?').run(WITNESS_RECEIPT).changes;
      if (removed !== 1) problems.push(`fixture: removed ${removed} replay-input receipt rows, expected 1`);
    } finally { overlay.close(); }
    runs = [];
    try { expect(await syncShared(checkout)).toBe(generation); } finally {
      const rebuilt = runs;
      runs = undefined;
      // Repair plan D2: the damaged predecessor is rebuilt from the base on the keyed route, which reports the refusal.
      const expected = [{ forced: false, previousOverlay: false, rebuildReason: 'missing-replay-input-witnesses' }];
      if (JSON.stringify(rebuilt) !== JSON.stringify(expected)) {
        problems.push(`fixture: the sync after the damaged receipt ran ${JSON.stringify(rebuilt)}, expected ${JSON.stringify(expected)}`);
      }
    }
  });

  await withEnv(freshEnvironment, async () => {
    const graph = await CodeGraph.init(root);
    try {
      const index = await graph.indexAll();
      if (!(index.success && index.filesIndexed >= MODULES + FILLER && index.filesErrored === 0)) {
        problems.push(`fixture: fresh index ${index.filesIndexed} indexed, ${index.filesErrored} errored`);
      }
      freshDb = getDatabasePath(root);
    } finally { graph.close(); }
  });
}, 600_000);

afterAll(() => {
  vi.restoreAllMocks();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

type Db = ReturnType<DatabaseConnection['getDb']>;

function readers<T>(read: (queries: QueryBuilder, db: Db) => T): { shared: T; fresh: T } {
  return withEnvSync(environment, () => {
    const opened = openSharedIndex(checkout);
    if (!opened.connection) throw new Error(`UNKNOWN: the shared index did not open: ${JSON.stringify(opened.status)}`);
    const fresh = DatabaseConnection.open(freshDb, { readOnly: true });
    try {
      return { shared: read(new QueryBuilder(opened.connection.getDb(), true), opened.connection.getDb()),
        fresh: read(new QueryBuilder(fresh.getDb()), fresh.getDb()) };
    } finally { opened.connection.close(); fresh.close(); }
  });
}

function withEnvSync<T>(mapping: Environment, run: () => T): T {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(mapping)) {
    prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return run(); } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('shared readers after the rebuild of a damaged prior overlay', () => {
  test('the rebuild route wrote the overlay', () => {
    expect(problems, problems.join(' | ')).toEqual([]);
  });

  test('edge recovery lists edges as a fresh index', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    const { shared, fresh } = readers((queries, db) => {
      // The ids in a fixed order: functions and interfaces of the ring, by file and line.
      const ids = (db.prepare(`SELECT id FROM nodes WHERE kind IN ('function', 'interface') AND file_path LIKE 'src/%'
        ORDER BY file_path, start_line`).all() as Array<{ id: string }>).map(row => row.id);
      return { ids, edges: queries.findEdgesBetweenNodes(ids, RECOVERY_KINDS) };
    });
    expect(shared.ids, 'the same node ids on both sides').toEqual(fresh.ids);
    // The fixture must put rows on both sides of the shared view: edited-module edges in the overlay, the rest in the base.
    const overlaySources = readers((_queries, db) =>
      (db.prepare("SELECT count(*) AS n FROM main.edges WHERE kind = 'calls'").get() as { n: number }).n).shared;
    expect(overlaySources, 'fixture: the rebuilt overlay holds calls edges').toBeGreaterThan(0);
    expect(fresh.edges.length, 'fixture: the fresh index has more edges than the overlay').toBeGreaterThan(overlaySources);
    const line = (e: { source: string; target: string; kind: string; line?: number; column?: number }) =>
      `${e.source}>${e.target}:${e.kind}@${e.line ?? ''}:${e.column ?? ''}`;
    const sharedLines = shared.edges.map(line), freshLines = fresh.edges.map(line);
    const label = JSON.stringify([...sharedLines].sort()) === JSON.stringify([...freshLines].sort()) ? 'order-only' : 'content';
    const first = sharedLines.findIndex((value, i) => value !== freshLines[i]);
    expect(shared.edges, `findEdgesBetweenNodes differs from a fresh index (${label}) at ${first}: `
      + `shared ${sharedLines[first]}, fresh ${freshLines[first]}`).toEqual(fresh.edges);
  });

  test('CLI context and explore equal a fresh index', () => {
    expect(problems, `UNKNOWN: ${problems.join(' | ')}`).toEqual([]);
    const command = [process.execPath, BIN];
    const cliEnv = (overrides: Environment) => ({ ...process.env, ...overrides, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' });
    const started = Date.now();
    const shared = cliCompare.runReads({ command, cwd: root, env: cliEnv(environment), reads: READS });
    const sharedMs = Date.now() - started;
    const fresh = cliCompare.runReads({ command, cwd: root, env: cliEnv(freshEnvironment), reads: READS });
    const freshMs = Date.now() - started - sharedMs;
    const comparison = cliCompare.compareReads(shared, fresh, READS);
    const compareMs = Date.now() - started - sharedMs - freshMs;
    console.log(`R9_CLI_COMPARE_COST ${JSON.stringify({ reads: READS.length, sharedMs, freshMs, compareMs,
      perRead: shared.rows.map((row: { args: string[]; ms: number }, i: number) => ({ read: row.args[0], shared: row.ms, fresh: fresh.rows[i].ms })) })}`);
    for (const row of fresh.rows) {
      expect(row.status, `fixture: fresh ${row.args.join(' ')} failed: ${row.stderr.toString().slice(0, 300)}`).toBe(0);
      expect(row.stdout.length, `fixture: fresh ${row.args.join(' ')} printed nothing`).toBeGreaterThan(0);
    }
    expect(comparison.state, `CLI reads differ from a fresh index: ${cliCompare.describeDifferences(comparison)}`).toBe('equal');
  }, 300_000);
});
