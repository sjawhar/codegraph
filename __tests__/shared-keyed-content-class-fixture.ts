/**
 * Ruling 199 fixture: memos that collect "every file whose text says X"
 * (content classes, src/resolution/content-classes.ts) on a keyed shared
 * sync. Each class gets:
 * - an unrelated edit to one background reader: no whole scan of the file
 *   population from the memo's site anywhere in the sync, no other reader
 *   selected, no reader posting a row for each file of the language, and
 *   the published graph equal to a fresh index of the target;
 * - a forced exact sync of the same edit, which must show the site's scan
 *   (the counter's control);
 * - the boundaries of class membership (an edit, a new file, a rename in and
 *   out, a delete, a path entering and leaving the indexed set), each
 *   compared with a fresh index of the target, with the members each stage
 *   derived compared with a fresh scan of that index's files (ruling 199
 *   item 6); and an overlay chain (ruling 203 item 4);
 * - controls: with ('content-class', id) postings dropped, an edit that makes
 *   a file match must leave the published graph wrong; with an unusable base
 *   row, the same answers through the scan.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { openSharedIndex } from '../src/shared/store';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import * as contentClassStage from '../src/shared/content-class-stage';
import * as init from '../src/shared/init';
import * as replay from '../src/shared/replay';
import * as selection from '../src/shared/replay-dependency-selection';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { contentClass, contentClassMembersAmong } from '../src/resolution/content-classes';
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoRun } from './shared-memo-fixture';

const WHOLE_SCANS = ['getAllFilePaths', 'getAllFiles', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes'] as const;
/** Unrelated files of the language the growth test adds (C2Review M4). */
const GROWTH_SIZES = [4, 16, 64] as const;

export interface ClassCase {
  /** The language's name in test titles. */
  language: string;
  /** The content class the memo reads. */
  classId: string;
  /** The memo sites whose whole scans count, by the name of their function in the stack. */
  sites: readonly string[];
  disabledPasses: readonly string[];
  /** Files in every case: the readers' target, other files of the language, the readers. */
  fixed: Record<string, string>;
  /** The background readers, in source order (each holds a reference the memo answers). */
  readers: readonly string[];
  /** A file of the language that is in no class and that no reader needs. */
  plain: string;
  /** The file whose membership the boundaries move, and its text in and out of the class (same nodes where the language allows). */
  member: string;
  matching: string;
  notMatching: string;
  /** The member's text under a name no language indexes, for the rename. */
  outside: string;
  /** Files of `fixed` that are members in every case besides `member`; a fresh scan of each case's target must hold them. */
  fixedMembers?: readonly string[];
}

interface Scan {
  name: string;
  sites: string[];
  stack: string;
}

/** Each whole scan made while a shared sync runs, with the memo sites on its stack. */
function countSiteScans(sites: readonly string[]): { scans: Scan[]; syncs: number } {
  const counted = { scans: [] as Scan[], syncs: 0 };
  let open = 0;
  for (const name of WHOLE_SCANS) {
    const original = QueryBuilder.prototype[name] as (this: QueryBuilder, ...args: unknown[]) => unknown;
    vi.spyOn(QueryBuilder.prototype, name).mockImplementation(function (this: QueryBuilder, ...args: unknown[]) {
      if (open > 0) {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 80;
        const stack = (new Error().stack ?? '').split('\n').slice(2).map(line => line.trim()).join(' < ');
        Error.stackTraceLimit = limit;
        counted.scans.push({ name, sites: sites.filter(site => new RegExp(`\\b${site} \\(`).test(stack)), stack });
      }
      return original.apply(this, args);
    } as never);
  }
  const sync = init.syncShared;
  vi.spyOn(init, 'syncShared').mockImplementation(async (...args) => {
    counted.syncs++;
    open++;
    try { return await sync(...args); } finally { open--; }
  });
  return counted;
}

function siteScans(counted: { scans: Scan[] }): string[] {
  return counted.scans.filter(scan => scan.sites.length).map(scan => `${scan.name} [${scan.sites.join(', ')}] < ${scan.stack}`);
}

/** Every selection a sync made: what changed, as posting addresses. */
function captureSelections(): Array<readonly (readonly [string, string])[]> {
  const lookups: Array<readonly (readonly [string, string])[]> = [];
  const seek = selection.seekChangedReferenceDependencies;
  vi.spyOn(selection, 'seekChangedReferenceDependencies').mockImplementation((...args) => {
    const result = seek(...args);
    if (result) lookups.push(result.changedLookups as readonly (readonly [string, string])[]);
    return result;
  });
  return lookups;
}

