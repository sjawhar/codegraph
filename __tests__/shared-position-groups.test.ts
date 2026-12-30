import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import * as sharedPhases from '../src/shared/phases';
import { witnessedGroupContacts } from '../src/shared/reference-group-dependencies';
import { replayOverlay, type OverlayReplay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

function logicalGraph(db: SqliteDatabase) {
  const omitted = { files: ['modified_at', 'indexed_at'], nodes: ['updated_at'], edges: ['id'], unresolved_refs: ['id'] };
  return Object.fromEntries(Object.entries(omitted).map(([table, ignore]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => String(name)).filter(name => !ignore.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

interface CallSite {
  caller: string;
  target: string;
  line: number;
  col: number;
}

function orderedCalls(db: SqliteDatabase, order: 'id' | 'replay_order'): Array<CallSite> {
  return db.prepare(`SELECT s.name AS caller, t.qualified_name AS target, e.line, e.col
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' ORDER BY e.${order}`).all() as Array<CallSite>;
}

function readDb<T>(file: string, read: (db: SqliteDatabase) => T, base?: string): T {
  const { db } = createDatabase(file, { readOnly: true });
  try {
    if (base) attachBase(db, base);
    return read(db);
  } finally { db.close(); }
}

async function index(root: string, capture: boolean) {
  const graph = await CodeGraph.init(root);
  try {
    expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
      .toMatchObject({ success: true, filesErrored: 0 });
  } finally { graph.close(); }
}

function sealedGroups(db: SqliteDatabase) {
  return db.prepare(`SELECT g.path, g.population, g.failed, r.reference_name,
      g.first_raw = g.last_raw AS single_row, g.first_edge IS NOT NULL AS has_edges
    FROM reference_group g JOIN raw_unresolved_refs r ON r.id = g.first_raw ORDER BY g.first_raw`).all();
}

async function fixture(source: string, check: (fixture: {
  baseDbPath: string;
  compare(added: string, contents: string, calls: CallSite[]): Promise<{ shared: OverlayReplay; exact: OverlayReplay }>;
}) => Promise<void>) {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-position-groups-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    fs.writeFileSync(path.join(checkoutRoot, 'caller.ts'), source);
    await index(checkoutRoot, true);
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const base = createDatabase(baseDbPath).db;
    try { base.pragma('journal_mode = DELETE'); } finally { base.close(); }

    await check({ baseDbPath, async compare(added, contents, calls) {
      fs.writeFileSync(path.join(checkoutRoot, added), contents);
      const options = { workArea, checkoutRoot, baseDbPath, added: [added], changed: [], deleted: [],
        verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true };
      const admissions: CallSite[][] = [];
      // Inspect the live order used by synthesis, before attachment replaces
      // the replay ordinals with IDs from the base and overlay files.
      vi.stubEnv('CODEGRAPH_TRACE_SHARED_PHASES', path.join(workArea, 'phases.jsonl'));
      const observe = sharedPhases.observeSharedPhases;
      const spy = vi.spyOn(sharedPhases, 'observeSharedPhases').mockImplementation((db, paths, writeSnapshot) => {
        const observer = observe(db, paths, writeSnapshot)!;
        return { ...observer, checkpoint(phase) {
          observer.checkpoint(phase);
          if (phase === 'resolve-and-link') admissions.push(orderedCalls(db, writeSnapshot ? 'replay_order' : 'id'));
        } };
      });
      try {
        const shared = await replayOverlay(options);
        const exact = await replayOverlay({ ...options, forceExactReplay: true });
        await index(checkoutRoot, false);
        expect(admissions).toEqual([calls, calls, calls]);
        const fresh = readDb(getDatabasePath(checkoutRoot), logicalGraph);
        for (const result of [shared, exact]) {
          expect(readDb(result.stageDbPath, logicalGraph, baseDbPath)).toEqual(fresh);
        }
        fs.unlinkSync(getDatabasePath(checkoutRoot));
        fs.unlinkSync(path.join(checkoutRoot, added));
        return { shared, exact };
      } finally {
        spy.mockRestore();
        vi.unstubAllEnvs();
      }
    } });
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
}

it('seals a bare call beside an exact sibling at another column', async () => {
  await fixture(`class Endpoint { static perform() {} }
function stableTarget() {}
export function caller() {
  stableTarget(); Endpoint.perform();
}
`, async ({ baseDbPath, compare }) => {
    const groups = readDb(baseDbPath, db => {
      const raw = db.prepare(`SELECT s.name AS source, r.reference_name, r.line, r.col FROM raw_unresolved_refs r
        JOIN nodes s ON s.id = r.from_node_id ORDER BY r.id`).all();
      expect(raw).toEqual([
        { source: 'caller', reference_name: 'stableTarget', line: 4, col: 2 },
        { source: 'caller', reference_name: 'Endpoint.perform', line: 4, col: 18 },
      ]);
      const witness = db.prepare(`SELECT probes FROM reference_witness WHERE json_extract(key, '$[3]') = 'stableTarget'`).get();
      expect(witnessedGroupContacts(String(witness?.probes), 'typescript')).toContainEqual(['name', 'stableTarget']);
      return sealedGroups(db);
    });
    const { shared, exact } = await compare('unrelated.ts', 'export const revision = 2;\n', [
      { caller: 'caller', target: 'stableTarget', line: 4, col: 2 },
      { caller: 'caller', target: 'Endpoint::perform', line: 4, col: 18 },
    ]);
    expect(groups).toEqual([
      { path: 'caller.ts', population: 1, failed: 0, reference_name: 'stableTarget', single_row: 1, has_edges: 1 },
    ]);
    expect(shared.replayWork).toMatchObject({ rawReferencePopulation: 2, groupReferencesAdmitted: 1,
      rawReferencesVisited: 1, edgeInsertAttempts: 1, groupRejections: { noProof: 1 } });
    expect(exact.replayWork).toMatchObject({ rawReferencePopulation: 2, groupReferencesAdmitted: 0 });
    expect(shared.replayWork.rawReferencesVisited).toBeLessThan(exact.replayWork.rawReferencesVisited);
  });
});

it('seals a parked member call until a candidate resolves it', async () => {
  await fixture(`function caller() {
  DeferredService.finishFixture();
}
`, async ({ baseDbPath, compare }) => {
    const { groups, failed } = readDb(baseDbPath, db => {
      const raw = db.prepare('SELECT * FROM raw_unresolved_refs').all();
      expect(raw).toMatchObject([{ file_path: 'caller.ts', language: 'typescript', status: 'pending',
        reference_name: 'DeferredService.finishFixture', reference_kind: 'calls', line: 2, col: 2 }]);
      const failed = db.prepare('SELECT * FROM unresolved_refs').all();
      expect(failed).toEqual([{ ...raw[0], status: 'failed', name_tail: 'finishFixture' }]);
      const witness = db.prepare(`SELECT outcome, probes FROM reference_witness
        WHERE json_extract(key, '$[3]') = 'DeferredService.finishFixture'`).get();
      expect(JSON.parse(String(witness?.outcome))).toMatchObject({ result: null });
      expect(witnessedGroupContacts(String(witness?.probes), 'typescript', false)).toEqual(expect.arrayContaining([
        ['name', 'DeferredService'], ['name', 'finishFixture'],
      ]));
      return { groups: sealedGroups(db), failed };
    });
    const stable = await compare('unrelated.ts', 'const revision = 2;\n', []);
    expect(readDb(stable.shared.stageDbPath, db => db.prepare('SELECT * FROM unresolved_refs').all(), baseDbPath))
      .toEqual([{ ...failed[0], id: -Number(failed[0]!.id) }]);
    const changed = await compare('provider.ts', 'class DeferredService { static finishFixture() {} }\n', [
      { caller: 'caller', target: 'DeferredService::finishFixture', line: 2, col: 2 },
    ]);
    expect(readDb(changed.shared.stageDbPath, db => db.prepare('SELECT * FROM unresolved_refs').all(), baseDbPath)).toEqual([]);

    expect(groups).toEqual([
      { path: 'caller.ts', population: 1, failed: 1, reference_name: 'DeferredService.finishFixture', single_row: 1, has_edges: 0 },
    ]);
    expect(stable.shared.replayWork).toMatchObject({ rawReferencePopulation: 1, groupReferencesAdmitted: 1, rawReferencesVisited: 0 });
    expect(stable.exact.replayWork).toMatchObject({ rawReferencePopulation: 1, groupReferencesAdmitted: 0 });
    expect(stable.shared.replayWork.rawReferencesVisited).toBeLessThan(stable.exact.replayWork.rawReferencesVisited);
    expect(changed.shared.replayWork).toMatchObject({ rawReferencePopulation: 1, groupReferencesAdmitted: 0,
      rawReferencesVisited: 1, groupRejections: { contactChanged: 1 } });
    expect(changed.shared.referenceReuse.invalidated).toBe(1);
  });
});
