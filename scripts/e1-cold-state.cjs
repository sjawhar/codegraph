'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

class Unsupported extends Error {}

function requireRoute(condition, reason) {
  if (!condition) throw new Unsupported(reason);
}

function projectPath(value) {
  return typeof value === 'string' && !/[\\\0]/.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..');
}

function loadChanges(file) {
  const changes = JSON.parse(fs.readFileSync(file, 'utf8'));
  requireRoute(changes?.version === 1 && changes.complete === true &&
    Array.isArray(changes.changedPaths) && changes.changedPaths.length > 0 &&
    changes.changedPaths.every(projectPath) && new Set(changes.changedPaths).size === changes.changedPaths.length &&
    Array.isArray(changes.keys) && Array.isArray(changes.files) &&
    changes.files.length === changes.changedPaths.length, 'unqualified-change-summary');
  const files = new Map(changes.files.map(row => [row.path, row]));
  requireRoute(changes.changedPaths.every(file => files.has(file)), 'unqualified-change-summary');
  return { paths: new Set(changes.changedPaths), files };
}

const synthOwner = alias => `CASE WHEN json_valid(${alias}.metadata) THEN json_extract(${alias}.metadata, '$.synthesizedBy') END`;
const resolverName = alias => `CASE WHEN json_valid(${alias}.metadata) THEN json_extract(${alias}.metadata, '$.refName') END`;
const resolverKind = alias => `COALESCE(CASE WHEN json_valid(${alias}.metadata) THEN json_extract(${alias}.metadata, '$.refKind') END, ${alias}.kind)`;

function createReplayTables(db, affected) {
  db.exec(`
    CREATE TEMP TABLE e1_affected(path TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE e1_prior (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, file TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL, candidates TEXT,
      resolved INTEGER NOT NULL, replaced INTEGER NOT NULL
    );
    CREATE TEMP TABLE e1_claim (
      owner INTEGER NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
      kind TEXT NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL,
      PRIMARY KEY(source, target, kind, line, col, owner)
    ) WITHOUT ROWID;
    CREATE TEMP TABLE e1_withdraw (id INTEGER PRIMARY KEY) WITHOUT ROWID;
  `);
  const insert = db.prepare('INSERT INTO e1_affected VALUES (?)');
  for (const file of affected) insert.run(file);
}

