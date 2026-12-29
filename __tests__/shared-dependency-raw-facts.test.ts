import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { compareOrderedRows, compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import * as scorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { snapshot } from '../src/shared/snapshot';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/keyed-raw-facts';
const settings = `export const Options = {
  cachePolicy: 'lru',
  dumpTransitions: 'long value for the object member summary',
  checkDependencies: 'long value for the object member summary',
  ignoreUntracked: 'long value for the object member summary',
};\n`;
const python = `# before the first declaration
FIRST = 1
SECOND = 2

def serve():
    return FIRST
`;
const before: Record<string, string> = {
  'earlier.py': '# spare line\nMARKER = 1\n',
  'settings.ts': settings,
  'handler.py': python,
  'helper.py': 'def follow():\n    return 1\n',
  'tail.py': 'import helper\n\ndef tail():\n    return helper.follow()\n',
};
const temp: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const folder of temp.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function edges(db: SqliteDatabase) {
  return db.prepare(`SELECT source, target, kind, line, col, metadata, provenance FROM edges ORDER BY abs(id)`).all();
}

function values(db: SqliteDatabase) {
  return db.prepare(`SELECT s.name AS source, t.name AS target, e.source AS sourceId, e.target AS targetId
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = 'handler.py' AND e.kind = 'references' AND e.metadata = '{"valueRef":true}'`).all();
}

function members(db: SqliteDatabase) {
  return db.prepare(`SELECT o.owner, o.names, o.lines FROM object_members o
    JOIN nodes n ON n.id = o.owner WHERE n.file_path = 'settings.ts' ORDER BY o.owner`).all();
}

function compareRawFactPhases(fresh: string, shared: string) {
  const phases = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];
  expect(fs.readdirSync(fresh).filter(file => file.endsWith('.db')).sort()).toEqual(phases);
  expect(fs.readdirSync(shared).filter(file => file.endsWith('.db')).sort()).toEqual(phases);
  for (const phase of phases) {
    const expected = createDatabase(path.join(fresh, phase), { readOnly: true }).db;
    const actual = createDatabase(path.join(shared, phase), { readOnly: true }).db;
    try {
      const settled = phase === '2-resolve-and-link.db' || phase === '3-final.db';
      const zero = settled ? ['unresolved_refs'] : [];
      const counts = compareRows(expected, actual, 'main', phase,
        { only: ['nodes', 'edges', 'unresolved_refs', 'object_members'], zero });
      compareOrderedRows(expected, actual, 'main', phase, { zero });
      if (settled) expect(counts.unresolved_refs, phase).toBe(0);
    } finally { expected.close(); actual.close(); }
  }
}

