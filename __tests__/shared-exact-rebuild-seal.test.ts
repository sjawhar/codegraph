/**
 * D2 of the R9 repair plan (INFRA-6812, PR b2; plan 1.3 "the order seed either seals or ends in a
 * typed class", 4.3; review MEDIUM-3): every exact rebuild a sync publishes is a keyed predecessor,
 * or the sync ends in a typed class. Each row drives real shared syncs: one edit on the keyed
 * route, one edit that the sync rebuilds through exact replay (`buildReplayOverlay`), then an edit
 * that no reader of an existing node sees and an unchanged sync. It reads the route the sync
 * reports (`dependencyExecution`), the work (replay runs, `resolveOne` calls) and parity of the
 * published graph with a fresh index of the same tree.
 *
 * The exact rebuild is the route a sync takes after an edit-shape exit (replay.ts `replayOverlay`).
 * Each row takes it by passing `forceExactReplay` to that one sync's `replayOverlay`, so the row
 * does not depend on which exit a later pull request closes. Helpers are copies of those in
 * shared-keyed-predecessor.test.ts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { PostExtractPartitions } from '../src/resolution/frameworks/post-extract-partitions';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_COVERAGE } from '../src/shared/replay-base-schedule';
import * as dependencySchedule from '../src/shared/replay-dependency-schedule';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { DEPENDENCY_POSTINGS, DERIVED_PARTITION_POSTING_KIND } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Families the exact replay seed does not seal yet (planner's eighteenth change log; B2Lead4, 2027-01-01:
// b2 builds the post-extract seed too).
const EXPECTED_RED: ExpectedRedTable = {
  // The exact rebuild seals, and b3's framework-suffix port keeps the post-extract suffix keyed; each keyed
  // edit of a checkout with a React route table then leaves at c3's scoped-synthesis admission gate for the
  // React Router link pass (edit-shape-pending.json lists it for these three tests, closed by c3).
  '4.3 exact rebuild seals keyed receipts: React route table': { pr: 'c3', reason: /^the next edit after the exact rebuild is not keyed: \{"keyed"[\s\S]*"next":\{"outcome":\{"kind":"ready"[^{}]*\},"runs":\[\{"route":\{"route":"fallback","reason":"unproved-synthesis-passes: reactRouterLinkEdges"/ },
  // b2's seed seals an inherited framework suffix only; b3 seals a changed one (B3Lead2, 2027-01-01), and
  // then the next edit meets the same React Router link gate, which c3 closes.
  '4.3 exact rebuild seals keyed receipts: a changed React route table': { pr: 'c3',
    reason: /^the exact rebuild published no keyed receipts: \{"keyed"[\s\S]*"recordedReason":"unsealed-exact-appended-references"/ },
  '4.3 exact rebuild seals keyed receipts: a React route table that loses a route': { pr: 'c3',
    reason: /^the exact rebuild published no keyed receipts: \{"keyed"[\s\S]*"recordedReason":"unsealed-exact-appended-references"/ },
  // Foreign ICU (L7Engines): the rebuild's seed refuses the base's synthesis receipts, which record another ICU,
  // so every later sync rebuilds from the base. Keyed-after-rebuild needs an owner decision (the overlay replaces
  // the base's synthesis receipts, or the receipts stop depending on ICU): B2Lead8 decides which PR closes it.
  'a base built on another ICU: the edit after its rebuild is keyed': { pr: 'b2',
    reason: /^the next edit after the rebuild over a base built on another ICU is not keyed: \{[\s\S]*"next":\{"outcome":\{"kind":"ready"[^{}]*\},"runs":\[\{"route":\{"route":"fallback","reason":"unproved-initial-synthesis-receipt"/ },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const repo = 'github.com/example/exact-rebuild-seal';
const directories: string[] = [];
const KEYED_RECEIPTS = ['overlay_reference_order_receipt', 'resolution_dependency_schedule_coverage', 'resolution_dependency_seal'];

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

function commit(root: string): void {
  git(root, ['add', '-A', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
}

async function fixture(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-exact-rebuild-seal-'));
  directories.push(directory);
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  commit(root);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory };
}

interface DependencyExecution { route: 'keyed' | 'fallback'; reason?: string }

/** One sync: every replay it runs, every exact resolver attempt, and its outcome. `exact` takes the exact rebuild. */
async function observeSync(checkout: SharedCheckout, exact = false) {
  const runs: { route: DependencyExecution | null; prior: boolean }[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true,
      ...(exact ? { forceExactReplay: true, sparsePublicationFallback: 'edit-shape-exit' } : {}) });
    const work: typeof result.replayWork & { dependencyExecution?: DependencyExecution } = result.replayWork;
    runs.push({ route: work.dependencyExecution ?? null, prior: options.previousOverlayPath !== undefined });
    return result;
  });
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  try {
    const outcome = await syncShared(checkout).then(
      generation => ({ kind: 'ready' as const, generation }),
      (error: unknown) => ({ kind: 'refused' as const, error: String(error instanceof Error ? error.message : error) }),
    );
    return { outcome, runs, attempts: resolve.mock.calls.length };
  } finally { resolve.mockRestore(); observed.mockRestore(); }
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

