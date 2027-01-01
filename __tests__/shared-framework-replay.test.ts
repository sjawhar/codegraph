import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { ReferenceResolver } from '../src/resolution';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import * as dependencyStage from '../src/shared/replay-dependency-stage';
import * as referenceBundles from '../src/shared/replay-reference-bundles';
import { PostExtractPartitions } from '../src/resolution/frameworks/post-extract-partitions';



import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
// The earlier tests call the replay driver directly; the keyed-sync tests below spy on it.
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';
import { openSharedIndex, overlayPath } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// b3 closes the post-extract reconcile exit for this shape; the sync then meets the React Router
// link pass, which stays on the keyed route only with c3's D6 change (pass activity from captured
// reads, a scoped re-run of the touched partitions). edit-shape-pending.json lists the same reason
// for this test.
const EXPECTED_RED: ExpectedRedTable = {
  "B1 siblings: stays keyed when 'an edit adds a React route table'": {
    pr: 'c3', reason: /^unproved-synthesis-passes: reactRouterLinkEdges: expected \{/,
  },
  // Cause c's Next.js arms: the exact rebuild seals, and the next edit leaves the keyed route at c3's
  // scoped-synthesis admission gate for the Next.js proxy pass (the rebuilt overlay holds the docs route
  // node that witnesses it). edit-shape-pending.json lists the same exit for both tests, closed by c3.
  "4.3: an exact rebuild of 'a new extraction signature (Next.js)' seals keyed receipts with ordered parity": {
    pr: 'c3',
    reason: /^the next edit after the exact rebuild is not keyed: \{[\s\S]*"nextStep":\{"outcome":\{"kind":"ready"[^{}]*\},"runs":\[\{"route":"fallback","reason":"unproved-synthesis-passes: nextProxyEdges"/,
  },
  "4.3: an exact rebuild of 'a new signature, manifest only' seals keyed receipts with ordered parity": {
    pr: 'c3',
    reason: /^the next edit after the exact rebuild is not keyed: \{[\s\S]*"nextStep":\{"outcome":\{"kind":"ready"[^{}]*\},"runs":\[\{"route":"fallback","reason":"unproved-synthesis-passes: nextProxyEdges"/,
  },
  // P-S (the reviewer's const-alias probe): the rebuild seals and the next edit is keyed, but the next
  // edit's physical edge order differs from a fresh index's: the seed's edge-order seal does not own a
  // synthesized edge. b2 seals the edge order of every exact seed, synthesized edges included
  // (`sealInitialEdgeOrder` in replay-initial-reference-order.ts, agreed with b2 on 2027-01-01).
  "4.3: an exact rebuild of 'a const-alias synthesized base edge' seals keyed receipts with ordered parity": {
    pr: 'b2', reason: /^next: edges against a fresh index \{"published":/,
  },
  // The React route table arms: each rebuild adds raw edges ahead of the base's resolved edges, so exact
  // replay shifts the base edge order (overlay_base_edge_order), over which this seed seals no edge order
  // receipt; the next edit then publishes in physical edge order, as in 'a const-alias synthesized base
  // edge'. b2 seals the edge order over a shifted base order (5cef597e on infra-6812/r9-b2-l8-ps).
  "4.3: an exact rebuild of 'an unchanged React route table' seals keyed receipts with ordered parity": {
    pr: 'b2', reason: /^next: edges against a fresh index \{"published":/,
  },
  // The exact rebuild's seed seals only a framework suffix equal to the base's (b2's matchBaseFrameworkSuffix);
  // b3 seals a changed one (task-suffixseal.md).
  "4.3: an exact rebuild of 'a React route table gains a route' seals keyed receipts with ordered parity": {
    pr: 'b3', reason: /^the exact rebuild published no keyed receipts: \{[\s\S]*"recordedReason":"unsealed-exact-appended-references"/,
  },
  "4.3: an exact rebuild of 'a React route table loses a route' seals keyed receipts with ordered parity": {
    pr: 'b3', reason: /^the exact rebuild published no keyed receipts: \{[\s\S]*"recordedReason":"unsealed-exact-appended-references"/,
  },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const temporary: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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

function orderedPayload(db: SqliteDatabase, table: 'edges' | 'unresolved_refs') {
  const order = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
  const schema = db.prepare('SELECT 1 FROM temp.sqlite_schema WHERE name = ?').get(order) ? 'temp'
    : db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(order) ? 'main' : undefined;
  const join = schema ? `LEFT JOIN ${schema}.${order} o ON o.id = r.id` : '';
  const position = schema ? 'o.ordinal' : 'abs(r.id)';
  return db.prepare(`SELECT r.*, ${position} AS ordinal FROM ${table} r ${join} ORDER BY ordinal`).all()
    .map(({ id: _id, ordinal, ...payload }) => {
      expect(ordinal, `${table} order for ${JSON.stringify(payload)}`).toBeTypeOf('number');
      return payload;
    });
}

it.runIf(process.platform === 'linux')('replays sealed React route references through retarget, missed lookup and revert', async () => {
  // This test exercises graph replay through real SQLite. The native search scorer is built in the bundle suite.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-framework-suffix-'));
  temporary.push(workArea);
  const root = path.join(workArea, 'checkout');
  const store = path.join(workArea, 'store');
  const config = path.join(workArea, 'config');
  const repo = 'github.com/example/framework-suffix';
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  const write = (file: string, source: string) => fs.writeFileSync(path.join(root, file), source);
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write('package.json', '{"dependencies":{"react":"^19.0.0"}}');
  // Splat routes have ordinary component references but are outside Router callback navigation.
  const originalRoutes = routeFiles['routes.tsx'].replace('/new', '/new/*');
  write('routes.tsx', originalRoutes);
  write('router.tsx', routeFiles['router.tsx']);
  write('screens.tsx', 'export function Placeholder() { return null; }\n');
  write('stable.tsx', `function Stable() { return null; }
export const stable = [{ path: '/stable/*', Component: Stable }];
`);
  write('stable-router.tsx', routeFiles['router.tsx'].replace("import { routes } from './routes';", "import { stable as routes } from './stable';"));
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  const initial = openSharedIndex(checkout).connection!;
  try {
    const db = initial.getDb();
    expect(db.prepare(`SELECT r.reference_name AS name FROM base.resolution_post_extract_refs r
      JOIN base.nodes n ON n.id = r.from_node_id WHERE n.kind = 'route' AND n.name = '/new/*'`).all()).toEqual([{ name: 'Screen' }]);
  } finally { initial.close(); }

  const original = replay.replayOverlay;
  const outcomes: replay.OverlayReplay[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    outcomes.push(result);
    return result;
  });
  const checkpointNames = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
  const routeRefs = (db: SqliteDatabase) => orderedPayload(db, 'unresolved_refs').filter(ref =>
    String(ref.from_node_id).startsWith('route:') && String(ref.from_node_id).includes(':table:'));
  const routeNodes = (db: SqliteDatabase) => db.prepare(`SELECT * FROM nodes WHERE kind = 'route' ORDER BY id`).all()
    .map(({ updated_at: _updated, ...node }) => node);
  const routeTargets = (db: SqliteDatabase) => db.prepare(`SELECT s.name AS route, t.name AS target,
    json_extract(e.metadata, '$.layout') AS layout
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.kind = 'route' AND e.kind = 'references' ORDER BY s.name, t.name`).all();
  const edited = originalRoutes.replace('Component: Screen', 'Component: NextScreen');
  const competing = `function Screen() { return null; }
export const routes = [{ Component: Screen, children: [{ path: '/new/*', Component: Screen }] }];
`;
  for (const step of [
    { label: 'retarget', file: 'routes.tsx', source: edited, reference: 'NextScreen', target: undefined },
    { label: 'resolve old miss', file: 'screens.tsx', source: 'export function NextScreen() { return null; }\n',
      reference: 'NextScreen', target: 'NextScreen' },
    { label: 'revert', file: 'routes.tsx', source: originalRoutes, reference: 'Screen', target: 'Screen' },
    { label: 'compete', file: 'routes.tsx', source: competing, reference: 'Screen', target: 'Screen', layout: true },
    { label: 'withdraw', file: 'router.tsx', source: routeFiles['router.tsx'].replace('createBrowserRouter(routes)', '[routes]') },
  ]) {
    write(step.file, step.source);
    const actual = capturePhases(workArea, `shared-${step.label}`);
    const priorRuns = outcomes.length;
    expect(await syncShared(checkout)).toBe(generation);
    expect(outcomes).toHaveLength(priorRuns + 1);
    const result = outcomes.at(-1)!;
    const execution = result.replayWork.dependencyExecution;
    expect(execution, `${step.label} ${execution?.reason ?? ''}`).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(execution!.exactAttempts).toBeGreaterThan(0);
    expect(result.publication?.kind).toBe('patched');
    const fresh = capturePhases(workArea, `fresh-${step.label}`);
    const graph = await CodeGraph.init(root);
    try { expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
    finally { graph.close(); }
    const oraclePath = path.join(fresh, 'reopened.db');
    fs.renameSync(getDatabasePath(root), oraclePath);
    for (const [index, checkpoint] of checkpointNames.entries()) {
      const shared = createDatabase(path.join(actual, checkpoint), { readOnly: true }).db;
      const oracle = createDatabase(path.join(fresh, checkpoint), { readOnly: true }).db;
      try {
        for (const table of ['edges', 'unresolved_refs'] as const) {
          expect(orderedPayload(shared, table), `${step.label} ${checkpoint} ${table}`).toEqual(orderedPayload(oracle, table));
        }
        expect(routeNodes(shared), `${step.label} ${checkpoint} routes`).toEqual(routeNodes(oracle));
        const pending = [
          ...(step.reference ? [[step.reference, 'pending']] : []),
          ...(step.layout ? [['layout:Screen', 'pending']] : []),
          ['Stable', 'pending'],
        ];
        expect(routeRefs(shared).map(ref => [ref.reference_name, ref.status])).toEqual(index === 0 ? [] :
          index === 1 ? pending : step.reference && !step.target ? [[step.reference, 'failed']] : []);
      } finally { oracle.close(); shared.close(); }
    }
    const reopened = openSharedIndex(checkout);
    expect(reopened.status).toMatchObject({ state: 'ready', generation });
    const published = reopened.connection!;
    const oracle = createDatabase(oraclePath, { readOnly: true }).db;
    try {
      for (const table of ['edges', 'unresolved_refs'] as const) {
        expect(orderedPayload(published.getDb(), table), `${step.label} reopened ${table}`).toEqual(orderedPayload(oracle, table));
      }
      expect(routeTargets(published.getDb())).toEqual([
        ...(step.target ? [{ route: '/new/*', target: step.target, layout: null }] : []),
        { route: '/stable/*', target: 'Stable', layout: null },
      ]);
      const db = published.getDb();
      expect(db.prepare('SELECT edge_closure FROM main.resolution_dependency_schedule_coverage WHERE version = 1').get())
        .toEqual({ edge_closure: 2 });
      if (step.layout) {
        expect(db.prepare(`SELECT r.reference_name AS name FROM main.resolution_post_extract_refs r
          JOIN main.resolution_edge_attempts a ON a.raw_id = r.id
          WHERE a.source = (SELECT id FROM nodes WHERE kind = 'route' AND name = '/new/*')
            AND a.target = (SELECT id FROM nodes WHERE file_path = 'routes.tsx' AND name = 'Screen')
          ORDER BY r.coordinate`).all()).toEqual([{ name: 'Screen' }, { name: 'layout:Screen' }]);
      }
    } finally { oracle.close(); published.close(); }
    if (step.label === 'retarget') {
      const writer = createDatabase(overlayPath(checkout)).db;
      try {
        expect(() => writer.transaction(() => {
          expect(writer.prepare(`UPDATE main.resolution_post_extract_refs SET reference_name = 'Control'
            WHERE reference_name = 'NextScreen'`).run().changes).toBe(1);
          expect(writer.prepare('SELECT 1 FROM main.resolution_dependency_seal').get()).toBeUndefined();
          throw new Error('rollback the mutation control');
        })()).toThrow('rollback the mutation control');
        expect(writer.prepare('SELECT 1 FROM main.resolution_dependency_seal').get()).toBeDefined();
      } finally { writer.close(); }
    }
  }
}, 60_000);

async function sharedFixture(files: Record<string, string>) {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-framework-siblings-'));
  temporary.push(workArea);
  const root = path.join(workArea, 'checkout');
  const store = path.join(workArea, 'store');
  const config = path.join(workArea, 'config');
  const repo = 'github.com/example/framework-siblings';
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { root, checkout, generation };
}

// The B1 siblings that repair plan 1.3 and 2.1 give to this port (D5): the framework post-extract
// shape checks `changed-post-extract-scope` and `unproved-post-extract-reference-delta` (the
// post-extract reconcile hook) in replay-dependency-patch.ts. Each base holds no post-extract
// reference, so the predecessor proof accepts it and the edit reaches those checks. `route` names a
// route node that the fresh index must hold. The Express mount arm is a parity guard, not a red:
// Express composes a mount onto the mounted file's routes through the rename path, which was already
// keyed, with parity, at b2's head (Job b3-fs-red4-replay). It never reaches the replacement check
// in replay-dependency-stage.ts, which is an invariant now (see the M4 test below).

test.runIf(process.platform === 'linux').each<{
  shape: string; files: Record<string, string>; edit: Record<string, string>; route?: string;
}>([
  {
    shape: 'an edit makes Express detected',
    files: { 'package.json': '{"name":"fixture"}', 'server.ts': 'export function start() { return 1; }\n' },
    edit: { 'routes/api.ts': `import express from 'express';
const router = express.Router();
function list(req, res) { res.send('list'); }
router.get('/list', list);
export default router;
` },
  },
  {
    shape: 'an edit mounts an Express router',
    files: {
      'package.json': '{"name":"fixture"}',
      'server.ts': "import express from 'express';\nimport router from './routes/api';\n\nexport const app = express();\n",
      'routes/api.ts': `import express from 'express';
const router = express.Router();
function list(req, res) { res.send('list'); }
router.get('/list', list);
export default router;
`,
    },
    edit: {
      'server.ts': "import express from 'express';\nimport router from './routes/api';\n\nexport const app = express();\n" +
        "app.use('/api', router);\n",
    },
    route: 'GET /api/list',
  },
  {
    shape: 'an edit adds a React route table',
    files: {
      'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^6.0.0' } }),
      'Home.tsx': 'export default function Home() { return <main>Home</main>; }\n',
      'App.tsx': 'export default function App() { return null; }\n',
    },
    edit: {
      'routes.tsx': "import Home from './Home';\n\nconst routes = [{ path: '/home', element: <Home /> }];\n\nexport default routes;\n",
      'App.tsx': "import { useRoutes } from 'react-router-dom';\nimport routes from './routes';\n\n" +
        'export default function App() {\n  return useRoutes(routes);\n}\n',
    },
  },
])('B1 siblings: stays keyed when $shape', async ({ files, edit, route }) => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const { root, checkout, generation } = await sharedFixture(files);
  const initial = openSharedIndex(checkout).connection!;
  try {
    const db = initial.getDb();
    const table = db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'resolution_post_extract_refs'`).get();
    expect(table ? db.prepare('SELECT count(*) AS n FROM base.resolution_post_extract_refs').get() : { n: 0 }).toEqual({ n: 0 });
  } finally { initial.close(); }
  const original = replay.replayOverlay;
  const outcomes: replay.OverlayReplay[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    outcomes.push(result);
    return result;
  });
  for (const [file, source] of Object.entries(edit)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  expect(await syncShared(checkout)).toBe(generation);
  expect(outcomes).toHaveLength(1);
  const execution = outcomes[0].replayWork.dependencyExecution;
  expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
  expect(outcomes[0].publication?.kind).toBe('patched');
  // The keyed publication equals a fresh index of the same checkout.
  const fresh = await CodeGraph.init(root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { fresh.close(); }
  const oraclePath = path.join(path.dirname(root), 'oracle.db');
  fs.renameSync(getDatabasePath(root), oraclePath);
  const published = openSharedIndex(checkout).connection!;
  const oracle = createDatabase(oraclePath, { readOnly: true }).db;
  try {
    for (const table of ['edges', 'unresolved_refs'] as const) {
      expect(orderedPayload(published.getDb(), table), table).toEqual(orderedPayload(oracle, table));
    }
    const [publishedRoutes, oracleRoutes] = [published.getDb(), oracle].map(db => db.prepare(`SELECT name, qualified_name,
      file_path FROM nodes WHERE kind = 'route' ORDER BY file_path, name, qualified_name`).all() as { name: string }[]);
    if (route) expect(oracleRoutes.map(row => row.name)).toContain(route);
    expect(publishedRoutes, 'route nodes').toEqual(oracleRoutes);
  } finally { oracle.close(); published.close(); }
}, 60_000);

// Review H1 (reviewer probe E, review-report.md "Port 1"): an edit that adds a detected framework
// stays keyed, and the keyed publication equals a fresh index. Arm E: a new routes/api.ts makes
// Express detected, and the unchanged server.ts holds an Express-shaped route that only Express's
// `extract` reads. Arm G isolates the ('framework-set', 'typescript') touch: a new src/App.svelte makes
// Svelte detected, and the unchanged src/store.ts imports `$lib/util`, which only Svelte's `resolve`
// answers (its `resolveLanguages` hold TypeScript; its `extract` reads .svelte files only, so no file
// is re-extracted for it). The arm turns off the SvelteKit synthesis passes, whose exit for a new
// .svelte file is c3's, in both the sync and the fresh index. E0 and G0 are controls: the framework
// is detected at base and the same kind of edit changes no framework set.
const frameworkSetServer = `const app = { get(path: string, handler: unknown) { return handler; } };
function authenticate() { return true; }
function health() { return authenticate(); }
app.get('/health', health);
export { app };
`;
const frameworkSetRoutes = `import express from 'express';
const router = express.Router();
function list(req, res) { res.send('list'); }
router.get('/list', list);
export default router;
`;
const frameworkSetStore = {
  'src/store.ts': "import { helper } from '$lib/util';\n\nexport function counter() {\n  return helper(1);\n}\n",
  'src/lib/util.ts': 'export function helper(value: number) {\n  return value;\n}\n',
};
const frameworkSetSvelte = '<script>\n  let label = "app";\n</script>\n\n<p>{label}</p>\n';
const SVELTEKIT_PASSES = ['svelteKitEdges', 'svelteKitPageEdges', 'svelteKitLinkEdges'] as const;
const fileFacts = (db: SqliteDatabase, file: string) => ({

  nodes: db.prepare('SELECT kind, name, qualified_name FROM nodes WHERE file_path = ? ORDER BY id').all(file),
  edges: db.prepare(`SELECT s.name AS source, t.name AS target, e.kind AS kind FROM edges e JOIN nodes s ON s.id = e.source
    JOIN nodes t ON t.id = e.target WHERE s.file_path = ? ORDER BY s.name, t.name, e.kind`).all(file),
  refs: db.prepare(`SELECT reference_name AS name, reference_kind AS kind, status FROM unresolved_refs
    WHERE file_path = ? ORDER BY reference_name, reference_kind`).all(file),
});
test.runIf(process.platform === 'linux').each<{
  arm: string; files: Record<string, string>; edit: Record<string, string>; probe: string; setChanges: boolean;
  disabledPasses?: readonly string[];
}>([
  { arm: 'E: an edit makes Express detected', probe: 'server.ts', setChanges: true,
    files: { 'package.json': '{"name":"fixture"}', 'server.ts': frameworkSetServer },
    edit: { 'routes/api.ts': frameworkSetRoutes } },
  { arm: 'E0: Express is detected at base', probe: 'server.ts', setChanges: false,
    files: { 'package.json': '{"name":"fixture","dependencies":{"express":"^4.0.0"}}', 'server.ts': frameworkSetServer },
    edit: { 'routes/api.ts': frameworkSetRoutes } },
  { arm: 'G: a new .svelte file makes Svelte detected', probe: 'src/store.ts', setChanges: true,
    disabledPasses: SVELTEKIT_PASSES, files: { 'package.json': '{"name":"fixture"}', ...frameworkSetStore },
    edit: { 'src/App.svelte': frameworkSetSvelte } },
  { arm: 'G0: Svelte is detected at base', probe: 'src/store.ts', setChanges: false,
    disabledPasses: SVELTEKIT_PASSES,
    files: { 'package.json': '{"name":"fixture"}', ...frameworkSetStore, 'src/App.svelte': frameworkSetSvelte },
    edit: { 'src/Other.svelte': frameworkSetSvelte } },
])('H1: $arm stays keyed and equals a fresh index', async ({ files, edit, probe, setChanges, disabledPasses }) => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  for (const name of disabledPasses ?? []) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    onTestFinished(() => { pass.gate = gate; });
  }
  const { root, checkout, generation } = await sharedFixture(files);
  const initial = openSharedIndex(checkout).connection!;
  let base: unknown;
  try { base = fileFacts(initial.getDb(), probe); } finally { initial.close(); }
  const original = replay.replayOverlay;
  const outcomes: replay.OverlayReplay[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    outcomes.push(result);
    return result;
  });
  for (const [file, source] of Object.entries(edit)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  expect(await syncShared(checkout)).toBe(generation);
  expect(outcomes).toHaveLength(1);
  const execution = outcomes[0].replayWork.dependencyExecution;
  expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
  expect(outcomes[0].publication?.kind).toBe('patched');
  const fresh = await CodeGraph.init(root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { fresh.close(); }
  const oraclePath = path.join(path.dirname(root), 'oracle.db');
  fs.renameSync(getDatabasePath(root), oraclePath);
  const published = openSharedIndex(checkout).connection!;
  const oracle = createDatabase(oraclePath, { readOnly: true }).db;
  try {
    const trace = JSON.stringify({ base, published: fileFacts(published.getDb(), probe), oracle: fileFacts(oracle, probe) });
    // The arm can show the defect only if a fresh index reads the unchanged file differently after
    // the edit; a control's file reads the same.
    expect(JSON.stringify(fileFacts(oracle, probe)) !== JSON.stringify(base), `probe file changes: ${trace}`).toBe(setChanges);
    const nodeRows = (db: SqliteDatabase) => db.prepare('SELECT id, kind, name, qualified_name, file_path FROM nodes ORDER BY id').all();
    expect(nodeRows(published.getDb()), `nodes ${trace}`).toEqual(nodeRows(oracle));
    for (const table of ['edges', 'unresolved_refs'] as const) {
      expect(orderedPayload(published.getDb(), table), `${table} ${trace}`).toEqual(orderedPayload(oracle, table));
    }
  } finally { oracle.close(); published.close(); }
}, 60_000);

// Review M2: a sealed framework reference table without one of its seal triggers is damage, as a
// prior overlay without a dependency guard is (`damaged-prior-dependency-guard`). The next sync
// rebuilds as IncompatibleOrDamaged, and the edit after the rebuild is keyed again. A keyed overlay
// writes that table only when an edit changes the React route table's references, and such a TS edit
// leaves the keyed route until c3 (the link pass); so the test gives the overlay the base's table (its
// DDL and indexes) and two of the three seal triggers a keyed publication creates on it.
test.runIf(process.platform === 'linux')('M2: a prior overlay missing a framework reference seal trigger rebuilds as damaged', async () => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const { root, checkout, generation } = await sharedFixture({
    'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^6.0.0' } }),
    'src/Home.tsx': 'export default function Home() { return <main>Home</main>; }\n',
    'src/routes.tsx': "import Home from './Home';\n\nconst routes = [{ path: '/home', element: <Home /> }];\n\nexport default routes;\n",
    'src/App.tsx': "import { useRoutes } from 'react-router-dom';\nimport routes from './routes';\n\n" +
      'export default function App() {\n  return useRoutes(routes);\n}\n',
    'provider.py': 'def action():\n    return 1\n',
  });
  const original = replay.replayOverlay;
  const outcomes: replay.OverlayReplay[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    outcomes.push(result);
    return result;
  });
  const edit = async (source: string) => {
    fs.writeFileSync(path.join(root, 'provider.py'), source);
    expect(await syncShared(checkout)).toBe(generation);
    const execution = outcomes.at(-1)?.replayWork.dependencyExecution;
    return { route: execution?.route, reason: execution?.reason };
  };
  expect(await edit('def action():\n    return 2\n')).toEqual({ route: 'keyed', reason: undefined });
  const triggers = ['delete', 'insert', 'update'].map(operation => `dependency_resolution_post_extract_refs_${operation}`);
  const shared = openSharedIndex(checkout).connection!;
  let schema: { type: string; name: string; sql: string }[];
  try {
    schema = shared.getDb().prepare(`SELECT type, name, sql FROM base.sqlite_schema WHERE tbl_name = 'resolution_post_extract_refs'
      AND sql IS NOT NULL ORDER BY type <> 'table', name`).all() as typeof schema;

  } finally { shared.close(); }
  // Copy the table and its indexes. (The base seals the table through its postings; the seal
  // triggers are the overlay's, replay-dependency-publication.ts.)
  schema = schema.filter(row => row.type !== 'trigger');
  expect(schema.map(row => row.type)).toContain('table');
  const filename = overlayPath(checkout);
  const mode = fs.statSync(filename).mode & 0o777;
  fs.chmodSync(filename, mode | 0o200);
  try {
    const db = createDatabase(filename).db;
    try {
      expect(db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE name = 'resolution_post_extract_refs'`).get()).toBeUndefined();
      for (const row of schema) db.exec(row.sql);
      // The publication's seal triggers, without the delete trigger.
      for (const name of triggers.slice(1)) {
        db.exec(`CREATE TRIGGER main.${name} AFTER ${name.slice(name.lastIndexOf('_') + 1).toUpperCase()}
          ON resolution_post_extract_refs BEGIN DELETE FROM resolution_dependency_seal; END`);
      }
    } finally { db.close(); }
  } finally { fs.chmodSync(filename, mode); }

  expect(await edit('def action():\n    return 3\n')).toEqual({ route: 'fallback', reason: 'damaged-prior-framework-reference-guard' });
  expect(await edit('def action():\n    return 4\n')).toEqual({ route: 'keyed', reason: undefined });
}, 120_000);

// Review M4: the post-extract writers that reach renamePostExtractNode are rename passes, so a
// returned node with no current row, or with another field changed, is a defect of the writer and
// throws; it is not an edit shape. The seam shifts one column of each renamed node on the Express
// mount shape (which takes the rename path) and expects the sync to fail with that defect.
test.runIf(process.platform === 'linux')('M4: a post-extract rename that changes more than a name is a defect, not an edit shape', async () => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const router = `import express from 'express';
const router = express.Router();
function list(req, res) { res.send('list'); }
router.get('/list', list);
export default router;
`;
  const server = "import express from 'express';\nimport router from './routes/api';\n\nexport const app = express();\n";
  const { root, checkout } = await sharedFixture({ 'package.json': '{"name":"fixture"}', 'server.ts': server, 'routes/api.ts': router });
  const install = dependencyStage.installDependencyStage;
  let renamed = 0;
  vi.spyOn(dependencyStage, 'installDependencyStage').mockImplementation((...args) => {
    const stage = install(...args);
    const rename = stage.renamePostExtractNode;
    return { ...stage, renamePostExtractNode(node) {
      renamed++;
      rename({ ...node, startColumn: (node.startColumn ?? 0) + 1 });
    } };
  });
  fs.writeFileSync(path.join(root, 'server.ts'), `${server}app.use('/api', router);\n`);
  await expect(syncShared(checkout)).rejects.toThrow(/Post-extract rename of node .* changed more than its name/);
  expect(renamed).toBeGreaterThan(0);
}, 60_000);

// Review M3: the checks the port added on the framework reference delta read this sync's own pass
// output, so a wrong delta is a defect (invariant), not an edit shape. The seam gives the React
// route table pass's first appended reference another kind on the B1 "adds a React route table"
// shape (the reconcile runs in post-extract, before the c3 link-pass exit) and expects the defect.
test.runIf(process.platform === 'linux')('M3: a framework reference delta of another kind is a defect, not an edit shape', async () => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const { root, checkout } = await sharedFixture({
    'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^6.0.0' } }),
    'Home.tsx': 'export default function Home() { return <main>Home</main>; }\n',
    'App.tsx': 'export default function App() { return null; }\n',
  });
  const install = referenceBundles.installFrameworkReferenceStage;
  let reconciled = 0;
  vi.spyOn(referenceBundles, 'installFrameworkReferenceStage').mockImplementation((...args) => {
    const stage = install(...args);
    return { ...stage, reconcile(changes, batchSize) {
      if (changes.appended.length) {
        reconciled++;
        changes.appended[0] = { ...changes.appended[0], referenceKind: 'calls' };
      }
      stage.reconcile(changes, batchSize);
    } };
  });
  fs.writeFileSync(path.join(root, 'routes.tsx'),
    "import Home from './Home';\n\nconst routes = [{ path: '/home', element: <Home /> }];\n\nexport default routes;\n");
  fs.writeFileSync(path.join(root, 'App.tsx'), "import { useRoutes } from 'react-router-dom';\nimport routes from './routes';\n\n" +
    'export default function App() {\n  return useRoutes(routes);\n}\n');
  await expect(syncShared(checkout)).rejects.toThrow(/Invalid inserted framework reference at /)
;
  expect(reconciled).toBe(1);
}, 60_000);

// Review M6: the Angular route prefixes and the ASP.NET inherited templates give the same answer
// whichever file asks first, so a keyed edit to one routes file or controller reconciles that file
// and the files mounted below it, not every file of its component. The counter is the set of route
// partitions the pass evaluates in the keyed sync; the published graph must equal a fresh index.
const angularRoutes = (component: string, child: string) => `import { Routes } from '@angular/router';
import { ${component} } from './${child}.component';

export const routes: Routes = [
  { path: 'list', component: ${component} },
];
`;
test.runIf(process.platform === 'linux').each<{
  arm: string; pass: string; route: RegExp; files: Record<string, string>; edit: Record<string, string>; reconciled: string[];
  disabledPasses?: readonly string[];
}>([
  { arm: 'Angular: an edit to one lazy routes file', pass: 'angular-router', route: /\.ts$/, reconciled: ['src/app/a/a.routes.ts'],
    files: {
      'package.json': JSON.stringify({ dependencies: { '@angular/core': '^17.0.0', '@angular/router': '^17.0.0' } }),
      'src/app/app.routes.ts': `import { Routes } from '@angular/router';
import { HomeComponent } from './home.component';

export const routes: Routes = [
  { path: 'home', component: HomeComponent },
  { path: 'a', loadChildren: () => import('./a/a.routes') },
  { path: 'b', loadChildren: () => import('./b/b.routes') },
];
`,
      'src/app/home.component.ts': 'export class HomeComponent {}\n',
      'src/app/a/a.routes.ts': angularRoutes('AListComponent', 'a-list'),
      'src/app/a/a-list.component.ts': 'export class AListComponent {}\n',
      'src/app/b/b.routes.ts': angularRoutes('BListComponent', 'b-list'),
      'src/app/b/b-list.component.ts': 'export class BListComponent {}\n',
    },
    edit: { 'src/app/a/a.routes.ts': `${angularRoutes('AListComponent', 'a-list')}export const A_ROUTES = routes.length;\n` } },
  // The MediatR synthesis pass exits the keyed route for a C# edit (c3's class); the arm turns it off
  // in the sync and in the fresh index.
  { arm: 'ASP.NET: an edit to one controller of a shared base', pass: 'aspnet', route: /\.cs$/,
    reconciled: ['Controllers/UsersController.cs'], disabledPasses: ['mediatrEdges'],
    files: {
      'Program.cs': 'var builder = WebApplication.CreateBuilder(args);\nvar app = builder.Build();\napp.MapControllers();\napp.Run();\n',
      'Controllers/BaseApiController.cs': `using Microsoft.AspNetCore.Mvc;

namespace Api.Controllers;

[ApiController]
[Route("api/[controller]")]
public abstract class BaseApiController : ControllerBase
{
}
`,
      'Controllers/UsersController.cs': `using Microsoft.AspNetCore.Mvc;

namespace Api.Controllers;

public class UsersController : BaseApiController
{
    [HttpGet]
    public IActionResult List() { return Ok(1); }
}
`,
      'Controllers/OrdersController.cs': `using Microsoft.AspNetCore.Mvc;

namespace Api.Controllers;

public class OrdersController : BaseApiController
{
    [HttpGet]
    public IActionResult List() { return Ok(2); }
}
`,
    },
    edit: { 'Controllers/UsersController.cs': `using Microsoft.AspNetCore.Mvc;

namespace Api.Controllers;

public class UsersController : BaseApiController
{
    [HttpGet]
    public IActionResult List() { return Ok(3); }
}
` } },
])('M6: $arm reconciles that file alone and equals a fresh index', async ({ pass, route, files, edit, reconciled, disabledPasses }) => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  for (const name of disabledPasses ?? []) {
    const synthesis = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!synthesis) throw new Error(`No synthesis pass named ${name}`);
    const gate = synthesis.gate;
    synthesis.gate = () => false;
    onTestFinished(() => { synthesis.gate = gate; });
  }

  const { root, checkout, generation } = await sharedFixture(files);
  const initial = openSharedIndex(checkout).connection!;
  try {
    // The fixture holds the routes the pass names (the counter counts nothing without them).
    expect(initial.getDb().prepare(`SELECT count(*) AS n FROM nodes WHERE kind = 'route'`).get()).not.toEqual({ n: 0 });
  } finally { initial.close(); }
  const original = replay.replayOverlay;
  const outcomes: replay.OverlayReplay[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    outcomes.push(result);
    return result;
  });
  for (const [file, source] of Object.entries(edit)) fs.writeFileSync(path.join(root, file), source);
  const evaluated = new Set<string>();
  const evaluate = PostExtractPartitions.prototype.evaluate;
  const counter = vi.spyOn(PostExtractPartitions.prototype, 'evaluate').mockImplementation(function (
    this: PostExtractPartitions, partition: string, ...rest: unknown[]) {
    if (this.pass === pass && route.test(partition) && !partition.includes('\0')) evaluated.add(partition);
    return (evaluate as (...args: unknown[]) => unknown).call(this, partition, ...rest);
  } as typeof evaluate);
  try { expect(await syncShared(checkout)).toBe(generation); } finally { counter.mockRestore(); }
  expect(outcomes).toHaveLength(1);
  const execution = outcomes[0].replayWork.dependencyExecution;
  expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
  expect([...evaluated].sort()).toEqual(reconciled);
  const fresh = await CodeGraph.init(root);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { fresh.close(); }
  const oraclePath = path.join(path.dirname(root), 'oracle.db');
  fs.renameSync(getDatabasePath(root), oraclePath);
  const published = openSharedIndex(checkout).connection!;
  const oracle = createDatabase(oraclePath, { readOnly: true }).db;
  try {
    const nodeRows = (db: SqliteDatabase) => db.prepare('SELECT id, kind, name, qualified_name, file_path FROM nodes ORDER BY id').all();
    expect(nodeRows(published.getDb())).toEqual(nodeRows(oracle));
    for (const table of ['edges', 'unresolved_refs'] as const) {
      expect(orderedPayload(published.getDb(), table), table).toEqual(orderedPayload(oracle, table));
    }
  } finally { oracle.close(); published.close(); }
}, 120_000);

