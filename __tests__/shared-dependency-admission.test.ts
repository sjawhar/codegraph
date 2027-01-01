import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase, attachImmutableBase, initializeMasks } from '../src/shared/attachment';
import { contentClassReader } from '../src/shared/content-class-stage';
import { openBundleReferenceOrder } from '../src/shared/replay-bundle-coordinates';
import { prepareBundleSettlement } from '../src/shared/replay-bundle-settlement';
import { planDependencyFeed, UnprovedDependencyFeed } from '../src/shared/replay-dependency-feed';
import { dependencyPublication } from '../src/shared/replay-dependency-publication';
import { DEPENDENCY_OVERLAY_GRAPH, DEPENDENCY_OVERLAY_INPUTS, sealInitialOverlayDependencySchedule } from '../src/shared/replay-dependency-schedule';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { seekChangedReferenceDependencies } from '../src/shared/replay-dependency-selection';
import { installDependencyStage } from '../src/shared/replay-dependency-stage';
import { admitReplayReferenceGroup } from '../src/shared/replay-edges';
import { attachPriorOverlay, replayExtractionSelection, seedReplayExtraction } from '../src/shared/replay-extraction';
import { captureBaseFacts, createReplayWork, sealBaseFacts } from '../src/shared/replay-facts';
import { patchWork } from '../src/shared/replay-patch-storage';
import { ReplayGroupAdmission } from '../src/shared/replay-reference-groups';
import { seedReplay } from '../src/shared/replay-sparse';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { prepareResolutionEdgeCandidateLookup, ResolutionProducers } from '../src/shared/resolution-producers';
import type { Edge } from '../src/types';

const preferred: Edge = { source: 'caller', target: 'target', kind: 'calls', line: 1, column: 0,
  metadata: { binding: 'preferred' } };
const alternate: Edge = { ...preferred, metadata: { binding: 'alternate' } };
const rawEdge: Edge = { ...preferred, metadata: { binding: 'raw' } };
const missingEndpoint: Edge = { ...preferred, target: 'missing' };
const sourcePaths = ['alias-helper.ts', 'helper.ts', 'owner.ts', 'reader.ts', 'target.ts'];

function graph(db: SqliteDatabase) {
  return db.prepare('SELECT source, target, kind, line, col, provenance, metadata FROM edges').all();
}

function expectedEdge(binding: string) {
  return [{ source: 'caller', target: 'target', kind: 'calls', line: 1, col: 0, provenance: null,
    metadata: JSON.stringify({ binding }) }];
}

