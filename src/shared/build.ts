import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import CodeGraph from '../index';
import { createDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir } from '../directory';
import { installCommandSupervision } from '../bin/command-supervision';
import { PROJECT_CONFIG_FILENAME, useSealedProjectConfig } from '../project-config';
import { createInputReader, replayInput, type InputWitness } from '../resolution/input-reader';
import { BaseInvariantError, BASE_FILE_ROWS, verifyBaseInvariants } from './base-invariants';
import { openBaseBuildMemory } from './base-build-progress';
import { reuseBaseExtraction } from './base-reuse';
import { checkoutOrigin, git, readSharedConfig } from './config';
import { extractionContextDigest } from './extraction-context';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { startSharedPhase } from './phases';
import { sealReferenceSourceReceipts } from './reference-source-receipts';
import { sealBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import { admitSourceReads, authorizedSourceScan, compareSnapshot, firstDifferentInput, snapshot } from './snapshot';
import { openInputRecording, prepareInputRecording, readInputRecording, RECORD_SHARED_INPUTS } from './witnesses';
import { engine, engineId, generationDirectory, generationName, META, readManifest, type BaseManifest } from './store';

const BUILD_STAGE_NAME = /^\.building-[a-zA-Z0-9]{6}$/;
const BUILD_STATE_NAME = /^\.codegraph-build-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const BUILD_STATE_OWNER = '.codegraph-build-state';
const STATUS_ARGS = ['status', '--porcelain=v1', '--untracked-files=normal', '-z'];

interface BuildOptions {
  commit?: string;
  generation?: string;
}

function removeAbandonedBuildDirs(parent: string, names: RegExp, inCheckout = false): void {
  for (const name of fs.readdirSync(parent)) {
    if (!names.test(name)) continue;
    const directory = path.join(parent, name);
    ownedEntry(directory, true);
    if (inCheckout) {
      try { ownedEntry(path.join(directory, BUILD_STATE_OWNER)); }
      catch (error) { if (missing(error)) continue; throw error; }
      // A checkout can track a directory with this name.
      if (git(parent, ['ls-files', '-z', '--', name])) continue;
    }
    fs.rmSync(directory, { recursive: true });
  }
}

function resolveCommit(sourceClone: string, defaultBranch: string, explicit?: string): string {
  if (explicit !== undefined) {
    if (!/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(explicit)) throw new Error(`Invalid Git commit ID: ${explicit}`);
    const commit = git(sourceClone, ['rev-parse', '--verify', `${explicit}^{commit}`]).trim();
    if (commit !== explicit.toLowerCase()) throw new Error(`Object is not a commit: ${explicit}`);
    return commit;
  }
  const local = `refs/heads/${defaultBranch}`;
  const remote = `refs/remotes/origin/${defaultBranch}`;
  git(sourceClone, ['check-ref-format', local]);
  const refs = git(sourceClone, ['for-each-ref', '--format=%(refname)', remote, local]).trim().split('\n');
  return git(sourceClone, ['rev-parse', '--verify', `${refs.includes(remote) ? remote : local}^{commit}`]).trim();
}

function privateSource(sourceClone: string, repoDir: string, repo: string, commit: string): string {
  const source = path.join(repoDir, 'source');
  if (!fs.existsSync(source)) {
    git(sourceClone, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', source, commit]);
  }
  ownedEntry(source, true);
  ownedEntry(path.join(source, '.git'));
  const gitDir = git(sourceClone, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
  const sourceGitDir = git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
  if (gitDir !== sourceGitDir || checkoutOrigin(source) !== repo ||
      fs.realpathSync(git(source, ['rev-parse', '--show-toplevel']).trimEnd()) !== fs.realpathSync(source)) {
    throw new Error(`Base source is not a worktree of the configured source clone: ${source}`);
  }
  removeAbandonedBuildDirs(source, BUILD_STATE_NAME, true);
  if (git(source, ['rev-parse', 'HEAD']).trim() !== commit && !git(source, STATUS_ARGS)) {
    git(source, ['-c', 'core.hooksPath=/dev/null', 'checkout', '--detach', '--quiet', '--no-overwrite-ignore', commit]);
  }
  return source;
}

function requireCleanSource(source: string, commit: string): void {
  if (git(source, ['rev-parse', 'HEAD']).trim() !== commit ||
      git(source, ['ls-files', '-v', '-z']).split('\0').some(row => /^[a-zS] /.test(row)) || git(source, STATUS_ARGS)) {
    throw new Error(`Base source is not a clean, full worktree at ${commit}: ${source}`);
  }
}

export function buildBase(repo: string, options: BuildOptions = {}): Promise<BaseManifest> {
  return buildGeneration(repo, options);
}

export function updateBase(repo: string, parent: string, generation?: string): Promise<BaseManifest> {
  return buildGeneration(repo, { generation }, parent);
}

async function buildGeneration(repo: string, options: BuildOptions, parentId?: string): Promise<BaseManifest> {
  const generation = options.generation ?? randomUUID();
  if (!generationName(generation)) throw new Error(`Invalid base generation identifier: ${generation}`);
  if (parentId !== undefined && !generationName(parentId)) throw new Error(`Invalid parent generation identifier: ${parentId}`);
  const config = readSharedConfig();
  const entry = config?.repositories.find(repository => repository.repo === repo);
  if (!config || !entry?.sourceClone) throw new Error(`No source clone is configured for shared CodeGraph repository ${repo}`);
  const sourceClone = fs.realpathSync(entry.sourceClone);
  if (checkoutOrigin(sourceClone) !== repo || fs.realpathSync(git(sourceClone, ['rev-parse', '--show-toplevel']).trimEnd()) !== sourceClone) {
    throw new Error(`Configured source is not a Git checkout root with origin ${repo}`);
  }

  ownedDirectory(config.store);
  const releaseStore = holdLock(path.join(config.store, 'build.lock'), 'try-exclusive');
  const memory = openBaseBuildMemory();
  let releaseParent: (() => void) | undefined;
  let releaseSource: (() => void) | undefined;
  try {
    let repoDir = config.store;
    for (const segment of repo.split('/')) {
      repoDir = path.join(repoDir, segment);
      ownedDirectory(repoDir);
    }
    const destination = generationDirectory(repoDir, generation);
    try {
      fs.lstatSync(destination);
      throw new Error(`Base generation ${generation} already exists`);
    } catch (error) { if (!missing(error)) throw error; }
    const bases = path.join(repoDir, 'bases');
    ownedDirectory(bases);
    removeAbandonedBuildDirs(bases, BUILD_STAGE_NAME);

    const commit = parentId === undefined ? resolveCommit(sourceClone, entry.defaultBranch, options.commit)
      : git(sourceClone, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    let parent: { manifest: BaseManifest; database: string } | undefined;
    let source: string;
    if (parentId === undefined) {
      source = privateSource(sourceClone, repoDir, repo, commit);
    } else {
      const parentDir = generationDirectory(repoDir, parentId);
      ownedEntry(parentDir, true);
      releaseParent = holdLock(path.join(parentDir, 'lease'), 'shared');
      const manifest = readManifest(repoDir, parentId);
      if (manifest.repo !== repo) throw new Error('Parent base belongs to another repository');
      if (!manifest.extractionContextDigest) {
        throw new BaseInvariantError('extraction_context', 'The parent base has no extraction context digest');
      }
      const database = path.join(parentDir, 'codegraph.db');
      ownedEntry(database);
      parent = { manifest, database };
      source = sourceClone;
      const gitDir = git(source, ['rev-parse', '--absolute-git-dir']).trimEnd();
      releaseSource = holdLock(path.join(gitDir, 'codegraph-base-update.lock'), 'try-exclusive');
      removeAbandonedBuildDirs(source, BUILD_STATE_NAME, true);
    }
    requireCleanSource(source, commit);
    const tree = git(source, ['rev-parse', `${commit}^{tree}`]).trim();
    const staged = fs.mkdtempSync(path.join(bases, '.building-'));
    try {
      const manifest = await indexGeneration(source, staged, repo, generation, commit, tree, parent, memory?.sample);
      requireCleanSource(source, commit);
      const database = path.join(staged, 'codegraph.db');
      const { db } = createDatabase(database);
      try {
        verifyBaseInvariants(db, manifest.files);
        memory?.sample();
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint.busy !== 0 || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
          throw new Error('Could not seal base in rollback-journal mode');
        }
      } finally { db.close(); }
      for (const suffix of ['-wal', '-shm', '-journal']) {
        if (fs.existsSync(database + suffix)) throw new Error('Sealed base still has SQLite sidecars');
      }
      fs.chmodSync(database, 0o400);
      fsyncPath(database);
      atomicWrite(path.join(staged, 'manifest.json'), JSON.stringify(manifest));
      const lease = path.join(staged, 'lease');
      atomicWrite(lease, '');
      ownedDirectory(path.join(repoDir, 'overlays'));
      // GC can enumerate the new generation as soon as the directory is renamed.
      const release = holdLock(lease, 'shared');
      try {
        fs.renameSync(staged, destination);
        fsyncPath(bases);
        atomicWrite(path.join(repoDir, 'newest'), `${generation}\n`);
      } finally { release(); }
      return manifest;
    } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  } finally {
    releaseSource?.();
    releaseParent?.();
    releaseStore();
    memory?.finish();
  }
}

async function indexGeneration(
  source: string, staged: string, repo: string, generation: string, commit: string, tree: string,
  parent?: { manifest: BaseManifest; database: string },
  onProgress?: () => void,
): Promise<BaseManifest> {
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
    fs.writeFileSync(path.join(buildState, BUILD_STATE_OWNER), '', { flag: 'wx', mode: 0o600 });
    fsyncPath(buildState);
    const configInputs: InputWitness[] = [];
    let configBytes: Buffer | null = null;
    const configText = createInputReader(source, witness => { configInputs.push(witness); }, {
      observe: (_operation, answer) => { configBytes = Buffer.isBuffer(answer) ? answer : null; },
    }).readText(PROJECT_CONFIG_FILENAME);
    releaseConfig = useSealedProjectConfig(source, configText);
    const capturedConfig = { path: PROJECT_CONFIG_FILENAME, bytes: configBytes };
    const delta = parent && compareSnapshot(source, {
      commit: parent.manifest.commit, inputs: parent.manifest.extractionInputs, blobs: {}, files: parent.manifest.files,
    }, 'commit', capturedConfig);
    const before = delta?.snapshot ?? snapshot(source, 'commit', capturedConfig);
    const verifySource = admitSourceReads(source, before.inputs);
    prepareInputRecording(buildState, before.inputs);
    process.env[RECORD_SHARED_INPUTS] = '1';
    const recording = openInputRecording(source, admitSourceReads)!;
    for (const witness of configInputs) recording.record(witness);
    const supervision = installCommandSupervision('init', { progressPaths: [workingDb, `${workingDb}-wal`] });
    let context: string | undefined;
    try {
      const graph = await CodeGraph.init(source);
      try {
        const result = await graph.indexAll({
          captureRawFacts: true,
          captureReferenceWitnesses: true,
          onProgress,
          prepareExtraction: (db, orchestrator, queries) => {
            const reuse = parent && delta && reuseBaseExtraction(db, queries, parent.database, parent.manifest, delta);
            return {
              close: reuse?.close,
              selection: {
                ...reuse?.selection,
                sourceScan: authorizedSourceScan(source, before.inputs),
                verifyRead: (file, bytes, stats) => verifySource(file, bytes, true, stats.size),
                beforeParse: () => {
                  context = extractionContextDigest(source, before, orchestrator);
                  if (parent && context !== parent.manifest.extractionContextDigest) {
                    throw new BaseInvariantError('extraction_context', 'Extraction context differs from the parent base');
                  }
                },
              },
            };
          },
        });
        if (!result.success || result.filesErrored || graph.getIndexState() !== 'complete' || !result.filesIndexed || !context) {
          throw new Error(`Base build is incomplete: indexed ${result.filesIndexed}, errors ${result.filesErrored}, state ${graph.getIndexState()}`);
        }
      } finally { graph.close(); }
    } finally { supervision.stop(); }
    onProgress?.();
    delete process.env[RECORD_SHARED_INPUTS];
    const resolutionInputs = readInputRecording(buildState);
    const { db } = createDatabase(workingDb);
    let after: ReturnType<typeof snapshot>;
    let files: BaseManifest['files'];
    try {
      sealBaseSynthesisEdgeSpan(db);
      await sealReferenceSourceReceipts(db, source, new Map(before.inputs), verifySource);
      after = snapshot(source, 'commit');
      const changed = firstDifferentInput(before.inputs, after.inputs);
      if (changed !== undefined) {
        throw new Error(`Private base source changed during its build: ${changed}`);
      }
      for (const witness of resolutionInputs) {
        if (!replayInput(source, witness)) throw new Error(`Resolver input changed during the base build: ${witness.op.path}`);
      }
      const put = db.prepare('INSERT INTO project_metadata(key,value,updated_at) VALUES (?,?,?)');
      db.transaction(() => {
        put.run(META.repo, repo, Date.now());
        put.run(META.generation, generation, Date.now());
        put.run(META.engine, engineId, Date.now());
      })();
      files = db.prepare(BASE_FILE_ROWS).all().map(file => ({ ...file, blob: after.blobs.get(file.path) ?? null }));
    } finally { db.close(); }
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (fs.existsSync(workingDb + suffix)) throw new Error('Private base still has SQLite sidecars');
    }
    const materialize = startSharedPhase('base-materialize');
    const database = path.join(staged, 'codegraph.db');
    try { fs.renameSync(workingDb, database); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      fs.copyFileSync(workingDb, database, fs.constants.COPYFILE_EXCL);
    }
    materialize();
    return {
      repo, generation, parent: parent?.manifest.generation ?? null, commit, tree, engine,
      extractionInputs: after.inputs, extractionContextDigest: context, resolutionInputs, files,
    };
  } finally {
    releaseConfig?.();
    if (dirSetting === undefined) delete process.env.CODEGRAPH_DIR;
    else process.env.CODEGRAPH_DIR = dirSetting;
    if (recordingSetting === undefined) delete process.env[RECORD_SHARED_INPUTS];
    else process.env[RECORD_SHARED_INPUTS] = recordingSetting;
    if (ownsBuildState) fs.rmSync(buildState, { recursive: true, force: true });
  }
}

export function processWriteBytes(): number | null {
  if (process.platform !== 'linux') return null;
  try {
    const match = /^write_bytes:\s+(\d+)$/m.exec(fs.readFileSync('/proc/self/io', 'utf8'));
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isSafeInteger(value) ? value : null;
  } catch { return null; }
}
