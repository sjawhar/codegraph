import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { attachBase } from '../src/shared/attachment';
import * as phases from '../src/shared/phases';
import * as goReplay from '../src/shared/go-func-field-replay';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

const functionValues = `SELECT t.file_path AS file, json_extract(e.metadata, '$.refName') AS name
  FROM edges e JOIN nodes s ON s.id = e.source
  JOIN nodes t ON t.id = e.target WHERE s.name = 'newJob' AND t.name = 'Handler' AND e.kind = 'references'
  AND e.provenance IS NOT 'heuristic' AND json_extract(e.metadata, '$.fnRef') = 1`;
const dispatches = `SELECT t.file_path AS file, t.name AS target, e.line, e.provenance, e.metadata FROM edges e
  JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE s.qualified_name = 'Job::Run' AND t.name = 'Handler' AND e.kind = 'calls' AND e.provenance = 'heuristic'`;

function readGraph(file: string, base?: string) {
  const { db } = createDatabase(file, { readOnly: true });
  try {
    if (base) attachBase(db, base);
    return { graph: logicalGraph(db), values: db.prepare(functionValues).all(), calls: db.prepare(dispatches).all() };
  } finally { db.close(); }
}

function logicalGraph(db: SqliteDatabase) {
  const omitted = { files: ['modified_at', 'indexed_at'], nodes: ['updated_at'], edges: ['id'], unresolved_refs: ['id'] };
  return Object.fromEntries(Object.entries(omitted).map(([table, ignore]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => String(name)).filter(name => !ignore.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

const baseCases = ['a winning Go proposal', 'a winning earlier proposal', 'a rewritten final input edge'] as const;
it.each(baseCases)('replays Go function-field proposals with %s in the base', checkReplay);

async function checkReplay(scenario: typeof baseCases[number]) {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-field-replay-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  const baseDbPath = path.join(workArea, 'base.db');
  const pass = vi.spyOn(SYNTH_PASSES.find(({ name }) => name === 'goFuncFieldEdges')!, 'run');
  let restoreBaseHook: (() => void) | undefined;
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, source: string) => {
      const full = path.join(checkoutRoot, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, source);
    };
    const moduleAt = (module: string) => `module example.com/${module}\n\ngo 1.22\n`;
    write('go.mod', moduleAt('runs'));
    write('a/go.mod', moduleAt('lib'));
    write('b/go.mod', moduleAt('other'));
    write('a/lib.go', 'package api\nfunc Handler() int { return 1 }\n');
    write('b/lib.go', 'package api\nfunc Handler() int { return 2 }\n');
    write('job.go', `package runs
import api "example.com/lib"
type Job struct { fn func() int }
func newJob() *Job { return &Job{fn: api.Handler} }
func (j *Job) Run() int { return j.fn() }
`);
    const index = async (capture: boolean) => {
      const graph = await CodeGraph.init(checkoutRoot);
      try {
        expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
          .toMatchObject({ success: true, filesErrored: 0 });
      } finally { graph.close(); }
    };
    const expectedCall = (file: string) => ({ file, target: 'Handler', line: 5, provenance: 'heuristic',
      metadata: JSON.stringify({ synthesizedBy: 'go-func-field', field: 'Job.fn', registeredAt: 'job.go:4' }) });
    const otherMetadata = { synthesizedBy: 'fixture-earlier-pass' };
    if (scenario === 'a winning earlier proposal') {
      // Only the earlier pass's proposal is injected. The actual Go pass, its
      // proof, the ordered merge and all SQLite writes still run.
      const earlier = SYNTH_PASSES.find(({ name }) => name === 'goGrpcEdges')!;
      const original = earlier.run;
      const spy = vi.spyOn(earlier, 'run').mockImplementation(async (...args) => {
        const proposals = await original(...args);
        const [queries] = args;
        const source = queries.getNodesByName('Run').find(n => n.qualifiedName === 'Job::Run')!;
        const target = queries.getNodesByName('Handler').find(n => n.filePath === 'a/lib.go')!;
        return [...proposals, { source: source.id, target: target.id, kind: 'calls', line: 5,
          provenance: 'heuristic', metadata: otherMetadata }];
      });
      restoreBaseHook = () => spy.mockRestore();
    }
    if (scenario === 'a rewritten final input edge') {
      // Simulate a deferred pass changing a resolution edge after synthesis
      // and before the resolver seals the producer payload exceptions.
      const spy = vi.spyOn(phases, 'observeSharedPhases').mockImplementation(db => ({
        checkpoint() {},
        sample() {},
        finish() {},
        enter(phase) {
          if (phase !== 'deferred-and-parameter-flow') return;
          const changed = db.prepare(`UPDATE main.edges SET metadata = json_set(metadata, '$.refName', 'afterBarrier')
            WHERE kind = 'references' AND json_extract(metadata, '$.fnRef') = 1
            AND json_extract(metadata, '$.refName') = 'api.Handler'`).run();
          expect(changed.changes).toBe(1);
        },
      }));
      restoreBaseHook = () => spy.mockRestore();
    }
    await index(true);
    restoreBaseHook?.();
    restoreBaseHook = undefined;
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const base = createDatabase(baseDbPath).db;
    try { base.pragma('journal_mode = DELETE'); } finally { base.close(); }
    const baseCall = expectedCall('a/lib.go');
    if (scenario === 'a winning earlier proposal') baseCall.metadata = JSON.stringify(otherMetadata);
    const baseRef = scenario === 'a rewritten final input edge' ? 'afterBarrier' : 'api.Handler';
    expect(readGraph(baseDbPath)).toMatchObject({ values: [{ file: 'a/lib.go', name: baseRef }], calls: [baseCall] });

    write('unrelated.ts', 'export const irrelevant = 1;\n');
    const outcomes: number[] = [];
    for (const file of ['a/lib.go', 'b/lib.go']) {
      if (file === 'b/lib.go') {
        // Retarget a persisted function-value edge without editing any Go source or moving either endpoint.
        write('a/go.mod', moduleAt('other'));
        write('b/go.mod', moduleAt('lib'));
      }
      const options = { workArea, checkoutRoot, baseDbPath, added: ['unrelated.ts'], changed: [], deleted: [],
        verificationInputs: snapshot(checkoutRoot).inputs };
      pass.mockClear();
      const shared = await replayOverlay(options);
      outcomes.push(pass.mock.calls.length);
      expect(shared.replayWork.goFuncField).toMatchObject(file === 'a/lib.go'
        ? { result: 'reused', proposals: 1, edgeSeeks: 2, nodeSeeks: 4 }
        : { result: 'mismatch', changedInput: 'functionValues', edgeSeeks: 2 });
      pass.mockClear();
      const exact = await replayOverlay({ ...options, forceExactReplay: true });
      expect(pass).toHaveBeenCalledTimes(1);
      expect(exact.replayWork.goFuncField.result).toBe('not-attempted');
      await index(false);
      const fresh = readGraph(getDatabasePath(checkoutRoot));
      expect(fresh.values).toEqual([{ file, name: 'api.Handler' }]);
      expect(fresh.calls).toEqual([expectedCall(file)]);
      expect(readGraph(shared.stageDbPath, baseDbPath)).toEqual(fresh);
      expect(readGraph(exact.stageDbPath, baseDbPath)).toEqual(fresh);
      if (file === 'a/lib.go' && scenario === 'a winning Go proposal') {
        const key = 'shared_go_func_field_proposals';
        const writeMetadata = (value: string | null) => {
          const { db } = createDatabase(baseDbPath);
          try {
            const old = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(key)?.value as string | undefined;
            if (value === null) db.prepare('DELETE FROM project_metadata WHERE key = ?').run(key);
            else db.prepare('INSERT OR REPLACE INTO project_metadata VALUES (?, ?, 0)').run(key, value);
            db.pragma('journal_mode = DELETE');
            return old;
          } finally { db.close(); }
        };
        const proof = writeMetadata(null);
        expect(proof).toEqual(expect.any(String));
        for (const value of [null, '{', JSON.stringify({ ...JSON.parse(proof!), version: 0 })]) {
          writeMetadata(value);
          pass.mockClear();
          const fallback = await replayOverlay(options);
          expect(pass).toHaveBeenCalledTimes(1);
          expect(fallback.replayWork.goFuncField.result).toBe('unavailable');
          expect(readGraph(fallback.stageDbPath, baseDbPath)).toEqual(fresh);
        }
        writeMetadata(proof!);
      }
      fs.unlinkSync(getDatabasePath(checkoutRoot));
    }
    expect(outcomes).toEqual([0, 1]);
  } finally {
    restoreBaseHook?.();
    pass.mockRestore();
    fs.rmSync(workArea, { recursive: true, force: true });
  }
}

it.each([0, 32])('runs the Go callback slot against keyed receipts with %i unrelated files', async unrelated => {
  const workArea = fs.mkdtempSync(path.join(__dirname, '../node_modules/.keyed-go-synthesis-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  const baseDbPath = path.join(workArea, 'base.db');
  const write = (file: string, content: string) => {
    const absolute = path.join(checkoutRoot, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  };
  const moduleAt = (module: string) => `module example.com/${module}\n\ngo 1.22\n`;
  write('go.mod', moduleAt('runs'));
  write('a/go.mod', moduleAt('lib'));
  write('b/go.mod', moduleAt('other'));
  write('a/lib.go', 'package api\nfunc Handler() int { return 1 }\n');
  write('b/lib.go', 'package api\nfunc Handler() int { return 2 }\n');
  write('job.go', `package runs
import api "example.com/lib"
type Job struct { fn func() int }
func newJob() *Job { return &Job{fn: api.Handler} }
type Runner interface { Run() int }
type Dormant struct { unused func() }
`);
  write('run.go', 'package runs\nfunc (j *Job) Run() int { return j.fn() }\n');
  write('gate.ts', 'export const gate = true;\n');
  for (let i = 0; i < unrelated; i++) {
    write(`extra_${i}.go`, `package runs\nfunc Irrelevant${i}() {}\n`);
    write(`extra_${i}.ts`, `import { EventEmitter } from 'events';
const socket = new EventEmitter();
function receive${i}() {}
socket.on('event_${i}', receive${i});
function send${i}() { socket.emit('event_${i}'); }
`);
  }
  execFileSync('git', ['init', '-q', checkoutRoot]);

  const index = async (capture: boolean) => {
    const graph = await CodeGraph.init(checkoutRoot);
    try {
      expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
        .toMatchObject({ success: true, filesErrored: 0 });
    } finally { graph.close(); }
  };
  const competingPass = (name: string, line: number, column: number, active: () => boolean) => {
    const pass = SYNTH_PASSES.find(row => row.name === name)!;
    const run = pass.run;
    // The fixture controls contention. Resolution, Go proposals and registry
    // order, including the inserts that resolve a physical identity, are real.
    return vi.spyOn(pass, 'run').mockImplementation(async (...args) => {
      const proposals = await run(...args);
      if (!active()) return proposals;
      const [queries] = args;
      const source = queries.getNodesByName('Run').find(node => node.qualifiedName === 'Job::Run')!;
      const target = queries.getNodesByName('Handler').find(node => node.filePath === 'a/lib.go')!;
      return [...proposals, { source: source.id, target: target.id, kind: 'calls', line, column,
        provenance: 'heuristic', metadata: { synthesizedBy: name } }];
    });
  };
  let earlierWins = true;
  const early = competingPass('goGrpcEdges', 13, 2, () => earlierWins);
  const late = competingPass('expoRouterReturnEdges', 17, 3, () => true);
  const pass = vi.spyOn(SYNTH_PASSES.find(row => row.name === 'goFuncFieldEdges')!, 'run');
  const dispatchRows = `SELECT t.file_path AS file, e.line, e.col, e.provenance, e.metadata
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.qualified_name = 'Job::Run' AND t.name = 'Handler' AND e.kind = 'calls' ORDER BY file`;
  const readDispatches = (filename: string, base?: string) => {
    const { db } = createDatabase(filename, { readOnly: true });
    try {
      if (base) attachBase(db, base);
      return db.prepare(dispatchRows).all();
    } finally { db.close(); }
  };
  const edge = (file: string, line: number, col: number | null, metadata: object) =>
    ({ file, line, col, provenance: 'heuristic', metadata: JSON.stringify(metadata) });
  const goEdge = (file: string) =>
    edge(file, 2, null, { synthesizedBy: 'go-func-field', field: 'Job.fn', registeredAt: 'job.go:4' });
  const candidates = goReplay.replayGoFuncFieldSynthesis;
  try {
    await index(true);
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const { db: base } = createDatabase(baseDbPath);
    let constructorId: string;
    let dormantId: string;
    try {
      constructorId = base.prepare("SELECT id FROM nodes WHERE file_path = 'job.go' AND name = 'newJob'").get().id;
      dormantId = base.prepare("SELECT id FROM nodes WHERE file_path = 'job.go' AND name = 'Dormant'").get().id;
      expect(base.prepare("SELECT 1 FROM edges WHERE kind = 'instantiates' AND target = ?").get(dormantId)).toBeUndefined();
      expect(base.prepare("SELECT count(*) AS n FROM synthesis_go_dependencies WHERE kind = 'source'").get())
        .toEqual({ n: 4 + unrelated });
      expect(base.prepare('SELECT count(*) AS n FROM synthesis_proposals').get().n).toBeGreaterThanOrEqual(3 + unrelated);
      expect(base.prepare('DELETE FROM project_metadata WHERE key = ?').run(goReplay.GO_FUNC_FIELD_PROPOSALS_KEY).changes).toBe(1);
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }
    expect(readDispatches(baseDbPath)).toEqual([edge('a/lib.go', 13, 2, { synthesizedBy: 'goGrpcEdges' })]);

    for (const retarget of [false, true]) {
      earlierWins = false;
      if (retarget) {
        write('a/go.mod', moduleAt('other'));
        write('b/go.mod', moduleAt('lib'));
      }
      const barrier: string[] = [];
      const hook = vi.spyOn(goReplay, 'replayGoFuncFieldSynthesis').mockImplementation((db, work) =>
        candidates(db, work, () => {
          const structural = db.prepare(`SELECT e.kind FROM edges e
            JOIN nodes src ON src.id = e.source JOIN nodes dst ON dst.id = e.target
            WHERE src.file_path = 'job.go' AND src.name = 'Job' AND
              (dst.file_path = 'run.go' AND dst.qualified_name = 'Job::Run' AND e.kind = 'contains'
                OR dst.file_path = 'job.go' AND dst.name = 'Runner' AND e.kind = 'implements')
            ORDER BY e.kind`).all();
          barrier.push(...structural.map(row => row.kind));
          const linked = db.prepare(`SELECT t.file_path AS file FROM edges e JOIN nodes t ON t.id = e.target
            WHERE e.source = ? AND e.kind = 'references' AND json_extract(e.metadata, '$.fnRef') = 1`).all(constructorId);
          expect(linked).toEqual([{ file: retarget ? 'b/lib.go' : 'a/lib.go' }]);
          // Only this fixture's modules change. A hit can invalidate reuse
          // even when the resolver cannot certify every other input address.
          return retarget ? { complete: false, keys: [['functionValues', constructorId, '']] } : {
            complete: true, keys: [['calls', dormantId, '']],
          };
        }));
      pass.mockClear();
      const options = { workArea, checkoutRoot, baseDbPath, added: [], changed: [], deleted: [],
        verificationInputs: snapshot(checkoutRoot).inputs };
      const replay = await replayOverlay(options).finally(() => hook.mockRestore());
      const exactCalls = pass.mock.calls.length;
      await index(false);
      const freshPath = getDatabasePath(checkoutRoot);
      const expected = retarget ? [edge('a/lib.go', 17, 3, { synthesizedBy: 'expoRouterReturnEdges' }), goEdge('b/lib.go')]
        : [goEdge('a/lib.go')];
      expect(readDispatches(freshPath)).toEqual(expected);
      expect.soft(readDispatches(replay.stageDbPath, baseDbPath)).toEqual(expected);
      expect.soft(readGraph(replay.stageDbPath, baseDbPath)).toEqual(readGraph(freshPath));
      expect.soft(barrier).toEqual(['contains', 'implements']);
      expect.soft(exactCalls).toBe(Number(retarget));
      expect.soft(replay.replayWork.goFuncField).toMatchObject({
        checks: 0, keyed: { result: retarget ? 'affected' : 'unaffected', dependencySeeks: 1,
          proposalRowsTransferred: Number(!retarget), exactPasses: Number(retarget) },
      });
      fs.unlinkSync(freshPath);
    }
  } finally {
    early.mockRestore();
    late.mockRestore();
    pass.mockRestore();
  }
});
