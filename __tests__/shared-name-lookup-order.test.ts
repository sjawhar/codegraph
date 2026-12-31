/**
 * A keyed sync must publish what a fresh index of the same tree would (R9 parity,
 * INFRA-6812). Some resolvers take the first row of a case-insensitive name lookup
 * (QueryBuilder.getNodesByLowerName). The keyed sync re-runs them on its stage, whose
 * nodes view lists the re-extracted files' rows before the base's, while a fresh index
 * reads the same rows in its own order. Unless the lookup orders its rows by a key of
 * the code itself, such a reader picks another node on the stage than in a fresh index.
 *
 * Each case builds P, makes the edit, syncs it on the keyed route, and compares the
 * published graph with a fresh index of the same tree (built in the same checkout,
 * under another index directory). The oracle is the fresh index, not a named node.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

type Environment = Record<string, string | undefined>;

interface OrderCase {
  /** Files committed in the parent P. */
  before: Record<string, string>;
  /** The target T: these writes over P. */
  change: Record<string, string>;
  /** The edges of the reader whose answer a first-row choice decides: `file:name` of the source and the edge kind. */
  reader: { source: string; kind: string };
}

interface OrderRun {
  routes: Array<{ route?: string; reason?: string }>;
  parent: string[];
  published: string[];
  fresh: string[];
}

// Contains edges carry no resolution.
const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;

function readEdges(db: SqliteDatabase): string[] {
  return db.prepare(EDGES).all().map(row => JSON.stringify(Object.values(row)));
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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

function readShared(checkout: NonNullable<ReturnType<typeof sharedCheckout>>): string[] {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The shared index did not open (${status.state}: ${status.refusal ?? ''})`);
  try { return readEdges(connection.getDb()); } finally { connection.close(); }
}

/** Build P, sync T over it, and index T fresh in the same checkout. */
async function runCase(spec: OrderCase): Promise<OrderRun> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-name-lookup-order-'));
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const root = path.join(directory, 'checkout');
    const store = path.join(directory, 'store');
    const config = path.join(directory, 'config');
    const repo = 'example.invalid/codegraph/name-lookup-order';
    fs.mkdirSync(root);
    fs.mkdirSync(store);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    writeFiles(root, { '.gitignore': '.codegraph*/\n', ...spec.before });
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);

    const shared: Environment = { XDG_CONFIG_HOME: config, CODEGRAPH_SHARED_DIR: store, CODEGRAPH_DIR: '.codegraph' };
    const run = await withEnv(shared, async () => {
      const checkout = sharedCheckout(root);
      if (!checkout) throw new Error('The shared fixture was not configured');
      const { generation } = await buildBase(repo);
      expect(await initShared(checkout)).toBe(generation);
      const parent = readShared(checkout);
      writeFiles(root, spec.change);
      const routes: OrderRun['routes'] = [];
      const replayOverlay = replay.replayOverlay;
      const overlay = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
        const result = await replayOverlay({ ...options, measureReplayWork: true });
        const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
        routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
        return result;
      });
      try { expect(await syncShared(checkout)).toBe(generation); } finally { overlay.mockRestore(); }
      return { routes, parent, published: readShared(checkout) };
    });

    const fresh = await withEnv({
      XDG_CONFIG_HOME: path.join(directory, 'empty-config'), CODEGRAPH_SHARED_DIR: path.join(directory, 'empty-store'),
      CODEGRAPH_DIR: '.codegraph-fresh',
    }, async () => {
      const graph = await CodeGraph.init(root);
      try {
        expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      } finally { graph.close(); }
      const db = createDatabase(getDatabasePath(root)).db;
      try { return readEdges(db); } finally { db.close(); }
    });
    return { ...run, fresh };
  } finally {
    scorer.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** The sync took the keyed route, the fixture's reader resolved in a fresh index, and the published graph is the fresh one. */
function expectParity(run: OrderRun, reader: OrderCase['reader']): void {
  expect(run.routes.map(r => r.route), `sync routes ${JSON.stringify(run.routes)}`).toEqual(['keyed']);
  const of = (rows: string[]) => rows.filter(row => {
    const [source, kind] = JSON.parse(row) as [string, string];
    return source === reader.source && kind === reader.kind;
  });
  expect(of(run.fresh).length, `fixture: the reader ${reader.source} ${reader.kind} resolves in a fresh index of T; ` +
    `fresh edges ${JSON.stringify(run.fresh)}`).toBeGreaterThan(0);
  const published = new Set(run.published);
  const fresh = new Set(run.fresh);
  const onlyPublished = run.published.filter(row => !fresh.has(row));
  const onlyFresh = run.fresh.filter(row => !published.has(row));
  expect({ onlyPublished, onlyFresh }, `the published graph differs from a fresh index of T; the reader's edges in P ` +
    `${JSON.stringify(of(run.parent))}, published ${JSON.stringify(of(run.published))}, fresh ${JSON.stringify(of(run.fresh))}`)
    .toEqual({ onlyPublished: [], onlyFresh: [] });
}

