import { resolve } from 'node:path';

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
  size: bigint;
  ctimeSeconds: bigint;
  ctimeNanoseconds: number;
}

type WitnessedRead<T> = { value: T; witness: SourceWitness | null };

interface NativeSourceWitness {
  directSourceHandle(fd: number): SourceHandle | null;
  readWithSourceWitness<T>(fd: number, read: () => T): WitnessedRead<T>;
  seekSourceExtent?(fd: number, offset: number, data: boolean): number | null | undefined;
  sourceVersion?(subject: string | number): SourceVersion | null;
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
export function sourceVersion(subject: string | number): SourceVersion | null {
  return native?.sourceVersion?.(subject) ?? null;
}

// ext-family inodes can store ctime with one-second granularity. Treat the
// entire interval as racy even on readers that expose nanosecond timestamps.
export function retirementReadWasStable(version: SourceVersion, witness: SourceWitness | null): boolean {
  const ctime = version.ctimeSeconds * 1_000_000_000n + BigInt(version.ctimeNanoseconds);
  return witness !== null && witness.startRealtimeNs - ctime > 1_000_000_000n;
}
