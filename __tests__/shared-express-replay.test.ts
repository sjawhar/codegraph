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

it.each(['none', 'old', 'new', 'unrelated'] as const)('streams Express mount changes and rejects a touched Go group contact (%s)', async (contact) => {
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
      expect(base.prepare("SELECT population FROM reference_group WHERE path = 'call.go'").get()).toEqual({ population: 1 });
      if (contact !== 'none') {
        // Force the dependency classifier to consult a route in a third file.
        // Go cannot spell the route label as a source identifier; this arm
        // mutates only the reverse dependency, not the resolver or graph.
        expect(base.prepare(`INSERT INTO reference_group_contact VALUES ('name', ?, 'call.go')`)
          .run(`GET /${contact}/item`).changes).toBe(1);
        expect(base.prepare(`INSERT INTO reference_group_contact_range
          SELECT 'name', ?, path, first_raw, last_raw FROM reference_group WHERE path = 'call.go'`)
          .run(`GET /${contact}/item`).changes).toBe(1);
        // The insert invalidates the schedule. This fixture changes only the
        // contact, so restore the marker to exercise sealed group admission.
        expect(base.prepare('INSERT INTO reference_group_schedule VALUES (1)').run().changes).toBe(1);
      }
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }
    write('server.ts', mount('new'));
    const result = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: [], changed: ['server.ts'], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs });
    const db = createDatabase(result.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(db, baseDbPath);
      const routes = "SELECT name FROM nodes WHERE name IN ('GET /old/item', 'GET /new/item')";
      const calls = `SELECT t.name AS name FROM edges e JOIN nodes n ON n.id = e.source JOIN nodes t ON t.id = e.target
        WHERE n.file_path = 'call.go' AND n.name = 'caller' AND e.kind = 'calls'`;
      expect(db.prepare(routes).all()).toEqual([{ name: 'GET /new/item' }]);
      expect(db.prepare(calls).all()).toEqual([{ name: 'target' }]);
      const fresh = await CodeGraph.init(checkoutRoot);
      try {
        expect((await fresh.indexAll()).success).toBe(true);
      } finally { fresh.close(); }
      const oracle = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
      try {
        expect(db.prepare(routes).all()).toEqual(oracle.prepare(routes).all());
        expect(db.prepare(calls).all()).toEqual(oracle.prepare(calls).all());
      } finally { oracle.close(); }
    } finally { db.close(); }
    const touched = contact === 'old' || contact === 'new';
    expect(result.replayWork.groupRejections.contactChanged).toBe(touched ? 1 : 0);
    expect(result.replayWork.groupReferencesAdmitted).toBe(touched ? 0 : 1);
    if (touched) {
      expect(result.referenceReuse.reused).toBeGreaterThan(0);
      expect(result.referenceWrites.omitted).toBeGreaterThan(0);
    }
    expect(result.referenceWrites.deleted).toBe(0);
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});
