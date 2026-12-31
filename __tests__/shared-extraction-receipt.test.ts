/**
 * A keyed shared sync of a file whose extraction carries a warning (a Pascal
 * `.inc` fragment that parses with no symbols) must stay on the keyed route and
 * publish the graph a fresh index of the same tree has. The sync used to throw
 * `Missing raw extraction receipt for <file>` (replay-dependency-selection.ts),
 * a crash and not a ruling 136 section 5 route. The Pascal case is
 * census group c fixture P8 (`/work/r9-memo-c-scratch.eEL7iR/fixtures-pascal.md`)
 * with one reader, so the memoized second reader that P8 also checks (a ruling
 * 190 memo defect, `shared-memo-deps-c.test.ts`) does not decide the result.
 * The census group a2 `GO_UNREAD_WITNESSES` case is the other writer of the same
 * throw, a file over the source limit; PR b1 owns it (`shared-oversize-sync.test.ts`).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ExtractionOrchestrator } from '../src/extraction';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { EXTRACTION_RECEIPT, replayExtractionSelection } from '../src/shared/replay-extraction';
import { openSharedIndex } from '../src/shared/store';
import type { Language } from '../src/types';

// The retry pass runs only on a parse worker pool, which needs the compiled
// worker. While `active`, the orchestrator sees a worker script and gets this
// pool: it parses in-process and fails a file's first `failures` requests the
// way a dying worker does, so the retry passes run.
const flaky = vi.hoisted(() => ({ active: false, failures: new Map<string, number>() }));
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  const existsSync = (file: import('fs').PathLike) =>
    (flaky.active && String(file).endsWith('parse-worker.js')) || actual.existsSync(file);
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});
vi.mock('../src/extraction/parse-pool', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/extraction/parse-pool')>();
  class FlakyPool {
    readonly size = 1;
    prewarm(): void {}
    recycleAll(): void {}
    async destroy(): Promise<void> {}
    async requestParse(task: { filePath: string; content: string; language: Language; frameworkNames?: string[] }) {
      const left = flaky.failures.get(task.filePath) ?? 0;
      if (left > 0) {
        flaky.failures.set(task.filePath, left - 1);
        throw new Error('Worker exited unexpectedly (planted)');
      }
      const { loadGrammarsForLanguages } = await import('../src/extraction/grammars');
      await loadGrammarsForLanguages([task.language]);
      const { extractFromSource } = await import('../src/extraction/tree-sitter');
      return extractFromSource(task.filePath, task.content, task.language, task.frameworkNames);
    }
  }
  return { ...actual, ParseWorkerPool: FlakyPool };
});

type Files = Record<string, string | null>;
interface Route { route?: string; reason?: string }
interface GraphRows { edges: string[]; refs: string[] }
interface StepRun { routes: Route[]; synced: GraphRows; fresh: GraphRows }

const repo = 'github.com/example/extraction-receipt';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Files): void {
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

function readRows(db: SqliteDatabase): GraphRows {
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES), refs: rows(REFS) };
}

/**
 * Commit `before`, build a shared base, init a checkout on it, then write and
 * sync each step in turn. After each step, read the published graph and a fresh
 * standalone index of the same tree (its own clone). Returns the fresh index of
 * the parent tree as well. Every directory it makes is removed.
 */
