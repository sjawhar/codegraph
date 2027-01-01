/**
 * A config-only edit publishes the project_metadata a fresh index writes
 * (INFRA-6812, R9 repair plan 1.2, part a, D7; PA3ModuleConfig finding R7).
 *
 * A go.mod edit changes no source file, so its shared sync can replay without
 * extracting one. The published overlay must still read, through every
 * project_metadata reader, what a fresh index of the same tree writes: among
 * them the frameworks the index was read with, which `codegraph status`
 * compares with the frameworks on disk to recommend a re-index. Each cell is
 * one edit, one predecessor (the clean overlay, or an overlay a prior edit
 * left) and one route (the keyed route the sync chooses, or the forced exact
 * replay a section 5 rebuild takes). One edit leaves framework detection as
 * it was; the other adds a framework (GoFrame, from go.mod), so a value the
 * base or a prior overlay wrote would be stale.
 */
import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import {
  cliStatus, GO_MODULE, GO_TREE, goMod, openPublished, openReadOnly, publishedSearchOptions, type Route, scratch, sharedFixture,
  stockIndex, syncOnce, writeFiles,
} from './shared-metadata-fixture';

const log = (step: string, data: Record<string, unknown>) => console.log(`R9_CONFIG_EDIT_METADATA ${JSON.stringify({ step, ...data })}`);
/** GoFrame is detected from its module in go.mod. */
const GOFRAME = '\nrequire github.com/gogf/gf/v2 v2.7.0\n';
/** Two go.mod-only edits: the module path, which resolution reads, and a framework's module, which detection reads. */
const EDITS = {
  'module-path': { 'go.mod': goMod('example.invalid/renamed') },
  'framework-module': { 'go.mod': goMod(GO_MODULE, GOFRAME) },
} as const;
type Edit = keyof typeof EDITS;
/** An unrelated first edit that leaves an overlay with a delta, so the next sync replays against a prior overlay. */
const PRIOR_EDIT = { 'extra.py': 'def extra_helper():\n    return 3\n' };

const directories: string[] = [];
beforeEach(() => {
  // The native scorer is built by the bundle tests; these readers need no FTS ranking.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** Publishes the clean overlay, the optional prior edit, then `edit` by `route`; returns the fixture and what the edit's sync did. */
async function edited(id: string, edit: Edit, prior: boolean, route: Route) {
  const directory = scratch(`codegraph-config-edit-metadata-${id}-`);
  directories.push(directory);
  const fixture = await sharedFixture(directory, id, GO_TREE);
  let first: Awaited<ReturnType<typeof syncOnce>> | null = null;
  if (prior) {
    writeFiles(fixture.root, PRIOR_EDIT);
    first = await syncOnce(fixture, 'keyed');
  }
  writeFiles(fixture.root, EDITS[edit]);
  const run = await syncOnce(fixture, route);
  log('sync', { id, edit, prior, route, first, run });
  return fixture;
}

const cells = (Object.keys(EDITS) as Edit[]).flatMap(edit => [false, true].flatMap(prior =>
  (['keyed', 'exact'] as const).map(route => ({ edit, prior, route }))));

describe.runIf(process.platform === 'linux')('a go.mod-only edit: published project_metadata equals a fresh index', () => {
  for (const { edit, prior, route } of cells) {
    const name = `${edit} ${prior ? 'overlay' : 'clean'} ${route}`;
    test(`${name}: every project_metadata reader answer equals a fresh index`, async () => {
      const fixture = await edited(name.replaceAll(' ', '-'), edit, prior, route);
      const fresh = openReadOnly(await stockIndex(fixture.root, fixture.stock('.codegraph-fresh')));
      const published = await openPublished(fixture);
      try {
        const want = new QueryBuilder(fresh, false).getAllMetadata();
        const got = new QueryBuilder(published.getDb(), true).getAllMetadata();
        const missing = Object.keys(want).filter(key => !Object.hasOwn(got, key)).sort();
        const differing = Object.keys(want).filter(key => Object.hasOwn(got, key) && got[key] !== want[key]).sort();
        log('metadata', { name, missing, differing: Object.fromEntries(differing.map(key => [key, { published: got[key], fresh: want[key] }])),
          fresh: Object.fromEntries(Object.entries(want).filter(([key]) => key.includes('framework'))) });
        expect(missing, 'keys a fresh index writes that the published reader lacks').toEqual([]);
        // Every reader answer, graph rows and search included, through the parity check.
        compareRows(fresh, published.getDb(), 'temp', name,
          { published: true, zero: ['unresolved_refs'], readers: QueryBuilder, ...publishedSearchOptions(published.getDb()) });
      } finally {
        published.close();
        fresh.close();
      }
    }, 300_000);
  }
});

describe.runIf(process.platform === 'linux')('a go.mod-only edit: codegraph status reports framework changes as a fresh index does', () => {
  for (const prior of [false, true]) {
    test(`module-path ${prior ? 'overlay' : 'clean'} keyed, then GoFrame added to go.mod without a sync`, async () => {
      const fixture = await edited(`status-${prior ? 'overlay' : 'clean'}`, 'module-path', prior, 'keyed');
      await stockIndex(fixture.root, fixture.stock('.codegraph-fresh'));
      // The tree on disk moves on: a framework arrives that neither index was read with.
      writeFiles(fixture.root, { 'go.mod': goMod('example.invalid/renamed', GOFRAME) });
      const fields = (status: Record<string, unknown>) => {
        const index = status.index as Record<string, unknown> | undefined;
        expect(index, `UNKNOWN: status --json has no index section: ${JSON.stringify(status)}`).toBeTypeOf('object');
        return { frameworksChangedSinceIndex: index!.frameworksChangedSinceIndex, reindexRecommended: index!.reindexRecommended };
      };
      const fresh = fields(cliStatus(fixture.root, fixture.stock('.codegraph-fresh')));
      const shared = fields(cliStatus(fixture.root, fixture.environment));
      log('status', { prior, fresh, shared });
      expect(fresh.frameworksChangedSinceIndex, 'UNKNOWN: the fresh index reports no framework change').toEqual(
        expect.objectContaining({ added: expect.any(Array), removed: expect.any(Array) }));
      expect(shared).toEqual(fresh);
    }, 300_000);
  }
});
