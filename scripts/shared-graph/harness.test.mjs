import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));

test('full acceptance refuses to report success without a private scenario', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /UNKNOWN: full acceptance requires --scenario/);
});

test('performance mode refuses to substitute the candidate binary for stock', () => {
  const run = spawnSync(process.execPath, [harness, '--performance', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /UNKNOWN: performance requires --stock-cli/);
});