/** The keyed receipts the published overlay holds, and the reason it records for having none. */
function publishedReceipts(checkout: SharedCheckout, generation: string) {
  const published = openPublished(checkout, generation);
  try {
    const db = published.getDb();
    return {
      receipts: db.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN (${KEYED_RECEIPTS.map(() => '?').join(', ')})
        ORDER BY name`).all(...KEYED_RECEIPTS).map(row => row.name as string),
      recordedReason: db.prepare(`SELECT value FROM main.project_metadata WHERE key = 'overlay_unordered_reason'`).get()?.value ?? null,
    };
  } finally { published.close(); }
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !(omit as string[]).includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

/** Parity: the published graph equals a fresh standalone index of a copy of the same working tree. */
async function expectFreshParity(checkout: SharedCheckout, generation: string, directory: string, label: string) {
  const published = openPublished(checkout, generation);
  let actual: ReturnType<typeof graphRows>;
  try { actual = graphRows(published.getDb()); } finally { published.close(); }
  const freshRoot = fs.mkdtempSync(path.join(directory, 'fresh-'));
  fs.rmSync(freshRoot, { recursive: true });
  git(directory, ['clone', '-q', '--no-hardlinks', checkout.root, freshRoot]);
  const tracked = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)))
    .filter(file => !file.split(path.sep).some(part => part === '.git' || part === '.codegraph'));
  const current = new Set(tracked(checkout.root));
  for (const file of tracked(freshRoot)) if (!current.has(file)) fs.rmSync(path.join(freshRoot, file));
  for (const file of current) {
    fs.mkdirSync(path.dirname(path.join(freshRoot, file)), { recursive: true });
    fs.copyFileSync(path.join(checkout.root, file), path.join(freshRoot, file));
  }
  const fresh = await CodeGraph.init(freshRoot);
  try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
  finally { fresh.close(); }
  const oracle = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  let wanted: ReturnType<typeof logicalRows>;
  try {
    expect(actual, `${label}: published graph against a fresh index`).toEqual(graphRows(oracle));
    wanted = logicalRows(oracle, `${label} (fresh)`);
  } finally { oracle.close(); }
  const reread = openPublished(checkout, generation);
  try {
    expect(logicalRows(reread.getDb(), label), `${label}: published edges and references in logical order against a fresh index`)
      .toEqual(wanted);
  } finally { reread.close(); }
}

/**
 * Edges and references in the logical order a reader sees (ruling 136 item 6; the rows check of
 * shared-scoped-sync-matrix.test.ts, L7GapsB 961c9398): a published overlay's order view when it
 * has one, otherwise native ID order (a fresh index, or an overlay published without that order
 * receipt), ties by ID descending. Every ordinal must be an integer above the one before it.
 */
function logicalRows(db: SqliteDatabase, label: string) {
  return Object.fromEntries((['edges', 'unresolved_refs'] as const).map(table => {
    const view = table === 'edges' ? 'logical_edge_order' : 'logical_reference_order';
    const ordered = db.prepare('SELECT 1 FROM temp.sqlite_schema WHERE name = ?').get(view);
    const fields = db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => name as string)
      .filter(name => name !== 'id').map(name => `r.${name}`).join(', ');
    let previous = 0;
    return [table, db.prepare(`SELECT ${ordered ? 'o.ordinal' : 'abs(r.id)'} AS ordinal, ${fields} FROM ${table} r
      ${ordered ? `LEFT JOIN temp.${view} o ON o.id = r.id` : ''} ORDER BY ordinal, r.id DESC`).all().map(({ ordinal, ...row }) => {
      if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal <= previous) {
        throw new Error(`${label}: invalid or repeated ${table} ordinal ${String(ordinal)} after ${previous} (${ordered ? view : 'ID order'}): ${JSON.stringify(row)}`);
      }
      previous = ordinal;
      return row;
    })];
  }));
}

/** A file's new source, or `null` to delete it. */
type Edit = readonly [file: string, source: string | null];
interface Row {
  files: Record<string, string>; keyed: Edit; rebuilt: Edit; next: Edit;
  /** The row's live input: the rebuilt graph holds an edge of this synthesis pass, and the base holds one iff `inBase`. */
  synthesized?: { by: string; inBase: boolean };
  /** The row's live input: the exact rebuild shifted the base edge order (it published `overlay_base_edge_order`). */
  shiftedBase?: true;
}

function apply(root: string, [file, source]: Edit): void {
  if (source === null) fs.rmSync(path.join(root, file));
  else write(root, file, source);
}

const pyGo = {
  'reader.py': 'import provider\n\ndef read():\n    return provider.action()\n', 'provider.py': 'def action():\n    return 1\n',
  'go.mod': 'module example.com/p\n\ngo 1.22\n', 'a.go': 'package p\nfunc a() { b() }\nfunc b() {}\n',
};
const listeners = "import { EventEmitter } from 'events';\nexport const notifications = new EventEmitter();\n" +
  "export function onDraftCreated() {}\nexport function onDraftUpdated() {}\n" +
  "notifications.on('draft-created', onDraftCreated);\nnotifications.on('draft-updated', onDraftUpdated);\n";
const publish = (body: string) => `import { notifications } from './listeners';\n${body}`;
const app = (child: string) => `import React from 'react';\nexport function App() { return <Child />; }\nfunction Child() { return ${child}; }\n`;
const fastapi = (value: number) => 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/")\ndef root():\n' +
  `    return helper()\n\ndef helper():\n    return ${value}\n`;
const fastapiMount = (module: string, prefix: string) => `from fastapi import FastAPI\nfrom .${module} import router\n` +
  `app = FastAPI()\napp.include_router(router, prefix="${prefix}")\n`;
const fastapiRouter = (route: string) => `from fastapi import APIRouter\nrouter = APIRouter()\n\n@router.get("${route}")\ndef read():\n    return 1\n`;
const reactRouteTable = {
  'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-router-dom': '^6.0.0' } }),
  'src/Home.tsx': 'export default function Home() { return <main>Home</main>; }\n',
  'src/routes.tsx': "import Home from './Home';\n\nconst routes = [{ path: '/home', element: <Home /> }];\n\nexport default routes;\n",
  'src/App.tsx': "import { useRoutes } from 'react-router-dom';\nimport routes from './routes';\n\n" +
    'export default function App() {\n  return useRoutes(routes);\n}\n',
};
const reactRoutes = (...pages: string[]) => pages.map(page => `import ${page} from './${page}';\n`).join('') +
  `\nconst routes = [${pages.map(page => `{ path: '/${page.toLowerCase()}', element: <${page} /> }`).join(', ')}];\n\nexport default routes;\n`;
const fastapiMounts = (items: string) => 'from fastapi import FastAPI\nfrom .items import router as items_router\n' +
  `from .orders import router as orders_router\napp = FastAPI()\napp.include_router(items_router, prefix="${items}")\n` +
  'app.include_router(orders_router, prefix="/b")\n';
const subjectFiles = {
  'decoy0.ts': 'export class Decoy0 { draw0(): void {} }\n', 'base0.ts': 'export class Base0 {}\n',
  'subject0.ts': "import { Base0 } from './base0';\nexport class Subject0 extends Base0 {}\n",
  'other.ts': 'export function other(): number { return 1; }\n',
};
// The conformance pass defers `new Subject0().draw0()`: draw0 is on no supertype of Subject0.
const deferredReader = "import { Subject0 } from './subject0';\nexport function cold0() { new Subject0().draw0(); }\n";
const extraTs: Edit = ['extra.ts', 'export function extra(): number { return 1; }\n'];
// `register(this.inherited)`: inherited is on no member of Listener, so the this-member pass resolves it.
const memberFiles = {
  'base.ts': 'export class Base { inherited(): void {} }\n', 'parent.ts': "export { Base } from './base';\n",
  'other.ts': 'export function other(): number { return 1; }\n',
};
const listener = "import { Base } from './parent';\nfunction register(cb: () => void): void {}\n" +
  'export class Listener extends Base { run(): void { register(this.inherited); } }\n';
const ownBase: Edit = ['parent.ts', 'export class Base {}\n'];
const moreTs = 'export function more(): number { return 1; }\n';
const extraPy: Edit = ['extra.py', 'def extra():\n    return 1\n'];

// review-fix1.md section 4 (P-S): the 4.3 probe fixture of B3RevFix1 (branch infra-6812/r9-b3-rev-fix1-probe,
// f19d9bf1), a Next.js site. Its `other.ts` sorts before `web/index.ts`, so an edge the next edit replaces in
// other.ts comes first in a fresh index.
const nextjsSite = {
  'web/package.json': '{"name":"web","dependencies":{"next":"14.0.0"}}', 'web/index.ts': 'export const web = 1;\n',
  'docs/package.json': '{"name":"docs"}', 'docs/app/api/ping/route.ts': 'export async function GET() { return 1; }\n',
  'other.ts': 'export function other(): number { return 1; }\n',
};
const otherTs = (value: number): Edit => ['other.ts', `export function other(): number { return ${value}; }\n`];
// The rebuilt page calls other(), so the exact rebuild resolves a reference (its live-route control counts
// resolver attempts) and the next edit's file holds that reference's target.
const webPage: Edit = ['web/index.ts',
  "import { other } from '../other';\nexport const web = 1;\nexport function page(): number { return other(); }\n"];
// The fixture of shared-const-alias-synthesis.test.ts: `bridge` aliases `handler`, so const-alias synthesis adds
// bridge -> handler when target.ts exports handler.
const constAlias = (target: string) => ({ 'target.ts': target,
  'bridge.ts': "import { handler } from './target';\nexport const bridge = handler;\n" });
const handlerTs = 'export function handler(): number { return 1; }\n';
const spareTs = 'export function spare(): number { return 1; }\n';

const ROWS: Record<string, Row> = {
  'python and go': { files: pyGo, keyed: ['provider.py', 'def action():\n    return 2\n'],
    rebuilt: ['provider.py', 'def action():\n    return 3\n\ndef other():\n    return 4\n'], next: extraPy },
  'callback synthesis (EventEmitter)': {
    files: { 'listeners.ts': listeners, 'publish.ts': publish("export function publish() { notifications.emit('draft-created'); }\n") },
    keyed: ['publish.ts', publish("export function publish() { notifications.emit('draft-updated'); }\n")],
    rebuilt: ['publish.ts', publish("export function publish() { notifications.emit('draft-updated'); }\n" +
      "export function again() { notifications.emit('draft-created'); }\n")],
    next: extraTs },
  // The exact rebuild adds an emit that only its overlay records. The next edit removes it, so keyed
  // replay finds the event's partition only by the seeded derived reads and withdraws the edge only by
  // the seeded proposals: parity after the next edit fails if either receipt is missing.
  'a seeded emit withdrawn (EventEmitter)': {
    files: { 'listeners.ts': listeners, 'publish.ts': publish("export function publish() { notifications.emit('draft-created'); }\n") },
    keyed: ['publish.ts', publish("export function publish() { notifications.emit('draft-updated'); }\n")],
    rebuilt: ['again.ts', publish("export function again() { notifications.emit('draft-created'); }\n")],
    next: ['again.ts', publish('export function again() {}\n')] },
  'JSX synthesis (React)': {
    files: { 'package.json': JSON.stringify({ dependencies: { react: '18.0.0' } }), 'app.tsx': app('null') },
    keyed: ['app.tsx', app('<span />')], rebuilt: ['app.tsx', app('<div />')], next: extraTs },
  'framework post-extract (FastAPI)': {
    files: { 'requirements.txt': 'fastapi\n', 'main.py': fastapi(1) },
    keyed: ['main.py', fastapi(2)], rebuilt: ['main.py', fastapi(3)], next: extraPy },
  // The mount pass records each file's mount targets in its partition. The exact rebuild moves the
  // mount to another router, and the next edit drops it: keyed replay finds the router to re-evaluate
  // through the mount target in the partition the exact rebuild published. With the base's partition
  // it re-evaluates the old router, and the new router's route keeps its prefix (parity fails).
  'a mount prefix (FastAPI)': {
    files: {
      'requirements.txt': 'fastapi\n', 'api/main.py': fastapiMount('items', '/a'),
      'api/items.py': fastapiRouter('/x'), 'api/orders.py': fastapiRouter('/y'),
    },
    keyed: ['api/main.py', fastapiMount('items', '/k')], rebuilt: ['api/main.py', fastapiMount('orders', '/b')],
    next: ['api/main.py', 'from fastapi import FastAPI\napp = FastAPI()\n'] },
  // The route table's node gets its references after extraction: the base build appends them
  // (resolution_post_extract_refs) and exact replay appends them again to the pending set.
  'React route table': {
    files: { ...reactRouteTable, 'other.ts': 'export function other(): number { return 1; }\n' },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['other.ts', 'export function other(): number { return 3; }\n'], next: extraTs },
  // The rebuild adds a route to the table, so the references React appends are not the base's
  // framework suffix. b2's seed seals only an inherited suffix and records this one
  // (unsealed-exact-appended-references); b3's framework-suffix port seals it (B3Lead2, 2027-01-01).
  'a changed React route table': {
    files: { ...reactRouteTable, 'src/About.tsx': 'export default function About() { return <main>About</main>; }\n',
      'other.ts': 'export function other(): number { return 1; }\n' },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['src/routes.tsx', reactRoutes('Home', 'About')], next: extraTs },
  // The rebuild removes a route from the table, so React removes a node whose references the base appended:
  // the framework suffix changes by removal. b3 seals a changed suffix (B3Lead2, 2027-01-01).
  'a React route table that loses a route': {
    files: { ...reactRouteTable, 'src/routes.tsx': reactRoutes('Home', 'About'),
      'src/About.tsx': 'export default function About() { return <main>About</main>; }\n',
      'other.ts': 'export function other(): number { return 1; }\n' },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['src/routes.tsx', reactRoutes('Home')], next: extraTs },
  // The rebuild deletes a mounted router file, so its full evaluation writes no partition for that file;
  // the next edit adds the file back with another route. Ruling 191 item 4: the exact rebuild seals
  // the receipts a base build of its tree has (see the partition test below).
  'a deleted route file (FastAPI)': {
    files: {
      'requirements.txt': 'fastapi\n', 'api/main.py': fastapiMounts('/a'),
      'api/items.py': fastapiRouter('/x'), 'api/orders.py': fastapiRouter('/y'),
    },
    keyed: ['api/main.py', fastapiMounts('/k')], rebuilt: ['api/orders.py', null],
    next: ['api/orders.py', fastapiRouter('/z')] },
  'deferred producers in the base': {
    files: { ...subjectFiles, 'reader0.ts': deferredReader },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['other.ts', 'export function other(): number { return 3; }\n'], next: extraTs },
  'a deferred producer added by the edit': {
    files: subjectFiles,
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['reader0.ts', deferredReader], next: extraTs },
  // The next edit gives Base0 a draw0, so the deferred reader's answer changes: the keyed route must
  // rerun that deferred producer from the seeded receipts, and parity checks its new edge.
  'the next edit changes a deferred answer': {
    files: { ...subjectFiles, 'reader0.ts': deferredReader },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['other.ts', 'export function other(): number { return 3; }\n'],
    next: ['base0.ts', 'export class Base0 { draw0(): void {} }\n'] },
  // The this-member pass resolves `this.inherited` (deferred by the dependent pass) to Base::inherited in
  // base.ts, through the Base that parent.ts re-exports. The next edit makes parent.ts declare its own
  // Base, so keyed replay must withdraw that edge by the deferred attempt the exact rebuild seeded.
  'the next edit withdraws a resolved deferred edge': {
    files: { ...memberFiles, 'listener.ts': listener },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['other.ts', 'export function other(): number { return 3; }\n'], next: ownBase },
  // The edit adds a deferred producer that resolves: the seed proves its edge by the deferred attempt it
  // records, and the next edit withdraws that edge.
  'a resolved deferred producer added by the edit': {
    files: memberFiles, keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['listener.ts', listener], next: ownBase },
  // Review MEDIUM-1: the rebuild edits a base file that holds a deferred reference (failed, then resolved),
  // so the exact replay hides the base's deferred outputs (failure row, source node, edge) behind its own.
  'rebuild edits a failed deferred reader': {
    files: { ...subjectFiles, 'reader0.ts': deferredReader },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['reader0.ts', `${deferredReader}${moreTs}`], next: extraTs },
  'rebuild edits a resolved deferred reader': {
    files: { ...memberFiles, 'listener.ts': listener },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['listener.ts', `${listener}${moreTs}`], next: ownBase },
  // Edge order after an exact rebuild (B3Lead's D2 finding): no synthesis, no framework change. The next
  // edit replaces other.ts's edge, which a fresh index orders before web/index.ts's: the keyed successor
  // keeps the logical edge order only through an edge order receipt that the exact rebuild sealed.
  'an edit that replaces an earlier edge': {
    files: nextjsSite, keyed: otherTs(2), rebuilt: webPage, next: otherTs(3) },
  // P-S (review-fix1.md section 4, High): the same edits in a checkout whose base has a const-alias
  // synthesized edge. The rebuild and the next edit touch no file of that edge.
  'a const-alias edge in the base': {
    files: { ...nextjsSite, ...constAlias(handlerTs) }, keyed: otherTs(2), rebuilt: webPage, next: otherTs(3),
    synthesized: { by: 'const-alias', inBase: true }, shiftedBase: true },
  // P-S: the rebuilt edit gives target.ts its handler, so the exact rebuild adds the synthesized edge.
  'a rebuild that adds a const-alias edge': {
    files: { ...nextjsSite, ...constAlias(spareTs) }, keyed: otherTs(2), rebuilt: ['target.ts', `${spareTs}${handlerTs}`],
    next: otherTs(3), synthesized: { by: 'const-alias', inBase: false } },
};

/** Whether the published overlay shifted the base edge order (exact replay's `overlay_base_edge_order`). */
function shiftedBaseEdgeOrder(checkout: SharedCheckout, generation: string): boolean {
  const published = openPublished(checkout, generation);
  try {
    return published.getDb().prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'overlay_base_edge_order'`).get() !== undefined;
  } finally { published.close(); }
}