async function runSteps(before: Record<string, string>, steps: readonly Files[]): Promise<{ parent: GraphRows; steps: StepRun[] }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-extraction-receipt-'));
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
    writeFiles(root, before);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);

    let oracles = 0;
    const fresh = async (applied: readonly Files[]): Promise<GraphRows> => {
      const oracleRoot = path.join(directory, `oracle-${oracles}`);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${oracles++}`));
      try {
        git(directory, ['clone', '-q', '--no-hardlinks', root, oracleRoot]);
        git(oracleRoot, ['checkout', '-q', parentCommit]);
        for (const files of applied) writeFiles(oracleRoot, files);
        const graph = await CodeGraph.init(oracleRoot);
        try {
          expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
        } finally { graph.close(); }
        const db = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
        try { return readRows(db); } finally { db.close(); }
      } finally {
        vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
      }
    };

    const runs: StepRun[] = [];
    for (const [index, files] of steps.entries()) {
      writeFiles(root, files);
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
      runs.push({ routes, synced, fresh: await fresh(steps.slice(0, index + 1)) });
    }
    return { parent: await fresh([]), steps: runs };
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Each step took the keyed route, its fresh graph differs from the previous
 * tree's (so the comparison below can fail), and the published graph equals
 * the fresh index of the step's tree.
 */
function expectKeyedParity(run: { parent: GraphRows; steps: StepRun[] }): void {
  let previous = run.parent;
  for (const [index, step] of run.steps.entries()) {
    const label = `step ${index + 1}`;
    const evidence = JSON.stringify(step.routes);
    expect(step.routes.length, `${label}: sync replay runs ${evidence}`).toBeGreaterThan(0);
    for (const route of step.routes) expect(route, `${label}: sync replay routes ${evidence}`).toEqual({ route: 'keyed', reason: undefined });
    expect(step.fresh.edges.length, `${label}: the fresh index has edges`).toBeGreaterThan(0);
    expect(step.fresh, `${label}: the step changes the fresh graph`).not.toEqual(previous);
    expect(step.synced.edges, `${label}: published edges against a fresh index`).toEqual(step.fresh.edges);
    expect(step.synced.refs, `${label}: published references against a fresh index`).toEqual(step.fresh.refs);
    previous = step.fresh;
  }
}

const unit = (name: string, routine: string) =>
  `unit ${name};\ninterface\nprocedure ${routine};\nimplementation\nprocedure ${routine};\nbegin\nend;\nend.\n`;
// P8 with one reader: b.pas uses the units named in deps.inc, and its one call
// `Bar` resolves to the Bar of the unit deps.inc names. deps.inc parses as a
// Pascal include with no symbols, so its extraction carries a warning.
const pascalInclude = {
  'b.pas': 'unit b;\ninterface\nuses {$I deps.inc} v;\nprocedure RunB;\nimplementation\nprocedure RunB;\nbegin\n  Bar;\nend;\nend.\n',
  'deps.inc': '{$IFDEF FPC}{$ENDIF}\nv1,\n',
  'v.pas': unit('v', 'Baz'),
  'v1.pas': unit('v1', 'Bar'),
  'v2.pas': unit('v2', 'Bar'),
};
const includeNames = (name: string) => ({ 'deps.inc': `{$IFDEF FPC}{$ENDIF}\n${name},\n` });

describe.runIf(process.platform === 'linux')('extraction receipts on the keyed route', () => {
  test('receipt: a Pascal include edit is keyed', async () => {
    expectKeyedParity(await runSteps(pascalInclude, [includeNames('v2')]));
  }, 180_000);

  // The second step's predecessor is the overlay the first published, so its
  // old bundle for deps.inc is read from that overlay's extraction. The second
  // text names v1 again but is not the parent's bytes (a blank line), so the
  // checkout still differs from the base and the step replays.
  test('receipt: a Pascal include edited twice is keyed', async () => {
    expectKeyedParity(await runSteps(pascalInclude,
      [includeNames('v2'), { 'deps.inc': '{$IFDEF FPC}{$ENDIF}\n\nv1,\n' }]));
  }, 240_000);

  test('receipt: an edited Pascal include then deleted is keyed', async () => {
    expectKeyedParity(await runSteps(pascalInclude, [includeNames('v2'), { 'deps.inc': null }]));
  }, 240_000);
});

// A file whose parse worker died is stored as a failure marker in file order,
// then stored again by a retry pass after every other file: flaky.ts by the
// first retry, salvaged.ts (whose retry dies too) from comment-stripped source.
// Each must end with a receipt whose range holds exactly its own nodes.
describe.runIf(process.platform === 'linux')('extraction receipts after the retry passes', () => {
  test('receipt: a file the retry pass stores again has its own range', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-extraction-retry-'));
    const root = path.join(directory, 'checkout');
    const files = ['a.ts', 'flaky.ts', 'salvaged.ts', 'z.ts'];
    fs.mkdirSync(root);
    for (const file of files) {
      const name = path.basename(file, '.ts');
      fs.writeFileSync(path.join(root, file), `// ${name}\nexport function ${name}One() {}\nexport function ${name}Two() { ${name}One(); }\n`);
    }
    flaky.active = true;
    flaky.failures = new Map([['flaky.ts', 1], ['salvaged.ts', 2]]);
    const connection = DatabaseConnection.initialize(path.join(directory, 'extracted.db'));
    try {
      const db = connection.getDb();
      const selection = replayExtractionSelection(db, new Set(files), new Map(files.map(file => [file, `digest:${file}`])),
        () => 'signature');
      const orchestrator = new ExtractionOrchestrator(root, new QueryBuilder(db));
      const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined,
        { ...selection, selectFiles: () => files });
      expect(result.filesErrored, JSON.stringify(result.errors)).toBe(0);
      expect([...flaky.failures.values()], 'every planted worker failure was used').toEqual([0, 0]);
      const receipt = db.prepare(`SELECT nodes_after, nodes_through FROM main.${EXTRACTION_RECEIPT} WHERE path = ?`);
      const inRange = db.prepare('SELECT file_path FROM main.nodes WHERE rowid > ? AND rowid <= ? ORDER BY rowid');
      const own = db.prepare('SELECT count(*) AS n FROM main.nodes WHERE file_path = ?');
      for (const file of files) {
        const range = receipt.get(file);
        expect(range, `${file} has a raw extraction receipt`).toBeDefined();
        const count = own.get(file).n as number;
        expect(count, `${file} stored nodes`).toBeGreaterThan(0);
        expect(inRange.all(range.nodes_after, range.nodes_through).map(row => row.file_path),
          `${file}: its receipt range holds exactly its nodes`).toEqual(Array(count).fill(file));
      }
    } finally {
      connection.close();
      flaky.active = false;
      flaky.failures = new Map();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
});
