import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import CodeGraph from '../index';
import { createDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir } from '../directory';
import { installCommandSupervision } from '../bin/command-supervision';
import { PROJECT_CONFIG_FILENAME, useSealedProjectConfig } from '../project-config';
import { createInputReader } from '../resolution/input-reader';
import { checkoutOrigin, git, readSharedConfig } from './config';
import { atomicWrite, fsyncPath, holdLock, ownedDirectory, ownedEntry } from './files';
import { admitSourceReads, firstDifferentInput, snapshot } from './snapshot';
import { type BaseManifest, engine, engineId, generationDirectory, META, newest, readReusableBase } from './store';
import { collectInputWitnesses, replayInput } from './witnesses';
import { reportWindow } from './phases';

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

export async function buildBase(repo: string): Promise<BaseManifest> {
  const config = readSharedConfig();
  const entry = config?.repositories.find((repository) => repository.repo === repo);
  if (!config || !entry) throw new Error(`Repository is not configured for shared CodeGraph: ${repo}`);
  const { sourceClone, defaultBranch } = entry;
  if (checkoutOrigin(sourceClone) !== repo) throw new Error(`Configured source does not have origin ${repo}`);
  git(sourceClone, ['check-ref-format', `refs/heads/${defaultBranch}`]);
  ownedDirectory(config.store);
  const release = holdLock(path.join(config.store, 'build.lock'), 'try-exclusive');
  try {
    const [host, owner, name] = repo.split('/');
    if (!host || !owner || !name) throw new Error(`Invalid configured repository: ${repo}`);
    const hostDir = path.join(config.store, host);
    const ownerDir = path.join(hostDir, owner);
    const repoDir = path.join(ownerDir, name);
    for (const dir of [hostDir, ownerDir, repoDir]) ownedDirectory(dir);
    const remoteRef = `refs/remotes/origin/${defaultBranch}`;
    const localRef = `refs/heads/${defaultBranch}`;
    const refs = git(sourceClone, ['for-each-ref', '--format=%(refname)', remoteRef, localRef]).trim().split('\n');
    const ref = refs.includes(remoteRef) ? remoteRef : localRef;
    const commit = git(sourceClone, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
    const published = newest(repoDir);
    if (published) {
      const manifest = readReusableBase(repoDir, published, repo);
      if (manifest?.commit === commit) return manifest;
    }

    const source = path.join(repoDir, 'source');
    const bases = path.join(repoDir, 'bases');
    ownedDirectory(bases);
    removeAbandonedBuildDirs(bases, BUILD_STAGE_NAME);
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
    process.env.CODEGRAPH_DIR = `.codegraph-build-${generation}`;
    const buildState = getCodeGraphDir(source);
    const workingDb = getDatabasePath(source);
    let ownsBuildState = false;
    let releaseConfig: (() => void) | undefined;
    try {
      fs.mkdirSync(buildState, { mode: 0o700 });
      ownsBuildState = true;
      const recording = collectInputWitnesses();
      let configBytes: Buffer | undefined;
      const configText = createInputReader(source, (operation, answer) => {
        if (Buffer.isBuffer(answer)) configBytes = answer;
        recording.record(operation, answer);
      }).readText(PROJECT_CONFIG_FILENAME);
      releaseConfig = useSealedProjectConfig(source, configText);
      const before = snapshot(source);
      const admit = admitSourceReads(source, before.inputs);
      if (configBytes) admit(PROJECT_CONFIG_FILENAME, configBytes);
      if (!replayInput(source, recording.witnesses()[0]!)) {
        throw new Error('Project configuration changed before the base build');
      }
      let changedDuringRead: string | undefined;
      const verifyText = (file: string, bytes: Buffer | null, indexed?: boolean, size?: number): boolean => {
        if (bytes === null && indexed === undefined) return false;
        try { return admit(file, bytes, indexed, size); }
        catch (error) {
          changedDuringRead ??= file;
          throw error;
        }
      };
      const supervision = installCommandSupervision('init', { progressPaths: [workingDb, `${workingDb}-wal`] });
      try {
        const graph = await CodeGraph.init(source, { sharedBuild: {
          record: recording.record,
          verifyText: (file, bytes) => verifyText(file, bytes),
          verifySource: (file, bytes, size) => { verifyText(file, bytes, true, size); },
          sourceReadFailed: (file) => { changedDuringRead ??= file; },
        } });
        try {
          const result = await graph.indexAll();
          if (!result.success || result.filesErrored || graph.getIndexState() !== 'complete' || !result.filesIndexed) {
            throw new Error(`Base build is incomplete: indexed ${result.filesIndexed}, errors ${result.filesErrored}, state ${graph.getIndexState()}`);
          }
        } finally { graph.close(); }
      } finally { supervision.stop(); }
      if (changedDuringRead !== undefined) throw new Error(`Source input changed during the base build: ${changedDuringRead}`);
      const resolutionInputs = recording.witnesses();
      releaseConfig();
      releaseConfig = undefined;
      const after = snapshot(source);
      const changed = firstDifferentInput(before.inputs, after.inputs);
      if (changed !== undefined) throw new Error(`Private base source changed during its build: ${changed}`);
      if (before.sourcePaths.length !== after.sourcePaths.length ||
          before.sourcePaths.some((file, index) => file !== after.sourcePaths[index])) {
        throw new Error('Source discovery order changed during the base build');
      }
      for (const witness of resolutionInputs) {
        if (!replayInput(source, witness)) throw new Error(`Resolver input changed during the base build: ${witness.op.path}`);
      }
      const { db } = createDatabase(workingDb);
      let files: BaseManifest['files'];
      try {
        const put = db.prepare('INSERT INTO project_metadata(key,value,updated_at) VALUES (?,?,?)');
        db.transaction(() => {
          put.run(META.repo, repo, Date.now());
          put.run(META.generation, generation, Date.now());
          put.run(META.engine, engineId, Date.now());
        })();
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint.busy !== 0 || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
          throw new Error('Could not seal base in rollback-journal mode');
        }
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
      reportWindow('base', 'publication', 'start');
      fs.renameSync(staged, generationDirectory(repoDir, generation));
      fsyncPath(bases);
      atomicWrite(path.join(repoDir, 'newest'), `${generation}\n`);
      reportWindow('base', 'publication', 'end');
      return manifest;
    } finally {
      if (dirSetting === undefined) delete process.env.CODEGRAPH_DIR;
      else process.env.CODEGRAPH_DIR = dirSetting;
      releaseConfig?.();
      fs.rmSync(staged, { recursive: true, force: true });
      if (ownsBuildState) fs.rmSync(buildState, { recursive: true, force: true });
    }
  } finally { release(); }
}
