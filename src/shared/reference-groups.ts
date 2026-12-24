import type { SqliteDatabase } from '../db/sqlite-adapter';
import { referenceNameTail } from '../db/reference-tail';
import { witnessedGroupContacts } from './reference-group-dependencies';

/** Seal only whole-file groups whose dependent pass is confined to one batch. */
export function sealReferenceGroups(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE reference_group (
      path TEXT PRIMARY KEY, batch INTEGER NOT NULL, population INTEGER NOT NULL,
      first_raw INTEGER NOT NULL, last_raw INTEGER NOT NULL,
      first_edge INTEGER, last_edge INTEGER, failed INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_contact (
      kind TEXT NOT NULL, key TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (kind, key, path)
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_check (
      path TEXT NOT NULL, probe TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (path, probe)
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_witness (
      key TEXT PRIMARY KEY, path TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX resolution_admission_winner ON resolution_edge_admission(edge_id, outcome);
  `);
  const putGroup = db.prepare('INSERT INTO reference_group VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const putContact = db.prepare('INSERT OR IGNORE INTO reference_group_contact VALUES (?, ?, ?)');
  const putCheck = db.prepare('INSERT OR IGNORE INTO reference_group_check VALUES (?, ?, ?)');
  const putWitness = db.prepare('INSERT INTO reference_group_witness VALUES (?, ?)');
  const paths = db.prepare(`SELECT path FROM main.files WHERE language = 'go' ORDER BY path`);
  const rows = db.prepare(`SELECT r.id, r.reference_name, r.reference_kind, p.batch, p.phase, p.outcome,
      w.key, w.probes, json_extract(w.outcome, '$.nameTail') AS name_tail
    FROM raw_unresolved_refs r
    LEFT JOIN resolution_reference_producers p ON p.raw_id = r.id
    LEFT JOIN temp.reference_group_occurrence o ON o.raw_id = r.id
    LEFT JOIN reference_witness w ON w.key = o.key
    WHERE r.file_path = ? ORDER BY r.id`);
  const edges = db.prepare(`SELECT a.edge_id, a.outcome, e.kind, e.source, e.target,
      (SELECT 1 FROM resolution_edge_exceptions x WHERE x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt) AS exception,
      (SELECT 1 FROM resolution_edge_admission x WHERE x.edge_id = a.edge_id AND x.outcome = 'duplicate') AS duplicate
    FROM resolution_edge_admission a LEFT JOIN main.edges e ON e.id = a.edge_id WHERE a.raw_id = ? ORDER BY a.attempt`);
  const failures = db.prepare(`SELECT 1 FROM main.unresolved_refs b JOIN raw_unresolved_refs r ON r.file_path = ? AND r.id = b.id
      WHERE b.id = ? AND b.status = 'failed' AND b.name_tail IS ?
        AND b.from_node_id IS r.from_node_id AND b.reference_name IS r.reference_name
        AND b.reference_kind IS r.reference_kind AND b.line IS r.line AND b.col IS r.col
        AND b.candidates IS r.candidates AND b.file_path IS r.file_path AND b.language IS r.language`);
  const countEdges = db.prepare('SELECT COUNT(*) AS count FROM main.edges WHERE id BETWEEN ? AND ?');
  const countRefs = db.prepare(`SELECT COUNT(*) AS count FROM main.unresolved_refs WHERE id BETWEEN ? AND ?`);
  const checkMethods = ['readFile', 'getFileLines', 'scanFile', 'fileContains', 'getImportMappings', 'getReExports', 'frameworkOrder',
    'frameworkClaim', 'ambientInputs'];
  db.transaction(() => {
    for (const { path } of paths.iterate()) {
      const facts = rows.all(path);
      if (!facts.length) continue;
      const batch = facts[0].batch;
      const keys: string[] = [];
      if (facts[facts.length - 1].id - facts[0].id + 1 !== facts.length) continue;
      const contacts = new Map<string, readonly [string, string]>();
      const checks = new Map<string, string>();
      let supported = true;
      let failed = 0;
      const produced: number[] = [];
      for (const fact of facts) {
        if (fact.phase !== 'dependent' || fact.batch !== batch || !fact.key || !fact.probes) { supported = false; break; }
        const dependencies = witnessedGroupContacts(fact.probes);
        if (!dependencies) { supported = false; break; }
        keys.push(fact.key);
        for (const contact of dependencies) contacts.set(JSON.stringify(contact), contact);
        for (const [probe, digest] of JSON.parse(fact.probes) as [string, string][]) {
          const [method] = JSON.parse(probe) as [string, unknown[]];
          if (!checkMethods.includes(method)) continue;
          const previous = checks.get(probe);
          if (previous !== undefined && previous !== digest) { supported = false; break; }
          checks.set(probe, digest);
        }
        if (!supported) break;
        if (fact.outcome === 'failed') {
          const tail = fact.name_tail ?? referenceNameTail(fact.reference_name, fact.reference_kind);
          if (!failures.get(path, fact.id, tail)) { supported = false; break; }
          failed++;
        } else if (fact.outcome === 'resolved') {
          const candidates = edges.all(fact.id);
          if (!candidates.length) { supported = false; break; }
          for (const edge of candidates) {
            if (edge.outcome !== 'inserted' || edge.exception || edge.duplicate ||
              (edge.kind !== 'calls' && edge.kind !== 'references')) { supported = false; break; }
            contacts.set(JSON.stringify(['node', edge.source]), ['node', edge.source]);
            contacts.set(JSON.stringify(['node', edge.target]), ['node', edge.target]);
            produced.push(edge.edge_id);
          }
        } else { supported = false; break; }
        if (!supported) break;
      }
      if (!supported) continue;
      produced.sort((a, b) => a - b);
      const firstEdge = produced[0] ?? null;
      const lastEdge = produced[produced.length - 1] ?? null;
      if (countRefs.get(facts[0].id, facts[facts.length - 1].id).count !== failed) continue;
      if (firstEdge !== null && countEdges.get(firstEdge, lastEdge).count !== produced.length) continue;
      putGroup.run(path, batch, facts.length, facts[0].id, facts[facts.length - 1].id, firstEdge, lastEdge, failed);
      for (const [kind, key] of contacts.values()) putContact.run(kind, key, path);
      for (const [probe, digest] of checks) putCheck.run(path, probe, digest);
      for (const key of keys) putWitness.run(key, path);
    }
  })();
  // A base is sealed read-only. Mutation tests and offline maintenance must
  // not leave a trusted group after one of its member witnesses is removed.
  db.exec(`CREATE TRIGGER reference_group_witness_deleted AFTER DELETE ON reference_witness BEGIN
      DELETE FROM reference_group WHERE path = (SELECT path FROM reference_group_witness WHERE key = OLD.key);
    END;
    CREATE TRIGGER reference_group_witness_changed AFTER UPDATE ON reference_witness BEGIN
      DELETE FROM reference_group WHERE path = (SELECT path FROM reference_group_witness WHERE key = OLD.key);
    END;
    DROP TABLE temp.reference_group_occurrence;`);
}
