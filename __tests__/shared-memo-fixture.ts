/**
 * Ruling 190 fixture: a resolver memo must post its dependencies for every
 * reader that uses it. Build a shared base at the parent commit, publish an
 * overlay, write the target change, sync, and compare the published graph's
 * edges and references with fresh standalone indexes of the target and of the
 * parent, each built in its own clone.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, vi } from 'vitest';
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

export interface MemoCase {
  /** Files committed in the parent. */
  before: Record<string, string>;
  /** The target change, written to the working tree before the sync; null deletes a file. */
  change: Record<string, string | null>;
}

export interface MemoCaseOptions {
  /** Publish an unrelated edit first, so the target sync's predecessor is an overlay with a delta. */
  established?: boolean;
  /** Synthesis passes whose language gate is turned off for the whole case (base, sync and both oracles). */
  disabledPasses?: readonly string[];
}

export interface Route {
  route?: 'keyed' | 'fallback';
  reason?: string;
}

export interface MemoRun {
  routes: Route[];
  synced: GraphRows;
  target: GraphRows;
  parent: GraphRows;
  /** The dependency postings of the base that buildBase sealed, read after the build and before the sync. */
  base?: BaseDependencies;
}

/** One row of `resolution_dependency_posting`, or one read a memo stored. */
export interface BasePosting {
  kind: string;
  key: string;
  empty: boolean;
}

/**
 * A reference of the base (`raw_unresolved_refs`, or a framework reference a
 * post-extract hook added) and the postings of the producer with its id. It is
 * a reader of `file` at `caller` only when `nodePosting` holds: the producer
 * posts ('node', callerId), the posting `ResolutionDependencyCapture.begin`
 * writes for the caller it is given.
 */
export interface BaseReference {
  producer: number;
  file: string;
  callerId: string;
  caller: string;
  line: number | null;
  column: number | null;
  referenceName: string;
  referenceKind: string;
  nodePosting: boolean;
  postings: BasePosting[];
}

/** A dependency memo filled (`captureMemo`) or hit (`replayMemo`) while the base was built. */
export interface MemoEvent {
  op: 'fill' | 'hit';
  /** The memo object, numbered in the order the build first used it. */
  memo: number;
  key: string;
  /** The occurrence active at the call; undefined when none was. */
  producer?: number;
  /** The reads the fill stored or the hit replayed; undefined when none were stored. */
  reads?: BasePosting[];
}

export interface BaseDependencies {
  /** The base's source worktree, so an absolute path in a key reads as a repository path. */
  sourceRoot?: string;
  files: string[];
  references: BaseReference[];
  /** Producers with postings that are no reader (producer 0's shared postings, a reference without its node posting). */
  others: number[];
  /** Occurrences begun and memo fills and hits of the base build, which resolves in this process; undefined if none began here. */
  memo?: { begun: number; events: MemoEvent[] };
  /** Why the base could not be read; the posting check fails with it. */
  unreadable?: string;
}

export type PostingKey = readonly [kind: string, key: string];

export interface SecondReaderOptions {
  /**
   * 'same-file-producer': the memo clause also takes a hit by a producer other
   * than the filler in the filler's own file, for a memo whose key holds the
   * reader's own file (no reader in another file can hit it). A hit by the
   * filler itself still fails; the default is strict (plan 1.6).
   * 'direct-post': the read is cached outside the dependency memos, in a cache
   * that posts the read's key for the reader on every call, a hit included
   * (ruling 190; GO_FILE_HEADERS, name-matcher.ts goFileHeaderOf), so no memo
   * event carries it. The memo clause is replaced by: at least two later
   * readers in different files, each posting a key that names a changed file
   * (checked above), so the one that did not fill the cache posted it on a hit.
   */
  memoHit?: 'same-file-producer' | 'direct-post';
}

export interface GraphRows {
  edges: string[];
  refs: string[];
}

const repo = 'github.com/example/memo-dependencies';
const unrelated = { 'unrelated.ts': 'function isolated() {}\nexport function isolatedCaller() { isolated(); }\n' };
const establishedEdit = {
  'established.ts': 'export function establishedTarget() {}\nexport function establishedCaller() { establishedTarget(); }\n',
};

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

// Named so a reader of a failure sees which symbols differ; contains edges carry no resolution.
const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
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

type StoredReads = WeakMap<object, Map<string, readonly (readonly [string, string, boolean])[]>>;
type CaptureState = { active?: { producer: number }; memoReads: StoredReads };

/**
 * Run the base build with every dependency capture of this process recording
 * the occurrences it begins and each memo fill and hit. Each wrapper calls the
 * original method with the same arguments and returns its answer.
 */
