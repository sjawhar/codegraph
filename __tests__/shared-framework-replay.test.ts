import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function reactFixture() {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-framework-replay-'));
  temporary.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  fs.writeFileSync(path.join(checkoutRoot, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' } }));
  fs.writeFileSync(path.join(checkoutRoot, 'caller.ts'), `function target() { return 1; }
export function caller() { return target(); }
`);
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

it('streams refs and reuses a plain call when React cross-file hooks make no reference changes', async () => {
  const options = await reactFixture();
  fs.writeFileSync(path.join(options.checkoutRoot, 'extra.ts'), 'export const extra = 2;\n');
  const result = await replayOverlay({ ...options, added: ['extra.ts'], changed: [], deleted: [], verificationInputs: snapshot(options.checkoutRoot).inputs });
  expect(result.referenceReuse.reused).toBeGreaterThan(0);
  expect(result.referenceWrites.omitted).toBeGreaterThan(0);
  expect(result.referenceWrites.deleted).toBe(0);
  const db = createDatabase(result.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(db, options.baseDbPath);
    expect(db.prepare(`SELECT target.name AS name FROM edges e JOIN nodes source ON source.id = e.source
      JOIN nodes target ON target.id = e.target WHERE source.name = 'caller' AND e.kind = 'calls'`).all()).toEqual([{ name: 'target' }]);
  } finally { db.close(); }
});

it('switches to physical pending refs before React creates cross-file route refs', async () => {
  const options = await reactFixture();
  fs.writeFileSync(path.join(options.checkoutRoot, 'routes.tsx'), `function Screen() { return null; }
export const routes = [{ path: '/new', Component: Screen }];
`);
  fs.writeFileSync(path.join(options.checkoutRoot, 'router.tsx'), `import { createBrowserRouter } from 'react-router-dom';
import { routes } from './routes';
export const router = createBrowserRouter(routes);
`);
  const result = await replayOverlay({ ...options, added: ['routes.tsx', 'router.tsx'], changed: [], deleted: [], verificationInputs: snapshot(options.checkoutRoot).inputs });
  expect(result.referenceWrites.omitted).toBe(0);
  expect(result.referenceWrites.deleted).toBeGreaterThan(0);
  const db = createDatabase(result.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(db, options.baseDbPath);
    expect(db.prepare(`SELECT DISTINCT target.name AS name FROM nodes source JOIN edges e ON e.source = source.id
      JOIN nodes target ON target.id = e.target WHERE source.kind = 'route' AND source.name = '/new'`).all()).toContainEqual({ name: 'Screen' });
  } finally { db.close(); }
});
