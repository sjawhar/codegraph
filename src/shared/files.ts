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

export function holdLock(
  filename: string,
  mode: 'shared' | 'exclusive' | 'wait-exclusive' | 'try-exclusive',
  options: { legacy?: boolean; directory?: boolean; existing?: boolean; verifyEntry?: boolean } = {},
): () => void {
  const access = mode === 'shared' || options.directory ? fs.constants.O_RDONLY :
    fs.constants.O_RDWR | (options.existing ? 0 : fs.constants.O_CREAT);
  // A FIFO at a legacy lock path must not block before fstat can reject it.
  const kind = options.directory ? fs.constants.O_DIRECTORY : options.legacy ? fs.constants.O_NONBLOCK : 0;
  const fd = fs.openSync(filename, fs.constants.O_NOFOLLOW | access | kind, 0o600);
  try {
    const info = fs.fstatSync(fd);
    const unsafeFile = !info.isFile() || (!options.legacy &&
      (info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())));
    if (options.directory ? !info.isDirectory() : unsafeFile) {
      throw new Error(`Unsafe ${options.legacy ? 'legacy' : 'shared'} index lock: ${filename}`);
    }
    // The child locks the inherited open file description. Closing this process's
    // last descriptor releases it, including on a crash; no PID file can go stale.
    const args = {
      shared: ['-s', '3'],
      exclusive: ['-x', '-w', '120', '3'],
      'wait-exclusive': ['-x', '3'],
      'try-exclusive': ['-xn', '3'],
    }[mode];
    const lock = spawnSync('flock', args, { stdio: ['ignore', 'ignore', 'pipe', fd], windowsHide: true });
    if (lock.error) {
      const indexes = options.legacy ? 'Legacy CodeGraph indexes on Linux' : 'Shared indexes';
      throw new Error(`${indexes} require the flock command`, { cause: lock.error });
    }
    if (lock.status !== 0) throw new Error(`Could not lock ${filename}: ${lock.stderr?.toString().trim() || 'another command holds the lock'}`);
    if (options.verifyEntry) {
      const held = fs.fstatSync(fd, { bigint: true });
      const entry = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
      if (held.dev !== entry?.dev || held.ino !== entry.ino || !entry.isFile() || entry.nlink !== 1n) {
        throw new Error(`Unsafe shared index lock: ${filename} changed while acquiring the lock`);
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