/** How many published edges the synthesis pass `by` wrote. */
function synthesizedEdges(checkout: SharedCheckout, generation: string, by: string): number {
  const published = openPublished(checkout, generation);
  try {
    return published.getDb().prepare(`SELECT count(*) AS n FROM edges
      WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END = ?`).get(by).n as number;
  } finally { published.close(); }
}

// Repair plan 4.3 through exact replay: the exact rebuild seals the keyed receipts, the next edit is
// keyed and the next unchanged sync keeps the overlay (zero replay runs, zero resolveOne calls).
test.runIf(process.platform === 'linux').each(Object.keys(ROWS))('4.3 exact rebuild seals keyed receipts: %s', async name => {
  const row = ROWS[name]!;
  const { checkout, generation, directory } = await fixture(row.files);
  const synthesizedBy = row.synthesized?.by;
  const synthesized = synthesizedBy ? { base: synthesizedEdges(checkout, generation, synthesizedBy), rebuilt: 0 } : undefined;
  apply(checkout.root, row.keyed);
  const keyed = await observeSync(checkout);
  apply(checkout.root, row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = publishedReceipts(checkout, generation);
  const shiftedBase = shiftedBaseEdgeOrder(checkout, generation);
  if (synthesized) synthesized.rebuilt = synthesizedEdges(checkout, generation, synthesizedBy!);
  await expectFreshParity(checkout, generation, directory, `${name}: exact rebuild`);
  apply(checkout.root, row.next);
  const next = await observeSync(checkout);
  const unchanged = await observeSync(checkout);
  const record = { keyed, rebuilt, published, shiftedBase, synthesized, next, unchanged };
  const evidence = JSON.stringify(record);
  console.log(`R9_B2_EXACT_SEAL ${JSON.stringify({ name, ...record })}`);
  // Live-route control: the rebuild ran exact replay with the established overlay as its prior.
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(rebuilt.attempts, evidence).toBeGreaterThan(0);
  // Live-input control: the rebuilt graph holds the row's synthesized edge (and the base does iff it says so).
  if (synthesized) {
    expect({ base: synthesized.base > 0, rebuilt: synthesized.rebuilt > 0 }, `the row's synthesized edge: ${evidence}`)
      .toEqual({ base: row.synthesized!.inBase, rebuilt: true });
  }
  // Live-input control: a row that names a shifted base edge order gets one, so the seal is checked over it.
  if (row.shiftedBase) expect(shiftedBase, `the exact rebuild did not shift the base edge order: ${evidence}`).toBe(true);
  expect(published, `the exact rebuild published no keyed receipts: ${evidence}`).toEqual({ receipts: KEYED_RECEIPTS, recordedReason: null });
  expect(next.runs.map(run => run.route), `the next edit after the exact rebuild is not keyed: ${evidence}`)
    .toMatchObject([{ route: 'keyed', donorBytes: 0 }]);
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts },
    `the unchanged sync after the exact rebuild did not keep the overlay: ${evidence}`).toEqual({ runs: 0, attempts: 0 });
  await expectFreshParity(checkout, generation, directory, `${name}: next edit`);
}, 180_000);

