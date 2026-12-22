import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function ownedPath(filename: string, directory = false): fs.Stats {
  const stat = fs.lstatSync(filename);
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0) {
    throw new Error(`Unsafe CodeGraph shared ${directory ? 'directory' : 'file'}: ${filename}`);
  }
  return stat;
}

export function syncPath(filename: string): void {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function atomicWrite(filename: string, content: string): void {
  const parent = path.dirname(filename);
  const temporary = path.join(parent, `.${path.basename(filename)}.${randomUUID()}`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, filename);
    syncPath(parent);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** flock attaches to the inherited open file description; this process keeps the descriptor. */
export function lockFile(filename: string, exclusive: boolean): (() => void) | null {
  const fd = fs.openSync(filename, (exclusive ? fs.constants.O_CREAT | fs.constants.O_RDWR : fs.constants.O_RDONLY) |
    fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0) {
      throw new Error(`Unsafe CodeGraph lock: ${filename}`);
    }
    const result = spawnSync('flock', [exclusive ? '-x' : '-s', '-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
    if (result.status === 0) return () => fs.closeSync(fd);
    if (result.status !== 1 || result.error) {
      throw new Error(`Unable to acquire CodeGraph lock ${filename}: ${result.error?.message ?? result.stderr?.toString().trim()}`);
    }
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  fs.closeSync(fd);
  return null;
}