/** The members each keyed stage gave its resolver, by class, as the resolver asked for them. */
function captureStagedClasses(): Array<Map<string, readonly string[] | undefined>> {
  const staged: Array<Map<string, readonly string[] | undefined>> = [];
  const set = ReferenceResolver.prototype.setReplayContentClasses;
  vi.spyOn(ReferenceResolver.prototype, 'setReplayContentClasses').mockImplementation(function (this: ReferenceResolver, classes) {
    const asked = new Map<string, readonly string[] | undefined>();
    staged.push(asked);
    return set.call(this, {
      members(id) {
        const members = classes.members(id);
        asked.set(id, members && [...members]);
        return members;
      },
    });
  });
  return staged;
}

/** Each stage was asked for the class and gave exactly these members, whatever the route. */
function expectStagedMembers(staged: Array<Map<string, readonly string[] | undefined>>, id: string, members: readonly string[]): void {
  for (const asked of staged) {
    expect(asked.has(id), `the stage was asked for ${id} (asked: ${JSON.stringify([...asked.keys()])})`).toBe(true);
    expect(asked.get(id), `members of ${id} the stage derived, against a fresh scan of the target`).toEqual(members);
  }
}

/**
 * The class's members in each fresh index of the target (the `oracle-target`
 * checkout runMemoCase and chainedRun index): a scan of the files that index
 * holds, each read from its tree, as a context without the class's list reads
 * them (ruling 199 item 6: the staged list equals a fresh scan's).
 */
function captureFreshMembers(id: string): string[][] {
  const scans: string[][] = [];
  const indexAll = CodeGraph.prototype.indexAll;
  vi.spyOn(CodeGraph.prototype, 'indexAll').mockImplementation(async function (this: CodeGraph, ...args: Parameters<CodeGraph['indexAll']>) {
    const result = await indexAll.apply(this, args);
    const root = this.getProjectRoot();
    if (path.basename(root) === 'oracle-target') {
      scans.push(contentClassMembersAmong(contentClass(id), this.getFiles().map(file => file.path), file => {
        try { return fs.readFileSync(path.join(root, file), 'utf8'); } catch { return null; }
      }));
    }
    return result;
  });
  return scans;
}

/**
 * The one fresh scan of the target. It holds the fixture's fixed members, and
 * the member exactly when the case puts it in the class, so an empty or
 * missing scan cannot pass as the stage's answer.
 */
function freshMembers(c: ClassCase, scans: readonly string[][], memberIn: boolean): string[] {
  expect(scans.length, 'fresh indexes of the target scanned').toBe(1);
  const members = scans[0]!;
  expect(members, `fixed members of ${c.classId} in the fresh scan`).toEqual(expect.arrayContaining([...c.fixedMembers ?? []]));
  expect(members.includes(c.member), `${c.member} in ${c.classId} in the fresh scan`).toBe(memberIn);
  return members;
}

/** The published graph equals a fresh index of the target, which differs from the parent's; the route is reported, not required. */
function expectTargetParity(run: MemoRun): void {
  expect(run.target.edges.length, 'the target oracle has edges').toBeGreaterThan(0);
  expect(run.parent, 'the fixture changes the fresh graph, so the parent oracle must differ').not.toEqual(run.target);
  expect(run.synced.edges, `published edges against a fresh index of the target (routes ${JSON.stringify(run.routes)})`).toEqual(run.target.edges);
  expect(run.synced.refs, `published references against a fresh index of the target (routes ${JSON.stringify(run.routes)})`).toEqual(run.target.refs);
}

/** The base's references in the readers' files, with each posting key read as a repository path. */
function baseReferences(run: MemoRun) {
  expect(run.base?.unreadable, 'the base postings were read').toBeUndefined();
  const root = run.base?.sourceRoot;
  return (run.base?.references ?? []).map(reference => ({
    ...reference,
    postings: reference.postings.map(posting => ({
      ...posting, key: root && posting.key.startsWith(`${root}/`) ? posting.key.slice(root.length + 1) : posting.key,
    })),
  }));
}

const keyed = (run: MemoRun) => run.routes.length > 0 && run.routes.every(route => route.route === 'keyed' && route.reason === undefined);

