import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { createYielder } from '../src/resolution/cooperative-yield';
import { attachBase } from '../src/shared/attachment';
import * as sharedPhases from '../src/shared/phases';
import * as referenceGroups from '../src/shared/reference-groups';
import { replayOverlay, type ReplayOverlayOptions } from '../src/shared/replay';
import { ReplayReferences } from '../src/shared/replay-references';
import { snapshot } from '../src/shared/snapshot';

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const ignored: Record<string, string[]> = {
  files: ['modified_at', 'indexed_at'], nodes: ['updated_at'], edges: ['id'], unresolved_refs: ['id'],
};

function graphRows(database: SqliteDatabase) {
  return Object.fromEntries(Object.entries(ignored).map(([table, timing]) => {
    const columns = database.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(row => row.name as string).filter(column => !timing.includes(column)).join(', ');
    const rows = database.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all();
    return [table, rows];
  }));
}

async function index(root: string, capture: boolean) {
  const graph = await CodeGraph.init(root);
  try {
    const result = await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture });
    expect(result.success).toBe(true);
    expect(result.filesErrored).toBe(0);
    if (capture) expect(graph.getDetectedFrameworks()).toContain('go');
  } finally { graph.close(); }
}

async function exercise(count: number) {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sparse-work-'));
  temporary.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  const write = (file: string, content: string) => fs.writeFileSync(path.join(checkoutRoot, file), content);
  write('caller.ts', "import { run } from './barrel';\nexport function caller() { return run(); }\n");
  write('barrel.ts', "export { run } from './first';\n");
  write('first.ts', 'export function run() { return 1; }\n');
  write('second.ts', 'export function run() { return 2; }\n');
  write('negative.ts', 'export function missingCaller() { return laterTarget(); }\n');
  write('go.mod', 'module example.com/isolated\n\ngo 1.22\n');
  write('padding.go', 'package isolated\n' + Array.from({ length: count }, (_, i) =>
    `type Item${i} struct{}\nfunc (*Item${i}) Work${i}() {}\nfunc invoke${i}(v *Item${i}) { v.Work${i}(); println(${i}); }\n`).join(''));
  await index(checkoutRoot, true);
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const base = createDatabase(baseDbPath).db;
  let original: { caller: string; target: string };
  try {
    original = base.prepare(`SELECT s.id AS caller, t.id AS target FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND s.name = 'caller' AND t.file_path = 'first.ts'`).get();
    expect(original).toBeDefined();
    expect(base.prepare(`SELECT count(*) AS n FROM raw_unresolved_refs WHERE file_path = 'padding.go'`).get().n).toBeGreaterThanOrEqual(count);
    expect(base.prepare(`SELECT count(*) AS n FROM edges e JOIN nodes n ON n.id = e.source WHERE n.file_path = 'padding.go'`).get().n)
      .toBeGreaterThanOrEqual(count);
    const proof = base.prepare(`SELECT batch, population, failed, first_edge, last_edge
      FROM reference_group WHERE path = 'padding.go'`).get();
    expect(proof).toMatchObject({ population: count * 3, failed: count });
    expect(Number.isSafeInteger(proof?.batch)).toBe(true);
    expect(proof?.last_edge).toBeGreaterThanOrEqual(proof?.first_edge);
    expect(base.prepare(`SELECT count(*) AS n FROM reference_group_witness WHERE path = 'padding.go'`).get().n).toBe(count * 3);
    base.pragma('journal_mode = DELETE');
  } finally { base.close(); }

  write('barrel.ts', "export { run } from './second';\n");
  write('later.ts', 'export function laterTarget() { return 3; }\n');
  const options = { workArea, checkoutRoot, baseDbPath, changed: ['barrel.ts'], added: ['later.ts'], deleted: [],
    verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true };
  const optimized = await replayOverlay(options);
  // Corrupt one dependency record in a separate, otherwise identical base.
  // Unlike an environment switch, this exercises the missing-proof path that
  // real replay must take for older or unclassifiable dependency evidence.
  const incompletePath = path.join(workArea, 'incomplete.db');
  fs.copyFileSync(baseDbPath, incompletePath);
  const incomplete = createDatabase(incompletePath).db;
  try {
    expect(incomplete.prepare(`DELETE FROM reference_witness WHERE key IN (
      SELECT w.key FROM reference_witness w JOIN nodes n ON n.id = json_extract(w.key, '$[2]')
      WHERE n.file_path = 'padding.go' AND n.name = 'invoke0' AND json_extract(w.key, '$[3]') = 'println'
    )`).run().changes).toBe(1);
    expect(incomplete.prepare(`SELECT 1 FROM reference_group WHERE path = 'padding.go'`).get()).toBeUndefined();
  }
  finally { incomplete.close(); }
  const missingProof = await replayOverlay({ ...options, baseDbPath: incompletePath });
  const exact = await replayOverlay({ ...options, forceExactReplay: true });
  const variants: Array<{ basePath: string; stagePath: string }> = [];
  const replayVariant = async (name: string, mutate: (db: SqliteDatabase) => void) => {
    const basePath = path.join(workArea, name);
    fs.copyFileSync(incompletePath, basePath);
    const db = createDatabase(basePath).db;
    try {
      mutate(db);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
    const replayed = await replayOverlay({ ...options, baseDbPath: basePath });
    variants.push({ basePath, stagePath: replayed.stageDbPath });
    expect(replayed.replayWork.rawReferencePopulation).toBe(exact.replayWork.rawReferencePopulation);
    expect(replayed.replayWork.tempReferencesWritten).toBeGreaterThan(replayed.referenceWrites.retainedFailed);
  };
  if (count === 12) {
    await replayVariant('sparse.db', db => {
      // Keep the same path, fact population and within-file order, but make
      // the last ID nonconsecutive so the direct range cannot represent it.
      expect(db.prepare(`UPDATE raw_unresolved_refs SET id = (SELECT MAX(id) + 7 FROM raw_unresolved_refs)
        WHERE id = (SELECT MAX(id) FROM raw_unresolved_refs WHERE file_path = 'padding.go')`).run().changes).toBe(1);
      expect(db.prepare(`SELECT MAX(id) - MIN(id) + 1 > COUNT(*) AS has_gap FROM raw_unresolved_refs
        WHERE file_path = 'padding.go'`).get()?.has_gap).toBe(1);
    });
    await replayVariant('no-count.db', db => {
      expect(db.prepare(`DELETE FROM raw_reference_file_counts WHERE path = 'padding.go'`).run().changes).toBe(1);
    });
    await replayVariant('bad-prerequisites.db', db => {
      expect(db.prepare(`UPDATE raw_reference_file_counts SET prerequisites = population
        WHERE path = 'padding.go' AND prerequisites = 0`).run().changes).toBe(1);
    });
  }
  await index(checkoutRoot, false);
  const fresh = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
  const overlay = createDatabase(optimized.stageDbPath, { readOnly: true }).db;
  const fallback = createDatabase(exact.stageDbPath, { readOnly: true }).db;
  const unproven = createDatabase(missingProof.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(overlay, baseDbPath);
    attachBase(unproven, incompletePath);
    attachBase(fallback, baseDbPath);
    const expected = graphRows(fresh);
    expect(graphRows(overlay)).toEqual(expected);
    expect(graphRows(fallback)).toEqual(expected);
    expect(graphRows(unproven)).toEqual(expected);
    for (const { basePath, stagePath } of variants) {
      const db = createDatabase(stagePath, { readOnly: true }).db;
      try {
        attachBase(db, basePath);
        expect(graphRows(db)).toEqual(expected);
      } finally { db.close(); }
    }
    expect(overlay.prepare('SELECT id FROM nodes WHERE id = ?').get(original.target)).toBeDefined();
    expect(overlay.prepare(`SELECT t.file_path AS file FROM edges e JOIN nodes t ON t.id = e.target
      WHERE e.source = ? AND e.kind = 'calls'`).all(original.caller)).toEqual([{ file: 'second.ts' }]);
    expect(overlay.prepare(`SELECT t.name AS name FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE s.name = 'missingCaller' AND e.kind = 'calls'`).all()).toEqual([{ name: 'laterTarget' }]);
  } finally {
    overlay.close();
    unproven.close();
    fallback.close();
    fresh.close();
  }
  return { proven: optimized.replayWork, missing: missingProof.replayWork, exact: exact.replayWork,
    missingRetained: missingProof.referenceWrites.retainedFailed };
}

it('keeps unrelated graph work bounded when an unchanged Go population grows', async () => {
  const small = await exercise(12);
  const large = await exercise(120);
  expect(small.proven.groupsAdmitted).toBeGreaterThan(0);
  expect(large.proven.groupsAdmitted).toBeGreaterThan(0);
  expect(small.proven.groupReferencesAdmitted).toBeGreaterThan(0);
  expect(large.proven.groupReferencesAdmitted).toBeGreaterThan(small.proven.groupReferencesAdmitted);
  expect(large.missing.groupReferencesAdmitted).toBeLessThan(large.proven.groupReferencesAdmitted);
  expect(large.missing.rawReferencesVisited).toBeGreaterThan(large.proven.rawReferencesVisited);
  expect(large.missing.tempReferencesWritten).toBe(0);
  expect(large.missingRetained).toBe(120);
  expect(large.missing.mainReferencesWritten).toBeLessThanOrEqual(small.missing.mainReferencesWritten + 16);
  const fields = ['rawReferencesVisited', 'tempReferencesWritten', 'mainReferencesWritten',
    'edgeInsertAttempts', 'baseEdgesActivated', 'sealReferencesVisited', 'sealEdgesVisited'] as const;
  for (const field of fields) {
    expect(Number.isSafeInteger(small.proven[field]), field).toBe(true);
    expect(Number.isSafeInteger(large.proven[field]), field).toBe(true);
    expect(large.proven[field], field).toBeLessThanOrEqual(small.proven[field] + 16);
  }
  expect(large.exact.rawReferencesVisited).toBeGreaterThan(small.exact.rawReferencesVisited + 100);
  expect(large.exact.edgeInsertAttempts).toBeGreaterThan(small.exact.edgeInsertAttempts + 100);
  expect(large.exact.sealEdgesVisited).toBeGreaterThan(small.exact.sealEdgesVisited + 100);
}, 60_000);

it('admits local Go runs in a file with imports and re-resolves an edited import in a different group', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sparse-import-runs-'));
  temporary.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  const write = (file: string, contents: string) => {
    const absolute = path.join(checkoutRoot, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, contents);
  };
  write('go.mod', 'module example.com/runs\n\ngo 1.22\n');
  write('first/service.go', 'package first\nfunc Service() int { return 1 }\n');
  write('second/service.go', 'package second\nfunc Service() int { return 2 }\n');
  write('padding.go', `package runs
import "fmt"
type T struct{}
func (*T) Work() {}
func keep(t *T) { t.Work() }
func report() { fmt.Println("hello") }
func many(t *T) {
${'t.Work()\n'.repeat(360)}}
`);
  const affected = (packageName: string) => `package runs
import api "example.com/runs/${packageName}"
func affected() int { return api.Service() }
`;
  write('affected.go', affected('first'));
  await index(checkoutRoot, true);
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const base = createDatabase(baseDbPath).db;
  const calls = `SELECT s.id AS caller, t.id AS target, t.file_path AS path FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND s.name IN ('keep', 'affected') ORDER BY s.name`;
  let before: unknown[];
  try {
    expect(base.prepare("SELECT prerequisites FROM raw_reference_file_counts WHERE path = 'padding.go'").get()?.prerequisites)
      .toBeGreaterThan(0);
    before = base.prepare(calls).all();
    expect(before).toMatchObject([{ path: 'first/service.go' }, { path: 'padding.go' }]);
    base.pragma('journal_mode = DELETE');
  } finally { base.close(); }

  write('affected.go', affected('second'));
  const result = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: [], changed: ['affected.go'], deleted: [],
    verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true });
  await index(checkoutRoot, false);
  const overlay = createDatabase(result.stageDbPath, { readOnly: true }).db;
  const fresh = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
  try {
    attachBase(overlay, baseDbPath);
    const after = overlay.prepare(calls).all();
    expect(after).toMatchObject([{ path: 'second/service.go' }, { path: 'padding.go' }]);
    expect(after[1]).toEqual(before[1]);
    expect(overlay.prepare("SELECT COUNT(*) AS n FROM nodes WHERE name = 'Service'").get()?.n).toBe(2);
    expect(graphRows(overlay)).toEqual(graphRows(fresh));
  } finally {
    overlay.close();
    fresh.close();
  }
  expect(result.replayWork.groupReferencesAdmitted).toBeGreaterThanOrEqual(360);
  expect(result.replayWork.rawReferencesVisited).toBeLessThanOrEqual(20);
  expect(result.referenceReuse.resolved).toBeGreaterThan(0);
  expect(result.referenceReuse.resolved + result.referenceReuse.reused + result.replayWork.groupReferencesAdmitted)
    .toBe(result.replayWork.rawReferencePopulation);
}, 60_000);

