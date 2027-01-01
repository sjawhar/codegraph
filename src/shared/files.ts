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

export interface HeldFileLock {
  (): void;
  readonly fd: number;
  revalidate: () => void;
}

type LockMode = 'shared' | 'try-shared' | 'exclusive' | 'wait-exclusive' | 'try-exclusive';

// A flock lock belongs to one open file description, so two descriptions that
// this process opened on one file exclude each other as two processes do. A
// blocking request waits in spawnSync, which blocks the only thread that could
// release the lock this process holds, so a conflicting one would never end.
// A nonblocking request already fails at once, so only blocking ones refuse here.
const heldLocks = new Map<string, { shared: number; exclusive: number }>();

function refuseSelfWait(fd: number, filename: string, identity: string, mode: LockMode): void {
  const held = heldLocks.get(identity);
  if (!held || mode.startsWith('try-')) return;
  const exclusive = mode !== 'shared';
  if (!held.exclusive && !(exclusive && held.shared)) return;
  let name = filename;
  try { name = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { /* keep the requested path */ }
  throw new Error(`Could not lock ${name}: this process already holds ${held.exclusive ? 'an exclusive' : 'a shared'} lock ` +
    `on it, and ${exclusive ? 'an exclusive' : 'a shared'} lock would wait for itself forever. Release this process's own lock first.`);
}

function trackLock(identity: string, mode: LockMode): () => void {
  const kind = mode.endsWith('shared') ? 'shared' : 'exclusive';
  const held = heldLocks.get(identity) ?? { shared: 0, exclusive: 0 };
  held[kind]++;
  heldLocks.set(identity, held);
  let tracked = true;
  return () => {
    if (!tracked) return;
    tracked = false;
    if (--held[kind] === 0 && held[kind === 'shared' ? 'exclusive' : 'shared'] === 0) heldLocks.delete(identity);
  };
}

type LockOptions = { legacy?: boolean; directory?: boolean; existing?: boolean; verifyEntry?: boolean };

export function holdLock(filename: string, mode: LockMode, options: LockOptions = {}): HeldFileLock {
  return lockFile(filename, mode, options, false)!;
}

/**
 * A nonblocking lock that another open file description may hold: undefined
 * when one holds a conflicting lock. Any other failure throws.
 */
export function tryLock(filename: string, mode: 'try-shared' | 'try-exclusive', options: LockOptions = {}): HeldFileLock | undefined {
  return lockFile(filename, mode, options, true);
}

/** Whether an open file description, this process's included, holds an exclusive lock on the existing file now. */
export function exclusivelyLocked(filename: string): boolean {
  const probe = tryLock(filename, 'try-shared', { existing: true });
  probe?.();
  return probe === undefined;
}

function lockFile(filename: string, mode: LockMode, options: LockOptions, busy: boolean): HeldFileLock | undefined {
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
    const identity = fileIdentity(info);
    refuseSelfWait(fd, filename, identity, mode);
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
    // flock(1) exits 1 with no message when -n finds a conflicting lock.
    if (busy && lock.status === 1 && !lock.stderr?.length) {
      fs.closeSync(fd);
      return undefined;
    }
    if (lock.status !== 0) throw new Error(`Could not lock ${filename}: ${lock.stderr?.toString().trim() || 'another command holds the lock'}`);
    const revalidate = (): void => {
      const entry = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
      if (!entry || fileIdentity(info) !== fileIdentity(entry) ||
          (options.directory ? !entry.isDirectory() : !entry.isFile() || (!options.legacy && entry.nlink !== 1n))) {
        throw new Error(`Unsafe ${options.legacy ? 'legacy' : 'shared'} index lock: ${filename} changed while held`);
      }
    };
    if (options.legacy || options.verifyEntry) revalidate();
    const untrack = trackLock(identity, mode);
    return Object.assign(() => { untrack(); fs.closeSync(fd); }, { fd, revalidate });
  } catch (error) {
    fs.closeSync(fd);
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
