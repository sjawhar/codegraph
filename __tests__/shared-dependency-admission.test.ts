import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { attachImmutableBase } from '../src/shared/attachment';
import { planDependencyFeed, UnprovedDependencyFeed } from '../src/shared/replay-dependency-feed';
import { ReplayDependencyOutcomes } from '../src/shared/replay-dependency-outcomes';
import { seedReplayExtraction } from '../src/shared/replay-extraction';
import { captureBaseFacts, createReplayWork, sealBaseFacts } from '../src/shared/replay-facts';
import { ReplayGroupAdmission } from '../src/shared/replay-reference-groups';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { ResolutionProducers } from '../src/shared/resolution-producers';
import type { Edge } from '../src/types';

const preferred: Edge = { source: 'caller', target: 'target', kind: 'calls', line: 1, column: 0,
  metadata: { binding: 'preferred' } };
const alternate: Edge = { ...preferred, metadata: { binding: 'alternate' } };

function buildBase(filename: string): void {
  const base = DatabaseConnection.initialize(filename);
  try {
    const db = base.getDb();
    db.exec(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) VALUES
      ('caller', 'function', 'caller', 'caller', 'reader.ts', 'typescript', 1, 1, 0, 1, 0),
      ('target', 'function', 'target', 'target', 'target.ts', 'typescript', 1, 1, 0, 1, 0);
      INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) VALUES
      ('caller', 'binding', 'calls', 1, 0, 'reader.ts', 'typescript'),
      ('caller', 'alias', 'calls', 1, 0, 'reader.ts', 'typescript');`);
    captureBaseFacts(db);
    const producers = new ResolutionProducers(db);
    producers.capturePostExtractReferences();
    producers.dependencies.begin(1, 'caller');
    producers.dependencies.read('source', 'helper.ts');
    producers.dependencies.end(true);
    producers.dependencies.begin(2, 'caller');
    producers.dependencies.end(true);
    producers.recordEdges('dependent', 0, [1, 2], [preferred, alternate], new QueryBuilder(db));
    producers.recordReferences('dependent', 0, [1, 2], [], new Set());
    db.exec('DELETE FROM unresolved_refs');
    producers.seal();
    sealBaseFacts(db);
    expect(db.prepare('SELECT raw_id, outcome, edge_id FROM resolution_edge_admission ORDER BY raw_id').all()).toEqual([
      { raw_id: 1, outcome: 'inserted', edge_id: 1 }, { raw_id: 2, outcome: 'duplicate', edge_id: 1 },
    ]);
    expect(db.prepare('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' });
  } finally { base.close(); }
}

test.each([false, true])('preserves the edge of a retained competing producer (old winner still emits: %s)', keepWinner => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cold-admission-'));
  const basePath = path.join(root, 'base.db');
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  try {
    buildBase(basePath);
    const db = stage.getDb();
    attachImmutableBase(db, basePath);
    db.exec(`INSERT INTO main.nodes SELECT * FROM base.nodes;
      CREATE TEMP TABLE replay_path (path TEXT PRIMARY KEY, position INTEGER, changed INTEGER);
      INSERT INTO replay_path VALUES ('reader.ts', 0, 0), ('helper.ts', 1, 1), ('target.ts', 2, 0);`);
    seedReplayExtraction(db, 'main');
    db.exec('CREATE VIEW main.replay_edges AS SELECT * FROM main.edges');
    const selected = db.prepare(`SELECT producer FROM base.resolution_dependency_posting
      WHERE kind = 'source' AND key = 'helper.ts'`).all().map(row => Number(row.producer));
    expect(selected).toEqual([1]);
    const capture = new ResolutionDependencyCapture(db);
    const outcomes = new ReplayDependencyOutcomes(db, ref => ref.rowId, () => false);
    const work = createReplayWork(true, true);
    const writes = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const plan = planDependencyFeed(db, { keys: 1, basePostings: 1, overlayPostings: 0,
      producers: selected, changedNodes: new Set(), changedOccurrences: 0, existingFiles: true },
    work, new ReplayGroupAdmission(work), writes, () => { throw new Error('The retained loser owns no interval'); },
    { hasPrior: false, batchSize: 5000, complete: true, sourcePaths: ['reader.ts', 'helper.ts', 'target.ts'],
      changedPaths: ['helper.ts'] });
    expect(plan).toBeDefined();
    const feed = plan!.prepare();
    const window = feed.readWindow!(0, 5000, false);
    expect(window.rows.map(ref => ref.rowId)).toEqual(selected);
    expect(window.groups).toEqual([]);
    const original = window.rows[0]!;
    const edges = keepWinner ? [preferred] : [];
    capture.begin(original.rowId, original.fromNodeId);
    capture.end(true);
    outcomes.record('dependent', 0, {
      resolved: keepWinner ? [{ original, targetNodeId: preferred.target, confidence: 1, resolvedBy: 'exact-match' }] : [],
      unresolved: keepWinner ? [] : [original],
      stats: { total: 1, resolved: Number(keepWinner), unresolved: Number(!keepWinner), byMethod: {} },
    }, new Set(), edges, keepWinner ? [original.rowId] : []);
    const queries = new QueryBuilder(db);
    if (!keepWinner) {
      expect(() => feed.phaseBarrier!.beforeLink('dependent', edges)).toThrow(UnprovedDependencyFeed);
      expect(db.prepare('SELECT id FROM edges').all()).toEqual([]);
      queries.insertEdges([alternate]);
    } else {
      feed.phaseBarrier!.beforeLink('dependent', edges);
      queries.insertEdges(edges);
      feed.phaseBarrier!.afterLink('dependent');
    }
    expect(db.prepare('SELECT source, target, kind, metadata FROM edges').all()).toEqual([{
      source: 'caller', target: 'target', kind: 'calls', metadata: JSON.stringify({ binding: keepWinner ? 'preferred' : 'alternate' }),
    }]);
  } finally {
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