test.runIf(process.platform === 'linux').each([
  { name: 'an unchanged populated member row', file: 'settings.ts', edit: settings + '// A trailing comment.\n', target: 'FIRST' },
  { name: 'a renamed searchable member', file: 'settings.ts', edit: settings.replace('cachePolicy', 'clockPolicy'),
    target: 'FIRST', member: 'clockPolicy' },
  { name: 'a new earlier edge with stable reference endpoints', file: 'handler.py',
    edit: python.replace('# before the first declaration', 'padding = 0'), target: 'FIRST' },
  { name: 'a changed reference endpoint at the same position', file: 'handler.py',
    edit: python.replace('return FIRST', 'return SECOND'), target: 'SECOND' },
  { name: 'a raw-bearing file moves out of tracked source order', file: 'handler.py',
    edit: python + '# edit\n', target: 'FIRST', reordered: true },
])('preserves phase and publication order with $name', async ({ file, edit, target, member = 'cachePolicy', reordered = false }) => {
  vi.spyOn(scorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-keyed-raw-facts-'));
  temp.push(directory);
  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config', 'codegraph', 'shared.json');
  const store = path.join(directory, 'store');
  fs.mkdirSync(root);
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(directory, 'config'));
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  for (const [filename, text] of Object.entries(before)) fs.writeFileSync(path.join(root, filename), text);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  const { connection: held } = openSharedIndex(checkout);
  if (!held) throw new Error('Shared predecessor did not open');
  try {
    const oldEdges = edges(held.getDb());
    const oldMembers = members(held.getDb());
    expect(oldMembers).toHaveLength(1);
    expect(oldMembers[0]?.names).toContain('cache.Policy');
    const oldSearch = new QueryBuilder(held.getDb(), true);
    expect(oldSearch.findObjectMembers('cachePolicy').map(result => result.node.name)).toEqual(['cachePolicy']);
    expect(oldSearch.findObjectMembers('clockPolicy')).toEqual([]);
    const oldValue = values(held.getDb());
    expect(oldValue).toEqual([expect.objectContaining({ source: 'serve', target: 'FIRST' })]);

    fs.writeFileSync(path.join(root, file), edit);
    const freshRoot = path.join(directory, 'fresh');
    fs.mkdirSync(freshRoot);
    for (const [filename, text] of Object.entries(before)) fs.writeFileSync(path.join(freshRoot, filename), filename === file ? edit : text);
    if (reordered) {
      const first = snapshot(root).sourcePaths;
      expect(first.indexOf('earlier.py')).toBeLessThan(first.indexOf('handler.py'));
      git(root, ['rm', '--cached', 'earlier.py']);
      git(freshRoot, ['init', '-q', '--initial-branch=main']);
      git(freshRoot, ['add', '.']);
      git(freshRoot, ['rm', '--cached', 'earlier.py']);
      const reorderedPaths = snapshot(root).sourcePaths;
      expect(reorderedPaths).toEqual(snapshot(freshRoot).sourcePaths);
      expect(reorderedPaths.indexOf('earlier.py')).toBeGreaterThan(reorderedPaths.indexOf('handler.py'));
    }
    const freshPhases = fs.mkdtempSync(path.join(directory, 'fresh-phases-'));
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', freshPhases);
    const fresh = await CodeGraph.init(freshRoot);
    try { expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
    finally { fresh.close(); }
    const { db: freshDb } = createDatabase(getDatabasePath(freshRoot), { readOnly: true });
    try {
      const exactEdges = edges(freshDb);
      const exactMembers = members(freshDb);
      const exactValue = values(freshDb);
      expect(exactValue).toEqual([expect.objectContaining({ source: 'serve', target })]);
      if (file === 'handler.py') expect(exactEdges).not.toEqual(oldEdges);
      if (member === 'cachePolicy') expect(exactMembers).toEqual(oldMembers);
      else expect(exactMembers).toEqual([{ ...oldMembers[0], names: String(oldMembers[0]?.names).replace('cache.Policy', 'clock.Policy') }]);
      if (file === 'handler.py' && target === 'FIRST') expect(exactValue).toEqual(oldValue);

      const replayOverlay = replay.replayOverlay;
      const syncKeyed = async () => {
        let route: unknown;
        const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
          const result = await replayOverlay({ ...options, measureReplayWork: true });
          route = result.replayWork.dependencyExecution;
          return result;
        });
        try { expect(await syncShared(checkout)).toBe(generation); }
        finally { observed.mockRestore(); }
        return route;
      };
      const sharedPhases = fs.mkdtempSync(path.join(directory, 'shared-phases-'));
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', sharedPhases);
      const route = await syncKeyed();
      compareRawFactPhases(freshPhases, sharedPhases);

      const { connection: latest } = openSharedIndex(checkout);
      if (!latest) throw new Error('Shared replay did not publish');
      try {
        expect(edges(latest.getDb())).toEqual(exactEdges);
        expect(members(latest.getDb())).toEqual(exactMembers);
        expect(values(latest.getDb())).toEqual(exactValue);
        const search = new QueryBuilder(latest.getDb(), true);
        expect(search.findObjectMembers(member).map(result => result.node.name)).toEqual([member]);
        if (member !== 'cachePolicy') expect(search.findObjectMembers('cachePolicy')).toEqual([]);
        if (file === 'handler.py' && target === 'FIRST' && !reordered) {
          const secondFile = 'earlier.py';
          const secondEdit = before[secondFile]!.replace('# spare line', 'extra = 3');
          expect(secondEdit).not.toBe(before[secondFile]);
          fs.writeFileSync(path.join(root, secondFile), secondEdit);
          const nextFreshPhases = fs.mkdtempSync(path.join(directory, 'fresh-again-phases-'));
          vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', nextFreshPhases);
          const nextFreshRoot = fs.mkdtempSync(path.join(directory, 'fresh-again-'));
          const nextFiles = { ...before, [file]: edit, [secondFile]: secondEdit };
          for (const [filename, text] of Object.entries(nextFiles)) {
            fs.writeFileSync(path.join(nextFreshRoot, filename), text);
          }
          const nextFresh = await CodeGraph.init(nextFreshRoot);
          try { expect(await nextFresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 }); }
          finally { nextFresh.close(); }
          const nextSharedPhases = fs.mkdtempSync(path.join(directory, 'shared-again-phases-'));
          vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', nextSharedPhases);
          const nextRoute = await syncKeyed();
          expect(nextRoute, JSON.stringify(nextRoute)).toMatchObject({ route: 'keyed' });
          compareRawFactPhases(nextFreshPhases, nextSharedPhases);
          const { connection: newest } = openSharedIndex(checkout);
          if (!newest) throw new Error('Second shared replay did not publish');
          const nextFreshDb = createDatabase(getDatabasePath(nextFreshRoot), { readOnly: true }).db;
          try {
            expect(edges(nextFreshDb)).not.toEqual(exactEdges);
            expect(edges(newest.getDb())).toEqual(edges(nextFreshDb));
            expect(edges(latest.getDb())).toEqual(exactEdges);
          } finally { nextFreshDb.close(); newest.close(); }
        }
      } finally { latest.close(); }
      expect(edges(held.getDb())).toEqual(oldEdges);
      expect(members(held.getDb())).toEqual(oldMembers);
      expect(oldSearch.findObjectMembers('cachePolicy').map(result => result.node.name)).toEqual(['cachePolicy']);
      expect(oldSearch.findObjectMembers('clockPolicy')).toEqual([]);
      expect(route, JSON.stringify(route)).toMatchObject(reordered
        ? { route: 'fallback', reason: 'unproved-predecessor-raw-edge-order' } : { route: 'keyed' });
    } finally { freshDb.close(); }
  } finally { held.close(); }
}, 60_000);
