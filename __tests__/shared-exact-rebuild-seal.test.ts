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
import { EXTRACTION_RECEIPT } from '../src/shared/replay-extraction';
import * as initialPostExtract from '../src/shared/replay-initial-post-extract';
import * as sourceOrder from '../src/shared/replay-source-order';
import * as edgeOrder from '../src/shared/replay-synthesis-edge-order';
import * as dependencySchedule from '../src/shared/replay-dependency-schedule';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { DEPENDENCY_POSTINGS, DERIVED_PARTITION_POSTING_KIND } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import * as synthesisProposals from '../src/shared/synthesis-proposals';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Families the exact replay seed does not seal yet (planner's eighteenth change log; B2Lead4, 2027-01-01:
// b2 builds the post-extract seed too).
const EXPECTED_RED: ExpectedRedTable = {
  // The exact rebuild seals; the keyed route refuses a base with a framework suffix until b3's port.
  '4.3 exact rebuild seals keyed receipts: React route table': { pr: 'b3', reason: /^the next edit after the exact rebuild is not keyed: \{"keyed"[\s\S]*"next":\{"outcome":\{"kind":"ready"[^{}]*\},"runs":\[\{"route":\{"route":"fallback","reason":"unproved-post-extract-reference-delta"/ },
  // b2's seed seals an inherited framework suffix only; b3 seals a changed one (B3Lead2, 2027-01-01).
  '4.3 exact rebuild seals keyed receipts: a changed React route table': { pr: 'b3',
    reason: /^the exact rebuild published no keyed receipts: \{"keyed"[\s\S]*"recordedReason":"unsealed-exact-appended-references"/ },
  '4.3 exact rebuild seals keyed receipts: a React route table that loses a route': { pr: 'b3',
    reason: /^the exact rebuild published no keyed receipts: \{"keyed"[\s\S]*"recordedReason":"unsealed-exact-appended-references"/ },
  // Review MEDIUM-2 (L5Review) and review2 findings 4-6 (L6Review): the recorded cause is an open string that the next
  // edit reads as an edit shape, and some recorded causes are damage, an older format or a broken invariant.
  'a recorded cause outside the closed list is damage': { pr: 'b2',
    reason: /^the next edit took a foreign recorded cause for an edit shape: .*EditShapeFallback: not-a-recorded-cause/s },
  'a rebuild over a damaged synthesis span records damage': { pr: 'b2',
    reason: /^the next edit after the rebuild over a damaged synthesis span is no damage exit: .*EditShapeFallback: unproved-initial-synthesis-span/s },
  'a rebuild over a base without a synthesis span leaves for its format': { pr: 'b2',
    reason: /^the next edit after the rebuild over a base without a synthesis span is no format exit: .*EditShapeFallback: unproved-initial-synthesis-span/s },
  'a rebuild over an older synthesis receipt leaves for its format': { pr: 'b2',
    reason: /^the next edit after the rebuild over an older synthesis receipt is no format exit: .*EditShapeFallback: unproved-initial-synthesis-receipt/s },
  'a rebuild over unsafe base reference IDs records damage': { pr: 'b2',
    reason: /^the next edit after the rebuild over unsafe base reference IDs is no damage exit: .*EditShapeFallback: unsafe-initial-reference-id/s },
  'an exact rebuild over a base proposal payload that is not JSON records the damage': { pr: 'b2',
    reason: /^the next edit does not leave for the recorded damage: .*"recordedReason":"damaged-synthesis-proposal-receipt"/s },
  // Review2 finding 5 (b1's M5 condition): a bare catch turned every error ordering the seed's owners into a cause.
  'a TypeError ordering the synthesis seed\'s owners propagates': { pr: 'b2',
    reason: /^the exact rebuild did not reject with the injected defect: .*"kind":"ready"/s },
  // Review MEDIUM-2: a seed check that this replay's own writes make true is an invariant, never a recorded cause or damage.
  'a broken seed invariant is a defect: hierarchy phase': { pr: 'b2',
    reason: /^the exact rebuild took a broken invariant for a cause or damage: .*"recordedReason":"unproved-initial-hierarchy-phase"/s },
  'a broken seed invariant is a defect: reference population': { pr: 'b2',
    reason: /^the exact rebuild took a broken invariant for a cause or damage: .*"recordedReason":"unproved-initial-reference-population"/s },
  'a broken seed invariant is a defect: node posting': { pr: 'b2',
    reason: /^the exact rebuild took a broken invariant for a cause or damage: .*"recordedReason":"missing-initial-node-posting"/s },
  'a broken seed invariant is a defect: visible references': { pr: 'b2',
    reason: /^the exact rebuild took a broken invariant for a cause or damage: .*"recordedReason":"unproved-initial-visible-references"/s },
  'a broken seed invariant is a defect: synthesis receipt': { pr: 'b2',
    reason: /^the exact rebuild took a broken invariant for a cause or damage: .*"recordedReason":"missing-initial-synthesis-receipt"/s },
  'a broken seed invariant is a defect: synthesis reads': { pr: 'b2',
    reason: /^the exact rebuild took a broken invariant for a cause or damage: .*"recordedReason":"unproved-initial-synthesis-reads"/s },
  'a broken seed invariant is a defect: extraction receipt': { pr: 'b2',
    reason: /^the exact rebuild took a broken invariant for a cause or damage: .*unproved-initial-reference-order/s },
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
      (error: unknown) => ({ kind: 'refused' as const, error: String(error instanceof Error ? error.message : error), thrown: error }),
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
  try { expect(actual, `${label}: published graph against a fresh index`).toEqual(graphRows(oracle)); }
  finally { oracle.close(); }
}

/** A file's new source, or `null` to delete it. */
type Edit = readonly [file: string, source: string | null];
interface Row { files: Record<string, string>; keyed: Edit; rebuilt: Edit; next: Edit }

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
};

// Repair plan 4.3 through exact replay: the exact rebuild seals the keyed receipts, the next edit is
// keyed and the next unchanged sync keeps the overlay (zero replay runs, zero resolveOne calls).
test.runIf(process.platform === 'linux').each(Object.keys(ROWS))('4.3 exact rebuild seals keyed receipts: %s', async name => {
  const row = ROWS[name]!;
  const { checkout, generation, directory } = await fixture(row.files);
  apply(checkout.root, row.keyed);
  const keyed = await observeSync(checkout);
  apply(checkout.root, row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = publishedReceipts(checkout, generation);
  await expectFreshParity(checkout, generation, directory, `${name}: exact rebuild`);
  apply(checkout.root, row.next);
  const next = await observeSync(checkout);
  const unchanged = await observeSync(checkout);
  const record = { keyed, rebuilt, published, next, unchanged };
  const evidence = JSON.stringify(record);
  console.log(`R9_B2_EXACT_SEAL ${JSON.stringify({ name, ...record })}`);
  // Live-route control: the rebuild ran exact replay with the established overlay as its prior.
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(rebuilt.attempts, evidence).toBeGreaterThan(0);
  expect(published, `the exact rebuild published no keyed receipts: ${evidence}`).toEqual({ receipts: KEYED_RECEIPTS, recordedReason: null });
  expect(next.runs.map(run => run.route), `the next edit after the exact rebuild is not keyed: ${evidence}`)
    .toMatchObject([{ route: 'keyed' }]);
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
  // Review MEDIUM-2: the recorded damage is no edit shape. The next edit leaves as IncompatibleOrDamaged for it (its
  // sync record route is `rebuild:` and that cause) and rebuilds from the base.
  apply(checkout.root, ['methods.go', `${goMethods}func (*Alpha) Fifth() {}\n`]);
  const next = await recordedSync(checkout, directory);
  const after = JSON.stringify({ published, next });
  console.log(`R9_B2_SEED_DAMAGED_PROPOSALS_NEXT ${after}`);
  expect(next.record?.route, `the next edit does not leave for the recorded damage: ${after}`)
    .toBe(`rebuild:${published?.recordedReason}`);
  expect(next.outcome, after).toMatchObject({ kind: 'ready' });
  await expectFreshParity(checkout, generation, directory, 'damaged base proposals: next edit');
}, 180_000);

/** One sync with the sync record on: the observation and the record it wrote (ruling 136 §5 exits name their class there). */
async function recordedSync(checkout: SharedCheckout, directory: string, exact = false) {
  const file = path.join(fs.mkdtempSync(path.join(directory, 'record-')), 'sync-record.json');
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', file);
  try {
    const observed = await observeSync(checkout, exact);
    const record = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as { route?: string; reason?: string } : null;
    return { ...observed, record };
  } finally { vi.stubEnv('CODEGRAPH_SYNC_RECORD', undefined); }
}

/** Change the published base in place (a damaged or older base), as the base's writer never does; its triggers are put back. */
function mutateBase(checkout: SharedCheckout, generation: string, change: (db: SqliteDatabase) => void): void {
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      const triggers = db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'`).all() as { name: string; sql: string }[];
      db.transaction(() => {
        for (const { name } of triggers) db.exec(`DROP TRIGGER main."${name.replaceAll('"', '""')}"`);
        change(db);
        for (const { sql } of triggers) db.exec(sql);
      })();
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
}

// Review MEDIUM-2: the cause an exact rebuild records is read back by the next edit's predecessor proof. A stored
// value that no writer stores is damage: the next edit leaves as IncompatibleOrDamaged (its sync record says
// `rebuild:`) and rebuilds from the base, never as an edit-shape exit named by whatever the overlay holds.
test.runIf(process.platform === 'linux')('a recorded cause outside the closed list is damage', async () => {
  const { checkout, generation, directory } = await fixture(pyGo);
  write(checkout.root, 'provider.py', 'def action():\n    return 2\n');
  const keyed = await observeSync(checkout);
  // Control: without the planted value the edit is keyed.
  expect(keyed.runs.map(run => run.route), JSON.stringify(keyed)).toMatchObject([{ route: 'keyed' }]);
  const overlay = createDatabase(overlayPath(checkout)).db;
  try {
    overlay.prepare('INSERT OR REPLACE INTO project_metadata VALUES (?, ?, ?)')
      .run('overlay_unordered_reason', 'not-a-recorded-cause', Date.now());
  } finally { overlay.close(); }
  write(checkout.root, 'provider.py', 'def action():\n    return 3\n');
  const next = await recordedSync(checkout, directory);
  const evidence = JSON.stringify({ keyed, next });
  console.log(`R9_B2_FOREIGN_CAUSE ${evidence}`);
  expect(next.outcome, `the next edit took a foreign recorded cause for an edit shape: ${evidence}`).toMatchObject({ kind: 'ready' });
  const route = next.runs.map(run => run.route);
  expect(route, evidence).toMatchObject([{ route: 'fallback' }]);
  expect(route[0]?.reason, evidence).not.toBe('not-a-recorded-cause');
  expect(next.record?.route, `the foreign recorded cause is no IncompatibleOrDamaged exit: ${evidence}`).toBe(`rebuild:${route[0]?.reason}`);
  await expectFreshParity(checkout, generation, directory, 'after a foreign recorded cause');
}, 180_000);

const spanReader = (target: string) => `import provider\n\ndef read_provider():\n    return provider.${target}()\n`;
const spanFiles = {
  'provider.py': 'def existing_action():\n    return 1\n\ndef alternate_action():\n    return 2\n\ndef intermediate_action():\n    return 3\n',
  'reader.py': spanReader('existing_action'), 'go.mod': 'module example.com/background\n\ngo 1.22\n',
  'owners.go': 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n',
  'methods.go': 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n',
};

// Review MEDIUM-2 and review2 finding 4: a cause that is damage, not an edit shape. The base's schedule records a
// sealed synthesis span that its span row no longer certifies (F9). The keyed route refuses that base as
// IncompatibleOrDamaged and the sync rebuilds through exact replay, which publishes the exact graph without keyed
// receipts. The next edit must leave for the same damage the keyed route found on this base, not as an edit shape.
test.runIf(process.platform === 'linux')('a rebuild over a damaged synthesis span records damage', async () => {
  const { checkout, generation, directory } = await fixture(spanFiles);
  write(checkout.root, 'reader.py', spanReader('intermediate_action'));
  const keyed = await observeSync(checkout);
  expect(keyed.runs.map(run => run.route), JSON.stringify(keyed)).toMatchObject([{ route: 'keyed' }]);
  mutateBase(checkout, generation, db =>
    expect(db.prepare('UPDATE synthesis_edge_span SET after_id = after_id + 1 WHERE closed = 1').run().changes).toBe(1));
  write(checkout.root, 'reader.py', spanReader('alternate_action'));
  const damaged = await recordedSync(checkout, directory);
  const published = damaged.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  // The base's own content would leave nothing to replay: the next edit returns to the keyed step's content.
  write(checkout.root, 'reader.py', spanReader('intermediate_action'));
  const next = await recordedSync(checkout, directory);
  const evidence = JSON.stringify({ keyed, damaged, published, next });
  console.log(`R9_B2_DAMAGED_SPAN ${evidence}`);
  // Live-damage control: the keyed route refused the damaged base as IncompatibleOrDamaged and the sync rebuilt.
  expect(damaged.outcome, evidence).toMatchObject({ kind: 'ready' });
  expect(damaged.record?.route, evidence).toMatch(/^rebuild:/);
  expect(published?.recordedReason, evidence).not.toBeNull();
  expect(next.outcome, `the next edit after the rebuild over a damaged synthesis span is no damage exit: ${evidence}`)
    .toMatchObject({ kind: 'ready' });
  expect(next.runs.length, `the next edit replayed nothing: ${evidence}`).toBe(1);
  expect(next.record?.route, `the next edit does not leave for the damage the keyed route found: ${evidence}`).toBe(damaged.record?.route);
  await expectFreshParity(checkout, generation, directory, 'after a damaged synthesis span');
}, 180_000);

// Review2 finding 4 (decision 2b of the twentieth change log): a base whose schedule records no synthesis span (as an
// engine older than the span seal left it; C3GoOwn's measurement: the span seal declines on no base this engine builds)
// certifies no span, so the seed cannot seal over it. That is the base's format, not the edit's shape: the next edit
// leaves as IncompatibleOrDamaged (its sync record says `rebuild:`), never as an edit-shape exit.
test.runIf(process.platform === 'linux')('a rebuild over a base without a synthesis span leaves for its format', async () => {
  const { checkout, generation, directory } = await fixture(spanFiles);
  write(checkout.root, 'reader.py', spanReader('intermediate_action'));
  const keyed = await observeSync(checkout);
  expect(keyed.runs.map(run => run.route), JSON.stringify(keyed)).toMatchObject([{ route: 'keyed' }]);
  mutateBase(checkout, generation, db => {
    expect(db.prepare('UPDATE resolution_dependency_schedule SET synthesis_span = NULL WHERE synthesis_span IS NOT NULL').run().changes).toBe(1);
    expect(db.prepare('UPDATE synthesis_edge_span SET closed = 0 WHERE closed = 1').run().changes).toBe(1);
  });
  write(checkout.root, 'reader.py', spanReader('alternate_action'));
  const rebuilt = await recordedSync(checkout, directory, true);
  const published = rebuilt.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  write(checkout.root, 'reader.py', spanReader('intermediate_action'));
  const next = await recordedSync(checkout, directory);
  const evidence = JSON.stringify({ keyed, rebuilt, published, next });
  console.log(`R9_B2_SPANLESS_BASE ${evidence}`);
  // Live-route control: the rebuild ran exact replay and published the exact graph without keyed receipts.
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(published?.receipts, evidence).not.toEqual(KEYED_RECEIPTS);
  expect(published?.recordedReason, evidence).not.toBeNull();
  expect(next.outcome, `the next edit after the rebuild over a base without a synthesis span is no format exit: ${evidence}`)
    .toMatchObject({ kind: 'ready' });
  expect(next.record?.route, `the next edit does not leave as IncompatibleOrDamaged: ${evidence}`).toMatch(/^rebuild:/);
  await expectFreshParity(checkout, generation, directory, 'after a base without a synthesis span');
}, 180_000);

// Review2 finding 6: a base whose synthesis proposal receipt has an older version (a base built before the current
// receipt format) is a receipt format the keyed route reads and exact replay does not. The exact rebuild publishes;
// the next edit leaves as IncompatibleOrDamaged (its sync record says `rebuild:`), never as an edit-shape exit.
test.runIf(process.platform === 'linux')('a rebuild over an older synthesis receipt leaves for its format', async () => {
  const { checkout, generation, directory } = await fixture(spanFiles);
  write(checkout.root, 'reader.py', spanReader('intermediate_action'));
  const keyed = await observeSync(checkout);
  expect(keyed.runs.map(run => run.route), JSON.stringify(keyed)).toMatchObject([{ route: 'keyed' }]);
  mutateBase(checkout, generation, db =>
    expect(db.prepare('UPDATE synthesis_proposal_receipt SET version = version - 1').run().changes).toBe(1));
  write(checkout.root, 'reader.py', spanReader('alternate_action'));
  const rebuilt = await recordedSync(checkout, directory, true);
  const published = rebuilt.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  write(checkout.root, 'reader.py', spanReader('intermediate_action'));
  const next = await recordedSync(checkout, directory);
  const evidence = JSON.stringify({ keyed, rebuilt, published, next });
  console.log(`R9_B2_OLDER_SYNTHESIS_RECEIPT ${evidence}`);
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(published?.receipts, evidence).not.toEqual(KEYED_RECEIPTS);
  expect(published?.recordedReason, evidence).not.toBeNull();
  expect(next.outcome, `the next edit after the rebuild over an older synthesis receipt is no format exit: ${evidence}`)
    .toMatchObject({ kind: 'ready' });
  expect(next.record?.route, `the next edit does not leave as IncompatibleOrDamaged: ${evidence}`).toMatch(/^rebuild:/);
  await expectFreshParity(checkout, generation, directory, 'after an older synthesis receipt');
}, 180_000);

// Review MEDIUM-2: the seed takes storage IDs past the base's largest reference ID. This stage's own IDs are small, so
// an ID that leaves the safe integer range comes from the base: damage, not an edit shape. The next edit leaves as
// IncompatibleOrDamaged (its sync record says `rebuild:`).
test.runIf(process.platform === 'linux')('a rebuild over unsafe base reference IDs records damage', async () => {
  const { checkout, generation, directory } = await fixture(pyGo);
  write(checkout.root, 'provider.py', 'def action():\n    return 2\n');
  const keyed = await observeSync(checkout);
  expect(keyed.runs.map(run => run.route), JSON.stringify(keyed)).toMatchObject([{ route: 'keyed' }]);
  // The largest safe ID: the seed's first local storage ID past it is unsafe.
  const unsafe = Number.MAX_SAFE_INTEGER;
  mutateBase(checkout, generation, db => {
    if (!db.prepare(`UPDATE sqlite_sequence SET seq = ? WHERE name = 'unresolved_refs'`).run(unsafe).changes) {
      db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('unresolved_refs', ?)`).run(unsafe);
    }
    expect(db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'unresolved_refs'`).all()).toEqual([{ seq: unsafe }]);
  });
  // The rebuilt file holds a reference, so the seed stores at least one local ID.
  write(checkout.root, 'provider.py', 'def action():\n    return 3\n\ndef other():\n    return action()\n');
  const rebuilt = await recordedSync(checkout, directory, true);
  const published = rebuilt.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  apply(checkout.root, extraPy);
  const next = await recordedSync(checkout, directory);
  const evidence = JSON.stringify({ keyed, rebuilt, published, next });
  console.log(`R9_B2_UNSAFE_BASE_IDS ${evidence}`);
  expect(rebuilt.outcome, evidence).toMatchObject({ kind: 'ready' });
  expect(published?.receipts, evidence).not.toEqual(KEYED_RECEIPTS);
  expect(published?.recordedReason, evidence).not.toBeNull();
  const damage = `the next edit after the rebuild over unsafe base reference IDs is no damage exit: ${evidence}`;
  expect(next.outcome, damage).toMatchObject({ kind: 'ready' });
  expect(next.record?.route ?? '', damage).toMatch(/^rebuild:/);
}, 180_000);

// Review2 finding 5 (b1's M5 condition): proving the owners of an exact rebuild's synthesized edges (provesOwners) tests
// the one case it cannot order; any other error is a defect, and the sync rejects with it. The injection fires
// in that function only, and the test first shows it fired.
test.runIf(process.platform === 'linux')('a TypeError ordering the synthesis seed\'s owners propagates', async () => {
  const row = ROWS['callback synthesis (EventEmitter)']!;
  const { checkout } = await fixture(row.files);
  apply(checkout.root, row.keyed);
  expect((await observeSync(checkout)).runs.map(run => run.route)).toMatchObject([{ route: 'keyed' }]);
  const defect = new TypeError('injected synthesis owner defect');
  const injected = { fired: 0 };
  const original = edgeOrder.synthesisEdgePhase;
  vi.spyOn(edgeOrder, 'synthesisEdgePhase').mockImplementation((...args: Parameters<typeof original>) => {
    if (injected.fired === 0 && /provesOwners/.test(new Error().stack ?? '')) {
      injected.fired++;
      throw defect;
    }
    return original(...args);
  });
  apply(checkout.root, row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const evidence = JSON.stringify({ fired: injected.fired, rebuilt });
  expect(injected.fired, `the injection did not fire: ${evidence}`).toBe(1);
  expect(rebuilt.outcome.kind === 'refused' ? rebuilt.outcome.thrown : rebuilt.outcome,
    `the exact rebuild did not reject with the injected defect: ${evidence}`).toBe(defect);
}, 180_000);

/** A broken invariant, planted in the exact replay's own stage just before the seed check that proves it. */
interface Invariant { plant: (db: SqliteDatabase) => number; at: 'order' | 'synthesis' | 'publish' }
const encodeField = (field: string) => `${field.length}:${Buffer.from(field, 'utf16le').toString('hex')}:`;
const INVARIANTS: Record<string, Invariant> = {
  // resolution_edge_attempts has no rowid: every attempt outside the prerequisite phase becomes an `extends` attempt.
  'hierarchy phase': { at: 'order', plant: db => Number(db.prepare(`UPDATE main.resolution_edge_attempts
    SET kind = 'extends' WHERE phase <> 'prerequisite'`).run().changes) },
  'reference population': { at: 'order', plant: db => Number(db.prepare(`DELETE FROM main.resolution_reference_producers
    WHERE rowid = (SELECT min(rowid) FROM main.resolution_reference_producers)`).run().changes) },
  'node posting': { at: 'order', plant: db =>
    Number(db.prepare(`DELETE FROM main.${DEPENDENCY_POSTINGS} WHERE kind = 'node'`).run().changes) },
  'visible references': { at: 'order', plant: db => Number(db.prepare(`UPDATE main.resolution_reference_producers
    SET outcome = 'failed' WHERE rowid = (SELECT min(rowid) FROM main.resolution_reference_producers WHERE outcome = 'resolved')`).run().changes) },
  // The capture's receipt read: a stage without it (the plant returns none).
  'synthesis receipt': { at: 'synthesis', plant: () => 1 },
  // A derived partition of a pass no synthesis capture writes, in the stage before the seed publishes.
  'synthesis reads': { at: 'synthesis', plant: db => Number(db.prepare(`INSERT INTO main.${DEPENDENCY_POSTINGS} VALUES (?, ?, 0, 0)`)
    .run(DERIVED_PARTITION_POSTING_KIND, `${encodeField('planted')}${encodeField('notSynthesis')}${encodeField('p')}x`).changes) },
  'extraction receipt': { at: 'publish', plant: db => Number(db.prepare(`DELETE FROM main.${EXTRACTION_RECEIPT}`).run().changes) },
};

// Review MEDIUM-2: each check below is one the exact replay's own writes make true (its capture, its scan, its
// extraction receipts), so a failure is an engine defect. The sync rejects with a plain Error: no recorded cause, no
// IncompatibleOrDamaged. Each plant runs inside the seed just before its check, and the test first shows it fired.
test.runIf(process.platform === 'linux').each(Object.keys(INVARIANTS))('a broken seed invariant is a defect: %s', async name => {
  const invariant = INVARIANTS[name]!;
  const row = ROWS['python and go']!;
  const { checkout, generation } = await fixture(row.files);
  apply(checkout.root, row.keyed);
  expect((await observeSync(checkout)).runs.map(run => run.route)).toMatchObject([{ route: 'keyed' }]);
  const injected = { fired: 0 };
  const from = (file: string) => new Error().stack?.includes(file) ?? false;
  let spy: { mockRestore(): void };
  if (invariant.at === 'order') {
    const install = initialPostExtract.installInitialReferenceOrder;
    spy = vi.spyOn(initialPostExtract, 'installInitialReferenceOrder').mockImplementation(db => {
      install(db);
      injected.fired += invariant.plant(db);
    });
  } else if (invariant.at === 'synthesis') {
    const open = synthesisProposals.openSynthesisProposalReceipt;
    spy = vi.spyOn(synthesisProposals, 'openSynthesisProposalReceipt').mockImplementation((db, registry, schema) => {
      if (schema !== 'main' || injected.fired || !from('replay-initial-synthesis')) return open(db, registry, schema);
      injected.fired += invariant.plant(db);
      return name === 'synthesis receipt' ? undefined : open(db, registry, schema);
    });
  } else {
    const read = sourceOrder.readBaseSourcePaths;
    spy = vi.spyOn(sourceOrder, 'readBaseSourcePaths').mockImplementation(db => {
      const paths = read(db);
      if (!injected.fired && from('replay-initial-reference-order')) injected.fired += invariant.plant(db);
      return paths;
    });
  }
  apply(checkout.root, row.rebuilt);
  let rebuilt: Awaited<ReturnType<typeof observeSync>>;
  try { rebuilt = await observeSync(checkout, true); } finally { spy.mockRestore(); }
  const published = rebuilt.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  const thrown = rebuilt.outcome.kind === 'refused' ? rebuilt.outcome.thrown : undefined;
  const evidence = JSON.stringify({ name, fired: injected.fired, rebuilt, published,
    thrown: thrown instanceof Error ? { name: thrown.name, constructor: thrown.constructor.name, message: thrown.message } : String(thrown) });
  console.log(`R9_B2_SEED_INVARIANT ${evidence}`);
  expect(injected.fired, `the plant did not fire: ${evidence}`).toBeGreaterThan(0);
  expect(thrown instanceof Error && thrown.constructor === Error,
    `the exact rebuild took a broken invariant for a cause or damage: ${evidence}`).toBe(true);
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

// Review finding 9: the exact rebuild publishes a post-extract partition only where its reads differ from the base's;
// a reader of the overlay reads the base's partition for every other one (the test above checks what it shows). The
// expected set comes from two bases, not from the seed: the partitions whose reads differ between the fixture's base
// and a base built from the rebuilt tree, counting a partition only one of them has. The rebuild does not touch the
// extra router, so the rebuilt tree has more partitions than the expected set.
test.runIf(process.platform === 'linux')('4.3 exact rebuild publishes only post-extract partitions that differ from the base: a mount prefix (FastAPI)', async () => {
  const row = ROWS['a mount prefix (FastAPI)']!;
  const { checkout, generation } = await fixture({ ...row.files, 'api/users.py': fastapiRouter('/u') });
  apply(checkout.root, row.keyed);
  await observeSync(checkout);
  apply(checkout.root, row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = publishedReceipts(checkout, generation);
  const evidence = JSON.stringify({ rebuilt, published });
  expect(rebuilt.runs, evidence).toMatchObject([{ prior: true, route: { route: 'fallback', reason: 'edit-shape-exit' } }]);
  expect(published, `the exact rebuild published no keyed receipts: ${evidence}`).toEqual({ receipts: KEYED_RECEIPTS, recordedReason: null });
  const overlay = openPublished(checkout, generation);
  let replaced: string[];
  let base: string[];
  try {
    const db = overlay.getDb();
    const masks = db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'derived_dependency_replaced_partition'`).get();
    replaced = masks ? db.prepare(`SELECT pass, partition FROM main.derived_dependency_replaced_partition WHERE boundary = 'post-extract'`)
      .all().map(({ pass, partition }) => JSON.stringify([pass, partition])).sort() : [];
    base = readRows(storedPostExtractReads(db, 'base'));
  } finally { overlay.close(); }
  const shown = readRows(shownPostExtractReads(checkout, generation));
  const fresh = readRows(await freshBasePostExtractReads(checkout.root));
  expect(shown, 'the exact rebuild shows post-extract reads that a base of its tree does not have').toEqual(fresh);
  const byPartition = (rows: string[]) => {
    const partitions = new Map<string, string[]>();
    for (const read of rows) {
      const key = JSON.stringify((JSON.parse(read) as string[]).slice(0, 2));
      partitions.set(key, [...partitions.get(key) ?? [], read]);
    }
    return partitions;
  };
  const before = byPartition(base);
  const after = byPartition(fresh);
  const differing = [...new Set([...before.keys(), ...after.keys()])]
    .filter(key => JSON.stringify(before.get(key) ?? []) !== JSON.stringify(after.get(key) ?? [])).sort();
  const partitions = JSON.stringify({ differing, rebuiltTree: [...after.keys()] });
  expect(differing.length, `the rebuild changed no post-extract partition: ${partitions}`).toBeGreaterThan(0);
  expect(after.size, `the rebuilt tree has no post-extract partition equal to the base's: ${partitions}`).toBeGreaterThan(differing.length);
  const difference = { equalToBase: replaced.filter(key => !differing.includes(key)), missing: differing.filter(key => !replaced.includes(key)) };
  expect(difference, `the exact rebuild publishes post-extract partitions equal to the base's: ${JSON.stringify(difference)}`)
    .toEqual({ equalToBase: [], missing: [] });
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
