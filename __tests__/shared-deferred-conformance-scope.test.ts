import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import * as nameMatcher from '../src/resolution/name-matcher';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import type { DependencyExecutionWork } from '../src/shared/replay-facts';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/deferred-conformance-scope';
const directories: string[] = [];
const unrelated = 'unrelated.ts';
const callName = (i: number) => `new Subject${i}().draw${i}`;

function write(root: string, file: string, source: string): void {
  fs.writeFileSync(path.join(root, file), source);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function fixture(readers: number, retargetOwner = false) {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-conformance-scope-'));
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
  write(root, unrelated, 'export const originalUnrelated = 1;\n');
  for (let i = 0; i < readers; i++) {
    // The ordinary resolver's name prefilter requires the spelling to exist
    // somewhere. The unrelated class cannot supply the receiver's method.
    write(root, `decoy${i}.ts`, `export class Decoy${i} { draw${i}(): void {} }\n`);
    write(root, `base${i}.ts`, `export class Base${i} {}\n`);
    if (retargetOwner) write(root, `parent${i}.ts`, `export { Base${i} } from './base${i}';\n`);
    const parent = retargetOwner ? `parent${i}` : `base${i}`;
    write(root, `subject${i}.ts`, `import { Base${i} } from './${parent}';\nexport class Subject${i} extends Base${i} {}\n`);
    write(root, `reader${i}.ts`, `import { Subject${i} } from './subject${i}';\n` +
      `export function cold${i}() { new Subject${i}().draw${i}(); }\n` +
      `export function warm${i}() { new Subject${i}().draw${i}(); }\n`);
  }
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  return { checkout, generation };
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`The published fixture did not open (${status.state}: ${status.refusal ?? ''})`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

interface SyncObservation {
  evaluations: string[];
  resolved: string[];
  counters: DependencyExecutionWork & { candidateRows?: number };
}

async function observeSync(checkout: SharedCheckout, generation: string): Promise<SyncObservation> {
  const runs: replay.OverlayReplay[] = [];
  const original = replay.replayOverlay;
  const measured = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  const evaluations = vi.spyOn(nameMatcher, 'matchNewReceiverCall');
  const resolve = vi.spyOn(ReferenceResolver.prototype, 'resolveOne');
  try {
    expect(await syncShared(checkout)).toBe(generation);
    expect(runs).toHaveLength(1);
    const work = runs[0]!.replayWork;
    const execution = work.dependencyExecution;
    if (!execution) throw new Error('The sync did not report dependency work');
    expect(execution, JSON.stringify(execution)).toMatchObject({ route: 'keyed', donorBytes: 0 });
    return {
      evaluations: evaluations.mock.calls.map(([ref]) => ref.referenceName),
      resolved: resolve.mock.calls.map(([ref]) => ref.referenceName),
      counters: { ...execution, candidateRows: work.dependencySelection?.candidateRows },
    };
  } finally {
    resolve.mockRestore();
    evaluations.mockRestore();
    measured.mockRestore();
  }
}

function readerResults(db: SqliteDatabase) {
  return {
    calls: db.prepare(`SELECT s.name AS reader, t.qualified_name AS target, e.line, e.col, e.provenance, e.metadata
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND s.file_path = 'reader0.ts' ORDER BY s.name, e.line, e.col, t.qualified_name`).all(),
    misses: db.prepare(`SELECT reference_name, line, col, status FROM unresolved_refs
      WHERE reference_kind = 'calls' AND file_path = 'reader0.ts' ORDER BY line, col, reference_name`).all(),
  };
}

test.runIf(process.platform === 'linux')('keeps the unrelated edit fixed while the retained conformance queue grows', async () => {
  const counts: number[] = [];
  const work: SyncObservation[] = [];
  for (const readers of [1, 4, 16]) {
    const { checkout, generation } = await fixture(readers);
    const before = openPublished(checkout, generation);
    try {
      const queues = before.getDb().prepare(`SELECT r.file_path, r.reference_name, d.outcome
        FROM base.resolution_deferred_producers d JOIN base.raw_unresolved_refs r ON r.id = d.raw_id
        WHERE d.phase = 'conformance' ORDER BY r.file_path, d.ordinal`).all();
      expect(queues).toHaveLength(readers * 2);
      expect(queues.every(row => row.outcome === 'failed')).toBe(true);
      counts.push(queues.length);
    } finally { before.close(); }
    write(checkout.root, unrelated, 'export const changedUnrelated = 1;\n');
    work.push(await observeSync(checkout, generation));
  }
  expect(counts).toEqual([2, 8, 32]);
  expect(work.map(({ evaluations }) => evaluations.length)).toEqual([0, 0, 0]);
  expect(work.map(({ counters }) => counters)).toEqual(Array.from({ length: 3 }, () => work[0]!.counters));
}, 90_000);

test.runIf(process.platform === 'linux').each([
  ['a missing method', 'base0.ts', 'export class Base0 { draw0(): void {} }\n', 'Base0::draw0'],
  ['an inherited owner', 'parent0.ts', "export { Decoy0 as Base0 } from './decoy0';\n", 'Decoy0::draw0'],
])('selects both retained readers when %s changes', async (_answer, file, source, target) => {
  const { checkout, generation } = await fixture(2, file === 'parent0.ts');
  const before = openPublished(checkout, generation);
  try {
    const db = before.getDb();
    expect(readerResults(db).misses.filter(row => row.reference_name === callName(0)))
      .toMatchObject([{ status: 'failed' }, { status: 'failed' }]);
    const reads = db.prepare(`SELECT d.ordinal, p.kind, p.empty
      FROM base.resolution_deferred_producers d JOIN base.raw_unresolved_refs r ON r.id = d.raw_id
      JOIN base.resolution_dependency_posting p ON p.producer = d.raw_id
      WHERE d.phase = 'conformance' AND r.file_path = 'reader0.ts' AND r.reference_name = ?
        AND (p.kind = 'export-name' AND p.key = ? OR p.kind = 'name' AND p.key = 'draw0')
      ORDER BY d.ordinal, p.kind`).all(callName(0), JSON.stringify(['subject0.ts', 'Subject0']));
    const ordinals = [...new Set(reads.map(row => row.ordinal))];
    expect(ordinals).toHaveLength(2);
    for (const ordinal of ordinals) {
      expect(reads.filter(row => row.ordinal === ordinal)).toEqual([
        { ordinal, kind: 'export-name', empty: 0 },
        { ordinal, kind: 'name', empty: 1 },
      ]);
    }
  } finally { before.close(); }

  write(checkout.root, file, source);
  const work = await observeSync(checkout, generation);
  expect(work.resolved.filter(name => name.startsWith('new Subject'))).toEqual([callName(0), callName(0)]);
  const after = openPublished(checkout, generation);
  try {
    const indexed = readerResults(after.getDb());
    expect(indexed.calls.filter(row => row.target === target)).toMatchObject([{ reader: 'cold0' }, { reader: 'warm0' }]);
    expect(indexed.misses.filter(row => row.reference_name === callName(0))).toEqual([]);
    const fresh = await CodeGraph.init(checkout.root);
    try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
    finally { fresh.close(); }
    const oracle = createDatabase(getDatabasePath(checkout.root), { readOnly: true }).db;
    try { expect(indexed).toEqual(readerResults(oracle)); }
    finally { oracle.close(); }
  } finally { after.close(); }
}, 60_000);
