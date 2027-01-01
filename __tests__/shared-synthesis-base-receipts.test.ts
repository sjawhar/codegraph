/**
 * D6 step 1 at base build (INFRA-6812 R9, PR c3; design section 3.1, risks 7.1,
 * 7.5 and 7.10; ruling 211, decision A).
 *
 * - Every `SYNTH_PASSES` entry, enumerated at run time from the evaluator
 *   registry, stores a receipt of its evaluator's version and the reads of its
 *   gate, gated-out passes included; a pass whose gate holds stores derived reads.
 * - A base sealed before c3 (an older synthesis receipt version) refuses the
 *   next edit's synthesis with `unproved-synthesis-proposal-receipt`, and the
 *   fallback publishes a graph equal to a fresh index; a base sealed at the head
 *   does not refuse for that reason (the control).
 * - A capture failure while the base seals its synthesis fails the base build
 *   instead of sealing a base with no reads.
 * - Capture on and off give the same synthesized edges in the same order (the
 *   registry's first-seen merge), and a pool worker returns the reads and
 *   proposals the main thread captures for each open pass.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { createYielder } from '../src/resolution/cooperative-yield';
import { ReferenceResolver } from '../src/resolution/index';
// A namespace import, so this file loads at a head without the registry and its tests fail for that reason.
import * as evaluators from '../src/resolution/synthesis-pass-evaluators';
import type { SynthPassRun } from '../src/resolution/synthesis-pass-evaluators';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as resolutionDependencies from '../src/shared/resolution-dependencies';
import { seekDerivedReadsByPartition, type DerivedRead } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { openSynthesisProposalReceipt } from '../src/shared/synthesis-proposals';

const directories: string[] = [];

beforeEach(() => {
  // The native scorer is built by the bundle tests. Traversal uses real SQLite without FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function write(root: string, files: Record<string, string>): void {
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
}

/** Several languages, so some gates hold and some do not, with edges from several passes. */
const POLYGLOT: Record<string, string> = {
  'src/bus.ts': [
    "import { EventEmitter } from 'events';",
    'export const bus = new EventEmitter();',
    'export function onPing() {}',
    "bus.on('ping', onPing);",
    "export function fire() { bus.emit('ping'); }",
    '',
  ].join('\n'),
  'src/observer.ts': [
    'export class Scene {',
    '  private callbacks: Array<() => void> = [];',
    '  onUpdate(cb: () => void) { this.callbacks.push(cb); }',
    '  triggerUpdate() { for (const cb of this.callbacks) cb(); }',
    '}',
    'export class View {',
    '  scene = new Scene();',
    '  constructor() { this.scene.onUpdate(this.triggerRender); }',
    '  triggerRender() {}',
    '}',
    '',
  ].join('\n'),
  'src/app.tsx': 'export function Child() { return <div />; }\nexport function Parent() { return <Child />; }\n',
  'go.mod': 'module example.com/polyglot\n\ngo 1.22\n',
  'main.go': [
    'package main',
    'type Runner interface{ Run() }',
    'type Handler struct{ RefreshF func() }',
    'func (h *Handler) refresh() {}',
    'func New() *Handler { h := &Handler{}; h.RefreshF = h.refresh; return h }',
    'func (h *Handler) Run() { h.RefreshF() }',
    '',
  ].join('\n'),
  'tasks.py': 'from celery import shared_task\n\n@shared_task\ndef send_email(x):\n    return x\n\ndef trigger():\n    send_email.delay(1)\n',
  'ops.c': [
    'typedef void (*cb_t)(void);',
    'static void handler(void) {}',
    'struct ops { cb_t fn; };',
    'static struct ops table = { .fn = handler };',
    'void dispatch(struct ops *o) { o->fn(); }',
    '',
  ].join('\n'),
  'src/Thing.java': 'public class Thing {\n  void run() { helper(); }\n  void helper() {}\n}\n',
  'lib/thing.rb': 'class Thing\n  def run\n    helper\n  end\n\n  def helper\n  end\nend\n',
};

async function indexProject(root: string, capture: boolean): Promise<void> {
  const graph = await CodeGraph.init(root, { silent: true });
  try {
    const indexed = await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture });
    if (!indexed.success || indexed.filesErrored !== 0) throw new Error(`UNKNOWN: the fixture did not index: ${JSON.stringify(indexed)}`);
  } finally { graph.close(); }
}

