import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as bundle from '../src/shared/replay-bundle-feed';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/folded-prefilter';
const caller = 'caller.vb';
const provider = 'provider.vb';
let directory: string;

const callerSource = (...calls: string[]) => `Public Module Reader
  Public Sub consume()
${calls.map(call => `    ${call}()`).join('\n')}
  End Sub
End Module
`;
const providerSource = (name: string) => `Public Module Catalog
  Public Sub ${name}()
  End Sub
End Module
`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

function verifyPublished(checkout: SharedCheckout, generation: string, verify: (db: SqliteDatabase) => void): void {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`Could not open published graph: ${JSON.stringify(status)}`);
  try {
    expect(status).toMatchObject({ state: 'ready', generation });
    verify(connection.getDb());
  } finally { connection.close(); }
}

function callAnswers(db: SqliteDatabase) {
  return {
    calls: db.prepare(`SELECT n.name, n.file_path, e.line, e.col, e.metadata, e.provenance
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes n ON n.id = e.target
      WHERE s.file_path = ? AND s.name = 'consume' AND e.kind = 'calls' ORDER BY e.line, e.col, n.id`).all(caller),
    failed: db.prepare(`SELECT reference_name AS name, line, col, candidates, status FROM unresolved_refs
      WHERE file_path = ? AND reference_kind = 'calls' ORDER BY line, col`).all(caller),
  };
}

function contacts(db: SqliteDatabase, kind: string) {
  return db.prepare(`SELECT p.key, p.empty FROM main.resolution_dependency_posting p
    JOIN main.raw_unresolved_refs r ON r.id = p.producer
    WHERE r.file_path = ? AND p.kind = ? AND p.key IN ('renderbadge', 'newbadge', 'kelvinkase', 'kkkkkkkprobe')
    ORDER BY p.key`).all(caller, kind);
}

test.runIf(process.platform === 'linux')('seeks folded Visual Basic names through keyed sync, including misses and masks', async () => {
  // This case uses the real parser, SQLite and shared publication, without the package's native FTS extension.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-folded-'));
  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({ store, repositories: [
    { repo, sourceClone: root, defaultBranch: 'main' },
  ] }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, caller, callerSource('renderbadge'));
  write(root, provider, providerSource('RenderBadge'));
  write(root, 'unicode.py', 'def KelvinKase():\n    pass\n\ndef KkKkKkKProbe():\n    pass\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);

  const original = replay.replayOverlay;
  const runs: replay.OverlayReplay[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  const plans = new Map<string, string[]>();
  let scanPlan: string[] | undefined;
  const createFeed = bundle.bundleReferenceFeed;
  vi.spyOn(bundle, 'bundleReferenceFeed').mockImplementation((db, ...args) => {
    const prepare = db.prepare.bind(db);
    scanPlan ??= prepare('EXPLAIN QUERY PLAN SELECT name FROM temp.nodes WHERE name = ? COLLATE NOCASE LIMIT 1')
      .all('renderbadge').map(row => row.detail);
    vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const stmt = prepare(sql);
      if (sql.includes('FROM temp.nodes WHERE lower(name)')) {
        const get = stmt.get;
        stmt.get = (...keys) => {
          const key = keys[0] as string;
          if ((key === 'renderbadge' || key === 'Kelvin') && !plans.has(key)) {
            plans.set(key, prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...keys).map(row => row.detail));
          }
          return get(...keys);
        };
      }
      return stmt;
    });
    return createFeed(db, ...args);
  });
  const enumerate = vi.spyOn(QueryBuilder.prototype, 'getAllNodeNames');
  const streamNames = vi.spyOn(QueryBuilder.prototype, 'iterateNodeNames');
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  write(root, caller, callerSource('renderbadge', 'newbadge', 'kelvinkase', 'kkkkkkkprobe'));
  expect(await syncShared(checkout)).toBe(generation);
  expect(runs[0]?.replayWork.dependencyExecution, JSON.stringify(runs[0]?.replayWork.dependencyExecution))
    .toMatchObject({ route: 'keyed', donorBytes: 0 });
  verifyPublished(checkout, generation, db => {
    expect(callAnswers(db).calls.map(row => row.name)).toEqual(['RenderBadge']);
    expect(callAnswers(db).failed.map(row => row.name)).toEqual(['newbadge', 'kelvinkase', 'kkkkkkkprobe']);
    expect(contacts(db, 'name')).toEqual([
      { key: 'kelvinkase', empty: 1 }, { key: 'kkkkkkkprobe', empty: 1 }, { key: 'newbadge', empty: 1 },
      { key: 'renderbadge', empty: 1 },
    ]);
    expect(contacts(db, 'folded-name')).toEqual([
      { key: 'kelvinkase', empty: 0 }, { key: 'kkkkkkkprobe', empty: 0 }, { key: 'newbadge', empty: 1 },
      { key: 'renderbadge', empty: 0 },
    ]);
  });

  resolve.mockClear();
  write(root, provider, providerSource('NewBadge'));
  expect(await syncShared(checkout)).toBe(generation);
  expect(runs[1]?.replayWork.dependencyExecution, JSON.stringify(runs[1]?.replayWork.dependencyExecution))
    .toMatchObject({ route: 'keyed', donorBytes: 0 });
  expect(resolve.mock.calls.map(([ref]) => ref.referenceName)).toEqual(['renderbadge', 'newbadge']);
  const enumerations = enumerate.mock.calls.length + streamNames.mock.calls.length;
  enumerate.mockRestore();
  streamNames.mockRestore();

  const fresh = await CodeGraph.init(root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
  finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(root), { readOnly: true }).db;
  try {
    verifyPublished(checkout, generation, db => {
      expect(callAnswers(db).calls.map(row => row.name)).toEqual(['NewBadge']);
      expect(callAnswers(db).failed.map(row => row.name)).toEqual(['renderbadge', 'kelvinkase', 'kkkkkkkprobe']);
      expect(callAnswers(db)).toEqual(callAnswers(oracle));
      expect(contacts(db, 'folded-name')).toEqual([
        { key: 'kelvinkase', empty: 0 }, { key: 'kkkkkkkprobe', empty: 0 }, { key: 'newbadge', empty: 0 },
        { key: 'renderbadge', empty: 1 },
      ]);
    });
  } finally { oracle.close(); }
  expect(enumerations, 'full name enumerations during keyed sync').toBe(0);
  const lowerNameSeeks = /SEARCH .* USING (?:COVERING )?INDEX idx_nodes_lower_name/;
  expect(scanPlan?.some(detail => detail.startsWith('SCAN '))).toBe(true);
  expect(scanPlan?.filter(detail => lowerNameSeeks.test(detail))).toHaveLength(0);
  for (const key of ['renderbadge', 'Kelvin']) {
    const plan = plans.get(key);
    expect(plan?.filter(detail => lowerNameSeeks.test(detail)), `${key}: ${JSON.stringify(plan)}`).toHaveLength(3);
  }
}, 90_000);