async function recordMemoUse<T>(build: () => Promise<T>): Promise<[T, NonNullable<BaseDependencies['memo']>]> {
  const prototype = ResolutionDependencyCapture.prototype;
  const { begin, captureMemo, replayMemo } = prototype;
  const use: NonNullable<BaseDependencies['memo']> = { begun: 0, events: [] };
  const ids = new WeakMap<object, number>();
  let next = 0;
  const memoId = (memo: object) => {
    let id = ids.get(memo);
    if (id === undefined) ids.set(memo, (id = ++next));
    return id;
  };
  const stored = (capture: ResolutionDependencyCapture, memo: object, key: string) =>
    (capture as unknown as CaptureState).memoReads.get(memo)?.get(key)?.map(([kind, read, empty]) => ({ kind, key: read, empty }));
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

/**
 * Read the base's references and postings. The rule from a producer to its
 * reader: a producer is the reader of the file and caller its own reference row
 * names (the row whose id is the producer), and only when it posts ('node',
 * from_node_id) of that row. A ('node', X) posting of a producer whose row names
 * another caller (a getNodeById read, a supertype's node) never makes it X's
 * reader.
 */
export function readBaseDependencies(db: SqliteDatabase, sourceRoot?: string): Omit<BaseDependencies, 'memo'> {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as Array<{ name: string }>)
    .map(({ name }) => name));
  const postings = new Map<number, BasePosting[]>();
  if (tables.has(DEPENDENCY_POSTINGS)) {
    const rows = db.prepare(`SELECT producer, kind, key, empty FROM ${DEPENDENCY_POSTINGS} ORDER BY producer, kind, key`)
      .all() as Array<{ producer: number; kind: string; key: string; empty: number }>;
    for (const { producer, kind, key, empty } of rows) {
      let list = postings.get(producer);
      if (!list) postings.set(producer, (list = []));
      list.push({ kind, key, empty: empty === 1 });
    }
  }
  const references = new Map<number, BaseReference>();
  // A raw row wins over a post-extract row with the same id.
  for (const table of ['raw_unresolved_refs', 'resolution_post_extract_refs']) {
    if (!tables.has(table)) continue;
    const rows = db.prepare(`SELECT r.id AS producer, r.file_path AS file, r.from_node_id AS callerId,
        coalesce(n.name, '') AS caller, r.line AS line, r.col AS "column", r.reference_name AS referenceName,
        r.reference_kind AS referenceKind
      FROM ${table} r LEFT JOIN nodes n ON n.id = r.from_node_id ORDER BY r.id`).all() as Array<Omit<BaseReference, 'nodePosting' | 'postings'>>;
    for (const row of rows) {
      if (references.has(row.producer)) continue;
      const own = postings.get(row.producer) ?? [];
      references.set(row.producer, { ...row, nodePosting: own.some(({ kind, key }) => kind === 'node' && key === row.callerId), postings: own });
    }
  }
  const files = tables.has('files') ? (db.prepare('SELECT path FROM files ORDER BY path').all() as Array<{ path: string }>).map(({ path: file }) => file) : [];
  const others = [...postings.keys()].filter(producer => !references.get(producer)?.nodePosting);
  return { sourceRoot, files, references: [...references.values()], others };
}

