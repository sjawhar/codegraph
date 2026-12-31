/**
 * A file over the 4 MiB source limit in a shared checkout's change (INFRA-6812,
 * R9 repair plan 2.4). A fresh index stores such a file as a row with no
 * nodes; the keyed sync must publish the same graph, with no untyped throw.
 * A same-size rewrite of such a file is a change too: the index keeps only
 * the file's size, but Go's unread-file witness reads its bytes, so a fresh
 * index of the rewritten tree can resolve differently.
 *
 * Such a file reads as null by design, in a full index too, which reads it as
 * a file with no content: no scoped pass may take that null for damaged input.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { indexedHashInput, MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as constAliasPlanner from '../src/shared/scoped-const-alias-synthesis';
import * as jsxPlanner from '../src/shared/scoped-jsx-synthesis';
import * as registryPlanner from '../src/shared/scoped-object-registry-synthesis';
import * as vuexPlanner from '../src/shared/scoped-vuex-dispatch-synthesis';
import { openSharedIndex } from '../src/shared/store';

interface Case {
  before: Record<string, string>;
  /** Each file's new text, or null where the change removes it. */
  change: Record<string, string | null>;
}

interface Rows {
  edges: string[];
  refs: string[];
  files: string[];
}

interface Run {
  /** The route of each replay the sync ran (none when the sync saw no change). */
  routes: Array<{ route?: string; reason?: string }>;
  /** What the sync threw, or null. */
  error: string | null;
  /** What a scoped synthesis planner threw; the route says only `failed-derived-edge-synthesis`. */
  plannerErrors: string[];
  synced: Rows | null;
  target: Rows;
  parent: Rows;
}

const repo = 'github.com/example/oversize-sync';
// Comment lines of 80 bytes: 55,000 of them are 4,400,000 bytes, over the limit.
const pad = (lines: number) => `// ${'x'.repeat(76)}\n`.repeat(lines);
const OVER = 55_000;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;
// Every stored column but the two clock readings.
const FILES = `SELECT path, content_hash, language, size, node_count, errors FROM files ORDER BY path`;

function readRows(db: SqliteDatabase): Rows {
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES), refs: rows(REFS), files: rows(FILES) };
}

type Planner = (...args: never[]) => Promise<unknown>;