async function unresolvedWindows(options: ReplayOverlayOptions) {
  const windows: Array<{ prerequisites: boolean; refs: Array<[number | undefined, string, number, number]> }> = [];
  const prepare = ReplayReferences.prototype.prepare;
  const observer = vi.spyOn(ReplayReferences.prototype, 'prepare').mockImplementation(function (this: ReplayReferences, ...args) {
    const feed = prepare.apply(this, args);
    if (!feed) return feed;
    expect(feed.readWindow).toBeUndefined();
    return { ...feed, read(after, limit, prerequisites) {
      const rows = feed.read(after, limit, prerequisites);
      windows.push({ prerequisites, refs: rows.map(ref => [ref.rowId, ref.filePath, ref.line, ref.column]) });
      return rows;
    } };
  });
  try { return { result: await replayOverlay(options), windows }; }
  finally { observer.mockRestore(); }
}

it('keeps a real Go source cohort whole across the production resolver batch boundary', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sparse-batch-'));
  temporary.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  const write = (file: string, text: string) => fs.writeFileSync(path.join(checkoutRoot, file), text);
  const calls = 5_003;
  write('go.mod', 'module example.com/cohort\n\ngo 1.22\n');
  write('a.go', 'package cohort\nfunc ahead() { target() }\n');
  write('caller.go', `package cohort\nfunc target() {}\nfunc caller() {\n${'target()\n'.repeat(calls)}}\n`);
  write('side.go', 'package cohort\nconst side = 1\n');
  await index(checkoutRoot, true);
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const base = createDatabase(baseDbPath).db;
  try {
    expect(base.prepare(`SELECT count(*) AS n FROM raw_unresolved_refs
      WHERE file_path = 'caller.go' AND reference_name = 'target' AND reference_kind = 'calls'`).get()?.n).toBe(calls);
    expect(base.prepare(`SELECT batch, population FROM reference_group WHERE path = 'caller.go' ORDER BY first_raw`).all())
      .toEqual([{ batch: 0, population: 4_999 }, { batch: 1, population: 4 }]);
    // Leave the earlier file exact, so the tested group starts inside a
    // production window and must resume in the next window.
    expect(base.prepare(`DELETE FROM reference_group WHERE path = 'a.go'`).run().changes).toBe(1);
    base.pragma('journal_mode = DELETE');
  } finally { base.close(); }
  const wrongBatch = path.join(workArea, 'wrong-batch.db');
  fs.copyFileSync(baseDbPath, wrongBatch);
  const mutated = createDatabase(wrongBatch).db;
  try {
    expect(mutated.prepare(`UPDATE reference_group SET batch = 2 WHERE path = 'caller.go' AND batch = 1`).run().changes).toBe(1);
    mutated.pragma('journal_mode = DELETE');
  } finally { mutated.close(); }
  write('side.go', 'package cohort\nfunc changed() { target() }\n');
  const options = { workArea, checkoutRoot, baseDbPath, added: [], changed: ['side.go'], deleted: [],
    verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true };
  const grouped = await replayOverlay(options);
  const { result: fallback, windows } = await unresolvedWindows({ ...options, baseDbPath: wrongBatch });
  const exact = await unresolvedWindows({ ...options, baseDbPath: wrongBatch, forceExactReplay: true });
  expect(windows).toEqual(exact.windows);
  const dependents = windows.filter(window => !window.prerequisites).map(window => window.refs);
  expect(dependents.map(refs => refs.length)).toEqual([5_000, 5, 0]);
  expect(dependents[0]![0]?.[1]).toBe('a.go');
  expect(dependents[0]!.at(-1)?.[1]).toBe('caller.go');
  expect(dependents[1]!.at(-1)?.[1]).toBe('side.go');
  expect(grouped.replayWork.groupReferencesAdmitted).toBe(calls);
  expect(fallback.replayWork.groupReferencesAdmitted).toBe(0);
  expect(fallback.replayWork.groupRejections.batchChanged).toBe(calls);
  await index(checkoutRoot, false);
  const fresh = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
  try {
    const expected = graphRows(fresh);
    for (const [result, donor] of [[grouped, baseDbPath], [fallback, wrongBatch]] as const) {
      const connection = createDatabase(result.stageDbPath, { readOnly: true });
      try {
        attachBase(connection.db, donor);
        expect(graphRows(connection.db)).toEqual(expected);
      } finally { connection.db.close(); }
    }
  } finally { fresh.close(); }
  fs.unlinkSync(getDatabasePath(checkoutRoot));

  write('a.go', 'package cohort\nfunc ahead() { target(); target() }\n');
  const shifted = await replayOverlay({ ...options, changed: ['a.go', 'side.go'],
    verificationInputs: snapshot(checkoutRoot).inputs });
  await index(checkoutRoot, false);
  const shiftedFresh = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
  const shiftedOverlay = createDatabase(shifted.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(shiftedOverlay, baseDbPath);
    expect(graphRows(shiftedOverlay)).toEqual(graphRows(shiftedFresh));
  } finally {
    shiftedFresh.close();
    shiftedOverlay.close();
  }
  expect(shifted.replayWork.groupReferencesAdmitted).toBe(calls);
  expect(shifted.replayWork.rawReferencesVisited).toBeLessThan(10);
}, 60_000);

