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
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as edgeOrder from '../src/shared/replay-synthesis-edge-order';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Families the exact replay seed does not seal yet (planner's eighteenth change log; B2Lead4, 2027-01-01:
// b2 builds the post-extract seed too).
const EXPECTED_RED: ExpectedRedTable = {
  '4.3 exact rebuild seals keyed receipts: framework post-extract (FastAPI)': { pr: 'b2-seal-pending', reason: /^the exact rebuild published no keyed receipts: \{"keyed"/ },
  // Review MEDIUM-2 (L5Review): the recorded cause is an open string, so any stored value reads as an edit shape.
  'a recorded cause outside the closed list is damage': { pr: 'b2',
    reason: /^the next edit took a foreign recorded cause for an edit shape: .*EditShapeFallback: not-a-recorded-cause/s },
  'a rebuild over a damaged synthesis span records damage': { pr: 'b2',
    reason: /^the next edit after the rebuild over a damaged synthesis span is no damage exit: .*EditShapeFallback: unproved-initial-synthesis-span/s },
  // Ruling 211 (R9Lead-7): c3 stores goMethodContains's derived pair reads, and b2's synthesis seed then seals a
  // changed Go method-ownership partition. Until then the rebuild records `unproved-initial-go-ownership-order`.
  '4.3 exact rebuild seals keyed receipts: Go method ownership added': { pr: 'c3',
    reason: /^the exact rebuild published no keyed receipts: .*"recordedReason":"unproved-initial-go-ownership-order"/s },
  '4.3 exact rebuild seals keyed receipts: Go method ownership shifted': { pr: 'c3',
    reason: /^the exact rebuild published no keyed receipts: .*"recordedReason":"unproved-initial-go-ownership-order"/s },
  // Review2 finding 4: a base that records no synthesis span is an older format, not an edit shape.
  'a rebuild over a base that records no synthesis span leaves for its format': { pr: 'b2',
    reason: /^the next edit after the rebuild over a base without a synthesis span is no format exit: .*EditShapeFallback: unproved-initial-synthesis-span/s },
  // Review2 finding 5 (b1's M5 condition): a bare catch turned every error ordering the seed's owners into a cause.
  'a TypeError ordering the synthesis seed\'s owners propagates': { pr: 'b2',
    reason: /^the exact rebuild did not reject with the injected defect: .*"kind":"ready"/s },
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

type Edit = readonly [file: string, source: string];
interface Row { files: Record<string, string>; keyed: Edit; rebuilt: Edit; next: Edit }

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
const subjectFiles = {
  'decoy0.ts': 'export class Decoy0 { draw0(): void {} }\n', 'base0.ts': 'export class Base0 {}\n',
  'subject0.ts': "import { Base0 } from './base0';\nexport class Subject0 extends Base0 {}\n",
  'other.ts': 'export function other(): number { return 1; }\n',
};
// The conformance pass defers `new Subject0().draw0()`: draw0 is on no supertype of Subject0.
const deferredReader = "import { Subject0 } from './subject0';\nexport function cold0() { new Subject0().draw0(); }\n";
const extraTs: Edit = ['extra.ts', 'export function extra(): number { return 1; }\n'];
const extraPy: Edit = ['extra.py', 'def extra():\n    return 1\n'];

const goMod = 'module example.com/p\n\ngo 1.22\n';
const otherGo = (n: number): Edit => ['other.go', `package p\n\nfunc other() int { return ${n} }\n`];
const goOwnership = { 'go.mod': goMod, 't.go': 'package p\n\ntype T struct{}\n', 'm.go': 'package p\n\nfunc (T) M() {}\n',
  'other.go': otherGo(1)[1] };
const extraGo: Edit = ['extra.go', 'package p\n\nfunc extra() int { return 1 }\n'];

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
  // Conformance resolves the deferred call to Decoy0::draw0 through the re-exported supertype. The next
  // edit makes Base0 its own class, so keyed replay must withdraw that edge by the seeded deferred attempt.
  'the next edit withdraws a resolved deferred edge': {
    files: {
      'decoy0.ts': 'export class Decoy0 { draw0(): void {} }\n', 'parent0.ts': "export { Decoy0 as Base0 } from './decoy0';\n",
      'subject0.ts': "import { Base0 } from './parent0';\nexport class Subject0 extends Base0 {}\n",
      'other.ts': 'export function other(): number { return 1; }\n', 'reader0.ts': deferredReader,
    },
    keyed: ['other.ts', 'export function other(): number { return 2; }\n'],
    rebuilt: ['other.ts', 'export function other(): number { return 3; }\n'],
    next: ['parent0.ts', 'export class Base0 {}\n'] },
  // goMethodContains links a method to its struct across files: the rebuild changes that partition.
  'Go method ownership added': { files: goOwnership, keyed: otherGo(2),
    rebuilt: ['m2.go', 'package p\n\nfunc (T) N() {}\n'], next: extraGo },
  'Go method ownership shifted': { files: goOwnership, keyed: otherGo(2),
    rebuilt: ['m.go', 'package p\n\n// shifted\nfunc (T) M() {}\n'], next: extraGo },
};

// Repair plan 4.3 through exact replay: the exact rebuild seals the keyed receipts, the next edit is
// keyed and the next unchanged sync keeps the overlay (zero replay runs, zero resolveOne calls).
test.runIf(process.platform === 'linux').each(Object.keys(ROWS))('4.3 exact rebuild seals keyed receipts: %s', async name => {
  const row = ROWS[name]!;
  const { checkout, generation, directory } = await fixture(row.files);
  write(checkout.root, ...row.keyed);
  const keyed = await observeSync(checkout);
  write(checkout.root, ...row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = publishedReceipts(checkout, generation);
  await expectFreshParity(checkout, generation, directory, `${name}: exact rebuild`);
  write(checkout.root, ...row.next);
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
  write(checkout.root, ...row.keyed);
  await observeSync(checkout);
  write(checkout.root, ...row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = publishedReceipts(checkout, generation);
  write(checkout.root, ...row.next);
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

// Review MEDIUM-2: the cause an exact rebuild records is read back by the next edit's predecessor proof. A stored
// value that no writer stores is damage: the next edit leaves as IncompatibleOrDamaged (its sync record says
// `rebuild:`) and rebuilds from the base, never as an edit-shape exit named by whatever the overlay holds.
test.runIf(process.platform === 'linux')('a recorded cause outside the closed list is damage', async () => {
  const { checkout, generation, directory } = await fixture(pyGo);
  write(checkout.root, 'provider.py', 'def action():\n    return 2\n');
  const keyed = await observeSync(checkout);
  // Control: without the planted value the next edit is keyed.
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

// Review MEDIUM-2: a cause that is damage, not an edit shape. The base's schedule records a sealed synthesis span
// that its span row no longer certifies (F9). The keyed route refuses that base as IncompatibleOrDamaged and the
// sync rebuilds through exact replay, which publishes the exact graph without keyed receipts. The next edit must
// leave for the same damage the keyed route found on this base, not as an edit shape.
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
  expect(next.outcome, `the next edit after the rebuild over a damaged synthesis span is no damage exit: ${evidence}`)
    .toMatchObject({ kind: 'ready' });
  expect(next.runs.length, `the next edit replayed nothing: ${evidence}`).toBe(1);
  expect(next.record?.route, `the next edit does not leave for the damage the keyed route found: ${evidence}`).toBe(damaged.record?.route);
  await expectFreshParity(checkout, generation, directory, 'after a damaged synthesis span');
}, 180_000);

/** Change the published base in place (a damaged or older base), as the base's writer never does. */
function mutateBase(checkout: SharedCheckout, generation: string, change: (db: SqliteDatabase) => void): void {
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const mode = fs.statSync(base).mode & 0o777;
  fs.chmodSync(base, mode | 0o200);
  try {
    const db = createDatabase(base).db;
    try {
      change(db);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
}

// Review2 finding 4: a base whose schedule records no synthesis span (an engine older than the span seal, whose
// span row stays open) certifies no span, so the seed cannot seal over it. That is the base's format, not the
// edit's shape: the next edit leaves as IncompatibleOrDamaged (its sync record says `rebuild:`) and rebuilds from
// the base, never as an edit-shape exit.
test.runIf(process.platform === 'linux')('a rebuild over a base that records no synthesis span leaves for its format', async () => {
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
  expect(published?.receipts, evidence).toEqual([]);
  expect(next.outcome, `the next edit after the rebuild over a base without a synthesis span is no format exit: ${evidence}`)
    .toMatchObject({ kind: 'ready' });
  expect(next.runs.length, `the next edit replayed nothing: ${evidence}`).toBe(1);
  expect(next.record?.route, `the next edit does not leave as IncompatibleOrDamaged: ${evidence}`).toMatch(/^rebuild:/);
  await expectFreshParity(checkout, generation, directory, 'after a base without a synthesis span');
}, 180_000);

// Review2 finding 5 (b1's M5 condition): ordering the synthesized edges of an exact rebuild (synthesisOwners) tests
// the one case it cannot order; any other error is a defect, and the sync rejects with it. The injection fires
// in that function only, and the test first shows it fired.
test.runIf(process.platform === 'linux')('a TypeError ordering the synthesis seed\'s owners propagates', async () => {
  const row = ROWS['callback synthesis (EventEmitter)']!;
  const { checkout } = await fixture(row.files);
  write(checkout.root, ...row.keyed);
  expect((await observeSync(checkout)).runs.map(run => run.route)).toMatchObject([{ route: 'keyed' }]);
  const defect = new TypeError('injected synthesis owner defect');
  const injected = { fired: 0 };
  const original = edgeOrder.synthesisEdgePhase;
  vi.spyOn(edgeOrder, 'synthesisEdgePhase').mockImplementation((...args: Parameters<typeof original>) => {
    if (injected.fired === 0 && /synthesisOwners/.test(new Error().stack ?? '')) {
      injected.fired++;
      throw defect;
    }
    return original(...args);
  });
  write(checkout.root, ...row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const evidence = JSON.stringify({ fired: injected.fired, rebuilt });
  expect(injected.fired, `the injection did not fire: ${evidence}`).toBe(1);
  expect(rebuilt.outcome.kind === 'refused' ? rebuilt.outcome.thrown : rebuilt.outcome,
    `the exact rebuild did not reject with the injected defect: ${evidence}`).toBe(defect);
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
