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
import { BaseInvariantError, BASE_FILE_ROWS, verifyBaseInvariants } from './base-invariants';
import type { BaseAttachGuard } from './attachment';
import { reuseBaseExtraction, type BaseExtractionReuse } from './base-reuse';
import { attachImmutableBase } from './attachment';
import { BaseResolutionReplay, matchPostExtractReferences } from './base-resolution-replay';
import { selectBaseResolutionScope, type BaseResolutionScope } from './base-resolution-scope';
import { checkoutOrigin, git, readSharedConfig, resolveSharedStore, type SharedRepository } from './config';
import { extractionContextDigest } from './extraction-context';
import { openBaseBuildMemory, openBaseBuildProgress } from './base-build-progress';
import { sealBaseReadStatistics } from './base-read-statistics';
import { atomicWrite, fsyncPath, holdLock, holdRepositoryFetchLock, missing, ownedDirectory, ownedEntry } from './files';
import { startSharedPhase } from './phases';
import { sealReferenceSourceReceipts } from './reference-source-receipts';
import { sealBaseSynthesisEdgeSpan } from './replay-dependency-schedule';
import { BASE_SOURCE_PATHS } from './replay-source-order';
import { DEPENDENCY_POSTINGS, INPUT_OPERATION_POSTING_KIND, sealBaseUnownedInputOperations } from './resolution-dependencies';
import {
  admitSourceReads, authorizedSourceScan, compareSnapshot, firstDifferentInput, snapshot, snapshotFileDigest, withoutGitFetch,
  type CheckoutDelta, type InputFile,
} from './snapshot';
import { engine, engineId, generationDirectory, generationName, hasWithdrawalMark, META, missingOrWithdrawn, readManifest, SharedIndexError,
  whileNotWithdrawn, type BaseManifest, type WithdrawalScope } from './store';
import { inputOperationKey, openInputRecording, prepareInputRecording, readInputRecording, RECORD_SHARED_INPUTS } from './witnesses';

const BUILD_STAGE_NAME = /^\.building-[a-zA-Z0-9]{6}$/;
const STATUS_ARGS = ['status', '--porcelain=v1', '--untracked-files=normal', '-z'];

