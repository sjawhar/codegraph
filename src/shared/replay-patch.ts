import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { QueryBuilder } from '../db/queries';
import { createDatabase, registerReplayFunction, type SqliteDatabase } from '../db/sqlite-adapter';
import { ExtractionOrchestrator } from '../extraction';
import { kernelRoutes } from '../extraction/kernel';
import { readBoundedSourceSync } from '../file-limits';
import { ReferenceResolver } from '../resolution';
import { replayInput } from '../resolution/input-reader';
import type { Edge } from '../types';
import { safeJsonParse } from '../utils';
import { attachBase } from './attachment';
import { GO_EDGE_RECEIPT } from './go-affected-edge-receipts';
import {
  GO_BATCH, GO_PATCH_PROOF, hasPlainGoPath, inheritedGoOrder, patchBaseFileIdentity, patchInputDigest, plainGoPackage, type GoPatchProof,
} from './go-overlay-patch-proof';
import { OverlayReferenceCapture } from './overlay-reference-dependencies';
import { ReferenceWitnesses } from './reference-witnesses';
import { admitSourceReads, type OverlayReplay, type ReplayOverlayOptions } from './replay';
import { planAffectedExecution } from './replay-affected-references';
import { attachPriorOverlay, EXTRACTION_RECEIPT, replayExtractionSelection } from './replay-extraction';
import { createReplayWork } from './replay-facts';
import { observePatchedPhases } from './replay-patch-phases';
import { requireProvenPriorReceipts } from './replay-predecessor-proof';
import { IncompatibleOrDamaged } from './replay-refusals';
import {
  PATCH_EDGE_FIELDS, PatchRows, patchProvider, patchWork, requirePatch, UnprovedOverlayPatch, validatePatch,
  type PatchExtractionReceipt, type PatchedCall, type SparsePublicationWork,
} from './replay-patch-storage';
import { REFERENCE_FIELDS, referenceFromRow, type ReplayReferenceFeed, type ReplayReferenceWrites } from './replay-references';
import { authorizedSourceScan, type InputFile } from './snapshot';
import { inputOperationKey, ReplayInputChecks } from './witnesses';
import { SHARED_FRAMEWORK_DETECTION_KEY, type DetectionPart, type SharedDetectionRecord } from './framework-detection';

export { sealGoOverlayPatchProof } from './go-overlay-patch-proof';
export type { SparsePublicationWork } from './replay-patch-storage';

export interface PatchPublication {
  kind: 'patched';
  apply?(db: SqliteDatabase): void;
  validate(db: SqliteDatabase): void;
  discardSnapshots(): void;
  work: SparsePublicationWork;
}

class PatchedGoQueries extends QueryBuilder {
  constructor(db: SqliteDatabase, private readonly verifiedPaths: readonly string[], private readonly work: SparsePublicationWork) {
    super(db);
  }

  override getAllFilePaths(): string[] {
    this.work.source.filePathVisits += this.verifiedPaths.length;
    return [...this.verifiedPaths];
  }
}

type PatchAttempt = { replay: OverlayReplay } | { fallback: string };
const BATCH_SIZE = 5000;

type ProducerRow = { id: number; target_node_id: string; carry_checks: string };
type CallRow = { id: number; source: string; target: string; kind: string; line: number; col: number };