const PASCAL_A = 'unit A;\n\ninterface\n\ntype\n  TA = class\n    procedure Run;\n  end;\n  PItem = ^TA;\n\nimplementation\n\n' +
  'procedure TA.Run;\nbegin\nend;\n\nend.\n';
const PASCAL_B = 'unit B;\n\ninterface\n\ntype\n  TB = class\n    procedure Run;\n  end;\n  PItem = ^TB;\n\nprocedure Use;\n\n' +
  'implementation\n\nprocedure TB.Run;\nbegin\nend;\n\nprocedure Use;\nvar\n  X: PItem;\nbegin\n  X.Run;\nend;\n\nend.\n';
const VB_HEAD = 'Imports System.Runtime.CompilerServices\n\n';
const VB_SHOUT = '    <Extension>\n    Function Shout(ByVal str As String) As String\n        Return str\n    End Function\n';
const VB_QUIET = '    Function Quiet(ByVal str As String) As String\n        Return str\n    End Function\n';

const cases: Record<string, OrderCase> = {
  // pascalPointee (name-matcher.ts) reads the first `type_alias` named PItem. The edit is a
  // trailing comment in b.pas: no declaration fact changes, and b.pas's Use, in the edited
  // file, is re-run on the stage.
  'Pascal: a pointer alias two units declare (pascalPointee reads the first)': {
    before: { 'a.pas': PASCAL_A, 'b.pas': PASCAL_B },
    change: { 'b.pas': `${PASCAL_B}{ edit }\n` },
    reader: { source: 'b.pas:Use', kind: 'calls' },
  },
  // extensionFor (vbnet-receivers.ts) takes the first String extension named Shout after the
  // call site's own file and project. The edit adds a second one in b.vb, so the reader in the
  // unchanged c.vb is selected and re-run on the stage.
  'VB.NET: a String extension a second module adds (extensionFor reads the first)': {
    before: {
      'a.vb': `${VB_HEAD}Module TextA\n${VB_SHOUT}End Module\n`,
      'b.vb': `${VB_HEAD}Module TextB\n${VB_QUIET}End Module\n`,
      'c.vb': 'Public Class Caller\n    Public Sub Run()\n        Dim word As String = "x"\n        Dim loud = word.Shout()\n' +
        '    End Sub\nEnd Class\n',
    },
    change: { 'b.vb': `${VB_HEAD}Module TextB\n${VB_QUIET}${VB_SHOUT}End Module\n` },
    reader: { source: 'c.vb:Run', kind: 'calls' },
  },
};

describe('a keyed sync answers a case-insensitive name lookup in a fresh index\'s order', () => {
  for (const [name, spec] of Object.entries(cases)) {
    test(name, async () => {
      expectParity(await runCase(spec), spec.reader);
    }, 300_000);
  }
});
