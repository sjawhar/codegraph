import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import * as control from './timed-control.mjs';

const run = (command, args, options) => {
  const start = performance.now();
  const result = spawnSync(command, args, { ...options, encoding: 'utf8' });
  return { ...result, seconds: (performance.now() - start) / 1000 };
};

test('the elapsed-time instrument sees delay without changing the command result', () => {
  const args = ['-e', 'process.stdout.write(process.argv[1]); process.exit(17)', 'literal $1'];
  const opts = { timeout: 5000 };
  const clean = run(process.execPath, args, opts);
  const delayed = control.runWithDelay(run, process.execPath, args, opts, 0.2);
  assert.equal(clean.status, 17);
  assert.equal(delayed.status, clean.status);
  assert.equal(delayed.stdout, 'literal $1');
  assert.equal(delayed.stderr, clean.stderr);
  assert(delayed.seconds >= 0.2);
});