// Repair plan 4.3 (D2, ruling 191 item 4): a legitimate rebuild seals keyed receipts, so an exact
// rebuild that a sync publishes is a keyed predecessor, and the edit after it equals a fresh index,
// edges and references in their logical order. Each arm makes one keyed edit (an overlay with a
// delta), one edit that the sync rebuilds through exact replay with that overlay as its prior
// (forceExactReplay, as b2's exact-rebuild seal rows take it, so the arm does not depend on which
// exit sends an edit there), then an edit that keyed replay settles from the rebuilt overlay, and an
// unchanged sync. `probe` is a file whose facts the rebuilt edit changes in a fresh index: the arm
// sees a rebuild that kept the base's view only if they change.
const SEALED_RECEIPTS = ['overlay_reference_order_receipt', 'resolution_dependency_schedule_coverage', 'resolution_dependency_seal'];
const nextjsSite = {
  'web/package.json': '{"name":"web","dependencies":{"next":"14.0.0"}}', 'web/index.ts': 'export const web = 1;\n',
  'docs/package.json': '{"name":"docs"}', 'docs/app/api/ping/route.ts': 'export async function GET() { return 1; }\n',
  'other.ts': 'export function other(): number { return 1; }\n',
};
const plainSetupPy = "from setuptools import setup\nsetup(name='app')\n";
const docsInNext = { 'docs/package.json': '{"name":"docs","dependencies":{"next":"14.0.0"}}' };
// The React route table rows of shared-exact-rebuild-seal.test.ts. React appends each route's component
// reference after extraction (the framework suffix, resolution_post_extract_refs).
const reactTable = (...pages: string[]) => pages.map(page => `import ${page} from './${page}';\n`).join('') +
  `\nconst routes = [${pages.map(page => `{ path: '/${page.toLowerCase()}', element: <${page} /> }`).join(', ')}];\n\nexport default routes;\n`;
