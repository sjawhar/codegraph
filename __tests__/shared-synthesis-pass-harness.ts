/**
 * Shared steps of the synthesis pass tests (INFRA-6812 R9, PR c3, D6): the pass
 * table, the gate-read test and the synthesis growth test. A shared fixture is
 * a committed checkout whose origin names a configured repository, its base and
 * its published overlay; a fresh index is `CodeGraph.init` + `indexAll` of a
 * clone in its own directory. The route and reason of a sync come from
 * `replayWork.dependencyExecution` (as the presence and matrix tests read it),
 * the per-pass synthesis work from `replayWork.synthesis`, and whole-graph
 * synthesis calls from a spy on `synthesizeCallbackEdges` (as the matrix test
 * spies on `eventEmitterEdges`).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_POSTINGS, DERIVED_PARTITION_POSTING_KIND, type DerivedRead } from '../src/shared/resolution-dependencies';
import type { PassFixture } from './shared-synthesis-pass-fixtures';

export type Files = Record<string, string | null>;

/**
 * The file every table fixture gets, and the default unrelated edit (arm (i)).
 * It holds one call, so every base has a reference: a base with no reference
 * seals no dependency schedule, and its first sync takes the exact replay
 * (`initial-exact-replay`) before any pass is asked about (seen in Job
 * c3-table-red2 for fixtures without a call).
 */
export const UNRELATED_FILE = 'zz_unrelated/other.py';
export const UNRELATED_TEXT = 'def unrelated_helper():\n    return 1\n\n\ndef unrelated_other():\n    return unrelated_helper()\n';
export const UNRELATED_EDIT: Files = {
  [UNRELATED_FILE]: 'def unrelated_helper():\n    return 2\n\n\ndef unrelated_other():\n    return unrelated_helper()\n',
};

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function writeFiles(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A fixture's project tree at base build: its files plus the unrelated Python file. */
export function fixtureFiles(fixture: PassFixture): Record<string, string> {
  if (Object.hasOwn(fixture.files, UNRELATED_FILE)) throw new Error(`UNKNOWN: the fixture already has ${UNRELATED_FILE}`);
  return { ...fixture.files, [UNRELATED_FILE]: UNRELATED_TEXT };
}

export interface SharedFixture {
  readonly directory: string;
  readonly repo: string;
  readonly root: string;
  readonly store: string;
  readonly parentCommit: string;
  readonly checkout: SharedCheckout;
}

/**
 * Configure a shared store for `repo`, commit `files` as the parent of a checkout
 * in `directory/checkout`, and return it (no base yet). Env stubs last until
 * `vi.unstubAllEnvs()`.
 */
export function sharedFixture(directory: string, repo: string, files: Files): SharedFixture {
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  writeFiles(root, files);
  git(root, ['add', '--all']);
  git(root, ['commit', '-qm', 'parent']);
  const parentCommit = git(root, ['rev-parse', 'HEAD']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('UNKNOWN: the shared fixture was not configured');
  return { directory, repo, root, store, parentCommit, checkout };
}

/** Another checkout of the fixture's parent commit (its own overlay), initialised on the base. */
export async function secondCheckout(fixture: SharedFixture, name: string, generation: string): Promise<SharedCheckout> {
  const root = path.join(fixture.directory, name);
  git(fixture.directory, ['clone', '-q', '--no-hardlinks', fixture.root, root]);
  git(root, ['checkout', '-q', '-B', 'main', fixture.parentCommit]);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'set-url', 'origin', `https://${fixture.repo}.git`]);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error(`UNKNOWN: the checkout ${name} is not a checkout of ${fixture.repo}`);
  const initialized = await initShared(checkout);
  if (initialized !== generation) throw new Error(`UNKNOWN: init of ${name} published ${initialized}, not the base ${generation}`);
  return checkout;
}

/**
 * A fresh index of the fixture's parent commit with `edit` written over it, in
 * its own clone and its own (unused) shared store. Returns the database path.
 */
