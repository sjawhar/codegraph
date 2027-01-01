/**
 * Ruling 214 item 6 (INFRA-6812 R9, PR c2): a resolver reader of the whole
 * file list moves onto a content class (ruling 199), so it reads only the
 * class's members and posts ('content-class', id) instead of
 * ('source-order',''), which every added or deleted file touches.
 * describeContentClass (shared-keyed-content-class-fixture.ts) adds 4, 16 and
 * 64 unrelated files of the language; this deletes as many, and adds and
 * deletes the member. For each class:
 * - a keyed sync that deletes 4, 16 and 64 unrelated files selects no posting
 *   of any reader;
 * - a keyed sync that adds the member, and one that deletes it, selects the
 *   readers and publishes a fresh index's graph, which the change moves.
 * Every sync takes the keyed route and publishes a fresh index's graph, except
 * the add of a member the readers include (ClassCase.memberIncluded), which
 * replays them exactly: that sync's graph is checked, with its route reported.
 */
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as selection from '../src/shared/replay-dependency-selection';
import type { ClassCase } from './shared-keyed-content-class-fixture';
import { expectKeyedTargetParity, runMemoCase, type MemoCase, type MemoRun } from './shared-memo-fixture';

const SIZES = [4, 16, 64] as const;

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

/** The readers' base postings that the sync's changed lookups select, ('scope','project') aside, each with its reference. */
function readerSelections(run: MemoRun, readers: readonly string[], changed: ReadonlySet<string>): string[] {
  expect(run.base?.unreadable, 'the base postings were read').toBeUndefined();
  const root = run.base?.sourceRoot;
  const references = (run.base?.references ?? []).filter(reference => readers.includes(reference.file));
  expect(references.length, 'base references in the background readers').toBeGreaterThan(0);
  return references.flatMap(reference => reference.postings
    .map(posting => ({ ...posting, key: root && posting.key.startsWith(`${root}/`) ? posting.key.slice(root.length + 1) : posting.key }))
    .filter(posting => !(posting.kind === 'scope' && posting.key === 'project') && changed.has(`${posting.kind}\0${posting.key}`))
    .map(posting => `${reference.file}:${reference.line}:${reference.column} ${reference.referenceName} <- ${posting.kind} ${posting.key}`));
}

/** Run ruling 214 item 6's delete and member rows for one class, beside describeContentClass's rows. */
export function describeResolverFileListClass(c: ClassCase): void {
  const options = { disabledPasses: [...c.disabledPasses] };
  const withMember = { ...c.fixed, [c.member]: c.matching };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** One keyed sync of `spec`: the readers' postings it selects, with the route and parity checked. */
  async function syncSelecting(spec: MemoCase, what: string): Promise<{ run: MemoRun; selected: string[] }> {
    const lookups = captureSelections();
    try {
      const run = await runMemoCase(spec, options);
      const keyed = run.routes.length > 0 && run.routes.every(route => route.route === 'keyed' && route.reason === undefined);
      expect(keyed, `${what}: the sync took the keyed route: ${JSON.stringify(run.routes)}`).toBe(true);
      const changed = new Set(lookups.flat().map(([kind, key]) => `${kind}\0${key}`));
      expect(changed.size, `${what}: the keyed sync selected`).toBeGreaterThan(0);
      expect(run.synced.edges, `${what}: published edges against a fresh index of the target`).toEqual(run.target.edges);
      expect(run.synced.refs, `${what}: published references against a fresh index of the target`).toEqual(run.target.refs);
      return { run, selected: readerSelections(run, c.readers, changed) };
    } finally {
      vi.restoreAllMocks();
    }
  }

  describe.runIf(process.platform === 'linux')(`resolver file list ${c.classId} (${c.language}), keyed (ruling 214 item 6)`, () => {
    // Each deleted file is the class-free file's text under a new name, in a directory no reader lists.
    test(`deleting unrelated ${c.language} files selects no reader, at 4, 16 and 64 files`, async () => {
      const extension = path.extname(c.plain);
      const selectedAt: Record<number, string[]> = {};
      for (const size of SIZES) {
        const unrelated = Object.fromEntries(Array.from({ length: size }, (_, i) => [`grown/unrelated_${i}${extension}`, c.fixed[c.plain]!]));
        const gone = Object.fromEntries(Object.keys(unrelated).map(file => [file, null]));
        selectedAt[size] = (await syncSelecting({ before: { ...withMember, ...unrelated }, change: gone }, `delete ${size}`)).selected;
      }
      console.log(JSON.stringify({ check: 'resolver-file-list-deletes', classId: c.classId,
        selected: Object.fromEntries(Object.entries(selectedAt).map(([size, rows]) => [size, rows.length])), rows: selectedAt[SIZES[0]] }));
      expect(selectedAt, 'readers the deleted files select (their posting), by the number of files deleted')
        .toEqual(Object.fromEntries(SIZES.map(size => [size, []])));
    }, 900_000);

    if (c.memberIncluded) {
      // A member the readers include is an input of their extraction (ClassCase.memberIncluded): its add
      // replays them exactly, so the row checks the graph it publishes, with the route reported.
      test(`adding the ${c.language} member, which the readers include, publishes a fresh index's graph`, async () => {
        const run = await runMemoCase({ before: { ...c.fixed }, change: { [c.member]: c.matching } }, options);
        console.log(JSON.stringify({ check: 'resolver-file-list-member-added', classId: c.classId, routes: run.routes }));
        expect(run.parent, 'the added member moves the fresh graph').not.toEqual(run.target);
        expect(run.synced.edges, `published edges against a fresh index of the target (routes ${JSON.stringify(run.routes)})`).toEqual(run.target.edges);
        expect(run.synced.refs, `published references against a fresh index of the target (routes ${JSON.stringify(run.routes)})`).toEqual(run.target.refs);
      }, 300_000);
    } else {
      test(`adding the ${c.language} member selects the readers, with parity`, async () => {
        const { run, selected } = await syncSelecting({ before: { ...c.fixed }, change: { [c.member]: c.matching } }, 'member added');
        console.log(JSON.stringify({ check: 'resolver-file-list-member-added', classId: c.classId, selected }));
        expect(selected, 'reader postings the added member selects').not.toEqual([]);
        expectKeyedTargetParity(run);
      }, 300_000);
    }

    test(`deleting the ${c.language} member selects the readers, with parity`, async () => {
      const { run, selected } = await syncSelecting({ before: withMember, change: { [c.member]: null } }, 'member deleted');
      console.log(JSON.stringify({ check: 'resolver-file-list-member-deleted', classId: c.classId, selected }));
      expect(selected, 'reader postings the deleted member selects').not.toEqual([]);
      expectKeyedTargetParity(run);
    }, 300_000);
  });
}
