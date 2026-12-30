/**
 * Ruling 190 fixture: a resolver memo must post its dependencies for every
 * reader that uses it. Build a shared base at the parent commit, publish an
 * overlay, write the target change, sync, and compare the published graph's
 * edges and references with fresh standalone indexes of the target and of the
 * parent, each built in its own clone.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

export interface MemoCase {
  /** Files committed in the parent. */
  before: Record<string, string>;
  /** The target change, written to the working tree before the sync; null deletes a file. */
  change: Record<string, string | null>;
}

export interface MemoCaseOptions {
  /** Publish an unrelated edit first, so the target sync's predecessor is an overlay with a delta. */
  established?: boolean;
  /** Synthesis passes whose language gate is turned off for the whole case (base, sync and both oracles). */
  disabledPasses?: readonly string[];
}

export interface Route {
  route?: 'keyed' | 'fallback';
  reason?: string;
}

export interface MemoRun {
  routes: Route[];
  synced: GraphRows;
  target: GraphRows;
  parent: GraphRows;
}

export interface GraphRows {
  edges: string[];
  refs: string[];
}

const repo = 'github.com/example/memo-dependencies';
const unrelated = { 'unrelated.ts': 'function isolated() {}\nexport function isolatedCaller() { isolated(); }\n' };
const establishedEdit = {
  'established.ts': 'export function establishedTarget() {}\nexport function establishedCaller() { establishedTarget(); }\n',
};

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

// Named so a reader of a failure sees which symbols differ; contains edges carry no resolution.
const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;

function readRows(db: SqliteDatabase): GraphRows {
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES), refs: rows(REFS) };
}

function disablePasses(names: readonly string[]): () => void {
  const restore: Array<() => void> = [];
  for (const name of names) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    restore.push(() => { pass.gate = gate; });
  }
  return () => { for (const undo of restore) undo(); };
}

/** Run one case; every directory it makes is removed before it returns. */
export async function runMemoCase(spec: MemoCase, options: MemoCaseOptions = {}): Promise<MemoRun> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-memo-dependencies-'));
  const restorePasses = disablePasses(options.disabledPasses ?? []);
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
    writeFiles(root, { ...unrelated, ...spec.before });
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    if (options.established) {
      writeFiles(root, establishedEdit);
      expect(await syncShared(checkout)).toBe(generation);
    }

    writeFiles(root, spec.change);
    const routes: Route[] = [];
    const replayOverlay = replay.replayOverlay;
    const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async replayOptions => {
      const result = await replayOverlay({ ...replayOptions, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: Route };
      routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
      return result;
    });
    try {
      expect(await syncShared(checkout)).toBe(generation);
    } finally {
      observed.mockRestore();
    }

    const { connection, status } = openSharedIndex(checkout);
    if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
    let synced: GraphRows;
    try { synced = readRows(connection.getDb()); } finally { connection.close(); }

    const fresh = async (which: 'target' | 'parent'): Promise<GraphRows> => {
      const oracleRoot = path.join(directory, `oracle-${which}`);
      git(directory, ['clone', '-q', '--no-hardlinks', root, oracleRoot]);
      git(oracleRoot, ['checkout', '-q', parentCommit]);
      if (options.established) writeFiles(oracleRoot, establishedEdit);
      if (which === 'target') writeFiles(oracleRoot, spec.change);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${which}`));
      const graph = await CodeGraph.init(oracleRoot);
      try {
        expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      } finally { graph.close(); }
      const db = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
      try { return readRows(db); } finally { db.close(); }
    };
    return { routes, synced, target: await fresh('target'), parent: await fresh('parent') };
  } finally {
    scorer.mockRestore();
    restorePasses();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The sync took the keyed patch, the fixture changes the graph (so a
 * comparison with the parent index fails), and the published graph equals a
 * fresh index of the target.
 */
export function expectKeyedTargetParity(run: MemoRun): void {
  const evidence = JSON.stringify(run.routes);
  expect(run.routes.length, `sync replay runs ${evidence}`).toBeGreaterThan(0);
  for (const route of run.routes) expect(route, `sync replay routes ${evidence}`).toEqual({ route: 'keyed', reason: undefined });
  expect(run.target.edges.length, 'the target oracle has edges').toBeGreaterThan(0);
  expect(run.parent, 'the fixture changes the fresh graph, so the parent oracle must differ').not.toEqual(run.target);
  expect(run.synced, 'the published graph differs from the parent index').not.toEqual(run.parent);
  expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
  expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
}