it('retains dependent groups when only prerequisite batches shift', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-prerequisite-shift-'));
  temporary.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  const write = (file: string, text: string) => fs.writeFileSync(path.join(checkoutRoot, file), text);
  const entry = 'a-entry.js';
  const retained = ['b-retained.js', 'c-retained.js'];
  const perFile = 8;
  const population = retained.length * perFile;
  write(entry, 'export const version = 1;\n');
  write('z-side-effect.js', 'export const marker = 1;\n');
  retained.forEach((file, index) => write(file, Array.from({ length: perFile }, (_, i) => {
    const suffix = `${index}_${i}`;
    return `function localTarget${suffix}() { return ${i}; }\n` +
      `export function localCaller${suffix}() { return localTarget${suffix}(); }\n`;
  }).join('')));
  execFileSync('git', ['-C', checkoutRoot, 'add', '--', '.']);
  const build = async (capture: boolean) => {
    const graph = await CodeGraph.init(checkoutRoot);
    try {
      expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
        .toMatchObject({ success: true, filesErrored: 0, filesIndexed: 4 });
    } finally { graph.close(); }
  };
  await build(true);
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const orderedRefs = (table: 'raw_unresolved_refs' | 'unresolved_refs', prerequisites: boolean) =>
    `SELECT file_path, reference_name, reference_kind FROM ${table}
     WHERE reference_kind ${prerequisites ? 'IN' : 'NOT IN'} ('imports', 'extends', 'implements') ORDER BY id`;
  const base = createDatabase(baseDbPath).db;
  let baseDependents: unknown[];
  try {
    expect(base.prepare(orderedRefs('raw_unresolved_refs', true)).all()).toEqual([]);
    baseDependents = base.prepare(orderedRefs('raw_unresolved_refs', false)).all();
    expect(baseDependents).toHaveLength(population);
    expect(base.prepare(`SELECT path, batch, population FROM reference_group ORDER BY path, first_raw`).all())
      .toEqual(retained.map(path => ({ path, batch: 0, population: perFile })));
    base.pragma('journal_mode = DELETE');
  } finally { base.close(); }

  const replay = (overrides: Partial<ReplayOverlayOptions> = {}) => replayOverlay({
    workArea, checkoutRoot, baseDbPath, changed: [entry], added: [], deleted: [],
    verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true, ...overrides,
  });
  const read = <T>(file: string, query: (db: SqliteDatabase) => T): T => {
    const { db } = createDatabase(file, { readOnly: true });
    try { return query(db); } finally { db.close(); }
  };
  const orderedEdges = (db: SqliteDatabase, order: 'id' | 'replay_order') => db.prepare(`
    SELECT e.kind, s.file_path AS source, t.file_path AS target, t.name
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind IN ('imports', 'calls') ORDER BY e.${order}`).all();
  const capturePhases = async <T>(name: string, run: () => Promise<T>) => {
    const directory = path.join(workArea, name);
    fs.mkdirSync(directory);
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', directory);
    const checkpoints: { phase: sharedPhases.SharedCheckpoint; edges: unknown[] }[] = [];
    const observe = sharedPhases.observeSharedPhases;
    const spy = vi.spyOn(sharedPhases, 'observeSharedPhases').mockImplementation((db, paths, writeSnapshot) => {
      const observer = observe(db, paths, writeSnapshot)!;
      return { ...observer, checkpoint(phase) {
        observer.checkpoint(phase);
        checkpoints.push({ phase, edges: orderedEdges(db, writeSnapshot ? 'replay_order' : 'id') });
      } };
    });
    try {
      const result = await run();
      expect(checkpoints.map(({ phase }) => phase)).toEqual(['raw', 'post-extract', 'resolve-and-link', 'final']);
      const phases = checkpoints.map(({ phase, edges }, i) => ({
        phase, edges, rows: read(path.join(directory, `${i}-${phase}.db`), graphRows),
      }));
      return { result, phases, rawPath: path.join(directory, '0-raw.db') };
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  };
  const logicalRows = (stage: string, donor = baseDbPath) => read(stage, db => {
    attachBase(db, donor);
    return graphRows(db);
  });

  const edit = 'export const version = 2;\n';
  write(entry, edit);
  const control = (await replay()).replayWork;
  expect(control).toMatchObject({ rawReferencePopulation: population, groupReferencesAdmitted: population,
    groupRejections: { batchChanged: 0 }, rawReferencesVisited: 0 });

  const importEdit = `import './z-side-effect.js';\n${edit}`;
  write(entry, importEdit);
  const grouped = await capturePhases('grouped', replay);
  const exact = await capturePhases('exact', () => replay({ forceExactReplay: true }));
  const fresh = await capturePhases('fresh', () => build(false));
  const imports = [{ file_path: entry, reference_name: './z-side-effect.js', reference_kind: 'imports' }];
  expect(read(fresh.rawPath, db => db.prepare(orderedRefs('unresolved_refs', true)).all())).toEqual(imports);
  expect(read(fresh.rawPath, db => db.prepare(orderedRefs('unresolved_refs', false)).all())).toEqual(baseDependents);
  const linked = fresh.phases[2]!.edges;
  expect(linked).toHaveLength(population + 1);
  expect(linked[0]).toMatchObject({ kind: 'imports', source: entry, target: 'z-side-effect.js' });
  expect(grouped.phases).toEqual(fresh.phases);
  expect(exact.phases).toEqual(fresh.phases);
  const expected = read(getDatabasePath(checkoutRoot), graphRows);
  expect(logicalRows(grouped.result.stageDbPath)).toEqual(expected);
  expect(logicalRows(exact.result.stageDbPath)).toEqual(expected);

  const work = grouped.result.replayWork;
  expect(work.rawReferencePopulation).toBe(population + 1);
  expect(work.groupRejections.batchChanged, 'unchanged dependent ranks').toBe(control.groupRejections.batchChanged);
  expect(work.groupReferencesAdmitted).toBe(control.groupReferencesAdmitted);
  expect(work.rawReferencesVisited).toBe(control.rawReferencesVisited + 1);
  expect(exact.result.replayWork.rawReferencesVisited).toBeGreaterThan(work.rawReferencesVisited);

  const replayWithBase = async (name: string, mutate: (db: SqliteDatabase) => void) => {
    const donor = path.join(workArea, `${name}.db`);
    fs.copyFileSync(baseDbPath, donor);
    const { db } = createDatabase(donor);
    try { mutate(db); db.pragma('journal_mode = DELETE'); } finally { db.close(); }
    const result = await replay({ baseDbPath: donor });
    expect(logicalRows(result.stageDbPath, donor), name).toEqual(expected);
    expect(result.replayWork.groupReferencesAdmitted, name).toBe(0);
    expect(result.replayWork.rawReferencesVisited, name).toBeGreaterThan(work.rawReferencesVisited);
    return result.replayWork.groupRejections;
  };
  const old = await replayWithBase('old-format', db => {
    expect(db.prepare(`SELECT prerequisite_batches, dependent_start FROM reference_group ORDER BY first_raw`).all())
      .toEqual([{ prerequisite_batches: 0, dependent_start: 0 }, { prerequisite_batches: 0, dependent_start: perFile }]);
    db.exec(`ALTER TABLE reference_group DROP COLUMN prerequisite_batches;
      ALTER TABLE reference_group DROP COLUMN dependent_start;`);
  });
  expect(old.batchChanged).toBe(population);
  const wrongRank = await replayWithBase('wrong-rank', db => {
    expect(db.prepare(`UPDATE reference_group SET dependent_start = dependent_start + 1`).run().changes)
      .toBe(retained.length);
  });
  expect(wrongRank.batchChanged).toBe(population);
  const wrongOrigin = await replayWithBase('wrong-origin', db => {
    expect(db.prepare(`UPDATE reference_group SET prerequisite_batches = prerequisite_batches + 1`).run().changes)
      .toBe(retained.length);
  });
  expect(wrongOrigin.batchChanged).toBe(population);
  const wrongProbe = await replayWithBase('wrong-probe', db => {
    expect(db.prepare(`UPDATE reference_group_check SET digest = ? WHERE probe = '["plainJavaScriptScope",[]]'`)
      .run('0'.repeat(64)).changes).toBe(retained.length);
  });
  expect(wrongProbe.probeChanged).toBe(population);

  write(entry, `${importEdit}function editTarget() {}\nexport function editCaller() { editTarget(); }\n`);
  const shifted = await capturePhases('shifted', replay);
  const shiftedExact = await capturePhases('shifted-exact', () => replay({ forceExactReplay: true }));
  expect(shifted.phases).toEqual(shiftedExact.phases);
  expect(shifted.result.replayWork).toMatchObject({ groupReferencesAdmitted: 0, rawReferencePopulation: population + 2,
    groupRejections: { batchChanged: population } });
  expect(shifted.result.replayWork.rawReferencesVisited).toBeGreaterThan(work.rawReferencesVisited);
}, 60_000);

