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
 * - the six boundaries of class membership, each compared with a fresh index
 *   of the target, with the members the keyed sync staged;
 * - controls: with ('content-class', id) postings dropped, an edit that makes
 *   a file match must leave the published graph wrong; with an unusable base
 *   row, the same answers through the scan.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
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
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoRun } from './shared-memo-fixture';

const WHOLE_SCANS = ['getAllFilePaths', 'getAllFiles', 'getAllNodeNames', 'iterateNodeNames', 'getAllNodes'] as const;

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

/** The members each keyed stage gave its resolver. */
function captureStagedClasses(): Array<Map<string, readonly string[]>> {
  const staged: Array<Map<string, readonly string[]>> = [];
  const set = ReferenceResolver.prototype.setReplayContentClasses;
  vi.spyOn(ReferenceResolver.prototype, 'setReplayContentClasses').mockImplementation(function (this: ReferenceResolver, classes) {
    staged.push(new Map(classes));
    return set.call(this, classes);
  });
  return staged;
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

/** The six boundaries of the member's class membership (ruling 199 condition 4), with the members after each. */
function boundaries(c: ClassCase): Array<[name: string, spec: MemoCase, members: string[]]> {
  return [
    ['an edit makes a file match', { before: { ...c.fixed, [c.member]: c.notMatching }, change: { [c.member]: c.matching } }, [c.member]],
    ['a new file matches', { before: { ...c.fixed }, change: { [c.member]: c.matching } }, [c.member]],
    ['a file renamed into the extension matches', { before: { ...c.fixed, [c.outside]: c.matching }, change: { [c.outside]: null, [c.member]: c.matching } }, [c.member]],
    ['a file that becomes indexed matches', {
      before: { ...c.fixed, [c.member]: c.matching, 'codegraph.json': `${JSON.stringify({ exclude: [c.member] })}\n` },
      change: { 'codegraph.json': '{}\n' },
    }, [c.member]],
    ['an edit makes the member stop matching', { before: { ...c.fixed, [c.member]: c.matching }, change: { [c.member]: c.notMatching } }, []],
    ['the member is deleted', { before: { ...c.fixed, [c.member]: c.matching }, change: { [c.member]: null } }, []],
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
    }, 300_000);

    test(`an unrelated ${c.language} edit publishes a fresh index's graph`, async () => {
      const { run } = await unrelatedRun();
      expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      expect(run.synced.edges, 'published edges against a fresh index of the target').toEqual(run.target.edges);
      expect(run.synced.refs, 'published references against a fresh index of the target').toEqual(run.target.refs);
    }, 300_000);

    test(`control: a forced exact ${c.language} sync of the same edit shows the site scan`, async () => {
      const counted = await forcedExactScans(unrelatedEdit(c), c.sites, c.disabledPasses);
      expect(counted.syncs).toBe(1);
      expect(siteScans(counted).length, 'whole scans from the memo sites during the forced exact sync').toBeGreaterThan(0);
    }, 300_000);

    test.each(boundaries(c))(`${c.language}: %s`, async (_name, spec, members) => {
      const staged = captureStagedClasses();
      const run = await runMemoCase(spec, options);
      console.log(JSON.stringify({ check: 'content-class-boundary', classId: c.classId, case: _name, routes: run.routes,
        staged: staged.map(classes => classes.get(c.classId)) }));
      expectTargetParity(run);
      if (keyed(run)) {
        expect(staged.length, 'the keyed stage gave its resolver the members').toBeGreaterThan(0);
        for (const classes of staged) expect(classes.get(c.classId), 'members the keyed stage derived').toEqual(members);
      }
    }, 300_000);

    test(`control: without ('content-class', ${c.classId}) postings an edit that makes a file match leaves the readers stale`, async () => {
      const read = ResolutionDependencyCapture.prototype.read;
      vi.spyOn(ResolutionDependencyCapture.prototype, 'read').mockImplementation(function (this: ResolutionDependencyCapture, kind, key, empty) {
        if (kind === 'content-class') return;
        return read.call(this, kind, key, empty);
      });
      const [, spec] = boundaries(c)[0]!;
      const run = await runMemoCase(spec, options);
      expect(keyed(run), `the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      expect(() => expectKeyedTargetParity(run), 'parity without the content-class postings').toThrow();
    }, 300_000);

    test.each(boundaries(c).filter((_, i) => i === 0 || i === 4))(
      `control: ${c.language} with an unusable base row, %s: the same answers through the scan`, async (_name, spec) => {
        vi.spyOn(contentClassStage, 'baseContentClasses').mockImplementation(() => '{}');
        const staged = captureStagedClasses();
        const counted = countSiteScans(c.sites);
        const run = await runMemoCase(spec, options);
        expectTargetParity(run);
        expect(staged, 'no keyed stage without a usable row').toEqual([]);
        if (keyed(run)) expect(siteScans(counted).length, 'the keyed sync scanned instead').toBeGreaterThan(0);
      }, 300_000);
  });
}
