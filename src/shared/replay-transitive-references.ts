import type { SqliteDatabase } from '../db/sqlite-adapter';
import { referenceNameTail } from '../db/reference-tail';
import { hasOverlayReferenceProof, overlayReferenceContacts } from './overlay-reference-dependencies';
import { PHASE_CHECK, PHASE_CONTACT, PHASE_PROOF, type PhaseContact } from './phase-reference-proof';
import type { PriorInputDiscovery } from './replay-affected-references';
import { PREREQUISITE_REFERENCES, type ReplayWork } from './replay-facts';
import type { ReplayGroupAdmission, ReplayReferenceGroup } from './replay-reference-groups';
import { EditShapeRefusal } from './edit-shape-exit';
import { REFERENCE_FIELDS, referenceFromRow, type ReplayReferenceFeed, type ReplayReferenceWrites } from './replay-references';
import { prepareResolutionEdgeCandidateLookup, type ReferencePhase } from './resolution-producers';

const OVERLAY_PROOF = 'overlay_phase_base_outcomes';
const MAX_CHANGED_OCCURRENCES = 128;

interface SelectedProducer {
  rawId: number;
  phase: ReferencePhase;
  outcome: 'resolved' | 'failed';
}

export interface TransitiveExecutionWork {
  result: 'used';
  directProducers: number[];
  edgeProducers: number[];
  edgeKeysVisited: number;
  edgePostingsVisited: number;
  directPostingsVisited: number;
  producerRowsVisited: number;
  edgeQueries: number;
  edgeRowsVisited: number;
}

export class UnprovedPhaseReplay extends EditShapeRefusal {}

interface PhaseInputs {
  discovery: PriorInputDiscovery | undefined;
  hasPrior: boolean;
  modified: readonly string[];
  added: readonly string[];
  sourcePaths: readonly string[];
  complete: boolean;
}

export interface TransitiveReplayPlan {
  prepare: (verify: (probe: string, digest: string) => boolean) => ReplayReferenceFeed | undefined;
  seal: () => void;
}

