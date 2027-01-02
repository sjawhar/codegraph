import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

const temporary: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const routeFiles = {
  'routes.tsx': `function Screen() { return null; }
export const routes = [{ path: '/new', Component: Screen }];
`,
  'router.tsx': `import { createBrowserRouter } from 'react-router-dom';
import { routes } from './routes';
export const router = createBrowserRouter(routes);
`,
};

async function reactFixture(files: Record<string, string> = {}) {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-framework-replay-'));
  temporary.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  fs.writeFileSync(path.join(checkoutRoot, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' } }));
  fs.writeFileSync(path.join(checkoutRoot, 'caller.ts'), `function target() { return 1; }
export function caller() { return target(); }
`);
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(checkoutRoot, file), source);
  const graph = await CodeGraph.init(checkoutRoot);
  try {
    const built = await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true });
    expect(built.success).toBe(true);
    expect(graph.getDetectedFrameworks()).toContain('react');
  } finally { graph.close(); }
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const base = createDatabase(baseDbPath).db;
  try { base.pragma('journal_mode = DELETE'); } finally { base.close(); }
  return { workArea, checkoutRoot, baseDbPath };
}

function capturePhases(workArea: string, name = 'phases'): string {
  const folder = path.join(workArea, name);
  fs.mkdirSync(folder);
  vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', folder);
  return folder;
}

function expectPhasePending(folder: string): void {
  for (const checkpoint of ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db']) {
    const db = createDatabase(path.join(folder, checkpoint), { readOnly: true }).db;
    try {
      const target = db.prepare(`SELECT status FROM unresolved_refs WHERE reference_name = 'target'`).all();
      expect(target, checkpoint).toEqual(/^[01]/.test(checkpoint) ? [{ status: 'pending' }] : []);
    } finally { db.close(); }
  }
}

it('admits a plain call cohort without inserting pending refs when React hooks leave them unchanged', async () => {
  const options = await reactFixture();
  fs.writeFileSync(path.join(options.checkoutRoot, 'extra.ts'), 'export const extra = 2;\n');
  const folder = capturePhases(options.workArea);
  const result = await replayOverlay({ ...options, added: ['extra.ts'], changed: [], deleted: [], verificationInputs: snapshot(options.checkoutRoot).inputs });
  expect(result.replayWork.groupReferencesAdmitted).toBe(1);
  expect(result.referenceWrites.inserted).toBe(0);
  expect(result.referenceWrites.deleted).toBe(0);
  expectPhasePending(folder);
  const db = createDatabase(result.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(db, options.baseDbPath);
    expect(db.prepare(`SELECT target.name AS name FROM edges e JOIN nodes source ON source.id = e.source
      JOIN nodes target ON target.id = e.target WHERE source.name = 'caller' AND e.kind = 'calls'`).all()).toEqual([{ name: 'target' }]);
  } finally { db.close(); }
});

