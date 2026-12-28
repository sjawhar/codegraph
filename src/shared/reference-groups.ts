import type { SqliteDatabase } from '../db/sqlite-adapter';
import { referenceNameTail } from '../db/reference-tail';
import { createYielder, type MaybeYield } from '../resolution/cooperative-yield';
import { witnessedGroupContacts, type GroupContact } from './reference-group-dependencies';
import { PREREQUISITE_REFERENCES } from './replay-facts';
import type { ReferencePhase } from './resolution-producers';
import { sealPhaseReferenceProof } from './phase-reference-proof';

interface Occurrence {
  source: string;
  line: number | null;
  col: number | null;
  batch: number;
  phase?: ReferencePhase;
  eligible: boolean;
  failed?: boolean;
  keyedFailure?: boolean;
}

interface PositionClosure {
  first: number;
  last: number;
  eligible: boolean;
}

function positionClosures(facts: readonly Occurrence[]): PositionClosure[] {
  // createEdges keeps the raw coordinates. idx_edges_identity requires both
  // coordinates to match and treats a missing coordinate as -1.
  const positions = facts.map(({ source, line, col }) => `${source}\0${line ?? -1}\0${col ?? -1}`);
  const lastOccurrence = new Map<string, number>();
  for (let i = 0; i < positions.length; i++) lastOccurrence.set(positions[i]!, i);
  const closures: PositionClosure[] = [];
  let first = 0;
  while (first < facts.length) {
    let last = first;
    let eligible = true;
    for (let i = first; i <= last; i++) {
      const fact = facts[i]!;
      last = Math.max(last, lastOccurrence.get(positions[i]!)!);
      eligible &&= fact.eligible;
    }
    closures.push({ first, last, eligible });
    first = last + 1;
  }
  return closures;
}

export function sourceClosedRuns(
  facts: readonly Occurrence[], closures = positionClosures(facts),
): Array<{ first: number; last: number }> {
  const runs: Array<{ first: number; last: number }> = [];
  for (const { first, last, eligible } of closures) {
    // A witnessed parked occurrence keeps only its own row and cannot win an
    // edge collision, even if the rest of its interval needs exact replay.
    for (let i = first; i <= last; i++) {
      const fact = facts[i]!;
      if (!eligible && !(fact.eligible && fact.failed)) continue;
      const previous = runs.at(-1);
      const head = previous && facts[previous.first]!;
      if (previous?.last === i - 1 && head && head.batch === fact.batch && head.phase === fact.phase) previous.last = i;
      else runs.push({ first: i, last: i });
    }
  }
  return runs;
}

interface RawRange {
  first: number;
  last: number;
}

function appendClosure(ranges: RawRange[], first: number, last: number): void {
  const previous = ranges.at(-1);
  if (previous && previous.last + 1 >= first) previous.last = last;
  else ranges.push({ first, last });
}

function isKeyedFailure(probes: readonly [string, string][], path: string): boolean {
  return probes.every(([probe]) => {
    const [method, args] = JSON.parse(probe) as [string, unknown[]];
    switch (method) {
      case 'knownName':
      case 'isAbsentName':
      case 'getNodesByName':
      case 'getNodeById':
      case 'nodeById':
      case 'frameworkClaim':
        return true;
      case 'readFile':
      case 'getFileLines':
      case 'scanFile':
      case 'fileContains':
      case 'getImportMappings':
        return args[0] === path;
      default:
        return false;
    }
  });
}

