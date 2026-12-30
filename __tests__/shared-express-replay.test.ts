import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';
import { openSharedIndex } from '../src/shared/store';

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
    const result = await replay.replayOverlay({ workArea, checkoutRoot, baseDbPath, added: [], changed: ['server.ts'], deleted: [],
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

it.runIf(process.platform === 'linux')('replays an Express remount of an unchanged JSX route and keeps its handler', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shared-jsx-mount-'));
  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = 'github.com/example/r9-jsx-mount';
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const mount = (prefix: string) => `import express from 'express';
import router from './routes.jsx';
const app = express();
app.use('/${prefix}', router);
export default app;
`;
  const routes = `import { Route } from 'react-router-dom';
function Item() { return null; }
export default function Items() { return <Route path="/item" element={<Item />} />; }
`;
  const actualReplay = replay.replayOverlay;
  const attempts: replay.OverlayReplay[] = [];
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await actualReplay(options);
    attempts.push(result);
    return result;
  });
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    fs.writeFileSync(path.join(config, 'codegraph/shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    run('init', '-q', '--initial-branch=main');
    run('remote', 'add', 'origin', `https://${repo}.git`);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { express: '^5.0.0' } }));
    fs.writeFileSync(path.join(root, 'routes.jsx'), routes);
    fs.writeFileSync(path.join(root, 'server.ts'), mount('old'));
    run('add', '.');
    run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture');
    run('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('Missing public Express fixture configuration');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    const read = () => {
      const { connection, status } = openSharedIndex(checkout, 'verify');
      try {
        expect(status).toMatchObject({ state: 'ready', generation });
        if (!connection) throw new Error('Missing published Express graph');
        return connection.getDb().prepare(`SELECT r.id, r.name, t.name AS handler, e.kind
          FROM nodes r JOIN edges e ON e.source = r.id JOIN nodes t ON t.id = e.target
          WHERE r.file_path = 'routes.jsx' AND r.kind = 'route' AND e.kind = 'references'`).all();
      } finally { connection?.close(); }
    };
    const old = read();
    expect(old).toEqual([{ id: expect.any(String), name: 'route /old/item', handler: 'Item', kind: 'references' }]);
    for (const prefix of ['new', 'later']) {
      attempts.length = 0;
      fs.writeFileSync(path.join(root, 'server.ts'), mount(prefix));
      expect(await syncShared(checkout)).toBe(generation);
      expect(attempts).toHaveLength(1);
      const execution = attempts[0]?.replayWork.dependencyExecution;
      expect(execution, JSON.stringify(execution)).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(attempts[0]?.publication?.kind).toBe('patched');
      expect(read()).toEqual([{ ...old[0], name: `route /${prefix}/item` }]);
      expect(fs.readFileSync(path.join(root, 'routes.jsx'), 'utf8')).toBe(routes);
    }
    fs.writeFileSync(path.join(root, 'server.ts'), mount('old'));
    expect(await syncShared(checkout)).toBe(generation);
    expect(read()).toEqual(old);
  } finally {
    scorer.mockRestore();
    observe.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