export async function freshIndex(fixture: SharedFixture, name: string, edit: Files): Promise<string> {
  const oracleRoot = path.join(fixture.directory, `oracle-${name}`);
  git(fixture.directory, ['clone', '-q', '--no-hardlinks', fixture.root, oracleRoot]);
  git(oracleRoot, ['checkout', '-q', fixture.parentCommit]);
  writeFiles(oracleRoot, edit);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(fixture.directory, `unused-store-${name}`));
  try {
    const graph = await CodeGraph.init(oracleRoot, { silent: true });
    try {
      const indexed = await graph.indexAll();
      if (!indexed.success || indexed.filesErrored !== 0) throw new Error(`UNKNOWN: the ${name} oracle did not index: ${JSON.stringify(indexed)}`);
    } finally { graph.close(); }
  } finally { vi.stubEnv('CODEGRAPH_SHARED_DIR', fixture.store); }
  return getDatabasePath(oracleRoot);
}

export interface NamedEdge {
  readonly source: string;
  readonly target: string;
  readonly sourceQualified: string | null;
  readonly targetQualified: string | null;
  readonly kind: string;
  readonly synthesizedBy: string | null;
}

/** Every edge whose metadata names a synthesizer, by node name and qualified name. */
export function synthesizedEdges(db: SqliteDatabase, schema: 'main' | 'temp'): NamedEdge[] {
  return db.prepare(`SELECT s.name AS source, t.name AS target, s.qualified_name AS sourceQualified, t.qualified_name AS targetQualified,
      e.kind AS kind, json_extract(e.metadata, '$.synthesizedBy') AS synthesizedBy
    FROM ${schema}.edges e JOIN ${schema}.nodes s ON s.id = e.source JOIN ${schema}.nodes t ON t.id = e.target
    WHERE e.metadata IS NOT NULL AND json_valid(e.metadata) AND json_extract(e.metadata, '$.synthesizedBy') IS NOT NULL
    ORDER BY 6, 1, 2, 5`).all() as unknown as NamedEdge[];
}

/**
 * The edges that match a fixture's named edge: each end by its node name or its
 * qualified name (c4's fixtures name `Class::method`, as c4's own emission test
 * matches them), and kind and synthesizedBy when given.
 */
export function matchingEdges(db: SqliteDatabase, schema: 'main' | 'temp', edge: PassFixture['edge']): NamedEdge[] {
  return synthesizedEdges(db, schema).filter(found =>
    (found.source === edge.source || found.sourceQualified === edge.source) &&
    (found.target === edge.target || found.targetQualified === edge.target) &&
    (edge.kind === undefined || found.kind === edge.kind) && (edge.synthesizedBy === undefined || found.synthesizedBy === edge.synthesizedBy));
}

function decodeField(key: string, offset: number): [string, number] {
  const separator = key.indexOf(':', offset);
  const units = Number(key.slice(offset, separator));
  if (separator < offset || !Number.isSafeInteger(units) || units < 0) throw new Error(`UNKNOWN: undecodable derived posting key ${key}`);
  const end = separator + 1 + units * 4;
  if (key[end] !== ':') throw new Error(`UNKNOWN: undecodable derived posting key ${key}`);
  return [Buffer.from(key.slice(separator + 1, end), 'hex').toString('utf16le'), end + 1];
}

/**
 * Every derived read stored in `schema` (the partition postings: boundary,
 * pass, partition, lookup kind, lookup key, each a `length:utf16le-hex:` field,
 * as `resolution-dependencies.ts` writes them).
 */
