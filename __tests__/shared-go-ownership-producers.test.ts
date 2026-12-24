import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

const ownership = `SELECT e.source, e.target, e.line, e.col, e.provenance, e.metadata
  FROM edges e WHERE json_extract(e.metadata, '$.synthesizedBy') = 'go-method-contains' ORDER BY e.source, e.target`;

function graphRows(db: SqliteDatabase) {
  const ignored = { files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'], unresolved_refs: ['id'] };
  return Object.fromEntries(Object.entries(ignored).map(([table, exclude]) => {
    const fields = db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => String(name))
      .filter(name => !exclude.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${fields} FROM ${table} ORDER BY ${fields}`).all()];
  }));
}

async function exercise(workArea: string, unrelated: number, frameworks = false) {
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot, { recursive: true });
  execFileSync('git', ['init', '-q', checkoutRoot]);
  const write = (file: string, text: string) => {
    const destination = path.join(checkoutRoot, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, text);
  };
  write('go.mod', 'module example.com/ownership\n\ngo 1.22\n');
  write('dirty/interface.go', 'package dirty\ntype Runner interface { Run() }\ntype OnlyDirty interface { DirtyOnly() }\n');
  write('dirty/method.go', 'package dirty\nfunc (*Worker) Run() {}\nfunc (*Worker) DirtyOnly() {}\n');
  write('dirty/types.go', 'package dirty\ntype Other struct{}\n');
  for (let i = 0; i < unrelated; i++) {
    // Identical receiver names in other packages must not enter the dirty range.
    write(`clean/p${i}/type.go`, `package p${i}\ntype Worker struct{}\n`);
    write(`clean/p${i}/method.go`, `package p${i}\nfunc (*Worker) Run() {}\n`);
  }
  const mount = (prefix: string) => `import express from 'express';
import routes from './routes';
const app = express();
app.use('/${prefix}', routes);
`;
  if (frameworks) {
    write('package.json', JSON.stringify({ dependencies: { express: '^5.0.0', react: '^19.0.0', 'react-router-dom': '^7.0.0' } }));
    write('server/routes.ts', `import { Router } from 'express';
const routes = Router();
function item(req, res) { res.send('item'); }
routes.get('/item', item);
export default routes;
`);
    write('server/mount.ts', mount('old'));
    write('web/router.tsx', `import { createBrowserRouter } from 'react-router-dom';
function Screen() { return null; }
export const page = createBrowserRouter([{ path: '/inline', Component: Screen }]);
`);
  }
  const base = await CodeGraph.init(checkoutRoot);
  try {
    expect((await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true, captureGoOwnership: true })).success).toBe(true);
  } finally { base.close(); }
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const baseDb = createDatabase(baseDbPath).db;
  let method: string;
  let exactProducerPopulation: number;
  try {
    method = baseDb.prepare("SELECT id FROM nodes WHERE file_path = 'dirty/method.go' AND name = 'Run' AND kind = 'method'").get().id;
    exactProducerPopulation = baseDb.prepare("SELECT count(*) AS n FROM nodes WHERE language = 'go' AND kind = 'method'").get().n;
    expect(exactProducerPopulation).toBeGreaterThanOrEqual(unrelated + 2);
    expect(baseDb.prepare(ownership).all()).toHaveLength(unrelated);
    expect(baseDb.prepare('SELECT 1 FROM edges WHERE target = ? AND json_extract(metadata, \'$.synthesizedBy\') = \'go-method-contains\'')
      .get(method)).toBeUndefined();
    if (frameworks) {
      const active = baseDb.prepare("SELECT value FROM project_metadata WHERE key = 'resolver_frameworks_at_index'").get()?.value;
      expect(JSON.parse(String(active))).toEqual(expect.arrayContaining(['express', 'react', 'react-router']));
      expect(baseDb.prepare("SELECT name FROM nodes WHERE name = 'GET /old/item'").get()).toEqual({ name: 'GET /old/item' });
    }
    baseDb.pragma('journal_mode = DELETE');
  } finally { baseDb.close(); }
  write('dirty/types.go', 'package dirty\ntype Other struct{}\ntype Worker struct{}\n');
  if (frameworks) write('server/mount.ts', mount('new'));
  const changed = ['dirty/types.go', ...(frameworks ? ['server/mount.ts'] : [])];
  const verificationInputs = () => snapshot(checkoutRoot).inputs;
  const options = { workArea, checkoutRoot, baseDbPath, changed, added: [], deleted: [], measureReplayWork: true };
  const run = async (name: string, useExact: boolean, proofDb = baseDbPath, updated = changed, added: string[] = []) => {
    const snapshots = path.join(workArea, name);
    fs.mkdirSync(snapshots);
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', snapshots);
    try {
      const result = await replayOverlay({ ...options, changed: updated, added, verificationInputs: verificationInputs(),
        baseDbPath: proofDb, forceExactReplay: useExact, measureGoOwnership: true });
      return { result, snapshots };
    } finally { vi.unstubAllEnvs(); }
  };
  const exact = await run('exact', true);
  const replay = await run('bounded', false);
  const fresh = await CodeGraph.init(checkoutRoot);
  try { expect((await fresh.indexAll()).success).toBe(true); }
  finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
  try {
    for (const arm of [exact, replay]) {
      const stage = createDatabase(arm.result.stageDbPath, { readOnly: true }).db;
      try {
        attachBase(stage, baseDbPath);
        expect(graphRows(stage)).toEqual(graphRows(oracle));
        if (frameworks) {
          expect(stage.prepare("SELECT file_path, name FROM nodes WHERE kind = 'route' AND name IN ('GET /old/item', 'GET /new/item')").all())
            .toEqual([{ file_path: 'server/routes.ts', name: 'GET /new/item' }]);
        }
        expect(stage.prepare("SELECT id FROM nodes WHERE file_path = 'dirty/method.go' AND name = 'Run' AND kind = 'method'").get()?.id).toBe(method);
        expect(stage.prepare(`SELECT n.name AS receiver FROM edges e JOIN nodes n ON n.id = e.source WHERE e.target = ?
          AND json_extract(e.metadata, '$.synthesizedBy') = 'go-method-contains'`).all(method)).toEqual([{ receiver: 'Worker' }]);
        const runner = stage.prepare(`SELECT s.file_path AS file FROM edges e JOIN nodes s ON s.id=e.source
          JOIN nodes t ON t.id=e.target WHERE e.kind='implements' AND t.file_path='dirty/interface.go' AND t.name='Runner'`).all();
        expect(runner).toHaveLength(Math.min(unrelated + 1, 40));
        expect(runner.filter(({ file }) => file === 'dirty/types.go')).toHaveLength(unrelated < 40 ? 1 : 0);
        expect(stage.prepare(`SELECT s.name AS source, t.name AS target FROM edges e JOIN nodes s ON s.id=e.source
          JOIN nodes t ON t.id=e.target WHERE e.kind='implements' AND s.file_path='dirty/types.go' AND t.name='OnlyDirty'`).all())
          .toEqual([{ source: 'Worker', target: 'OnlyDirty' }]);
      } finally { stage.close(); }
    }
    for (const name of ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db']) {
      const a = createDatabase(path.join(exact.snapshots, name), { readOnly: true }).db;
      const b = createDatabase(path.join(replay.snapshots, name), { readOnly: true }).db;
      try { expect(graphRows(b), name).toEqual(graphRows(a)); }
      finally { a.close(); b.close(); }
    }
    expect(exact.result.goOwnershipWork?.producerVisits).toBe(exactProducerPopulation);
    expect(exact.result.goOwnershipWork?.edgeInsertAttempts).toBe(unrelated + 2);
    expect(replay.result.goOwnershipWork?.producerVisits).toBe(2);
    expect(replay.result.goOwnershipWork?.edgeInsertAttempts).toBe(2);
    expect(replay.result.goOwnershipWork?.mode).toBe('bounded');
    for (const name of ['go-ownership-input.db', 'go-ownership-output.db']) {
      const a = createDatabase(path.join(exact.snapshots, name), { readOnly: true }).db;
      const b = createDatabase(path.join(replay.snapshots, name), { readOnly: true }).db;
      try { expect(graphRows(b), name).toEqual(graphRows(a)); }
      finally { a.close(); b.close(); }
    }
    const incomplete = path.join(workArea, 'incomplete.db');
    fs.copyFileSync(baseDbPath, incomplete);
    const damaged = createDatabase(incomplete).db;
    try {
      expect(damaged.prepare('DELETE FROM go_ownership_producer WHERE method_id = ?').run(method).changes).toBe(1);
    } finally { damaged.close(); }
    const fallback = await run('fallback', false, incomplete);
    expect(fallback.result.goOwnershipWork?.producerVisits).toBe(exactProducerPopulation);
    const stage = createDatabase(fallback.result.stageDbPath, { readOnly: true }).db;
    try { attachBase(stage, incomplete); expect(graphRows(stage)).toEqual(graphRows(oracle)); }
    finally { stage.close(); }
    if (frameworks) {
      fs.renameSync(getDatabasePath(checkoutRoot), path.join(workArea, 'regular-fresh.db'));
      write('web/table.tsx', `function Screen() { return null; }
export const routes = [{ path: '/imported', Component: Screen }];
`);
      write('web/router.tsx', `import { createBrowserRouter } from 'react-router-dom';
import { routes } from './table';
export const page = createBrowserRouter(routes);
`);
      const updated = [...changed, 'web/router.tsx'];
      const imported = await run('imported', false, baseDbPath, updated, ['web/table.tsx']);
      const importedExact = await run('imported-exact', true, baseDbPath, updated, ['web/table.tsx']);
      const graph = await CodeGraph.init(checkoutRoot);
      try { expect((await graph.indexAll()).success).toBe(true); }
      finally { graph.close(); }
      const expected = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
      const overlay = createDatabase(imported.result.stageDbPath, { readOnly: true }).db;
      try {
        attachBase(overlay, baseDbPath);
        expect(graphRows(overlay)).toEqual(graphRows(expected));
        expect(overlay.prepare("SELECT id FROM nodes WHERE kind = 'route' AND name = '/imported'").get()?.id).toContain(':table:');
      } finally { overlay.close(); expected.close(); }
      for (const name of ['0-raw.db', '1-post-extract.db', 'go-ownership-input.db', 'go-ownership-output.db', '3-final.db']) {
        const a = createDatabase(path.join(importedExact.snapshots, name), { readOnly: true }).db;
        const b = createDatabase(path.join(imported.snapshots, name), { readOnly: true }).db;
        try { expect(graphRows(b), name).toEqual(graphRows(a)); }
        finally { a.close(); b.close(); }
      }
      expect(imported.result.goOwnershipWork?.mode).toBe('exact');
      expect(imported.result.goOwnershipWork?.producerVisits).toBe(exactProducerPopulation);
      expect(imported.result.referenceWrites.inserted).toBeGreaterThan(0);
    }
  } finally { oracle.close(); }
}

it.each([12, 120])('runs only the dirty Go ownership producer with %i unrelated packages', async (size) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-ownership-'));
  try { await exercise(root, size); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

it('bounds ownership across an audited Express rename but not a React cross-file route mutation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-ownership-frameworks-'));
  try { await exercise(root, 12, true); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);
