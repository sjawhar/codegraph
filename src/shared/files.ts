import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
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

export interface HeldFileLock {
  (): void;
  revalidate: () => void;
}

export function holdLock(
  filename: string,
  mode: 'shared' | 'exclusive' | 'wait-exclusive' | 'try-exclusive',
  options: { legacy?: boolean; directory?: boolean } = {},
): HeldFileLock {
  const access = mode === 'shared' || options.directory ? fs.constants.O_RDONLY : fs.constants.O_CREAT | fs.constants.O_RDWR;
  // A FIFO at a legacy lock path must not block before fstat can reject it.
  const kind = options.directory ? fs.constants.O_DIRECTORY : options.legacy ? fs.constants.O_NONBLOCK : 0;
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
    const revalidate = (): void => {
      if (fileIdentity(fs.lstatSync(filename, { bigint: true })) !== fileIdentity(info)) {
        throw new Error(`Index lock path changed while held: ${filename}`);
      }
    };
    if (options.legacy) revalidate();
    return Object.assign(() => fs.closeSync(fd), { revalidate });
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// Linux closes the process's SQLite byte-range locks when any descriptor for
// the database is closed. The flock descriptor must live in another process.
const databaseLockHolder = `
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const [filename, create] = process.argv.slice(1);
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const fd = fs.openSync(filename, flags | (create === 'create' ? fs.constants.O_CREAT : 0), 0o644);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile()) throw new Error('Not a regular database file');
      const lock = spawnSync('flock', ['-s', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
      if (lock.error) throw new Error('Legacy CodeGraph indexes on Linux require the flock command', { cause: lock.error });
      if (lock.status !== 0) throw new Error(lock.stderr.toString().trim() || 'Could not lock the database inode');
      fs.writeSync(1, JSON.stringify({ identity: stat.dev + ':' + stat.ino, fd }) + '\\n');
      // The reader closes its end of this pipe on release or on process death.
      fs.readSync(0, Buffer.alloc(1), 0, 1, null);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    fs.writeSync(1, JSON.stringify({ error: error.message, code: error.code }) + '\\n');
  }
`;

export interface HeldDatabaseFile {
  identity: string;
  revalidate: () => void;
  release: () => void;
}

/** Open and lock the database in a separate process, with synchronous acquisition and release. */
export function holdDatabaseFile(filename: string, create: boolean): HeldDatabaseFile {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-database-lock-'));
  const request = path.join(work, 'request');
  const response = path.join(work, 'response');
  const descriptors = new Set<number>();
  let endpointsRemoved = false;
  const open = (name: string, flags: number): number => {
    const fd = fs.openSync(name, flags);
    descriptors.add(fd);
    return fd;
  };
  const close = (fd: number): void => {
    descriptors.delete(fd);
    fs.closeSync(fd);
  };
  try {
    execFileSync('mkfifo', ['--', request, response]);
    // Each anchor lets us open both ends without blocking. After spawn only
    // the intended writer remains, so EOF means the writer closed or died.
    const requestAnchor = open(request, fs.constants.O_RDWR);
    const responseAnchor = open(response, fs.constants.O_RDWR);
    const send = open(request, fs.constants.O_WRONLY);
    const receive = open(response, fs.constants.O_RDONLY);
    const stdin = open(request, fs.constants.O_RDONLY);
    const stdout = open(response, fs.constants.O_WRONLY);
    const holder = spawn(process.execPath, ['-e', databaseLockHolder, '--', filename, create ? 'create' : 'open'], {
      stdio: [stdin, stdout, 'ignore'],
      detached: true,
    });
    // A failed spawn also closes the writer, which the synchronous read below observes.
    holder.once('error', () => {});
    holder.unref();
    close(stdin);
    close(stdout);
    close(requestAnchor);
    close(responseAnchor);
    fs.rmSync(work, { recursive: true, force: true });
    endpointsRemoved = true;

    const reply = Buffer.alloc(16 * 1024);
    let length = 0;
    while (length < reply.length) {
      const bytes = fs.readSync(receive, reply, length, reply.length - length, null);
      if (bytes === 0) break;
      length += bytes;
      if (reply[length - 1] !== 10) continue;
      const result: unknown = JSON.parse(reply.toString('utf8', 0, length));
      if (!result || typeof result !== 'object') throw new Error(`Invalid database lock response for ${filename}`);
      if ('error' in result && typeof result.error === 'string') {
        const code = 'code' in result && typeof result.code === 'string' ? result.code : undefined;
        throw Object.assign(new Error(`Could not lock ${filename}: ${result.error}`), { code });
      }
      if (!('identity' in result) || typeof result.identity !== 'string' || !/^\d+:\d+$/.test(result.identity) ||
          !('fd' in result) || typeof result.fd !== 'number' || !Number.isSafeInteger(result.fd) || !holder.pid) {
        throw new Error(`Invalid database lock identity for ${filename}`);
      }
      const identity = result.identity;
      const descriptor = `/proc/${holder.pid}/fd/${result.fd}`;
      descriptors.delete(send);
      descriptors.delete(receive);
      return {
        identity,
        revalidate: () => {
          if (fileIdentity(fs.statSync(descriptor, { bigint: true })) !== identity) {
            throw new Error(`Database lock descriptor changed for ${filename}`);
          }
        },
        release: () => {
          try {
            fs.closeSync(send);
            // The holder closes the database before its stdout reaches EOF.
            fs.readSync(receive, Buffer.alloc(1), 0, 1, null);
          } finally {
            fs.closeSync(receive);
          }
        },
      };
    }
    throw new Error(`No database lock response for ${filename}`);
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
    if (!endpointsRemoved) fs.rmSync(work, { recursive: true, force: true });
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