// Until a family's seed lands, its exact rebuild records why it is no keyed predecessor, and the next edit
// reports that cause, not `missing-prior-dependency-coverage` (an older receipt format, which this engine
// did not write). Census mode, as production: the next edit's exit is recorded and the sync continues.
test.runIf(process.platform === 'linux').each(Object.keys(ROWS))('an unsealed exact rebuild records its cause: %s', async name => {
  const row = ROWS[name]!;
  const { checkout, generation, directory } = await fixture(row.files);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'census'));
  apply(checkout.root, row.keyed);
  await observeSync(checkout);
  apply(checkout.root, row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = publishedReceipts(checkout, generation);
  apply(checkout.root, row.next);
  const next = await observeSync(checkout);
  const evidence = JSON.stringify({ name, rebuilt, published, next });
  console.log(`R9_B2_EXACT_CAUSE ${evidence}`);
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  if (published.receipts.length === KEYED_RECEIPTS.length) {
    // Sealed: a keyed predecessor records no cause.
    expect(published.recordedReason, evidence).toBeNull();
    return;
  }
  expect(published.recordedReason, `the exact rebuild published no keyed receipts and recorded no cause: ${evidence}`).not.toBeNull();
  expect(next.runs.map(run => run.route?.reason), `the next edit does not report the recorded cause: ${evidence}`)
    .toEqual([published.recordedReason]);
}, 180_000);

