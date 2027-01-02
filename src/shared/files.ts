import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export function missing(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

export function fileIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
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

export function openOwnedDirectory(directory: string): number {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
      throw new Error(`Unsafe shared index path: ${directory}`);
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function holdRepositoryFetchLock(root: string, repo: string, inherited?: string): () => void {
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

export interface HeldFileLock {
  (): void;
  readonly fd: number;
  revalidate: () => void;
}

export function holdLock(
  filename: string,
  mode: 'shared' | 'try-shared' | 'exclusive' | 'wait-exclusive' | 'try-exclusive',
  options: { legacy?: boolean; directory?: boolean; existing?: boolean; verifyEntry?: boolean } = {},
): HeldFileLock {
  const readOnly = mode === 'shared' || mode === 'try-shared' || options.directory;
  const access = readOnly ? fs.constants.O_RDONLY : fs.constants.O_RDWR | (options.existing ? 0 : fs.constants.O_CREAT);
  // A FIFO at a lock path must not block before fstat can reject it.
  const kind = options.directory ? fs.constants.O_DIRECTORY : fs.constants.O_NONBLOCK;
  const fd = fs.openSync(filename, fs.constants.O_NOFOLLOW | access | kind, 0o600);
  try {
    const info = fs.fstatSync(fd, { bigint: true });
    const unsafeFile = !info.isFile() || (!options.legacy &&
      (info.nlink !== 1n || (process.getuid && info.uid !== BigInt(process.getuid()))));
    if (options.directory ? !info.isDirectory() : unsafeFile) {
      throw new Error(`Unsafe ${options.legacy ? 'legacy' : 'shared'} index lock: ${filename}`);
    }
    // The child locks the inherited open file description. Closing this process's
    // last descriptor releases it, including on a crash; no PID file can go stale.
    const args = {
      shared: ['-s', '3'],
      'try-shared': ['-sn', '3'],
      exclusive: ['-x', '-w', '120', '3'],
      'wait-exclusive': ['-x', '3'],
      'try-exclusive': ['-xn', '3'],
    }[mode];
    const lock = spawnSync('flock', args, { stdio: ['ignore', 'ignore', 'pipe', fd], windowsHide: true });
    if (lock.error) {
      const indexes = options.legacy ? 'Legacy CodeGraph indexes on Linux' : 'Shared indexes';
      throw new Error(`${indexes} require the flock command`, { cause: lock.error });
    }
    if (lock.status !== 0) {
      const error = new Error(`Could not lock ${filename}: ${lock.stderr?.toString().trim() || 'another command holds the lock'}`);
      if (mode === 'try-exclusive' && lock.status === 1 && !lock.stderr?.length) {
        throw Object.assign(error, { code: 'EWOULDBLOCK' });
      }
      throw error;
    }
    const revalidate = (): void => {
      const entry = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
      if (!entry || fileIdentity(info) !== fileIdentity(entry) ||
          (options.directory ? !entry.isDirectory() : !entry.isFile() || (!options.legacy && entry.nlink !== 1n))) {
        throw new Error(`Unsafe ${options.legacy ? 'legacy' : 'shared'} index lock: ${filename} changed while held`);
      }
    };
    if (options.legacy || options.verifyEntry) revalidate();
    return Object.assign(() => fs.closeSync(fd), { fd, revalidate });
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function tryHoldExistingLease(filename: string): HeldFileLock | undefined {
  try { return holdLock(filename, 'try-exclusive', { existing: true, verifyEntry: true }); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EWOULDBLOCK') return undefined;
    throw error;
  }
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
