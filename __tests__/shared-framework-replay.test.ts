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

function capturePhases(workArea: string): string {
  const folder = path.join(workArea, 'phases');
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

it('switches to physical pending refs before React creates cross-file route refs', async () => {
  const options = await reactFixture();
  for (const [file, source] of Object.entries(routeFiles)) fs.writeFileSync(path.join(options.checkoutRoot, file), source);
  const folder = capturePhases(options.workArea);
  const result = await replayOverlay({ ...options, added: ['routes.tsx', 'router.tsx'], changed: [], deleted: [], verificationInputs: snapshot(options.checkoutRoot).inputs });
  expect(result.replayWork.groupReferencesAdmitted).toBe(0);
  expect(result.referenceWrites.inserted).toBeGreaterThan(0);
  expect(result.referenceWrites.omitted).toBe(0);
  expect(result.referenceWrites.deleted).toBeGreaterThan(0);
  expectPhasePending(folder);
  const raw = createDatabase(path.join(folder, '0-raw.db'), { readOnly: true }).db;
  const post = createDatabase(path.join(folder, '1-post-extract.db'), { readOnly: true }).db;
  try {
    const crossFileRefs = `SELECT r.status FROM unresolved_refs r JOIN nodes n ON n.id = r.from_node_id
      WHERE n.kind = 'route' AND n.name = '/new'`;
    expect(raw.prepare(crossFileRefs).all()).toEqual([]);
    expect(post.prepare(crossFileRefs).all()).toContainEqual({ status: 'pending' });
  } finally {
    raw.close();
    post.close();
  }
  const db = createDatabase(result.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(db, options.baseDbPath);
    expect(db.prepare(`SELECT DISTINCT target.name AS name FROM nodes source JOIN edges e ON e.source = source.id
      JOIN nodes target ON target.id = e.target WHERE source.kind = 'route' AND source.name = '/new'`).all()).toContainEqual({ name: 'Screen' });
  } finally { db.close(); }
});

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