/** One sync in census mode with its own census directory: its observation and every census line it wrote. */
async function censusSync(checkout: SharedCheckout, directory: string, exact = false) {
  const census = fs.mkdtempSync(path.join(directory, 'census-'));
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', census);
  const step = await observeSync(checkout, exact);
  const lines = fs.readdirSync(census).filter(name => name.startsWith('exits-')).flatMap(name =>
    fs.readFileSync(path.join(census, name), 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { class: string; reason: string; condition: string | null }));
  return { ...step, lines: lines.map(line => ({ class: line.class, reason: line.reason, condition: line.condition })) };
}

// Review MEDIUM-4 with the recorded cause: when the seed's derived edges do not close, the seed rolls back
// (UnclosedDerivedEdges) and the exact rebuild publishes no keyed receipts. The overlay records that cause, so the
// next edit's census names it as an edit shape, not `missing-prior-dependency-coverage` (IncompatibleOrDamaged: an
// older receipt format, which this engine did not write). The next edit rebuilds from the base on the keyed route,
// so an unchanged sync then keeps the overlay. The injection stores edge_closure 0 where the seed reads it, after the
// seed wrote its coverage row; the test checks that it fired. Census mode, as production.
test.runIf(process.platform === 'linux')('an exact rebuild whose seed rolls back records its cause', async () => {
  const row = ROWS['python and go']!;
  const { checkout, generation, directory } = await fixture(row.files);
  apply(checkout.root, row.keyed);
  const keyed = await censusSync(checkout, directory);
  const seal = dependencySchedule.sealInitialOverlayDependencySchedule;
  const injected = { fired: 0 };
  const schedule = vi.spyOn(dependencySchedule, 'sealInitialOverlayDependencySchedule').mockImplementation((db, paths, seeded) => {
    seal(db, paths, seeded);
    injected.fired += Number(db.prepare(`UPDATE main.${DEPENDENCY_COVERAGE} SET edge_closure = 0 WHERE version = 1`).run().changes);
  });
  apply(checkout.root, row.rebuilt);
  let rebuilt: Awaited<ReturnType<typeof censusSync>>;
  try { rebuilt = await censusSync(checkout, directory, true); } finally { schedule.mockRestore(); }
  const published = publishedReceipts(checkout, generation);
  apply(checkout.root, row.next);
  const next = await censusSync(checkout, directory);
  const unchanged = await censusSync(checkout, directory);
  const evidence = JSON.stringify({ injected, keyed, rebuilt, published, next, unchanged });
  console.log(`R9_B2_SEED_ROLLBACK_CAUSE ${evidence}`);
  expect(injected.fired, `the injected unclosed derived edges never reached the seed: ${evidence}`).toBeGreaterThan(0);
  expect(keyed.runs.map(run => run.route), evidence).toMatchObject([{ route: 'keyed' }]);
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(rebuilt.outcome, evidence).toMatchObject({ kind: 'ready' });
  expect(published.receipts, `the rolled-back seed published keyed receipts: ${evidence}`).not.toEqual(KEYED_RECEIPTS);
  expect(published.recordedReason, `the exact rebuild whose seed rolled back recorded no cause: ${evidence}`)
    .toBe('unproved-initial-derived-outputs');
  expect(next.lines, `the next edit's census does not name the recorded cause as an edit shape: ${evidence}`)
    .toEqual([{ class: 'edit-shape', reason: 'unproved-initial-derived-outputs', condition: null }]);
  expect(next.runs.map(run => run.route?.reason), `the next edit does not report the recorded cause: ${evidence}`)
    .toEqual(['unproved-initial-derived-outputs']);
  expect(next.outcome, evidence).toMatchObject({ kind: 'ready' });
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts, lines: unchanged.lines },
    `the unchanged sync after the next edit did not keep the overlay: ${evidence}`).toEqual({ runs: 0, attempts: 0, lines: [] });
  await expectFreshParity(checkout, generation, directory, 'rolled-back seed: next edit');
}, 180_000);

