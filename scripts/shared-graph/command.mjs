import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export function run(program, args, { cwd, env }, { permitFailure = false, liveStderr = false } = {}) {
  const start = performance.now();
  const result = spawnSync(program, args, {
    cwd, env, maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', liveStderr ? 'inherit' : 'pipe'],
  });
  const seconds = (performance.now() - start) / 1000;
  if (result.error) throw result.error;
  const stderr = result.stderr ?? Buffer.alloc(0);
  if (!permitFailure && result.status !== 0) {
    throw new Error(`${program} ${args.join(' ')} exited ${result.status ?? result.signal}\n${result.stdout}${stderr}`);
  }
  return { ...result, stderr, seconds };
}