function decodeFields(key: string): string[] {
  const fields: string[] = [];
  for (let offset = 0; offset < key.length;) {
    const colon = key.indexOf(':', offset);
    const units = Number(key.slice(offset, colon));
    const end = colon + 1 + units * 4;
    fields.push(Buffer.from(key.slice(colon + 1, end), 'hex').toString('utf16le'));
    offset = end + 1;
  }
  return fields;
}

/** Every derived read stored in the database, from its partition postings (no list of boundaries or passes). */
function allDerivedReads(db: SqliteDatabase, schema = 'main'): DerivedRead[] {
  return (db.prepare(`SELECT key, empty FROM ${schema}.${resolutionDependencies.DEPENDENCY_POSTINGS}
    WHERE kind = ? AND producer = 0`).all(resolutionDependencies.DERIVED_PARTITION_POSTING_KIND) as Array<{ key: string; empty: number }>)
    .map(({ key, empty }) => {
      const [boundary, pass, partition, lookupKind, lookupKey] = decodeFields(key) as [string, string, string, string, string];
      return { boundary, pass, partition, lookupKind, lookupKey, empty: Boolean(empty) };
    });
}

test('every registry pass stores a receipt of its version and its gate reads; an open gate stores derived reads', async () => {
  expect(typeof evaluators.synthPassEvaluators, 'the evaluator registry exists').toBe('function');
  const { RECEIPT_PARTITION, SYNTH_PASS_BOUNDARY, SYNTH_PASS_RECEIPT, readSynthPassReceipt } = evaluators;
  const registry = evaluators.synthPassEvaluators();
  const root = path.join(scratch('codegraph-c3-receipts-'), 'project');
  write(root, POLYGLOT);
  await indexProject(root, true);
  const file = getDatabasePath(root);
  const db = createDatabase(file, { readOnly: true }).db;
  try {
    const languages = new QueryBuilder(db).getDistinctFileLanguages();
    const stored = allDerivedReads(db);
    expect(stored.length, 'derived reads in the base').toBeGreaterThan(0);
    expect(registry.map(evaluator => evaluator.pass), 'one evaluator per registry entry')
      .toEqual(SYNTH_PASSES.map(pass => pass.name));
    expect(openSynthesisProposalReceipt(db, SYNTH_PASSES.map(pass => pass.name), 'main'), 'the synthesis receipt opens').toBeDefined();
    const prior = { byPartition: (boundary: string, pass: string, partition: string) =>
      seekDerivedReadsByPartition(db, 'main', boundary, pass, partition) };
    const problems: string[] = [];
    const open: string[] = [];
    const closed: string[] = [];
    for (const [i, evaluator] of registry.entries()) {
      const receiptRows = stored.filter(read => read.boundary === SYNTH_PASS_BOUNDARY && read.pass === evaluator.pass &&
        read.partition === RECEIPT_PARTITION);
      const receipt = readSynthPassReceipt(prior, evaluator.pass);
      const versions = receiptRows.filter(read => read.lookupKind === SYNTH_PASS_RECEIPT).map(read => read.lookupKey);
      if (receipt?.version !== evaluator.version || JSON.stringify(versions) !== JSON.stringify([String(evaluator.version)])) {
        problems.push(`${evaluator.pass}: receipt ${JSON.stringify(receipt)} rows ${JSON.stringify(versions)}, wanted version ${evaluator.version}`);
        continue;
      }
      // The stored gate reads decide the gate: a has() that answers only from them gives the gate's own answer,
      // and each stored read says whether the project has its language.
      const gateRows = new Map(receiptRows.filter(read => read.lookupKind === 'language-kind')
        .map(read => [JSON.parse(read.lookupKey)[0] as string, read] as const));
      const wrong = [...gateRows].filter(([language, read]) => read.empty === languages.has(language)).map(([language]) => language);
      if (wrong.length) problems.push(`${evaluator.pass}: gate reads with the wrong presence: ${wrong.join(', ')}`);
      const unstored: string[] = [];
      const fromReads = SYNTH_PASSES[i]!.gate((...ls) => ls.some(language => {
        const read = gateRows.get(language);
        if (!read) unstored.push(language);
        return read ? !read.empty : languages.has(language);
      }));
      const gateOpen = SYNTH_PASSES[i]!.gate((...ls) => ls.some(language => languages.has(language)));
      (gateOpen ? open : closed).push(evaluator.pass);
      if (unstored.length || fromReads !== gateOpen) {
        problems.push(`${evaluator.pass}: gate asked ${JSON.stringify(unstored)} with no stored read; from reads ${fromReads}, gate ${gateOpen}`);
      }
      const boundaries = new Set(receipt.boundaries);
      const derived = stored.filter(read => read.pass === evaluator.pass && boundaries.has(read.boundary) &&
        !(read.boundary === SYNTH_PASS_BOUNDARY && read.partition === RECEIPT_PARTITION));
      if (gateOpen && derived.length === 0) problems.push(`${evaluator.pass}: gate open, no derived read under ${[...boundaries].join(', ')}`);
    }
    console.log(`C3_BASE_RECEIPTS ${JSON.stringify({ languages: [...languages].sort(), open: open.length, closed: closed.length, problems: problems.length })}`);
    // Both kinds of pass are in this fixture, or the test says nothing about one of them.
    expect(open.length, 'passes whose gate holds').toBeGreaterThan(0);
    expect(closed.length, 'passes whose gate does not hold').toBeGreaterThan(0);
    expect(problems).toEqual([]);
  } finally { db.close(); }
  // A pass whose receipt is gone (a base sealed before the pass had one) opens no synthesis receipt.
  const copy = path.join(scratch('codegraph-c3-receipt-absent-'), 'codegraph.db');
  for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(file + suffix)) fs.copyFileSync(file + suffix, copy + suffix);
  const mutable = createDatabase(copy).db;
  try {
    const [first] = SYNTH_PASSES;
    const receiptKeys = (mutable.prepare(`SELECT kind, key FROM ${resolutionDependencies.DEPENDENCY_POSTINGS}
      WHERE kind IN (?, ?) AND producer = 0`).all(resolutionDependencies.DERIVED_LOOKUP_POSTING_KIND,
      resolutionDependencies.DERIVED_PARTITION_POSTING_KIND) as Array<{ kind: string; key: string }>)
      .filter(({ key }) => {
        const fields = decodeFields(key);
        return fields[0] === SYNTH_PASS_BOUNDARY && fields[1] === first!.name && fields.includes(SYNTH_PASS_RECEIPT);
      });
    expect(receiptKeys.length, `${first!.name}'s receipt postings`).toBeGreaterThan(0);
    expect(openSynthesisProposalReceipt(mutable, SYNTH_PASSES.map(pass => pass.name), 'main'), 'the copy opens before the delete').toBeDefined();
    const remove = mutable.prepare(`DELETE FROM ${resolutionDependencies.DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ? AND producer = 0`);
    for (const { kind, key } of receiptKeys) remove.run(kind, key);
    expect(openSynthesisProposalReceipt(mutable, SYNTH_PASSES.map(pass => pass.name), 'main'), 'a missing pass receipt').toBeUndefined();
  } finally { mutable.close(); }
}, 120_000);

