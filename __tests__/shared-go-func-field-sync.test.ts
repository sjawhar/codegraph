import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test, vi } from 'vitest';
import CodeGraph from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/go-func-field-sync';
const field = `package hooks

type Hook struct {
    Run any
}

func checkHook() { checkWiring() }
`;
const dispatch = `package hooks
func dispatchLater(h *Hook) { h.Run() }
func dispatchEarlier(h *Hook) { h.Run() }
func checkWiring() {}
`;
const wiring = `package hooks
func first() {}
func second() {}
func newHook() *Hook {
    checkWiring()
    return &Hook{Run: first}
}
`;

function synthesizedCalls(db: SqliteDatabase, logicalOrder: boolean) {
  const order = logicalOrder ? 'o.ordinal' : 'e.id';
  const rows = db.prepare(`SELECT ${order} AS ordinal, e.source AS sourceId, e.target AS targetId,
      s.file_path AS sourceFile, s.name AS source, t.file_path AS targetFile, t.name AS target,
      e.kind, e.line, e.col, e.provenance, e.metadata
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    ${logicalOrder ? 'LEFT JOIN temp.logical_edge_order o ON o.id = e.id' : ''}
    WHERE e.kind = 'calls' AND json_extract(e.metadata, '$.synthesizedBy') = 'go-func-field'
    ORDER BY ${order}`).all();
  expect(new Set(rows.map(row => row.ordinal)).size).toBe(rows.length);
  return rows.map(({ ordinal, ...payload }) => {
    expect(Number.isSafeInteger(ordinal)).toBe(true);
    return payload;
  });
}

async function syncWithKeyedWork(checkout: SharedCheckout, generation: string) {
  const results: replay.OverlayReplay[] = [];
  const replayOverlay = replay.replayOverlay;
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    results.push(result);
    return result;
  });
  const synthesize = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(synthesize).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    const execution = results[0]!.replayWork.dependencyExecution;
    expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(execution!.producerVisits).toBeGreaterThan(0);
    expect(execution!.exactAttempts).toBeGreaterThan(0);
  } finally {
    synthesize.mockRestore();
    observe.mockRestore();
  }
}

function reopenedCalls(checkout: SharedCheckout, generation: string, differences: number) {
  const { connection, status } = openSharedIndex(checkout, 'verify');
  try {
    expect(status).toMatchObject({ state: 'ready', generation, differences });
    if (!connection) throw new Error(`The published overlay did not reopen (${status.refusal ?? status.state})`);
    const db = connection.getDb();
    if (differences === 0) {
      // Establish that the base actually indexed the unchanged dispatch sites.
      expect(db.prepare(`SELECT name FROM nodes WHERE file_path = 'dispatch.go' AND kind = 'function'
        AND name IN ('dispatchLater', 'dispatchEarlier') ORDER BY start_line`).all())
        .toEqual([{ name: 'dispatchLater' }, { name: 'dispatchEarlier' }]);
    }
    return synthesizedCalls(db, differences > 0);
  } finally {
    connection?.close();
  }
}

function expectedDispatches(target: 'first' | 'second') {
  return ['dispatchLater', 'dispatchEarlier'].map((source, i) => ({
    sourceFile: 'dispatch.go', source, targetFile: 'wiring.go', target, kind: 'calls', line: i + 2,
    provenance: 'heuristic', metadata: JSON.stringify({
      synthesizedBy: 'go-func-field', field: 'Hook.Run', registeredAt: 'wiring.go:6',
    }),
  }));
}

test.runIf(process.platform === 'linux')('activates and retargets an unchanged Go function-field dispatch through shared sync', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-func-field-sync-'));
  const checkoutRoot = path.join(directory, 'checkout');
  const freshRoot = path.join(directory, 'fresh');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  const sourceFiles = ['go.mod', 'hook.go', 'dispatch.go', 'wiring.go'];
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    fs.mkdirSync(checkoutRoot);
    fs.mkdirSync(freshRoot);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: checkoutRoot, defaultBranch: 'main' }],
    }));
    git(checkoutRoot, ['init', '-q', '--initial-branch=main']);
    git(checkoutRoot, ['config', 'core.autocrlf', 'false']);
    git(checkoutRoot, ['remote', 'add', 'origin', `https://${repo}.git`]);
    fs.writeFileSync(path.join(checkoutRoot, 'go.mod'), 'module example.com/hooks\n\ngo 1.22\n');
    fs.writeFileSync(path.join(checkoutRoot, 'hook.go'), field);
    fs.writeFileSync(path.join(checkoutRoot, 'dispatch.go'), dispatch);
    fs.writeFileSync(path.join(checkoutRoot, 'wiring.go'), wiring);
    git(checkoutRoot, ['add', '.']);
    git(checkoutRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);

    const checkout = sharedCheckout(checkoutRoot);
    if (!checkout) throw new Error('The Go fixture was not configured for shared CodeGraph');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    expect(reopenedCalls(checkout, generation, 0)).toEqual([]);

    fs.writeFileSync(path.join(checkoutRoot, 'hook.go'), field.replace('Run any', 'Run func()'));
    expect(git(checkoutRoot, ['diff', '--name-only']).trim()).toBe('hook.go');
    await syncWithKeyedWork(checkout, generation);
    expect(reopenedCalls(checkout, generation, 1)).toMatchObject(expectedDispatches('first'));

    fs.writeFileSync(path.join(checkoutRoot, 'wiring.go'), wiring.replace('Run: first', 'Run: second'));
    expect(git(checkoutRoot, ['diff', '--name-only']).trim().split('\n')).toEqual(['hook.go', 'wiring.go']);
    await syncWithKeyedWork(checkout, generation);
    const reopened = reopenedCalls(checkout, generation, 2);
    expect(reopened).toMatchObject(expectedDispatches('second'));

    for (const file of sourceFiles) fs.copyFileSync(path.join(checkoutRoot, file), path.join(freshRoot, file));
    const fresh = await CodeGraph.init(freshRoot, { silent: true });
    try {
      expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      const standalone = synthesizedCalls(fresh['db'].getDb(), false);
      expect(standalone).toMatchObject(expectedDispatches('second'));
      expect(reopened).toEqual(standalone);
    } finally {
      fresh.close();
    }
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
