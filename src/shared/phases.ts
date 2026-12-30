import { appendFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from '../db/sqlite-adapter';

interface PhaseSizes {
  peakStagingBytes: number;
  peakWalBytes: number;
}

export function startSharedPhase(phase: string): (sizes?: PhaseSizes, counters?: Readonly<Record<string, number>>) => void {
  const trace = process.env.CODEGRAPH_TRACE_SHARED_PHASES;
  if (!trace) return () => {};
  appendFileSync(trace, JSON.stringify({ phase, event: 'start', wallMs: 0, cpuMicros: 0 }) + '\n');
  const start = performance.now();
  const cpu = process.cpuUsage();
  return (sizes = { peakStagingBytes: 0, peakWalBytes: 0 }, counters) => {
    const elapsed = process.cpuUsage(cpu);
    appendFileSync(trace, JSON.stringify({
      phase, event: 'complete', wallMs: performance.now() - start, cpuMicros: elapsed.user + elapsed.system, ...sizes, ...counters,
    }) + '\n');
  };
}

const CHECKPOINTS = ['raw', 'post-extract', 'resolve-and-link', 'final'] as const;
export type SharedCheckpoint = (typeof CHECKPOINTS)[number];

export interface SharedPhaseObserver {
  sample(): void;
  enter(phase: string): void;
  checkpoint(phase: SharedCheckpoint): void;
  finish(): void;
}

export function observeSharedPhases(
  db: SqliteDatabase,
  dbPaths: readonly string[],
  writeSnapshot?: (filename: string, phase: SharedCheckpoint) => void,
): SharedPhaseObserver | undefined {
  const snapshots = process.env.CODEGRAPH_SHARED_PHASE_SNAPSHOTS;
  const trace = process.env.CODEGRAPH_TRACE_SHARED_PHASES;
  if (!snapshots && !trace) return undefined;
  const sizes: PhaseSizes = { peakStagingBytes: 0, peakWalBytes: 0 };
  const sample = () => {
    if (!trace) return;
    let staging = 0;
    let wal = 0;
    for (const filename of dbPaths) {
      staging += statSync(filename, { throwIfNoEntry: false })?.size ?? 0;
      wal += statSync(`${filename}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    }
    sizes.peakStagingBytes = Math.max(staging, sizes.peakStagingBytes);
    sizes.peakWalBytes = Math.max(wal, sizes.peakWalBytes);
  };
  let finish = startSharedPhase('parse');
  return {
    sample,
    enter(phase: string) {
      sample();
      finish(sizes);
      finish = startSharedPhase(phase);
    },
    checkpoint(phase: SharedCheckpoint) {
      sample();
      if (!snapshots) return;
      const filename = join(snapshots, `${CHECKPOINTS.indexOf(phase)}-${phase}.db`);
      if (writeSnapshot) writeSnapshot(filename, phase);
      else db.prepare('VACUUM main INTO ?').run(filename);
    },
    finish() {
      sample();
      finish(sizes);
    },
  };
}
