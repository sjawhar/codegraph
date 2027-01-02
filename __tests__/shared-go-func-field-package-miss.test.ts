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
import * as scopedGoFuncField from '../src/shared/scoped-go-func-field-synthesis';
import { openSharedIndex } from '../src/shared/store';

// INFRA-6812 (R9, Legion PR 10054): an edit that deletes a test file from a Go package and edits
// others in it. One edited file now imports a package that no file of its directory imported at the
// base (`go/types` there), and calls `config.Check(...)` where `Check` is a func field elsewhere in
// the project. Typing `config` asks the package directory of that import from this directory, a
// (path, directory) pair no base partition holds. The pass must answer it keyed, through the
// go-module-layout keys of the answer, and not leave the keyed route with global-synthesis-reads.
const repo = 'github.com/example/go-func-field-package-miss';
const loop = `package loop

type Request struct {
	Check func(value string) error
}

func Validate(value string) error { return nil }

func newRequest() Request { return Request{Check: Validate} }

func run(r Request) error { return r.Check("a") }
`;
const first = `package api

func first() {}
`;
const search = `package api

func search() string { return "" }
`;
const searchPathTest = `package api

import "testing"

func TestSearchPath(t *testing.T) { t.Helper() }
`;
const searchRecord = `package api

func record() string { return "" }
`;
// The (path, directory) pair ("example.com/app/loop", "api") is new: the answer is a project directory.
const searchRecordEdited = `package api

import "example.com/app/loop"

func lockSiteCheck(value string) error { return nil }

func record() string {
	request := loop.Request{Check: lockSiteCheck}
	_ = request.Check("x")
	return ""
}
`;
const searchRecordTest = `package api

import "testing"

func TestSearchRecord(t *testing.T) { t.Helper() }
`;
// The (path, directory) pair ("go/types", "api") is new: the answer is null (the standard library).
const searchRecordTestEdited = `package api

import (
	"go/types"
	"testing"
)

func TestSearchRecord(t *testing.T) {
	config := types.Config{}
	_, _ = config.Check("api", nil, nil, nil)
	t.Helper()
}
`;
const sourceFiles = ['go.mod', 'loop/loop.go', 'api/a_first.go', 'api/search.go', 'api/search_record.go', 'api/search_record_test.go'];