const goMethods = 'package p\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n';
const goOwners = {
  'go.mod': 'module example.com/p\n\ngo 1.22\n',
  'owners.go': 'package p\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n',
  'methods.go': goMethods,
};

// B1Lead decision D-c: a synthesis proposal payload that is not JSON is damage (the seal stores JSON.stringify
// output). The exact rebuild's synthesis seed reads the base's proposals: on such a payload it seeds no keyed
// receipts and the overlay records that damage as its cause, so the rebuild publishes its exact graph and the sync
// does not end in an untyped error. The test writes the damage into the sealed base with the table's triggers put
// back, and checks that it changed rows. Census mode, as production.
test.runIf(process.platform === 'linux')('an exact rebuild over a base proposal payload that is not JSON records the damage', async () => {
  const { checkout, generation, directory } = await fixture(goOwners);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'census'));
  apply(checkout.root, ['methods.go', `${goMethods}func (*Beta) Third() {}\n`]);
  const keyed = await observeSync(checkout);
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const mode = fs.statSync(base).mode & 0o777;
  let damaged = 0;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      const table = 'synthesis_go_structural';
      const triggers = db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`)
        .all(table) as { name: string; sql: string }[];
      db.transaction(() => {
        for (const { name } of triggers) db.exec(`DROP TRIGGER main."${name.replaceAll('"', '""')}"`);
        damaged = Number(db.prepare(`UPDATE main.${table} SET edge = '{'`).run().changes);
        for (const { sql } of triggers) db.exec(sql);
      })();
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
  apply(checkout.root, ['methods.go', `${goMethods}func (*Alpha) Fourth() {}\n`]);
  const rebuilt = await observeSync(checkout, true);
  const published = rebuilt.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  const evidence = JSON.stringify({ keyed, damaged, rebuilt, published });
  console.log(`R9_B2_SEED_DAMAGED_PROPOSALS ${evidence}`);
  expect(damaged, `the base had no Go structural proposal to damage: ${evidence}`).toBeGreaterThan(0);
  expect(rebuilt.outcome, `the exact rebuild over a damaged base proposal payload did not publish: ${evidence}`)
    .toMatchObject({ kind: 'ready' });
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(published?.receipts, `the seed over a damaged base proposal payload published keyed receipts: ${evidence}`)
    .not.toEqual(KEYED_RECEIPTS);
  expect(published?.recordedReason, `the exact rebuild over a damaged base proposal payload recorded another cause: ${evidence}`)
    .toBe('damaged-synthesis-proposal-receipt');
  await expectFreshParity(checkout, generation, directory, 'damaged base proposals: exact rebuild');
}, 180_000);