const repo = 'github.com/example/c3-base-receipts';
const readerPath = 'reader.py';
const providerPath = 'changing_provider.py';
const reader = (target: string) => `import changing_provider\n\ndef read_provider():\n    return changing_provider.${target}()\n`;
const SYNC_FILES: Record<string, string> = {
  [providerPath]: 'def existing_action():\n    return 1\n\ndef alternate_action():\n    return 2\n',
  [readerPath]: reader('existing_action'),
  'go.mod': 'module example.com/background\n\ngo 1.22\n',
  'owners.go': 'package background\ntype Alpha struct{}\ntype Firster interface{ First() }\n',
  'methods.go': 'package background\nfunc (*Alpha) First() {}\n',
};

async function sharedFixture() {
  const directory = scratch('codegraph-c3-receipt-sync-');
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  write(path.join(config, 'codegraph'), { 'shared.json': JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }) });
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, SYNC_FILES);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('UNKNOWN: the shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation, directory, base: path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db') };
}

function mutateBase(base: string, mutate: (db: SqliteDatabase) => void): void {
  const mode = fs.statSync(base).mode;
  fs.chmodSync(base, mode | 0o200);
  try {
    const { db } = createDatabase(base);
    try {
      mutate(db);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(base, mode); }
}

interface DependencyExecution { route: 'keyed' | 'fallback'; reason?: string }

/** The route and reason of each replay one sync ran, or the error it threw. */
async function syncRoutes(checkout: SharedCheckout): Promise<string> {
  const runs: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  try {
    const error = await syncShared(checkout).then(() => undefined, (failure: unknown) => failure ?? 'undefined error');
    if (error !== undefined) return `error: ${error instanceof Error ? error.message : String(error)}`;
  } finally { observed.mockRestore(); }
  if (!runs.length) return 'kept';
  return runs.map(result => {
    const execution = (result.replayWork as { dependencyExecution?: DependencyExecution }).dependencyExecution;
    return execution === undefined ? 'old builder' : execution.route === 'keyed' ? 'keyed' : `fallback ${execution.reason}`;
  }).join(' then ');
}

/**
 * 'equal', or the first line of how the published overlay differs from a fresh
 * index of the same commit with the same uncommitted edit (a clone, so the fresh
 * index records the commit and the dirty paths the overlay records, as the
 * shared-sync parity tests' oracle does).
 */
async function freshParity(checkout: SharedCheckout, directory: string, label: string, edit: Record<string, string>): Promise<string> {
  const freshRoot = path.join(fs.mkdtempSync(path.join(directory, 'fresh-')), 'checkout');
  git(directory, ['clone', '-q', '--no-hardlinks', checkout.root, freshRoot]);
  write(freshRoot, edit);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, 'unused-store'));
  try { await indexProject(freshRoot, false); } finally { vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, 'store')); }
  const fresh = createDatabase(getDatabasePath(freshRoot), { readOnly: true }).db;
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`UNKNOWN: the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
  try {
    compareRows(fresh, connection.getDb(), 'temp', label, { published: true, zero: ['unresolved_refs'] });
    return 'equal';
  } catch (error) {
    return `differs: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`;
  } finally { connection.close(); fresh.close(); }
}

const RECEIPT_REFUSAL = 'fallback unproved-synthesis-proposal-receipt';

test.runIf(process.platform === 'linux').each([2, 3, 4])(
  'ruling 211: a base sealed with synthesis receipt version %i (before c3) refuses the next edit\'s synthesis', async version => {
    const { checkout, directory, base } = await sharedFixture();
    mutateBase(base, db => {
      expect(db.prepare('UPDATE synthesis_proposal_receipt SET version = ?').run(version).changes).toBe(1);
    });
    const edit = { [readerPath]: reader('alternate_action') };
    write(checkout.root, edit);
    const routes = await syncRoutes(checkout);
    const parity = routes.startsWith('error') ? 'not compared' : await freshParity(checkout, directory, `version ${version}`, edit);
    console.log(`C3_RULING_211 ${JSON.stringify({ version, routes, parity })}`);
    // The refusal comes before any activity decision, so no pass is read as inactive;
    // the fallback rebuilds the overlay, which equals a fresh index.
    expect({ routes, parity }).toEqual({ routes: RECEIPT_REFUSAL, parity: 'equal' });
  }, 180_000);

test.runIf(process.platform === 'linux')(
  'ruling 211 control: a base sealed at the head does not refuse the next edit for its synthesis receipt', async () => {
    const { checkout, directory } = await sharedFixture();
    const edit = { [readerPath]: reader('alternate_action') };
    write(checkout.root, edit);
    const routes = await syncRoutes(checkout);
    const parity = routes.startsWith('error') ? 'not compared' : await freshParity(checkout, directory, 'head base', edit);
    console.log(`C3_RULING_211_CONTROL ${JSON.stringify({ routes, parity })}`);
    expect(routes).not.toContain('unproved-synthesis-proposal-receipt');
    expect(routes.startsWith('error'), routes).toBe(false);
    expect(parity).toBe('equal');
  }, 180_000);

test('a capture failure while the base seals its synthesis fails the base build', async () => {
  const root = path.join(scratch('codegraph-c3-seal-failure-'), 'project');
  write(root, POLYGLOT);
  const registry = new Set(SYNTH_PASSES.map(pass => pass.name));
  const writeDerivedReads = resolutionDependencies.writeDerivedReads;
  let planted = 0;
  vi.spyOn(resolutionDependencies, 'writeDerivedReads').mockImplementation((db, reads) => {
    const batch = [...reads];
    if (batch.some(read => registry.has(read.pass))) {
      planted++;
      throw new Error('planted synthesis capture failure');
    }
    return writeDerivedReads(db, batch);
  });
  const graph = await CodeGraph.init(root, { silent: true });
  let outcome: string;
  try {
    outcome = await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }).then(
      result => (result.success ? 'succeeded' : `failed: ${JSON.stringify(result.errors)}`),
      (error: unknown) => `threw: ${error instanceof Error ? error.message : String(error)}`);
  } finally { graph.close(); }
  console.log(`C3_SEAL_FAILURE ${JSON.stringify({ planted, outcome })}`);
  // The plant was reached: the seal wrote a synthesis pass's reads.
  expect(planted, 'synthesis read batches the plant refused').toBeGreaterThan(0);
  expect(outcome).not.toBe('succeeded');
}, 120_000);

/** The synthesized edges of an index, by endpoint names, in insertion (merge) order. */
function synthesizedEdges(db: SqliteDatabase): string[] {
  return (db.prepare(`SELECT s.file_path || ':' || s.name || ':' || s.start_line AS source,
      t.file_path || ':' || t.name || ':' || t.start_line AS target, e.kind, e.line, e.col, e.metadata, e.provenance
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE json_extract(e.metadata, '$.synthesizedBy') IS NOT NULL ORDER BY e.id`).all())
    .map(row => JSON.stringify(row));
}

test('capture on and off give the same synthesized edges in the same order', async () => {
  const directory = scratch('codegraph-c3-capture-parity-');
  const captured = path.join(directory, 'captured');
  const plain = path.join(directory, 'plain');
  write(captured, POLYGLOT);
  write(plain, POLYGLOT);
  await indexProject(captured, true);
  await indexProject(plain, false);
  const on = createDatabase(getDatabasePath(captured), { readOnly: true }).db;
  const off = createDatabase(getDatabasePath(plain), { readOnly: true }).db;
  try {
    const withCapture = synthesizedEdges(on);
    const without = synthesizedEdges(off);
    const producers = new Set(without.map(row => JSON.parse(JSON.parse(row).metadata).synthesizedBy));
    console.log(`C3_CAPTURE_PARITY ${JSON.stringify({ edges: without.length, producers: [...producers].sort() })}`);
    // Edges from more than one pass, or the merge order across passes is not exercised.
    expect(producers.size, 'passes that emitted an edge').toBeGreaterThan(1);
    expect(withCapture).toEqual(without);
  } finally { on.close(); off.close(); }
}, 180_000);

const distPool = path.resolve('dist/resolution/resolver-pool.js');

/** A pass's run as two evaluations compare it: its edges and proposals in order, its reads as a set. */
function comparableRun(run: SynthPassRun) {
  return {
    edges: run.edges.map(edge => JSON.stringify(edge)),
    reads: (run.capture?.reads ?? []).map(read => JSON.stringify(read)).sort(),
    proposals: (run.capture?.proposals ?? []).map(proposal => JSON.stringify(proposal)),
  };
}

// A base build that captures never starts the pool (resolution/index.ts createPool
// declines while reference witnesses are captured), so a worker's capture is asked
// here directly: a real worker, built from this commit, against the main thread.
test.runIf(fs.existsSync(distPool))(
  'a pool worker returns the reads and proposals the main thread captures for each open pass', async () => {
    const root = path.join(scratch('codegraph-c3-pool-capture-'), 'project');
    write(root, POLYGLOT);
    await indexProject(root, false);
    const file = getDatabasePath(root);
    vi.stubEnv('CODEGRAPH_RESOLVE_WORKERS', '1');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ResolverPool } = require('../dist/resolution/resolver-pool') as typeof import('../src/resolution/resolver-pool');
    const pool = ResolverPool.tryCreate(file, root);
    if (!pool) throw new Error('UNKNOWN: the resolver pool did not start');
    const db = createDatabase(file, { readOnly: true }).db;
    try {
      await pool.ready();
      const queries = new QueryBuilder(db);
      const resolver = new ReferenceResolver(root, queries);
      resolver.initialize();
      const languages = queries.getDistinctFileLanguages();
      const registry = evaluators.synthPassEvaluators();
      const compared: string[] = [];
      const differs: string[] = [];
      let mainReads = 0;
      let mainProposals = 0;
      for (const [i, evaluator] of registry.entries()) {
        if (!evaluators.recordSynthPassGate(SYNTH_PASSES[i]!, languages).open) continue;
        const main = await evaluators.runSynthPassEvaluator(evaluator,
          { queries, ctx: resolver.getResolutionContext(), onYield: createYielder(), capture: true }, true);
        const worker = await pool.runSynthPass(evaluator.pass, { capture: true, goProof: false });
        compared.push(evaluator.pass);
        mainReads += main.capture?.reads.length ?? 0;
        mainProposals += main.capture?.proposals.length ?? 0;
        if (JSON.stringify(comparableRun(worker)) !== JSON.stringify(comparableRun(main))) differs.push(evaluator.pass);
      }
      console.log(`C3_POOL_CAPTURE ${JSON.stringify({ compared: compared.length, mainReads, mainProposals, differs })}`);
      // Open passes were asked, and the main thread captured reads and proposals, or equality says nothing.
      expect(compared.length, 'open passes compared').toBeGreaterThan(0);
      expect(mainReads, 'reads the main thread captured').toBeGreaterThan(0);
      expect(mainProposals, 'proposals the main thread captured').toBeGreaterThan(0);
      expect(differs).toEqual([]);
    } finally {
      db.close();
      await pool.destroy();
    }
  }, 180_000);
