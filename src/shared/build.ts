import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import CodeGraph from '../index';
import { createDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir } from '../directory';
import { installCommandSupervision } from '../bin/command-supervision';
import { PROJECT_CONFIG_FILENAME, useSealedProjectConfig } from '../project-config';
import { checkoutOrigin, git, readSharedConfig } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { admitSourceReads, firstDifferentInput, snapshot } from './snapshot';
import { type BaseManifest, engine, engineId, generationDirectory, META, newest, readPublishedBuildManifest } from './store';
import { openInputRecording, prepareInputRecording, readInputRecording, RECORD_SHARED_INPUTS } from './witnesses';
import { createInputReader, replayInput, type InputWitness } from '../resolution/input-reader';
import { sealReferenceSourceReceipts } from './reference-source-receipts';
import { sealBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import { openBaseBuildMemory, openBaseBuildProgress } from './base-build-progress';
import { sealBaseReadStatistics } from './base-read-statistics';
import { sealBaseUnownedInputOperations } from './resolution-dependencies';
import { BASE_SOURCE_PATHS } from './replay-source-order';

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

function recoverSourceCreation(sourceClone: string, source: string, marker: string, gitDir: string): boolean {
  try { ownedEntry(marker); }
  catch (error) { if (missing(error)) return false; throw error; }
  if (fs.readFileSync(marker, 'utf8') !== gitDir) throw new Error(`Interrupted base source belongs to another clone: ${source}`);

  // The marker is created only while the private source pathname is absent.
  // Ask Git to remove its exact worktree registration and any partial checkout.
  try { ownedEntry(source, true); }
  catch (error) { if (!missing(error)) throw error; }
  const registeredSource = path.join(fs.realpathSync(path.dirname(source)), path.basename(source));
  const registered = git(sourceClone, ['worktree', 'list', '--porcelain', '-z']).split('\0')
    .includes(`worktree ${registeredSource}`);
  if (registered) git(sourceClone, ['worktree', 'remove', '--force', '--', source]);
  else if (fs.existsSync(source)) fs.rmdirSync(source);
  return true;
}

export async function buildBase(repo: string): Promise<BaseManifest> {
  const config = readSharedConfig();
  const entry = config?.repositories.find((repository) => repository.repo === repo);
  if (!config || !entry) throw new Error(`Repository is not configured for shared CodeGraph: ${repo}`);
  const { sourceClone, defaultBranch } = entry;
  if (checkoutOrigin(sourceClone) !== repo) throw new Error(`Configured source does not have origin ${repo}`);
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
    const published = newest(repoDir);
    if (published) {
      const manifest = readPublishedBuildManifest(repoDir, published, repo);
      if (manifest) return manifest;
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
    const gitDir = git(sourceClone, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
    const creating = path.join(repoDir, 'source.creating');
    const recovering = recoverSourceCreation(sourceClone, source, creating, gitDir);
    const initialize = !fs.existsSync(source);
    if (initialize) {
      if (!recovering) atomicWrite(creating, gitDir);
      git(sourceClone, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', source, commit]);
    }
    ownedEntry(source, true);
    ownedEntry(path.join(source, '.git'));
    const sourceGitDir = git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
    if (gitDir !== sourceGitDir || checkoutOrigin(source) !== repo ||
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
    if (initialize) {
      fs.unlinkSync(creating);
      fsyncPath(repoDir);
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
      }).readText(PROJECT_CONFIG_FILENAME);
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
        sealBaseUnownedInputOperations(db, resolutionInputs, configInputs);
        await sealReferenceSourceReceipts(db, source, new Map(before.inputs), admitSourceReads(source, before.inputs));
        after = snapshot(source);
        const changed = firstDifferentInput(before.inputs, after.inputs);
        if (changed !== undefined) throw new Error(`Private base source changed during its build: ${changed}`);
        if (before.sourcePaths.length !== after.sourcePaths.length ||
            before.sourcePaths.some((file, index) => file !== after.sourcePaths[index])) {
          throw new Error('Private base source discovery order changed during its build');
        }
        for (const witness of resolutionInputs) {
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
          put.run(BASE_SOURCE_PATHS, JSON.stringify(after.sourcePaths), Date.now());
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
      atomicWrite(path.join(repoDir, 'newest'), `${generation}\n`);
      return manifest;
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
