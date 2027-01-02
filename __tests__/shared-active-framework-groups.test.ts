import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';
import { fingerprintReferenceProbe, FRAMEWORK_NOOP_VERSION } from '../src/shared/reference-witnesses';

function logical(db: SqliteDatabase) {
  const omitted = { files: ['modified_at', 'indexed_at'], nodes: ['updated_at', 'rowid'], edges: ['id'], unresolved_refs: ['id'] };
  return Object.fromEntries(Object.entries(omitted).map(([table, ignore]) => {
    const fields = db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => String(name))
      .filter(name => !ignore.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${fields} FROM ${table} ORDER BY ${fields}`).all()];
  }));
}

it('groups a proven ordinary call without skipping active Express or React route behavior', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-active-framework-groups-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, text: string) => {
      const absolute = path.join(checkoutRoot, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, text);
    };
    write('package.json', JSON.stringify({ dependencies: { express: '^5.0.0', react: '^19.0.0', 'react-router-dom': '^7.0.0' } }));
    write('plain.ts', 'export function plainCaller() { return stableTarget(); }\n');
    write('stable.ts', 'export function stableTarget() { return 1; }\n');
    write('middleware.ts', 'function logger() {}\nexport function middlewareCaller() { logger(); }\n');
    write('api/routes.ts', `import { Router } from 'express';
const routes = Router();
function item(req, res) { res.send('item'); }
routes.get('/item', item);
export default routes;
`);
    const mount = (prefix: string) => `import express from 'express';
import routes from './routes';
const app = express();
app.use('/${prefix}', routes);
`;
    const router = (destination: string) => `import { createBrowserRouter, useNavigate } from 'react-router-dom';
function First() { return null; }
function Second() { return null; }
export const ui = createBrowserRouter([{ path: '/first', Component: First }, { path: '/second', Component: Second }]);
export function jump() { const navigate = useNavigate(); return navigate('/${destination}'); }
`;
    const table = (label: string) => `function Screen() { return null; }
export const routes = [{ path: '/${label}', Component: Screen }];
`;
    write('api/app.ts', mount('old'));
    write('ui/router.tsx', router('first'));
    write('table-app/routes.tsx', table('table-old'));
    write('table-app/router.tsx', `import { createBrowserRouter } from 'react-router-dom';
function Screen() { return null; }
export const table = createBrowserRouter([{ path: '/table-old', Component: Screen }]);
`);
    const graph = await CodeGraph.init(checkoutRoot);
    try { expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
    finally { graph.close(); }
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const plainCall = `SELECT s.id AS caller, t.id AS callee FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE s.name = 'plainCaller' AND t.name = 'stableTarget' AND e.kind = 'calls'`;
    const navigation = `SELECT t.name AS route, json_extract(e.metadata, '$.framework') AS framework FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE s.name = 'jump' AND e.kind = 'navigates'`;
    const base = createDatabase(baseDbPath).db;
    let original: Record<string, unknown>;
    let witness: Record<string, unknown> | undefined;
    try {
      expect(JSON.parse(base.prepare("SELECT value FROM project_metadata WHERE key = 'resolver_frameworks_at_index'").get().value))
        .toEqual(['express', 'react', 'react-router']);
      expect(base.prepare(navigation).all()).toEqual([{ route: '/first', framework: 'react-router' }]);
      original = base.prepare(plainCall).get();
      expect(original).toBeDefined();
      expect(base.prepare("SELECT name FROM nodes WHERE kind = 'route' AND name IN ('GET /old/item', '/table-old') ORDER BY name").all())
        .toEqual([{ name: '/table-old' }, { name: 'GET /old/item' }]);
      witness = base.prepare(`SELECT probes FROM reference_witness WHERE json_extract(key, '$[0]') = 'plain.ts'
        AND json_extract(key, '$[3]') = 'stableTarget'`).get();
      expect(base.prepare("SELECT path FROM reference_group WHERE path IN ('middleware.ts', 'ui/router.tsx')").all()).toEqual([]);
      expect(base.prepare(`SELECT id FROM nodes WHERE kind = 'route' AND name = '/table-old'`).get()?.id)
        .not.toContain(':table:');
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }

    async function compare(changed: string[], tableMutation: boolean) {
      const options = { workArea, checkoutRoot, baseDbPath, added: [], changed, deleted: [],
        verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true };
      const sparse = await replayOverlay(options);
      const exactReplay = await replayOverlay({ ...options, forceExactReplay: true });
      const fresh = await CodeGraph.init(checkoutRoot);
      try { expect((await fresh.indexAll()).success).toBe(true); }
      finally { fresh.close(); }
      const oraclePath = path.join(workArea, `oracle-${Number(tableMutation)}.db`);
      fs.renameSync(getDatabasePath(checkoutRoot), oraclePath);
      const oracle = createDatabase(oraclePath, { readOnly: true }).db;
      const stage = createDatabase(sparse.stageDbPath, { readOnly: true }).db;
      const exact = createDatabase(exactReplay.stageDbPath, { readOnly: true }).db;
      try {
        attachBase(stage, baseDbPath);
        attachBase(exact, baseDbPath);
        expect(logical(stage)).toEqual(logical(oracle));
        expect(logical(stage)).toEqual(logical(exact));
        expect(stage.prepare(plainCall).all()).toEqual([original]);
        expect(stage.prepare(navigation).all()).toEqual([{ route: '/second', framework: 'react-router' }]);
        expect(stage.prepare(`SELECT name FROM nodes WHERE kind = 'route' AND name IN
          ('GET /old/item', 'GET /new/item', '/table-old', '/table-new') ORDER BY name`).all()).toEqual([
          { name: tableMutation ? '/table-new' : '/table-old' }, { name: 'GET /new/item' },
        ]);
      } finally {
        oracle.close();
        stage.close();
        exact.close();
      }
      return sparse;
    }
    write('api/app.ts', mount('new'));
    write('ui/router.tsx', router('second'));
    const regular = await compare(['api/app.ts', 'ui/router.tsx'], false);
    write('table-app/routes.tsx', table('table-new'));
    write('table-app/router.tsx', `import { createBrowserRouter } from 'react-router-dom';
import { routes } from './routes';
export const table = createBrowserRouter(routes);
`);
    const mutated = await compare(['api/app.ts', 'ui/router.tsx', 'table-app/routes.tsx', 'table-app/router.tsx'], true);
    const mutatedDb = createDatabase(mutated.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(mutatedDb, baseDbPath);
      expect(mutatedDb.prepare(`SELECT id FROM nodes WHERE kind = 'route' AND name = '/table-new'`).get()?.id)
        .toContain(':table:');
    } finally { mutatedDb.close(); }
    expect(regular.replayWork.groupReferencesAdmitted).toBe(1);
    expect(mutated.replayWork.groupReferencesAdmitted).toBe(regular.replayWork.groupReferencesAdmitted);
    expect(mutated.referenceWrites.omitted).toBeGreaterThan(0);
    expect(witness).toBeDefined();
    const dispatched = ['express', 'react', 'react-router'];
    const probes = JSON.parse(String(witness!.probes)) as Array<[string, string]>;
    expect(probes).toContainEqual([JSON.stringify(['frameworkOrder', ['typescript']]), fingerprintReferenceProbe(dispatched)]);
    expect(probes).toContainEqual([JSON.stringify(['frameworkNoopOrder', [FRAMEWORK_NOOP_VERSION, ...dispatched]]), fingerprintReferenceProbe(true)]);
    for (const name of dispatched) {
      expect(probes).toContainEqual([JSON.stringify(['frameworkNoop', [name, 'plain.ts', 'stableTarget']]), fingerprintReferenceProbe(true)]);
    }
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
}, 60_000);