export function allDerivedReads(db: SqliteDatabase, schema: 'main' | 'base'): DerivedRead[] {
  const reads: DerivedRead[] = [];
  for (const row of db.prepare(`SELECT key, empty FROM ${schema}.${DEPENDENCY_POSTINGS} WHERE kind = ? AND producer = 0`)
    .iterate(DERIVED_PARTITION_POSTING_KIND) as Iterable<{ key: string; empty: number }>) {
    let offset = 0;
    const fields: string[] = [];
    for (let i = 0; i < 5; i++) {
      const [value, next] = decodeField(row.key, offset);
      fields.push(value);
      offset = next;
    }
    if (offset !== row.key.length) throw new Error(`UNKNOWN: undecodable derived posting key ${row.key}`);
    const [boundary, pass, partition, lookupKind, lookupKey] = fields as [string, string, string, string, string];
    reads.push({ boundary, pass, partition, lookupKind, lookupKey, empty: Boolean(row.empty) });
  }
  return reads;
}

export interface PassWork {
  readonly active?: boolean;
  readonly partitionsSelected?: readonly string[];
  readonly partitionsEvaluated?: readonly string[];
  readonly evaluatorCalls?: number;
}

export interface SynthesisWork {
  readonly passes?: Readonly<Record<string, PassWork>>;
  readonly activitySeeks?: number;
}

export interface SyncRun {
  readonly route?: string;
  readonly reason?: string;
  readonly synthesis?: SynthesisWork;
}

export interface MeasuredSync {
  readonly runs: SyncRun[];
  /** The sync's error message, or a publication other than the base; undefined when it published the base's generation. */
  readonly refused?: string;
  /** Calls of `synthesizeCallbackEdges` during the sync. */
  readonly wholeGraphCalls: number;
}

/** Count `synthesizeCallbackEdges` calls while `run` runs (the spy is removed after). */
export async function countWholeGraph<T>(run: () => Promise<T>): Promise<{ value: T; calls: number }> {
  const spy = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
  try {
    const value = await run();
    return { value, calls: spy.mock.calls.length };
  } finally { spy.mockRestore(); }
}

/**
 * One shared sync of `checkout`, with every replay's route, reason and synthesis
 * work, and the whole-graph synthesis calls it made. `forceExact` asks each
 * replay for an exact replay (the growth controls).
 */
export async function measuredSync(checkout: SharedCheckout, generation: string, forceExact = false): Promise<MeasuredSync> {
  const runs: SyncRun[] = [];
  const original = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await original({ ...options, measureReplayWork: true, ...(forceExact ? { forceExactReplay: true } : {}) });
    const work = result.replayWork as typeof result.replayWork & {
      dependencyExecution?: { route?: string; reason?: string }; synthesis?: SynthesisWork;
    };
    runs.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason, synthesis: work.synthesis });
    return result;
  });
  let refused: string | undefined;
  let calls = 0;
  try {
    const counted = await countWholeGraph(() => syncShared(checkout));
    calls = counted.calls;
    if (counted.value !== generation) refused = `published ${counted.value}, not the base ${generation}`;
  } catch (error) {
    refused = message(error);
  } finally { observed.mockRestore(); }
  return { runs, refused, wholeGraphCalls: calls };
}

/** Build the fixture's base and publish it in the fixture's checkout; returns the generation and the base build's whole-graph calls. */
export async function baseAndInit(fixture: SharedFixture): Promise<{ generation: string; baseWholeGraphCalls: number }> {
  const built = await countWholeGraph(() => buildBase(fixture.repo));
  const generation = built.value.generation;
  const initialized = await initShared(fixture.checkout);
  if (initialized !== generation) throw new Error(`UNKNOWN: init published ${initialized}, not the base ${generation}`);
  return { generation, baseWholeGraphCalls: built.calls };
}

/** A route that is the keyed route with no reason, taken by the only replay of the sync. */
export function keyedOnly(sync: MeasuredSync): boolean {
  return sync.refused === undefined && sync.runs.length === 1 && sync.runs[0]!.route === 'keyed' && sync.runs[0]!.reason === undefined;
}

/** The sync's routes as one stable string for failure messages. */
export function routesText(sync: MeasuredSync): string {
  return JSON.stringify(sync.runs.map(run => (run.reason === undefined ? { route: run.route } : { route: run.route, reason: run.reason })));
}
