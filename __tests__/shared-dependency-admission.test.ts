import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import type { UnresolvedRef } from '../src/resolution/types';
import { attachBase, attachImmutableBase, initializeMasks } from '../src/shared/attachment';
import { openBundleReferenceOrder } from '../src/shared/replay-bundle-coordinates';
import { prepareBundleSettlement } from '../src/shared/replay-bundle-settlement';
import { dependencyPublication } from '../src/shared/replay-dependency-publication';
import { DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_INPUTS, sealInitialOverlayDependencySchedule } from '../src/shared/replay-dependency-schedule';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { seekChangedReferenceDependencies } from '../src/shared/replay-dependency-selection';
import { installDependencyStage } from '../src/shared/replay-dependency-stage';
import { attachPriorOverlay, replayExtractionSelection, seedReplayExtraction } from '../src/shared/replay-extraction';
import { initializeReplayEdgeOrder } from '../src/shared/replay-logical-order';
import { captureBaseFacts, sealBaseFacts } from '../src/shared/replay-facts';
import { patchWork } from '../src/shared/replay-patch-storage';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { ResolutionProducers } from '../src/shared/resolution-producers';
import type { Edge } from '../src/types';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

/**
 * Expected reds of this file (repair plan section 1, "Test files land first"; B2 review batch 3 L-3).
 * The D3 carry (`carryIncidentEdges` in src/shared/replay-dependency-publication.ts) keeps a base edge
 * into a touched node whose answer is unchanged, and re-publishes it with its reference winner. An edge
 * no reference produced has no winner and leaves the keyed route: a synthesis pass's edge
 * (metadata.synthesizedBy) under `unselected-synthesis-incident-edge`, which c3 closes (C3Lead4,
 * 2027-01-01: the pass's scoped settlement keeps or replaces it, repair plan section 3 step 3); a
 * post-extract framework's edge under `unselected-post-extract-incident-edge`, which b3 closes (D5).
 * Each pattern is the whole exit name, so a row also fails when its edge leaves under the other reason.
 */
