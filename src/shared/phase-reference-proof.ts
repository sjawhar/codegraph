import type { SqliteDatabase } from '../db/sqlite-adapter';
import { PREREQUISITE_REFERENCES } from './replay-facts';
import { fingerprintReferenceProbe, FRAMEWORK_NOOP_VERSION } from './reference-witnesses';

export const PHASE_PROOF = 'reference_phase_proof';
export const PHASE_CONTACT = 'reference_phase_contact';
export const PHASE_CHECK = 'reference_phase_check';
const MAX_SCOPE_CHECKS = 128;
const TRUE = fingerprintReferenceProbe(true);
const FALSE = fingerprintReferenceProbe(false);
const EMPTY = fingerprintReferenceProbe([]);
const NONE = fingerprintReferenceProbe(null);

export type PhaseContact = readonly [kind: string, key: string];

function relative(file: unknown): file is string {
  return typeof file === 'string' && !file.includes('\\') && !file.includes('\0') &&
    file.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function compileTrace(serialized: string, indexedFile: (file: string) => boolean) {
  const contacts: PhaseContact[] = [];
  const checks: PhaseContact[] = [];
  let plain = false;
  let noFrameworks = false;
  let noClassView = false;
  for (const [probe, digest] of JSON.parse(serialized) as [string, string][]) {
    const [method, args] = JSON.parse(probe) as [string, unknown[]];
    const first = args[0];
    switch (method) {
      case 'classExpressionView':
        if (args.length || digest !== FALSE) return undefined;
        noClassView = true;
        break;
      case 'plainTypeScriptScope':
        if (args.length || digest !== TRUE) return undefined;
        plain = true;
        break;
      case 'frameworkNoopOrder':
        if (args.length !== 1 || first !== FRAMEWORK_NOOP_VERSION || digest !== TRUE) return undefined;
        noFrameworks = true;
        checks.push([probe, digest]);
        break;
      case 'frameworkOrder':
        if (first !== 'typescript' || digest !== EMPTY) return undefined;
        break;
      case 'frameworkClaim':
        if (first !== 'typescript' || digest !== FALSE) return undefined;
        break;
      case 'getProjectRoot':
        // Relative TypeScript imports use the root to normalize paths. Their
        // file probes carry project-relative keys, including negative results.
        if (args.length) return undefined;
        break;
      case 'isOutOfRepoImport':
        if (typeof first !== 'string' || !first.startsWith('.') || args[2] !== 'typescript' || digest !== FALSE) return undefined;
        break;
      case 'ambientInputs':
      case 'getWorkspacePackages':
        if (args.length || (method === 'getWorkspacePackages' && digest !== NONE)) return undefined;
        checks.push([probe, digest]);
        break;
      case 'fileExists':
        if (!relative(first) || args.length !== 1) return undefined;
        // Unindexed negative probes can change outside the discovery snapshot.
        checks.push([probe, digest]);
        break;
      case 'getFileLines':
      case 'readFile':
      case 'getImportMappings':
      case 'getReExports':
      case 'scanFile':
      case 'fileContains':
        if (!relative(first) || !indexedFile(first)) return undefined;
        contacts.push(['source', first]);
        break;
      case 'isIndexedFile':
      case 'getNodesInFile':
      case 'getNodesInFileNamed':
      case 'getExportedNodesInFile':
      case 'fileHasExportedNode':
        if (!relative(first)) return undefined;
        contacts.push(['graph-file', first]);
        break;
      case 'knownName':
      case 'isAbsentName':
      case 'getNodesByName':
        if (typeof first !== 'string') return undefined;
        contacts.push(['name', first]);
        break;
      case 'getMethodMatches':
        if (typeof args[1] !== 'string') return undefined;
        contacts.push(['name', args[1]]);
        break;
      case 'getNodesByQualifiedName':
        if (typeof first !== 'string') return undefined;
        contacts.push(['qualified', first]);
        break;
      case 'nodeById':
      case 'getNodeById':
      case 'ambientTarget':
        if (typeof first !== 'string') return undefined;
        contacts.push(['node', first]);
        break;
      case 'getSuperclassNodes':
        if (typeof first !== 'string' || args.length !== 1) return undefined;
        contacts.push(['extends', first]);
        break;
      default:
        return undefined;
    }
  }
  return plain && noFrameworks && noClassView ? { contacts, checks } : undefined;
}

/** Build a certificate only when both batches have complete keyed observations. */
export function sealPhaseReferenceProof(db: SqliteDatabase): void {
  const population = db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM raw_unresolved_refs LIMIT 10001)`).get().n;
  if (population < 2 || population > 10_000 || db.prepare(`SELECT 1 FROM raw_unresolved_refs WHERE language != 'typescript' LIMIT 1`).get()) return;
  if (db.prepare(`SELECT 1 FROM resolution_post_extract_refs UNION ALL SELECT 1 FROM resolution_post_extract_removed
      UNION ALL SELECT 1 FROM temp.before_edges WHERE kind IN ('extends', 'implements') LIMIT 1`).get()) return;
  const inputs = db.prepare(`SELECT r.id, r.file_path, r.from_node_id,
      r.reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite, p.phase, p.batch, p.outcome, w.probes
    FROM raw_unresolved_refs r LEFT JOIN resolution_reference_producers p ON p.raw_id = r.id
    LEFT JOIN temp.reference_group_occurrence o ON o.raw_id = r.id
    LEFT JOIN reference_witness w ON w.key = o.key ORDER BY r.id`);
  const edges = db.prepare(`SELECT a.outcome, a.uses_final_edge, a.edge_id, e.source, e.target, e.kind
    FROM resolution_edge_admission a LEFT JOIN edges e ON e.id = a.edge_id
    WHERE a.raw_id = ? ORDER BY a.attempt`);
  const superclassTargets = db.prepare(`SELECT target FROM edges INDEXED BY idx_edges_source_kind
    WHERE source = ? AND kind = 'extends'`);
  const superclasses = new Map<string, string[]>();
  const matchesFailure = db.prepare(`SELECT 1 FROM unresolved_refs b JOIN raw_unresolved_refs r
    ON r.file_path = ? AND r.id = b.id WHERE b.id = ? AND b.status = 'failed'
    AND b.from_node_id IS r.from_node_id AND b.reference_name IS r.reference_name AND b.reference_kind IS r.reference_kind
    AND b.line IS r.line AND b.col IS r.col AND b.candidates IS r.candidates AND b.file_path IS r.file_path AND b.language IS r.language`);
  const file = db.prepare('SELECT 1 FROM files WHERE path = ?');
  const fileMemo = new Map<string, boolean>();
  const indexedFile = (name: string) => {
    let indexed = fileMemo.get(name);
    if (indexed === undefined) { indexed = file.get(name) !== undefined; fileMemo.set(name, indexed); }
    return indexed;
  };
  const counts = [0, 0];
  const failures = [0, 0];
  const lastEdges: Array<number | undefined> = [undefined, undefined];
  const paths = new Set<string>();
  const checks = new Map<string, string>();
  const entries: Array<{ id: number; contacts: PhaseContact[] }> = [];
  for (const row of inputs.iterate()) {
    const phase = row.prerequisite ? 0 : 1;
    if (row.id !== entries.length + 1 || row.batch !== phase || row.phase !== (phase === 0 ? 'prerequisite' : 'dependent') ||
        typeof row.probes !== 'string' || (row.outcome !== 'resolved' && row.outcome !== 'failed')) return;
    const trace = compileTrace(row.probes, indexedFile);
    if (!trace || (phase === 0 && trace.contacts.some(([kind]) => kind === 'extends'))) return;
    const attempts = edges.all(row.id);
    if (row.outcome === 'failed') {
      if (attempts.length || !matchesFailure.get(row.file_path, row.id)) return;
      failures[phase]!++;
    }
    trace.contacts.push(['node', row.from_node_id]);
    // A memoized getSuperclassNodes can return nodes without observing a
    // separate nodeById for each one. Seal those node dependencies here.
    for (const [kind, source] of [...trace.contacts]) {
      if (kind !== 'extends') continue;
      let targets = superclasses.get(source);
      if (targets === undefined) {
        targets = superclassTargets.all(source).map(row => row.target);
        superclasses.set(source, targets);
      }
      for (const target of targets) trace.contacts.push(['node', target]);
    }
    for (const attempt of attempts) {
      if (attempt.outcome !== 'inserted' || !attempt.uses_final_edge || attempt.source !== row.from_node_id ||
          (phase === 1 && (attempt.kind === 'extends' || attempt.kind === 'implements')) ||
          (lastEdges[phase] !== undefined && attempt.edge_id !== lastEdges[phase]! + 1)) return;
      lastEdges[phase] = attempt.edge_id;
      trace.contacts.push(['node', attempt.target]);
    }
    for (const [probe, digest] of trace.checks) {
      const prior = checks.get(probe);
      if (prior !== undefined && prior !== digest) return;
      checks.set(probe, digest);
    }
    if (checks.size > MAX_SCOPE_CHECKS) return;
    paths.add(row.file_path);
    counts[phase]!++;
    entries.push({ id: row.id, contacts: trace.contacts });
  }
  if (counts.some(count => count < 1 || count > 5000) ||
      db.prepare('SELECT count(*) AS n FROM unresolved_refs').get().n !== failures[0]! + failures[1]! ||
      db.prepare(`SELECT 1 FROM edges e WHERE e.kind IN ('extends', 'implements') AND NOT EXISTS (
        SELECT 1 FROM resolution_edge_admission a INDEXED BY resolution_admission_edge
        WHERE a.edge_id = e.id AND a.uses_final_edge = 1 AND a.phase = 'prerequisite') LIMIT 1`).get()) return;
  db.transaction(() => {
    db.exec(`CREATE TABLE ${PHASE_PROOF} (version INTEGER PRIMARY KEY, prerequisites INTEGER NOT NULL,
      dependents INTEGER NOT NULL, prerequisite_failures INTEGER NOT NULL, dependent_failures INTEGER NOT NULL,
      ordered_paths TEXT NOT NULL);
      CREATE TABLE ${PHASE_CONTACT} (kind TEXT NOT NULL, key TEXT NOT NULL, raw_id INTEGER NOT NULL,
        PRIMARY KEY (kind, key, raw_id)) WITHOUT ROWID;
      CREATE TABLE ${PHASE_CHECK} (probe TEXT PRIMARY KEY, digest TEXT NOT NULL) WITHOUT ROWID;
      CREATE INDEX resolution_admission_phase_input ON resolution_edge_admission(phase, raw_id, attempt);
      ${['files', 'nodes', 'edges', 'raw_unresolved_refs', 'unresolved_refs', 'resolution_reference_producers',
        'resolution_edge_admission', 'resolution_edge_exceptions', 'resolution_post_extract_refs',
        'resolution_post_extract_removed', 'reference_witness', PHASE_CONTACT, PHASE_CHECK].flatMap(table => ['INSERT', 'DELETE', 'UPDATE'].map(op =>
        `CREATE TRIGGER phase_proof_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
          BEGIN DELETE FROM ${PHASE_PROOF}; END;`)).join('\n')}`);
    const putContact = db.prepare(`INSERT OR IGNORE INTO ${PHASE_CONTACT} VALUES (?, ?, ?)`);
    for (const { id, contacts } of entries) for (const [kind, key] of contacts) putContact.run(kind, key, id);
    const putCheck = db.prepare(`INSERT INTO ${PHASE_CHECK} VALUES (?, ?)`);
    for (const [probe, digest] of checks) putCheck.run(probe, digest);
    db.prepare(`INSERT INTO ${PHASE_PROOF} VALUES (1, ?, ?, ?, ?, ?)`).run(...counts, ...failures, JSON.stringify([...paths]));
  })();
}