function readBase(store: string, generation: string, memo: NonNullable<BaseDependencies['memo']>): BaseDependencies {
  const repoDir = path.join(store, ...repo.split('/'));
  try {
    const db = createDatabase(path.join(generationDirectory(repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
    try {
      return { ...readBaseDependencies(db, path.join(repoDir, 'source')), memo: memo.begun ? memo : undefined };
    } finally { db.close(); }
  } catch (error) {
    return { files: [], references: [], others: [], unreadable: error instanceof Error ? error.message : String(error) };
  }
}

/** Run one case; every directory it makes is removed before it returns. */
export async function runMemoCase(spec: MemoCase, options: MemoCaseOptions = {}): Promise<MemoRun> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-memo-dependencies-'));
  const restorePasses = disablePasses(options.disabledPasses ?? []);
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
    const base = readBase(store, generation, memoUse);
    expect(await initShared(checkout)).toBe(generation);
    if (options.established) {
      writeFiles(root, establishedEdit);
      expect(await syncShared(checkout)).toBe(generation);
    }

    writeFiles(root, spec.change);
    const routes: Route[] = [];
    const replayOverlay = replay.replayOverlay;
    const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async replayOptions => {
      const result = await replayOverlay({ ...replayOptions, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: Route };
      routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
      return result;
    });
    try {
      expect(await syncShared(checkout)).toBe(generation);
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
      if (options.established) writeFiles(oracleRoot, establishedEdit);
      if (which === 'target') writeFiles(oracleRoot, spec.change);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${which}`));
      const graph = await CodeGraph.init(oracleRoot);
      try {
        expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      } finally { graph.close(); }
      const db = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
      try { return readRows(db); } finally { db.close(); }
    };
    return { routes, synced, target: await fresh('target'), parent: await fresh('parent'), base };
  } finally {
    scorer.mockRestore();
    restorePasses();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The sync took the keyed patch, the fixture changes the graph (so a
 * comparison with the parent index fails), and the published graph equals a
 * fresh index of the target.
 */
export function expectKeyedTargetParity(run: MemoRun): void {
  const evidence = JSON.stringify(run.routes);
  expect(run.routes.length, `sync replay runs ${evidence}`).toBeGreaterThan(0);
  for (const route of run.routes) expect(route, `sync replay routes ${evidence}`).toEqual({ route: 'keyed', reason: undefined });
  expect(run.target.edges.length, 'the target oracle has edges').toBeGreaterThan(0);
  expect(run.parent, 'the fixture changes the fresh graph, so the parent oracle must differ').not.toEqual(run.target);
  expect(run.synced, 'the published graph differs from the parent index').not.toEqual(run.parent);
  expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
  expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
}

/** Rows in one list and not the other, counted as multisets. */
function differing(a: readonly string[], b: readonly string[]): string[] {
  const count = new Map<string, number>();
  for (const row of a) count.set(row, (count.get(row) ?? 0) + 1);
  for (const row of b) count.set(row, (count.get(row) ?? 0) - 1);
  return [...count].filter(([, n]) => n !== 0).map(([row]) => row);
}

/**
 * Of the references at an edge's position, the one that made the edge: the
 * resolver writes the reference's name in the edge's metadata as `refName`,
 * and its kind as `refKind` when it promoted the edge kind (calls ->
 * instantiates; resolution/index.ts:2638-2653). Go's `new(Big).Run()` puts
 * two calls references at one position, and Ruby's `Widget.new.assist` an
 * instantiates reference beside the calls one. Each filter keeps every
 * reference when none passes it, so an edge without that metadata (synthesis)
 * keeps all of them, as before.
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
function namedPaths(key: string, sourceRoot?: string): string[] {
  const found = [key];
  if (/^[[{"]/.test(key)) {
    const walk = (value: unknown): void => {
      if (typeof value === 'string') found.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    try { walk(JSON.parse(key)); } catch { /* not JSON */ }
  }
  return found.map(name => (sourceRoot && name.startsWith(`${sourceRoot}/`) ? name.slice(sourceRoot.length + 1) : name).replace(/^\.\//, ''));
}

/**
 * Ruling 190's second-reader postings, read from the base that buildBase
 * sealed. A later reader is the source of an edge or a reference that differs
 * between the parent and target oracles, in a file the change does not touch;
 * its producer is the base reference at that file, caller, line and column
 * (readBaseDependencies has the rule), and for an edge the one of the name and
 * kind the edge's metadata gives (madeBy). Each later reader must post a key that
 * names a changed file (or one of `inputKeys`) and no ('scope','project'), and
 * one of them must have hit a memo whose stored reads name a changed file (or
 * an input key), filled once by a reader in another file (plan 1.6), or with
 * options.memoHit 'same-file-producer' by another producer in the reader's own
 * file. Finding no later reader fails.
 */
export function expectSecondReaderPostings(run: MemoRun, spec: MemoCase,
  inputKeys: ReadonlyArray<PostingKey> = [], options: SecondReaderOptions = {}): void {
  const base = run.base;
  const fail = (problems: string[]) => {
    throw new Error(`expectSecondReaderPostings: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
  };
  if (!base) fail(['the run holds no base postings (runMemoCase reads them after buildBase)']);
  if (base!.unreadable !== undefined) fail([`the base could not be read: ${base!.unreadable}`]);
  const { references, sourceRoot } = base!;
  const changed = Object.keys(spec.change);
  const changedFiles = new Set(changed);
  const known = [...new Set([...base!.files, ...Object.keys(spec.before), ...changed])].sort((a, b) => b.length - a.length);
  const namesInput = ({ kind, key }: BasePosting) => namedPaths(key, sourceRoot).some(name => changedFiles.has(name)) ||
    inputKeys.some(([inputKind, inputKey]) => inputKind === kind && inputKey === key);
  const describe = (r: BaseReference) =>
    `producer ${r.producer} (${r.file} ${r.caller || r.callerId} ${r.line}:${r.column} ${r.referenceKind} ${JSON.stringify(r.referenceName)})`;
  const problems: string[] = [];
  const readers = new Map<number, BaseReference>();
  const attach = (row: string, matches: BaseReference[]) => {
    if (matches.length === 0) problems.push(`${row}: no base reference at its file and position, so no producer posts for this reader`);
    for (const reference of matches) {
      if (reference.nodePosting) readers.set(reference.producer, reference);
      else problems.push(`${row}: ${describe(reference)} posts no ('node', ${JSON.stringify(reference.callerId)}) in the base, so it is no reader there (${reference.postings.length} postings)`);
    }
  };
  for (const row of differing(run.parent.edges, run.target.edges)) {
    const [source, kind, , line, column, , metadata] =
      JSON.parse(row) as [string, string, string, number | null, number | null, string | null, string | null];
    const file = known.find(candidate => source.startsWith(`${candidate}:`));
    if (file !== undefined && changedFiles.has(file)) continue;
    if (file === undefined) {
      problems.push(`edge ${row}: its source is in no file of the case`);
      continue;
    }
    const caller = source.slice(file.length + 1);
    const at = (r: BaseReference) => r.file === file && r.line === line && r.column === column;
    const exact = references.filter(r => at(r) && r.caller === caller);
    attach(`edge ${row}`, madeBy(exact.length ? exact : references.filter(at), kind, metadata));
  }
  for (const row of differing(run.parent.refs, run.target.refs)) {
    const [file, line, column, name] = JSON.parse(row) as [string, number | null, number | null, string];
    if (changedFiles.has(file)) continue;
    attach(`reference ${row}`, references.filter(r => r.file === file && r.line === line && r.column === column && r.referenceName === name));
  }
  if (readers.size === 0) {
    fail([`no later reader: no edge or reference that differs between the parent and target oracles has a reader in a file the change does not touch (changed: ${changed.join(', ')})`, ...problems]);
  }
  const keys = inputKeys.length ? ` or one of the input keys ${JSON.stringify(inputKeys)}` : '';
  for (const reader of readers.values()) {
    const shown = reader.postings.map(({ kind, key }) => `${kind}|${key}`).join(', ');
    if (!reader.postings.some(namesInput)) problems.push(`${describe(reader)} posts no key naming a changed file (${changed.join(', ')})${keys}; it posts: ${shown}`);
    if (reader.postings.some(({ kind, key }) => kind === 'scope' && key === 'project')) {
      problems.push(`${describe(reader)} posts ('scope','project'), which selects it for every change and hides a memo hit that posts nothing`);
    }
  }
  const memo = base!.memo;
  if (options.memoHit === 'direct-post') {
    const files = new Set([...readers.values()].map(reader => reader.file));
    if (files.size < 2) {
      problems.push(`a cache that posts on every call needs later readers in two files, one of them hitting the cache (ruling 190): readers in ${[...files].join(', ')}`);
    }
  } else if (!memo) {
    problems.push('the base build began no occurrence in this process, so no memo fill or hit was read (plan 1.6)');
  } else {
    const fills = new Map<string, MemoEvent[]>();
    for (const event of memo.events) {
      if (event.op !== 'fill') continue;
      const entry = `${event.memo}\0${event.key}`;
      fills.set(entry, [...fills.get(entry) ?? [], event]);
    }
    const fileOf = new Map(references.map(r => [r.producer, r.file]));
    const tried: string[] = [];
    const shared = memo.events.some(event => {
      const reader = event.op === 'hit' && event.producer !== undefined ? readers.get(event.producer) : undefined;
      if (!reader) return false;
      const filled = fills.get(`${event.memo}\0${event.key}`) ?? [];
      const filler = filled[0]?.producer;
      const why = !event.reads ? 'the hit found no stored reads'
        : !event.reads.some(namesInput) ? 'its stored reads name no changed file or input key'
        : filled.length !== 1 ? `it was filled ${filled.length} times`
        : filler === undefined ? 'its fill had no active producer'
        : fileOf.get(filler) === undefined ? `its filler, producer ${filler}, has no base reference`
        : fileOf.get(filler) === reader.file && options.memoHit !== 'same-file-producer' ? `its filler, producer ${filler}, is in the reader's own file`
        : filler === reader.producer ? `its filler, producer ${filler}, is the reader itself`
        : undefined;
      if (why) tried.push(`memo ${event.memo} key ${JSON.stringify(event.key)} hit by producer ${reader.producer}: ${why}`);
      return why === undefined;
    });
    if (!shared) {
      problems.push('no later reader hit a memo whose stored reads name a changed file, filled once by a reader in another file (plan 1.6): ' +
        (tried.length ? tried.slice(0, 8).join('; ') : `no later reader hit any memo (${memo.events.length} fills and hits recorded)`));
    }
  }
  if (problems.length) fail(problems);
}
