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

export type VerificationWindow = 'initial-verification' | 'late-revalidation' | 'publication';
export type VerificationRoute = 'wal' | 'private-swap';
export type PublicationStep = 'commit' | 'backup' | 'rename';

// Test-only receipts of the verification windows, for the fault harness
// (scripts/shared-graph/faults.cjs). A no-op unless CODEGRAPH_HARNESS_FAULT is
// set. The route is null while initial verification has not chosen it.
export function reportVerificationWindow(
  window: VerificationWindow,
  route: VerificationRoute | null,
  edge: 'start' | 'end',
  publish?: PublicationStep,
): void {
  const harness = process.env.CODEGRAPH_HARNESS_FAULT;
  if (!harness) return;
  const receipt = { pid: process.pid, window, route, edge, ...(publish === undefined ? {} : { publish }) };
  const { receipts } = JSON.parse(harness) as { receipts?: unknown };
  if (typeof receipts === 'string') appendFileSync(receipts, JSON.stringify(receipt) + '\n');
  const hook: unknown = (globalThis as Record<symbol, unknown>)[Symbol.for('codegraph.harness.verification-window')];
  if (typeof hook === 'function') hook(receipt);
}

// Test-only control of ruling 191a, for the timed-run gate's controls:
// CODEGRAPH_HARNESS_FAULT={"wholeGraphSynthesis":N} makes each synthesis step
// of resolution also run the normal whole-graph synthesis N times, which the
// sync record must count. Zero unless the variable names a positive count.
export function harnessWholeGraphSynthesis(): number {
  const harness = process.env.CODEGRAPH_HARNESS_FAULT;
  if (!harness) return 0;
  const { wholeGraphSynthesis } = JSON.parse(harness) as { wholeGraphSynthesis?: unknown };
  return typeof wholeGraphSynthesis === 'number' && Number.isSafeInteger(wholeGraphSynthesis) && wholeGraphSynthesis > 0
    ? wholeGraphSynthesis : 0;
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
