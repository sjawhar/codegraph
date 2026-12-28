import type { SqliteDatabase } from '../db/sqlite-adapter';
import { referenceNameTail } from '../db/reference-tail';
import { createYielder, type MaybeYield } from '../resolution/cooperative-yield';
import { witnessedGroupContacts, type GroupContact } from './reference-group-dependencies';
import { PREREQUISITE_REFERENCES } from './replay-facts';

interface Occurrence {
  source: string;
  line: number | null;
  col: number | null;
  batch: number;
  eligible: boolean;
  failed?: boolean;
}

export function sourceClosedRuns(facts: readonly Occurrence[]): Array<{ first: number; last: number }> {
  // createEdges keeps the raw coordinates. idx_edges_identity requires both
  // coordinates to match and treats a missing coordinate as -1.
  const positions = facts.map(({ source, line, col }) => `${source}\0${line ?? -1}\0${col ?? -1}`);
  const lastOccurrence = new Map<string, number>();
  for (let i = 0; i < positions.length; i++) lastOccurrence.set(positions[i]!, i);
  const runs: Array<{ first: number; last: number }> = [];
  let first = 0;
  while (first < facts.length) {
    let last = first;
    let eligible = true;
    for (let i = first; i <= last; i++) {
      const fact = facts[i]!;
      last = Math.max(last, lastOccurrence.get(positions[i]!)!);
      eligible &&= fact.eligible;
    }
    // A witnessed parked occurrence keeps only its own row and cannot win an
    // edge collision, even if the rest of its interval needs exact replay.
    for (let i = first; i <= last; i++) {
      const fact = facts[i]!;
      if (!eligible && !(fact.eligible && fact.failed)) continue;
      const previous = runs.at(-1);
      if (previous?.last === i - 1 && facts[previous.first]!.batch === fact.batch) previous.last = i;
      else runs.push({ first: i, last: i });
    }
    first = last + 1;
  }
  return runs;
}