// Foreign ICU (L7Engines, /work/b2lead7.5m5t6h/engines-report.md line 15): the base was built on a runtime with
// another ICU than the client's. The base's synthesis receipts record the builder's `process.versions.icu`, and
// their readers refuse another one. The test rewrites only the ICU those receipts record, and checks that it
// changed the rows. The first sync may rebuild with a recorded cause; the rebuilt overlay then carries receipts
// recorded with the client's ICU, so the next edit is keyed and matches a fresh index, and an unchanged sync
// keeps the overlay. Census mode, as production.
test.runIf(process.platform === 'linux')('a base built on another ICU: the edit after its rebuild is keyed', async () => {
  const { checkout, generation, directory } = await fixture({ ...nextjsSite, ...constAlias(handlerTs) });
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'census'));
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const client = process.versions.icu ?? '';
  const foreign = `${client}-other`;
  const rewritten: Record<string, number> = {};
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      for (const table of ['synthesis_proposal_receipt', 'synthesis_go_dependency_receipt']) {
        if (!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(table)) continue;
        rewritten[table] = Number(db.prepare(`UPDATE main.${table} SET icu = ? WHERE icu = ?`).run(foreign, client).changes);
      }
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
  apply(checkout.root, otherTs(2));
  const first = await observeSync(checkout);
  const rebuilt = first.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  apply(checkout.root, otherTs(3));
  const next = await observeSync(checkout);
  const unchanged = await observeSync(checkout);
  const evidence = JSON.stringify({ client, rewritten, first, rebuilt, next, unchanged });
  console.log(`R9_B2_FOREIGN_ICU ${evidence}`);
  expect(rewritten.synthesis_proposal_receipt, `the base's synthesis proposal receipt was not rewritten to another ICU: ${evidence}`).toBe(1);
  expect(first.outcome, `the first sync over a base built on another ICU did not publish: ${evidence}`).toMatchObject({ kind: 'ready' });
  expect(next.runs.map(run => run.route), `the next edit after the rebuild over a base built on another ICU is not keyed: ${evidence}`)
    .toMatchObject([{ route: 'keyed', donorBytes: 0 }]);
  expect({ runs: unchanged.runs.length, attempts: unchanged.attempts },
    `the unchanged sync over a base built on another ICU did not keep the overlay: ${evidence}`).toEqual({ runs: 0, attempts: 0 });
  await expectFreshParity(checkout, generation, directory, 'foreign ICU: next edit');
}, 180_000);

/** The fields of a derived posting key: each is a code-unit count, a colon, UTF-16LE hex and a colon. */
function derivedFields(key: string): string[] {
  const fields: string[] = [];
  for (let at = 0; at < key.length;) {
    const colon = key.indexOf(':', at);
    const end = colon + 1 + Number(key.slice(at, colon)) * 4;
    fields.push(Buffer.from(key.slice(colon + 1, end), 'hex').toString('utf16le'));
    at = end + 1;
  }
  return fields;
}

interface PostExtractRead { pass: string; partition: string; lookupKind: string; lookupKey: string; empty: boolean }

/** Every post-extract read a schema stores, from its partition postings. */
function storedPostExtractReads(db: SqliteDatabase, schema: 'main' | 'base'): PostExtractRead[] {
  return db.prepare(`SELECT key, empty FROM ${schema}.${DEPENDENCY_POSTINGS} WHERE kind = ? AND producer = 0`)
    .all(DERIVED_PARTITION_POSTING_KIND).flatMap(row => {
      const [boundary, pass, partition, lookupKind, lookupKey] = derivedFields(row.key as string);
      return boundary === 'post-extract' ? [{ pass: pass!, partition: partition!, lookupKind: lookupKind!, lookupKey: lookupKey!, empty: Boolean(row.empty) }] : [];
    });
}

/** The post-extract reads a reader of the published overlay sees: its partitions, then the base's it does not replace. */
function shownPostExtractReads(checkout: SharedCheckout, generation: string) {
  const published = openPublished(checkout, generation);
  try {
    const db = published.getDb();
    const reads = priorDerivedReads(db, 'main');
    const names = new Set([...storedPostExtractReads(db, 'main'), ...storedPostExtractReads(db, 'base')]
      .map(({ pass, partition }) => JSON.stringify([pass, partition])));
    return [...names].flatMap(name => {
      const [pass, partition] = JSON.parse(name) as [string, string];
      return [...reads.byPartition('post-extract', pass, partition)];
    });
  } finally { published.close(); }
}

/** The post-extract reads of a base built from the checkout's current tree (a new fixture, built last). */
async function freshBasePostExtractReads(root: string) {
  const tree = Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)))
    .filter(file => !file.split(path.sep).some(part => part === '.git' || part === '.codegraph'))
    .map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')]));
  const oracle = await fixture(tree);
  const db = createDatabase(path.join(generationDirectory(oracle.checkout.repoDir, oracle.generation), 'codegraph.db'), { readOnly: true }).db;
  try { return storedPostExtractReads(db, 'main'); } finally { db.close(); }
}

