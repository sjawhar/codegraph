import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { admitSynthesisProposal, SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { TIER_FILE_BOUNDARY, TIER_PASS } from '../src/resolution/tier-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { settleBundleSynthesis } from '../src/shared/replay-bundle-synthesis';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { planScopedTierSynthesis } from '../src/shared/scoped-tier-synthesis';
import { planGoFuncFieldSynthesis, type GoFuncFieldChangedInput } from '../src/shared/synthesis-dependencies';
import { openSynthesisProposalReceipt } from '../src/shared/synthesis-proposals';

function fixtureRoot(): string {
  return fs.mkdtempSync(path.join(__dirname, '../node_modules/.shared-synthesis-proposals-'));
}

function writeSocketPair(root: string, serverMarker: boolean, suffix = ''): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'receive.ts'), [
    "import { EventEmitter } from 'events';",
    'export const socket = new EventEmitter();',
    'export function receive() {}',
    `socket.on('denomination${suffix}', receive);`,
    serverMarker ? 'const server = new Server();' : '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'send.ts'), [
    "import { socket } from './receive';",
    `export function send() { socket.emit('denomination${suffix}'); }`,
  ].join('\n'));
}

async function index(root: string, capture: boolean): Promise<void> {
  const graph = await CodeGraph.init(root);
  try {
    expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
      .toMatchObject({ success: true, filesErrored: 0 });
  } finally {
    graph.close();
  }
}

function winningSocketCall(db: SqliteDatabase) {
  const calls = db.prepare(`SELECT e.source, e.target, e.line, e.col, json_extract(e.metadata, '$.synthesizedBy') AS producer
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = 'send.ts' AND s.name = 'send' AND t.file_path = 'receive.ts' AND t.name = 'receive'
      AND e.kind = 'calls' AND e.provenance = 'heuristic'`).all();
  expect(calls).toHaveLength(1);
  return calls[0] as { source: string; target: string; line: number; col: number | null; producer: string };
}

it.each([0, 12])('seals the later winner with %i unrelated socket pairs', async unrelated => {
  const root = fixtureRoot();
  const baseRoot = path.join(root, 'base');
  const editedRoot = path.join(root, 'edited');
  writeSocketPair(baseRoot, true);
  writeSocketPair(editedRoot, false);
  for (let i = 0; i < unrelated; i++) {
    writeSocketPair(path.join(baseRoot, `channel-${i}`), true, `-other-${i}`);
    writeSocketPair(path.join(editedRoot, `channel-${i}`), false, `-other-${i}`);
  }
  await index(baseRoot, true);
  await index(editedRoot, false);
  const base = createDatabase(getDatabasePath(baseRoot)).db;
  const fresh = createDatabase(getDatabasePath(editedRoot), { readOnly: true }).db;
  try {
    const winner = winningSocketCall(base);
    expect(winner).toMatchObject({ producer: 'event-bus', line: 2, col: 25 });
    const editedWinner = winningSocketCall(fresh);
    expect(editedWinner).toEqual({ source: winner.source, target: winner.target,
      producer: 'event-emitter', line: 2, col: null });
    const registry = SYNTH_PASSES.map(pass => pass.name);
    expect(openSynthesisProposalReceipt(fresh, registry, 'main')).toBeUndefined();
    expect(openSynthesisProposalReceipt(base, registry.toReversed(), 'main')).toBeUndefined();
    const prepare = vi.spyOn(base, 'prepare');
    const receipt = openSynthesisProposalReceipt(base, registry, 'main');
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(receipt).toBeDefined();
    const contenders = receipt!.seek(winner.source, winner.target);
    expect(contenders?.map(row => row.pass)).toEqual(['tierEdges', 'emitterEdges']);
    expect(contenders?.[0]?.edge).toMatchObject({ source: winner.source, target: winner.target,
      line: winner.line, column: winner.col, metadata: { synthesizedBy: winner.producer } });
    const replacement = admitSynthesisProposal(contenders![1]!.edge, () => false, {});
    expect(replacement).toBeDefined();
    expect({ source: replacement!.source, target: replacement!.target,
      producer: replacement!.metadata?.synthesizedBy, line: replacement!.line,
      col: replacement!.column ?? null }).toEqual(editedWinner);
    expect(receipt!.seek(winner.source, 'absent-target')).toEqual([]);

    const sql = statements.find(statement => statement.includes('FROM main.synthesis_proposals'));
    expect(sql).toBeDefined();
    const steps = base.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(`${winner.source}>${winner.target}`).map(row => row.detail);
    expect(steps).toEqual([expect.stringMatching(/SEARCH (?:main\.)?synthesis_proposals USING PRIMARY KEY \(pair_key=\?\)/)]);
    const population = base.prepare('SELECT count(DISTINCT pair_key) AS total FROM main.synthesis_proposals').get()?.total;
    expect(population).toBeGreaterThanOrEqual(unrelated + 1);

    const deleted = base.prepare(`DELETE FROM synthesis_proposals WHERE pair_key = ? AND pass_index = ?`)
      .run(`${winner.source}>${winner.target}`, registry.indexOf('emitterEdges'));
    expect(deleted.changes).toBe(1);
    expect(openSynthesisProposalReceipt(base, registry, 'main')).toBeUndefined();
  } finally {
    fresh.close();
    base.close();
  }
});

