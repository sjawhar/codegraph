import * as fs from 'node:fs';
import * as path from 'node:path';
import CodeGraph from '../index';
import { DatabaseConnection } from '../db';
import { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { ExtractionOrchestrator } from '../extraction';
import { ReferenceResolver } from '../resolution';
import type { Language } from '../types';
import { attachImmutableBase } from './attachment';
import { observeSharedPhases, startSharedPhase } from './phases';
import { captureExtractionContext, createReplayWork, EXTRACTION_CONTEXT, type ReplayWork } from './replay-facts';
import { sealReplay, seedReplay, snapshotReplay } from './replay-sparse';
import { digestSnapshotFile, snapshotFileDigest, type InputFile } from './snapshot';
import { SharedIndexError } from './store';
import { ReplayInputChecks, type InputWitness } from './witnesses';
import { ReferenceWitnesses, type ReferenceReuseStats } from './reference-witnesses';
import { admitReplayOwnership, admitReplayReferenceGroup } from './replay-edges';
import { GoOwnershipReplay, type GoOwnershipWork } from './go-ownership-producers';
import { ReplayGroupAdmission } from './replay-reference-groups';
import { ReplayReferences, type ReplayReferenceWrites } from './replay-references';

export interface ReplayOverlayOptions {
  checkoutRoot: string;
  baseDbPath: string;
  added: readonly string[];
  changed: readonly string[];
  deleted: readonly string[];
  workArea: string;
  verificationInputs: readonly InputFile[];
  onParse?: (file: string) => void;
  forceExactReplay?: boolean;
  measureReplayWork?: boolean;
  measureGoOwnership?: boolean;
}

export interface OverlayReplay {
  stageDbPath: string;
  changedPaths: string[];
  witnesses: InputWitness[];
  referenceReuse: ReferenceReuseStats;
  referenceWrites: ReplayReferenceWrites;
  replayWork: ReplayWork;
  goOwnershipWork?: GoOwnershipWork;
}

export function admitSourceReads(root: string, inputs: readonly InputFile[]) {
  const admitted = new Map(inputs);
  return (file: string, bytes: Buffer | null, indexed?: boolean, expectedSize?: number): boolean => {
    const expected = admitted.get(file);
    if (expected === undefined && indexed === undefined) return false;
    const absolute = path.join(root, file);
    const stat = fs.lstatSync(absolute);
    const target = stat.isSymbolicLink() ? fs.readlinkSync(absolute, { encoding: 'buffer' }) : undefined;
    const flags = indexed === undefined ? [true, false] : [indexed];
    if (!flags.some((inScope) => expected === (bytes === null
      ? snapshotFileDigest(root, file, inScope, expectedSize)
      : digestSnapshotFile(bytes, inScope, target)))) {
      throw new Error(`Source input changed before parsing or resolution: ${file}`);
    }
    return true;
  };
}

export function verifyReplayWitnesses(checkoutRoot: string, db: SqliteDatabase, witnesses: readonly InputWitness[]): void {
  const resolver = new ReferenceResolver(checkoutRoot, new QueryBuilder(db));
  resolver.initialize();
  for (const witness of witnesses) {
    if (resolver.replayInput(witness) !== witness.answer) {
      throw new Error(`Resolver input changed during replay: ${witness.input}`);
    }
  }
}

export async function replayOverlay(options: ReplayOverlayOptions): Promise<OverlayReplay> {
  const { checkoutRoot, baseDbPath, workArea } = options;
  const directory = fs.mkdtempSync(path.join(workArea, '.replay-'));
  const stageDbPath = path.join(directory, 'stage.db');
  const extractedPath = path.join(directory, 'extracted.db');
  const connection = DatabaseConnection.initialize(stageDbPath);
  const db = connection.getDb();
  let verificationError: unknown;
  try {
    // Only a sealed base can be attached without opening its journal.
    attachImmutableBase(db, baseDbPath);
    let postExtractReferencesStreamed = false;
    const phases = observeSharedPhases(db, [stageDbPath, extractedPath], (file, phase) =>
      snapshotReplay(db, file, phase === 'raw' || phase === 'post-extract' && postExtractReferencesStreamed));
    const extracted = DatabaseConnection.initialize(extractedPath);
    const extractedDb = extracted.getDb();
    const extractedQueries = new QueryBuilder(extractedDb);
    const changed = new Set([...options.added, ...options.changed]);
    const deleted = new Set(options.deleted);
    const verify = admitSourceReads(checkoutRoot, options.verificationInputs);
    const checks = new ReplayInputChecks(checkoutRoot, verify);
    const work = createReplayWork(!options.forceExactReplay, options.measureReplayWork ?? process.env.CODEGRAPH_TRACE_REPLAY_WORK === '1');
    const groups = work.grouped ? new ReplayGroupAdmission(work) : undefined;
    const orchestrator = new ExtractionOrchestrator(checkoutRoot, extractedQueries, checks);
    let scanned: string[] = [];
    try {
      const baseFiles = new Map<string, { language: Language; signature: string }>();
      for (const { path, language, signature } of db.prepare(`SELECT f.path, f.language, x.signature
        FROM base.files f JOIN base.${EXTRACTION_CONTEXT} x ON x.path = f.path`).iterate()) {
        baseFiles.set(path, { language, signature });
      }
      const result = await orchestrator.indexAll(undefined, undefined, undefined, undefined, undefined, {
        selectFiles: (paths) => {
          scanned = paths;
          return paths.filter((file) => {
            if (deleted.has(file)) return false;
            const old = baseFiles.get(file);
            if (old && old.signature !== orchestrator.extractionSignature(file, old.language)) changed.add(file);
            return changed.has(file);
          });
        },
        verifyRead: (file, bytes, stats) => {
          try { verify(file, bytes, true, stats.size); }
          catch (error) { verificationError ??= error; throw error; }
        },
        onParse: options.onParse,
      });
      if (verificationError !== undefined) throw verificationError;
      if (!result.success || result.filesErrored > 0 || result.filesIndexed + result.filesSkipped !== result.filesDiscovered) {
        throw new SharedIndexError('needs-rebase', `Changed files could not be extracted: ${result.errors[0]?.message ?? 'incomplete parse'}`);
      }
      captureExtractionContext(extractedDb, (file, language) => orchestrator.extractionSignature(file, language));
      if (extractedDb.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
        throw new Error('Could not close changed extraction facts in rollback-journal mode');
      }
    } finally {
      extracted.close();
    }
    phases?.enter('seed-replay');
    db.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    let logicalDb: SqliteDatabase;
    try {
      db.pragma('journal_mode = MEMORY');
      db.pragma('synchronous = OFF');
      connection.beginBulkNodeLoad();
      logicalDb = seedReplay(db, scanned, changed, deleted, work, groups, !!options.measureGoOwnership && !!groups);
      phases?.sample();
    } finally {
      db.exec('DETACH DATABASE extracted');
      fs.unlinkSync(extractedPath);
    }
    const references = new ReplayReferences(logicalDb, work, groups !== undefined);
    const queries = new QueryBuilder(logicalDb, false, true);
    phases?.checkpoint('raw');
    const resolver = new ReferenceResolver(checkoutRoot, queries, checks);
    let ownership: GoOwnershipReplay | undefined;
    if (options.measureGoOwnership) {
      const directory = process.env.CODEGRAPH_SHARED_PHASE_SNAPSHOTS;
      resolver.goOwnershipPass = () => {
        ownership = new GoOwnershipReplay(logicalDb, {
          forceExact: !!options.forceExactReplay,
          allowBounded: !!groups && resolver.canCaptureGoOwnership(),
          activate: (first, last, dirty) => admitReplayOwnership(logicalDb, first, last, dirty),
          checkpoint: directory ? (point) => snapshotReplay(db, path.join(directory, `go-ownership-${point}.db`), false) : undefined,
        });
        return ownership.start(queries);
      };
    }
    const referenceWitnesses = new ReferenceWitnesses(logicalDb, 'reuse');
    if (!options.forceExactReplay) resolver.referenceWitnesses = referenceWitnesses;
    const finishReferences = startSharedPhase('reference-replay');
    let referenceBatchPopulation: number | undefined;
    await resolver.resolveFullIndex(
      undefined,
      async (resolve, link, feed, pendingPopulation) => {
        referenceBatchPopulation = pendingPopulation;
        const result = await resolver.resolveAndPersistBatched(resolve, undefined, link, undefined, true, feed, references.writes);
        if (options.forceExactReplay) referenceWitnesses.stats.resolved = result.stats.total;
        return result;
      },
      undefined,
      phases,
      (canStream) => {
        const feed = references.prepare(canStream, groups && resolver.canAdmitReferenceGroups() ? {
          batchSize: 5000,
          verify: (probe, expected) => resolver.verifyReferenceGroupProbe(probe, expected),
          admit: (group) => admitReplayReferenceGroup(logicalDb, group),
        } : undefined);
        postExtractReferencesStreamed = feed !== undefined;
        return feed;
      },
    );
    finishReferences(undefined, { ...referenceWitnesses.stats, ...references.writes,
      ...(referenceBatchPopulation === undefined ? {} : { referenceBatchPopulation }),
      rawReferencePopulation: work.rawReferencePopulation,
      groupReferencesAdmitted: work.groupReferencesAdmitted,
      groupRejectedNoProof: work.groupRejections.noProof,
      groupRejectedContactChanged: work.groupRejections.contactChanged,
      groupRejectedBatchChanged: work.groupRejections.batchChanged,
      groupRejectedProbeChanged: work.groupRejections.probeChanged,
    });
    CodeGraph.stampReplayMetadata(connection, queries, checkoutRoot, orchestrator, resolver, scanned.length);
    phases?.enter('verify-replay-inputs');
    const witnesses = checks.observed();
    verifyReplayWitnesses(checkoutRoot, logicalDb, witnesses);
    phases?.enter('seal-replay');
    sealReplay(logicalDb, work, groups);
    connection.endBulkNodeLoad();
    if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
      throw new Error('Could not seal replay database in rollback-journal mode');
    }
    phases?.finish();
    return { stageDbPath, changedPaths: [...changed].sort(), witnesses,
      referenceReuse: referenceWitnesses.stats, referenceWrites: references.writes, replayWork: work,
      goOwnershipWork: ownership?.work };
  } catch (error) {
    connection.close();
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    if (db.open) connection.close();
  }
}
