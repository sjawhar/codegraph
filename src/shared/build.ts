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
  const registered = git(sourceClone, ['worktree', 'list', '--porcelain', '-z']).split('\0\0')
    .find(entry => entry.startsWith(`worktree ${registeredSource}\0`));
  if (registered) {
    const remove = ['worktree', 'remove', '--force'];
    if (registered.split('\0').includes('locked initializing')) remove.push('--force');
    git(sourceClone, [...remove, '--', source]);
  } else if (fs.existsSync(source)) fs.rmdirSync(source);
  return true;
}

interface SourceUpdate {
  gitDir: string;
  from: string;
  to: string;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DETACH_SOURCE = ['-c', 'core.hooksPath=/dev/null', 'checkout', '--detach', '--quiet', '--no-overwrite-ignore'];

function gitFileMatches(source: string, file: string, mode: string, oid: string): boolean {
  const absolute = path.join(source, file);
  const stat = fs.lstatSync(absolute);
  if (mode === '120000') {
    return stat.isSymbolicLink() &&
      git(source, ['hash-object', '--stdin'], fs.readlinkSync(absolute, { encoding: 'buffer' })).trimEnd() === oid;
  }
  return stat.isFile() && mode === (stat.mode & 0o111 ? '100755' : '100644') &&
    git(source, ['hash-object', `--path=${file}`, '--', file]).trimEnd() === oid;
}

function verifyRecoveryUntracked(source: string, commit: string): void {
  const untracked = git(source, ['ls-files', '--others', '-z']).split('\0').filter(Boolean);
  if (!untracked.length) return;
  // Git's forced checkout can overwrite ignored files even with
  // --no-overwrite-ignore. Allow only already-written target files and ignored
  // files that the target checkout will not touch.
  const ignored = new Set(git(source, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']).split('\0'));
  const targetFiles = new Map<string, [mode: string, oid: string]>();
  const targetDirectories = new Set(['.']);
  for (const row of git(source, ['ls-tree', '-r', '-z', commit]).split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, , oid] = row.slice(0, tab).split(' ');
    const file = row.slice(tab + 1);
    if (tab < 0 || !mode || !oid || !file) throw new Error('Malformed Git tree in base source recovery');
    targetFiles.set(file, [mode, oid]);
    for (let directory = path.dirname(file); !targetDirectories.has(directory); directory = path.dirname(directory)) {
      targetDirectories.add(directory);
    }
  }
  for (const entry of untracked) {
    const file = entry.replace(/\/$/, '');
    const target = targetFiles.get(file);
    if (target && gitFileMatches(source, file, ...target)) continue;
    if (ignored.has(entry) && !target && !targetDirectories.has(file)) {
      let directory = path.dirname(file);
      while (directory !== '.' && !targetFiles.has(directory)) directory = path.dirname(directory);
      if (directory === '.') continue;
    }
    throw new Error(`Base source is not a clean, full worktree at ${commit}: ${source} (recovery would overwrite ${file})`);
  }
}

function recoverSourceUpdate(source: string, marker: string, gitDir: string, head: string): string {
  try { ownedEntry(marker); }
  catch (error) { if (missing(error)) return head; throw error; }
  const update = JSON.parse(fs.readFileSync(marker, 'utf8')) as Partial<SourceUpdate> | null;
  if (update?.gitDir !== gitDir || typeof update.from !== 'string' || typeof update.to !== 'string' ||
      !OBJECT_ID.test(update.from) || !OBJECT_ID.test(update.to) || (head !== update.from && head !== update.to)) {
    throw new Error(`Interrupted base source update does not belong to this worktree: ${source}`);
  }
  verifyRecoveryUntracked(source, update.to);
  // The store lock excludes another builder. Remove only the Git index lock
  // from this linked worktree, after reading its durable update record.
  const indexLock = path.join(gitDir, 'index.lock');
  try { ownedEntry(indexLock); fs.unlinkSync(indexLock); }
  catch (error) { if (!missing(error)) throw error; }
  git(source, [...DETACH_SOURCE, '--force', update.to]);
  fs.unlinkSync(marker);
  fsyncPath(path.dirname(marker));
  return update.to;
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
    const updating = path.join(repoDir, 'source.updating');
    const privateGitDir = git(source, ['rev-parse', '--absolute-git-dir']).trimEnd();
    if (path.dirname(fs.realpathSync(privateGitDir)) !== path.join(fs.realpathSync(gitDir), 'worktrees')) {
      throw new Error(`Base source is not a linked private worktree: ${source}`);
    }
    const head = recoverSourceUpdate(source, updating, privateGitDir, git(source, ['rev-parse', 'HEAD']).trimEnd());
    if (head !== commit && !git(source, statusArgs)) {
      const update: SourceUpdate = { gitDir: privateGitDir, from: head, to: commit };
      atomicWrite(updating, JSON.stringify(update));
      git(source, [...DETACH_SOURCE, commit]);
      fs.unlinkSync(updating);
      fsyncPath(repoDir);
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