it('publishes an edited HTTP route membership while callback synthesis is gated off', async () => {
  const root = fixtureRoot();
  const graphs: CodeGraph[] = [];
  const overlayPath = path.join(root, 'overlay.db');
  const overlay = createDatabase(overlayPath).db;
  const stage = createDatabase(':memory:').db;
  try {
    for (const route of ['old', 'current']) {
      const checkout = path.join(root, route);
      fs.mkdirSync(checkout);
      fs.writeFileSync(path.join(checkout, 'main.py'), `from fastapi import FastAPI
app = FastAPI()
@app.get('/orders/${route}')
async def orders():
    return []
`);
      const graph = await CodeGraph.init(checkout);
      graphs.push(graph);
      const capture = route === 'old';
      expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
        .toMatchObject({ success: true, filesErrored: 0 });
    }
    const [before, after] = graphs;
    if (!before || !after) throw new Error('Missing route fixture');
    const basePath = path.join(root, 'base.db');
    before['db'].getDb().prepare('VACUUM INTO ?').run(basePath);
    attachImmutableBase(stage, basePath);
    overlay.exec('CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    new ResolutionDependencyCapture(overlay).seal();
    const attachOverlay = () => stage.prepare('ATTACH DATABASE ? AS prior_overlay').run(overlayPath);
    attachOverlay();
    const routeFact = () => {
      const prior = priorDerivedReads(stage);
      const members = [...prior.byPartition(TIER_FILE_BOUNDARY, TIER_PASS, 'main.py')];
      expect(members).toHaveLength(1);
      const facts = [...prior.byPartition('callback-tier-facts', TIER_PASS, members[0]!.lookupKey)];
      const payload = facts.find(read => read.lookupKind === 'tier-value');
      expect(payload).toBeDefined();
      return JSON.parse(payload!.lookupKey);
    };
    expect(routeFact()).toMatchObject({ kind: 'route', site: { method: 'GET', segs: ['orders', 'old'] } });
    const context = after['resolver'].getResolutionContext();
    const languages = new Set(['python']);
    const baseTier = openSynthesisProposalReceipt(stage, SYNTH_PASSES.map(pass => pass.name))?.scopedTier;
    expect(baseTier).toBe(true);
    const settle = (useBaseTier: boolean) => settleBundleSynthesis(stage, after['queries'], context, {
      changedFiles: ['main.py'], changedNodes: [], changedLookups: [],
      previousContext: before['resolver'].getResolutionContext(), previousLanguages: languages, nextLanguages: languages,
      onYield: () => undefined,
      apply(_phase, pairs) {
        expect(pairs).toEqual([]);
        return { writes: 0 };
      },
      settleRegistry: input => planScopedTierSynthesis({
        ...input, prior: useBaseTier ? { ...input.prior, scopedTier: baseTier } : input.prior, tierActive: false,
      }),
    });
    // Exercise the inactive pass guard before checking receipt flag forwarding.
    const withBaseTier = await settle(true);
    const result = await settle(false);
    expect(result.derivedPartitions).toEqual(withBaseTier.derivedPartitions);
    expect(result.proposalReplacements).toEqual([]);
    overlay.transaction(() => {
      overlay.exec('DELETE FROM resolution_dependency_seal');
      publishDerivedPartitions(overlay, result.derivedPartitions);
      overlay.exec('INSERT INTO resolution_dependency_seal VALUES (1)');
    })();
    stage.exec('DETACH DATABASE prior_overlay');
    attachOverlay();
    expect(routeFact()).toMatchObject({ kind: 'route', site: { method: 'GET', segs: ['orders', 'current'] } });
  } finally {
    stage.close();
    overlay.close();
    for (const graph of graphs) graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeGoJob(root: string, handlerDir: 'a' | 'b', unrelated: number): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/runs\n\ngo 1.22\n');
  for (const dir of ['a', 'b']) {
    const pkg = path.join(root, dir);
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'go.mod'), `module example.com/${dir === handlerDir ? 'lib' : 'other'}\n\ngo 1.22\n`);
    fs.writeFileSync(path.join(pkg, 'lib.go'), 'package api\nfunc Handler() int { return 1 }\n');
  }
  fs.writeFileSync(path.join(root, 'job.go'), `package runs
import api "example.com/lib"
import missing "example.com/absent"
type Job struct { fn func() int }
func newJob() *Job { return &Job{fn: api.Handler} }
func (j *Job) Run() int { return j.fn() }
type Dormant struct { unused func() }
type Alias = missing.Remote
`);
  for (let i = 0; i < unrelated; i++) {
    fs.writeFileSync(path.join(root, `unrelated_${i}.go`), `package runs\nfunc Unrelated${i}() {}\n`);
  }
}

function goJobEdge(db: SqliteDatabase, caller: 'newJob' | 'Run', kind: 'references' | 'calls') {
  const rows = db.prepare(`SELECT e.source, e.target, t.file_path AS file, e.line, e.metadata
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = 'job.go' AND s.name = ? AND t.name = 'Handler' AND e.kind = ?`).all(caller, kind);
  expect(rows).toHaveLength(1);
  return rows[0] as { source: string; target: string; file: string; line: number; metadata: string };
}

it.each([0, 32])('seeks Go function-field inputs after an edge retarget with %i unrelated files', async unrelated => {
  const root = fixtureRoot();
  const baseRoot = path.join(root, 'base');
  const editedRoot = path.join(root, 'edited');
  writeGoJob(baseRoot, 'a', unrelated);
  writeGoJob(editedRoot, 'b', unrelated);
  await index(baseRoot, true);
  await index(editedRoot, false);
  const base = createDatabase(getDatabasePath(baseRoot)).db;
  const fresh = createDatabase(getDatabasePath(editedRoot), { readOnly: true }).db;
  try {
    expect(fs.readFileSync(path.join(baseRoot, 'job.go'), 'utf8'))
      .toBe(fs.readFileSync(path.join(editedRoot, 'job.go'), 'utf8'));
    const priorValue = goJobEdge(base, 'newJob', 'references');
    const freshValue = goJobEdge(fresh, 'newJob', 'references');
    expect(JSON.parse(priorValue.metadata)).toMatchObject({ fnRef: true, refName: 'api.Handler' });
    expect(priorValue.file).toBe('a/lib.go');
    expect(freshValue).toMatchObject({ source: priorValue.source, file: 'b/lib.go', metadata: priorValue.metadata });
    expect(goJobEdge(base, 'Run', 'calls')).toMatchObject({ target: priorValue.target, line: 6, file: 'a/lib.go' });
    const rebuilt = goJobEdge(fresh, 'Run', 'calls');
    expect(rebuilt).toMatchObject({ target: freshValue.target, line: 6, file: 'b/lib.go' });
    expect(JSON.parse(rebuilt.metadata)).toEqual({ synthesizedBy: 'go-func-field', field: 'Job.fn', registeredAt: 'job.go:5' });

    const changed: GoFuncFieldChangedInput = ['functionValues', priorValue.source, ''];
    const unobserved: GoFuncFieldChangedInput = ['functionValues', priorValue.target, ''];
    const reader = createDatabase(':memory:').db;
    try {
      attachImmutableBase(reader, getDatabasePath(baseRoot));
      const prepare = reader.prepare.bind(reader);
      const probes: { sql: string; input: unknown[]; hit: boolean }[] = [];
      const spy = vi.spyOn(reader, 'prepare').mockImplementation(sql => {
        const statement = prepare(sql);
        if (!sql.includes('FROM base.synthesis_go_dependencies')) return statement;
        return { ...statement, get(...input: unknown[]) {
          const row = statement.get(...input);
          probes.push({ sql, input, hit: row !== undefined });
          return row;
        } };
      });
      try {
        expect(planGoFuncFieldSynthesis(reader, { complete: true, keys: [unobserved] }))
          .toEqual({ result: 'unaffected' });
        expect(planGoFuncFieldSynthesis(reader, { complete: true, keys: [unobserved, changed] }))
          .toEqual({ result: 'affected', input: changed });
      } finally {
        spy.mockRestore();
      }
      expect(probes.map(({ input, hit }) => ({ input, hit }))).toEqual([
        { input: unobserved, hit: false }, { input: unobserved, hit: false }, { input: changed, hit: true },
      ]);
      const plan = prepare(`EXPLAIN QUERY PLAN ${probes[0]!.sql}`).all(...changed).map(row => row.detail);
      expect(plan).toEqual([expect.stringMatching(/SEARCH (?:base\.)?synthesis_go_dependencies USING PRIMARY KEY \(kind=\? AND key=\? AND detail=\?\)/)]);
      const readAllPlan = prepare('EXPLAIN QUERY PLAN SELECT * FROM base.synthesis_go_dependencies').all().map(row => row.detail);
      expect(readAllPlan).toEqual([expect.stringMatching(/SCAN (?:base\.)?synthesis_go_dependencies/)]);

      reader.exec(`CREATE TABLE main.synthesis_go_dependencies AS SELECT * FROM base.synthesis_go_dependencies;
        CREATE TABLE main.synthesis_go_dependency_receipt AS SELECT * FROM base.synthesis_go_dependency_receipt;
        UPDATE main.synthesis_go_dependency_receipt SET version = -1`);
      expect(planGoFuncFieldSynthesis(reader, { complete: true, keys: [] }, 'main')).toEqual({ result: 'unavailable' });
      reader.exec(`UPDATE main.synthesis_go_dependency_receipt
        SET version = (SELECT version FROM base.synthesis_go_dependency_receipt)`);
      expect.soft(planGoFuncFieldSynthesis(reader, { complete: true, keys: [] }, 'main')).toEqual({ result: 'unavailable' });
      reader.exec('DROP TABLE main.synthesis_go_dependencies');
      expect(planGoFuncFieldSynthesis(reader, { complete: true, keys: [] }, 'main')).toEqual({ result: 'unavailable' });

      reader.exec(`CREATE TABLE main.synthesis_proposals AS SELECT * FROM base.synthesis_proposals;
        CREATE TABLE main.synthesis_go_structural AS SELECT * FROM base.synthesis_go_structural;
        CREATE TABLE main.synthesis_proposal_receipt AS SELECT * FROM base.synthesis_proposal_receipt`);
      expect.soft(openSynthesisProposalReceipt(reader, SYNTH_PASSES.map(pass => pass.name), 'main')).toBeUndefined();
    } finally {
      reader.close();
    }

    expect(base.prepare("SELECT count(*) AS n FROM synthesis_go_dependencies WHERE kind = 'source'").get()?.n)
      .toBe(3 + unrelated);
    const dormant = base.prepare("SELECT id FROM nodes WHERE file_path = 'job.go' AND name = 'Dormant'").get()?.id;
    expect(dormant).toEqual(expect.any(String));
    expect(base.prepare("SELECT count(*) AS n FROM edges WHERE target = ? AND kind = 'instantiates'").get(dormant)?.n)
      .toBe(0);
    const observed: GoFuncFieldChangedInput[] = [
      ['instances', dormant, ''], ['package', 'example.com/absent', 'job.go'],
      ['imports', 'job.go', ''], ['source', 'job.go', ''], ['scope', 'job.go', ''], ['fileNodes', 'job.go', ''],
      ['node', priorValue.target, ''], ['name', 'Job', ''],
      ['files', '', ''], ['generated', '', ''], ['struct', '', ''], ['type_alias', '', ''],
    ];
    for (const input of observed) {
      expect(planGoFuncFieldSynthesis(base, { complete: true, keys: [input] }, 'main')).toEqual({ result: 'affected', input });
    }
    expect(planGoFuncFieldSynthesis(base, { complete: false }, 'main')).toEqual({ result: 'unavailable' });
    expect(planGoFuncFieldSynthesis(base, { complete: true, keys: [['package', 'example.com/absent', '']] }, 'main'))
      .toEqual({ result: 'unavailable' });
    const unknown = ['unknown', 'job.go', ''] as unknown as GoFuncFieldChangedInput;
    expect(planGoFuncFieldSynthesis(base, { complete: true, keys: [unknown] }, 'main')).toEqual({ result: 'unavailable' });
    expect(planGoFuncFieldSynthesis(fresh, { complete: true, keys: [] }, 'main')).toEqual({ result: 'unavailable' });

    const deleted = base.prepare('DELETE FROM synthesis_go_dependencies WHERE kind = ? AND key = ? AND detail = ?')
      .run('instances', dormant, '');
    expect(deleted.changes).toBe(1);
    expect(planGoFuncFieldSynthesis(base, { complete: true, keys: [['instances', dormant, '']] }, 'main'))
      .toEqual({ result: 'unavailable' });
  } finally {
    fresh.close();
    base.close();
  }
});
