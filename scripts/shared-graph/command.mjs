import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

// With `peakRss`, peak-rss.py runs the command and writes its exit, signal and
// peak RSS to `peakRss.record`; sync-memory.mjs reads that record. The timed
// seconds are then the wrapper's spawn-to-reap seconds, without Python's own
// start and exit.
export function run(program, args, { cwd, env }, { permitFailure = false, liveStderr = false, peakRss } = {}) {
  const [file, argv] = peakRss
    ? [peakRss.python ?? 'python3', ['-I', '-B', peakRss.wrapper, peakRss.record, '--', program, ...args]]
    : [program, args];
  const start = performance.now();
  const result = spawnSync(file, argv, {
    cwd, env, maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', liveStderr ? 'inherit' : 'pipe'],
  });
  let seconds = (performance.now() - start) / 1000;
  if (result.error) throw result.error;
  if (peakRss && existsSync(peakRss.record)) seconds = JSON.parse(readFileSync(peakRss.record, 'utf8')).seconds;
  const stderr = result.stderr ?? Buffer.alloc(0);
  if (!permitFailure && result.status !== 0) {
    throw new Error(`${program} ${args.join(' ')} exited ${result.status ?? result.signal}\n${result.stdout}${stderr}`);
  }
  return { ...result, stderr, seconds };
}