const EXPECTED_RED: ExpectedRedTable = {
  'the carry of a synthesized edge into an unchanged touched node keeps it': {
    pr: 'c3', reason: /^unselected-synthesis-incident-edge$/,
  },
  'the carry of a post-extract edge into an unchanged touched node keeps it': {
    pr: 'b3', reason: /^unselected-post-extract-incident-edge$/,
  },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const preferred: Edge = { source: 'caller', target: 'target', kind: 'calls', line: 1, column: 0,
  metadata: { binding: 'preferred' } };
const alternate: Edge = { ...preferred, metadata: { binding: 'alternate' } };
const sourcePaths = ['alias-helper.ts', 'helper.ts', 'owner.ts', 'reader.ts', 'target.ts'];

function graph(db: SqliteDatabase) {
  return db.prepare('SELECT source, target, kind, line, col, provenance, metadata FROM edges').all();
}

function expectedEdge(binding: string) {
  return [{ source: 'caller', target: 'target', kind: 'calls', line: 1, col: 0, provenance: null,
    metadata: JSON.stringify({ binding }) }];
}

function buildFixture(filename: string, { keepWinner = true, secondFile = 'reader.ts', unproduced = undefined as object | undefined } = {}) {
  const base = DatabaseConnection.initialize(filename);
  try {
    const db = base.getDb();
    const insertFile = db.prepare(`INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
      VALUES (?, 'base', 'typescript', 1, 0, 0)`);
    for (const file of sourcePaths) insertFile.run(file);
    if (!sourcePaths.includes(secondFile)) insertFile.run(secondFile);
    const queries = new QueryBuilder(db);
    db.exec(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('caller', 'function', 'caller', 'caller', 'owner.ts', 'typescript', 1, 1, 0, 1, 0),
      ('target', 'function', 'target', 'target', 'target.ts', 'typescript', 1, 1, 0, 1, 0);
      INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) VALUES
      ('caller', 'binding', 'calls', 1, 0, 'reader.ts', 'typescript');`);
    db.prepare(`INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language)
      VALUES ('caller', 'alias', 'calls', 1, 0, ?, 'typescript')`).run(secondFile);
    captureBaseFacts(db);
    const producers = new ResolutionProducers(db);
    producers.capturePostExtractReferences();
    producers.dependencies.begin(1, 'caller');
    producers.dependencies.read('source', 'helper.ts');
    producers.dependencies.end(true);
    producers.dependencies.begin(2, 'caller');
    producers.dependencies.read('source', 'alias-helper.ts');
    producers.dependencies.end(true);
    producers.recordEdges('dependent', 0, keepWinner ? [1, 2] : [2], keepWinner ? [preferred, alternate] : [alternate], queries);
    producers.recordReferences('dependent', 0, keepWinner ? [1, 2] : [2], keepWinner ? [] : [1], new Set());
    // An edge no reference produced: a synthesis pass's or a post-extract framework's (its metadata says which).
    if (unproduced) db.prepare(`INSERT INTO edges (source, target, kind, line, col, provenance, metadata)
      VALUES ('caller', 'target', 'references', 1, 0, 'heuristic', ?)`).run(JSON.stringify(unproduced));
    db.exec(keepWinner ? 'DELETE FROM unresolved_refs'
      : "DELETE FROM unresolved_refs WHERE id = 2; UPDATE unresolved_refs SET status = 'failed' WHERE id = 1;");
    producers.seal();
    sealBaseFacts(db);
    expect(db.prepare('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' });
    return graph(db);
  } finally {
    base.close();
  }
}

test('replaces a bundle and publishes the retained duplicate winner with its original payload', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-bundle-duplicate-'));
  const basePath = path.join(root, 'base.db');
  const priorPath = path.join(root, 'prior.db');
  const extractedPath = path.join(root, 'extracted.db');
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  const file = 'reader.ts';
  const secondFile = 'retained-reader.ts';
  const paths = [...sourcePaths, secondFile].sort();
  try {
    expect(buildFixture(basePath, { secondFile })).toEqual(expectedEdge('preferred'));
    const fresh = buildFixture(path.join(root, 'fresh.db'), { keepWinner: false, secondFile });
    expect(fresh).toEqual(expectedEdge('alternate'));

    const prior = DatabaseConnection.initialize(priorPath);
    try {
      const db = prior.getDb();
      attachImmutableBase(db, basePath);
      initializeMasks(db);
      seedReplayExtraction(db, 'main');
      const capture = new ResolutionDependencyCapture(db);
      new ReplayDependencyOutcomes(db, () => undefined, () => false);
      sealInitialOverlayDependencySchedule(db, paths);
      capture.seal([...DEPENDENCY_OVERLAY_INPUTS, ...DEPENDENCY_OVERLAY_GRAPH]);
    } finally { prior.close(); }

    const extracted = DatabaseConnection.initialize(extractedPath);
    try {
      const db = extracted.getDb();
      attachImmutableBase(db, basePath);
      const extract = replayExtractionSelection(db, new Set([file]), new Map([[file, 'edited']]), () => 'typescript');
      db.prepare('INSERT INTO main.files SELECT * FROM base.files WHERE path = ?').run(file);
      db.exec('PRAGMA foreign_keys = OFF');
      db.prepare(`INSERT INTO main.unresolved_refs
        (from_node_id, reference_name, reference_kind, line, col, file_path, language)
        VALUES ('caller', 'newMissing', 'calls', 1, 0, ?, 'typescript')`).run(file);
      extract.onFileStored!(file, 'typescript');
    } finally { extracted.close(); }

    const db = stage.getDb();
    attachImmutableBase(db, basePath);
    attachPriorOverlay(db, priorPath);
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const replacement = installDependencyStage(db, [file], new Set([file]));
    db.exec('DETACH DATABASE extracted');
    const selection = seekChangedReferenceDependencies(db, [file], true, { bundles: replacement.bundles, frameworks: [] })!;
    expect(selection.producers).toEqual([]);
    const capture = new ResolutionDependencyCapture(db);
    const outcomes = new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
    const writes = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const settled = prepareBundleSettlement(db, replacement, selection, new Map(paths.map((p, i) => [p, i])), 5000, writes);
    const { feed } = settled;
    const window = feed.readWindow!(0, 5000, false);
    expect(window.rows.map(ref => ref.rowId)).toEqual([3]);
    const ref = window.rows[0]! as UnresolvedRef;
    capture.begin(ref.rowId, ref.fromNodeId);
    capture.end(true);
    capture.flush();
    outcomes.record('dependent', 0, { resolved: [], unresolved: [ref],
      stats: { total: 1, resolved: 0, unresolved: 1, byMethod: {} } }, new Set(), [], []);
    expect(feed.phaseBarrier!.beforeLink('dependent', [])).toBe(false);
    feed.phaseBarrier!.afterLink('dependent');
    feed.persist([ref], new Set());
    expect(feed.readWindow!(window.cursor, 5000, false).population).toBe(0);
    expect(graph(db)).toEqual(fresh);
    expect(settled.oldAttemptsRead).toBe(1);
    expect(settled.exactProducers).toBe(1);
    const apply = dependencyPublication(db, [file], patchWork(0, 'in-place'), {
      bundles: settled.bundles, orderPatch: settled.orderPatch, derivedPartitions: [], settledEdges: settled.settledEdges,
    });
    db.exec('DETACH DATABASE prior_overlay');
    const { db: writer } = createDatabase(priorPath);
    try {
      writer.exec('PRAGMA foreign_keys = OFF');
      attachImmutableBase(writer, basePath);
      writer.transaction(() => apply(writer))();
    } finally { writer.close(); }
    const { db: reopened } = createDatabase(priorPath, { readOnly: true });
    try {
      attachBase(reopened, basePath);
      expect(graph(reopened)).toEqual(fresh);
      expect(reopened.prepare('SELECT id, reference_name FROM temp.unresolved_refs').all())
        .toEqual([{ id: 3, reference_name: 'newMissing' }]);
      const ranks = openBundleReferenceOrder(reopened, 5000, 'main');
      expect(ranks?.coordinate(3).coordinate.rawOrdinal).toBe(1);
      expect(ranks?.coordinate(2).coordinate.rawOrdinal).toBe(2);
    } finally { reopened.close(); }
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// B2Review LOW-5 and batch 3 L-3: the D3 carry of a base edge into a touched node whose answer did not change.
// A reference's edge is carried with its winner (the control row, green now); the two edges no reference produced
// are the expected reds above.
const sortedGraph = (rows: readonly unknown[]) => rows.map(row => JSON.stringify(row)).sort();

test.each([
  ['a reference edge', undefined],
  ['a synthesized edge', { synthesizedBy: 'callback', registeredAt: 'owner.ts:1' }],
  ['a post-extract edge', { framework: 'express' }],
] as const)('the carry of %s into an unchanged touched node keeps it', (_label, unproduced) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-carry-unproduced-'));
  const basePath = path.join(root, 'base.db');
  const priorPath = path.join(root, 'prior.db');
  const extractedPath = path.join(root, 'extracted.db');
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  const file = 'target.ts';
  const paths = [...sourcePaths].sort();
  try {
    buildFixture(basePath, { unproduced });
    // The edit re-extracts target.ts with the same node, so a fresh index of the edited tree is the same fixture.
    const fresh = buildFixture(path.join(root, 'fresh.db'), { unproduced });
    expect(fresh.length, 'UNKNOWN: the fixture has no edge to carry').toBeGreaterThan(0);
    const prior = DatabaseConnection.initialize(priorPath);
    try {
      const db = prior.getDb();
      attachImmutableBase(db, basePath);
      initializeMasks(db);
      seedReplayExtraction(db, 'main');
      // A sealed prior overlay holds its edge order receipt tables; a carried edge writes its winner there.
      initializeReplayEdgeOrder(db);
      const capture = new ResolutionDependencyCapture(db);
      new ReplayDependencyOutcomes(db, () => undefined, () => false);
      sealInitialOverlayDependencySchedule(db, paths);
      capture.seal([...DEPENDENCY_OVERLAY_INPUTS, ...DEPENDENCY_OVERLAY_GRAPH]);
    } finally { prior.close(); }

    const extracted = DatabaseConnection.initialize(extractedPath);
    try {
      const db = extracted.getDb();
      attachImmutableBase(db, basePath);
      const extract = replayExtractionSelection(db, new Set([file]), new Map([[file, 'edited']]), () => 'typescript');
      db.prepare('INSERT INTO main.files SELECT * FROM base.files WHERE path = ?').run(file);
      db.exec('PRAGMA foreign_keys = OFF');
      expect(db.prepare('INSERT INTO main.nodes SELECT * FROM base.nodes WHERE file_path = ?').run(file).changes).toBe(1);
      extract.onFileStored!(file, 'typescript');
    } finally { extracted.close(); }

    const db = stage.getDb();
    attachImmutableBase(db, basePath);
    attachPriorOverlay(db, priorPath);
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const replacement = installDependencyStage(db, [file], new Set([file]));
    db.exec('DETACH DATABASE extracted');
    const selection = seekChangedReferenceDependencies(db, [file], true, { bundles: replacement.bundles, frameworks: [] })!;
    // The stage's capture and outcome tables, as the keyed route creates them before it settles.
    new ResolutionDependencyCapture(db);
    new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
    const writes = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const settled = prepareBundleSettlement(db, replacement, selection, new Map(paths.map((p, i) => [p, i])), 5000, writes);
    const apply = dependencyPublication(db, [file], patchWork(0, 'in-place'), {
      bundles: settled.bundles, orderPatch: settled.orderPatch, derivedPartitions: [], settledEdges: settled.settledEdges,
    });
    db.exec('DETACH DATABASE prior_overlay');
    const { db: writer } = createDatabase(priorPath);
    try {
      writer.exec('PRAGMA foreign_keys = OFF');
      attachImmutableBase(writer, basePath);
      writer.transaction(() => apply(writer))();
    } finally { writer.close(); }
    const { db: reopened } = createDatabase(priorPath, { readOnly: true });
    try {
      attachBase(reopened, basePath);
      expect(sortedGraph(graph(reopened)), 'the published graph equals a fresh index of the edited tree')
        .toEqual(sortedGraph(fresh));
    } finally { reopened.close(); }
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
