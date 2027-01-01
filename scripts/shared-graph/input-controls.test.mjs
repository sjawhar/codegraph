// Self-tests of input-controls.mjs that need no release CLI: a scripted CLI
// answers sync, callees and status as each case says, in a real fixture.
//
//   node --test scripts/shared-graph/input-controls.test.mjs
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expectCheckFailure, isCheckFailure } from './check-failure.mjs';
import { InputFixture } from './input-controls.mjs';
import { REPO, Unknown } from './repair-fixture.mjs';
import { dyingCli } from './dying-cli.mjs';

const generation = '00000000-0000-4000-8000-000000000000';
const reason = 'input derived main.ts';
const probe = { symbol: 'entry', file: 'main.ts' };
const answer = (target) => `${JSON.stringify({ symbol: 'entry', file: 'main.ts', callees: [{ name: 'useForm', filePath: target }] })}\n`;
const freshAnswer = answer('node_modules/react-hook-form/index.d.ts');
const oldAnswer = answer('decoy.ts');
const refusedSync = { status: 1, stderr: `✗ Failed to sync: needs-rebase: ${reason}\n` };
const refusedRead = { status: 1, stderr: `✗ callees failed: needs-rebase: ${reason}\n` };
const needsRebase = { state: 'needs-rebase', initialized: false, refusal: reason };
const ready = { state: 'ready', initialized: true };

// A fixture whose CLI is a script: `sync` and a shared `callees` answer as
// `sync` and `read` say, a standalone `callees` prints the fresh answer, and
// `status --json` reports the shared generation in `state`.
function scripted(t, { sync, read, state, dying }) {
  const scratch = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'input-controls-test-'));
  if (process.env.CHECK_TOOLS_KEEP !== '1') t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const cli = join(scratch, 'codegraph');
  const plan = { sync, read, fresh: { status: 0, stdout: freshAnswer }, status: { mode: 'shared', repo: REPO, generation, ...state } };
  writeFileSync(cli, `#!${process.execPath}
const plan = ${JSON.stringify(plan)};
const command = process.argv[2];
const standalone = !process.env.CODEGRAPH_SHARED_CONFIG;
const result = command === 'status' ? { status: 0, stdout: JSON.stringify(plan.status) }
  : command === 'callees' ? (standalone ? plan.fresh : plan.read) : plan[command];
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
process.exitCode = result.status;
`);
  chmodSync(cli, 0o755);
  // `dying` names a command that aborts in the shared arm (C26).
  const program = dying ? dyingCli(scratch, cli, { command: dying }) : cli;
  const fixture = new InputFixture(scratch, 'refusal', { 'main.ts': 'export function entry() { return 1; }\n' }, program);
  fixture.generation = generation;
  const fresh = fixture.call(fixture.fresh, 'fresh-after', probe);
  assert.equal(fresh.stdout.toString(), freshAnswer, 'the scripted standalone read');
  return { fixture, probes: [{ ...probe, fresh }] };
}

const refusal = (fixture, probes) => () => fixture.refuse('node_modules/react-hook-form', probes, [reason]);
const staleRead = (fixture, probes) =>
  expectCheckFailure(refusal(fixture, probes), 'STALE_READ', { check: 'inputs.refusal-refusal' });

test('refusal twin: sync and every read refuse with the reported reason', (t) => {
  const { fixture, probes } = scripted(t, { sync: refusedSync, read: refusedRead, state: needsRebase });
  assert.equal(refusal(fixture, probes)(), 'refused');
});

// R5 a-F19 (a): a read that answers while the checkout needs a rebase served
// the graph from before the input change.
test('refusal: a read served in needs-rebase is STALE_READ', (t) => {
  const { fixture, probes } = scripted(t, { sync: refusedSync, read: { status: 0, stdout: oldAnswer }, state: needsRebase });
  staleRead(fixture, probes);
});

// R5 a-F19 (b): a sync that tracked the input and reads equal to a fresh index
// of the changed tree are not stale; the refusal requirement does not apply.
test('refusal: reads equal to the fresh answer after an accepted sync are tracked, not STALE_READ', (t) => {
  const { fixture, probes } = scripted(t, { sync: { status: 0 }, read: { status: 0, stdout: freshAnswer }, state: ready });
  assert.equal(refusal(fixture, probes)(), 'tracked');
  assert.equal(fixture.evidence['shared-outcome'], 'tracked');
});

test('refusal: an accepted sync whose read differs from the fresh answer is STALE_READ', (t) => {
  const { fixture, probes } = scripted(t, { sync: { status: 0 }, read: { status: 0, stdout: oldAnswer }, state: ready });
  staleRead(fixture, probes);
});

test('refusal: an accepted sync whose reads refuse is UNKNOWN', (t) => {
  const { fixture, probes } = scripted(t, { sync: { status: 0 }, read: refusedRead, state: ready });
  assert.throws(refusal(fixture, probes), Unknown);
});

// Runbook row C26: a shared sync that dies (a signal, or V8's heap-exhaustion
// text) is FAIL SYNC_ABORTED from acceptance.shared-sync-finish, not UNKNOWN.
test('refusal: a shared sync that dies with V8 heap exhaustion is FAIL SYNC_ABORTED, not UNKNOWN', (t) => {
  const { fixture, probes } = scripted(t, { sync: refusedSync, read: refusedRead, state: needsRebase, dying: 'sync' });
  let error;
  try { refusal(fixture, probes)(); } catch (caught) { error = caught; }
  assert(isCheckFailure(error, 'SYNC_ABORTED'), `expected CheckFailure SYNC_ABORTED; got ${error?.name}: ${error?.message}`);
  assert.equal(error.check, 'acceptance.shared-sync-finish');
  assert.deepEqual(error.detail, { subject: 'sync in arm shared at shared-sync' });
});