const directories: string[] = [];

/** The same edit under forced exact replay, counting the whole scans. */
async function forcedExactScans(spec: MemoCase, sites: readonly string[], disabledPasses: readonly string[]): Promise<{ scans: Scan[]; syncs: number }> {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const restore: Array<() => void> = [];
  for (const name of disabledPasses) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    restore.push(() => { pass.gate = gate; });
  }
  try {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-content-class-exact-'));
    directories.push(directory);
    const repo = 'github.com/example/content-class-exact';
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
    const write = (files: Record<string, string | null>) => {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) { fs.rmSync(path.join(root, file)); continue; }
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      }
    };
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    write(spec.before);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The fixture was not configured for shared CodeGraph');
    const { generation } = await buildBase(repo);
    expect(await init.initShared(checkout)).toBe(generation);
    const original = replay.replayOverlay;
    const forced = vi.spyOn(replay, 'replayOverlay').mockImplementation(options => original({ ...options, forceExactReplay: true }));
    const counted = countSiteScans(sites);
    write(spec.change);
    expect(await init.syncShared(checkout)).toBe(generation);
    expect(forced, 'the sync replayed the overlay').toHaveBeenCalled();
    return counted;
  } finally {
    for (const undo of restore) undo();
  }
}

const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;

function readGraph(db: SqliteDatabase): { edges: string[]; refs: string[] } {
  const rows = (sql: string) => (db.prepare(sql).all() as Array<Record<string, unknown>>).map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES), refs: rows(REFS) };
}

function writeTree(root: string, files: Record<string, string | null>): void {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) { fs.rmSync(path.join(root, file), { force: true }); continue; }
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

const commitAll = (root: string) => git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'Fixture']);

/**
 * Ruling 203 item 4: an overlay chain. Publish `first` as an overlay, then
 * sync `second` on it, recording the routes and the members the second
 * sync's stage derived; compare with fresh indexes of before+first+second
 * (the target) and of before+first (the parent).
 */
