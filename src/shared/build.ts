import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import CodeGraph from '../index';
import { createDatabase } from '../db/sqlite-adapter';
import { installCommandSupervision } from '../bin/command-supervision';
import { PROJECT_CONFIG_FILENAME, useSealedProjectConfig } from '../project-config';
import { createInputReader, replayInput, type InputWitness } from '../resolution/input-reader';
import { openBaseBuildMemory } from './base-build-progress';
import { BaseInvariantError, BASE_FILE_ROWS, verifyBaseInvariants } from './base-invariants';
import { reuseBaseExtraction, type BaseExtractionReuse } from './base-reuse';
import { checkoutOrigin, consumerConfigPath, git, readSharedConfig, resolveSharedStore, type SharedCheckout, type SharedRepository } from './config';
import { extractionContextDigest } from './extraction-context';
import { atomicWrite, fsyncPath, holdLock, holdRepositoryFetchLock, missing, ownedDirectory, ownedEntry, type HeldFileLock } from './files';
import { startSharedPhase } from './phases';
import { sealReferenceSourceReceipts } from './reference-source-receipts';
import { sealBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import { admitSourceReads, authorizedSourceScan, compareSnapshot, firstDifferentInput, snapshot, withoutGitFetch } from './snapshot';
import { checkBaseForRelease, checkLocalBase, checkStoredBaseMetadata, engine, engineId, generationDirectory,
  generationName, hasWithdrawalTombstone, META, newest, readManifest, SharedIndexError, type BaseManifest } from './store';
import { openInputRecording, prepareInputRecording, readInputRecording, RECORD_SHARED_INPUTS } from './witnesses';

const BUILD_STAGE_NAME = /^\.building-[a-zA-Z0-9]{6}$/;
const STATUS_ARGS = ['status', '--porcelain=v1', '--untracked-files=normal', '-z'];

interface BuildOptions {
  commit?: string;
  generation?: string;
}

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

interface PublicationRecovery {
  pending: PendingNewest;
  fetchLockRoot: string;
  previousLease?: HeldFileLock;
}

function holdRollbackBase(checkout: SharedCheckout, generation: string | null): HeldFileLock | undefined {
  if (!generation) return undefined;
  try {
    checkLocalBase(checkout, generation);
    // Collection takes fetch.lock first. Never wait on a generation lock
    // while we hold fetch.lock during installation.
    return holdLock(path.join(generationDirectory(checkout.repoDir, generation), 'lease'), 'try-shared', { verifyEntry: true });
  } catch (error) {
    if (missing(error) || (error instanceof SharedIndexError && error.state === 'base-withdrawn')) return undefined;
    throw error;
  }
}

function restoreNewest(checkout: SharedCheckout, recovery: PublicationRecovery): void {
  const { repoDir } = checkout;
  const { pending: { generation, previous }, fetchLockRoot, previousLease } = recovery;
  if (newest(repoDir) !== generation) return;
  let fallback: string | null = null;
  if (previous && previousLease) {
    try {
      checkBaseForRelease(checkout, previous);
      if (readManifest(repoDir, previous).repo === checkout.repository.repo) {
        const filename = path.join(generationDirectory(repoDir, previous), 'codegraph.db');
        const { db } = createDatabase(filename, { readOnly: true });
        try { checkStoredBaseMetadata(db, checkout.repository.repo, previous); } finally { db.close(); }
        fallback = previous;
      }
    } catch {
      // An unverified predecessor cannot become newest.
    }
  }
  const releaseFetch = holdRepositoryFetchLock(fetchLockRoot, checkout.repository.repo);
  try {
    if (newest(repoDir) !== generation) return;
    if (fallback) {
      try {
        previousLease?.revalidate();
        checkLocalBase(checkout, fallback);
      } catch {
        fallback = null;
      }
    }
    const filename = path.join(repoDir, 'newest');
    if (fallback) {
      atomicWrite(filename, `${fallback}\n`);
    } else {
      fs.unlinkSync(filename);
      fsyncPath(repoDir);
    }
  } finally { releaseFetch(); }
}

async function reportBuiltBase(
  checkout: SharedCheckout, generation: string, report?: ReportBase,
  recovery?: PublicationRecovery,
): Promise<BaseManifest> {
  const { repoDir } = checkout;
  const newestPath = path.join(repoDir, 'newest');
  let release: (() => void) | undefined;
  try {
    checkBaseForRelease(checkout, generation);
    release = holdLock(path.join(generationDirectory(checkout.repoDir, generation), 'lease'), 'shared', { verifyEntry: true });
    checkLocalBase(checkout, generation);
    const manifest = readManifest(checkout.repoDir, generation);
    if (manifest.repo !== checkout.repository.repo) throw new Error('Published base belongs to another repository');
    checkBaseForRelease(checkout, generation);
    if (report) await report(manifest, checkout);
    else checkBaseForRelease(checkout, generation);
    if (recovery) {
      try {
        clearPendingNewest(repoDir);
      } catch (error) {
        console.warn(`Could not clear pending publication for ${newestPath}: ${String(error)}`);
      }
    }
    return manifest;
  } catch (error) {
    if (recovery) rollbackNewest(checkout, recovery);
    throw error;
  } finally {
    release?.();
  }
}

function rollbackNewest(checkout: SharedCheckout, recovery: PublicationRecovery): void {
  try {
    restoreNewest(checkout, recovery);
    clearPendingNewest(checkout.repoDir);
  } catch (error) {
    console.warn(`Could not restore newest generation at ${checkout.repoDir}: ${String(error)}`);
  }
}

function removeAbandonedBuildDirs(bases: string): void {
  for (const name of fs.readdirSync(bases)) {
    if (!BUILD_STAGE_NAME.test(name)) continue;
    const directory = path.join(bases, name);
    ownedEntry(directory, true);
    fs.rmSync(directory, { recursive: true });
  }
}

function requireUnusedGeneration(directories: readonly string[], destination: string, generation: string): void {
  try {
    for (const directory of directories) ownedEntry(directory, true);
    fs.lstatSync(destination);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  throw new Error(`Base generation ${generation} already exists`);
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

function privateSource(sourceClone: string, staged: string, commit: string): string {
  const source = path.join(staged, 'source');
  const env = { ...process.env };
  for (const name of git(sourceClone, ['rev-parse', '--local-env-vars']).trim().split('\n')) delete env[name];
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  const privateGit = (root: string, args: string[]) => execFileSync('git', ['-C', root, ...args], {
    env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const format = git(sourceClone, ['rev-parse', '--show-object-format']).trim();
  privateGit(staged, ['init', '--quiet', '--template=', `--object-format=${format}`, source]);
  const gitDir = path.join(source, '.git');
  ownedEntry(gitDir, true);

  // Git falls back to copying objects when cloning a shallow source with --shared.
  const objects = git(sourceClone, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trimEnd();
  if (objects.includes('\n')) throw new Error('Git object directory contains a newline');
  fs.writeFileSync(path.join(gitDir, 'objects', 'info', 'alternates'), `${objects}\n`, { flag: 'wx' });
  const shallow = git(sourceClone, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']).trimEnd();
  try { fs.copyFileSync(shallow, path.join(gitDir, 'shallow'), fs.constants.COPYFILE_EXCL); }
  catch (error) { if (!missing(error)) throw error; }

  privateGit(source, ['config', '--local', 'core.excludesFile', '/dev/null']);
  privateGit(source, [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null',
    'checkout', '--quiet', '--detach', commit,
  ]);
  return source;
}

function requireCleanSource(source: string, commit: string): void {
  if (git(source, ['rev-parse', 'HEAD']).trim() !== commit ||
      git(source, ['ls-files', '-v', '-z']).split('\0').some(row => /^[a-zS] /.test(row)) || git(source, STATUS_ARGS)) {
    throw new Error(`Base source is not a clean, full worktree at ${commit}: ${source}`);
  }
}

function requireDefaultBranchOrDetached(source: string, defaultBranch: string): void {
  let ref: string;
  try { ref = git(source, ['symbolic-ref', '--quiet', 'HEAD']).trimEnd(); }
  catch (error) {
    if (error && typeof error === 'object' && 'status' in error && error.status === 1) return;
    throw error;
  }
  if (ref !== `refs/heads/${defaultBranch}`) {
    const branch = ref.replace(/^refs\/heads\//, '');
    throw new Error(`Base update source is on branch ${branch}, but its configured default branch is ${defaultBranch}`);
  }
}

export function buildBase(repo: string, options: BuildOptions = {}, report?: ReportBase): Promise<BaseManifest> {
  return buildGeneration(repo, options, undefined, report);
}

export function updateBase(repo: string, parent: string, generation?: string, report?: ReportBase): Promise<BaseManifest> {
  return buildGeneration(repo, { generation }, parent, report);
}

async function buildGeneration(repo: string, options: BuildOptions, parentId?: string, report?: ReportBase): Promise<BaseManifest> {
  const generation = options.generation ?? randomUUID();
  if (!generationName(generation)) throw new Error(`Invalid base generation identifier: ${generation}`);
  if (parentId !== undefined && !generationName(parentId)) throw new Error(`Invalid parent generation identifier: ${parentId}`);
  const config = readSharedConfig();
  const filename = consumerConfigPath();
  const entry = config?.repositories.find(repository => repository.repo === repo);
  if (!config || !filename || !entry) throw new Error(`Repository is not configured for shared CodeGraph: ${repo}`);
  if (!entry.sourceClone) throw new Error(`A configured sourceClone is required to build a base for ${repo}`);
  const { fetchLockRoot } = resolveSharedStore(config.store);

  const directories = [config.store];
  for (const segment of repo.split('/')) directories.push(path.join(directories.at(-1)!, segment));
  const repoDir = directories.at(-1)!;
  const bases = path.join(repoDir, 'bases');
  directories.push(bases);
  const destination = generationDirectory(repoDir, generation);
  requireUnusedGeneration(directories, destination, generation);

  const sourceClone = fs.realpathSync(entry.sourceClone);
  if (checkoutOrigin(sourceClone) !== repo) throw new Error(`Configured source does not have origin ${repo}`);
  if (fs.realpathSync(git(sourceClone, ['rev-parse', '--show-toplevel']).trimEnd()) !== sourceClone) {
    throw new Error(`Configured source is not a Git checkout root with origin ${repo}`);
  }
  const checkout: SharedCheckout = { root: sourceClone, store: config.store, repository: entry, repoDir,
    consumerRoot: path.dirname(filename) };

  ownedDirectory(config.store);
  const releaseStore = holdLock(path.join(config.store, 'build.lock'), 'try-exclusive');
  const memory = openBaseBuildMemory();
  let releaseParent: (() => void) | undefined;
  try {
    requireUnusedGeneration(directories, destination, generation);
    for (const directory of directories.slice(1)) ownedDirectory(directory);
    const pending = readPendingNewest(repoDir);
    if (pending) {
      if (newest(repoDir) === pending.generation) {
        const previousLease = holdRollbackBase(checkout, pending.previous);
        try { await reportBuiltBase(checkout, pending.generation, undefined, { pending, fetchLockRoot, previousLease }); }
        finally { previousLease?.(); }
      } else clearPendingNewest(repoDir);
    }
    removeAbandonedBuildDirs(bases);

    const commit = withoutGitFetch(() => {
      if (parentId === undefined) return resolveCommit(sourceClone, entry.defaultBranch, options.commit);
      const head = git(sourceClone, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
      requireCleanSource(sourceClone, head);
      requireDefaultBranchOrDetached(sourceClone, entry.defaultBranch);
      return head;
    });
    let parent: { manifest: BaseManifest; database: string } | undefined;
    if (parentId !== undefined) {
      if (hasWithdrawalTombstone(repoDir, parentId)) throw new SharedIndexError('base-withdrawn', `Parent base ${parentId} was withdrawn`);
      const parentDir = generationDirectory(repoDir, parentId);
      ownedEntry(parentDir, true);
      releaseParent = holdLock(path.join(parentDir, 'lease'), 'shared', { verifyEntry: true });
      const manifest = readManifest(repoDir, parentId, 'update-parent');
      if (manifest.repo !== repo) throw new Error('Parent base belongs to another repository');
      if (manifest.repositoryId !== entry.repositoryId) throw new Error('Parent base has a different GitHub repository ID');
      if (!manifest.extractionContextDigest) {
        throw new BaseInvariantError('extraction_context', 'The parent base has no extraction context digest');
      }
      const database = path.join(parentDir, 'codegraph.db');
      ownedEntry(database);
      parent = { manifest, database };
    }
    const staged = fs.mkdtempSync(path.join(bases, '.building-'));
    try {
      const source = withoutGitFetch(() => privateSource(sourceClone, staged, commit));
      requireCleanSource(source, commit);
      const tree = git(source, ['rev-parse', `${commit}^{tree}`]).trim();
      const manifest = await indexGeneration(source, staged, entry, generation, commit, tree, parent, memory?.sample);
      requireCleanSource(source, commit);
      if (parent) withoutGitFetch(() => {
        requireCleanSource(sourceClone, commit);
        requireDefaultBranchOrDetached(sourceClone, entry.defaultBranch);
      });
      fs.rmSync(source, { recursive: true });
      const database = path.join(staged, 'codegraph.db');
      const { db } = createDatabase(database);
      try {
        verifyBaseInvariants(db, manifest);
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
      const release = holdLock(lease, 'shared', { verifyEntry: true });
      let recovery: PublicationRecovery | undefined;
      try {
        const releaseFetch = holdRepositoryFetchLock(fetchLockRoot, repo);
        try {
          if (hasWithdrawalTombstone(repoDir, generation)) throw new SharedIndexError('base-withdrawn', `Base ${generation} was withdrawn`);
          if (parentId !== undefined && hasWithdrawalTombstone(repoDir, parentId)) {
            throw new SharedIndexError('base-withdrawn', `Parent base ${parentId} was withdrawn`);
          }
          fs.renameSync(staged, destination);
          fsyncPath(bases);
          const pending = { generation, previous: newest(repoDir) };
          recovery = { pending, fetchLockRoot, previousLease: holdRollbackBase(checkout, pending.previous) };
          atomicWrite(path.join(repoDir, NEWEST_PENDING), JSON.stringify(pending));
          atomicWrite(path.join(repoDir, 'newest'), `${generation}\n`);
        } finally { releaseFetch(); }
      } catch (error) {
        try { if (recovery) rollbackNewest(checkout, recovery); }
        finally {
          try { recovery?.previousLease?.(); } finally { release(); }
        }
        throw error;
      }
      try { return await reportBuiltBase(checkout, generation, report, recovery); }
      finally {
        try { recovery?.previousLease?.(); } finally { release(); }
      }
    } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  } finally {
    releaseParent?.();
    releaseStore();
    memory?.finish();
  }
}

async function indexGeneration(
  source: string, staged: string, { repo, repositoryId }: SharedRepository, generation: string, commit: string, tree: string,
  parent?: { manifest: BaseManifest; database: string },
  onProgress?: () => void,
): Promise<BaseManifest> {
  const dirSetting = process.env.CODEGRAPH_DIR;
  const recordingSetting = process.env[RECORD_SHARED_INPUTS];
  const buildState = fs.mkdtempSync(path.join(source, '.codegraph-build-'));
  process.env.CODEGRAPH_DIR = path.basename(buildState);
  const workingDb = getDatabasePath(source);
  let releaseConfig: (() => void) | undefined;
  try {
    // Detection, extraction and the first committed snapshot must agree on these captured bytes.
    const configInputs: InputWitness[] = [];
    let configBytes: Buffer | null = null;
    const configText = createInputReader(source, witness => { configInputs.push(witness); }, {
      observe: (_operation, answer) => { configBytes = Buffer.isBuffer(answer) ? answer : null; },
    }).readText(PROJECT_CONFIG_FILENAME);
    releaseConfig = useSealedProjectConfig(source, configText);
    const capturedConfig = {
      path: PROJECT_CONFIG_FILENAME,
      bytes: configBytes,
      confirmAbsent: () => configInputs.every(witness => replayInput(source, witness)),
    };
    const delta = parent && compareSnapshot(source, {
      commit: parent.manifest.commit, inputs: parent.manifest.extractionInputs, blobs: {}, files: parent.manifest.files,
    }, 'commit', capturedConfig);
    const before = delta?.snapshot ?? snapshot(source, 'commit', capturedConfig);
    const emptyScope = before.sourcePaths.length === 0;
    const verifySource = admitSourceReads(source, before.inputs);
    prepareInputRecording(buildState, before.inputs);
    process.env[RECORD_SHARED_INPUTS] = '1';
    const recording = openInputRecording(source, admitSourceReads)!;
    for (const witness of configInputs) recording.record(witness);
    const supervision = installCommandSupervision('init', { progressPaths: [workingDb, `${workingDb}-wal`] });
    let context: string | undefined;
    let reuse: BaseExtractionReuse | undefined;
    try {
      const graph = await CodeGraph.init(source);
      try {
        const result = await graph.indexAll({
          captureRawFacts: true,
          captureReferenceWitnesses: true,
          onProgress,
          prepareExtraction: (db, orchestrator, queries) => {
            reuse = parent && delta && reuseBaseExtraction(db, queries, parent.database, parent.manifest, delta);
            return {
              close: reuse?.close,
              selection: {
                ...reuse?.selection,
                sourceScan: authorizedSourceScan(source, before.inputs),
                verifyRead: (file, bytes, stats) => verifySource(file, bytes, true, stats.size),
                beforeParse: () => {
                  context = extractionContextDigest(source);
                  if (parent && context !== parent.manifest.extractionContextDigest &&
                    extractionContextDigest(source, 'legacy') !== parent.manifest.extractionContextDigest) {
                    throw new BaseInvariantError('extraction_context', 'Extraction context differs from the parent base');
                  }
                  reuse?.markChangedExtraction((file, language, stored) => orchestrator.matchesExtractionSignature(file, language, stored));
                },
              },
            };
          },
        });
        const indexedScope = emptyScope
          ? result.filesDiscovered === 0 && result.filesIndexed === 0
          : result.filesIndexed > 0;
        if (!result.success || result.filesErrored || graph.getIndexState() !== 'complete' || !indexedScope || !context) {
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
      if ((files.length === 0) !== emptyScope) {
        throw new BaseInvariantError('manifest_files', 'Base file rows disagree with the scanned scope');
      }
    } finally { db.close(); }
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (fs.existsSync(workingDb + suffix)) throw new Error('Private base still has SQLite sidecars');
    }
    const materialize = startSharedPhase('base-materialize');
    const database = path.join(staged, 'codegraph.db');
    fs.renameSync(workingDb, database);
    materialize();
    fs.rmSync(buildState, { recursive: true });
    return {
      repo, generation, parent: parent?.manifest.generation ?? null, commit, tree, engine,
      ...(repositoryId === undefined ? {} : { repositoryId }),
      extractionInputs: after.inputs, extractionContextDigest: context, resolutionInputs, files,
      ...(emptyScope ? { emptyScope: true } : {}),
      ...(reuse ? { reparsedRetainedFiles: reuse.reparsedRetainedFiles } : {}),
    };
  } finally {
    releaseConfig?.();
    if (dirSetting === undefined) delete process.env.CODEGRAPH_DIR;
    else process.env.CODEGRAPH_DIR = dirSetting;
    if (recordingSetting === undefined) delete process.env[RECORD_SHARED_INPUTS];
    else process.env[RECORD_SHARED_INPUTS] = recordingSetting;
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