function hasTable(db: SqliteDatabase, schema: 'base' | 'prior_overlay', name: string): boolean {
  return db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

export function planTransitiveExecution(
  db: SqliteDatabase, work: ReplayWork, admission: ReplayGroupAdmission, writes: ReplayReferenceWrites,
  admit: (group: ReplayReferenceGroup) => void, input: PhaseInputs,
): TransitiveReplayPlan | undefined {
  if (!hasTable(db, 'base', PHASE_PROOF)) return undefined;
  const fallback = (reason: string) => { work.transitiveExecution = { result: 'fallback', reason }; };
  fallback('missing-phase-proof');
  const proof = db.prepare(`SELECT * FROM base.${PHASE_PROOF} WHERE version = 1`).get();
  if (!proof) return undefined;
  const counts = { prerequisite: proof.prerequisites as number, dependent: proof.dependents as number };
  const failures = { prerequisite: proof.prerequisite_failures as number, dependent: proof.dependent_failures as number };
  if (Object.values(counts).some(n => !Number.isSafeInteger(n) || n < 1 || n > 5000) ||
      Object.values(failures).some(n => !Number.isSafeInteger(n) || n < 0) ||
      failures.prerequisite > counts.prerequisite || failures.dependent > counts.dependent) return undefined;
  const total = counts.prerequisite + counts.dependent;
  const order: unknown = JSON.parse(proof.ordered_paths);
  if (!Array.isArray(order) || order.length < 1 || order.some(file => typeof file !== 'string')) return undefined;
  const provenPaths = new Set(order);
  const scanned = input.sourcePaths.filter(file => provenPaths.has(file));
  fallback('changed-phase-inputs');
  if (!input.complete || !input.discovery || scanned.length !== order.length || scanned.some((file, i) => file !== order[i])) return undefined;
  const changedFiles = new Set([...input.modified, ...input.added]);
  if (input.discovery.paths.some(file => !changedFiles.has(file)) ||
      input.modified.some(file => !input.discovery!.paths.includes(file))) return undefined;
  if (db.prepare(`SELECT 1 FROM main.raw_edges WHERE kind IN ('extends', 'implements') LIMIT 1`).get()) return undefined;
  if (input.hasPrior && (!hasOverlayReferenceProof(db, 'prior_overlay') || !hasTable(db, 'prior_overlay', OVERLAY_PROOF) ||
      !db.prepare(`SELECT 1 FROM prior_overlay.${OVERLAY_PROOF} WHERE version = 1`).get())) {
    fallback('missing-prior-phase-proof');
    return undefined;
  }
  const fields = `id, file_path, reference_kind IN (${PREREQUISITE_REFERENCES}) AS prerequisite`;
  const localRows = db.prepare(`SELECT ${fields} FROM main.raw_unresolved_refs ORDER BY id LIMIT ?`).all(MAX_CHANGED_OCCURRENCES + 1);
  if (localRows.length > MAX_CHANGED_OCCURRENCES) return undefined;
  const localByPath = new Map<string, typeof localRows>();
  for (const row of localRows) {
    const existing = localByPath.get(row.file_path);
    if (existing) existing.push(row);
    else localByPath.set(row.file_path, [row]);
  }
  const localSlots = new Map<number, number>();
  const baseSlots = db.prepare(`SELECT ${fields} FROM base.raw_unresolved_refs INDEXED BY raw_unresolved_refs_file
    WHERE file_path = ? ORDER BY id LIMIT ?`);
  for (const path of input.modified) {
    const before = baseSlots.all(path, MAX_CHANGED_OCCURRENCES + 1);
    const after = localByPath.get(path) ?? [];
    if (before.length !== after.length || before.some((row, i) => row.prerequisite !== after[i]!.prerequisite)) return undefined;
    for (const [i, row] of before.entries()) localSlots.set(row.id, after[i]!.id);
    localByPath.delete(path);
  }
  if (localByPath.size) return undefined;

  const stats: TransitiveExecutionWork = { result: 'used', directProducers: [], edgeProducers: [], edgeKeysVisited: 0,
    edgePostingsVisited: 0, directPostingsVisited: 0, producerRowsVisited: 0, edgeQueries: 0, edgeRowsVisited: 0 };
  const postings = db.prepare(`SELECT raw_id FROM base.${PHASE_CONTACT}
    INDEXED BY sqlite_autoindex_${PHASE_CONTACT}_1 WHERE kind = ? AND key = ?`);
  const readProducer = db.prepare('SELECT raw_id AS rawId, phase, outcome FROM base.resolution_reference_producers WHERE raw_id = ?');
  const findCompetitors = prepareResolutionEdgeCandidateLookup(db);
  if (!findCompetitors) return undefined;
  const checks = db.prepare(`SELECT probe, digest FROM base.${PHASE_CHECK} LIMIT 129`).all();
  if (checks.length > 128) return undefined;
  const selected = new Map<number, SelectedProducer>();
  const select = (rawId: number) => {
    if (selected.has(rawId)) return false;
    const producer = readProducer.get(rawId) as SelectedProducer | undefined;
    stats.producerRowsVisited++;
    if (!producer) throw new UnprovedPhaseReplay('missing-phase-producer');
    selected.set(rawId, producer);
    return true;
  };
  const seek = (contacts: Iterable<PhaseContact>, edge: boolean) => {
    for (const contact of contacts) {
      for (const { raw_id } of postings.iterate(...contact)) {
        if (edge) stats.edgePostingsVisited++;
        else stats.directPostingsVisited++;
        if (select(raw_id) && edge) stats.edgeProducers.push(raw_id);
      }
    }
  };
  for (const rawId of localSlots.keys()) select(rawId);
  seek(overlayReferenceContacts(db, input.discovery.paths, input.hasPrior), false);
  stats.directProducers = [...selected.keys()].sort((a, b) => a - b);

  const seekEdgeEnd = (order: 'ASC' | 'DESC') => db.prepare(`SELECT raw_id, edge_id
    FROM base.resolution_edge_admission INDEXED BY resolution_admission_phase_input
    WHERE phase = ? AND raw_id > ? AND raw_id < ? ORDER BY raw_id ${order}, attempt ${order} LIMIT 1`);
  const firstEdge = seekEdgeEnd('ASC');
  const lastEdge = seekEdgeEnd('DESC');
  const oldExtends = db.prepare(`SELECT e.source FROM base.resolution_edge_admission a INDEXED BY resolution_admission_reference
    CROSS JOIN base.edges e ON e.id = a.edge_id WHERE a.raw_id = ? AND e.kind = 'extends'`);
  const extendsFor = (source: 'base.edges' | 'edges') => db.prepare(`SELECT target FROM ${source}
    WHERE source = ? AND kind = 'extends' ORDER BY target, line, col`);
  const baseExtends = extendsFor('base.edges');
  const liveExtends = extendsFor('edges');
  const byBaseSlot = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs WHERE rowid = ?`);
  const byLocalSlot = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM main.raw_unresolved_refs WHERE id = ?`);
  const put = db.prepare(`INSERT INTO main.unresolved_refs (id, ${REFERENCE_FIELDS}, status, name_tail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const baseFailure = db.prepare('SELECT name_tail FROM base.unresolved_refs WHERE id = ?');
  const hasName = db.prepare('SELECT 1 FROM nodes WHERE name = ? LIMIT 1');
  const readEdges = (statement: typeof firstEdge, ...args: Parameters<typeof firstEdge.get>) => {
    stats.edgeQueries++;
    const row = statement.get(...args);
    if (row) stats.edgeRowsVisited++;
    return row;
  };
  const edgeSources = new Set<string>();
  const opened = new Set<ReferencePhase>();
  const payloads = new Map<number, ReturnType<typeof byBaseSlot.get>>();
  const readWindow: NonNullable<ReplayReferenceFeed['readWindow']> = (after, limit, prerequisites) => {
    const phase = prerequisites ? 'prerequisite' : 'dependent';
    if (after > 0) return { rows: [], groups: [], population: 0, cursor: after };
    if (counts[phase] > limit || opened.has(phase)) throw new UnprovedPhaseReplay('changed-phase-window');
    opened.add(phase);
    const exact = [...selected.values()].filter(row => row.phase === phase).sort((a, b) => a.rawId - b.rawId);
    const groups: ReplayReferenceGroup[] = [];
    let start = 0;
    for (const end of [...exact.map(row => row.rawId), total + 1]) {
      const first = readEdges(firstEdge, phase, start, end);
      if (first) {
        const last = readEdges(lastEdge, phase, start, end)!;
        groups.push({ phase, batch: prerequisites ? 0 : 1, phaseStart: 0,
          first: first.raw_id, last: last.raw_id, rawStart: first.raw_id, rawEnd: last.raw_id,
          edgeStart: first.edge_id, edgeEnd: last.edge_id, failed: 0, population: 0 });
      }
      start = end;
    }
    if (!admission.prepare(groups)) throw new UnprovedPhaseReplay('overlapping-phase-edges');
    const failed = failures[phase] - exact.filter(row => row.outcome === 'failed').length;
    const rows = exact.map(({ rawId }) => {
      const local = localSlots.get(rawId);
      const raw = local === undefined ? byBaseSlot.get(rawId) : byLocalSlot.get(local);
      if (!raw) throw new UnprovedPhaseReplay('missing-phase-payload');
      work.rawReferencesVisited++;
      payloads.set(rawId, raw);
      return referenceFromRow({ ...raw, id: rawId });
    });
    work.groupReferencesAdmitted += counts[phase] - rows.length;
    return { rows, groups, population: counts[phase], cursor: total,
      retained: { failed, resolved: counts[phase] - rows.length - failed } };
  };
  return {
    prepare(verify) {
      if (!checks.every(({ probe, digest }) => verify(probe, digest))) {
        fallback('phase-scope-changed');
        return undefined;
      }
      work.rawReferencePopulation = total;
      work.transitiveExecution = stats;
      db.prepare(`INSERT INTO main.sqlite_sequence (name, seq) SELECT 'unresolved_refs', ?
        WHERE NOT EXISTS (SELECT 1 FROM main.sqlite_sequence WHERE name = 'unresolved_refs')`).run(total);
      db.prepare(`UPDATE main.sqlite_sequence SET seq = max(seq, ?) WHERE name = 'unresolved_refs'`).run(total);
      return {
        total, writes, admit, readWindow, read: (after, limit, prerequisites) => readWindow(after, limit, prerequisites).rows,
        hasNodeName: name => hasName.get(name) !== undefined,
        phaseBarrier: {
          beforeLink(phase, edges) {
            for (const edge of edges) {
              stats.edgeQueries++;
              const attempts = findCompetitors(edge);
              stats.edgeRowsVisited += attempts.length;
              if (attempts.some(attempt => attempt.rawId === null || !selected.has(attempt.rawId))) {
                throw new UnprovedPhaseReplay('unselected-edge-competitor');
              }
              if (edge.kind === 'implements' || edge.kind === 'extends' && phase === 'dependent') {
                throw new UnprovedPhaseReplay('unexpected-phase-edge');
              }
              if (edge.kind === 'extends') edgeSources.add(edge.source);
            }
            if (phase !== 'prerequisite') return;
            for (const producer of selected.values()) {
              if (producer.phase !== phase) continue;
              stats.edgeQueries++;
              for (const { source } of oldExtends.iterate(producer.rawId)) {
                stats.edgeRowsVisited++;
                edgeSources.add(source);
              }
            }
          },
          afterLink(phase) {
            if (phase === 'prerequisite') {
              const contacts: PhaseContact[] = [];
              for (const id of edgeSources) {
                stats.edgeQueries += 2;
                const before = baseExtends.all(id).map(row => row.target);
                const after = liveExtends.all(id).map(row => row.target);
                stats.edgeRowsVisited += before.length + after.length;
                if (before.length !== after.length || before.some((target, i) => target !== after[i])) contacts.push(['extends', id]);
              }
              stats.edgeKeysVisited = contacts.length;
              seek(contacts, true);
              return;
            }
            // Linked references in this scope read nodes and edges only. Synthesis
            // sees the full parked set once both batches have been admitted.
            const ranges = [];
            let first = 1;
            for (const last of [...selected.keys()].sort((a, b) => a - b)) {
              if (first < last) ranges.push({ first, last: last - 1 });
              first = last + 1;
            }
            if (first <= total) ranges.push({ first, last: total });
            admission.retainFailureRanges(ranges);
          },
        },
        persist(unresolved, deferred) {
          return db.transaction(() => {
            let inserted = 0;
            for (const ref of unresolved) {
              const id = ref.rowId!;
              const raw = payloads.get(id);
              if (!raw || deferred.has(id)) throw new UnprovedPhaseReplay('unproved-deferred-outcome');
              const tail = ref.nameTail ?? referenceNameTail(ref.referenceName, ref.referenceKind);
              if (!localSlots.has(id) && baseFailure.get(id)?.name_tail === tail && admission.retainReference(id, id)) {
                writes.retainedFailed++;
              } else {
                inserted += put.run(id, raw.from_node_id, raw.reference_name, raw.reference_kind, raw.line,
                  raw.col, raw.candidates, raw.file_path, raw.language, 'failed', tail).changes;
              }
            }
            writes.inserted += inserted;
            return inserted;
          })();
        },
      };
    },
    seal() {
      // Until replacement receipts also carry phase outputs, only an overlay
      // with base-equivalent outcomes may be the predecessor of this feed.
      if (selected.size !== 0) return;
      db.exec(`CREATE TABLE main.${OVERLAY_PROOF} (version INTEGER PRIMARY KEY);
        INSERT INTO main.${OVERLAY_PROOF} VALUES (1);`);
    },
  };
}
