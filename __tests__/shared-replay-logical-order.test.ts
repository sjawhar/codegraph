import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { FLOW_MARK } from '../src/db/parameter-flow-queries';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { attachBase, initializeMasks } from '../src/shared/attachment';
import { openBundleReferenceOrder, publishBundleOrder } from '../src/shared/replay-bundle-coordinates';
import { sealBaseSynthesisEdgeSpan } from '../src/shared/replay-dependency-schedule';
import type { ReplayEdgeOwner } from '../src/shared/replay-edge-arbitration';
import { captureBaseFacts, sealBaseFacts } from '../src/shared/replay-facts';
import { initializeReplayDerivedReferenceOrder, initializeReplayEdgeOrder, installReplayLogicalOrder,
  materializeReplayLogicalOrderCheckpoint, openReplayEdgePositions, sealReplayEdgeOrder } from '../src/shared/replay-logical-order';
import { ResolutionProducers } from '../src/shared/resolution-producers';
import { captureSynthesisEdgeSpan } from '../src/shared/synthesis-edge-span';
import type { Edge } from '../src/types';

const router = 'Router.tsx';
const page = 'Page.tsx';
const lazy = 'lazy-import:./Page';
const layout = 'layout:lazy-import:./Page';

function writeBase(filename: string, { laterPhases = false, rawEdges = [] }: {
  laterPhases?: boolean; rawEdges?: readonly Edge[];
} = {}): void {
  const base = DatabaseConnection.initialize(filename);
  try {
    const db = base.getDb();
    const node = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path,
      language, start_line, end_line, start_column, end_column, updated_at)
      VALUES (?, ?, ?, ?, ?, 'tsx', 1, 1, 0, 0, 0)`);
    for (const id of ['a', 'b', 'c']) node.run(id, 'route', id, `${router}::route:/${id}`, router);
    node.run('page', 'function', 'Page', 'Page', page);
    const file = db.prepare("INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at) VALUES (?, 'hash', 'tsx', 10, 0, 0)");
    file.run(router);
    file.run(page);
    const ref = db.prepare(`INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language)
      VALUES (?, ?, 'references', ?, 0, ?, 'tsx')`);
    for (const [id, name, line] of [
      ['a', layout, 1], ['b', lazy, 1], ['a', lazy, 1], ['c', lazy, 1], ['a', 'firstMissing', 8], ['a', 'secondMissing', 8],
    ] as const) ref.run(id, name, line, router);
    if (laterPhases) {
      ref.run('a', 'deferredConformance', 20, router);
      ref.run('c', 'deferredMember', 21, router);
    }
    const queries = new QueryBuilder(db);
    for (const edge of rawEdges) queries.insertEdge(edge);
    captureBaseFacts(db);
    const producers = new ResolutionProducers(db);
    producers.capturePostExtractReferences();
    const sources = ['a', 'b', 'a', 'c', 'a', 'a', ...(laterPhases ? ['a', 'c'] : [])];
    for (const [i, source] of sources.entries()) {
      producers.dependencies.begin(i + 1, source);
      producers.dependencies.end(true);
    }
    producers.recordEdges('dependent', 0, [2], [{ source: 'b', target: 'page', kind: 'references', line: 1,
      column: 0, metadata: { refName: lazy } }], queries);
    const deferred = laterPhases ? [7, 8] : [];
    producers.recordReferences('dependent', 0, [2], [1, 3, 4, 5, 6, ...deferred], new Set(deferred));
    db.exec(`DELETE FROM unresolved_refs WHERE id = 2;
      UPDATE unresolved_refs SET status = 'failed';
      UPDATE unresolved_refs SET name_tail = 'Missing' WHERE id IN (5, 6)`);
    if (laterPhases) {
      const endSynthesis = captureSynthesisEdgeSpan(db);
      queries.insertEdge({ source: 'a', target: 'page', kind: 'calls', line: 10, provenance: 'heuristic' });
      endSynthesis();
      producers.recordEdges('conformance', 0, [7], [{ source: 'a', target: 'page', kind: 'calls', line: 20 }], queries);
      producers.recordDeferred('conformance', [7], new Set([7]));
      producers.recordEdges('this-member', 0, [8], [{ source: 'c', target: 'page', kind: 'calls', line: 21 }], queries);
      producers.recordDeferred('this-member', [8], new Set([8]));
      db.exec('DELETE FROM unresolved_refs WHERE id IN (7, 8)');
      producers.captureOrdinaryBoundary();
      queries.parameterFlows.retargetCalls([], [], [
        { source: 'c', target: 'page', kind: 'calls', line: 30, metadata: { parameterFlow: 'value' } },
      ]);
      queries.parameterFlows.replaceEdgesWithFlowMarkedRefs([], ['baseFirst', 'baseSecond'].map(referenceName => ({
        referenceName, fromNodeId: 'a', referenceKind: 'calls', line: 8, column: 0, filePath: router, language: 'tsx',
      })));
      queries.parameterFlows.noteParameterFlows();
    }
    producers.seal();
    sealBaseFacts(db);
    if (laterPhases) sealBaseSynthesisEdgeSpan(db);
    expect(db.prepare('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' });
  } finally { base.close(); }
}

test('route module retry keeps producer order through a reopen, a renumber, and a changed winner', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-logical-order-'));
  try {
    fs.writeFileSync(path.join(root, page), 'export default function Page() {}\n');
    const basePath = path.join(root, 'base.db');
    writeBase(basePath);
    const cases = [
      { ids: [320, 42], winner: 3, name: lazy, order: ['b', 'a', 'c'] },
      { ids: [10, 20], winner: 3, name: lazy, order: ['b', 'a', 'c'] },
      { ids: [320, 42], winner: 1, name: layout, order: ['a', 'b', 'c'] },
    ];
    for (const [index, { ids, winner, name, order }] of cases.entries()) {
      const filename = path.join(root, `overlay-${index}.db`);
      const overlay = DatabaseConnection.initialize(filename);
      try {
        const db = overlay.getDb();
        initializeMasks(db);
        db.exec(`PRAGMA foreign_keys = OFF;
          INSERT INTO project_metadata VALUES ('shared_differences', '1', 0);
          INSERT INTO mask_ref VALUES (1), (3), (4), (6);
          CREATE TABLE overlay_edge_order_winners (edge_id INTEGER PRIMARY KEY, phase TEXT, raw_id INTEGER, owner TEXT, attempt INTEGER);
          CREATE TABLE overlay_edge_order_anchors (phase TEXT, owner TEXT, anchor INTEGER, position INTEGER, PRIMARY KEY (phase, owner));
          CREATE TABLE overlay_edge_order_receipt (version INTEGER PRIMARY KEY);
          INSERT INTO overlay_edge_order_receipt VALUES (1);`);
        db.prepare(`INSERT INTO unresolved_refs
          (id, from_node_id, reference_name, reference_kind, line, col, file_path, language, status, name_tail)
          VALUES (6, 'a', 'secondMissing', 'references', 8, 0, ?, 'tsx', 'failed', 'Missing')`).run(router);
        publishBundleOrder(db, { before: undefined,
          after: { version: 1, baseRaw: 6, basePrerequisite: 0, batchSize: 5000, withdrawn: null, inserted: null },
          files: new Map(), withdrawn: new Map(), inserted: new Map(), occurrences: new Map() });
        const edge = db.prepare("INSERT INTO edges (id, source, target, kind, metadata, line, col) VALUES (?, ?, 'page', 'references', ?, 1, 0)");
        edge.run(ids[0], 'a', JSON.stringify({ refName: name }));
        edge.run(ids[1], 'c', JSON.stringify({ refName: lazy }));
        const put = db.prepare("INSERT INTO overlay_edge_order_winners VALUES (?, 'dependent', ?, NULL, 0)");
        put.run(ids[0], winner);
        put.run(ids[1], 4);
      } finally { overlay.close(); }

      const reopened = DatabaseConnection.open(filename);
      try {
        const db = reopened.getDb();
        db.pragma('foreign_keys = OFF');
        attachBase(db, basePath);
        const queries = new QueryBuilder(db, true);
        const links = queries.getRouteEdgesMovedBy([page]);
        expect(links.map(edge => edge.source)).toEqual(order);
        expect(links.find(edge => edge.source === 'a')).toMatchObject({ target: 'page', edgeId: ids[0], metadata: { refName: name } });
        expect(queries.getUnresolvedReferencesInFile(router, 1).map(ref => ref.referenceName)).toEqual(['firstMissing']);
        expect(queries.getFailedReferencesByTail('Missing', [], 1)).toMatchObject({
          total: 2, refs: [{ referenceName: 'firstMissing' }],
        });
        expect(db.prepare(`SELECT e.source FROM temp.edges e JOIN temp.logical_edge_order o ON o.id = e.id ORDER BY o.ordinal`).all())
          .toEqual(order.map(source => ({ source })));
        expect(db.prepare('SELECT id, ordinal FROM temp.logical_reference_order ORDER BY ordinal').all())
          .toEqual([{ id: -5, ordinal: 5 }, { id: 6, ordinal: 6 }]);

        // The attached API has read views. Use the staged write shape to capture what sync queues.
        db.exec(`CREATE TEMP TABLE queued (from_node_id TEXT, reference_name TEXT);
          CREATE TEMP TRIGGER remove_edge INSTEAD OF DELETE ON edges BEGIN SELECT 1; END;
          CREATE TEMP TRIGGER queue_ref INSTEAD OF INSERT ON unresolved_refs BEGIN
            INSERT INTO queued VALUES (NEW.from_node_id, NEW.reference_name);
          END;`);
        const resolver = new ReferenceResolver(root, queries);
        resolver.initialize(['react']);
        expect(resolver.reopenRouteModuleReaders([page])).toBe(3);
        expect(db.prepare('SELECT * FROM queued ORDER BY rowid').all()).toEqual(order.map(from_node_id => ({
          from_node_id, reference_name: from_node_id === 'a' ? name : lazy,
        })));
      } finally { reopened.close(); }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a phase snapshot uses the current stage order and its own pending reference IDs', () => {
  const { db } = createDatabase(':memory:');
  try {
    db.exec(`CREATE TEMP VIEW edges AS SELECT 320 AS id UNION ALL SELECT -12;
      CREATE TEMP VIEW unresolved_refs AS SELECT -5 AS id;
      ATTACH DATABASE ':memory:' AS checkpoint;
      CREATE TABLE checkpoint.edges AS SELECT * FROM temp.edges;
      CREATE TABLE checkpoint.unresolved_refs AS SELECT 5 AS id UNION ALL SELECT 32;`);
    let phase = 3;
    installReplayLogicalOrder(db, {
      edgePosition: id => id === 320 ? [phase, 0, 0, 0] : [2, 1, 0, 0],
      referenceOrdinal: id => Math.abs(id) === 5 ? 2 : 1,
    });
    expect(db.prepare('SELECT id FROM temp.logical_edge_order ORDER BY ordinal').all())
      .toEqual([{ id: -12 }, { id: 320 }]);
    phase = 2;
    materializeReplayLogicalOrderCheckpoint(db);
    expect(db.prepare('SELECT id FROM checkpoint.logical_edge_order ORDER BY ordinal').all())
      .toEqual([{ id: 320 }, { id: -12 }]);
    expect(db.prepare('SELECT id, ordinal FROM checkpoint.logical_reference_order ORDER BY ordinal').all())
      .toEqual([{ id: 32, ordinal: 1 }, { id: 5, ordinal: 2 }]);
  } finally { db.close(); }
});

test('reopen orders actual synthesis and deferred outputs before flow edges and appends the flow failures', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-logical-flow-order-'));
  try {
    const basePath = path.join(root, 'base.db');
    writeBase(basePath, { laterPhases: true });
    const filename = path.join(root, 'overlay.db');
    const overlay = DatabaseConnection.initialize(filename);
    try {
      const db = overlay.getDb();
      initializeMasks(db);
      initializeReplayEdgeOrder(db);
      initializeReplayDerivedReferenceOrder(db);
      db.exec(`PRAGMA foreign_keys = OFF;
        INSERT INTO project_metadata VALUES ('shared_differences', '1', 0);
        INSERT INTO edges (id, source, target, kind, line) VALUES (320, 'b', 'page', 'calls', 11), (1, 'b', 'page', 'calls', 31);
        INSERT INTO overlay_edge_order_winners VALUES
          (320, 'synthesis', NULL, 'synth owner', 0), (1, 'parameter-flow', NULL, 'flow owner', 0);
        INSERT INTO overlay_edge_order_anchors VALUES
          ('synthesis', 'synth owner', 2, -1), ('parameter-flow', 'flow owner', 5, -1);
        INSERT INTO overlay_derived_reference_order VALUES (24, 10, -1), (23, 11, -1);`);
      const failure = db.prepare(`INSERT INTO unresolved_refs
        (id, from_node_id, reference_name, reference_kind, line, col, file_path, language, status, candidates)
        VALUES (?, 'a', ?, 'calls', 8, 0, ?, 'tsx', 'failed', ?)`);
      failure.run(24, 'beforeBaseSecond', router, FLOW_MARK);
      failure.run(23, 'afterBaseSecond', router, FLOW_MARK);
      publishBundleOrder(db, { before: undefined,
        after: { version: 1, baseRaw: 8, basePrerequisite: 0, batchSize: 5000, withdrawn: null, inserted: null },
        files: new Map(), withdrawn: new Map(), inserted: new Map(), occurrences: new Map() });
      sealReplayEdgeOrder(db);
    } finally { overlay.close(); }

    const reopened = DatabaseConnection.open(filename);
    try {
      const db = reopened.getDb();
      attachBase(db, basePath);
      expect(db.prepare(`SELECT e.line FROM temp.edges e JOIN temp.logical_edge_order o ON o.id = e.id ORDER BY o.ordinal`).all())
        .toEqual([1, 11, 10, 20, 21, 31, 30].map(line => ({ line })));
      expect(db.prepare('SELECT id, ordinal FROM temp.logical_reference_order WHERE ordinal > 8 ORDER BY ordinal').all())
        .toEqual([{ id: -9, ordinal: 9 }, { id: 24, ordinal: 10 }, { id: -10, ordinal: 11 }, { id: 23, ordinal: 12 }]);
      expect(new QueryBuilder(db, true).getUnresolvedReferencesInFile(router, 7).map(ref => ref.referenceName)).toEqual([
        layout, lazy, lazy, 'firstMissing', 'secondMissing', 'baseFirst', 'beforeBaseSecond',
      ]);
    } finally { reopened.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('stage and reopen use current source positions and file-local raw edge order', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-logical-raw-order-'));
  try {
    const basePath = path.join(root, 'base.db');
    writeBase(basePath, { rawEdges: [
      { source: 'a', target: 'page', kind: 'contains', line: 100 },
      { source: 'c', target: 'page', kind: 'contains', line: 101 },
      { source: 'page', target: 'a', kind: 'contains', line: 200 },
    ] });
    const filename = path.join(root, 'overlay.db');
    const overlay = DatabaseConnection.initialize(filename);
    try {
      const db = overlay.getDb();
      initializeMasks(db);
      initializeReplayEdgeOrder(db);
      db.exec(`PRAGMA foreign_keys = OFF;
        INSERT INTO project_metadata VALUES ('shared_differences', '1', 0);
        CREATE TABLE resolution_dependency_schedule_coverage (version INTEGER PRIMARY KEY, source_paths TEXT NOT NULL);
        INSERT INTO edges (id, source, target, kind, line) VALUES
          (320, 'page', 'a', 'contains', 201), (42, 'page', 'b', 'contains', 202);`);
      db.prepare('INSERT INTO resolution_dependency_schedule_coverage VALUES (1, ?)').run(JSON.stringify([page, router]));
      db.prepare("INSERT INTO overlay_edge_order_anchors VALUES ('raw', ?, 8, -1)").run(page);
      const put = db.prepare("INSERT INTO overlay_edge_order_winners VALUES (?, 'raw', NULL, ?, ?)");
      put.run(320, page, 4);
      put.run(42, page, 9);
      publishBundleOrder(db, { before: undefined,
        after: { version: 1, baseRaw: 6, basePrerequisite: 0, batchSize: 5000, withdrawn: null, inserted: null },
        files: new Map(), withdrawn: new Map(), inserted: new Map(), occurrences: new Map() });
      sealReplayEdgeOrder(db);
    } finally { overlay.close(); }

    const { db: stage } = createDatabase(':memory:');
    try {
      stage.prepare('ATTACH DATABASE ? AS base').run(basePath);
      stage.prepare('ATTACH DATABASE ? AS prior_overlay').run(filename);
      const ranks = openBundleReferenceOrder(stage, 5000, 'prior_overlay')!;
      const liveOwners = new Map<number, ReplayEdgeOwner>([
        [22, { phase: 'raw', file: router, attempt: 1 }],
        [320, { phase: 'dependent', rawId: 3, attempt: 7 }],
      ]);
      const position = openReplayEdgePositions(stage, ranks, {
        schemas: ['prior_overlay'], sourcePositions: new Map([[router, 0], [page, 1]]),
        owner: id => liveOwners.get(id),
      });
      expect([-3, -2, 42, 22, 320].map(position)).toEqual([
        [0, 1, 0, 3], [0, 0, 0, 2], [0, 1, 0, 9], [0, 0, 0, 1],
        [3, ranks.coordinate(3).coordinate.phaseOrdinal, 0, 7],
      ]);
      liveOwners.delete(320);
      expect(position(320)).toEqual([0, 1, 0, 4]);
      const anchored = openReplayEdgePositions(stage, ranks, { schemas: ['prior_overlay'] });
      expect([-3, 320].map(anchored)).toEqual([[0, 3, 0, 0], [0, 8, -1, 4]]);
    } finally { stage.close(); }

    const reopened = DatabaseConnection.open(filename);
    try {
      const db = reopened.getDb();
      attachBase(db, basePath);
      expect(db.prepare(`SELECT e.line FROM temp.edges e JOIN temp.logical_edge_order o ON o.id = e.id ORDER BY o.ordinal`).all())
        .toEqual([200, 201, 202, 100, 101, 1].map(line => ({ line })));
    } finally { reopened.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
