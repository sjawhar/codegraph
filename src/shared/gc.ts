import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveSharedStore, validRepo } from './config';
import { atomicWrite, fsyncPath, holdRepositoryFetchLock, missing, ownedDirectory, ownedEntry, tryHoldExistingLease } from './files';
import { canRecoverPendingNewest, generationDirectory, generationName, hasWithdrawalTombstone, newest,
  readPendingNewest } from './store';

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const REMOVED_GENERATION = /^\.deleting-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function isOwnedEntry(filename: string, directory = false): boolean {
  try { ownedEntry(filename, directory); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}

function hasRecentRegistration(repoDir: string, generation: string): boolean {
  const registry = path.join(repoDir, 'overlays');
  if (!isOwnedEntry(registry, true)) return false;
  const cutoff = Date.now() - RECENT_MS;
  let generationEngine: string | undefined;
  for (const name of fs.readdirSync(registry)) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const filename = path.join(registry, name);
    try {
      ownedEntry(filename);
      const entry = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (entry?.generation === generation && typeof entry.checkout === 'string' && path.isAbsolute(entry.checkout) &&
          Number.isSafeInteger(entry.lastCommand) && entry.lastCommand >= cutoff) {
        if (generationEngine === undefined) {
          const manifestPath = path.join(generationDirectory(repoDir, generation), 'manifest.json');
          ownedEntry(manifestPath);
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          if (manifest?.generation !== generation || !manifest.engine || typeof manifest.engine !== 'object') {
            throw new Error(`Invalid base engine in manifest for ${generation}`);
          }
          generationEngine = createHash('sha256').update(JSON.stringify(manifest.engine)).digest('hex');
        }
        if (entry.engine === generationEngine) return true;
      }
    } catch (error) { if (!missing(error)) throw error; }
  }
  return false;
}

export function gcBases(repo: string): void {
  if (!validRepo(repo)) throw new Error(`Invalid configured repository: ${repo}`);
  const inherited = process.env.CODEGRAPH_FETCH_LOCK_FD;
  const { store, fetchLockRoot } = resolveSharedStore();
  if (inherited !== undefined && !process.env.CODEGRAPH_SHARED_CONFIG) {
    throw new Error(`Cannot resolve the managed fetch lock for ${store} without CODEGRAPH_SHARED_CONFIG`);
  }
  let repoDir = store;
  if (!isOwnedEntry(repoDir, true)) return;
  for (const segment of repo.split('/')) {
    repoDir = path.join(repoDir, segment);
    if (!isOwnedEntry(repoDir, true)) return;
  }
  const bases = path.join(repoDir, 'bases');
  const releaseFetch = holdRepositoryFetchLock(fetchLockRoot, repo, inherited);
  try { collectUnusedBases(repoDir, bases); } finally { releaseFetch(); }
}

function clearNewest(repoDir: string): void {
  fs.unlinkSync(path.join(repoDir, 'newest'));
  fsyncPath(repoDir);
}

function collectUnusedBases(repoDir: string, bases: string): void {
  const pointed = newest(repoDir);
  const pending = readPendingNewest(repoDir);
  // The pending record protects the rollback generation after a dead writer's lease closes.
  const predecessor = pending && canRecoverPendingNewest(repoDir, pending, pointed) ? pending.previous : null;
  if (pointed && !isOwnedEntry(generationDirectory(repoDir, pointed), true)) clearNewest(repoDir);
  if (!isOwnedEntry(bases, true)) return;
  for (const name of fs.readdirSync(bases)) {
    const directory = path.join(bases, name);
    if (REMOVED_GENERATION.test(name) && isOwnedEntry(directory, true)) {
      fs.rmSync(directory, { recursive: true, force: true });
      continue;
    }
    if (!generationName(name) || !isOwnedEntry(directory, true)) continue;
    let release: (() => void) | undefined;
    try { release = tryHoldExistingLease(path.join(directory, 'lease')); }
    catch (error) { if (missing(error)) continue; throw error; }
    if (!release) continue;
    try {
      const tombstoned = hasWithdrawalTombstone(repoDir, name);
      const withdrawn = tombstoned || isOwnedEntry(path.join(directory, 'withdrawn'));
      const current = newest(repoDir) === name;
      // Registration writers share the generation lease, so check again
      // after taking it exclusively.
      if (!withdrawn && (current || name === predecessor || hasRecentRegistration(repoDir, name))) continue;
      if (withdrawn && !tombstoned) {
        const tombstones = path.join(repoDir, 'withdrawn');
        ownedDirectory(tombstones);
        atomicWrite(path.join(tombstones, name), '');
        fsyncPath(repoDir);
      }
      if (current) clearNewest(repoDir);
      const removed = path.join(bases, `.deleting-${randomUUID()}`);
      fs.renameSync(directory, removed);
      fsyncPath(bases);
      fs.rmSync(removed, { recursive: true, force: true });
      fsyncPath(bases);
    } finally { release(); }
  }
}