const reactSite = (...pages: string[]) => ({
  'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^6.0.0' } }),
  'src/Home.tsx': 'export default function Home() { return <main>Home</main>; }\n',
  'src/About.tsx': 'export default function About() { return <main>About</main>; }\n',
  'src/routes.tsx': reactTable(...pages),
  'src/App.tsx': "import { useRoutes } from 'react-router-dom';\nimport routes from './routes';\n\n" +
    'export default function App() {\n  return useRoutes(routes);\n}\n',
  'other.ts': 'export function other(): number { return 1; }\n',
});
// c3 makes the React Router link pass keyed (its scoped-synthesis admission gate); until then every keyed
// edit of a checkout with a React route table leaves at that gate. These arms turn the pass off, in the
// base build, every sync and the fresh index alike, so they show b3's own seal.
const REACT_LINK_PASS_OFF = ['reactRouterLinkEdges'] as const;
/** A file's nodes, its edges with each target's file, and its references. */
const probeFacts = (db: SqliteDatabase, file: string) => ({
  nodes: db.prepare('SELECT kind, name, qualified_name FROM nodes WHERE file_path = ? ORDER BY id').all(file),
  edges: db.prepare(`SELECT s.name AS source, t.name AS target, t.file_path AS targetFile, e.kind AS kind FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE s.file_path = ? ORDER BY 1, 2, 3, 4`).all(file),
  refs: db.prepare(`SELECT reference_name AS name, reference_kind AS kind, status FROM unresolved_refs
    WHERE file_path = ? ORDER BY reference_name, reference_kind`).all(file),
});
test.runIf(process.platform === 'linux').each<{
  arm: string; files: Record<string, string>; keyed: Record<string, string>; rebuilt: Record<string, string>;
  next: Record<string, string>; probe: string; frameworksChange: boolean;
  /** The arm's live input: the rebuilt graph holds an edge of this synthesis pass. */
  synthesizedBy?: string;
  /** Synthesis passes the arm turns off (their gate), for the whole test. */
  disabledPasses?: readonly string[];
}>([
  {
    // No framework or extraction-signature change. The rebuilt overlay holds other.ts and web/index.ts
    // as local files, and the next edit replaces other.ts's contains edge, which a fresh index orders
    // before web/index.ts's. Without an edge order receipt from the rebuild, the keyed successor
    // publishes in physical order and puts the new edge last.
    arm: 'an ordinary edit', frameworksChange: false, probe: 'web/index.ts',
    files: nextjsSite,
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'web/index.ts': 'export const web = 1;\nexport function page(): number { return 1; }\n' },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  // Cause c: an exact rebuild whose framework detection or extraction signatures differ from the
  // base's. The seed must capture under a framework set other than the base's, and a file that the
  // rebuild re-extracts only for a new extraction signature needs its extraction receipt.
  {
    // Django's detection reads setup.py, an indexed source file. Its extract applies to every .py file,
    // so the rebuild re-extracts unchanged files for a new extraction signature, and its resolve answers
    // `Article()` from models/ under a framework set the base did not record. The next edit takes
    // Django out again: keyed replay must take the rebuilt overlay's set as its predecessor's.
    arm: 'a framework set change (Django)', frameworksChange: true, probe: 'app/views.py',
    files: {
      'setup.py': plainSetupPy, 'models/article.py': 'class Article:\n    pass\n', 'lib/article.py': 'class Article:\n    pass\n',
      'app/views.py': 'def show():\n    return Article()\n', 'app/other.py': 'def other():\n    return 1\n',
    },
    keyed: { 'app/other.py': 'def other():\n    return 2\n' },
    rebuilt: { 'setup.py': "from setuptools import setup\nsetup(name='app', install_requires=['django'])\n" },
    next: { 'setup.py': plainSetupPy },
  },
  {
    // Next.js is detected from web/package.json before and after; its extract runs only in an app whose
    // package.json names next (appDependencies). The rebuilt edit names next in docs/package.json, so
    // the unchanged route file's extraction signature changes with the same framework set.
    arm: 'a new extraction signature (Next.js)', frameworksChange: false, probe: 'docs/app/api/ping/route.ts',
    files: nextjsSite,
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: docsInNext,
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    // The same, with the keyed edit reverted in the rebuilt edit: the rebuild's only difference from
    // the base is a file it does not index, so no added or changed source file starts its receipts.
    arm: 'a new signature, manifest only', frameworksChange: false, probe: 'docs/app/api/ping/route.ts',
    files: nextjsSite,
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { ...docsInNext, 'other.ts': nextjsSite['other.ts'] },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    // Review P-S (review-fix1.md section 4): 'an ordinary edit' in a checkout whose base has a synthesized
    // edge. `bridge` aliases `handler` (the fixture of shared-const-alias-synthesis.test.ts), so const-alias
    // synthesis adds bridge -> handler. The exact rebuild runs whole-graph synthesis and must still seal
    // the keyed receipts; the next edit replaces other.ts's contains edge, so it also needs the edge order.
    arm: 'a const-alias synthesized base edge', frameworksChange: false, probe: 'web/index.ts', synthesizedBy: 'const-alias',
    files: { ...nextjsSite, 'target.ts': 'export function handler(): number { return 1; }\n',
      'bridge.ts': "import { handler } from './target';\nexport const bridge = handler;\n" },
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'web/index.ts': 'export const web = 1;\nexport function page(): number { return 1; }\n' },
    next: { 'other.ts': 'export function other(): number { return 3; }\n' },
  },
  {
    // Control for the two arms below: the rebuild leaves the route table alone, so React appends the
    // base's framework suffix again, and b2's seed inherits it (matchBaseFrameworkSuffix).
    arm: 'an unchanged React route table', frameworksChange: false, probe: 'other.ts',
    disabledPasses: REACT_LINK_PASS_OFF, files: reactSite('Home'),
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'other.ts': 'export function other(): number { return 3; }\nexport function more(): number { return 1; }\n' },
    next: { 'other.ts': 'export function other(): number { return 4; }\n' },
  },
  {
    // The rebuild adds a route to the table, so the references React appends differ from the base's
    // framework suffix. The exact rebuild must seal the changed suffix as a keyed edit of the table does:
    // the new references with their coordinates, the base's it no longer appends withdrawn.
    arm: 'a React route table gains a route', frameworksChange: false, probe: 'src/routes.tsx',
    disabledPasses: REACT_LINK_PASS_OFF, files: reactSite('Home'),
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'src/routes.tsx': reactTable('Home', 'About') },
    // The next edit takes the route out again: keyed replay removes the reference the rebuild inserted,
    // which it reads from the rebuilt overlay's suffix at its coordinate.
    next: { 'src/routes.tsx': reactTable('Home') },
  },
  {
    // The same when the rebuild removes a route: the suffix changes by removal.
    arm: 'a React route table loses a route', frameworksChange: false, probe: 'src/routes.tsx',
    disabledPasses: REACT_LINK_PASS_OFF, files: reactSite('Home', 'About'),
    keyed: { 'other.ts': 'export function other(): number { return 2; }\n' },
    rebuilt: { 'src/routes.tsx': reactTable('Home') },
    // The next edit puts the route back: keyed replay inserts its reference at the coordinate of the base
    // reference the rebuild withdrew.
    next: { 'src/routes.tsx': reactTable('Home', 'About') },
  },
])('4.3: an exact rebuild of $arm seals keyed receipts with ordered parity', async ({ files, keyed, rebuilt, next, probe, frameworksChange, synthesizedBy, disabledPasses }) => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  for (const name of disabledPasses ?? []) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    onTestFinished(() => { pass.gate = gate; });
  }
  const { root, checkout } = await sharedFixture(files);
  const original = replay.replayOverlay;
  let exact = false;
  const runs: { route?: string; reason?: string; prior: boolean }[] = [];
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true,
      ...(exact ? { forceExactReplay: true, sparsePublicationFallback: 'edit-shape-exit' } : {}) });
    const execution = result.replayWork.dependencyExecution;
    runs.push({ route: execution?.route, reason: execution?.reason, prior: options.previousOverlayPath !== undefined });
    return result;
  });
  const resolveOne = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  const sync = async (edit: Record<string, string>, force = false) => {
    for (const [file, source] of Object.entries(edit)) fs.writeFileSync(path.join(root, file), source);
    exact = force;
    const from = runs.length;
    const calls = resolveOne.mock.calls.length;
    const outcome = await syncShared(checkout).then(
      published => ({ kind: 'ready', published }),
      (error: unknown) => ({ kind: 'refused', error: error instanceof Error ? error.message : String(error) }));
    return { outcome, runs: runs.slice(from), attempts: resolveOne.mock.calls.length - calls };
  };
  const read = (label: string) => {
    const { connection, status } = openSharedIndex(checkout);
    if (!connection) throw new Error(`${label}: the shared index did not open (${status.state}: ${status.refusal ?? ''})`);
    try {
      const db = connection.getDb();
      const metadata = (schema: string, key: string) =>
        db.prepare(`SELECT value FROM ${schema}.project_metadata WHERE key = ?`).get(key)?.value ?? null;
      return {
        receipts: db.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN (${SEALED_RECEIPTS.map(() => '?').join(', ')})
          ORDER BY name`).all(...SEALED_RECEIPTS).map(row => row.name as string),
        recordedReason: metadata('main', 'overlay_unordered_reason'),
        frameworks: metadata('main', 'resolver_frameworks_at_index'),
        baseFrameworks: metadata('base', 'resolver_frameworks_at_index'),
        probe: probeFacts(db, probe),
        synthesized: synthesizedBy === undefined ? null : db.prepare(`SELECT count(*) AS n FROM edges
          WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END = ?`).get(synthesizedBy).n as number,
      };
    } finally { connection.close(); }
  };
  const parity = async (label: string) => {
    const fresh = path.join(path.dirname(root), `fresh-${label}`);
    git(path.dirname(root), ['clone', '-q', '--no-hardlinks', root, fresh]);
    for (const file of Object.keys({ ...files, ...keyed, ...rebuilt, ...next })) fs.copyFileSync(path.join(root, file), path.join(fresh, file));
    const graph = await CodeGraph.init(fresh);
    try { expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); } finally { graph.close(); }
    const published = openSharedIndex(checkout).connection!;
    const oracle = createDatabase(getDatabasePath(fresh), { readOnly: true }).db;
    try {
      const trace = JSON.stringify({ published: probeFacts(published.getDb(), probe), oracle: probeFacts(oracle, probe) });
      const nodeRows = (db: SqliteDatabase) => db.prepare('SELECT id, kind, name, qualified_name, file_path FROM nodes ORDER BY id').all();
      expect(nodeRows(published.getDb()), `${label}: nodes against a fresh index ${trace}`).toEqual(nodeRows(oracle));
      for (const table of ['edges', 'unresolved_refs'] as const) {
        expect(orderedPayload(published.getDb(), table), `${label}: ${table} against a fresh index ${trace}`)
          .toEqual(orderedPayload(oracle, table));
      }
    } finally { oracle.close(); published.close(); }
  };
  const before = read('base');
  const keyedStep = await sync(keyed);
  const rebuiltStep = await sync(rebuilt, true);
  const evidence = (extra: object = {}) => JSON.stringify({ keyedStep, rebuiltStep, before, ...extra });
  // Live-route control: the rebuild ran exact replay with the established overlay as its prior.
  expect(keyedStep, evidence()).toMatchObject({ outcome: { kind: 'ready' }, runs: [{ route: 'keyed' }] });
  expect(rebuiltStep, `the exact rebuild did not publish: ${evidence()}`)
    .toMatchObject({ outcome: { kind: 'ready' }, runs: [{ prior: true, route: 'fallback', reason: 'edit-shape-exit' }] });
  const sealed = read('rebuilt');
  // The arm's change is the one it names, and the rebuild changed the probe file.
  expect(sealed.frameworks !== sealed.baseFrameworks, `the rebuild's framework set against the base's: ${evidence({ sealed })}`)
    .toBe(frameworksChange);
  expect(JSON.stringify(sealed.probe) !== JSON.stringify(before.probe), `the rebuild changes the probe file: ${evidence({ sealed })}`)
    .toBe(true);
  if (synthesizedBy !== undefined) {
    expect(sealed.synthesized, `the rebuilt graph holds no ${synthesizedBy} edge: ${evidence({ sealed })}`).toBeGreaterThan(0);
  }
  expect({ receipts: sealed.receipts, recordedReason: sealed.recordedReason }, `the exact rebuild published no keyed receipts: ${evidence({ sealed })}`)
    .toEqual({ receipts: SEALED_RECEIPTS, recordedReason: null });
  await parity('rebuilt');
  const nextStep = await sync(next);
  const unchanged = await sync({});
  const record = evidence({ sealed, nextStep, unchanged });
  expect(nextStep, `the next edit after the exact rebuild is not keyed: ${record}`)
    .toMatchObject({ outcome: { kind: 'ready' }, runs: [{ route: 'keyed' }] });
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts }, `the unchanged sync did not keep the overlay: ${record}`)
    .toEqual({ runs: 0, attempts: 0 });
  await parity('next');
}, 180_000);
