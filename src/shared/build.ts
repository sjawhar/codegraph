import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createDatabase } from '../db/sqlite-adapter';
import { configuredRepo, git, originOf } from './config';
import { atomicWrite, lockFile, ownedPath, syncPath } from './filesystem';
import { BASE_ID_KEY, baseIdentity, engine, newestBase, requireRepoDirectory, SharedIndexError, type Manifest, type ManifestFile } from './generation';
import { dirtyPaths, snapshotDifferences, verifyResolverInputs } from './snapshot';

export async function buildBase(repo: string, index: (root: string, dbPath: string) => Promise<void>): Promise<{ generation: string; commit: string; reused: boolean }> {
  const config = configuredRepo(repo);
  if (originOf(config.sourceClone) !== config.repo) {
    throw new Error(`Configured sourceClone does not have origin ${repo}: ${config.sourceClone}`);
  }
  requireRepoDirectory(config, true);
  const unlock = lockFile(path.join(config.store, 'build.lock'), true);
  if (!unlock) throw new Error('CodeGraph build.lock is held by another build');
  try {
    try {
      const { manifest } = newestBase(config);
      return { generation: manifest.generation, commit: manifest.commit, reused: true };
    } catch (error) {
      if (!(error instanceof SharedIndexError) || !['base-missing', 'incompatible'].includes(error.state)) throw error;
    }
    const canonical = config.sourceClone;
    git(canonical, ['check-ref-format', `refs/heads/${config.defaultBranch}`]);
    let commit: string;
    try {
      commit = git(canonical, ['rev-parse', '--verify', `refs/remotes/origin/${config.defaultBranch}^{commit}`]).toString().trim();
    } catch {
      commit = git(canonical, ['rev-parse', '--verify', `refs/heads/${config.defaultBranch}^{commit}`]).toString().trim();
    }
    const tree = git(canonical, ['rev-parse', `${commit}^{tree}`]).toString().trim();
    const source = path.join(config.repoDir, 'source');
    if (!fs.existsSync(source)) {
      git(canonical, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', source, commit]);
    } else {
      ownedPath(source, true);
      const common = (root: string) => fs.realpathSync(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).toString().trimEnd());
      if (!fs.lstatSync(path.join(source, '.git')).isFile() || common(source) !== common(canonical) ||
          git(source, ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim() !== 'HEAD' || dirtyPaths(source, 'HEAD').size > 0) {
        throw new Error(`Refusing to modify a source worktree that is not a clean detached checkout of ${config.repo}: ${source}`);
      }
      if (git(source, ['rev-parse', 'HEAD']).toString().trim() !== commit) {
        git(source, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.sparseCheckout=false', 'switch', '--detach', commit]);
      }
    }
    if (dirtyPaths(source, commit).size > 0 || /^S /m.test(git(source, ['ls-files', '-t', '-z']).toString().replace(/\0/g, '\n'))) {
      throw new Error(`Canonical base source is dirty or sparse: ${source}`);
    }
    const bases = path.join(config.repoDir, 'bases');
    fs.mkdirSync(bases, { recursive: true, mode: 0o700 });
    ownedPath(bases, true);
    const generation = `${commit.slice(0, 12)}-${randomUUID()}`;
    const stage = fs.mkdtempSync(path.join(bases, '.stage-'));
    try {
      const database = path.join(stage, 'codegraph.db');
      await index(source, database);
      const db = createDatabase(database).db;
      let files: ManifestFile[];
      try {
        const blobs = new Map<string, string>();
        for (const entry of git(source, ['ls-tree', '-rz', '--full-tree', commit]).toString().split('\0')) {
          const match = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
          if (match) blobs.set(match[2]!, match[1]!);
        }
        files = db.prepare('SELECT path, size, content_hash, language FROM files ORDER BY path').all().map(row => ({
          path: row.path, size: row.size, contentHash: row.content_hash, blobId: blobs.get(row.path) ?? null,
          extraction: { language: row.language },
        }));
        const differences = await snapshotDifferences(source, tree, files);
        if (differences.size > 0) {
          throw new Error(`Base build inputs changed or were not indexed (${differences.size} paths): ${[...differences].slice(0, 8).join(', ')}`);
        }
        const configChanges = verifyResolverInputs(source, db, 'main');
        if (configChanges.length > 0) {
          throw new Error(`Resolver inputs changed while building the base: ${configChanges.slice(0, 8).join(', ')}`);
        }
        if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' ||
            db.prepare('SELECT 1 FROM edges e LEFT JOIN nodes s ON s.id=e.source LEFT JOIN nodes t ON t.id=e.target WHERE s.id IS NULL OR t.id IS NULL LIMIT 1').get()) {
          throw new Error('Base database failed graph validation');
        }
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='nodes_fts_docsize'").get() &&
            db.prepare('SELECT (SELECT count(*) FROM nodes_fts_docsize) = (SELECT count(*) FROM nodes) AS complete').get()?.complete !== 1) {
          throw new Error('Base database failed full-text row count validation');
        }
        db.prepare('INSERT INTO project_metadata(key,value,updated_at) VALUES (?,?,?)')
          .run(BASE_ID_KEY, baseIdentity(repo, generation), Date.now());
        if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0 ||
            db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
          throw new Error('Cannot publish a base with active write-ahead logging');
        }
      } finally { db.close(); }
      const manifest: Manifest = { repo, generation, parent: null, commit, tree, engine, files };
      fs.chmodSync(database, 0o444);
      syncPath(database);
      atomicWrite(path.join(stage, 'manifest.json'), JSON.stringify(manifest) + '\n');
      atomicWrite(path.join(stage, 'lease'), '');
      fs.renameSync(stage, path.join(bases, generation));
      syncPath(bases);
      atomicWrite(path.join(config.repoDir, 'newest'), generation + '\n');
      return { generation, commit, reused: false };
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  } finally { unlock(); }
}