it('streams the React route append with bounded pending work as unrelated calls grow', async () => {
  const crossFileRefs = `SELECT r.id, r.reference_name, r.status FROM unresolved_refs r
    JOIN nodes n ON n.id = r.from_node_id WHERE n.kind = 'route' AND n.name = '/new' ORDER BY r.id`;
  function orderedPending(folder: string) {
    const post = createDatabase(path.join(folder, '1-post-extract.db'), { readOnly: true }).db;
    try { return post.prepare('SELECT * FROM unresolved_refs ORDER BY id').all(); }
    finally { post.close(); }
  }
  async function exercise(count: number) {
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
    const options = await reactFixture({
      'go.mod': 'module example.com/padding\n\ngo 1.22\n',
      'padding.go': `package padding\nfunc goTarget() {}\nfunc goCaller() {\n${'goTarget()\n'.repeat(count)}}\n`,
      'padding.py': `def python_target():\n    return 1\n\ndef python_caller():\n${'    python_target()\n'.repeat(count)}`,
    });
    const base = createDatabase(options.baseDbPath, { readOnly: true }).db;
    try {
      expect(base.prepare(`SELECT path, sum(population) AS population FROM reference_group
        WHERE path IN ('padding.go', 'padding.py') GROUP BY path ORDER BY path`).all())
        .toEqual([{ path: 'padding.go', population: count }, { path: 'padding.py', population: count }]);
    } finally { base.close(); }
    for (const [file, source] of Object.entries(routeFiles)) fs.writeFileSync(path.join(options.checkoutRoot, file), source);
    const input = { ...options, added: ['routes.tsx', 'router.tsx'], changed: [], deleted: [],
      verificationInputs: snapshot(options.checkoutRoot).inputs, measureReplayWork: true };
    const folder = capturePhases(options.workArea);
    const result = await replayOverlay(input);
    expectPhasePending(folder);
    const raw = createDatabase(path.join(folder, '0-raw.db'), { readOnly: true }).db;
    const post = createDatabase(path.join(folder, '1-post-extract.db'), { readOnly: true }).db;
    try {
      expect(raw.prepare(crossFileRefs).all()).toEqual([]);
      const rawCount = raw.prepare('SELECT count(*) AS population FROM unresolved_refs').get().population;
      expect(post.prepare(crossFileRefs).all())
        .toEqual([{ id: rawCount + 1, reference_name: 'Screen', status: 'pending' }]);
      expect(post.prepare('SELECT count(*) AS population FROM unresolved_refs').get().population).toBe(rawCount + 1);
    } finally {
      raw.close();
      post.close();
    }
    const exactFolder = capturePhases(options.workArea, 'phases-exact');
    const exact = await replayOverlay({ ...input, forceExactReplay: true });
    expect(orderedPending(folder)).toEqual(orderedPending(exactFolder));
    const db = createDatabase(result.stageDbPath, { readOnly: true }).db;
    const oracle = createDatabase(exact.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(db, options.baseDbPath);
      attachBase(oracle, options.baseDbPath);
      expect(db.prepare(`SELECT DISTINCT target.name AS name FROM nodes source JOIN edges e ON e.source = source.id
        JOIN nodes target ON target.id = e.target WHERE source.kind = 'route' AND source.name = '/new'`).all())
        .toContainEqual({ name: 'Screen' });
      for (const [table, omit] of [
        ['nodes', ['rowid', 'updated_at']], ['edges', ['id']], ['unresolved_refs', ['id']],
      ] as const) {
        const fields = db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => String(name))
          .filter(name => !(omit as readonly string[]).includes(name)).join(', ');
        const sql = `SELECT ${fields} FROM ${table} ORDER BY ${fields}`;
        expect(db.prepare(sql).all(), table).toEqual(oracle.prepare(sql).all());
      }
    } finally {
      db.close();
      oracle.close();
    }
    return { result, exact };
  }
  const small = await exercise(12);
  const large = await exercise(132);
  const growth = 240;
  expect(large.result.replayWork.rawReferencePopulation - small.result.replayWork.rawReferencePopulation).toBe(growth);
  expect(large.exact.replayWork.rawReferencesVisited - small.exact.replayWork.rawReferencesVisited)
    .toBeGreaterThanOrEqual(growth);
  for (const field of ['rawReferencesVisited', 'tempReferencesWritten', 'mainReferencesWritten'] as const) {
    expect(large.result.replayWork[field] - small.result.replayWork[field], field).toBeLessThanOrEqual(2);
  }
  expect(large.result.replayWork.groupReferencesAdmitted - small.result.replayWork.groupReferencesAdmitted).toBe(growth);
  expect(large.result.referenceWrites.omitted).toBeGreaterThan(0);
  expect(large.result.referenceWrites.deleted).toBe(0);
}, 60_000);

it('seals framework-generated reference inputs that are absent from raw extraction', async () => {
  const { baseDbPath } = await reactFixture(routeFiles);
  const db = createDatabase(baseDbPath, { readOnly: true }).db;
  try {
    const owner = db.prepare("SELECT id FROM nodes WHERE kind = 'route' AND name = '/new'").get()?.id;
    expect(owner).toBeTypeOf('string');
    expect(db.prepare('SELECT id FROM raw_unresolved_refs WHERE from_node_id = ?').all(owner)).toEqual([]);
    expect(db.prepare(`SELECT r.reference_name AS name, r.reference_kind AS kind, r.status, p.outcome
      FROM resolution_post_extract_refs r JOIN resolution_reference_producers p ON p.raw_id = r.id
      WHERE r.from_node_id = ? ORDER BY r.id`).all(owner))
      .toEqual([{ name: 'Screen', kind: 'references', status: 'pending', outcome: 'resolved' }]);
    expect(db.prepare("SELECT id FROM resolution_post_extract_refs WHERE reference_name = 'target'").all()).toEqual([]);
  } finally { db.close(); }
});