const readRows = (reads: readonly PostExtractRead[]) =>
  [...new Set(reads.map(({ pass, partition, lookupKind, lookupKey, empty }) => JSON.stringify([pass, partition, lookupKind, lookupKey, empty])))].sort();

// Ruling 191 item 4 and repair plan 4.3: the exact rebuild seals keyed receipts as the base build does. After
// it deletes a route file, the post-extract partitions a reader of the overlay sees (the overlay's, then the
// base's the overlay does not replace) are those of a base built from the same tree: none is left for the
// deleted file, whose base partition the keyed route would otherwise read as its predecessor's.
test.runIf(process.platform === 'linux')('4.3 exact rebuild shows the post-extract partitions of a base of its tree: a deleted route file (FastAPI)', async () => {
  const row = ROWS['a deleted route file (FastAPI)']!;
  const { checkout, generation } = await fixture(row.files);
  apply(checkout.root, row.keyed);
  await observeSync(checkout);
  apply(checkout.root, row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = publishedReceipts(checkout, generation);
  const evidence = JSON.stringify({ rebuilt, published });
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(published, `the exact rebuild published no keyed receipts: ${evidence}`).toEqual({ receipts: KEYED_RECEIPTS, recordedReason: null });
  const shown = readRows(shownPostExtractReads(checkout, generation));
  const fresh = readRows(await freshBasePostExtractReads(checkout.root));
  const partitions = (rows: string[]) => [...new Set(rows.map(row => JSON.stringify((JSON.parse(row) as string[]).slice(0, 2))))].sort();
  const difference = (actual: string[], expected: string[]) =>
    ({ shownOnly: actual.filter(row => !expected.includes(row)), freshOnly: expected.filter(row => !actual.includes(row)) });
  const partitionDifference = difference(partitions(shown), partitions(fresh));
  expect(partitionDifference, `the exact rebuild shows post-extract partitions that a base of its tree does not have: ${JSON.stringify(partitionDifference)}`)
    .toEqual({ shownOnly: [], freshOnly: [] });
  const readDifference = difference(shown, fresh);
  expect(readDifference, `the exact rebuild shows post-extract reads that a base of its tree does not have: ${JSON.stringify(readDifference)}`)
    .toEqual({ shownOnly: [], freshOnly: [] });
}, 180_000);

// b1's M5 condition (B1Lead, 2027-01-01): the seed's post-extract takes the base build's path, where a failing
// hook throws. A TypeError in a post-extract hook during an exact rebuild with a prior overlay reaches the
// caller of the sync; nothing on that route catches it. The injection is checked first.
test.runIf(process.platform === 'linux')('a TypeError in a post-extract hook of an exact rebuild with a prior overlay reaches the sync caller', async () => {
  const row = ROWS['framework post-extract (FastAPI)']!;
  const { checkout } = await fixture(row.files);
  apply(checkout.root, row.keyed);
  expect((await observeSync(checkout)).runs.map(run => run.route)).toMatchObject([{ route: 'keyed' }]);
  const injected = new TypeError('injected post-extract hook failure');
  // For each injection: whether the replay it fired in had a prior overlay.
  const fired: boolean[] = [];
  let prior: boolean | undefined;
  const evaluate = PostExtractPartitions.prototype.evaluate;
  vi.spyOn(PostExtractPartitions.prototype, 'evaluate').mockImplementation(function (this: PostExtractPartitions,
    partition: string, run: (context: never) => unknown, mode?: 'partition' | 'seek' | 'cohort') {
    const hook = this.pass === 'fastapi' && prior !== undefined
      ? () => { fired.push(prior!); throw injected; }
      : run;
    return evaluate.call(this, partition, hook as never, mode) as never;
  } as never);
  const replayOverlay = replay.replayOverlay;
  vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    prior = options.previousOverlayPath !== undefined;
    try { return await replayOverlay({ ...options, forceExactReplay: true, sparsePublicationFallback: 'edit-shape-exit' }); }
    finally { prior = undefined; }
  });
  apply(checkout.root, row.rebuilt);
  const outcome = await syncShared(checkout).then(generation => ({ generation }), (error: unknown) => error);
  expect(fired, 'the injected hook failure did not fire in an exact rebuild with a prior overlay').toContain(true);
  expect(outcome, `the caller of the sync did not get the hook's TypeError: ${outcome instanceof Error ? outcome.stack : JSON.stringify(outcome)}`)
    .toBe(injected);
}, 180_000);

// S-e (repair plan 1.3 D3): a base without the raw reference bundle index has an older format. The
// keyed route refuses it (`missing-base-reference-bundle-index`); the exact rebuild cannot order
// bundles on it either, so the sync refuses as an incompatible base and publishes nothing.
test.runIf(process.platform === 'linux')('S-e: the exact rebuild refuses a base without the raw reference bundle index', async () => {
  const { checkout, generation } = await fixture(pyGo);
  write(checkout.root, 'provider.py', 'def action():\n    return 2\n');
  expect((await observeSync(checkout)).runs.map(run => run.route)).toMatchObject([{ route: 'keyed' }]);
  const before = publishedReceipts(checkout, generation);
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try { db.exec('DROP INDEX raw_unresolved_refs_file'); } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
  write(checkout.root, 'provider.py', 'def action():\n    return 3\n');
  const step = await observeSync(checkout);
  const evidence = JSON.stringify({ step, before, after: step.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null });
  expect(step.outcome, `the sync published on a base without the raw reference bundle index: ${evidence}`)
    .toMatchObject({ kind: 'refused', error: expect.stringMatching(/missing-base-reference-bundle-index/) });
}, 120_000);
