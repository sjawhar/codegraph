import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

it('keeps Go references streamed while Express renames routes across files', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-express-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, content: string) => fs.writeFileSync(path.join(checkoutRoot, file), content);
    const mount = (prefix: string) => `import express from 'express';
import routes from './routes';
const app = express();
app.use('/${prefix}', routes);`;
    write('package.json', JSON.stringify({ dependencies: { express: '^5.0.0' } }));
    write('routes.ts', `import { Router } from 'express';
const routes = Router();
function item(req, res) { res.send('item'); }
routes.get('/item', item);
export default routes;`);
    write('server.ts', mount('old'));
    write('go.mod', 'module example.com/isolated\n\ngo 1.22\n');
    write('call.go', 'package isolated\nfunc target() {}\nfunc caller() { target() }\n');
    const graph = await CodeGraph.init(checkoutRoot);
    try {
      expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true);
      expect(graph.getDetectedFrameworks()).toEqual(expect.arrayContaining(['express', 'go']));
    } finally { graph.close(); }
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const base = createDatabase(baseDbPath).db;
    try {
      expect(base.prepare("SELECT name FROM nodes WHERE name = 'GET /old/item'").get()).toEqual({ name: 'GET /old/item' });
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }
    write('server.ts', mount('new'));
    const result = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: [], changed: ['server.ts'], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs });
    const db = createDatabase(result.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(db, baseDbPath);
      expect(db.prepare("SELECT name FROM nodes WHERE name IN ('GET /old/item', 'GET /new/item')").all())
        .toEqual([{ name: 'GET /new/item' }]);
      expect(db.prepare(`SELECT t.name AS name FROM edges e JOIN nodes n ON n.id = e.source JOIN nodes t ON t.id = e.target
        WHERE n.file_path = 'call.go' AND n.name = 'caller' AND e.kind = 'calls'`).all()).toEqual([{ name: 'target' }]);
    } finally { db.close(); }
    expect(result.referenceReuse.reused).toBeGreaterThan(0);
    expect(result.referenceWrites.omitted).toBeGreaterThan(0);
    expect(result.referenceWrites.deleted).toBe(0);
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});
