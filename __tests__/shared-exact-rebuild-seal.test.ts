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
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Families the exact replay seed does not seal yet (planner's eighteenth change log; B2Lead4, 2027-01-01:
// b2 builds the post-extract seed too).
const EXPECTED_RED: ExpectedRedTable = {
  '4.3 exact rebuild seals keyed receipts: framework post-extract (FastAPI)': { pr: 'b2-seal-pending', reason: /^the exact rebuild published no keyed receipts: \{"keyed"/ },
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
// A Go method declared in another file than its receiver type gets a synthesized `contains` edge
// (goMethodContains), partitioned by the receiver's package directory and type name.
const goOwner = {
  'go.mod': 'module example.com/p\n\ngo 1.22\n', 'store.go': 'package p\n\ntype Store struct{}\n',
  'get.go': 'package p\n\nfunc (s Store) Get() int { return 1 }\n',
  // A call the exact rebuild resolves again (the row checks that the rebuild ran the resolver).
  'use.go': 'package p\n\nfunc Use() int { return Store{}.Get() }\n',
};
const extraTs: Edit = ['extra.ts', 'export function extra(): number { return 1; }\n'];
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
  // The exact rebuild adds a second cross-file method of Store, which changes Store's ownership partition.
  // The next edit removes it, so keyed replay withdraws Store -> Put only by the seeded partition
  // replacement: parity after the next edit fails if the seed did not replace that partition.
  'a cross-file Go method the exact rebuild adds (goMethodContains)': {
    files: goOwner,
    keyed: ['get.go', 'package p\n\nfunc (s Store) Get() int { return 2 }\n'],
    rebuilt: ['put.go', 'package p\n\nfunc (s *Store) Put(v int) {}\n'],
    next: ['put.go', 'package p\n'] },
  // The next edit declares Store again in put.go, after Put: the extractor attaches Put to it, and put.go's
  // Store (first in path order) becomes Get's owner. Keyed replay withdraws store.go's Store -> Get and
  // Store -> Put while both ends stay, which it finds only by the seeded partition's pair reads.
  'a Go receiver type redeclared beside a seeded method (goMethodContains)': {
    files: goOwner,
    keyed: ['get.go', 'package p\n\nfunc (s Store) Get() int { return 2 }\n'],
    rebuilt: ['put.go', 'package p\n\nfunc (s *Store) Put(v int) {}\n'],
    next: ['put.go', 'package p\n\nfunc (s *Store) Put(v int) {}\n\ntype Store struct{}\n'] },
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

// R9Lead-7's decision (b): the seed's `unproved-initial-synthesis-span` is a typed cause only for a base
// older than c3 or a damaged span. A base built at this head certifies its synthesis span, so its exact
// rebuild never records that cause. The damaged-span base is the control that reaches the seed's span
// check; the base sealed with an older synthesis receipt version shows the cause an older base reaches.
const SPAN_CAUSE = 'unproved-initial-synthesis-span';
test.runIf(process.platform === 'linux').each([
  { base: 'built at this head', mutation: null },
  { base: 'with a damaged synthesis span', mutation: 'DELETE FROM synthesis_edge_span WHERE closed = 1' },
  { base: 'sealed with an older synthesis receipt version', mutation: 'UPDATE synthesis_proposal_receipt SET version = version - 1' },
] as const)('the exact rebuild records unproved-initial-synthesis-span only on a damaged or older base: $base', async ({ base, mutation }) => {
  const row = ROWS['callback synthesis (EventEmitter)']!;
  const { checkout, generation, directory } = await fixture(row.files);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'census'));
  write(checkout.root, ...row.keyed);
  const keyed = await observeSync(checkout);
  if (mutation) {
    const database = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
    const mode = fs.statSync(database).mode & 0o777;
    fs.chmodSync(database, mode | 0o200);
    try {
      const db = createDatabase(database).db;
      try {
        expect(db.prepare(mutation).run().changes, mutation).toBe(1);
        db.pragma('journal_mode = DELETE');
      } finally { db.close(); }
    } finally { fs.chmodSync(database, mode); }
  }
  write(checkout.root, ...row.rebuilt);
  const rebuilt = await observeSync(checkout, true);
  const published = rebuilt.outcome.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  write(checkout.root, ...row.next);
  const next = await observeSync(checkout);
  const evidence = JSON.stringify({ base, keyed, rebuilt, published, next });
  console.log(`R9_C3_SYNTHESIS_SPAN ${evidence}`);
  expect(keyed.runs.map(run => run.route), evidence).toMatchObject([{ route: 'keyed' }]);
  expect(rebuilt.outcome.kind, evidence).toBe('ready');
  expect(published, evidence).not.toBeNull();
  if (mutation === null) {
    expect(published!.recordedReason, `a base built at this head recorded ${SPAN_CAUSE}: ${evidence}`).not.toBe(SPAN_CAUSE);
  } else if (base === 'with a damaged synthesis span') {
    expect(published!.recordedReason, `a damaged span did not record ${SPAN_CAUSE}: ${evidence}`).toBe(SPAN_CAUSE);
  } else {
    expect(published!.recordedReason, `an older synthesis receipt sealed the exact rebuild: ${evidence}`).not.toBeNull();
    expect(published!.recordedReason, `an older synthesis receipt recorded ${SPAN_CAUSE}: ${evidence}`).not.toBe(SPAN_CAUSE);
  }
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

// ---------------------------------------------------------------------------
// C3Lead4 measurement for L5SealFix (INFRA-6812 t2b, c3 item (b); scratch on the c3 trial, not for landing).
// For every synthesis pass fixture (C3_PASS_FIXTURES and c4's TAIL_PASS_FIXTURES, enumerated at run time):
// (1) does the base build's span seal (sealBaseSynthesisEdgeSpan) decline the span, and (2) does an exact
// rebuild with the seed close, or stop at unproved-initial-derived-outputs?
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import * as spanSchedule from '../src/shared/replay-dependency-schedule';
import * as initialSynthesis from '../src/shared/replay-initial-synthesis';
import { C3_PASS_FIXTURES } from './shared-synthesis-pass-fixtures';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';

const PROBE_FIXTURES = { ...TAIL_PASS_FIXTURES, ...C3_PASS_FIXTURES };
const PROBE_UNRELATED = 'zz_unrelated/other.py';
const DERIVED_CAUSE = 'unproved-initial-derived-outputs';

function applyEdit(root: string, edit: Record<string, string | null>): void {
  for (const [file, source] of Object.entries(edit)) {
    if (source === null) fs.rmSync(path.join(root, file), { force: true });
    else write(root, file, source);
  }
}

/** The base's span state, read with the seal's own predicate (replay-dependency-schedule.ts sealBaseSynthesisEdgeSpan). */
function probeBaseSpan(checkout: SharedCheckout, generation: string) {
  const database = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const db = createDatabase(database, { readOnly: true }).db;
  try {
    const has = (name: string) => Boolean(db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(name));
    const spanRows = has('synthesis_edge_span') ? db.prepare('SELECT version, after_id, through_id, closed FROM main.synthesis_edge_span').all() : null;
    const scheduleRows = has('resolution_dependency_schedule')
      ? db.prepare('SELECT version, synthesis_span FROM main.resolution_dependency_schedule').all() : null;
    const span = spanRows?.length === 1 ? spanRows[0]! : undefined;
    const otherFinal = has('raw_edge_other_final') ? (db.prepare('SELECT count(*) AS n FROM main.raw_edge_other_final').get()!.n as number) : null;
    const inSpan = (column: string) => span ? `(${column} > ${Number(span.after_id)} AND ${column} <= ${Number(span.through_id)})` : '0';
    const outside = span && otherFinal !== null
      ? (db.prepare(`SELECT count(*) AS n FROM main.raw_edge_other_final f WHERE NOT ${inSpan('f.id')}`).get()!.n as number) : null;
    const offenders = span && otherFinal !== null ? db.prepare(`SELECT e.id, e.kind, json_extract(e.metadata, '$.synthesizedBy') AS synthesizedBy,
        s.name AS source, t.name AS target, e.provenance
      FROM main.raw_edge_other_final f JOIN main.edges e ON e.id = f.id
        LEFT JOIN main.nodes s ON s.id = e.source LEFT JOIN main.nodes t ON t.id = e.target
      WHERE NOT ${inSpan('f.id')}
        AND NOT coalesce(e.kind = 'calls' AND json_type(e.metadata, '$.parameterFlow') = 'text', 0)
        AND NOT EXISTS (SELECT 1 FROM main.resolution_edge_admission a
          WHERE a.edge_id = f.id AND a.uses_final_edge = 1 AND a.outcome = 'inserted')`).all() : null;
    const synthesized = span ? (db.prepare(`SELECT count(*) AS n FROM main.edges e WHERE ${inSpan('e.id')}`).get()!.n as number) : null;
    const state = !spanRows ? 'no-span-table' : !span ? 'no-span-row' : scheduleRows === null ? 'no-schedule'
      : span.closed === 1 && scheduleRows.every(row => row.synthesis_span !== null) ? 'sealed' : 'declined';
    return { state, span: spanRows, schedule: scheduleRows, otherFinal, outsideSpan: outside, synthesizedInSpan: synthesized, offenders };
  } finally { db.close(); }
}

/** One sync's outcome with the refusal's cause chain (a seed refusal wraps its cause). */
async function probeSync(checkout: SharedCheckout, exact: boolean) {
  const runs: (DependencyExecution | null)[] = [];
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await replayOverlay({ ...options, measureReplayWork: true,
      ...(exact ? { forceExactReplay: true, sparsePublicationFallback: 'edit-shape-exit' } : {}) });
    const work: typeof result.replayWork & { dependencyExecution?: DependencyExecution } = result.replayWork;
    runs.push(work.dependencyExecution ?? null);
    return result;
  });
  try {
    const generation = await syncShared(checkout);
    return { kind: 'ready' as const, generation, runs, chain: [] as string[] };
  } catch (error) {
    const chain: string[] = [];
    for (let cause: unknown = error; cause !== undefined && chain.length < 6; cause = (cause as { cause?: unknown })?.cause) {
      chain.push(cause instanceof Error ? `${cause.constructor.name}: ${cause.message}` : String(cause));
      if (!(cause instanceof Error)) break;
    }
    return { kind: 'refused' as const, runs, chain };
  } finally { observed.mockRestore(); }
}

const fixture_ = fixture;
async function probeFixture(pass: string) {
  const fixture = PROBE_FIXTURES[pass]!;
  const files = { ...fixture.files };
  if (!Object.hasOwn(files, PROBE_UNRELATED)) files[PROBE_UNRELATED] = 'def other():\n    return 1\n';
  const { checkout, generation } = await fixture_(files);
  const base = probeBaseSpan(checkout, generation);
  applyEdit(checkout.root, fixture.unrelatedEdit ?? { [PROBE_UNRELATED]: 'def other():\n    return 2\n' });
  const keyed = await probeSync(checkout, false);
  applyEdit(checkout.root, fixture.meetingEdit);
  const rebuilt = await probeSync(checkout, true);
  const published = rebuilt.kind === 'ready' ? publishedReceipts(checkout, generation) : null;
  const derivedOutputs = published?.recordedReason === DERIVED_CAUSE || rebuilt.chain.some(line => line.includes(DERIVED_CAUSE));
  return { pass, base, keyed, rebuilt, published, derivedOutputs };
}

test.runIf(process.platform === 'linux')('c3 span probe population: every registry pass has a fixture', () => {
  const registry = SYNTH_PASSES.map(pass => pass.name);
  const record = { registry: registry.length, fixtures: Object.keys(PROBE_FIXTURES).length,
    c3: Object.keys(C3_PASS_FIXTURES).length, tail: Object.keys(TAIL_PASS_FIXTURES).length,
    missing: registry.filter(pass => !Object.hasOwn(PROBE_FIXTURES, pass)),
    extra: Object.keys(PROBE_FIXTURES).filter(pass => !registry.includes(pass)) };
  console.log(`R9_C3_SPAN_PROBE_POPULATION ${JSON.stringify(record)}`);
  expect(record.missing, JSON.stringify(record)).toEqual([]);
  expect(record.fixtures, JSON.stringify(record)).toBeGreaterThan(0);
});

test.runIf(process.platform === 'linux').each(Object.keys(PROBE_FIXTURES))('c3 span probe: %s', async pass => {
  // Pass-through: count the hidden base synthesized edges the seed explains (the closure check's input).
  const capture = initialSynthesis.captureInitialSynthesis;
  const explained: number[] = [];
  vi.spyOn(initialSynthesis, 'captureInitialSynthesis').mockImplementation(db => {
    const real = capture(db);
    return { ...real, prepare() {
      const seed = real.prepare();
      if (!('publish' in seed)) return seed;
      return { publish() {
        const out = seed.publish();
        explained.push(Number(db.prepare(`SELECT count(*) AS n FROM temp.${out.explainedBaseEdges}`).get()!.n));
        return out;
      } };
    } };
  });
  const record = { ...await probeFixture(pass), explained };
  const evidence = JSON.stringify(record);
  console.log(`R9_C3_SPAN_PROBE ${evidence}`);
  // The live-route control: the rebuild took exact replay.
  expect(record.rebuilt.runs, evidence).toMatchObject([{ route: 'fallback', reason: 'edit-shape-exit' }]);
  expect(record.base.state, `the span seal did not seal this base: ${evidence}`).toBe('sealed');
  expect(record.derivedOutputs, `the exact rebuild stopped at ${DERIVED_CAUSE}: ${evidence}`).toBe(false);
}, 180_000);

// Control (1): a planted raw_edge_other_final edge outside the span, with no admission row, during the base
// build. The probe must read the seal's decline.
test.runIf(process.platform === 'linux')('c3 span probe control: a planted unadmitted edge outside the span declines the seal', async () => {
  const seal = spanSchedule.sealBaseSynthesisEdgeSpan;
  let planted: number | undefined;
  vi.spyOn(spanSchedule, 'sealBaseSynthesisEdgeSpan').mockImplementation(db => {
    db.prepare(`INSERT INTO main.edges (source, target, kind, line, col)
      SELECT source, target, 'references', 999999, 999999 FROM main.edges ORDER BY id LIMIT 1`).run();
    planted = db.prepare('SELECT max(id) AS id FROM main.edges').get()!.id as number;
    db.prepare('INSERT INTO main.raw_edge_other_final VALUES (?)').run(planted);
    seal(db);
  });
  const record = await probeFixture(Object.keys(PROBE_FIXTURES)[0]!);
  const evidence = JSON.stringify({ planted, ...record });
  console.log(`R9_C3_SPAN_PROBE_CONTROL_DECLINE ${evidence}`);
  expect(planted, evidence).toBeDefined();
  expect(record.base.state, evidence).toBe('declined');
  expect(record.base.offenders?.map(row => row.id), evidence).toContain(planted);
}, 180_000);

// Control (2): the seed's explained base edges emptied. A meeting edit that hides a base synthesized edge
// then leaves it unexplained, and the probe must read unproved-initial-derived-outputs.
test.runIf(process.platform === 'linux')('c3 span probe control: an unexplained hidden base edge reaches unproved-initial-derived-outputs', async () => {
  const capture = initialSynthesis.captureInitialSynthesis;
  let emptied = 0;
  vi.spyOn(initialSynthesis, 'captureInitialSynthesis').mockImplementation(db => {
    const real = capture(db);
    return { ...real, prepare() {
      const seed = real.prepare();
      if (!('publish' in seed)) return seed;
      return { publish() {
        const out = seed.publish();
        emptied += Number(db.prepare(`DELETE FROM temp.${out.explainedBaseEdges}`).run().changes);
        return out;
      } };
    } };
  });
  const record = await probeFixture('fieldEdges');
  const evidence = JSON.stringify({ emptied, ...record });
  console.log(`R9_C3_SPAN_PROBE_CONTROL_DERIVED ${evidence}`);
  expect(emptied, evidence).toBeGreaterThan(0);
  expect(record.derivedOutputs, evidence).toBe(true);
}, 180_000);
