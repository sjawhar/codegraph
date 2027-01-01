/**
 * Second-reader fixture for the readers PR b2's D3 makes reachable on the keyed
 * route (INFRA-6812, R9 repair plan 2.4 and 1.6 V1). Before D3, a reader with an
 * edge into the changed file that read nothing the change touches made the
 * keyed patch refuse with `unselected-incident-edge`, so these memos could not
 * be tested on the keyed route. D3 carries such an edge; the memo's later
 * reader must then post the reads its hit depends on.
 *
 * One case: build a shared base at the parent commit (recording each memo fill
 * and hit of the build, as c1's `shared-memo-fixture.ts` at d7b72256 does),
 * publish an overlay, write the change, sync, and compare the published graph
 * with fresh standalone indexes of the target and of the parent. With
 * `catchAll: 'removed'` every ('scope','project') read of the case is dropped
 * where the capture records it, so no reader is selected by the catch-all
 * (the reviewer's V1: the comparator must be able to fail before c2 deletes it).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { DEPENDENCY_POSTINGS, ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex } from '../src/shared/store';

export interface ReaderCase {
  /** Files committed in the parent. */
  before: Record<string, string>;
  /** The target change, written to the working tree before the sync; null deletes a file. */
  change: Record<string, string | null>;
  /** Synthesis passes whose language gate is off for the whole case. */
  disabledPasses?: readonly string[];
}

export interface ReaderRunOptions {
  catchAll?: 'kept' | 'removed';
  /** Read from each fresh oracle's database (parent and target). */
  probe?: (db: SqliteDatabase) => unknown;
  /** Read from the sealed base of the parent. */
  baseProbe?: (db: SqliteDatabase) => unknown;
}

export interface Posting { kind: string; key: string }

export interface BaseReference {
  producer: number;
  file: string;
  callerId: string;
  caller: string;
  line: number | null;
  column: number | null;
  referenceName: string;
  referenceKind: string;
  /** The producer posts ('node', callerId), which `ResolutionDependencyCapture.begin` writes for its caller. */
  nodePosting: boolean;
  postings: Posting[];
}

export interface MemoEvent {
  op: 'fill' | 'hit';
  memo: number;
  key: string;
  producer?: number;
  reads?: Posting[];
}

export interface GraphRows { edges: string[]; refs: string[] }

export interface ReaderRun {
  catchAll: 'kept' | 'removed';
  routes: Array<{ route?: string; reason?: string }>;
  synced: GraphRows;
  target: GraphRows;
  parent: GraphRows;
  references: BaseReference[];
  files: string[];
  sourceRoot: string;
  memoEvents: MemoEvent[];
  /** Occurrences the base build began in this process. */
  begun: number;
  /** ('scope','project') postings in the sealed base. */
  scopeProjectPostings: number;
  probes: { parent?: unknown; target?: unknown; base?: unknown };
}

const repo = 'github.com/example/d3-second-readers';
const unrelated = { 'unrelated.ts': 'function isolated() {}\nexport function isolatedCaller() { isolated(); }\n' };

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Record<string, string | null>): void {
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

// The target carries its start line, so two overloads of one name in one file
// read as different targets; contains edges carry no resolution.
const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') || '@' || t.start_line AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;

function readRows(db: SqliteDatabase): GraphRows {
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES), refs: rows(REFS) };
}

function disablePasses(names: readonly string[]): () => void {
  const restore: Array<() => void> = [];
  for (const name of names) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    restore.push(() => { pass.gate = gate; });
  }
  return () => { for (const undo of restore) undo(); };
}

/** Drop every ('scope','project') read where the capture records it. */
function removeCatchAll(): () => void {
  const prototype = ResolutionDependencyCapture.prototype;
  const read = prototype.read;
  prototype.read = function (this: ResolutionDependencyCapture, kind: string, key: string, empty?: boolean) {
    if (kind === 'scope' && key === 'project') return;
    return read.call(this, kind, key, empty);
  };
  return () => { prototype.read = read; };
}

type StoredReads = WeakMap<object, Map<string, readonly (readonly [string, string, boolean])[]>>;
type CaptureState = { active?: { producer: number }; memoReads: StoredReads };