function synthesizedCalls(db: SqliteDatabase, logicalOrder: boolean) {
  const order = logicalOrder ? 'o.ordinal' : 'e.id';
  const rows = db.prepare(`SELECT ${order} AS ordinal, s.file_path AS sourceFile, s.name AS source,
      t.file_path AS targetFile, t.name AS target, e.kind, e.line, e.col, e.provenance, e.metadata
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

type GoFuncFieldPlan = Awaited<ReturnType<typeof scopedGoFuncField.planScopedGoFuncFieldSynthesis>>;

/** One shared sync: it stays on the keyed route, and returns what the Go function-field pass planned. */
async function syncKeyed(checkout: SharedCheckout, generation: string): Promise<GoFuncFieldPlan[]> {
  const results: replay.OverlayReplay[] = [];
  const plans: GoFuncFieldPlan[] = [];
  const replayOverlay = replay.replayOverlay;
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true });
    results.push(result);
    return result;
  });
  const planScoped = scopedGoFuncField.planScopedGoFuncFieldSynthesis;
  const plan = vi.spyOn(scopedGoFuncField, 'planScopedGoFuncFieldSynthesis').mockImplementation(async input => {
    const result = await planScoped(input);
    plans.push(result);
    return result;
  });
  const synthesize = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(synthesize).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    const execution = results[0]!.replayWork.dependencyExecution;
    expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(plans.length).toBeGreaterThan(0);
    for (const planned of plans) {
      expect(planned.settledPasses).toEqual(['goFuncFieldEdges']);
      expect(planned.globalPasses).toEqual([]);
    }
    return plans;
  } finally {
    synthesize.mockRestore();
    plan.mockRestore();
    observe.mockRestore();
  }
}

function reopenedCalls(checkout: SharedCheckout, generation: string, differences: number) {
  const { connection, status } = openSharedIndex(checkout, 'verify');
  try {
    expect(status).toMatchObject({ state: 'ready', generation, differences });
    if (!connection) throw new Error(`The published overlay did not reopen (${status.refusal ?? status.state})`);
    return synthesizedCalls(connection.getDb(), differences > 0);
  } finally {
    connection?.close();
  }
}

async function freshCalls(root: string, files: readonly string[], from: string) {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(from, file), path.join(root, file));
  }
  const fresh = await CodeGraph.init(root, { silent: true });
  try {
    expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    return synthesizedCalls(fresh['db'].getDb(), false);
  } finally {
    fresh.close();
  }
}

const dispatch = (sourceFile: string, source: string, line: number, targetFile: string, target: string, registeredAt: string) => ({
  sourceFile, source, targetFile, target, kind: 'calls', line, col: null, provenance: 'heuristic',
  metadata: JSON.stringify({ synthesizedBy: 'go-func-field', field: 'Request.Check', registeredAt }),
});

test.runIf(process.platform === 'linux')('answers a new Go package read of an edited package through keyed go-module-layout reads', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-func-field-package-miss-'));
  const checkoutRoot = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(checkoutRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(checkoutRoot, file), text);
  };
  try {
    fs.mkdirSync(checkoutRoot);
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
    write('go.mod', 'module example.com/app\n\ngo 1.22\n');
    write('loop/loop.go', loop);
    write('api/a_first.go', first);
    write('api/search.go', search);
    write('api/search_path_test.go', searchPathTest);
    write('api/search_record.go', searchRecord);
    write('api/search_record_test.go', searchRecordTest);
    git(checkoutRoot, ['add', '.']);
    git(checkoutRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);

    const checkout = sharedCheckout(checkoutRoot);
    if (!checkout) throw new Error('The Go fixture was not configured for shared CodeGraph');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    const base = [dispatch('loop/loop.go', 'run', 11, 'loop/loop.go', 'Validate', 'loop/loop.go:9')];
    expect(reopenedCalls(checkout, generation, 0)).toMatchObject(base);

    // PR 10054's shape: delete a test file of the package (not its first Go file) and edit two others.
    fs.rmSync(path.join(checkoutRoot, 'api/search_path_test.go'));
    write('api/search_record.go', searchRecordEdited);
    write('api/search_record_test.go', searchRecordTestEdited);
    expect(git(checkoutRoot, ['status', '--porcelain']).split('\n').filter(Boolean).map(line => line.trim()).sort()).toEqual([
      'D api/search_path_test.go', 'M api/search_record.go', 'M api/search_record_test.go',
    ]);
    const plans = await syncKeyed(checkout, generation);
    // The control that the fixture reaches the case: the edited files read package directories no base partition holds.
    expect(plans.reduce((sum, planned) => sum + planned.work.packageReads, 0)).toBeGreaterThan(0);
    const reopened = reopenedCalls(checkout, generation, 3);
    const standalone = await freshCalls(path.join(directory, 'fresh'), sourceFiles, checkoutRoot);
    expect(standalone).toEqual(expect.arrayContaining([
      dispatch('api/search_record.go', 'record', 9, 'api/search_record.go', 'lockSiteCheck', 'api/search_record.go:8'),
    ]));
    expect(reopened).toEqual(standalone);

    // A second edit of the package reads the same pair, now held by the overlay's partitions.
    write('api/search.go', searchRecordEdited.replace('lockSiteCheck', 'searchCheck').replace('lockSiteCheck', 'searchCheck')
      .replace('func record()', 'func search()'));
    const retained = await syncKeyed(checkout, generation);
    // The retained answers carry their go-module-layout keys: no miss, so no resolver read.
    expect(retained.reduce((sum, planned) => sum + planned.work.packageReads, 0)).toBe(0);
    const again = reopenedCalls(checkout, generation, 4);
    const standaloneAgain = await freshCalls(path.join(directory, 'fresh-again'), sourceFiles, checkoutRoot);
    expect(standaloneAgain).toEqual(expect.arrayContaining([
      dispatch('api/search.go', 'search', 9, 'api/search.go', 'searchCheck', 'api/search.go:8'),
    ]));
    expect(again).toEqual(standaloneAgain);

    // A go.mod edit moves the module: `example.com/app/loop` is no longer a project package, so
    // the api selectors that typed `loop.Request` through it must run again and lose their calls.
    write('go.mod', 'module example.com/moved\n\ngo 1.22\n');
    const moved = await syncKeyed(checkout, generation);
    expect(moved.reduce((sum, planned) => sum + planned.work.selectors, 0)).toBeGreaterThan(0);
    // go.mod is a resolver input, not an indexed file: the overlay still differs in four files.
    const reopenedMoved = reopenedCalls(checkout, generation, 4);
    const standaloneMoved = await freshCalls(path.join(directory, 'fresh-moved'), sourceFiles, checkoutRoot);
    expect(standaloneMoved.filter(call => call.sourceFile.startsWith('api/'))).toEqual([]);
    expect(standaloneMoved).not.toEqual(standaloneAgain);
    expect(reopenedMoved).toEqual(standaloneMoved);
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);
