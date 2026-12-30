import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { C_FN_PTR_PASS } from '../src/resolution/c-fnptr-synthesizer';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openPriorSynthesisProposals } from '../src/shared/replay-synthesis-proposals';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';

const repo = 'github.com/example/c-fnptr-sync';
const dispatch = `struct slot { int (*handler)(void); };
int outer_dispatch(struct slot *p) { return p->handler(); }
int inner_dispatch(struct slot *p) { return p->handler(); }
`;
const wiring = (order: string) => `int first(void) { return 1; }
int second(void) { return 2; }
static struct slot table[] = { ${order} };
`;

function dispatchCalls(db: SqliteDatabase, reopened: boolean) {
  const order = reopened ? 'o.ordinal' : 'e.id';
  return db.prepare(`SELECT ${order} AS ordinal, e.source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata,
      s.file_path AS file, s.name AS caller, t.name AS callee FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target ${reopened ? 'LEFT JOIN temp.logical_edge_order o ON o.id = e.id' : ''}
      WHERE json_extract(e.metadata, '$.synthesizedBy') = 'fn-pointer-dispatch'
      ORDER BY ${order}`).all().map(({ ordinal, ...payload }) => {
    expect(Number.isSafeInteger(ordinal)).toBe(true);
    return payload;
  });
}

it.runIf(process.platform === 'linux').each([1, 4, 12])(
  'replays an edited C registration and its revert with %i independent C producers', registrationRevert, 90_000,
);