/** Record the occurrences begun and each memo fill and hit while `build` runs. */
async function recordMemoUse<T>(build: () => Promise<T>): Promise<[T, { begun: number; events: MemoEvent[] }]> {
  const prototype = ResolutionDependencyCapture.prototype;
  const { begin, captureMemo, replayMemo } = prototype;
  const use = { begun: 0, events: [] as MemoEvent[] };
  const ids = new WeakMap<object, number>();
  let next = 0;
  const memoId = (memo: object) => {
    let id = ids.get(memo);
    if (id === undefined) ids.set(memo, (id = ++next));
    return id;
  };
  const stored = (capture: ResolutionDependencyCapture, memo: object, key: string) =>
    (capture as unknown as CaptureState).memoReads.get(memo)?.get(key)?.map(([kind, read]) => ({ kind, key: read }));
  const active = (capture: ResolutionDependencyCapture) => (capture as unknown as CaptureState).active?.producer;
  prototype.begin = function (this: ResolutionDependencyCapture, producer: number | undefined, from: string, deferred?: boolean) {
    if (producer !== undefined) use.begun++;
    return begin.call(this, producer, from, deferred);
  };
  prototype.captureMemo = function <V>(this: ResolutionDependencyCapture, memo: object, key: string, read: () => V): V {
    const producer = active(this);
    try {
      return captureMemo.call(this, memo, key, read) as V;
    } finally {
      use.events.push({ op: 'fill', memo: memoId(memo), key, producer, reads: producer === undefined ? undefined : stored(this, memo, key) });
    }
  };
  prototype.replayMemo = function (this: ResolutionDependencyCapture, memo: object, key: string) {
    use.events.push({ op: 'hit', memo: memoId(memo), key, producer: active(this), reads: stored(this, memo, key) });
    return replayMemo.call(this, memo, key);
  };
  try {
    return [await build(), use];
  } finally {
    Object.assign(prototype, { begin, captureMemo, replayMemo });
  }
}

function readBase(db: SqliteDatabase): { references: BaseReference[]; files: string[]; scopeProjectPostings: number } {
  const postings = new Map<number, Posting[]>();
  let scopeProjectPostings = 0;
  for (const { producer, kind, key } of db.prepare(`SELECT producer, kind, key FROM ${DEPENDENCY_POSTINGS}
    ORDER BY producer, kind, key`).all() as Array<{ producer: number; kind: string; key: string }>) {
    if (kind === 'scope' && key === 'project') scopeProjectPostings++;
    let list = postings.get(producer);
    if (!list) postings.set(producer, (list = []));
    list.push({ kind, key });
  }
  const references = (db.prepare(`SELECT r.id AS producer, r.file_path AS file, r.from_node_id AS callerId,
      coalesce(n.name, '') AS caller, r.line AS line, r.col AS "column", r.reference_name AS referenceName,
      r.reference_kind AS referenceKind
    FROM raw_unresolved_refs r LEFT JOIN nodes n ON n.id = r.from_node_id ORDER BY r.id`).all() as Array<
      Omit<BaseReference, 'nodePosting' | 'postings'>>).map(row => {
    const own = postings.get(row.producer) ?? [];
    return { ...row, nodePosting: own.some(({ kind, key }) => kind === 'node' && key === row.callerId), postings: own };
  });
  const files = (db.prepare('SELECT path FROM files ORDER BY path').all() as Array<{ path: string }>).map(row => row.path);
  return { references, files, scopeProjectPostings };
}