interface BuildOptions {
  commit?: string;
  generation?: string;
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

export function buildBase(repo: string, options: BuildOptions = {}): Promise<BaseManifest> {
  return buildGeneration(repo, options);
}

export function updateBase(repo: string, parent: string, generation?: string): Promise<BaseManifest> {
  return buildGeneration(repo, { generation }, parent);
}

/** An admitted update parent; `guard` runs each SQLite attachment of it. */
interface ParentBase {
  manifest: BaseManifest;
  database: string;
  guard: BaseAttachGuard;
}

async function buildGeneration(repo: string, options: BuildOptions, parentId?: string): Promise<BaseManifest> {
  const generation = options.generation ?? randomUUID();
  if (!generationName(generation)) throw new Error(`Invalid base generation identifier: ${generation}`);
  if (parentId !== undefined && !generationName(parentId)) throw new Error(`Invalid parent generation identifier: ${parentId}`);
  const config = readSharedConfig();
  const entry = config?.repositories.find(repository => repository.repo === repo);
  if (!config || !entry?.sourceClone) throw new Error(`No source clone is configured for shared CodeGraph repository ${repo}`);
  const { fetchLockRoot } = resolveSharedStore(config.store);

  const directories = [config.store];
  for (const segment of repo.split('/')) directories.push(path.join(directories.at(-1)!, segment));
  const repoDir = directories.at(-1)!;
  const bases = path.join(repoDir, 'bases');
  directories.push(bases);
  const destination = generationDirectory(repoDir, generation);
  requireUnusedGeneration(directories, destination, generation);

  const sourceClone = fs.realpathSync(entry.sourceClone);
  if (checkoutOrigin(sourceClone) !== repo || fs.realpathSync(git(sourceClone, ['rev-parse', '--show-toplevel']).trimEnd()) !== sourceClone) {
    throw new Error(`Configured source is not a Git checkout root with origin ${repo}`);
  }

  ownedDirectory(config.store);
  const releaseStore = holdLock(path.join(config.store, 'build.lock'), 'try-exclusive');
  const memory = openBaseBuildMemory();
  let releaseParent: (() => void) | undefined;
  try {
    requireUnusedGeneration(directories, destination, generation);
    for (const directory of directories.slice(1)) ownedDirectory(directory);
    removeAbandonedBuildDirs(bases);

    const commit = withoutGitFetch(() => {
      if (parentId === undefined) return resolveCommit(sourceClone, entry.defaultBranch, options.commit);
      const head = git(sourceClone, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
      requireCleanSource(sourceClone, head);
      requireDefaultBranchOrDetached(sourceClone, entry.defaultBranch);
      return head;
    });
    let parent: ParentBase | undefined;
    if (parentId !== undefined) {
      const scope: WithdrawalScope = { store: config.store, repoDir, repository: entry };
      if (hasWithdrawalMark(repoDir, parentId)) throw new SharedIndexError('base-withdrawn', `Parent base ${parentId} was withdrawn`);
      const parentDir = generationDirectory(repoDir, parentId);
      try {
        ownedEntry(parentDir, true);
        releaseParent = holdLock(path.join(parentDir, 'lease'), 'shared');
      } catch (error) {
        // gc may have collected a parent withdrawn since the check above.
        throw missingOrWithdrawn(scope, parentId, error, 'Parent base');
      }
      // Withdrawal writers mark under the repository fetch lock, and gc deletes only a generation
      // whose lease it can take. With the lease held, the manifest read and each SQLite attachment
      // of the parent run under that lock after a final check; the installation check covers later marks.
      const guard: BaseAttachGuard = attach => whileNotWithdrawn(scope, parentId, attach, 'Parent base');
      const manifest = whileNotWithdrawn(scope, parentId, () => readManifest(repoDir, parentId, 'update-parent'), 'Parent base');
      if (manifest.repo !== repo) throw new Error('Parent base belongs to another repository');
      if (manifest.repositoryId !== entry.repositoryId) throw new Error('Parent base has a different GitHub repository ID');
      if (!manifest.extractionContextDigest) {
        throw new BaseInvariantError('extraction_context', 'The parent base has no extraction context digest');
      }
      const database = path.join(parentDir, 'codegraph.db');
      ownedEntry(database);
      parent = { manifest, database, guard };
    }
    const staged = fs.mkdtempSync(path.join(bases, '.building-'));
    try {
      const source = withoutGitFetch(() => privateSource(sourceClone, staged, commit));
      requireCleanSource(source, commit);
      const tree = git(source, ['rev-parse', `${commit}^{tree}`]).trim();
      const manifest = await indexGeneration(source, staged, entry, generation, commit, tree, parent, memory);
      requireCleanSource(source, commit);
      if (parent) withoutGitFetch(() => {
        requireCleanSource(sourceClone, commit);
        requireDefaultBranchOrDetached(sourceClone, entry.defaultBranch);
      });
      fs.rmSync(source, { recursive: true });
      const database = path.join(staged, 'codegraph.db');
      const { db } = createDatabase(database);
      try {
        const invariants = startSharedPhase('base-invariants');
        verifyBaseInvariants(db, manifest);
        invariants();
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint.busy !== 0 || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
          throw new Error('Could not seal base in rollback-journal mode');
        }
        memory?.sample();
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
        const releaseFetch = holdRepositoryFetchLock(fetchLockRoot, repo);
        try {
          if (hasWithdrawalMark(repoDir, generation)) throw new SharedIndexError('base-withdrawn', `Base ${generation} was withdrawn`);
          if (parentId !== undefined && hasWithdrawalMark(repoDir, parentId)) {
            throw new SharedIndexError('base-withdrawn', `Parent base ${parentId} was withdrawn`);
          }
          fs.renameSync(staged, destination);
          fsyncPath(bases);
          atomicWrite(path.join(repoDir, 'newest'), `${generation}\n`);
        } finally { releaseFetch(); }
      } finally { release(); }
      return manifest;
    } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  } finally {
    releaseParent?.();
    releaseStore();
    memory?.finish();
  }
}

async function indexGeneration(
  source: string, staged: string, { repo, repositoryId }: SharedRepository, generation: string, commit: string, tree: string,
  parent?: ParentBase,
  memory?: ReturnType<typeof openBaseBuildMemory>,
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
    const filesChanged = parent && delta ? gitDifferences(source, delta, parent.manifest.extractionInputs) : [];
    // An empty target resolves nothing; the record still names its differences.
    let resolutionScope: BaseResolutionScope | undefined = parent && delta && emptyScope
      ? { filesChanged, resolutionInputs: [], expectedFiles: [], resolvedFiles: [], inScopeFileCount: 0, referenceFileCount: 0 }
      : undefined;
    // Retained resolver inputs whose parent posting includes an unowned read (producer 0).
    const retainedUnowned: InputWitness[] = [];
    let indexedFiles = 0;
    try {
      const graph = await CodeGraph.init(source);
      try {
        const result = await graph.indexAll({
          captureRawFacts: true,
          captureReferenceWitnesses: true,
          onProgress: memory?.sample,
          prepareExtraction: (db, orchestrator, queries) => {
            reuse = parent && delta && reuseBaseExtraction(db, queries, parent.database, parent.manifest, delta, parent.guard);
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
          prepareBaseResolution: parent && delta ? (db, targetFrameworks) => {
            if (!reuse) throw new Error('Base update did not capture its extraction reuse');
            // The scope's reads of the parent attach it under the same withdrawal guard as its reuse.
            attachImmutableBase(db, parent.database, parent.guard);
            const close = () => db.exec('DETACH DATABASE base');
            try {
              // The selection reads each changed path's target nodes from the extraction's
              // copy by path and order (review of 9a6282cd, Medium 5): one search per path,
              // not a scan of every node.
              db.exec('CREATE INDEX IF NOT EXISTS temp.before_nodes_file ON before_nodes(file_path, raw_order)');
              const postExtract = matchPostExtractReferences(db, reuse.retainedReferences);
              resolutionScope = selectBaseResolutionScope(db, {
                filesChanged,
                changedPaths: [...new Set([...delta.added, ...delta.changed, ...delta.deleted, ...reuse.changedExtraction])].sort(),
                inputPaths: [...new Set([...delta.added, ...delta.changed, ...delta.deleted, ...delta.nonIndexed,
                  ...delta.inputDifferences.map(([file]) => file)])].sort(),
                postExtractChanged: postExtract.changed,
                inheritedInputs: parent.manifest.resolutionInputs,
                targetFrameworks,
                root: source,
              });
              // Retained references keep the parent's resolution, so they keep its resolver inputs too,
              // with each input's unowned read: copying only its positive readers would let the next
              // change to it narrow to them (review of 9a6282cd, High 2).
              const unowned = new Set(db.prepare(`SELECT key FROM base.${DEPENDENCY_POSTINGS} WHERE kind = ? AND producer = 0`)
                .all(INPUT_OPERATION_POSTING_KIND).map(row => String(row.key)));
              for (const witness of parent.manifest.resolutionInputs) {
                if (!replayInput(source, witness)) continue;
                recording.record(witness);
                if (unowned.has(inputOperationKey(witness.op))) retainedUnowned.push(witness);
              }
              return { close, replay: new BaseResolutionReplay(db, resolutionScope, reuse.retainedReferences, postExtract.appended) };
            } catch (error) {
              close();
              throw error;
            }
          } : undefined,
        });
        // The scope scan lists paths by extension, so it can list one that the parser skips as
        // not source and stores no row for, such as an MPEG transport stream named `.ts`. A run
        // that took every scanned path and skipped each one built that scope's fresh graph: empty.
        const indexedScope = result.filesIndexed > 0
          ? !emptyScope
          : result.filesDiscovered === before.sourcePaths.length && result.filesSkipped === result.filesDiscovered;
        indexedFiles = result.filesIndexed;
        if (!result.success || result.filesErrored || graph.getIndexState() !== 'complete' || !indexedScope || !context) {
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
      sealBaseUnownedInputOperations(db, resolutionInputs, [...configInputs, ...retainedUnowned]);
      await sealReferenceSourceReceipts(db, source, new Map(before.inputs), verifySource);
      after = snapshot(source, 'commit');
      const changed = firstDifferentInput(before.inputs, after.inputs);
      if (changed !== undefined) {
        throw new Error(`Private base source changed during its build: ${changed}`);
      }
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
      files = db.prepare(BASE_FILE_ROWS).all().map(file => ({ ...file, blob: after.blobs.get(file.path) ?? null }));
      if (emptyScope ? files.length > 0 : files.length === 0 && indexedFiles > 0) {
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
      ...(files.length === 0 ? { emptyScope: true } : {}),
      ...(reuse ? { reparsedRetainedFiles: reuse.reparsedRetainedFiles } : {}),
      ...(resolutionScope ? { resolutionScope } : {}),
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

/**
 * The update's Git differences (plan t3s Build (3)): the paths whose input
 * digest differs from the parent's, less a path whose bytes are unchanged and
 * whose index membership alone moved, as when a scope rule admits or hides it
 * (review of 9a6282cd, Medium 9). The digest hashes every byte, so a same-size
 * edit to an oversized source counts. It omits the file mode, so a mode-only
 * change is not one.
 */
function gitDifferences(source: string, delta: CheckoutDelta, parentInputs: readonly InputFile[]): string[] {
  const prior = new Map(parentInputs);
  const moved = new Set([...delta.added, ...delta.deleted]);
  const files = new Set<string>();
  for (const [file, digest] of delta.inputDifferences) {
    const before = prior.get(file);
    // The digest includes whether the file is in the index scope: try both.
    if (digest !== null && before !== undefined && moved.has(file) &&
        [true, false].some(indexed => snapshotFileDigest(source, file, indexed) === before)) continue;
    files.add(file);
  }
  return [...files].sort();
}
