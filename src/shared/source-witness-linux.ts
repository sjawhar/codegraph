import { resolve } from 'node:path';

export interface SourceHandle {
  type: number;
  bytes: string;
}

export interface SourceWitness {
  startRealtimeNs: bigint;
  handle: SourceHandle | null;
}

type WitnessedRead<T> = { value: T; witness: SourceWitness | null };

interface NativeSourceWitness {
  directSourceHandle(fd: number): SourceHandle | null;
  readWithSourceWitness<T>(fd: number, read: () => T): WitnessedRead<T>;
  seekSourceExtent?(fd: number, offset: number, data: boolean): number | null | undefined;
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