function buildFixture(filename: string, {
  keepWinner = true, rawWinner = false, firstAttempt = preferred, secondFile = 'reader.ts',
} = {}) {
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
    if (rawWinner) queries.insertEdges([rawEdge]);
    captureBaseFacts(db);
    const producers = new ResolutionProducers(db);
    producers.capturePostExtractReferences();
    producers.dependencies.begin(1, 'caller');
    producers.dependencies.read('source', 'helper.ts');
    producers.dependencies.end(true);
    producers.dependencies.begin(2, 'caller');
    producers.dependencies.read('source', 'alias-helper.ts');
    producers.dependencies.end(true);
    producers.recordEdges('dependent', 0, keepWinner ? [1, 2] : [2], keepWinner ? [firstAttempt, alternate] : [alternate], queries);
    producers.recordReferences('dependent', 0, keepWinner ? [1, 2] : [2], keepWinner ? [] : [1], new Set());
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

function openStage(stage: DatabaseConnection, root: string, basePath: string, changedPath: string) {
  const extractedPath = path.join(root, 'extracted.db');
  const extracted = DatabaseConnection.initialize(extractedPath);
  try {
    const db = extracted.getDb();
    attachImmutableBase(db, basePath);
    const copy = replayExtractionSelection(db, new Set([changedPath]), new Map([[changedPath, 'edited']]), () => 'typescript');
    db.prepare('INSERT INTO main.files SELECT * FROM base.files WHERE path = ?').run(changedPath);
    db.prepare("UPDATE main.files SET content_hash = 'edited' WHERE path = ?").run(changedPath);
    db.prepare('INSERT INTO main.nodes SELECT * FROM base.nodes WHERE file_path = ?').run(changedPath);
    copy.onFileStored!(changedPath, 'typescript', true);
  } finally {
    extracted.close();
  }
  const sql = stage.getDb();
  attachImmutableBase(sql, basePath);
  sql.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
  const work = createReplayWork(true);
  const admission = new ReplayGroupAdmission(work);
  const db = seedReplay(sql, sourcePaths, new Set([changedPath]), new Set(), work, admission);
  sql.exec('DETACH DATABASE extracted');
  const selection = seekChangedReferenceDependencies(db, [changedPath], false,
    { contentClassesOf: contentClassReader(root, () => true) })!;
  expect(selection).toMatchObject({ changedOccurrences: 0, existingFiles: true, changedNodes: new Set() });
  const writes = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
  return { db, selection, work,
    plan: () => planDependencyFeed(db, selection, work, admission, writes, group => admitReplayReferenceGroup(db, group),
      { hasPrior: false, batchSize: 5000, complete: true, sourcePaths, changedPaths: [changedPath] }) };
}

test.each([false, true])('preserves the edge of a retained competing producer (old winner still emits: %s)', keepWinner => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cold-admission-'));
  const basePath = path.join(root, 'base.db');
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  try {
    const expected = expectedEdge(keepWinner ? 'preferred' : 'alternate');
    expect(buildFixture(basePath)).toEqual(expectedEdge('preferred'));
    // Replay both original inputs into a fresh graph, with only the first binding changed.
    expect(buildFixture(path.join(root, 'exact.db'), { keepWinner })).toEqual(expected);
    const { db, selection, plan } = openStage(stage, root, basePath, 'helper.ts');
    expect(selection.producers).toEqual([1]);
    expect(prepareResolutionEdgeCandidateLookup(db)!(preferred)).toMatchObject([
      { rawId: 1, outcome: 'inserted' }, { rawId: 2, outcome: 'duplicate', metadata: '{"binding":"alternate"}' },
    ]);
    const capture = new ResolutionDependencyCapture(db);
    const outcomes = new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
    const feedPlan = plan();
    expect(feedPlan).toBeDefined();
    const feed = feedPlan!.prepare();
    const window = feed.readWindow!(0, 5000, false);
    expect(window.rows.map(ref => ref.rowId)).toEqual([1]);
    expect(window.groups).toEqual([]);
    const original = window.rows[0]!;
    const edges = keepWinner ? [preferred] : [];
    capture.begin(original.rowId, original.fromNodeId);
    capture.end(true);
    capture.flush();
    outcomes.record('dependent', 0, {
      resolved: keepWinner ? [{ original, targetNodeId: preferred.target, confidence: 1, resolvedBy: 'exact-match' }] : [],
      unresolved: keepWinner ? [] : [original],
      stats: { total: 1, resolved: Number(keepWinner), unresolved: Number(!keepWinner), byMethod: {} },
    }, new Set(), edges, keepWinner ? [original.rowId] : []);
    if (!keepWinner) {
      expect(() => feed.phaseBarrier!.beforeLink('dependent', edges)).toThrow(UnprovedDependencyFeed);
      expect(graph(db)).toEqual([]);
    } else {
      feed.phaseBarrier!.beforeLink('dependent', edges);
      new QueryBuilder(db, false, true).insertEdges(edges);
      feed.phaseBarrier!.afterLink('dependent');
      feedPlan!.seal();
      expect(graph(db)).toEqual(expected);
    }
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each([true, false])('checks raw competitors only under edited owners (raw edge withdrawn: %s)', withdraw => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cold-raw-admission-'));
  const basePath = path.join(root, 'base.db');
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  try {
    expect(buildFixture(basePath, { rawWinner: true })).toEqual(expectedEdge('raw'));
    const { db, selection, work, plan } = openStage(stage, root, basePath, withdraw ? 'owner.ts' : 'target.ts');
    expect(selection.producers).toEqual([]);
    expect(prepareResolutionEdgeCandidateLookup(db)!(rawEdge)).toMatchObject([
      { rawId: 1, outcome: 'duplicate' }, { rawId: 2, outcome: 'duplicate' },
    ]);
    expect(graph(db)).toEqual(withdraw ? [] : expectedEdge('raw'));
    const feedPlan = plan();
    if (withdraw) {
      expect(feedPlan).toBeUndefined();
      expect(work.dependencyExecution).toMatchObject({
        reason: 'withdrawn-raw-edge-competes-with-retained-producer', touchedBaseRawEdgeRowsRead: 1,
      });
      expect(buildFixture(path.join(root, 'exact.db'))).toEqual(expectedEdge('preferred'));
    } else {
      new ResolutionDependencyCapture(db);
      new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
      const feed = feedPlan!.prepare();
      expect(feed.readWindow!(0, 5000, false)).toMatchObject({ rows: [], groups: [], population: 2 });
      feed.phaseBarrier!.beforeLink('dependent', []);
      feed.phaseBarrier!.afterLink('dependent');
      feedPlan!.seal();
      expect(work.dependencyExecution).toMatchObject({ route: 'keyed', touchedBaseRawEdgeRowsRead: 0 });
      expect(graph(db)).toEqual(expectedEdge('raw'));
    }
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  { admission: 'duplicate', firstAttempt: preferred, oldAttempt: alternate, contact: 'alias-helper.ts',
    producer: 2, current: undefined, binding: 'preferred' },
  { admission: 'missing-endpoint', firstAttempt: missingEndpoint, oldAttempt: missingEndpoint, contact: 'helper.ts',
    producer: 1, current: missingEndpoint, binding: 'alternate' },
])('keeps the cold feed when the selected slot had a $admission attempt', ({
  admission, firstAttempt, oldAttempt, contact, producer, current, binding,
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cold-admission-exception-'));
  const basePath = path.join(root, 'base.db');
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  try {
    expect(buildFixture(basePath, { firstAttempt })).toEqual(expectedEdge(binding));
    const { db, selection, plan } = openStage(stage, root, basePath, contact);
    expect(selection.producers).toEqual([producer]);
    expect(prepareResolutionEdgeCandidateLookup(db)!(oldAttempt)).toContainEqual(
      expect.objectContaining({ rawId: producer, outcome: admission }));
    const capture = new ResolutionDependencyCapture(db);
    const outcomes = new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
    const feedPlan = plan()!;
    const feed = feedPlan.prepare();
    const { rows, groups } = feed.readWindow!(0, 5000, false);
    expect(rows.map(ref => ref.rowId)).toEqual([producer]);
    expect(groups).toHaveLength(1);
    const original = rows[0]!;
    capture.begin(original.rowId, original.fromNodeId);
    capture.end(true);
    capture.flush();
    const edges = current ? [current] : [];
    outcomes.record('dependent', 0, {
      resolved: current ? [{ original, targetNodeId: current.target, confidence: 1, resolvedBy: 'exact-match' }] : [],
      unresolved: current ? [] : [original],
      stats: { total: 1, resolved: Number(!!current), unresolved: Number(!current), byMethod: {} },
    }, new Set(), edges, current ? [producer] : []);
    feed.phaseBarrier!.beforeLink('dependent', edges);
    feed.admit!(groups[0]!);
    new QueryBuilder(db, false, true).insertEdges(edges);
    feed.phaseBarrier!.afterLink('dependent');
    feedPlan.seal();
    expect(graph(db)).toEqual(expectedEdge(binding));
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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
      extract.onFileStored!(file, 'typescript', true);
    } finally { extracted.close(); }

    const db = stage.getDb();
    attachImmutableBase(db, basePath);
    attachPriorOverlay(db, priorPath);
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const replacement = installDependencyStage(db, [file], new Set([file]));
    db.exec('DETACH DATABASE extracted');
    const selection = seekChangedReferenceDependencies(db, [file], true,
      { bundles: replacement.bundles, contentClassesOf: contentClassReader(root, () => true) })!;
    expect(selection.producers).toEqual([]);
    const capture = new ResolutionDependencyCapture(db);
    const outcomes = new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
    const writes = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const settled = prepareBundleSettlement(db, replacement, selection, new Map(paths.map((p, i) => [p, i])), 5000, writes);
    const { feed } = settled;
    const window = feed.readWindow!(0, 5000, false);
    expect(window.rows.map(ref => ref.rowId)).toEqual([3]);
    const ref = window.rows[0]!;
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
    const apply = dependencyPublication(db, [file], new Map(), patchWork(0, 'in-place'), {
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
