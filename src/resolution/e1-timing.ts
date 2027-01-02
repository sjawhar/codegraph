import { createReadStream, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { QueryBuilder } from '../db/queries';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import type { UnresolvedReference } from '../types';
import { ReferenceResolver } from './index';
import { E1_OUTPUT, type E1Row } from './e1-dependencies';

type ReplayRow = Pick<E1Row, 'id' | 'sourceId' | 'file' | 'name' | 'kind' | 'line' | 'column' | 'candidates' | 'targetId' | 'edges'>;

class TimingError extends Error {}

/** Reopen selected oracle references using their original row IDs and call sites. */
async function prepareReplay(db: SqliteDatabase, manifest: string) {
  const refs: UnresolvedReference[] = [];
  const bindings = new Map<number, string | null>();
  let missingEdgeBindings = 0;
  let missingFailedRows = 0;
  let edgeOwnerConflicts = 0;
  let existingFailed = 0;
  let restoredRows = 0;
  const source = db.prepare('SELECT language, file_path FROM nodes WHERE id = ?');
  const oldRef = db.prepare(`SELECT from_node_id, reference_name, reference_kind, line, col, file_path, language, status
    FROM unresolved_refs WHERE id = ?`);
  const edgeByIdentity = db.prepare(`SELECT id, metadata FROM edges
    WHERE source = ? AND target = ? AND kind = ? AND IFNULL(line, -1) = ? AND IFNULL(col, -1) = ?`);
  const reopen = db.prepare("UPDATE unresolved_refs SET status = 'pending', name_tail = '' WHERE id = ?");
  const restore = db.prepare(`INSERT INTO unresolved_refs (id, from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'go')`);

  db.exec('CREATE TEMP TABLE e1_selected_edges (id INTEGER PRIMARY KEY)');
  const selectEdge = db.prepare('INSERT OR IGNORE INTO e1_selected_edges(id) VALUES (?)');
  const lines = createInterface({ input: createReadStream(manifest), crlfDelay: Infinity });
  let lastId = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for await (const line of lines) {
      const row = JSON.parse(line) as ReplayRow;
      if (!Number.isSafeInteger(row.id) || row.id <= lastId || !Array.isArray(row.edges) ||
          (row.targetId === null ? row.edges.length !== 0 :
            typeof row.targetId !== 'string' || !row.edges.some((edge) => edge.targetId === row.targetId))) {
        throw new TimingError('E1 timing manifest must contain distinct oracle rows in increasing ID order');
      }
      lastId = row.id;
      const sourceNode = source.get(row.sourceId);
      if (sourceNode?.language !== 'go' || sourceNode.file_path !== row.file) {
        throw new TimingError('E1 timing manifest references a source outside the oracle Go population');
      }
      const current = oldRef.get(row.id);
      if (current) {
        if (current.from_node_id !== row.sourceId || current.reference_name !== row.name || current.reference_kind !== row.kind ||
            current.line !== row.line || current.col !== row.column || current.file_path !== row.file ||
            current.language !== 'go' || current.status !== 'failed' || row.targetId !== null) {
          throw new TimingError('E1 timing manifest does not match an existing failed oracle row');
        }
        reopen.run(row.id);
        existingFailed++;
      } else {
        if (row.targetId === null) missingFailedRows++;
        restore.run(row.id, row.sourceId, row.name, row.kind, row.line, row.column,
          row.candidates ? JSON.stringify(row.candidates) : null, row.file);
        restoredRows++;
      }
      for (const expected of row.edges) {
        const edge = edgeByIdentity.get(row.sourceId, expected.targetId, expected.kind, expected.line ?? -1, expected.column ?? -1);
        if (!edge) {
          missingEdgeBindings++;
          continue;
        }
        const metadata = typeof edge.metadata === 'string'
          ? JSON.parse(edge.metadata) as { refName?: string; refKind?: string }
          : null;
        if (metadata?.refName !== row.name || (metadata.refKind ?? expected.kind) !== row.kind) {
          edgeOwnerConflicts++;
          continue;
        }
        selectEdge.run(edge.id);
      }
      refs.push({
        rowId: row.id, fromNodeId: row.sourceId, referenceName: row.name, referenceKind: row.kind,
        line: row.line, column: row.column, candidates: row.candidates, filePath: row.file, language: 'go',
      });
      bindings.set(row.id, row.targetId);
    }
    if (refs.length === 0) throw new TimingError('E1 timing manifest selected zero target Go rows');
    const removedEdges = db.prepare('DELETE FROM edges WHERE id IN (SELECT id FROM e1_selected_edges)').run().changes;
    db.exec('COMMIT');
    return {
      refs, bindings, removedEdges: Number(removedEdges), missingEdgeBindings,
      edgeOwnerConflicts, existingFailed, restoredRows, missingFailedRows,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    lines.close();
  }
}

async function main(): Promise<void> {
  const [tree, oracleCopy, manifest, ...extra] = process.argv.slice(2);
  if (!tree || !oracleCopy || !manifest || extra.length !== 0) {
    throw new TimingError('Usage: node dist/resolution/e1-timing.js EDITED_TREE ORACLE_DB_COPY A_TARGET_ROWS.ndjson');
  }
  if (E1_OUTPUT || process.env.CODEGRAPH_RESOLVE_PROFILE) {
    throw new TimingError('Unset CODEGRAPH_E1_DEPENDENCIES and CODEGRAPH_RESOLVE_PROFILE for subset timing');
  }
  if (!statSync(oracleCopy).isFile() || !statSync(tree).isDirectory() || !statSync(manifest).isFile()) {
    throw new TimingError('E1 timing needs an existing oracle database copy, edited checkout, and selection manifest');
  }
  const projectRoot = realpathSync(tree);
  const databasePath = realpathSync(oracleCopy);
  if (databasePath === path.join(projectRoot, '.codegraph', 'codegraph.db')) {
    throw new TimingError('Pass a disposable oracle database copy outside the edited checkout index');
  }
  const { db } = createDatabase(databasePath);
  try {
    const prepStart = performance.now();
    const prep = await prepareReplay(db, manifest);
    const resolver = new ReferenceResolver(projectRoot, new QueryBuilder(db));
    resolver.initialize();
    const start = performance.now();
    const result = resolver.resolveAndPersist(prep.refs);
    const wallMs = performance.now() - start;
    let replayedBindingDifferences = 0;
    for (const resolved of result.resolved) {
      if (prep.bindings.get(resolved.original.rowId!) !== resolved.targetNodeId) replayedBindingDifferences++;
    }
    for (const unresolved of result.unresolved) {
      if (prep.bindings.get(unresolved.rowId!) !== null) replayedBindingDifferences++;
    }
    const complete = prep.missingEdgeBindings === 0 && prep.edgeOwnerConflicts === 0 && prep.missingFailedRows === 0;
    console.log(JSON.stringify({
      version: 1, complete, wallMs, prepMs: start - prepStart, rows: prep.refs.length,
      resolved: result.stats.resolved, unresolved: result.stats.unresolved,
      restoredRows: prep.restoredRows, existingFailed: prep.existingFailed, removedEdges: prep.removedEdges,
      missingEdgeBindings: prep.missingEdgeBindings, edgeOwnerConflicts: prep.edgeOwnerConflicts,
      missingFailedRows: prep.missingFailedRows, replayedBindingDifferences,
    }));
  } finally {
    db.close();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    // Native errors can contain checkout paths or reference data. Keep worker
    // stdout and stderr aggregate-only even on malformed private inputs.
    console.error(error instanceof TimingError ? error.message : 'E1 timing failed while reading or replaying private inputs');
    process.exitCode = 1;
  });
}
