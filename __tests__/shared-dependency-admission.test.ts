import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachImmutableBase } from '../src/shared/attachment';
import { planDependencyFeed, UnprovedDependencyFeed } from '../src/shared/replay-dependency-feed';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { seekChangedReferenceDependencies } from '../src/shared/replay-dependency-selection';
import { admitReplayReferenceGroup } from '../src/shared/replay-edges';
import { replayExtractionSelection } from '../src/shared/replay-extraction';
import { captureBaseFacts, createReplayWork, sealBaseFacts } from '../src/shared/replay-facts';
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

function buildFixture(filename: string, { keepWinner = true, rawWinner = false, firstAttempt = preferred } = {}) {
  const base = DatabaseConnection.initialize(filename);
  try {
    const db = base.getDb();
    const insertFile = db.prepare(`INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
      VALUES (?, 'base', 'typescript', 1, 0, 0)`);
    for (const file of sourcePaths) insertFile.run(file);
    const queries = new QueryBuilder(db);
    db.exec(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('caller', 'function', 'caller', 'caller', 'owner.ts', 'typescript', 1, 1, 0, 1, 0),
      ('target', 'function', 'target', 'target', 'target.ts', 'typescript', 1, 1, 0, 1, 0);
      INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) VALUES
      ('caller', 'binding', 'calls', 1, 0, 'reader.ts', 'typescript'),
      ('caller', 'alias', 'calls', 1, 0, 'reader.ts', 'typescript');`);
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
  const selection = seekChangedReferenceDependencies(db, [changedPath], false)!;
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
