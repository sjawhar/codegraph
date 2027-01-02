// L9Heap2 (INFRA-6812, scratch harness): the c-r6 probe records the overlay sync's keyed-route exits, selection
// counts, phases and heap, and a probe that wrote nothing reads as nothing. A child `node` stands in for the
// sync: it loads the two preloads the way the read-timing part gives them (NODE_OPTIONS), calls a planted
// selectChangedReaders, grows the heap in one function (the keyed attempt) while it makes node:sqlite calls,
// writes a phase line and an edit-shape census line, releases that heap, then grows it in another function
// (the fallback). The loop is synchronous, so only the statement hook can sample inside it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { READ_TIMING_PRELOADS, readTimingProbeTarget, summarizeReadTimingProbe, withReadTimingProbe } from './read-timing-probe.mjs';

const PLANTED_REASON = 'unproved-synthesis-passes: plantedPass';
const CHILD = String.raw`
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const selection = require(process.env.FAKE_SELECTION);
selection.selectChangedReaders({}, {}, { changedPaths: ['a', 'b'], inputPaths: ['a', 'b'], withdrawn: [] });
const statement = new DatabaseSync(':memory:').prepare('SELECT 1 AS one');
const held = [];
function grow(mib, tag) { for (let i = 0; i < mib; i++) { held.push(new Array(131072).fill(i + tag)); for (let k = 0; k < 2048; k++) statement.get(); } }
function plantedKeyedAttempt(mib) { grow(mib, 0.25); }
function plantedReplayGrowth(mib) { grow(mib, 0.75); }
plantedKeyedAttempt(192);
fs.appendFileSync(process.env.CODEGRAPH_TRACE_SHARED_PHASES, JSON.stringify({ phase: 'reference-replay', wallMs: 1500, dependencyProducerVisits: 7 }) + '\n');
fs.appendFileSync(path.join(process.env.CODEGRAPH_EDIT_SHAPE_CENSUS, 'exits-' + process.pid + '.jsonl'), JSON.stringify({ version: 1,
  class: 'edit-shape', reason: ${JSON.stringify(PLANTED_REASON)}, site: 'dist/shared/replay-dependency-patch.js:649',
  sink: 'dist/shared/replay.js:141', inSharedSync: true }) + '\n');
held.length = 0;
globalThis.gc();
plantedReplayGrowth(128);
`;
const FAKE_SELECTION = `exports.selectChangedReaders = () => ({ route: 'keyed', producers: new Set([1, 2, 3]),
  touchedKeys: [['name', 'x'], ['node', 1], ['qualified', 'y']], work: { keys: 3 }, changedNodes: [1] });\n`;