async function registrationRevert(background: number) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-fnptr-sync-'));
  const root = path.join(work, 'checkout');
  const store = path.join(work, 'store');
  const config = path.join(work, 'config');
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    const initial = wiring('{ .handler = first }');
    write('dispatch.c', dispatch);
    write('wiring.c', initial);
    const independent: string[] = [];
    for (let i = 0; i < background; i++) {
      const file = `unchanged${i}.c`;
      independent.push(file);
      write(file, `struct slot${i} { int (*handle${i})(void); };
int target${i}(void) { return ${i}; }
static struct slot${i} table${i}[] = { { .handle${i} = target${i} } };
int background${i}(struct slot${i} *p) { return p->handle${i}(); }
`);
    }
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);

    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('C fixture was not configured for shared CodeGraph');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    function readCalls(differences: number) {
      const opened = openSharedIndex(checkout!, 'verify');
      try {
        expect(opened.status).toMatchObject({ state: 'ready', generation, differences });
        if (!opened.connection) throw new Error('The published C fixture did not reopen');
        if (differences === 0) {
          expect(opened.connection.getDb().prepare(`SELECT count(*) AS n FROM edges e JOIN nodes n ON n.id = e.source
            WHERE n.file_path GLOB 'unchanged*.c' AND json_extract(e.metadata, '$.synthesizedBy') = 'fn-pointer-dispatch'`).get())
            .toEqual({ n: background });
        }
        return dispatchCalls(opened.connection.getDb(), differences > 0);
      } finally { opened.connection?.close(); }
    }
    const old = readCalls(0).filter(row => row.file === 'dispatch.c');
    expect(old.map(row => [row.caller, row.callee])).toEqual([['outer_dispatch', 'first'], ['inner_dispatch', 'first']]);
    const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
    const registry = callbackSynthesis.SYNTH_PASSES.map(pass => pass.name);
    const original = replay.replayOverlay;
    const runs: replay.OverlayReplay[] = [];
    vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await original({ ...options, measureReplayWork: true });
      runs.push(result);
      return result;
    });
    const synthesize = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
    write('still-edited.c', 'int stays_edited(void) { return 3; }\n');
    let newTarget: unknown;
    for (const [step, text] of [wiring('{ .handler = second }, { .handler = first }'), initial].entries()) {
      write('wiring.c', text);
      synthesize.mockClear();
      expect(await syncShared(checkout)).toBe(generation);
      expect(runs).toHaveLength(step + 1);
      const execution = runs[step]!.replayWork.dependencyExecution;
      expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(execution!.exactAttempts).toBeGreaterThan(0);
      expect(execution!.producerVisits).toBeGreaterThan(0);
      expect(runs[step]!.publication?.kind).toBe('patched');
      expect(runs[step]!.replayWork.cFnPtr).toMatchObject({
        evaluatedFiles: step === 0 ? 3 : 2, evaluationRounds: 1, languageGateMembers: 0, externalProbeRevalidations: 0,
      });
      expect(synthesize).not.toHaveBeenCalled();
      const reopenedCalls = readCalls(step === 0 ? 2 : 1);
      const current = reopenedCalls.filter(row => row.file === 'dispatch.c');
      expect(current.map(row => [row.caller, row.callee])).toEqual(step === 0 ? [
        ['outer_dispatch', 'second'], ['outer_dispatch', 'first'], ['inner_dispatch', 'second'], ['inner_dispatch', 'first'],
      ] : [['outer_dispatch', 'first'], ['inner_dispatch', 'first']]);
      const stage = createDatabase(':memory:').db;
      try {
        attachImmutableBase(stage, base);
        stage.prepare('ATTACH DATABASE ? AS prior_overlay').run(overlayPath(checkout));
        const receipt = openPriorSynthesisProposals(stage, registry);
        expect(receipt).toBeDefined();
        for (const { source, target, line } of current) {
          const proposal = receipt!.seek(String(source), String(target))!.filter(row => row.pass === C_FN_PTR_PASS);
          expect(proposal).toHaveLength(1);
          expect(proposal[0]!.edge).toMatchObject({ source, target, line, metadata: { via: 'slot.handler' } });
        }
        if (step === 1) {
          expect(receipt!.seek(String(old[0]!.source), String(newTarget))!.filter(row => row.pass === C_FN_PTR_PASS)).toEqual([]);
        } else {
          newTarget = current[0]!.target;
        }
      } finally { stage.close(); }

      const freshRoot = path.join(work, `fresh-${step}`);
      fs.mkdirSync(freshRoot);
      for (const file of ['dispatch.c', 'wiring.c', 'still-edited.c', ...independent]) {
        fs.copyFileSync(path.join(root, file), path.join(freshRoot, file));
      }
      const fresh = await CodeGraph.init(freshRoot, { silent: true });
      try {
        expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
        expect(reopenedCalls).toEqual(dispatchCalls(fresh['db'].getDb(), false));
      } finally { fresh.close(); }
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

it.runIf(process.platform === 'linux')('revisits both C readers of a cached nested macro include', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-fnptr-include-sync-'));
  const root = path.join(work, 'checkout');
  const store = path.join(work, 'store');
  const config = path.join(work, 'config');
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    fs.mkdirSync(path.join(root, 'include'));
    for (const unit of ['a', 'b']) {
      write(`${unit}.c`, `#include "include/${unit}.def"
struct slot_${unit} { int (*handle_${unit})(void); };
int old_${unit}(void) { return 1; }
int next_${unit}(void) { return 2; }
static struct slot_${unit} table_${unit}[] = { { .handle_${unit} = PICK(old_${unit}, next_${unit}) } };
int dispatch_${unit}(struct slot_${unit} *p) { return p->handle_${unit}(); }
`);
      write(`include/${unit}.def`, '#include "./common.def"\n');
    }
    const macro = (answer: string) => `#define PICK(before, after) ${answer}\n`;
    write('common.def', macro('before'));
    write('app.go', 'package app\nfunc independent() int { return 0 }\n');
    git(root, ['add', '.']);
    git(root, ['add', '--force', '--', 'include/a.def', 'include/b.def', 'common.def']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    expect(git(root, ['ls-files', '-z', '--', '*.def'])).toBe('common.def\0include/a.def\0include/b.def\0');

    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('C fixture was not configured for shared CodeGraph');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);

    function calls(db: SqliteDatabase, reopened = false) {
      return db.prepare(`SELECT s.name AS caller, t.name AS callee, e.line, e.metadata
        FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        ${reopened ? 'JOIN temp.logical_edge_order o ON o.id = e.id' : ''}
        WHERE s.file_path IN ('a.c', 'b.c') AND json_extract(e.metadata, '$.synthesizedBy') = 'fn-pointer-dispatch'
        ORDER BY ${reopened ? 'o.ordinal' : 'e.id'}`).all();
    }
    function sharedCalls(differences: number) {
      const opened = openSharedIndex(checkout!);
      try {
        expect(opened.status).toMatchObject({ state: 'ready', generation, differences });
        if (!opened.connection) throw new Error('The published nested include fixture did not reopen');
        const db = opened.connection.getDb();
        expect(db.prepare("SELECT path FROM files WHERE path LIKE '%.def'").all()).toEqual([]);
        return calls(db, differences > 0);
      } finally { opened.connection?.close(); }
    }
    const names = (rows: ReturnType<typeof calls>) => rows.map(({ caller, callee }) => [caller, callee]);
    expect(names(sharedCalls(0))).toEqual([['dispatch_a', 'old_a'], ['dispatch_b', 'old_b']]);
    const original = replay.replayOverlay;
    const runs: replay.OverlayReplay[] = [];
    vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await original({ ...options, measureReplayWork: true });
      runs.push(result);
      return result;
    });
    const whole = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
    for (const [step, answer] of ['after', 'before'].entries()) {
      write('common.def', macro(answer));
      write('app.go', `package app\nfunc independent() int { return ${step + 1} }\n`);
      expect(git(root, ['diff', '--name-only', '-z'])).toBe(step === 0 ? 'app.go\0common.def\0' : 'app.go\0');
      expect(await syncShared(checkout)).toBe(generation);
      const current = sharedCalls(1);
      const freshRoot = path.join(work, `fresh-${step}`);
      fs.mkdirSync(path.join(freshRoot, 'include'), { recursive: true });
      for (const file of ['a.c', 'b.c', 'include/a.def', 'include/b.def', 'common.def', 'app.go']) {
        fs.copyFileSync(path.join(root, file), path.join(freshRoot, file));
      }
      const fresh = await CodeGraph.init(freshRoot, { silent: true });
      try {
        expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
        const expected = calls(fresh['db'].getDb());
        expect(names(expected)).toEqual(step === 0
          ? [['dispatch_a', 'next_a'], ['dispatch_b', 'next_b']]
          : [['dispatch_a', 'old_a'], ['dispatch_b', 'old_b']]);
        expect(current, 'both nested include readers after default reopen').toEqual(expected);
      } finally { fresh.close(); }
      expect(runs).toHaveLength(step + 1);
      expect(runs[step]!.replayWork.dependencyExecution).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(runs[step]!.replayWork.cFnPtr).toMatchObject({ evaluatedFiles: 2 });
      expect(runs[step]!.publication?.kind).toBe('patched');
      // Only the fresh oracle needs whole-graph callback synthesis.
      expect(whole).toHaveBeenCalledTimes(step + 1);
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(work, { recursive: true, force: true });
  }
}, 120_000);