/** Run one case; every directory it makes is removed before it returns. */
export async function runReaderCase(spec: ReaderCase, options: ReaderRunOptions = {}): Promise<ReaderRun> {
  const catchAll = options.catchAll ?? 'kept';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d3-readers-'));
  const restorePasses = disablePasses(spec.disabledPasses ?? []);
  const restoreCatchAll = catchAll === 'removed' ? removeCatchAll() : () => {};
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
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
    writeFiles(root, { ...unrelated, ...spec.before });
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    const [{ generation }, memoUse] = await recordMemoUse(() => buildBase(repo));
    const repoDir = path.join(store, ...repo.split('/'));
    const baseDb = createDatabase(path.join(generationDirectory(repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
    let base: ReturnType<typeof readBase>;
    const probes: ReaderRun['probes'] = {};
    try {
      base = readBase(baseDb);
      if (options.baseProbe) probes.base = options.baseProbe(baseDb);
    } finally { baseDb.close(); }
    if (await initShared(checkout) !== generation) throw new Error('initShared did not publish the built generation');

    writeFiles(root, spec.change);
    const routes: ReaderRun['routes'] = [];
    const replayOverlay = replay.replayOverlay;
    const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async replayOptions => {
      const result = await replayOverlay({ ...replayOptions, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
      routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
      return result;
    });
    try {
      if (await syncShared(checkout) !== generation) throw new Error('syncShared did not keep the built generation');
    } finally {
      observed.mockRestore();
    }

    const { connection, status } = openSharedIndex(checkout);
    if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
    let synced: GraphRows;
    try { synced = readRows(connection.getDb()); } finally { connection.close(); }

    const fresh = async (which: 'target' | 'parent'): Promise<GraphRows> => {
      const oracleRoot = path.join(directory, `oracle-${which}`);
      git(directory, ['clone', '-q', '--no-hardlinks', root, oracleRoot]);
      git(oracleRoot, ['checkout', '-q', parentCommit]);
      if (which === 'target') writeFiles(oracleRoot, spec.change);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${which}`));
      const graph = await CodeGraph.init(oracleRoot);
      try {
        const indexed = await graph.indexAll();
        if (!indexed.success || indexed.filesErrored !== 0) throw new Error(`The ${which} oracle did not index: ${JSON.stringify(indexed)}`);
      } finally { graph.close(); }
      const db = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
      try {
        if (options.probe) probes[which] = options.probe(db);
        return readRows(db);
      } finally { db.close(); }
    };
    return {
      catchAll, routes, synced, target: await fresh('target'), parent: await fresh('parent'),
      references: base.references, files: base.files, sourceRoot: path.join(repoDir, 'source'),
      memoEvents: memoUse.events, begun: memoUse.begun, scopeProjectPostings: base.scopeProjectPostings, probes,
    };
  } finally {
    scorer.mockRestore();
    restoreCatchAll();
    restorePasses();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Rows in one list and not the other, counted as multisets; `+` only in `b`, `-` only in `a`. */
export function differing(a: readonly string[], b: readonly string[]): string[] {
  const count = new Map<string, number>();
  for (const row of a) count.set(row, (count.get(row) ?? 0) + 1);
  for (const row of b) count.set(row, (count.get(row) ?? 0) - 1);
  return [...count].filter(([, n]) => n !== 0).map(([row, n]) => `${n < 0 ? '+' : '-'}${row}`);
}

/**
 * Of the references at an edge's position, the one that made it: the edge's
 * metadata names the reference (`refName`, and `refKind` when the resolver
 * promoted the kind). A filter that keeps none keeps all (c1's `madeBy`).
 */
function madeBy(references: BaseReference[], kind: string, metadata: string | null): BaseReference[] {
  let named: { refName?: unknown; refKind?: unknown } = {};
  try { named = (metadata ? JSON.parse(metadata) : null) ?? {}; } catch { /* not JSON */ }
  const keep = (list: BaseReference[], test: (r: BaseReference) => boolean) => {
    const kept = list.filter(test);
    return kept.length ? kept : list;
  };
  const byName = typeof named.refName === 'string' ? keep(references, r => r.referenceName === named.refName) : references;
  const ownKind = typeof named.refKind === 'string' ? named.refKind : kind;
  return keep(byName, r => r.referenceKind === ownKind);
}

/** The key itself and each string inside a JSON key, as repository paths. */
function namedPaths(key: string, sourceRoot: string): string[] {
  const found = [key];
  if (/^[[{"]/.test(key)) {
    const walk = (value: unknown): void => {
      if (typeof value === 'string') found.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    try { walk(JSON.parse(key)); } catch { /* not JSON */ }
  }
  return found.map(name => (name.startsWith(`${sourceRoot}/`) ? name.slice(sourceRoot.length + 1) : name).replace(/^\.\//, ''));
}

export interface SecondReaderFacts {
  catchAll: 'kept' | 'removed';
  routes: ReaderRun['routes'];
  parentDiffers: boolean;
  parity: string[];
  readers: Array<{ producer: number; reader: string; postsInput: boolean; scopeProject: boolean }>;
  memo: string;
  scopeProjectPostings: number;
}

/**
 * The plan's V1 checks (1.6, second change log), in a fixed order, each a line
 * of one error: every sync replay keyed; the change alters a fresh index; the
 * published graph equals a fresh index of the target; each later reader (the
 * base producer of an edge or reference that differs between the parent and
 * target oracles, in a file the change leaves) posts a key naming a changed
 * file and no ('scope','project'); and one later reader hit a memo whose stored
 * reads name a changed file, filled once by a reader in another file
 * (`sameFileFill` also takes a filler in the reader's own file, for a memo
 * keyed by the reader's own file). With the catch-all removed, the base holds
 * no ('scope','project') posting. Finding no later reader fails.
 */
export function secondReaderProblems(run: ReaderRun, spec: ReaderCase, sameFileFill = false): { problems: string[]; facts: SecondReaderFacts } {
  const problems: string[] = [];
  if (run.routes.length === 0 || run.routes.some(route => route.route !== 'keyed' || route.reason !== undefined)) {
    problems.push(`route: not keyed: ${JSON.stringify(run.routes)}`);
  }
  if (run.catchAll === 'removed' && run.scopeProjectPostings !== 0) {
    problems.push(`catch-all: ${run.scopeProjectPostings} ('scope','project') postings remain in the base`);
  }
  const parentDiffers = JSON.stringify(run.parent) !== JSON.stringify(run.target);
  if (!parentDiffers) problems.push('fixture: the change leaves a fresh index unchanged');
  const parity = [...differing(run.target.edges, run.synced.edges).map(row => `edge ${row}`),
    ...differing(run.target.refs, run.synced.refs).map(row => `ref ${row}`)];
  if (parity.length) problems.push(`parity: the published graph differs from a fresh index of the target (+ published only, - fresh only): ${parity.join(' ; ')}`);
  const changed = new Set(Object.keys(spec.change));
  const known = [...new Set([...run.files, ...Object.keys(spec.before), ...changed])].sort((a, b) => b.length - a.length);
  const namesInput = ({ key }: Posting) => namedPaths(key, run.sourceRoot).some(name => changed.has(name));
  const show = (r: BaseReference) => `producer ${r.producer} (${r.file} ${r.caller || r.callerId} ${r.line}:${r.column} ${r.referenceKind} ${JSON.stringify(r.referenceName)})`;
  const readers = new Map<number, BaseReference>();
  const attach = (row: string, matches: BaseReference[]) => {
    if (matches.length === 0) problems.push(`reader: ${row}: no base reference at its file and position`);
    for (const reference of matches) if (reference.nodePosting) readers.set(reference.producer, reference);
  };
  for (const row of differing(run.parent.edges, run.target.edges)) {
    const [source, kind, , line, column, , metadata] = JSON.parse(row.slice(1)) as
      [string, string, string, number | null, number | null, string | null, string | null];
    const file = known.find(candidate => source.startsWith(`${candidate}:`));
    if (file === undefined || changed.has(file)) continue;
    const caller = source.slice(file.length + 1);
    const at = (r: BaseReference) => r.file === file && r.line === line && r.column === column;
    const exact = run.references.filter(r => at(r) && r.caller === caller);
    attach(`edge ${row}`, madeBy(exact.length ? exact : run.references.filter(at), kind, metadata));
  }
  for (const row of differing(run.parent.refs, run.target.refs)) {
    const [file, line, column, name] = JSON.parse(row.slice(1)) as [string, number | null, number | null, string];
    if (changed.has(file)) continue;
    attach(`ref ${row}`, run.references.filter(r => r.file === file && r.line === line && r.column === column && r.referenceName === name));
  }
  if (readers.size === 0) problems.push('reader: no later reader in a file the change leaves');
  const facts: SecondReaderFacts['readers'] = [];
  for (const reader of readers.values()) {
    const postsInput = reader.postings.some(namesInput);
    const scopeProject = reader.postings.some(({ kind, key }) => kind === 'scope' && key === 'project');
    facts.push({ producer: reader.producer, reader: show(reader), postsInput, scopeProject });
    if (!postsInput) problems.push(`postings: ${show(reader)} posts no key naming a changed file (${[...changed].join(', ')})`);
    if (scopeProject) problems.push(`postings: ${show(reader)} posts ('scope','project')`);
  }
  const fills = new Map<string, MemoEvent[]>();
  for (const event of run.memoEvents) {
    if (event.op === 'fill') fills.set(`${event.memo}\0${event.key}`, [...fills.get(`${event.memo}\0${event.key}`) ?? [], event]);
  }
  const fileOf = new Map(run.references.map(r => [r.producer, r.file]));
  const tried: string[] = [];
  const shared = run.memoEvents.some(event => {
    const reader = event.op === 'hit' && event.producer !== undefined ? readers.get(event.producer) : undefined;
    if (!reader) return false;
    const filled = fills.get(`${event.memo}\0${event.key}`) ?? [];
    const filler = filled[0]?.producer;
    const why = !event.reads ? 'no stored reads' : !event.reads.some(namesInput) ? 'its reads name no changed file'
      : filled.length !== 1 ? `filled ${filled.length} times` : filler === undefined ? 'no filler'
      : filler === reader.producer ? 'filled by the reader itself'
      : fileOf.get(filler) === reader.file && !sameFileFill ? 'filled in the reader\'s own file' : undefined;
    if (why) tried.push(`memo ${event.memo} hit by producer ${reader.producer}: ${why}`);
    return why === undefined;
  });
  const memo = shared ? 'shared' : tried.length ? tried.slice(0, 4).join('; ')
    : `no later reader hit a routed memo (${run.memoEvents.length} fills and hits in ${run.begun} occurrences)`;
  if (!shared) problems.push(`memo: ${memo}`);
  return { problems, facts: { catchAll: run.catchAll, routes: run.routes, parentDiffers, parity, readers: facts, memo, scopeProjectPostings: run.scopeProjectPostings } };
}

/** Print the facts (public fixture text only) for the reachability probe, then fail with every problem. */
export function expectSecondReader(name: string, run: ReaderRun, spec: ReaderCase, sameFileFill = false): void {
  const { problems, facts } = secondReaderProblems(run, spec, sameFileFill);
  console.log(`D3-READER-PROBE ${JSON.stringify({ name, ...facts })}`);
  if (problems.length) throw new Error(`second reader (catch-all ${run.catchAll}): ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
}
