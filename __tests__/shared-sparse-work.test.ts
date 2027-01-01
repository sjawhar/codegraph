import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay, type ReplayOverlayOptions } from '../src/shared/replay';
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

// The grouped builder's bounds left with it (repair plan D2 line 148); the keyed route's bound for
// a Go edit beside a growing Go population is in shared-keyed-predecessor.test.ts.
it('grows the exact oracle\'s graph work with an unchanged Go population', async () => {
  const small = await exercise(12);
  const large = await exercise(120);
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
  expect(result.referenceReuse.resolved).toBeGreaterThan(0);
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
