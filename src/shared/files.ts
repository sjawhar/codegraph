import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export function missing(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

export function ownedEntry(filename: string, directory = false): fs.Stats {
  const info = fs.lstatSync(filename);
  if (!(directory ? info.isDirectory() : info.isFile() && info.nlink === 1) ||
    (process.getuid && info.uid !== process.getuid())) {
    throw new Error(`Unsafe shared index path: ${filename}`);
  }
  return info;
}

export function ownedDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  ownedEntry(directory, true);
}

// Consumer stores put the engine hash under the store root. The fetch lock
// covers the repository across all of those engine directories.
export function holdRepositoryFetchLock(store: string, repo: string, inherited?: string): () => void {
  const root = /^[a-f0-9]{64}$/.test(path.basename(store)) ? path.dirname(store) : store;
  const filename = path.join(root, repo, 'fetch.lock');
  if (inherited === undefined) {
    ownedDirectory(path.dirname(filename));
    return holdLock(filename, 'exclusive');
  }
  if (inherited !== '3') throw new Error('Invalid inherited repository fetch lock descriptor');
  const current = ownedEntry(filename);
  const descriptor = fs.fstatSync(3);
  if (descriptor.dev !== current.dev || descriptor.ino !== current.ino) {
    throw new Error(`Inherited descriptor is not the repository fetch lock: ${filename}`);
  }
  const lock = spawnSync('flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'pipe', 3], windowsHide: true });
  if (lock.status !== 0) throw new Error(`Could not use the inherited repository fetch lock: ${filename}`, { cause: lock.error });
  // Closing the inherited descriptor leaves the caller's lock held.
  return () => fs.closeSync(3);
}

export function holdLock(filename: string, mode: 'shared' | 'exclusive' | 'try-exclusive'): () => void {
  const release = acquireLock(filename, mode, mode !== 'shared');
  if (!release) throw new Error(`Could not lock ${filename}: another command holds the lock`);
  return release;
}

export function tryHoldExistingLease(filename: string): (() => void) | undefined {
  return acquireLock(filename, 'try-exclusive', false);
}

function acquireLock(filename: string, mode: 'shared' | 'exclusive' | 'try-exclusive', create: boolean): (() => void) | undefined {
  const noFollow = fs.constants.O_NOFOLLOW;
  const access = mode === 'shared' ? fs.constants.O_RDONLY : fs.constants.O_RDWR;
  const fd = fs.openSync(filename, noFollow | access | (create ? fs.constants.O_CREAT : 0), 0o600);
  try {
    const info = fs.fstatSync(fd);
    if (!create && info.nlink === 0) {
      throw Object.assign(new Error(`Shared index lease was removed: ${filename}`), { code: 'ENOENT' });
    }
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())) {
      throw new Error(`Unsafe shared index lock: ${filename}`);
    }
    // The child locks the inherited open file description. Closing this process's
    // last descriptor releases it, including on a crash; no PID file can go stale.
    const args = mode === 'shared' ? ['-s', '3'] : mode === 'try-exclusive' ? ['-xn', '3'] : ['-x', '-w', '120', '3'];
    const lock = spawnSync('flock', args, { stdio: ['ignore', 'ignore', 'pipe', fd], windowsHide: true });
    if (lock.error) throw new Error('Shared indexes require the flock command', { cause: lock.error });
    if (mode === 'try-exclusive' && lock.status === 1 && !lock.stderr?.length) {
      fs.closeSync(fd);
      return undefined;
    }
    if (lock.status !== 0) throw new Error(`Could not lock ${filename}: ${lock.stderr?.toString().trim() || 'another command holds the lock'}`);
    if (!create) {
      const current = fs.lstatSync(filename);
      if (current.dev !== info.dev || current.ino !== info.ino) {
        throw Object.assign(new Error(`Shared index lease was replaced: ${filename}`), { code: 'ENOENT' });
      }
    }
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return () => fs.closeSync(fd);
}

export function fsyncPath(filename: string): void {
  const fd = fs.openSync(filename, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function atomicWrite(filename: string, data: string): void {
  const tmp = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
    fsyncPath(tmp);
    fs.renameSync(tmp, filename);
    fsyncPath(path.dirname(filename));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