/** Seal dependent runs closed over edge positions, indexed by their common file proof. */
export async function sealReferenceGroups(db: SqliteDatabase, maybeYield: MaybeYield = createYielder()): Promise<void> {
  db.exec(`
    CREATE TABLE reference_group (
      path TEXT NOT NULL, batch INTEGER NOT NULL, population INTEGER NOT NULL,
      first_raw INTEGER NOT NULL, last_raw INTEGER NOT NULL,
      first_edge INTEGER, last_edge INTEGER, failed INTEGER NOT NULL,
      prior_raw INTEGER NOT NULL, prior_dependent INTEGER NOT NULL,
      prerequisite_batches INTEGER, dependent_start INTEGER, PRIMARY KEY (path, first_raw)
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
  const putGroup = db.prepare('INSERT INTO reference_group VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const putContact = db.prepare('INSERT OR IGNORE INTO reference_group_contact VALUES (?, ?, ?)');
  const putCheck = db.prepare('INSERT OR IGNORE INTO reference_group_check VALUES (?, ?, ?)');
  const putWitness = db.prepare('INSERT INTO reference_group_witness VALUES (?, ?)');
  // Visit dense files in extraction order so the producer cursor only advances.
  const paths = db.prepare(`SELECT f.path, f.language FROM main.files f
    WHERE f.language IN ('go', 'typescript', 'javascript', 'python')
    ORDER BY (SELECT r.id FROM raw_unresolved_refs r WHERE r.file_path = f.path ORDER BY r.id LIMIT 1), f.path`);
  const rows = db.prepare(`SELECT r.id, r.language, r.from_node_id AS source, r.line, r.col, r.reference_name, r.reference_kind,
      r.reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite,
      p.batch, p.phase, p.outcome, w.key, w.probes, json_extract(w.outcome, '$.nameTail') AS name_tail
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
  const sourceOwned = db.prepare(`SELECT 1 FROM main.nodes n WHERE n.id = ? AND n.file_path = ?
    AND NOT EXISTS (SELECT 1 FROM raw_unresolved_refs r WHERE r.from_node_id = n.id AND r.file_path != n.file_path)`);
  const targetLocal = db.prepare('SELECT 1 FROM main.nodes WHERE id = ? AND file_path = ?');
  const countRefs = db.prepare(`SELECT COUNT(*) AS count FROM main.unresolved_refs WHERE id BETWEEN ? AND ?`);
  const checkMethods = ['readFile', 'getFileLines', 'scanFile', 'fileContains', 'getImportMappings', 'getReExports', 'frameworkOrder',
    'frameworkClaim', 'frameworkNoopOrder', 'ambientInputs', 'getGoPackageDir',
    'plainTypeScriptScope', 'filteredTypeScriptScope', 'plainJavaScriptScope', 'plainPythonScope', 'getWorkspacePackages'];
  // Fresh resolution drains prerequisites first and reads each phase by
  // raw ID. Use the actual producers so post-extract edits to pending refs
  // cannot turn a raw extraction count into an incorrect phase rank.
  const dependents = db.prepare(`SELECT raw_id, batch FROM resolution_reference_producers
    WHERE phase = 'dependent' ORDER BY raw_id`).iterate();
  // The synchronous transaction helper cannot span a yield; the private
  // builder keeps these proof rows in one transaction while yielding to the watchdog.
  db.exec('BEGIN');
  try {
    let producer = dependents.next();
    const prerequisiteBatches = producer.done ? null : producer.value.batch;
    let dependentStart = 0;
    file: for (const { path, language } of paths.iterate()) {
      const filePause = maybeYield();
      if (filePause) await filePause;
      const facts = rows.all(path);
      if (!facts.length || facts.at(-1)!.id - facts[0].id + 1 !== facts.length) continue;
      const ownerCache = new Map<string, boolean>();
      const prefixDependent = [0];
      type Candidate = Occurrence & {
        contacts?: GroupContact[]; edges?: number[]; probes?: [string, string][];
      };
      const classify = (fact: { source: string; line: number | null; col: number | null;
        batch: number; prerequisite: number; phase: string | null; key: string | null;
        probes: string | null; language: string; reference_kind: string; reference_name: string; name_tail: string | null;
        outcome: string | null; id: number }): Candidate => {
        prefixDependent.push(prefixDependent.at(-1)! + Number(!fact.prerequisite));
        const exact: Occurrence = { source: fact.source, line: fact.line, col: fact.col, batch: fact.batch, eligible: false };
        if (fact.phase !== 'dependent' || fact.prerequisite || !fact.key || !fact.probes) return exact;
        const jsCall = language === 'typescript' || language === 'javascript';
        if (fact.language !== language || (jsCall && fact.reference_kind !== 'calls')) return exact;
        // Only edge-producing JS/TS calls need the bare-name restriction.
        if (jsCall && fact.outcome !== 'failed' &&
          (!/^[$A-Z_a-z][$\w]*$/.test(fact.reference_name) || fact.name_tail != null)) return exact;
        if (language === 'python' && (fact.reference_kind !== 'calls' || fact.outcome !== 'resolved' ||
          !/^[A-Za-z_]\w*$/.test(fact.reference_name))) return exact;
        let owned = ownerCache.get(fact.source);
        if (owned === undefined) {
          owned = !!sourceOwned.get(fact.source, path);
          ownerCache.set(fact.source, owned);
        }
        if (!owned) return exact;
        const contacts = witnessedGroupContacts(fact.probes, language, fact.outcome === 'resolved');
        if (!contacts) return exact;
        const probes = (JSON.parse(fact.probes) as [string, string][]).filter(([probe]) => {
          const [method] = JSON.parse(probe) as [string];
          // The plain JavaScript scope check requires the framework registry to be empty.
          if (language === 'javascript' && (method === 'frameworkOrder' || method === 'frameworkClaim')) return false;
          return checkMethods.includes(method);
        });
        if (fact.outcome === 'failed') {
          const tail = fact.name_tail ?? referenceNameTail(fact.reference_name, fact.reference_kind);
          contacts.push(['node', fact.source]);
          return failures.get(path, fact.id, tail) ? { ...exact, eligible: true, contacts, probes, failed: true } : exact;
        }
        if (fact.outcome !== 'resolved') return exact;
        const admitted: number[] = [];
        for (const edge of edges.iterate(fact.id)) {
          if (edge.outcome !== 'inserted' || edge.exception || edge.duplicate || edge.source !== fact.source ||
            (edge.kind !== 'calls' && edge.kind !== 'references')) return exact;
          if (jsCall && edge.kind !== 'calls') return exact;
          if (language === 'python' && (edge.kind !== 'calls' || !targetLocal.get(edge.target, path))) return exact;
          contacts.push(['node', edge.source], ['node', edge.target]);
          admitted.push(edge.edge_id);
        }
        return admitted.length ? { ...exact, eligible: true, contacts, probes, edges: admitted } : exact;
      };
      const candidates: Candidate[] = [];
      for (const fact of facts) {
        const pause = maybeYield();
        if (pause) await pause;
        candidates.push(classify(fact));
      }
      const runs = sourceClosedRuns(candidates);
      if (!runs.length) continue;
      const contacts = new Map<string, GroupContact>();
      const checks = new Map<string, string>();
      const keys: string[] = [];
      const records: unknown[][] = [];
      for (const { first, last } of runs) {
        const firstRaw = facts[first].id;
        const lastRaw = facts[last].id;
        let failed = 0;
        let edgeCount = 0;
        let firstEdge: number | null = null;
        let lastEdge: number | null = null;
        for (let i = first; i <= last; i++) {
          const pause = maybeYield();
          if (pause) await pause;
          const candidate = candidates[i]!;
          keys.push(facts[i].key);
          for (const contact of candidate.contacts!) contacts.set(JSON.stringify(contact), contact);
          for (const [probe, digest] of candidate.probes!) {
            const previous = checks.get(probe);
            if (previous !== undefined && previous !== digest) continue file;
            checks.set(probe, digest);
          }
          if (candidate.failed) failed++;
          for (const edgeId of candidate.edges ?? []) {
            firstEdge ??= edgeId;
            if (lastEdge !== null && lastEdge >= edgeId) continue file;
            lastEdge = edgeId;
            edgeCount++;
          }
        }
        if (countRefs.get(firstRaw, lastRaw).count !== failed) continue file;
        if (firstEdge !== null && countEdges.get(firstEdge, lastEdge).count !== edgeCount) continue file;
        // The classifier above excludes edge-sensitive reads. Rows within
        // this run are consecutive, and each has a dependent producer.
        while (!producer.done && producer.value.raw_id < firstRaw) {
          const pause = maybeYield();
          if (pause) await pause;
          producer = dependents.next();
          dependentStart++;
        }
        const rank = !producer.done && producer.value.raw_id === firstRaw ? dependentStart : null;
        records.push([path, candidates[first]!.batch, last - first + 1, firstRaw, lastRaw, firstEdge, lastEdge, failed,
          first, prefixDependent[first], rank === null ? null : prerequisiteBatches, rank]);
      }
      for (const record of records) putGroup.run(...record);
      for (const [kind, key] of contacts.values()) putContact.run(kind, key, path);
      for (const [probe, digest] of checks) putCheck.run(path, probe, digest);
      for (const key of keys) {
        const pause = maybeYield();
        if (pause) await pause;
        putWitness.run(key, path);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the seal error */ }
    throw error;
  } finally {
    dependents.return?.();
  }
  // A base is sealed read-only. Mutation tests and offline maintenance must
  // not leave a trusted group after REPLACE, which can suppress DELETE triggers.
  db.exec(`CREATE TRIGGER reference_group_witness_deleted AFTER DELETE ON reference_witness BEGIN
      DELETE FROM reference_group WHERE path = (SELECT path FROM reference_group_witness WHERE key = OLD.key);
    END;
    CREATE TRIGGER reference_group_witness_changed AFTER UPDATE ON reference_witness BEGIN
      DELETE FROM reference_group WHERE path IN (SELECT path FROM reference_group_witness WHERE key IN (OLD.key, NEW.key));
    END;
    CREATE TRIGGER reference_group_witness_inserted AFTER INSERT ON reference_witness BEGIN
      DELETE FROM reference_group WHERE path = (SELECT path FROM reference_group_witness WHERE key = NEW.key);
    END;
    DROP TABLE temp.reference_group_occurrence;`);
}
