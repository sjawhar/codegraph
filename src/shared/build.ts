import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import CodeGraph from '../index';
import { createDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir } from '../directory';
import { installCommandSupervision } from '../bin/command-supervision';
import { loadExtensionOverrides, PROJECT_CONFIG_FILENAME, useSealedProjectConfig } from '../project-config';
import { detectLanguage, hashContent, sourceOrStamp } from '../extraction';
import { checkoutHasOrigin, consumerConfigPath, git, readSharedConfig, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { admitSourceReads, firstDifferentInput, snapshot } from './snapshot';
import { type BaseManifest, checkBaseForRelease, checkLocalBase, checkStoredBaseMetadata, engine, engineId,
  generationDirectory, META, newest, readManifest, readPublishedBuildManifest } from './store';
import { openInputRecording, prepareInputRecording, readInputRecording, RECORD_SHARED_INPUTS } from './witnesses';
import { publishRetirementContent, retirementContent, type RetirementRecord } from './retirement-content';
import { createInputReader, replayInput, type InputWitness } from '../resolution/input-reader';
import { sealReferenceSourceReceipts } from './reference-source-receipts';
import { sealBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import { openBaseBuildMemory, openBaseBuildProgress } from './base-build-progress';
import { sealBaseReadStatistics } from './base-read-statistics';

function removeAbandonedBuildDirs(parent: string, names: RegExp): void {
  for (const name of fs.readdirSync(parent)) {
    if (!names.test(name)) continue;
    const directory = path.join(parent, name);
    ownedEntry(directory, true);
    fs.rmSync(directory, { recursive: true });
  }
}

const BUILD_STAGE_NAME = /^\.building-[a-zA-Z0-9]{6}$/;
const BUILD_STATE_NAME = /^\.codegraph-build-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

type ReportBase = (manifest: BaseManifest, checkout: SharedCheckout) => Promise<void>;

const NEWEST_PENDING = 'newest.pending';

interface PendingNewest {
  generation: string;
  previous: string | null;
}

function readPendingNewest(repoDir: string): PendingNewest | null {
  const filename = path.join(repoDir, NEWEST_PENDING);
  let text: string;
  try {
    if (ownedEntry(filename).size > 128) throw new Error(`Invalid base publication record: ${filename}`);
    text = fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const record: Partial<PendingNewest> | null = JSON.parse(text);
  if (typeof record?.generation !== 'string' || (record.previous !== null && typeof record.previous !== 'string') ||
      record.previous === record.generation) throw new Error(`Invalid base publication record: ${filename}`);
  generationDirectory(repoDir, record.generation);
  if (record.previous !== null) generationDirectory(repoDir, record.previous);
  return { generation: record.generation, previous: record.previous };
}

function clearPendingNewest(repoDir: string): void {
  fs.rmSync(path.join(repoDir, NEWEST_PENDING), { force: true });
  fsyncPath(repoDir);
}

function restoreNewest(checkout: SharedCheckout, { generation, previous }: PendingNewest): void {
  const { repoDir } = checkout;
  if (newest(repoDir) !== generation) return;
  let release: (() => void) | undefined;
  let fallback = previous;
  try {
    if (previous) {
      try {
        checkLocalBase(checkout, previous);
        release = holdLock(path.join(generationDirectory(repoDir, previous), 'lease'), 'shared', { verifyEntry: true });
        checkBaseForRelease(checkout, previous);
        if (readManifest(repoDir, previous).repo !== checkout.repository.repo) fallback = null;
        if (fallback) {
          const filename = path.join(generationDirectory(repoDir, previous), 'codegraph.db');
          const { db } = createDatabase(filename, { readOnly: true });
          try { checkStoredBaseMetadata(db, checkout.repository.repo, previous); } finally { db.close(); }
          checkLocalBase(checkout, previous);
        }
      } catch {
        // An unverified predecessor cannot become newest.
        fallback = null;
      }
    }
    if (newest(repoDir) !== generation) return;
    const filename = path.join(repoDir, 'newest');
    if (fallback) {
      atomicWrite(filename, `${fallback}\n`);
    } else {
      fs.unlinkSync(filename);
      fsyncPath(repoDir);
    }
  } finally {
    release?.();
  }
}

async function reportBuiltBase(
  checkout: SharedCheckout, generation: string, report?: ReportBase,
  publication?: { previous: string | null; install: boolean },
): Promise<BaseManifest> {
  const { repoDir } = checkout;
  const newestPath = path.join(repoDir, 'newest');
  const pending = publication && { generation, previous: publication.previous };
  let release: (() => void) | undefined;
  try {
    if (pending && publication?.install) {
      // Keep the rollback record through release so a killed publisher can be recovered under build.lock.
      atomicWrite(path.join(repoDir, NEWEST_PENDING), JSON.stringify(pending));
      atomicWrite(newestPath, `${generation}\n`);
    }
    checkBaseForRelease(checkout, generation);
    release = holdLock(path.join(generationDirectory(checkout.repoDir, generation), 'lease'), 'shared', { verifyEntry: true });
    checkLocalBase(checkout, generation);
    const manifest = readManifest(checkout.repoDir, generation);
    if (manifest.repo !== checkout.repository.repo) throw new Error('Published base belongs to another repository');
    checkBaseForRelease(checkout, generation);
    // The reporter guards each write and owns the delivery boundary.
    if (report) await report(manifest, checkout);
    if (pending) {
      try {
        clearPendingNewest(repoDir);
      } catch (error) {
        console.warn(`Could not clear pending publication for ${newestPath}: ${String(error)}`);
      }
    }
    return manifest;
  } catch (error) {
    if (pending) {
      try {
        // atomicWrite can throw after renaming newest. Keep the record if rollback fails.
        restoreNewest(checkout, pending);
        clearPendingNewest(repoDir);
      } catch (rollbackError) {
        console.warn(`Could not restore ${newestPath}: ${String(rollbackError)}`);
      }
    }
    throw error;
  } finally {
    release?.();
  }
}

export async function buildBase(repo: string, report?: ReportBase): Promise<BaseManifest> {
  const config = readSharedConfig();
  const filename = consumerConfigPath();
  const entry = config?.repositories.find((repository) => repository.repo === repo);
  if (!config || !filename || !entry) throw new Error(`Repository is not configured for shared CodeGraph: ${repo}`);
  const { sourceClone, defaultBranch } = entry;
  if (!sourceClone) throw new Error(`A configured sourceClone is required to build a base for ${repo}`);
  if (!checkoutHasOrigin(sourceClone, repo, config.repositories)) throw new Error(`Configured source does not have origin ${repo}`);
  git(sourceClone, ['check-ref-format', `refs/heads/${defaultBranch}`]);
  ownedDirectory(config.store);
  const release = holdLock(path.join(config.store, 'build.lock'), 'try-exclusive');
  const memory = openBaseBuildMemory();
  try {
    const [host, owner, name] = repo.split('/');
    if (!host || !owner || !name) throw new Error(`Invalid configured repository: ${repo}`);
    const hostDir = path.join(config.store, host);
    const ownerDir = path.join(hostDir, owner);
    const repoDir = path.join(ownerDir, name);
    for (const dir of [hostDir, ownerDir, repoDir]) ownedDirectory(dir);
    const checkout: SharedCheckout = { root: sourceClone, store: config.store, repository: entry, repoDir,
      buckets: config.buckets, consumerRoot: path.dirname(filename), buildingBase: true };
    const published = newest(repoDir);
    const pending = readPendingNewest(repoDir);
    if (pending) {
      if (published === pending.generation) {
        return await reportBuiltBase(checkout, published, report, { previous: pending.previous, install: false });
      }
      clearPendingNewest(repoDir);
    }
    if (published && readPublishedBuildManifest(repoDir, published, repo)) {
      return await reportBuiltBase(checkout, published, report);
    }

    const source = path.join(repoDir, 'source');
    const bases = path.join(repoDir, 'bases');
    ownedDirectory(bases);
    removeAbandonedBuildDirs(bases, BUILD_STAGE_NAME);
    const remoteRef = `refs/remotes/origin/${defaultBranch}`;
    const localRef = `refs/heads/${defaultBranch}`;
    const refs = git(sourceClone, ['for-each-ref', '--format=%(refname)', remoteRef, localRef]).trim().split('\n');
    const ref = refs.includes(remoteRef) ? remoteRef : localRef;
    const commit = git(sourceClone, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
    if (!fs.existsSync(source)) {
      git(sourceClone, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', source, commit]);
    }
    ownedEntry(source, true);
    ownedEntry(path.join(source, '.git'));
    const gitDir = git(sourceClone, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
    const sourceGitDir = git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
    if (gitDir !== sourceGitDir || !checkoutHasOrigin(source, repo, config.repositories) ||
      fs.realpathSync(git(source, ['rev-parse', '--show-toplevel']).trimEnd()) !== fs.realpathSync(source)) {
      throw new Error(`Base source is not a worktree of the configured source clone: ${source}`);
    }
    // The store lock rules out a live publisher; only private build directories
    // with their generated names are eligible for cleanup.
    removeAbandonedBuildDirs(source, BUILD_STATE_NAME);
    const statusArgs = ['status', '--porcelain=v1', '--untracked-files=normal', '-z'];
    if (git(source, ['rev-parse', 'HEAD']).trim() !== commit && !git(source, statusArgs)) {
      git(source, ['-c', 'core.hooksPath=/dev/null', 'checkout', '--detach', '--quiet', '--no-overwrite-ignore', commit]);
    }
    if (git(source, ['rev-parse', 'HEAD']).trim() !== commit ||
      git(source, ['ls-files', '-t', '-z']).split('\0').some((row) => row.startsWith('S ')) ||
      git(source, statusArgs)) {
      throw new Error(`Base source is not a clean, full worktree at ${commit}: ${source}`);
    }

    const generation = randomUUID();
    const staged = fs.mkdtempSync(path.join(bases, '.building-'));
    const dirSetting = process.env.CODEGRAPH_DIR;
    const recordingSetting = process.env[RECORD_SHARED_INPUTS];
    process.env.CODEGRAPH_DIR = `.codegraph-build-${generation}`;
    const buildState = getCodeGraphDir(source);
    const workingDb = getDatabasePath(source);
    let ownsBuildState = false;
    let releaseConfig: (() => void) | undefined;
    try {
      fs.mkdirSync(buildState, { mode: 0o700 });
      ownsBuildState = true;
      // The indexer and both snapshots must consume the same witnessed configuration.
      const configInputs: InputWitness[] = [];
      let configBytes: Buffer | null = null;
      const configText = createInputReader(source, witness => { configInputs.push(witness); }, {
        observe: (_operation, answer) => { configBytes = Buffer.isBuffer(answer) ? answer : null; },
      }).readText(PROJECT_CONFIG_FILENAME, { profile: 'detection' });
      if (configText === null && fs.lstatSync(path.join(source, PROJECT_CONFIG_FILENAME), { throwIfNoEntry: false })) {
        throw new Error(`Cannot read ${PROJECT_CONFIG_FILENAME} for the base build`);
      }
      releaseConfig = useSealedProjectConfig(source, configText);
      const before = snapshot(source, { path: PROJECT_CONFIG_FILENAME, bytes: configBytes });
      prepareInputRecording(buildState, before.inputs);
      process.env[RECORD_SHARED_INPUTS] = '1';
      const recording = openInputRecording(source, admitSourceReads)!;
      for (const witness of configInputs) recording.record(witness);
      const supervision = installCommandSupervision('init', { progressPaths: [workingDb, `${workingDb}-wal`] });
      try {
        const graph = await CodeGraph.init(source);
        try {
          const verifySource = admitSourceReads(source, before.inputs);
          const result = await graph.indexAll({
            captureRawFacts: true,
            captureReferenceWitnesses: true,
            verifySource: (file, bytes, stats) => verifySource(file, bytes, true, stats.size),
            onProgress: memory?.sample,
          });
          if (!result.success || result.filesErrored || graph.getIndexState() !== 'complete' || !result.filesIndexed) {
            throw new Error(`Base build is incomplete: indexed ${result.filesIndexed}, errors ${result.filesErrored}, state ${graph.getIndexState()}`);
          }
        } finally { graph.close(); }
      } finally { supervision.stop(); }
      memory?.sample();
      delete process.env[RECORD_SHARED_INPUTS];
      const resolutionInputs = readInputRecording(buildState);
      const { db } = createDatabase(workingDb);
      let after: ReturnType<typeof snapshot>;
      let files: BaseManifest['files'];
      try {
        sealBaseSynthesisEdgeSpan(db);
        await sealReferenceSourceReceipts(db, source, new Map(before.inputs), admitSourceReads(source, before.inputs));
        const retirement = new Map<string, Omit<RetirementRecord, 'path'>>();
        const overrides = loadExtensionOverrides(source);
        after = snapshot(source, undefined, (file, observed) => {
          const content = sourceOrStamp(file, observed, true);
          retirement.set(file, {
            ...retirementContent(observed.stats.size, content),
            contentHash: content === null ? null : hashContent(content),
            language: content === null ? null : detectLanguage(file, content, overrides, source),
          });
        });
        const changed = firstDifferentInput(before.inputs, after.inputs);
        if (changed !== undefined) throw new Error(`Private base source changed during its build: ${changed}`);
        for (const witness of resolutionInputs) {
          // The policy was captured before either scope scan. An ignored
          // policy can change on disk without changing the captured build.
          if (witness.op.op === 'readText' && witness.op.path === PROJECT_CONFIG_FILENAME &&
              witness.op.profile === 'detection' && witness.op.maxBytes === undefined) continue;
          if (!replayInput(source, witness)) throw new Error(`Resolver input changed during the base build: ${witness.op.path}`);
        }
        const put = db.prepare('INSERT INTO project_metadata(key,value,updated_at) VALUES (?,?,?)');
        const trace = openBaseBuildProgress();
        const pagesBefore = trace ? Number(db.pragma('main.page_count', { simple: true })) : 0;
        const finishReadStatistics = trace?.('read-statistics-seal');
        db.transaction(() => {
          sealBaseReadStatistics(db);
          put.run(META.repo, repo, Date.now());
          put.run(META.generation, generation, Date.now());
          put.run(META.engine, engineId, Date.now());
          publishRetirementContent(db, retirement);
        })();
        if (finishReadStatistics) {
          const pagesAfter = Number(db.pragma('main.page_count', { simple: true }));
          const pageSize = Number(db.pragma('main.page_size', { simple: true }));
          finishReadStatistics({ databasePageBytesAdded: (pagesAfter - pagesBefore) * pageSize });
        }
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint.busy !== 0 || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
          throw new Error('Could not seal base in rollback-journal mode');
        }
        memory?.sample();
        files = db.prepare('SELECT path, size, content_hash AS contentHash, language FROM files ORDER BY path').all()
          .map((file) => ({ ...file, blob: after.blobs.get(file.path) ?? null }));
        if (!files.length || db.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('Base validation failed');
      } finally { db.close(); }
      const manifest: BaseManifest = {
        repo, generation, parent: null, commit, tree: git(source, ['rev-parse', 'HEAD^{tree}']).trim(), engine,
        extractionInputs: after.inputs, resolutionInputs, files,
      };
      const database = path.join(staged, 'codegraph.db');
      fs.renameSync(workingDb, database);
      fs.chmodSync(database, 0o400);
      fsyncPath(database);
      atomicWrite(path.join(staged, 'manifest.json'), JSON.stringify(manifest));
      atomicWrite(path.join(staged, 'lease'), '');
      ownedDirectory(path.join(repoDir, 'overlays'));
      fs.renameSync(staged, generationDirectory(repoDir, generation));
      fsyncPath(bases);
      checkBaseForRelease(checkout, generation);
      return await reportBuiltBase(checkout, generation, report, { previous: newest(repoDir), install: true });
    } finally {
      releaseConfig?.();
      if (dirSetting === undefined) delete process.env.CODEGRAPH_DIR;
      else process.env.CODEGRAPH_DIR = dirSetting;
      if (recordingSetting === undefined) delete process.env[RECORD_SHARED_INPUTS];
      else process.env[RECORD_SHARED_INPUTS] = recordingSetting;
      fs.rmSync(staged, { recursive: true, force: true });
      if (ownsBuildState) fs.rmSync(buildState, { recursive: true, force: true });
    }
  } finally {
    release();
    memory?.finish();
  }
}