async function chainedRun(before: Record<string, string>, first: Record<string, string | null>,
  second: Record<string, string | null>, disabledPasses: readonly string[]) {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const restore: Array<() => void> = [];
  for (const name of disabledPasses) {
    const pass = callbackSynthesis.SYNTH_PASSES.find(candidate => candidate.name === name);
    if (!pass) throw new Error(`No synthesis pass named ${name}`);
    const gate = pass.gate;
    pass.gate = () => false;
    restore.push(() => { pass.gate = gate; });
  }
  try {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-content-class-chain-'));
    directories.push(directory);
    const repo = 'github.com/example/content-class-chain';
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
    writeTree(root, before);
    git(root, ['add', '.']);
    commitAll(root);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The fixture was not configured for shared CodeGraph');
    const { generation } = await buildBase(repo);
    expect(await init.initShared(checkout)).toBe(generation);
    writeTree(root, first);
    expect(await init.syncShared(checkout)).toBe(generation);
    const staged = captureStagedClasses();
    const routes: Array<{ route?: string; reason?: string }> = [];
    const original = replay.replayOverlay;
    const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await original({ ...options, measureReplayWork: true });
      const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: { route?: string; reason?: string } };
      routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
      return result;
    });
    writeTree(root, second);
    try { expect(await init.syncShared(checkout)).toBe(generation); } finally { observed.mockRestore(); }
    const { connection, status } = openSharedIndex(checkout);
    if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
    let synced: { edges: string[]; refs: string[] };
    try { synced = readGraph(connection.getDb()); } finally { connection.close(); }
    const fresh = async (which: string, changes: Array<Record<string, string | null>>) => {
      const oracle = path.join(directory, `oracle-${which}`);
      fs.mkdirSync(oracle);
      git(oracle, ['init', '-q', '--initial-branch=main']);
      git(oracle, ['config', 'core.autocrlf', 'false']);
      writeTree(oracle, before);
      git(oracle, ['add', '.']);
      commitAll(oracle);
      for (const change of changes) writeTree(oracle, change);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${which}`));
      const graph = await CodeGraph.init(oracle);
      try {
        expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      } finally { graph.close(); }
      const db = createDatabase(getDatabasePath(oracle), { readOnly: true }).db;
      try { return readGraph(db); } finally { db.close(); }
    };
    return { routes, staged, synced, target: await fresh('target', [first, second]), parent: await fresh('parent', [first]) };
  } finally {
    for (const undo of restore) undo();
  }
}

/** The boundaries of the member's class membership (ruling 199 condition 4, ruling 203), with whether the member is in the class after each. */
function boundaries(c: ClassCase): Array<[name: string, spec: MemoCase, memberIn: boolean]> {
  return [
    ['an edit makes a file match', { before: { ...c.fixed, [c.member]: c.notMatching }, change: { [c.member]: c.matching } }, true],
    ['a new file matches', { before: { ...c.fixed }, change: { [c.member]: c.matching } }, true],
    ['a file renamed into the extension matches', { before: { ...c.fixed, [c.outside]: c.matching }, change: { [c.outside]: null, [c.member]: c.matching } }, true],
    ['a file that becomes indexed matches', {
      before: { ...c.fixed, [c.member]: c.matching, 'codegraph.json': `${JSON.stringify({ exclude: [c.member] })}\n` },
      change: { 'codegraph.json': '{}\n' },
    }, true],
    ['an edit makes the member stop matching', { before: { ...c.fixed, [c.member]: c.matching }, change: { [c.member]: c.notMatching } }, false],
    ['the member is deleted', { before: { ...c.fixed, [c.member]: c.matching }, change: { [c.member]: null } }, false],
    ['the member is renamed out of the extensions', { before: { ...c.fixed, [c.member]: c.matching }, change: { [c.member]: null, [c.outside]: c.matching } }, false],
    ['the member leaves the indexed set', {
      before: { ...c.fixed, [c.member]: c.matching, 'codegraph.json': '{}\n' },
      change: { 'codegraph.json': `${JSON.stringify({ exclude: [c.member] })}\n` },
    }, false],
    // The same two through an ignore rule: git commits no ignored file, so the change writes the member for the oracles' clones.
    ['an ignore rule stops ignoring a file that matches', {
      before: { ...c.fixed, [c.member]: c.matching, '.gitignore': `/${c.member}\n` },
      change: { '.gitignore': '# none\n', [c.member]: c.matching },
    }, true],
    ['an ignore rule comes to ignore the member', {
      before: { ...c.fixed, [c.member]: c.matching, '.gitignore': '# none\n' },
      change: { '.gitignore': `/${c.member}\n` },
    }, false],
  ];
}

/** The unrelated edit: a comment after the last reader's code. */
function unrelatedEdit(c: ClassCase): MemoCase {
  const edited = c.readers[c.readers.length - 1]!;
  return { before: { ...c.fixed, [c.member]: c.matching }, change: { [edited]: `${c.fixed[edited]}// edited\n` } };
}

