import * as fs from 'node:fs';
import { resolve } from 'node:path';
import { getSystemErrorName } from 'node:util';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';

export const O_PATH = 0o10000000;

export interface SourceHandle {
  type: number;
  bytes: string;
}

export interface SourceWitness {
  startRealtimeNs: bigint;
  handle: SourceHandle | null;
}

export interface SourceVersion {
  mountId: string;
  key: string;
  inode: bigint;
  size: bigint;
  ctimeSeconds: bigint;
  ctimeNanoseconds: number;
}

type WitnessedRead<T> = { value: T; witness: SourceWitness | null };

interface NativeSourceWitness {
  directSourceHandle(fd: number): SourceHandle | null;
  readWithSourceWitness<T>(fd: number, read: () => T): WitnessedRead<T>;
  seekSourceExtent?(fd: number, offset: number, data: boolean): number | null | undefined;
  sourceVersion?(fd: number): SourceVersion | null;
  openSourceAt?(rootFd: number, filename: string, flags: number): number;
  openScopeAt?(rootFd: number, filename: string, flags: number): number;
  openPodPolicyAt?(rootFd: number, filename: string, flags: number): number;
  readPodPolicyLink?(fd: number): string | null;
}

function loadNative(): NativeSourceWitness | null {
  if (process.platform !== 'linux') return null;
  try {
    const addon = require(resolve(__dirname, 'source-witness-linux.node')) as Partial<NativeSourceWitness>;
    if (typeof addon.directSourceHandle === 'function' && typeof addon.readWithSourceWitness === 'function') {
      return addon as NativeSourceWitness;
    }
  } catch {
    // Source builds and unsupported runtimes can use the ordinary read path.
  }
  return null;
}

const native = loadNative();

export function directSourceHandle(fd: number): SourceHandle | null {
  return native?.directSourceHandle(fd) ?? null;
}

/** The caller keeps the descriptor open throughout the synchronous read. */
export function readWithSourceWitness<T>(fd: number, read: () => T): WitnessedRead<T> {
  if (native !== null) return native.readWithSourceWitness(fd, read);
  return { value: read(), witness: null };
}

/** Return the offset, null for ENXIO, or undefined if the seek failed. Use positioned reads. */
export function seekSourceExtent(fd: number, offset: number, kind: 'data' | 'hole'): number | null | undefined {
  return native?.seekSourceExtent?.(fd, offset, kind === 'data');
}

/** Observe mount, inode, size, mtime and ctime in one statx call. */
export function sourceVersion(fd: number): SourceVersion | null {
  return native?.sourceVersion?.(fd) ?? null;
}

/** Open beneath the authenticated checkout without crossing a mount or resolving an absolute target. */
export function openSourceAt(rootFd: number, filename: string, flags: number): number {
  const fd = native?.openSourceAt?.(rootFd, filename, flags);
  return checkedCheckoutOpen(fd, filename);
}

/** Scope inputs and directory walking also disallow relative symbolic links. */
export function openScopeAt(rootFd: number, filename: string, flags: number): number {
  return checkedCheckoutOpen(native?.openScopeAt?.(rootFd, filename, flags), filename);
}

/** Open one component of a pod-authorized policy path, with no implicit link traversal. */
export function openPodPolicyAt(rootFd: number, component: string): number {
  if (!component || component.includes('/') || component === '.' || component === '..') {
    throw new Error('Expected a single pod policy path component');
  }
  return checkedCheckoutOpen(native?.openPodPolicyAt?.(rootFd, component, O_PATH | fs.constants.O_NOFOLLOW), component);
}

export function readPodPolicyLink(fd: number): string | null {
  return native?.readPodPolicyLink?.(fd) ?? null;
}

/** Read an already pinned regular file, without opening a substitute or an oversized payload. */
export function readPinnedPolicyBytes(pin: number, version: SourceVersion): Buffer {
  if (!fs.fstatSync(pin).isFile() || version.size > MAX_SOURCE_FILE_SIZE_BYTES) {
    throw new Error('Unsupported retirement policy file');
  }
  const fd = fs.openSync(`/proc/self/fd/${pin}`, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (sourceVersion(fd)?.key !== version.key) throw new Error('Retirement policy changed before the read');
    const bytes = readPolicyBytes(fd, version.size);
    if (sourceVersion(fd)?.key !== version.key) throw new Error('Retirement policy changed during the read');
    return bytes;
  } finally { fs.closeSync(fd); }
}

/** Read a regular file with a hard upper bound even if it grows. */
export function readPolicyBytes(fd: number, size: bigint): Buffer {
  if (!fs.fstatSync(fd).isFile() || size > MAX_SOURCE_FILE_SIZE_BYTES) throw new Error('Unsupported retirement policy file');
  const buffer = Buffer.allocUnsafe(Number(size) + 1);
  let length = 0;
  while (length < buffer.length) {
    const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
    if (count === 0) break;
    length += count;
  }
  if (length !== Number(size)) throw new Error('Retirement policy changed size during discovery');
  return buffer.subarray(0, length);
}

function checkedCheckoutOpen(fd: number | undefined, filename: string): number {
  if (fd === undefined) throw new Error('Descriptor-relative source opens are unavailable');
  if (fd >= 0) return fd;
  const code = getSystemErrorName(fd);
  throw Object.assign(new Error(`Cannot open ${filename} beneath the retirement checkout: ${code}`), { code });
}

// ext-family inodes can store ctime with one-second granularity. Treat the
// entire interval as racy even on readers that expose nanosecond timestamps.
export function retirementReadWasStable(version: SourceVersion, witness: SourceWitness | null): boolean {
  const ctime = version.ctimeSeconds * 1_000_000_000n + BigInt(version.ctimeNanoseconds);
  return witness !== null && witness.startRealtimeNs - ctime > 1_000_000_000n;
}