export async function tryPatchOverlay(options: ReplayOverlayOptions): Promise<PatchAttempt | undefined> {
  const { previousOverlayPath, discovery, checkoutRoot, verificationInputs, workArea, baseDbPath } = options;
  if (options.forceExactReplay || !previousOverlayPath || !discovery || !options.onlyAddedInputs ||
      options.changed.length || options.deleted.length || discovery.paths.length !== 2 ||
      !options.reuseSourceScan) return undefined;
  const scan = authorizedSourceScan(checkoutRoot, verificationInputs);
  if (!scan || !discovery.paths.every(hasPlainGoPath) || scan.paths.some(file => !hasPlainGoPath(file))) return undefined;
  const [newPath] = discovery.paths.filter(file => options.added.includes(file));
  const [oldPath] = discovery.paths.filter(file => !scan.paths.includes(file));
  if (!newPath || !oldPath || newPath === oldPath || !scan.paths.includes(newPath)) return undefined;
  const stat = fs.lstatSync(previousOverlayPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size || ['-wal', '-shm', '-journal'].some(suffix =>
    fs.lstatSync(previousOverlayPath + suffix, { throwIfNoEntry: false }))) return { fallback: 'unsealed-donor' };

  const directory = fs.mkdtempSync(path.join(workArea, '.patch-'));
  const stageDbPath = path.join(directory, 'stage.db');
  const extractedPath = path.join(directory, 'extracted.db');
  let db: SqliteDatabase | undefined;
  let observation: ReturnType<typeof observePatchedPhases> | undefined;
  let accepted = false;
  try {
    fs.copyFileSync(previousOverlayPath, stageDbPath, fs.constants.COPYFILE_EXCL);
    db = createDatabase(stageDbPath).db;
    db.pragma('foreign_keys = OFF');
    attachBase(db, baseDbPath);
    attachPriorOverlay(db, previousOverlayPath);
    // The donor's dependency receipts, seal guards and K1, as every route
    // that keeps prior rows proves them. A donor without dependency coverage
    // is decided by its own Go patch receipt below.
    requireProvenPriorReceipts(db, 'prior_overlay', { inPlace: false, sourcePaths: scan.paths });
    const publicationWork = patchWork(stat.size);
    const rows = new PatchRows(db, publicationWork);
    observation = observePatchedPhases(db, stageDbPath, extractedPath);
    requirePatch(rows.one('sqlite_schema', 'SELECT 1 FROM prior_overlay.sqlite_schema WHERE name = ?', GO_PATCH_PROOF),
      'missing-donor-proof');
    const sealed = rows.one<{ proof: string }>(GO_PATCH_PROOF, `SELECT proof FROM prior_overlay.${GO_PATCH_PROOF} WHERE version = 1`);
    const proof = sealed && safeJsonParse<GoPatchProof | undefined>(sealed.proof, undefined);
    requirePatch(proof && typeof proof.inputDigest === 'string' && typeof proof.packageName === 'string' &&
      Array.isArray(proof.witnesses) && Array.isArray(proof.checks), 'missing-donor-proof');
    requirePatch(proof.baseFile === patchBaseFileIdentity(baseDbPath), 'changed-base-file');
    requirePatch(proof.inheritedOrder === inheritedGoOrder(scan.paths, options.added), 'changed-inherited-source-order');
    const batch = rows.one<{ replacements: number }>(GO_BATCH, `SELECT replacements FROM prior_overlay.${GO_BATCH} WHERE version = 1`);
    requirePatch(batch && Number.isSafeInteger(batch.replacements) && batch.replacements > 0, 'missing-overlay-batch-proof');
    const old = rows.one<PatchExtractionReceipt>(EXTRACTION_RECEIPT, `SELECT * FROM prior_overlay.${EXTRACTION_RECEIPT} WHERE path = ?`, oldPath);
    requirePatch(typeof old?.digest === 'string', 'missing-extraction-proof');
    const current = new Map(verificationInputs);
    requirePatch(!current.has(oldPath) && current.has(newPath), 'incomplete-prior-inputs');
    const predecessor: InputFile[] = [...verificationInputs.filter(([input]) => input !== newPath), [oldPath, old.digest]];
    predecessor.sort(([left], [right]) => left < right ? -1 : Number(left !== right));
    publicationWork.source.predecessorInputs = predecessor.length;
    requirePatch(patchInputDigest(predecessor) === proof.inputDigest, 'incomplete-prior-inputs');
    const absolute = path.join(checkoutRoot, newPath);
    requirePatch(fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile(), 'unproved-provider-file');
    const { bytes, stats } = readBoundedSourceSync(absolute);
    const admit = admitSourceReads(checkoutRoot, verificationInputs);
    const verify: typeof admit = (file, source, indexed, size) => {
      const verified = admit(file, source, indexed, size);
      if (verified) {
        publicationWork.source.verifiedReads++;
        publicationWork.source.verifiedBytes += source?.length ?? 0;
      }
      return verified;
    };
    verify(newPath, bytes, true, stats.size);
    requirePatch(bytes && plainGoPackage(bytes) === proof.packageName, 'unproved-derived-output');
    requirePatch(current.get(newPath) === old.digest, 'changed-provider-body');

    const checks = new ReplayInputChecks(checkoutRoot, verify);
    const extracted = DatabaseConnection.initialize(extractedPath);
    let readError: unknown;
    let extractionDetection: DetectionPart | null = null;
    try {
      const extractedDb = extracted.getDb();
      const orchestrator = new ExtractionOrchestrator(checkoutRoot, new QueryBuilder(extractedDb), checks);
      const extraction = replayExtractionSelection(extractedDb, new Set([newPath]), current, (file, language) =>
        JSON.stringify([language, orchestrator.extractionSignature(file, language), kernelRoutes(language),
          process.env.CODEGRAPH_KERNEL_PATH ?? null]));
      const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined, {
        ...extraction,
        sourceScan: scan,
        selectFiles: () => [newPath],
        verifyRead: (file, source, sourceStats) => {
          try { verify(file, source, true, sourceStats.size); }
          catch (error) { readError ??= error; throw error; }
        },
        onParse: options.onParse,
      });
      if (readError !== undefined) throw readError;
      requirePatch(result.success && result.filesIndexed === 1 && result.filesErrored === 0, 'unproved-extraction');
      extractionDetection = orchestrator.getDetectionRecord();
      orchestrator.finishGitIndexState(orchestrator.beginGitIndexState(true), true);
      requirePatch(extractedDb.prepare('PRAGMA main.journal_mode = DELETE').get().journal_mode === 'delete', 'unsealed-extraction');
    } finally { extracted.close(); }
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const provider = patchProvider(rows, oldPath, newPath, old);
    const gitState = rows.all('project_metadata', `SELECT key, value, updated_at FROM extracted.project_metadata
      WHERE key IN ('indexed_at_commit', 'indexed_dirty_paths', 'indexed_sparse_checkout')`);
    requirePatch(gitState.length === 3, 'unproved-git-state');
    for (const row of gitState) {
      const written = rows.run('project_metadata', 'INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)',
        row.key, row.value, row.updated_at);
      rows.count('project_metadata', 'copied', written);
    }
    requirePatch(!rows.one(GO_BATCH, `SELECT version FROM main.${GO_BATCH} WHERE version = 1`) &&
      !rows.one(GO_PATCH_PROOF, `SELECT version FROM main.${GO_PATCH_PROOF} WHERE version = 1`), 'missing-proof-invalidation');
    rows.count(GO_BATCH, 'written', 1);
    rows.count(GO_PATCH_PROOF, 'written', 1);
    rows.count('nodes_fts', 'written', provider.oldIds.length + provider.newIds.length);
    db.exec('DETACH DATABASE extracted');

    const work = createReplayWork(true, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    const affected = planAffectedExecution(db, work, discovery, true, true, BATCH_SIZE, scan.paths, false);
    rows.count('overlay_reference_posting', 'read', work.overlayAffectedReferences?.postingsVisited ?? 0);
    rows.count('reference_group_contact_range', 'read', work.affectedReferences?.postingsVisited ?? 0);
    const examinedBaseProducers = work.affectedReferences?.producers ?? 0;
    rows.count('raw_unresolved_refs', 'read', examinedBaseProducers);
    rows.count('resolution_reference_producers', 'read', examinedBaseProducers);
    rows.count('overlay_reference_producers', 'read', work.overlayAffectedReferences?.postingsVisited ?? 0);
    requirePatch(affected?.selected.length === 1, 'unproved-affected-producers');
    const { path: caller, rawId } = affected.selected[0]!;
    const reference = rows.one('raw_unresolved_refs', `SELECT id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs
      INDEXED BY raw_unresolved_refs_file WHERE file_path = ? AND id = ?`, caller, rawId);
    requirePatch(reference?.reference_kind === 'calls' && reference.language === 'go', 'missing-source-occurrence');
    const priorProducer = rows.one<ProducerRow>('overlay_reference_producers', `SELECT id, target_node_id, carry_checks
      FROM prior_overlay.overlay_reference_producers WHERE base_raw_id = ?`, rawId);
    const receipt = rows.one(GO_EDGE_RECEIPT, `SELECT edge_id FROM prior_overlay.${GO_EDGE_RECEIPT} WHERE raw_id = ?`, rawId);
    const priorEdge = rows.one<CallRow>('edges', 'SELECT * FROM prior_overlay.edges WHERE id = ?', receipt?.edge_id ?? -1);
    requirePatch(priorEdge && priorEdge.source === reference.from_node_id && priorEdge.target === provider.oldIds[1] &&
      priorEdge.kind === 'calls' && priorEdge.line === reference.line && priorEdge.col === reference.col &&
      priorProducer?.target_node_id === priorEdge.target && typeof priorProducer.carry_checks === 'string' &&
      rows.one('mask_ref', 'SELECT base_id FROM main.mask_ref WHERE base_id = ?', rawId), 'missing-canonical-call');
    requirePatch(batch.replacements <= affected.population, 'invalid-donor-population');
    const oldPostings = rows.all('overlay_reference_posting', `SELECT kind, key FROM prior_overlay.overlay_reference_posting
      INDEXED BY overlay_reference_posting_by_producer WHERE producer_id = ?`, priorProducer.id);
    const writeCapture = (table: string, changes: number) => rows.count(table, 'written', changes);
    const capture = new OverlayReferenceCapture(db, ref => ref.rowId === rawId ?
      { path: caller, rawId, local: false, captureCarryProof: true } : undefined, writeCapture);
    const refWitnesses = new ReferenceWitnesses(db, 'reuse', undefined, false, capture);
    const sortedPaths = [...scan.paths].sort();
    const patchQueries = (connection: SqliteDatabase) => new PatchedGoQueries(connection, sortedPaths, publicationWork);
    const resolver = new ReferenceResolver(checkoutRoot, patchQueries(db), checks);
    resolver.referenceWitnesses = refWitnesses;

    let linked = false;
    let admitted = 0;
    registerReplayFunction(db, 'patch_linked', () => Number(linked));
    registerReplayFunction(db, 'patch_admit_edge', () => ++admitted);
    db.exec(`DROP VIEW temp.edges;
      CREATE TEMP VIEW edges AS SELECT * FROM main.edges e WHERE patch_linked() OR NOT EXISTS (
        SELECT 1 FROM main.${GO_EDGE_RECEIPT} r WHERE r.edge_id = e.id
      ) UNION ALL SELECT -e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance
      FROM base.edges e;
      CREATE TEMP TABLE patch_call (source TEXT, target TEXT, kind TEXT, metadata TEXT, line INTEGER, col INTEGER, provenance TEXT);
      CREATE TEMP TRIGGER patch_insert_call INSTEAD OF INSERT ON edges BEGIN
        SELECT RAISE(ABORT, 'Unproved patch edge attempt') WHERE patch_linked() OR patch_admit_edge() <> 1;
        INSERT INTO patch_call (${PATCH_EDGE_FIELDS}) VALUES (NEW.source, NEW.target, NEW.kind,
          NEW.metadata, NEW.line, NEW.col, NEW.provenance);
      END;`);
    const writes: ReplayReferenceWrites = { inserted: 0, deleted: 0, omitted: 0, retainedFailed: 0 };
    const ref = referenceFromRow(reference);
    const nameExists = db.prepare('SELECT 1 FROM nodes WHERE name = ? LIMIT 1');
    const read: ReplayReferenceFeed['read'] = (after, _limit, prerequisites) => prerequisites || after >= rawId ? [] : [ref];
    const feed: ReplayReferenceFeed = {
      total: affected.population,
      hasNodeName: name => nameExists.get(name) !== undefined,
      read,
      readWindow: (after, limit, prerequisites) => {
        if (prerequisites || after === affected.population) return { rows: [], groups: [], population: 0, cursor: after };
        requirePatch(after === 0 && limit >= affected.population, 'changed-reference-batch');
        work.rawReferencesVisited++;
        return { rows: [ref], groups: [], population: affected.population, cursor: affected.population,
          retained: { resolved: batch.replacements - 1, failed: affected.population - batch.replacements } };
      },
      phaseBarrier: {
        beforeLink: (phase, edges) => {
          requirePatch(phase === 'dependent' && edges.length === 1 && sameCall(edges[0]!, priorEdge, provider.newIds[1]!),
            'unproved-call-attempt');
          const edge = edges[0]!;
          const collision = (schema: 'main' | 'base') => rows.one('edges', `SELECT id FROM ${schema}.edges INDEXED BY idx_edges_identity
            WHERE source = ? AND target = ? AND kind = ? AND ifnull(line, -1) = ? AND ifnull(col, -1) = ?`,
          edge.source, edge.target, edge.kind, edge.line ?? -1, edge.column ?? -1);
          requirePatch(!collision('main') && !collision('base'), 'competing-call-attempt');
          requirePatch(rows.run('edges', 'DELETE FROM main.edges WHERE id = ?', priorEdge.id) === 1, 'missing-canonical-call');
        },
        afterLink: () => {
          const payload = rows.one('patch_call', 'SELECT * FROM temp.patch_call LIMIT 1');
          requirePatch(admitted === 1 && payload, 'missing-linked-call');
          rows.count('patch_call', 'written', admitted);
          rows.insert('edges', { id: priorEdge.id, ...payload }, true);
          linked = true;
        },
      },
      persist: () => { throw new UnprovedOverlayPatch('unproved-failed-or-deferred-call'); },
      writes,
    };
    // Keep prior receipts for the pre-link visibility test, but replace only the
    // selected producer before the capture flushes its new observations.
    rows.db.transaction(() => {
      requirePatch(rows.run('overlay_reference_posting', `DELETE FROM main.overlay_reference_posting
        INDEXED BY overlay_reference_posting_by_producer WHERE producer_id = ?`, priorProducer.id) === oldPostings.length,
      'missing-prior-postings');
      requirePatch(rows.run('overlay_reference_producers', 'DELETE FROM main.overlay_reference_producers WHERE id = ?',
        priorProducer.id) === 1, 'missing-prior-producer');
    })();
    const { phases } = observation;
    phases?.checkpoint('raw');
    await resolver.resolveFullIndex(undefined, (resolve, link, selected) =>
      resolver.resolveAndPersistBatched(resolve, BATCH_SIZE, link, undefined, false, selected, writes), undefined, phases,
    (canStream, appended) => {
      requirePatch(canStream && !appended.length && resolver.canExecuteAffectedReferences() &&
        proof.checks.every(([probe, expected]) => resolver.verifyReferenceGroupProbe(probe, expected)), 'changed-phase-input');
      requirePatch(proof.witnesses.every(witness => replayInput(checkoutRoot, witness)), 'changed-donor-witness');
      return feed;
    });
    // The donor's detection record read the file list this rename changed: record this stage's own.
    const detection: SharedDetectionRecord = { version: 1, extraction: extractionDetection, resolver: resolver.getDetectionRecord() };
    rows.run('project_metadata', 'INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)',
      SHARED_FRAMEWORK_DETECTION_KEY, JSON.stringify(detection), Date.now());
    const witnessed = new Map(proof.witnesses.map(w => [inputOperationKey(w.op), w]));
    for (const witness of checks.observed()) witnessed.set(inputOperationKey(witness.op), witness);
    const witnesses = [...witnessed.values()];
    publicationWork.source.witnesses = witnesses.length;
    requirePatch(admitted === 1 && linked && refWitnesses.stats.resolved === 1, 'unproved-call-attempt');
    const newProducer = rows.one<ProducerRow>('overlay_reference_producers', `SELECT id, carry_checks, target_node_id
      FROM main.overlay_reference_producers WHERE base_raw_id = ?`, rawId);
    requirePatch(newProducer && newProducer.target_node_id === provider.newIds[1] && typeof newProducer.carry_checks === 'string',
      'missing-new-producer-proof');
    const postings = rows.all<PatchedCall['postings'][number]>('overlay_reference_posting', `SELECT kind, key FROM main.overlay_reference_posting
      INDEXED BY overlay_reference_posting_by_producer WHERE producer_id = ? ORDER BY kind, key`, newProducer.id);
    requirePatch(postings.length && postings.some(row => row.kind === 'node' && row.key === provider.newIds[1]),
      'missing-new-postings');
    const newChecks = safeJsonParse<[string, string][] | null>(newProducer.carry_checks, null);
    requirePatch(newChecks && newChecks.every(([probe, digest]) => proof.checks.some(([key, answer]) => probe === key && digest === answer)),
      'unproved-new-carry-input');
    // The producer and edge write triggers invalidate the marker during patching.
    // The retained population and the selected call both have the same outcome count.
    rows.insert(GO_BATCH, { version: 1, replacements: batch.replacements });
    rows.insert(GO_PATCH_PROOF, { version: 1, proof: JSON.stringify({ ...proof, witnesses, inputDigest: patchInputDigest(verificationInputs) }) });
    const call: PatchedCall = { rawId, edgeId: priorEdge.id, source: priorEdge.source, target: provider.newIds[1]!, postings };
    const validate = (candidate: SqliteDatabase) => {
      requirePatch(proof.baseFile === patchBaseFileIdentity(baseDbPath), 'changed-base-file');
      validatePatch(new PatchRows(candidate, publicationWork), provider, call);
    };
    validate(db);
    db.exec('DETACH DATABASE prior_overlay');
    requirePatch(db.prepare('PRAGMA main.journal_mode').get().journal_mode === 'delete', 'unsealed-candidate');
    work.affectedExecution = { result: 'used', producers: 1, retainedProducersCopied: 0,
      retainedPostingsCopied: 0, retainedEdgePayloadsCopied: 0 };
    work.rawReferencePopulation = affected.population;
    work.edgeInsertAttempts = work.mainEdgesWritten = 1;
    phases?.finish();
    accepted = true;
    return { replay: { stageDbPath, changedPaths: [newPath], sourcePaths: scan.paths, witnesses,
      referenceReuse: refWitnesses.stats, referenceWrites: writes, replayWork: work,
      publication: { kind: 'patched', validate, discardSnapshots: observation.discard, work: publicationWork } } };
  } catch (error) {
    if (error instanceof UnprovedOverlayPatch || error instanceof IncompatibleOrDamaged) return { fallback: error.message };
    throw error;
  } finally {
    db?.close();
    if (!accepted) {
      observation?.discard();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

function sameCall(edge: Edge, prior: { source: string; kind: string; line: number; col: number }, target: string): boolean {
  return edge.source === prior.source && edge.target === target && edge.kind === prior.kind &&
    edge.line === prior.line && edge.column === prior.col;
}