function runChild(scratch, env) {
  const dir = mkdtempSync(join(tmpdir(), 'read-timing-probe-child-'));
  try {
    writeFileSync(join(dir, 'child.cjs'), CHILD);
    writeFileSync(join(dir, 'fake-selection.cjs'), FAKE_SELECTION);
    const target = readTimingProbeTarget({ cwd: dir, env: { ...process.env, NODE_OPTIONS: '--expose-gc --disable-warning=ExperimentalWarning' } }, scratch);
    const child = spawnSync(process.execPath, [join(dir, 'child.cjs'), 'sync'], { cwd: dir, encoding: 'utf8',
      env: { ...target.env, FAKE_SELECTION: join(dir, 'fake-selection.cjs'), CG_HEAP_SAMPLER_SECONDS: '0.05',
        CG_HEAP_SAMPLER_STEP_MIB: '16', CG_HEAP_SAMPLER_PROFILE_FROM: '48', ...env } });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, '', 'a preload wrote to stdout');
    assert.equal(child.stderr, '', 'a preload wrote to stderr');
    return child;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const heapLines = scratch => readdirSync(scratch).filter(name => /^shared-heap-\d+\.jsonl$/.test(name))
  .flatMap(name => readFileSync(join(scratch, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));

test('the read-timing target adds the probes and keeps the arm', () => {
  const arm = { cwd: '/c', label: 'shared', env: { CODEGRAPH_DIR: '/s', NODE_OPTIONS: '--max-semi-space-size=16' } };
  const target = readTimingProbeTarget(arm, '/scratch/x');
  assert.deepEqual(arm.env, { CODEGRAPH_DIR: '/s', NODE_OPTIONS: '--max-semi-space-size=16' }, 'the arm was changed');
  assert.equal(target.cwd, '/c');
  assert.equal(target.label, 'shared');
  assert.equal(target.env.CODEGRAPH_DIR, '/s');
  assert.equal(target.env.CODEGRAPH_SYNC_RECORD, '/scratch/x/shared-sync-record.json');
  assert.equal(target.env.CODEGRAPH_SYNC_RECORD_ID, 'c-r6-overlay');
  assert.equal(target.env.CODEGRAPH_EDIT_SHAPE_CENSUS, '/scratch/x');
  assert.equal(target.env.CODEGRAPH_TRACE_SHARED_PHASES, '/scratch/x/shared-phases.jsonl');
  assert.equal(target.env.CODEGRAPH_TRACE_REPLAY_WORK, '1');
  assert.equal(target.env.CG_CENSUS_PROBE_DIR, '/scratch/x');
  assert.equal(target.env.CG_HEAP_SAMPLER_DIR, '/scratch/x');
  assert.equal(target.env.NODE_OPTIONS, ['--max-semi-space-size=16', ...READ_TIMING_PRELOADS.map(file => `--require ${JSON.stringify(file)}`)].join(' '));
  // No heap flag: c-r6 runs at Node's default heap.
  assert.doesNotMatch(target.env.NODE_OPTIONS, /max-old-space-size/);
});

test('only the read-timing part gets the probe, and its summary prints when the sync fails', () => {
  const arm = { cwd: '/c', env: {} };
  const logged = [];
  let seen;
  assert.equal(withReadTimingProbe(false, arm, '/nowhere', target => { seen = target; return 7; }, line => logged.push(line)), 7);
  assert.equal(seen, arm);
  assert.deepEqual(logged, []);
  const scratch = mkdtempSync(join(tmpdir(), 'read-timing-probe-'));
  try {
    assert.throws(() => withReadTimingProbe(true, arm, scratch, target => {
      seen = target;
      throw new Error('SYNC_ABORTED');
    }, line => logged.push(line)), /SYNC_ABORTED/);
    assert.equal(seen.env.CG_HEAP_SAMPLER_DIR, scratch);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^read-timing probe \{/);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('the probe records the exit, the selection, the phases and both heap climbs of a planted sync', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'read-timing-probe-'));
  try {
    runChild(scratch, {});
    const lines = heapLines(scratch);
    const samples = lines.filter(line => line.kind === 'sample');
    // Samples inside the synchronous keyed attempt come from the statement hook; a timer cannot fire there.
    assert(samples.filter(line => line.reason === 'interval' && line.phasesDone === 0).length >= 2,
      `no samples inside the synchronous loop: ${JSON.stringify(samples.map(line => line.reason))}`);
    // Each profile's top site, with the two frames that called it (the planted functions call `grow`).
    const profiles = readdirSync(scratch).filter(name => /^shared-heap-profile-\d+-\d+\.json$/.test(name)).sort()
      .map(name => JSON.parse(readFileSync(join(scratch, name), 'utf8')));
    const names = profile => (profile.top[0]?.stack ?? []).slice(0, 3).map(frame => frame.split(' ')[0]);
    const before = profiles.filter(profile => profile.exits === 0);
    const after = profiles.filter(profile => profile.exits === 1);
    assert(before.some(profile => names(profile).includes('plantedKeyedAttempt')),
      `no profile before the exit names the keyed attempt: ${JSON.stringify(before.map(names))}`);
    assert(after.some(profile => names(profile).includes('plantedReplayGrowth')),
      `no profile after the exit names the fallback growth: ${JSON.stringify(after.map(names))}`);
    assert.equal(lines.filter(line => line.kind === 'profile').length, profiles.length);
    assert(lines.some(line => line.kind === 'exit' && line.code === 0));
    const summary = summarizeReadTimingProbe(scratch);
    assert.equal(summary.error, undefined);
    assert.equal(summary.record, null, 'no engine ran, so no sync record');
    assert.deepEqual(summary.exits.map(({ class: kind, reason, site, sink }) => ({ kind, reason, site, sink })), [{ kind: 'edit-shape',
      reason: PLANTED_REASON, site: 'dist/shared/replay-dependency-patch.js:649', sink: 'dist/shared/replay.js:141' }]);
    assert.equal(summary.selectionWrapped, true);
    assert.equal(summary.selection.length, 1);
    assert.equal(summary.selection[0].route, 'keyed');
    assert.equal(summary.selection[0].producers, 3);
    assert.equal(summary.selection[0].touchedKeys, 3);
    assert.deepEqual(summary.selection[0].locationKinds, { name: 1, qualified: 1, 'lower-name': 0 });
    assert.deepEqual(summary.phases, [{ phase: 'reference-replay', seconds: 1.5, dependencyProducerVisits: 7 }]);
    assert.equal(summary.heap.firstPeak.phasesDone, 0);
    assert(summary.heap.firstPeak.usedMiB >= 150, JSON.stringify(summary.heap.firstPeak));
    assert.equal(summary.heap.lowAfterFirstPeak.exits, 1);
    assert(summary.heap.lowAfterFirstPeak.usedMiB < summary.heap.firstPeak.usedMiB - 100, JSON.stringify(summary.heap));
    assert(summary.heap.profiles >= 2);
    assert(summary.heap.lastProfile.top3[0].stack.slice(0, 3).some(frame => frame.startsWith('plantedReplayGrowth ')));
    assert.equal(summary.heap.exit.code, 0);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('without the sampler and the selection probe the summary reads as nothing, not as a route', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'read-timing-probe-'));
  try {
    runChild(scratch, { CG_HEAP_SAMPLER_DIR: '', CG_CENSUS_PROBE_DIR: '' });
    assert.deepEqual(heapLines(scratch), []);
    const summary = summarizeReadTimingProbe(scratch);
    assert.equal(summary.heap.samples, 0);
    assert.equal(summary.heap.peak, null);
    assert.equal(summary.heap.profiles, 0);
    assert.deepEqual(summary.selection, []);
    assert.equal(summary.selectionWrapped, false);
    assert.equal(summary.record, null);
    // The planted exit line is the engine's census, written by the child itself.
    assert.equal(summary.exits.length, 1);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

// End to end: the real read-timing part on the public fixture, with the release CLI behind a fake that stops
// the part once the overlay stage has passed (the fresh oracle's init), as sync-memory.test.mjs does. The
// overlay sync is real, so its probe files come from the engine and the two preloads. The planted abort
// replaces that sync before any Node starts: the summary still prints, and reads as nothing.
const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

function releaseCli() {
  assert(process.env.CODEGRAPH_TEST_CLI, 'UNKNOWN: set CODEGRAPH_TEST_CLI to the release executable');
  const cli = realpathSync(process.env.CODEGRAPH_TEST_CLI);
  return { cli, dist: join(dirname(dirname(cli)), 'lib', 'dist') };
}

function runReadTiming(t, sharedSync) {
  const { cli, dist } = releaseCli();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'read-timing-probe-e2e-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'fake-codegraph');
  writeFileSync(fake, ['#!/bin/sh',
    'if [ -f "${XDG_CONFIG_HOME:-$HOME/.config}/codegraph/shared.json" ]; then arm=shared; else arm=standalone; fi',
    'case "$arm:$1" in',
    `  shared:sync) ${sharedSync ?? ':'} ;;`,
    '  standalone:init) echo "fake CLI: stop after the measured stage" >&2; exit 3 ;;',
    'esac',
    `exec ${quote(cli)} "$@"`, ''].join('\n'), { mode: 0o700 });
  const scratch = join(dir, 'scratch');
  mkdirSync(scratch);
  const result = spawnSync(process.execPath, [harness, '--cli', fake, '--dist', dist, '--scratch', scratch, '--part', 'read-timing'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.ifError(result.error);
  const [runScratch] = readdirSync(scratch).filter(name => name.startsWith('codegraph-shared-'));
  assert(runScratch, `the harness made no scratch directory:\n${result.stderr.slice(-2000)}`);
  const probeLines = result.stdout.split('\n').filter(line => line.startsWith('read-timing probe '));
  return { ...result, scratch: join(scratch, runScratch), probeLines,
    summary: probeLines.length === 1 ? JSON.parse(probeLines[0].slice('read-timing probe '.length)) : null };
}

test('the read-timing part probes its real overlay sync and prints the summary', t => {
  const run = runReadTiming(t);
  assert.equal(run.probeLines.length, 1, `expected one probe line:\n${run.stdout.slice(-2000)}\n${run.stderr.slice(-2000)}`);
  const { summary } = run;
  t.diagnostic(`summary ${JSON.stringify(summary).slice(0, 2500)}`);
  assert.equal(summary.error, undefined);
  assert.match(String(summary.record?.route), /^(keyed|unchanged|edit-shape-fallback|rebuild:.+|refused:.+)$/,
    `the engine wrote no sync record: ${JSON.stringify(summary.record)}`);
  assert.equal(summary.selectionWrapped, true, 'the selection probe did not load the engine');
  assert(summary.phases.length > 0, 'no phase trace');
  assert(summary.heap.samples >= 2, `no heap samples: ${JSON.stringify(summary.heap)}`);
  assert.equal(summary.heap.exit?.code, 0);
  const files = readdirSync(run.scratch);
  for (const pattern of [/^shared-sync-record\.json$/, /^shared-phases\.jsonl$/, /^shared-heap-\d+\.jsonl$/, /^selection-\d+-\d+\.jsonl$/]) {
    assert(files.some(name => pattern.test(name)), `no ${pattern} at the observation root: ${files.join(' ')}`);
  }
  const record = JSON.parse(readFileSync(join(run.scratch, 'shared-sync-record.json'), 'utf8'));
  assert.equal(record.invocation, 'c-r6-overlay');
  // The part went on past the overlay stage: the probe changed no verdict.
  const ledger = JSON.parse(readFileSync(join(run.scratch, 'read-timing-stages.json'), 'utf8'));
  assert.equal(ledger.stages.find(stage => stage.name === 'overlay')?.status, 'PASS', JSON.stringify(ledger.stages));
});

test('a planted abort of the overlay sync still prints the summary, and it reads as nothing', t => {
  const run = runReadTiming(t, "printf '%s\\n' 'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory' >&2; ulimit -c 0; kill -ABRT $$; exit 99");
  assert.equal(run.status, 1, run.stderr.slice(-2000));
  assert.equal(run.probeLines.length, 1, run.stdout.slice(-2000));
  assert.equal(run.summary.heap.samples, 0);
  assert.deepEqual(run.summary.exits, []);
  assert.deepEqual(run.summary.selection, []);
  assert.equal(run.summary.record, null);
});