/** Seal phase runs closed over edge positions, indexed by their common file proof. */
export async function sealReferenceGroups(db: SqliteDatabase, maybeYield: MaybeYield = createYielder()): Promise<void> {
  db.exec(`
    CREATE TABLE reference_group (
      path TEXT NOT NULL, batch INTEGER NOT NULL, population INTEGER NOT NULL,
      first_raw INTEGER NOT NULL, last_raw INTEGER NOT NULL,
      first_edge INTEGER, last_edge INTEGER, failed INTEGER NOT NULL,
      prior_raw INTEGER NOT NULL, prior_dependent INTEGER NOT NULL,
      prerequisite_batches INTEGER, dependent_start INTEGER, phase TEXT NOT NULL, prerequisite_start INTEGER,
      PRIMARY KEY (path, first_raw)
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_contact (
      kind TEXT NOT NULL, key TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (kind, key, path)
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_contact_range (
      kind TEXT NOT NULL, key TEXT NOT NULL, path TEXT NOT NULL, first_raw INTEGER NOT NULL, last_raw INTEGER NOT NULL,
      PRIMARY KEY (kind, key, path, first_raw)
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_failure_rank (first_raw INTEGER PRIMARY KEY, prefix BLOB NOT NULL);
    CREATE TABLE reference_group_check (
      path TEXT NOT NULL, probe TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (path, probe)
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_check_range (
      path TEXT NOT NULL, probe TEXT NOT NULL, digest TEXT NOT NULL, first_raw INTEGER NOT NULL, last_raw INTEGER NOT NULL,
      PRIMARY KEY (path, probe, digest, first_raw)
    ) WITHOUT ROWID;
    CREATE TABLE reference_group_witness (
      key TEXT PRIMARY KEY, path TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX resolution_admission_winner ON resolution_edge_admission(edge_id, outcome);
  `);
  const putGroup = db.prepare('INSERT INTO reference_group VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const putContact = db.prepare('INSERT OR IGNORE INTO reference_group_contact VALUES (?, ?, ?)');
  const putContactRange = db.prepare('INSERT INTO reference_group_contact_range VALUES (?, ?, ?, ?, ?)');
  const putFailureRank = db.prepare('INSERT INTO reference_group_failure_rank VALUES (?, ?)');
  const putCheck = db.prepare('INSERT OR IGNORE INTO reference_group_check VALUES (?, ?, ?)');
  const putCheckRange = db.prepare('INSERT INTO reference_group_check_range VALUES (?, ?, ?, ?, ?)');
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
  const edges = db.prepare(`SELECT a.edge_id, a.outcome, a.phase, a.batch, e.kind, e.source, e.target,
      (SELECT 1 FROM resolution_edge_exceptions x WHERE x.phase = a.phase AND x.batch = a.batch AND x.attempt = a.attempt) AS exception,
      (SELECT 1 FROM resolution_edge_admission x WHERE x.edge_id = a.edge_id AND x.outcome != 'inserted') AS competing
    FROM resolution_edge_admission a LEFT JOIN main.edges e ON e.id = a.edge_id WHERE a.raw_id = ? ORDER BY a.attempt`);
  const failures = db.prepare(`SELECT 1 FROM main.unresolved_refs b JOIN raw_unresolved_refs r ON r.file_path = ? AND r.id = b.id
      WHERE b.id = ? AND b.status = 'failed' AND b.name_tail IS ?
        AND b.from_node_id IS r.from_node_id AND b.reference_name IS r.reference_name
        AND b.reference_kind IS r.reference_kind AND b.line IS r.line AND b.col IS r.col
        AND b.candidates IS r.candidates AND b.file_path IS r.file_path AND b.language IS r.language`);
  const countEdges = db.prepare('SELECT COUNT(*) AS count FROM main.edges WHERE id BETWEEN ? AND ?');
  const sourceOwned = db.prepare(`SELECT 1 FROM main.nodes n WHERE n.id = ? AND n.file_path = ?
    AND NOT EXISTS (SELECT 1 FROM raw_unresolved_refs r WHERE r.from_node_id = n.id AND r.file_path != n.file_path)`);
  const targetExists = db.prepare('SELECT 1 FROM main.nodes WHERE id = ?');
  const countRefs = db.prepare(`SELECT COUNT(*) AS count FROM main.unresolved_refs WHERE id BETWEEN ? AND ?`);
  const checkMethods = ['readFile', 'getFileLines', 'scanFile', 'fileContains', 'getImportMappings', 'getReExports', 'frameworkOrder',
    'frameworkClaim', 'frameworkNoopOrder', 'ambientInputs', 'getGoPackageDir',
    'plainTypeScriptScope', 'filteredTypeScriptScope', 'plainJavaScriptScope', 'plainPythonScope', 'getWorkspacePackages',
    'getPythonModuleLayout', 'pythonSearchRoots'];
  // Fresh resolution drains prerequisites first and reads each phase by
  // raw ID. Use the actual producers so post-extract edits to pending refs
  // cannot turn a raw extraction count into an incorrect phase rank.
  const producerOrder = `SELECT raw_id, batch FROM resolution_reference_producers WHERE phase = ? ORDER BY raw_id`;
  const phaseCursor = (phase: ReferencePhase) => {
    const rows = db.prepare(producerOrder).iterate(phase);
    let row = rows.next();
    let rank = 0;
    return {
      firstBatch: row.done ? null : row.value.batch,
      async seek(id: number) {
        while (!row.done && row.value.raw_id < id) {
          const pause = maybeYield();
          if (pause) await pause;
          row = rows.next();
          rank++;
        }
        return !row.done && row.value.raw_id === id ? rank : null;
      },
      close: () => rows.return?.(),
    };
  };
  const phases = { prerequisite: phaseCursor('prerequisite'), dependent: phaseCursor('dependent') };
  let keyedFailures = 0;
  // The synchronous transaction helper cannot span a yield; the private
  // builder keeps these proof rows in one transaction while yielding to the watchdog.
  db.exec('BEGIN');
  try {
    const prerequisiteBatches = phases.dependent.firstBatch;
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
        const phase = fact.prerequisite ? 'prerequisite' : 'dependent';
        const exact: Occurrence = { source: fact.source, line: fact.line, col: fact.col, batch: fact.batch, phase, eligible: false };
        if (fact.phase !== phase || !fact.key || !fact.probes) return exact;
        const jsCall = language === 'typescript' || language === 'javascript';
        if (fact.language !== language || (jsCall && fact.reference_kind !== 'calls')) return exact;
        // Only edge-producing JS/TS calls need the bare-name restriction.
        if (jsCall && fact.outcome !== 'failed' &&
          (!/^[$A-Z_a-z][$\w]*$/.test(fact.reference_name) || fact.name_tail != null)) return exact;
        const python = language === 'python';
        if (fact.prerequisite
          ? !python || fact.reference_kind !== 'imports' || fact.outcome !== 'resolved'
          : python && fact.reference_kind !== 'calls') return exact;
        let owned = ownerCache.get(fact.source);
        if (owned === undefined) {
          owned = !!sourceOwned.get(fact.source, path);
          ownerCache.set(fact.source, owned);
        }
        if (!owned) return exact;
        const contacts = witnessedGroupContacts(fact.probes, language, fact.outcome === 'resolved');
        if (!contacts) return exact;
        const trace = JSON.parse(fact.probes) as [string, string][];
        const probes = trace.filter(([probe]) => {
          const [method] = JSON.parse(probe) as [string];
          // Plain JavaScript and Python prove the registry empty for every name.
          if ((language === 'javascript' || python) && (method === 'frameworkOrder' || method === 'frameworkClaim')) return false;
          // The replay gate admits only the built-in Go resolver without a
          // claimsReference hook. The witness compiler requires a false claim.
          if (language === 'go' && method === 'frameworkClaim') return false;
          return checkMethods.includes(method);
        });
        if (fact.outcome === 'failed') {
          const tail = fact.name_tail ?? referenceNameTail(fact.reference_name, fact.reference_kind);
          contacts.push(['node', fact.source]);
          if (!failures.get(path, fact.id, tail)) return exact;
          const keyedFailure = language === 'go' && fact.reference_kind === 'calls' &&
            fact.batch === 0 && isKeyedFailure(trace, path);
          return { ...exact, eligible: true, contacts, probes, failed: true, keyedFailure };
        }
        if (fact.outcome !== 'resolved') return exact;
        const admitted: number[] = [];
        for (const edge of edges.iterate(fact.id)) {
          if (edge.outcome !== 'inserted' || edge.exception || edge.competing || edge.source !== fact.source ||
            edge.phase !== phase || edge.batch !== fact.batch) return exact;
          if (fact.prerequisite ? edge.kind !== 'imports' : edge.kind !== 'calls' &&
            (jsCall || python || edge.kind !== 'references')) return exact;
          if (python && !targetExists.get(edge.target)) return exact;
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
      const closures = positionClosures(candidates);
      const runs = sourceClosedRuns(candidates, closures);
      if (!runs.length) continue;
      const contacts = new Map<string, { contact: GroupContact; ranges: RawRange[] }>();
      let closureIndex = 0;
      const checks = new Map<string, { digest: string; ranges: RawRange[] }>();
      const keys: string[] = [];
      const records: unknown[][] = [];
      const failureRanks: Array<[number, Buffer]> = [];
      for (const { first, last } of runs) {
        const firstRaw = facts[first].id;
        const lastRaw = facts[last].id;
        const prefix = Buffer.alloc((last - first + 2) * 4);
        let failed = 0;
        let edgeCount = 0;
        let firstEdge: number | null = null;
        let lastEdge: number | null = null;
        for (let i = first; i <= last; i++) {
          const pause = maybeYield();
          if (pause) await pause;
          const candidate = candidates[i]!;
          keys.push(facts[i].key);
          while (closures[closureIndex]!.last < i) closureIndex++;
          const closure = closures[closureIndex]!;
          const start = facts[closure.first].id;
          const end = facts[closure.last].id;
          for (const contact of candidate.contacts!) {
            const key = JSON.stringify(contact);
            let entry = contacts.get(key);
            if (!entry) contacts.set(key, entry = { contact, ranges: [] });
            appendClosure(entry.ranges, start, end);
          }
          for (const [probe, digest] of candidate.probes!) {
            let entry = checks.get(probe);
            if (!entry) checks.set(probe, entry = { digest, ranges: [] });
            if (entry.digest !== digest) continue file;
            if (probe.startsWith('["getGoPackageDir",')) appendClosure(entry.ranges, start, end);
          }
          if (candidate.failed) failed++;
          prefix.writeUInt32LE(failed, (i - first + 1) * 4);
          for (const edgeId of candidate.edges ?? []) {
            firstEdge ??= edgeId;
            if (lastEdge !== null && lastEdge >= edgeId) continue file;
            lastEdge = edgeId;
            edgeCount++;
          }
        }
        if (countRefs.get(firstRaw, lastRaw).count !== failed) continue file;
        if (firstEdge !== null && countEdges.get(firstEdge, lastEdge).count !== edgeCount) continue file;
        // Retained imports and calls use no resolver edge reads. Keep the
        // original batch evidence in each phase, even when its base shifts.
        const phase = candidates[first]!.phase!;
        const rank = await phases[phase].seek(firstRaw);
        if (rank === null) continue file;
        records.push([path, candidates[first]!.batch, last - first + 1, firstRaw, lastRaw, firstEdge, lastEdge, failed,
          first, prefixDependent[first], phase === 'dependent' ? prerequisiteBatches : null,
          phase === 'dependent' ? rank : null, phase, phase === 'prerequisite' ? rank : null]);
        if (failed !== 0 && failed !== last - first + 1) failureRanks.push([firstRaw, prefix]);
      }
      for (const record of records) putGroup.run(...record);
      for (const { first, last } of runs) {
        for (let i = first; i <= last; i++) if (candidates[i]!.keyedFailure) keyedFailures++;
      }
      for (const { contact: [kind, key], ranges } of contacts.values()) {
        putContact.run(kind, key, path);
        for (const { first, last } of ranges) putContactRange.run(kind, key, path, first, last);
      }
      for (const [first, prefix] of failureRanks) putFailureRank.run(first, prefix);
      for (const [probe, { digest, ranges }] of checks) {
        putCheck.run(path, probe, digest);
        for (const { first, last } of ranges) putCheckRange.run(path, probe, digest, first, last);
      }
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
    phases.prerequisite.close();
    phases.dependent.close();
  }
  // The schedule and range proofs describe the sealed raw stream. Invalidating
  // their marker after offline writes keeps a repaired base on the exact path.
  db.exec(`CREATE TABLE reference_group_schedule (version INTEGER PRIMARY KEY);
    INSERT INTO reference_group_schedule VALUES (1);
    ${['raw_unresolved_refs', 'raw_reference_file_counts', 'reference_group_contact_range',
      'reference_group_failure_rank', 'reference_group_check_range'].flatMap(table =>
      ['INSERT', 'DELETE', 'UPDATE'].map(op => `CREATE TRIGGER reference_schedule_${table}_${op.toLowerCase()}
        AFTER ${op} ON ${table} BEGIN DELETE FROM reference_group_schedule; END;`)).join('\n')}
    CREATE TRIGGER reference_schedule_group_edge_bounds
      AFTER UPDATE OF first_edge, last_edge, failed ON reference_group
      BEGIN DELETE FROM reference_group_schedule; END;
    CREATE INDEX raw_unresolved_refs_dependent ON raw_unresolved_refs(file_path, id)
      WHERE NOT (reference_kind IN (${PREREQUISITE_REFERENCES}));`);
  db.exec(`
    CREATE TABLE reference_producer_coverage (
      version INTEGER PRIMARY KEY, population INTEGER NOT NULL, covered INTEGER NOT NULL
    );
    INSERT INTO reference_producer_coverage
      SELECT 1, (SELECT count(*) FROM resolution_reference_producers),
        (SELECT coalesce(sum(population), 0) FROM reference_group);
    ${['reference_group', 'reference_witness', 'resolution_reference_producers',
      'resolution_producer_version', 'resolution_post_extract_refs', 'resolution_post_extract_removed'].flatMap(table =>
      ['INSERT', 'DELETE', 'UPDATE'].map(op => `CREATE TRIGGER reference_coverage_${table}_${op.toLowerCase()}
        AFTER ${op} ON ${table} BEGIN DELETE FROM reference_producer_coverage; END;`)).join('\n')}
  `);
  // One dependent batch whose base outcomes can be restored by ID without
  // reading its unaffected payloads or verifying per-producer witnesses.
  db.exec(`CREATE TABLE reference_keyed_failure_batch (
      version INTEGER PRIMARY KEY, population INTEGER NOT NULL, ordered_paths TEXT NOT NULL
    );
    ${['INSERT', 'DELETE', 'UPDATE'].map(op => `CREATE TRIGGER reference_keyed_failure_${op.toLowerCase()}
      AFTER ${op} ON unresolved_refs BEGIN DELETE FROM reference_keyed_failure_batch; END;`).join('\n')}`);
  if (keyedFailures > 0) db.prepare(`INSERT INTO reference_keyed_failure_batch
    WITH file_runs AS (
      SELECT file_path, min(id) AS first, max(id) AS last FROM raw_unresolved_refs GROUP BY file_path
    )
    SELECT 2, @population, (SELECT json_group_array(file_path ORDER BY first) FROM file_runs) WHERE
      (SELECT count(*) FROM raw_unresolved_refs) = @population AND
      (SELECT min(id) FROM raw_unresolved_refs) = 1 AND (SELECT max(id) FROM raw_unresolved_refs) = @population AND
      (SELECT sum(last - first + 1) FROM file_runs) = @population AND
      (SELECT count(*) FROM unresolved_refs) = @population AND
      EXISTS (SELECT 1 FROM reference_producer_coverage WHERE population = @population AND covered = @population) AND
      NOT EXISTS (SELECT 1 FROM resolution_post_extract_refs) AND
      NOT EXISTS (SELECT 1 FROM resolution_post_extract_removed)`).run({ population: keyedFailures });
  sealPhaseReferenceProof(db);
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