// Selection upstream closes over all old occurrences at each selected source
// coordinate and over any shared edge identity, using the complete old stream.
// The graph stores only the first producer of an edge, so it cannot prove that
// a deduplicated second producer was present in the supplied selection.
async function loadPrior(db, file, affected) {
  createReplayTables(db, affected);
  const put = db.prepare('INSERT INTO e1_prior VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const claim = db.prepare('INSERT OR IGNORE INTO e1_claim VALUES (?, ?, ?, ?, ?, ?)');
  const append = db.transaction(rows => {
    for (const row of rows) {
      requireRoute(row && Number.isSafeInteger(row.id) && row.id > 0 && projectPath(row.file) &&
        typeof row.sourceId === 'string' && typeof row.name === 'string' && typeof row.kind === 'string' &&
        Number.isSafeInteger(row.line) && row.line >= 0 && Number.isSafeInteger(row.column) && row.column >= 0 &&
        (row.targetId === null || typeof row.targetId === 'string') && Array.isArray(row.edges) &&
        (row.candidates === undefined || (Array.isArray(row.candidates) && row.candidates.every(value => typeof value === 'string'))),
      'invalid-prior-reference');
      const replaced = affected.has(row.file);
      requireRoute(row.fromReplacedFile === undefined || row.fromReplacedFile === replaced,
        'prior-replacement-scope-mismatch');
      requireRoute(row.targetId !== null ? row.edges.some(edge => edge?.targetId === row.targetId) : row.edges.length === 0,
        'prior-resolution-output-missing');
      put.run(row.id, row.sourceId, row.file, row.name, row.kind, row.line, row.column,
        row.candidates === undefined ? null : JSON.stringify(row.candidates), Number(row.targetId !== null), Number(replaced));
      for (const edge of row.edges) {
        requireRoute(edge && typeof edge.targetId === 'string' && typeof edge.kind === 'string' &&
          edge.line === row.line && edge.column === row.column, 'prior-edge-coordinate-mismatch');
        claim.run(row.id, row.sourceId, edge.targetId, edge.kind, edge.line, edge.column);
      }
    }
  });
  const stream = fs.createReadStream(file);
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const batch = [];
  try {
    for await (const line of lines) {
      if (!line) continue;
      batch.push(JSON.parse(line));
      if (batch.length === 512) append(batch.splice(0));
    }
    if (batch.length) append(batch);
  } finally {
    lines.close();
    stream.destroy();
  }
  db.exec('CREATE INDEX temp.e1_prior_site ON e1_prior(source, line, col)');
  return db.prepare(`SELECT count(*) AS selectedOld, count(*) FILTER (WHERE replaced = 1) AS replacedOld,
    count(*) FILTER (WHERE replaced = 0) AS reopenedOld FROM e1_prior`).get();
}

const edgeMatch = `e.source = c.source AND e.target = c.target AND e.kind = c.kind
  AND IFNULL(e.line, -1) = c.line AND IFNULL(e.col, -1) = c.col`;

function withdrawPrior(db, keepOldOutput) {
  requireRoute(!db.prepare(`SELECT 1 FROM e1_prior p LEFT JOIN nodes n ON n.id = p.source
    WHERE n.id IS NULL OR n.file_path != p.file OR n.language != 'go' LIMIT 1`).get(), 'foreign-prior-source');
  requireRoute(!db.prepare(`SELECT 1 FROM e1_prior p LEFT JOIN unresolved_refs r ON r.id = p.id
    WHERE (p.resolved = 1 AND r.id IS NOT NULL) OR (p.resolved = 0 AND (
      r.id IS NULL OR r.status != 'failed' OR r.file_path != p.file OR r.language != 'go' OR r.from_node_id != p.source
      OR r.reference_name != p.name OR r.reference_kind != p.kind OR r.line != p.line OR r.col != p.col
      OR r.candidates IS NOT p.candidates)) LIMIT 1`).get(), 'prior-failed-occurrence-mismatch');
  requireRoute(!db.prepare(`SELECT 1 FROM e1_claim c LEFT JOIN edges e ON ${edgeMatch}
    WHERE e.id IS NULL LIMIT 1`).get(), 'prior-edge-missing');

  // The stock unique index collapses same-site contributions. The persisted
  // metadata names the winning occurrence, which must be one of our owners.
  // An unmarked physical edge is extraction's earlier contribution, or an
  // independently rebuilt synthesized contribution. Preserve that ownership.
  db.exec(`INSERT OR IGNORE INTO e1_withdraw
    SELECT e.id FROM e1_claim c JOIN edges e ON ${edgeMatch} JOIN e1_prior p ON p.id = c.owner
    WHERE ${synthOwner('e')} IS NULL AND ${resolverName('e')} = p.name AND ${resolverKind('e')} = p.kind`);
  requireRoute(!db.prepare(`SELECT 1 FROM e1_claim c JOIN edges e ON ${edgeMatch}
    WHERE ${synthOwner('e')} IS NULL AND ${resolverName('e')} IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM e1_withdraw w WHERE w.id = e.id) LIMIT 1`).get(), 'unselected-shared-edge-owner');
  requireRoute(!db.prepare(`SELECT 1 FROM e1_prior p JOIN edges e ON e.source = p.source AND e.line = p.line AND e.col = p.col
    WHERE ${synthOwner('e')} IS NULL AND ${resolverName('e')} = p.name AND ${resolverKind('e')} = p.kind
      AND NOT EXISTS (SELECT 1 FROM e1_withdraw w WHERE w.id = e.id) LIMIT 1`).get(), 'unrecorded-prior-reference-output');
  requireRoute(!db.prepare(`SELECT 1 FROM e1_affected a
    CROSS JOIN unresolved_refs r ON r.file_path = a.path
    WHERE r.language = 'go' AND NOT EXISTS (SELECT 1 FROM e1_prior p WHERE p.id = r.id)
    LIMIT 1`).get(), 'unselected-prior-failure-in-replaced-go-file');
  requireRoute(!db.prepare(`SELECT 1 FROM e1_affected a
    CROSS JOIN nodes s ON s.file_path = a.path CROSS JOIN edges e ON e.source = s.id
    WHERE s.language = 'go' AND ${synthOwner('e')} IS NULL AND ${resolverName('e')} IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM e1_withdraw w WHERE w.id = e.id)
    LIMIT 1`).get(), 'unselected-prior-edge-in-replaced-go-file');

  // Delete the old file before calling the stock writer. Its sync-oriented
  // reattachment would otherwise restore stale answers or fabricate raw rows.
  // An edge from an untouched source must have a replay owner before the
  // target-node cascade, unless it is owned by full synthesis.
  requireRoute(!db.prepare(`SELECT 1 FROM e1_affected a
    CROSS JOIN nodes t ON t.file_path = a.path CROSS JOIN edges e ON e.target = t.id
    CROSS JOIN nodes s ON s.id = e.source
    WHERE NOT EXISTS (SELECT 1 FROM e1_affected src WHERE src.path = s.file_path)
      AND ${synthOwner('e')} IS NULL AND NOT EXISTS (SELECT 1 FROM e1_withdraw w WHERE w.id = e.id)
    LIMIT 1`).get(), 'unowned-incoming-edge-to-replaced-file');

  if (keepOldOutput) {
    db.exec(`CREATE TEMP TABLE e1_control_old_outputs AS SELECT e.* FROM e1_withdraw w
      CROSS JOIN edges e ON e.id = w.id`);
  }
  const withdrawn = db.prepare('DELETE FROM edges WHERE id IN (SELECT id FROM e1_withdraw)').run().changes;
  // Save the prior producer rows that the stage may seed. No old synthesis
  // output, including implicit conformance, may be visible to ordinary refs.
  db.exec(`CREATE TEMP TABLE e1_prior_go_ownership AS SELECT * FROM edges e
    WHERE ${synthOwner('e')} IS NOT NULL AND ${synthOwner('e')} = 'go-method-contains'`);
  const hiddenSynthesis = db.prepare(`DELETE FROM edges AS e WHERE ${synthOwner('e')} IS NOT NULL`).run().changes;
  return { withdrawn, hiddenSynthesis };
}

function reopenPrior(db) {
  db.exec(`
    UPDATE unresolved_refs SET status = 'pending', name_tail = '' WHERE id IN (
      SELECT id FROM e1_prior WHERE replaced = 0 AND resolved = 0
    );
    INSERT INTO unresolved_refs (id, from_node_id, reference_name, reference_kind, line, col,
      candidates, file_path, language)
    SELECT id, source, name, kind, line, col, candidates, file, 'go'
    FROM e1_prior WHERE replaced = 0 AND resolved = 1 ORDER BY id;
  `);
}

function restoreOwnershipSeed(db) {
  db.exec(`INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance)
    SELECT e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance FROM e1_prior_go_ownership e
    CROSS JOIN nodes s ON s.id = e.source CROSS JOIN nodes t ON t.id = e.target
    ORDER BY e.id`);
}

function plantOldOnlyOutputs(db) {
  return db.prepare(`INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance)
    SELECT e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance FROM e1_control_old_outputs e
    CROSS JOIN nodes s ON s.id = e.source CROSS JOIN nodes t ON t.id = e.target ORDER BY e.id`).run().changes;
}

function trackFinalization(db) {
  const comparableColumns = db.prepare('PRAGMA main.table_info(nodes)').all()
    .filter(column => column.name !== 'updated_at')
    .map(column => `OLD.${column.name} IS NOT NEW.${column.name}`).join(' OR ');
  db.exec(`CREATE TEMP TABLE e1_finalized(path TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TRIGGER e1_node_add AFTER INSERT ON main.nodes BEGIN
      INSERT OR IGNORE INTO e1_finalized VALUES (NEW.file_path);
    END;
    CREATE TEMP TRIGGER e1_node_remove AFTER DELETE ON main.nodes BEGIN
      INSERT OR IGNORE INTO e1_finalized VALUES (OLD.file_path);
    END;
    CREATE TEMP TRIGGER e1_node_update AFTER UPDATE ON main.nodes WHEN ${comparableColumns} BEGIN
      INSERT OR IGNORE INTO e1_finalized VALUES (OLD.file_path);
      INSERT OR IGNORE INTO e1_finalized VALUES (NEW.file_path);
    END;
    CREATE TEMP TRIGGER e1_ref_add AFTER INSERT ON main.unresolved_refs BEGIN
      INSERT OR IGNORE INTO e1_finalized VALUES (NEW.file_path);
    END;
    CREATE TEMP TRIGGER e1_ref_remove AFTER DELETE ON main.unresolved_refs BEGIN
      INSERT OR IGNORE INTO e1_finalized VALUES (OLD.file_path);
    END;
    CREATE TEMP TRIGGER e1_ref_update AFTER UPDATE ON main.unresolved_refs BEGIN
      INSERT OR IGNORE INTO e1_finalized VALUES (OLD.file_path);
      INSERT OR IGNORE INTO e1_finalized VALUES (NEW.file_path);
    END;`);
  return () => {
    db.exec(`DROP TRIGGER e1_node_add; DROP TRIGGER e1_node_remove; DROP TRIGGER e1_node_update;
      DROP TRIGGER e1_ref_add; DROP TRIGGER e1_ref_remove; DROP TRIGGER e1_ref_update;`);
    requireRoute(!db.prepare(`SELECT 1 FROM e1_finalized f
      WHERE NOT EXISTS (SELECT 1 FROM e1_affected a WHERE a.path = f.path) LIMIT 1`).get(),
    'cross-file-finalization-affected-untouched-input');
    return db.prepare('SELECT count(*) AS n FROM e1_finalized').get().n;
  };
}

// These are the only edge kinds stock ordinary resolution reads between
// prerequisite batches. Prior attributed edges mix different batch visibility
// with the replay. Static extraction's edges do not have that problem.
function assertOrdinaryGraphVisibility(db, hasNonGoPending) {
  const prior = db.prepare(`SELECT 1 FROM edges e JOIN nodes n ON n.id = e.source
    WHERE e.kind IN ('extends', 'implements') AND ${resolverName('e')} IS NOT NULL
      AND (? = 1 OR n.language = 'go') LIMIT 1`).get(Number(hasNonGoPending));
  requireRoute(!prior, 'ordinary-prerequisite-edge-order-unqualified');
}

module.exports = {
  Unsupported, requireRoute, loadChanges, loadPrior, withdrawPrior, reopenPrior, restoreOwnershipSeed,
  plantOldOnlyOutputs, trackFinalization, assertOrdinaryGraphVisibility, projectPath,
};
