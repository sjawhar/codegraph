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

export type RetirementReadMode = 'extents' | 'dense';

interface TrackedSourceLink {
  fd: number;
  linkVersion: SourceVersion;
  linkText: Buffer;
  startRealtimeNs: bigint;
}

/**
 * A path resolved as the reader's kernel resolves it. `receipt` lists each
 * mount ID and link text in walk order; equal receipts mean the same route.
 */
export interface WalkedSource {
  fd: number;
  /** The held parent of a file, or -1 for a walked directory. */
  parentFd: number;
  name: string;
  receipt: string;
  crossed: boolean;
}

type WitnessedRead<T> = { value: T; witness: SourceWitness | null };

interface NativeSourceWitness {
  directSourceHandle(fd: number): SourceHandle | null;
  readWithSourceWitness<T>(fd: number, read: () => T): WitnessedRead<T>;
  seekSourceExtent?(fd: number, offset: number, data: boolean): number | null | undefined;
  sourceVersion?(fd: number): SourceVersion | null;
  sourceMountId?(fd: number): string | null;
  retirementReadStart?(): bigint | null;
  openSourceAt?(rootFd: number, filename: string, flags: number): number;
  openScopeAt?(rootFd: number, filename: string, flags: number): number;
  openTrackedSourceLinkAt?(rootFd: number, filename: string): TrackedSourceLink | number;
  openPodPolicyAt?(rootFd: number, filename: string): number;
  readPodPolicyLink?(fd: number): string | null;
  openWalkedSourceAt?(rootFd: number, filename: string): WalkedSource | number;
  openWalkedDirectoryAt?(rootFd: number, filename: string): WalkedSource | number;
  openPayloadAt?(parentFd: number, name: string): number;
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

/** The dense check uses descriptor versions and the read clock on mounts without leases. */
export function readWithRetirementClock<T>(read: () => T) {
  const startRealtimeNs = retirementClockNs();
  return { value: read(), witness: { startRealtimeNs } };
}

/** The realtime clock that file ctimes are compared with. */
export function retirementClockNs(): bigint {
  const now = native?.retirementReadStart?.();
  if (now == null) throw new Error('Cannot measure the start of the retirement read');
  return now;
}

/** Return the offset, null for ENXIO, or undefined if the seek failed. Use positioned reads. */
export function seekSourceExtent(fd: number, offset: number, kind: 'data' | 'hole'): number | null | undefined {
  return native?.seekSourceExtent?.(fd, offset, kind === 'data');
}

/** Observe mount, inode, size, mtime and ctime in one statx call. */
export function sourceVersion(fd: number): SourceVersion | null {
  return native?.sourceVersion?.(fd) ?? null;
}

export function sourceMountId(fd: number): string {
  const id = native?.sourceMountId?.(fd);
  if (!id) throw new Error('Cannot verify the retirement mount for the held descriptor');
  return id;
}

export function isRetirementRelativePath(filename: string): boolean {
  return !/[\0\ufffd]/.test(filename) &&
    filename.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/** Open beneath the authenticated checkout, refusing symlinks and mount crossings. */
export function openSourceAt(rootFd: number, filename: string, flags: number): number {
  const fd = native?.openSourceAt?.(rootFd, filename, flags);
  return checkedCheckoutOpen(fd, filename);
}

/** Scope inputs use the same confined walk as ordinary sources. */
export function openScopeAt(rootFd: number, filename: string, flags: number): number {
  return checkedCheckoutOpen(native?.openScopeAt?.(rootFd, filename, flags), filename);
}

/** Only the caller that qualified Git index mode 120000 may use this open. */
export function openTrackedSourceLinkAt(rootFd: number, filename: string): TrackedSourceLink {
  const opened = native?.openTrackedSourceLinkAt?.(rootFd, filename);
  if (typeof opened !== 'object') {
    checkedCheckoutOpen(opened, filename);
    throw new Error('Missing retirement source link evidence');
  }
  if (!retirementReadWasStable(opened.linkVersion, opened)) {
    fs.closeSync(opened.fd);
    throw new Error('Cannot establish the age of the tracked source link');
  }
  return opened;
}

/** Follow links and mounts as the kernel would; the caller closes `fd` and a nonnegative `parentFd`. */
export function openWalkedSourceAt(rootFd: number, filename: string): WalkedSource {
  return checkedWalk(native?.openWalkedSourceAt?.(rootFd, filename), filename);
}

export function openWalkedDirectoryAt(rootFd: number, filename: string): WalkedSource {
  return checkedWalk(native?.openWalkedDirectoryAt?.(rootFd, filename), filename);
}

/** Open the payload of one entry of a held directory, refusing a link put in its place. */
export function openPayloadAt(parentFd: number, name: string): number {
  return checkedCheckoutOpen(native?.openPayloadAt?.(parentFd, name), name);
}

function checkedWalk(opened: WalkedSource | number | undefined, filename: string): WalkedSource {
  if (typeof opened === 'object') return opened;
  checkedCheckoutOpen(opened, filename);
  throw new Error('Missing retirement walk receipt');
}

/** Open one component of a pod-authorized policy path, with no implicit link traversal. */
export function openPodPolicyAt(rootFd: number, component: string): number {
  if (!isRetirementRelativePath(component) || component.includes('/')) {
    throw new Error('Expected a single pod policy path component');
  }
  return checkedCheckoutOpen(native?.openPodPolicyAt?.(rootFd, component), component);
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

/** Allow for a full second of timestamp granularity on both qualified mounts. */
export const RETIREMENT_TIMESTAMP_GRANULARITY_NS = 1_000_000_000n;

/**
 * A change time is settled when it is older than `startNs` by more than the
 * timestamp granularity. A change at or after `startNs` can carry a change
 * time up to one granularity before it, so a newer change time is unsettled.
 */
export function retirementCtimeSettled(ctimeNs: bigint, startNs: bigint): boolean {
  return startNs - ctimeNs > RETIREMENT_TIMESTAMP_GRANULARITY_NS;
}

export function retirementReadWasStable(
  version: SourceVersion, witness: Pick<SourceWitness, 'startRealtimeNs'> | null,
): boolean {
  const ctime = version.ctimeSeconds * 1_000_000_000n + BigInt(version.ctimeNanoseconds);
  return witness !== null && retirementCtimeSettled(ctime, witness.startRealtimeNs);
}