it('turns the event loop during a real unpublished base group seal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-seal-yield-'));
  temporary.push(root);
  execFileSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/seal\n\ngo 1.22\n');
  fs.writeFileSync(path.join(root, 'main.go'), 'package seal\nfunc target() {}\nfunc caller() { target(); target() }\n');
  const original = referenceGroups.sealReferenceGroups;
  const heartbeats: boolean[] = [];
  const observer = vi.spyOn(referenceGroups, 'sealReferenceGroups').mockImplementation(db => {
    let heartbeat = false;
    const pending = setImmediate(() => { heartbeat = true; });
    return Promise.resolve(original(db, createYielder(0))).finally(() => {
      heartbeats.push(heartbeat);
      clearImmediate(pending);
    });
  });
  try {
    await index(root, true);
    expect(heartbeats).toEqual([true]);
    const db = createDatabase(getDatabasePath(root), { readOnly: true }).db;
    try {
      expect(db.prepare(`SELECT sum(population) AS n FROM reference_group WHERE path = 'main.go'`).get()?.n).toBe(2);
    } finally { db.close(); }
  } finally { observer.mockRestore(); }
}, 60_000);

it.each([{ count: 1, resolvedCtor: false }, { count: 200, resolvedCtor: true }])
  ('retains $count proved parked references beside an unproved edge producer', async ({ count, resolvedCtor }) => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-parked-run-'));
  temporary.push(workArea);
  const root = path.join(workArea, 'checkout');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  write('go.mod', 'module example.com/parked\n\ngo 1.22\n');
  write('helper.go', 'package parked\nconst version = 1\n');
  if (resolvedCtor) write('ctor.ts', 'export class ExternalCtor {}\n');
  write('caller.ts', `export function mixed() {\n${'  neverFound();\n  new ExternalCtor();\n'.repeat(count)}}\n`);
  await index(root, true);
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(root), baseDbPath);
  const base = createDatabase(baseDbPath).db;
  try {
    const source = base.prepare(`SELECT from_node_id FROM raw_unresolved_refs WHERE reference_name = 'neverFound'`).get()?.from_node_id;
    expect(source).toBeDefined();
    expect(base.prepare(`SELECT reference_kind FROM raw_unresolved_refs WHERE from_node_id = ?
      AND reference_name = 'ExternalCtor'`).get(source)?.reference_kind).toBe('instantiates');
    expect(base.prepare(`SELECT status FROM unresolved_refs WHERE from_node_id = ? AND reference_name = 'neverFound'`)
      .get(source)?.status).toBe('failed');
    expect(base.prepare(`SELECT sum(population) AS population, sum(failed) AS failed, count(first_edge) AS edgeRuns
      FROM reference_group WHERE path = 'caller.ts'`).get())
      .toMatchObject({ population: count, failed: count, edgeRuns: 0 });
    expect(base.prepare(`SELECT count(*) AS n FROM edges WHERE source = ? AND kind = 'instantiates'`).get(source)?.n)
      .toBe(resolvedCtor ? count : 0);
    base.pragma('journal_mode = DELETE');
  } finally { base.close(); }
  write('helper.go', 'package parked\nconst version = 2\n');
  const options = { workArea, checkoutRoot: root, baseDbPath, changed: ['helper.go'], added: [], deleted: [],
    verificationInputs: snapshot(root).inputs, measureReplayWork: true };
  const replayWithConstructorWrites = async (opts: ReplayOverlayOptions) => {
    const observer = vi.spyOn(QueryBuilder.prototype, 'insertEdges');
    try {
      const replay = await replayOverlay(opts);
      const writes = observer.mock.calls.map(([edges]) => edges.filter(edge => edge.kind === 'instantiates'))
        .filter(edges => edges.length > 0);
      return { replay, writes };
    } finally { observer.mockRestore(); }
  };
  const { replay: result, writes } = await replayWithConstructorWrites(options);
  expect(writes.map(batch => batch.length)).toEqual(resolvedCtor ? [count] : []);
  expect(result.replayWork.groupReferencesAdmitted).toBe(count);
  expect(result.replayWork.rawReferencesVisited).toBeLessThanOrEqual(count + 8);
  expect(result.referenceReuse.resolved).toBeGreaterThan(0);
  const noProofPath = path.join(workArea, 'no-proof.db');
  fs.copyFileSync(baseDbPath, noProofPath);
  const noProof = createDatabase(noProofPath).db;
  try {
    expect(noProof.prepare(`DELETE FROM reference_witness WHERE json_extract(key, '$[3]') = 'neverFound'`).run().changes).toBe(count);
    noProof.pragma('journal_mode = DELETE');
  } finally { noProof.close(); }
  const { replay: fallback, writes: exactWrites } = await replayWithConstructorWrites({ ...options, baseDbPath: noProofPath });
  expect(writes.flat()).toEqual(exactWrites.flat());
  expect(fallback.replayWork.groupReferencesAdmitted).toBe(0);
  expect(fallback.replayWork.rawReferencesVisited).toBeGreaterThan(result.replayWork.rawReferencesVisited);
  await index(root, false);
  const fresh = createDatabase(getDatabasePath(root), { readOnly: true }).db;
  try {
    const expected = graphRows(fresh);
    for (const [replay, donor] of [[result, baseDbPath], [fallback, noProofPath]] as const) {
      const overlay = createDatabase(replay.stageDbPath, { readOnly: true }).db;
      try {
        attachBase(overlay, donor);
        expect(graphRows(overlay)).toEqual(expected);
      } finally { overlay.close(); }
    }
  } finally { fresh.close(); }
  write('later.ts', 'export function neverFound() {}\n');
  const retargeted = await replayOverlay({ ...options, added: ['later.ts'], verificationInputs: snapshot(root).inputs });
  expect(retargeted.replayWork.groupReferencesAdmitted).toBe(0);
  expect(retargeted.replayWork.groupRejections.contactChanged).toBe(count);
  fs.unlinkSync(getDatabasePath(root));
  await index(root, false);
  const oracle = createDatabase(getDatabasePath(root), { readOnly: true }).db;
  const overlay = createDatabase(retargeted.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(overlay, baseDbPath);
    expect(overlay.prepare(`SELECT count(*) AS n FROM edges e JOIN nodes n ON n.id = e.target
      WHERE n.name = 'neverFound' AND e.kind = 'calls'`).get()?.n).toBe(count);
    expect(graphRows(overlay)).toEqual(graphRows(oracle));
  } finally { oracle.close(); overlay.close(); }
}, 60_000);