/** Run every ruling 199 test for one content class. */
export function describeContentClass(c: ClassCase): void {
  const options = { disabledPasses: [...c.disabledPasses] };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  describe.runIf(process.platform === 'linux')(`content class ${c.classId} (${c.language}), keyed`, () => {
    let unrelated: Promise<{ run: MemoRun; counted: { scans: Scan[]; syncs: number }; lookups: Array<readonly (readonly [string, string])[]> }> | undefined;
    const unrelatedRun = () => (unrelated ??= (async () => {
      const counted = countSiteScans(c.sites);
      const lookups = captureSelections();
      const run = await runMemoCase(unrelatedEdit(c), options);
      console.log(JSON.stringify({ check: 'content-class-unrelated', classId: c.classId, routes: run.routes,
        siteScans: siteScans(counted), lookups }));
      return { run, counted, lookups };
    })());
    const edited = c.readers[c.readers.length - 1]!;
    const unrelatedFiles = new Set([...c.readers, c.plain]);

    test(`an unrelated ${c.language} edit makes no whole scan from ${c.sites.join(', ')}`, async () => {
      const { run, counted } = await unrelatedRun();
      expect(counted.syncs, 'shared syncs inside the count').toBe(1);
      expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      expect(siteScans(counted), 'whole scans from the memo sites during the keyed sync').toEqual([]);
    }, 300_000);

    test(`an unrelated ${c.language} edit selects no other background reader`, async () => {
      const { run, lookups } = await unrelatedRun();
      expect(lookups.length, 'the keyed sync selected').toBeGreaterThan(0);
      const changed = new Set(lookups.flat().map(([kind, key]) => `${kind}\0${key}`));
      const selected = baseReferences(run).filter(reference => c.readers.includes(reference.file) && reference.file !== edited)
        .flatMap(reference => reference.postings
          .filter(posting => !(posting.kind === 'scope' && posting.key === 'project') && changed.has(`${posting.kind}\0${posting.key}`))
          .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} <- ${posting.kind} ${posting.key}`));
      expect(selected, `readers in other files the edit of ${edited} selects (('scope','project') aside)`).toEqual([]);
    }, 300_000);

    test(`no ${c.language} reader posts a row for each file of the language`, async () => {
      const { run } = await unrelatedRun();
      const readers = baseReferences(run).filter(reference => c.readers.includes(reference.file));
      expect(readers.length, 'base references in the background readers').toBeGreaterThan(0);
      const rows = readers.flatMap(reference => reference.postings
        .filter(posting => posting.kind === 'source' && posting.key !== reference.file && unrelatedFiles.has(posting.key))
        .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} -> source ${posting.key}`));
      expect(rows, 'source postings of other background readers or of a file in no class').toEqual([]);
      // A reader asks the classes it needs, never one key per name of a family (ruling 203).
      const keys = readers.filter(reference => reference.postings.filter(posting => posting.kind === 'content-class').length > 3)
        .map(reference => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName}: ${
          reference.postings.filter(posting => posting.kind === 'content-class').map(posting => posting.key).join(', ')}`);
      expect(keys, 'readers posting more than three content-class keys').toEqual([]);
    }, 300_000);

    test(`each ${c.language} reader posts ('content-class', ${c.classId}) and no other key of its family`, async () => {
      const { run } = await unrelatedRun();
      const references = baseReferences(run).filter(reference => c.readers.includes(reference.file));
      const posting = new Set(references.filter(reference => reference.postings
        .some(posting => posting.kind === 'content-class' && posting.key === c.classId)).map(reference => reference.file));
      expect(c.readers.filter(file => !posting.has(file)), `readers with no reference posting ('content-class', ${c.classId})`).toEqual([]);
      // Ruling 203: a reader posts the one key it reads, never one key per name of the family.
      const colon = c.classId.indexOf(':');
      const family = colon > 0 ? c.classId.slice(0, colon + 1) : undefined;
      const keys = references.flatMap(reference => reference.postings
        .filter(posting => posting.kind === 'content-class' && family !== undefined && posting.key.startsWith(family))
        .map(posting => posting.key));
      expect([...new Set(keys)].filter(key => key !== c.classId), `other keys of the ${family ?? 'class'} family the readers post`).toEqual([]);
    }, 300_000);

    test(`an unrelated ${c.language} edit publishes a fresh index's graph`, async () => {
      const { run } = await unrelatedRun();
      expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
      expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
    }, 300_000);

    // C2Review M4, ruling 199 item 6: adding unrelated files of the language, in a directory no reader
    // lists, selects no reader at any size (4, 16 and 64 files), so no reader posts again for them.
    // Each added file is the class-free file's text under a new name.
    test(`adding unrelated ${c.language} files selects no reader, at 4, 16 and 64 files`, async () => {
      const lookups = captureSelections();
      const extension = path.extname(c.plain);
      const selectedAt: Record<number, string[]> = {};
      for (const size of GROWTH_SIZES) {
        const seen = lookups.length;
        const added = Object.fromEntries(Array.from({ length: size }, (_, i) => [`grown/unrelated_${i}${extension}`, c.fixed[c.plain]!]));
        const run = await runMemoCase({ before: { ...c.fixed, [c.member]: c.matching }, change: added }, options);
        expect(keyed(run), `${size} files: the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
        const changed = new Set(lookups.slice(seen).flat().map(([kind, key]) => `${kind}\0${key}`));
        expect(changed.size, `${size} files: the keyed sync selected`).toBeGreaterThan(0);
        selectedAt[size] = baseReferences(run).filter(reference => c.readers.includes(reference.file))
          .flatMap(reference => reference.postings
            .filter(posting => !(posting.kind === 'scope' && posting.key === 'project') && changed.has(`${posting.kind}\0${posting.key}`))
            .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} <- ${posting.kind} ${posting.key}`));
        expect(run.synced.edges, `${size} files: published edges against a fresh index of the target`).toEqual(run.target.edges);
        expect(run.synced.refs, `${size} files: published references against a fresh index of the target`).toEqual(run.target.refs);
      }
      console.log(JSON.stringify({ check: 'content-class-growth', classId: c.classId,
        selected: Object.fromEntries(Object.entries(selectedAt).map(([size, rows]) => [size, rows.length])) }));
      expect(selectedAt, 'readers the added files select (their posting), by the number of files added')
        .toEqual(Object.fromEntries(GROWTH_SIZES.map(size => [size, []])));
    }, 900_000);

    test(`control: a forced exact ${c.language} sync of the same edit shows the site scan`, async () => {
      const counted = await forcedExactScans(unrelatedEdit(c), c.sites, c.disabledPasses);
      expect(counted.syncs).toBe(1);
      expect(siteScans(counted).length, 'whole scans from the memo sites during the forced exact sync').toBeGreaterThan(0);
    }, 300_000);

    test.each(boundaries(c))(`${c.language}: %s`, async (_name, spec, memberIn) => {
      const staged = captureStagedClasses();
      const scans = captureFreshMembers(c.classId);
      const run = await runMemoCase(spec, options);
      console.log(JSON.stringify({ check: 'content-class-boundary', classId: c.classId, case: _name, routes: run.routes,
        staged: staged.map(asked => Object.fromEntries(asked)), fresh: scans }));
      const members = freshMembers(c, scans, memberIn);
      if (keyed(run)) expect(staged.length, 'the keyed sync staged the members').toBeGreaterThan(0);
      // Every route that staged a list, keyed or not, against the fresh scan.
      expectStagedMembers(staged, c.classId, members);
      expectTargetParity(run);
    }, 300_000);

    test(`${c.language}: on an overlay that made a file match, an unrelated edit stages the member (ruling 203 item 4)`, async () => {
      const edit = unrelatedEdit(c);
      const scans = captureFreshMembers(c.classId);
      const run = await chainedRun({ ...c.fixed, [c.member]: c.notMatching }, { [c.member]: c.matching }, edit.change, c.disabledPasses);
      console.log(JSON.stringify({ check: 'content-class-chain', classId: c.classId, routes: run.routes,
        staged: run.staged.map(asked => Object.fromEntries(asked)), fresh: scans }));
      expect(run.routes.length > 0 && run.routes.every(route => route.route === 'keyed' && route.reason === undefined),
        `the second sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      expect(run.staged.length, 'the keyed sync staged the members').toBeGreaterThan(0);
      expectStagedMembers(run.staged, c.classId, freshMembers(c, scans, true));
      expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
      expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
    }, 300_000);

    // ('scope','project') is dropped too: it selects every reader for every change, and d4core deletes it.
    test(`control: without ('content-class', ${c.classId}) postings an edit that makes a file match leaves the readers stale`, async () => {
      const read = ResolutionDependencyCapture.prototype.read;
      vi.spyOn(ResolutionDependencyCapture.prototype, 'read').mockImplementation(function (this: ResolutionDependencyCapture, kind, key, empty) {
        if (kind === 'content-class' || (kind === 'scope' && key === 'project')) return;
        return read.call(this, kind, key, empty);
      });
      const lookups = captureSelections();
      const [, spec] = boundaries(c)[0]!;
      const run = await runMemoCase(spec, options);
      expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      const changed = new Set(lookups.flat().map(([kind, key]) => `${kind}\0${key}`));
      const selecting = baseReferences(run).filter(reference => c.readers.includes(reference.file))
        .flatMap(reference => reference.postings.filter(posting => changed.has(`${posting.kind}\0${posting.key}`))
          .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} <- ${posting.kind} ${posting.key}`));
      expect(() => expectKeyedTargetParity(run),
        `parity without the content-class postings (reader postings the change selected: ${JSON.stringify(selecting)})`).toThrow();
    }, 300_000);

    test.each(boundaries(c).filter((_, i) => i === 0 || i === 4))(
      `control: ${c.language} with an unusable base row, %s: the same answers through the scan`, async (_name, spec) => {
        vi.spyOn(contentClassStage, 'sealBaseContentClasses').mockImplementation(() => '{}');
        const staged = captureStagedClasses();
        const counted = countSiteScans(c.sites);
        const run = await runMemoCase(spec, options);
        expectTargetParity(run);
        expect(staged, 'no keyed stage without a usable row').toEqual([]);
        if (keyed(run)) expect(siteScans(counted).length, 'the keyed sync scanned instead').toBeGreaterThan(0);
      }, 300_000);
  });
}
