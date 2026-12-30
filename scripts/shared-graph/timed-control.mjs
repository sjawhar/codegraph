import assert from 'node:assert/strict';

export function runWithDelay(run, program, args, options, seconds) {
  assert(Number.isFinite(seconds) && seconds > 0, 'UNKNOWN: delay control requires an observed nonzero baseline');
  return run('sh', ['-c', 'delay=$1; shift; sleep "$delay" && exec "$@"',
    'codegraph-timing-control', seconds.toFixed(6), program, ...args], options);
}
