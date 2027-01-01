import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

// Diagnostic only (L5Heap heap probe, INFRA-6812): inside a cluster Job (/scratch/results exists), every `sync` of the
// candidate release launcher runs with heap-probe.cjs preloaded and a Node report on a fatal error. No heap-limit flag.
const heapProbe = fileURLToPath(new URL('./heap-probe.cjs', import.meta.url));
const probeRoot = '/scratch/results';
function probeEnv(program, args, env) {
  if (!existsSync(probeRoot) || !args.includes('sync')) return env;
  if (![program, ...args].some(value => String(value).endsWith('codegraph-linux-x64/bin/codegraph'))) return env;
  const base = env ?? process.env;
  const dir = `${probeRoot}/heap-probe`;
  const options = [base.NODE_OPTIONS, `--require ${JSON.stringify(heapProbe)}`, '--report-on-fatalerror',
    `--report-directory=${dir}`, '--report-exclude-env', '--report-exclude-network'].filter(Boolean).join(' ');
  return { ...base, NODE_OPTIONS: options, CG_HEAP_PROBE_DIR: dir };
}

export function run(program, args, { cwd, env }, { permitFailure = false, liveStderr = false } = {}) {
  const start = performance.now();
  const result = spawnSync(program, args, {
    cwd, env: probeEnv(program, args, env), maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', liveStderr ? 'inherit' : 'pipe'],
  });
  const seconds = (performance.now() - start) / 1000;
  if (result.error) throw result.error;
  const stderr = result.stderr ?? Buffer.alloc(0);
  if (!permitFailure && result.status !== 0) {
    throw new Error(`${program} ${args.join(' ')} exited ${result.status ?? result.signal}\n${result.stdout}${stderr}`);
  }
  return { ...result, stderr, seconds };
}