/** Record what a scoped synthesis planner throws, and throw it on. */
function recordThrows<M extends Record<N, Planner>, N extends string>(module: M, name: N, thrown: string[]) {
  const original: Planner = module[name];
  return vi.spyOn(module, name).mockImplementation((async (...args: never[]) => {
    try {
      return await original(...args);
    } catch (error) {
      thrown.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }) as M[N]);
}

/** Build a shared base at the parent, write the change, sync, and index parent and target fresh. */
async function runCase(spec: Case): Promise<Run> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-oversize-sync-'));
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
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
    writeFiles(root, spec.before);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);

    writeFiles(root, spec.change);
    const routes: Run['routes'] = [];
    const replayOverlay = replay.replayOverlay;
    const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async replayOptions => {
      const result = await replayOverlay({ ...replayOptions, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
      routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
      return result;
    });
    const plannerErrors: string[] = [];
    const planners = [
      recordThrows(constAliasPlanner, 'planScopedConstAliasSynthesis', plannerErrors),
      recordThrows(jsxPlanner, 'planScopedJsxSynthesis', plannerErrors),
      recordThrows(registryPlanner, 'planScopedObjectRegistrySynthesis', plannerErrors),
      recordThrows(vuexPlanner, 'planScopedVuexDispatchSynthesis', plannerErrors),
    ];
    let error: string | null = null;
    try {
      expect(await syncShared(checkout)).toBe(generation);
    } catch (thrown) {
      error = `${thrown instanceof Error ? thrown.constructor.name : typeof thrown}: ${String(thrown).slice(0, 2000)}`;
    } finally {
      observed.mockRestore();
      for (const planner of planners) planner.mockRestore();
    }

    let synced: Rows | null = null;
    if (error === null) {
      const { connection, status } = openSharedIndex(checkout);
      if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
      try { synced = readRows(connection.getDb()); } finally { connection.close(); }
    }

    const fresh = async (which: 'target' | 'parent'): Promise<Rows> => {
      const oracleRoot = path.join(directory, `oracle-${which}`);
      git(directory, ['clone', '-q', '--no-hardlinks', root, oracleRoot]);
      git(oracleRoot, ['checkout', '-q', parentCommit]);
      if (which === 'target') writeFiles(oracleRoot, spec.change);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${which}`));
      const graph = await CodeGraph.init(oracleRoot);
      try {
        expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      } finally { graph.close(); }
      const db = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
      try { return readRows(db); } finally { db.close(); }
    };
    return { routes, error, plannerErrors, synced, target: await fresh('target'), parent: await fresh('parent') };
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

type Route = Run['routes'][number];
const KEYED: Route = { route: 'keyed', reason: undefined };

/** The sync threw nothing, took `route`, and published what a fresh index of the target holds. */
function expectParity(run: Run, route: Route = KEYED): void {
  const evidence = JSON.stringify({ error: run.error, plannerErrors: run.plannerErrors, routes: run.routes });
  expect(run.error, `the sync threw ${evidence}`).toBeNull();
  expect(run.plannerErrors, `a scoped synthesis planner threw ${evidence}`).toEqual([]);
  expect(run.routes.length, `the change reaches a replay ${evidence}`).toBeGreaterThan(0);
  for (const taken of run.routes) expect(taken, `sync replay routes ${evidence}`).toEqual(route);
  expect(run.synced!.files, 'published files against a fresh index of the target').toEqual(run.target.files);
  expect(run.synced!.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
  expect(run.synced!.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
}

// One file imports and calls a function the other declares.
const caller = {
  'a.ts': "import { helper } from './b';\nexport function run() { helper(); }\n",
  'b.ts': 'export function helper() {}\n',
};
const big = (head: string, lines = OVER) => `${head}\n${pad(lines)}`;

// Big's own Run is declared in a Go file the index cannot read; the resolver
// reads that file's bytes (GO_UNREAD_WITNESSES), so whether that file declares
// Run decides whether both calls reach Other's Run in a fresh index.
const goCallers = {
  'go.mod': 'module example.com/m\n\ngo 1.22\n',
  'p/b_first.go': 'package p\n\nfunc first() {\n\tnew(Big).Run()\n}\n',
  'p/c_second.go': 'package p\n\nfunc second() {\n\tnew(Big).Run()\n}\n',
  'p/d_big.go': 'package p\n\ntype Big struct {\n\tOther\n}\n',
  'p/d_other.go': 'package p\n\ntype Other struct{}\n\nfunc (Other) Run() {}\n',
};

// Each change puts a file over the limit into the sync, or edits beside one,
// and changes what a fresh index stores.
const changes: Array<[name: string, spec: Case]> = [
  ['an added file over the limit', { before: caller, change: { 'big.ts': big('export function big() {}') } }],
  // The fresh index drops helper's node, so a.ts's call no longer resolves.
  ['a file grown past the limit', { before: caller, change: { 'b.ts': big('export function helper() {}') } }],
  ['an oversized file rewritten to another size', {
    before: { ...caller, 'big.ts': big('export function big() {}') },
    change: { 'big.ts': big('export function big() {}', OVER + 1) },
  }],
  // The constant alias pass resolves `alias` through b.ts, which now reads as null.
  ['an alias of a function in a file grown past the limit', {
    before: {
      'a.ts': "import { helper } from './b';\nexport const alias = helper;\nexport function run() { alias(); }\n",
      'b.ts': 'export function helper() {}\n',
    },
    change: { 'b.ts': big('export function helper() {}') },
  }],
  // The oversized file is not in the change: it must not keep an unrelated edit off the keyed route.
  ['an unrelated edit beside an unchanged file over the limit', {
    before: { ...caller, 'big.ts': big('export function big() {}') },
    change: { 'b.ts': 'export function helper() { return 1; }\n' },
  }],
  ['an unrelated Go edit beside an unchanged Go file over the limit', {
    before: { ...goCallers, 'p/e_huge.go': big('package p\n\nfunc (Big) Run() {}') },
    change: { 'p/d_other.go': 'package p\n\ntype Other struct{}\n\nfunc (Other) Run() { _ = 1 }\n' },
  }],
];

const goChanges: Array<[name: string, spec: Case]> = [
  // Same byte count, different bytes: the index stores the same row for both.
  ['a same-size Go rewrite', {
    before: { ...goCallers, 'p/e_huge.go': big('package p\n\nfunc (Big) Run() {}') },
    change: { 'p/e_huge.go': big('package p\n\nfunc (Big) Rux() {}') },
  }],
  ['an added Go file over the limit', { before: goCallers, change: { 'p/e_huge.go': big('package p\n\nfunc (Big) Run() {}') } }],
  ['an oversized Go file rewritten to another size', {
    before: { ...goCallers, 'p/e_huge.go': big('package p\n\nfunc (Big) Run() {}') },
    change: { 'p/e_huge.go': big('package p\n\nfunc (Big) Runx() {}') },
  }],
  ['a removed Go file over the limit', {
    before: { ...goCallers, 'p/e_huge.go': big('package p\n\nfunc (Big) Run() {}') },
    change: { 'p/e_huge.go': null },
  }],
];

describe.runIf(process.platform === 'linux')('a shared sync of a file over the source limit', () => {
  test('the fixtures are over the limit', () => {
    expect(Buffer.byteLength(big(''))).toBeGreaterThan(MAX_SOURCE_FILE_SIZE_BYTES);
    expect(changes).toHaveLength(6);
    expect(goChanges).toHaveLength(4);
  });

  for (const [name, spec] of changes) {
    test(`oversize: ${name}`, async () => {
      const run = await runCase(spec);
      expect(run.parent.files, 'the change reaches a fresh index').not.toEqual(run.target.files);
      expectParity(run);
    }, 300_000);
  }

  // A fresh index stores the same row for both texts, so the published graph
  // equals it either way; the change must still reach the sync.
  test('oversize: a same-size rewrite reaches the sync', async () => {
    const run = await runCase({
      before: { ...caller, 'big.ts': big('export function one() {}') },
      change: { 'big.ts': big('export function two() {}') },
    });
    expectParity(run);
  }, 300_000);

  // Go's resolver reads the bytes of a package file over the limit
  // (`witnessGoUnreadMethod`) and posts no dependency on them, so the keyed
  // route cannot select the calls they move (plan 2.4: c2 posts it). Until
  // then such a change takes the edit-shape exit; on the keyed route it
  // published the parent's edges for these calls.
  for (const [name, spec] of goChanges) {
    test(`oversize: ${name}`, async () => {
      const run = await runCase(spec);
      expect(run.target.edges, 'the unread bytes reach a fresh graph').not.toEqual(run.parent.edges);
      expectParity(run, { route: 'fallback', reason: 'unproved-go-unread-file-change' });
    }, 300_000);
  }

  // A full index keeps only an oversized file's size: two files of one size
  // and different bytes store the same row, the row every drift check hashes.
  test('a full index stores an oversized file by its size alone', async () => {
    const indexRow = async (text: string) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-oversize-full-'));
      try {
        writeFiles(root, { ...caller, 'big.ts': text });
        vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(root, 'unused-store'));
        const graph = await CodeGraph.init(root);
        try {
          expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
        } finally { graph.close(); }
        const db = createDatabase(getDatabasePath(root), { readOnly: true }).db;
        try {
          const file = db.prepare(FILES.replace('ORDER BY path', "WHERE path = 'big.ts'")).get() as Record<string, unknown>;
          const nodes = db.prepare("SELECT count(*) AS n FROM nodes WHERE file_path = 'big.ts'").get() as { n: number };
          const stored = indexedHashInput(Number(file.size), () => fs.readFileSync(path.join(root, 'big.ts'), 'utf-8'));
          return { file, nodes: nodes.n, drift: createHash('sha256').update(stored).digest('hex') !== file.content_hash };
        } finally { db.close(); }
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    };
    const one = await indexRow(big('export function one() {}'));
    const two = await indexRow(big('export function two() {}'));
    expect(one.file.size).toBe(Buffer.byteLength(big('export function one() {}')));
    expect(one).toMatchObject({ nodes: 0, drift: false, file: { node_count: 0 } });
    expect(JSON.parse(String(one.file.errors))).toMatchObject([{ code: 'size_exceeded', severity: 'warning' }]);
    expect(two).toEqual(one);
  }, 300_000);
});
