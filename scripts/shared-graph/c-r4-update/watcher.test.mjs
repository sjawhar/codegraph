// Tests for the c-r4-update receipt watcher (plan t3s, "The watcher's test runs before any Job").
// Each test runs the watcher against a real child process that writes the traces, and a local
// create-only store that stands in for the run's protected observations.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DirectoryStore, Watcher } from './watcher.mjs';

const roots = [];
const children = [];
after(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const NAMED = 'packages/app/src/named.ts';
const IDENTITY = { job: 'infra-6812-t3s-cr4-update-x', podUid: '01234567-89ab-cdef-0123-456789abcdef', commit: 'a'.repeat(40) };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cr4-watcher-'));
  roots.push(root);
  const phaseTrace = join(root, 'phases.jsonl');
  const resolveTrace = join(root, 'resolved-files.log');
  writeFileSync(phaseTrace, '');
  return { root, phaseTrace, resolveTrace, observations: join(root, 'observations') };
}

// A writer that appends its lines one at a time and then runs until it is killed, as an update does.
function writer(lines) {
  const script = `
    const { appendFileSync } = require('node:fs');
    const lines = ${JSON.stringify(lines)};
    let i = 0;
    const next = () => {
      if (i < lines.length) { const [file, text] = lines[i++]; appendFileSync(file, text); setTimeout(next, 30); }
      else process.stdout.write('written\\n');
    };
    next();
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  child.unref();
  child.stdout.unref?.();
  const written = new Promise((resolve) => child.stdout.on('data', (data) => { if (String(data).includes('written')) resolve(); }));
  return { child, written };
}

async function until(predicate, timeoutMs = 10_000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function kill(child) {
  return new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
}

test('a writer killed after it writes the named path leaves a readable record, while a phase receipt upload is held pending', async () => {
  const f = fixture();
  const store = new DirectoryStore(f.observations);
  let releaseReceipt;
  const held = new Promise((resolve) => { releaseReceipt = resolve; });
  const putReceipt = store.putReceipt.bind(store);
  let receiptStarted = false;
  store.putReceipt = async (sequence, body) => { receiptStarted = true; await held; return putReceipt(sequence, body); };
  const updateStartedAt = Date.now();
  const watcher = new Watcher({
    phaseTrace: f.phaseTrace, resolveTrace: f.resolveTrace, named: NAMED, identity: IDENTITY, store,
    updateStartedAt, pollMs: 10, onFatal: (reason) => assert.fail(reason),
  });
  watcher.start();
  const before = new Date().toISOString();
  const { child, written } = writer([
    [f.phaseTrace, JSON.stringify({ phase: 'parse', event: 'start', wallMs: 0, cpuMicros: 0 }) + '\n'],
    [f.resolveTrace, 'packages/app/src/other.ts\n'],
    [f.resolveTrace, `${NAMED}\n`],
  ]);
  await written;
  await until(() => receiptStarted);
  await until(() => existsSync(join(f.observations, 'violation.json')));
  assert.equal(existsSync(join(f.observations, 'phase-0001.json')), false, 'the record did not wait for the pending receipt');
  await kill(child);
  const after = new Date().toISOString();
  const record = JSON.parse(readFileSync(join(f.observations, 'violation.json'), 'utf8'));
  assert.equal(record.path, NAMED);
  assert.equal(record.job, IDENTITY.job);
  assert.equal(record.podUid, IDENTITY.podUid);
  assert.equal(record.commit, IDENTITY.commit);
  assert.equal(record.traceLine, 2);
  assert(record.timestamp >= before && record.timestamp <= after, `clock timestamp ${record.timestamp}`);
  assert(Number.isFinite(record.secondsSinceUpdateStart) && record.secondsSinceUpdateStart >= 0);
  assert(record.secondsSinceUpdateStart <= (Date.now() - updateStartedAt) / 1000);
  releaseReceipt();
  const summary = await watcher.stop();
  assert.equal(summary.violation.traceLine, 2);
  assert.deepEqual(JSON.parse(readFileSync(join(f.observations, 'phase-0001.json'), 'utf8')).event, 'start');
});

for (const [name, line] of [['a prefix', `x${NAMED}`], ['a suffix', `${NAMED}x`], ['a leading directory', `./${NAMED}`], ['a trailing space', `${NAMED} `]]) {
  test(`a trace that holds only the named path with ${name} added leaves no record`, async () => {
    const f = fixture();
    const store = new DirectoryStore(f.observations);
    const watcher = new Watcher({
      phaseTrace: f.phaseTrace, resolveTrace: f.resolveTrace, named: NAMED, identity: IDENTITY, store,
      updateStartedAt: Date.now(), pollMs: 10, onFatal: (reason) => assert.fail(reason),
    });
    watcher.start();
    const { child, written } = writer([[f.resolveTrace, `a.ts\n${line}\nb.ts\n#complete 3\n`]]);
    await written;
    await new Promise((resolve) => setTimeout(resolve, 200));
    await kill(child);
    const summary = await watcher.stop();
    assert.equal(summary.violation, undefined);
    assert.equal(summary.resolveLines, 4);
    assert.deepEqual(existsSync(f.observations) ? readdirSync(f.observations) : [], []);
  });
}

test('a trace that never holds the named path leaves no record', async () => {
  const f = fixture();
  const store = new DirectoryStore(f.observations);
  const watcher = new Watcher({
    phaseTrace: f.phaseTrace, resolveTrace: f.resolveTrace, named: NAMED, identity: IDENTITY, store,
    updateStartedAt: Date.now(), pollMs: 10, onFatal: (reason) => assert.fail(reason),
  });
  watcher.start();
  const { child, written } = writer([
    [f.resolveTrace, 'a.ts\n'], [f.resolveTrace, 'packages/app/src/'], [f.resolveTrace, 'other.ts\n#complete 2\n'],
  ]);
  await written;
  await new Promise((resolve) => setTimeout(resolve, 200));
  await kill(child);
  const summary = await watcher.stop();
  assert.equal(summary.violation, undefined);
  assert.equal(summary.resolveLines, 3);
  assert.deepEqual(existsSync(f.observations) ? readdirSync(f.observations) : [], []);
});

test('the named path split across two appends is matched once the line is whole', async () => {
  const f = fixture();
  const store = new DirectoryStore(f.observations);
  const watcher = new Watcher({
    phaseTrace: f.phaseTrace, resolveTrace: f.resolveTrace, named: NAMED, identity: IDENTITY, store,
    updateStartedAt: Date.now(), pollMs: 5, onFatal: (reason) => assert.fail(reason),
  });
  watcher.start();
  const { child, written } = writer([[f.resolveTrace, 'packages/app/'], [f.resolveTrace, 'src/named.ts'], [f.resolveTrace, '\n']]);
  await written;
  await until(() => existsSync(join(f.observations, 'violation.json')));
  await kill(child);
  const summary = await watcher.stop();
  assert.equal(summary.violation.traceLine, 1);
});

test('a failed record upload stops the update and reports UNKNOWN', async () => {
  const f = fixture();
  const store = new DirectoryStore(f.observations);
  store.putViolation = async () => { throw new Error('storage refused the create'); };
  const { child } = writer([[f.resolveTrace, `${NAMED}\n`]]);
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal)));
  let fatal;
  const watcher = new Watcher({
    phaseTrace: f.phaseTrace, resolveTrace: f.resolveTrace, named: NAMED, identity: IDENTITY, store,
    updateStartedAt: Date.now(), pollMs: 10, onFatal: (reason) => { fatal = reason; child.kill('SIGKILL'); },
  });
  watcher.start();
  // The watcher may stop the writer before it reports that it wrote every line, so wait for its exit only.
  assert.equal(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 5000))]), 'SIGKILL');
  const summary = await watcher.stop();
  assert.match(fatal, /storage refused the create/);
  assert.equal(summary.state, 'UNKNOWN');
});

test('a record is created without overwriting an object that is already there', async () => {
  const f = fixture();
  const store = new DirectoryStore(f.observations);
  await store.putViolation({ path: 'earlier' });
  await assert.rejects(store.putViolation({ path: 'later' }), /EEXIST/);
  assert.equal(JSON.parse(readFileSync(join(f.observations, 'violation.json'), 'utf8')).path, 'earlier');
});

test('phase lines become numbered start and completion receipts in order', async () => {
  const f = fixture();
  const store = new DirectoryStore(f.observations);
  const watcher = new Watcher({
    phaseTrace: f.phaseTrace, resolveTrace: f.resolveTrace, named: NAMED, identity: IDENTITY, store,
    updateStartedAt: Date.now(), pollMs: 10, onFatal: (reason) => assert.fail(reason),
  });
  watcher.start();
  appendFileSync(f.phaseTrace, JSON.stringify({ phase: 'parse', event: 'start', wallMs: 0, cpuMicros: 0 }) + '\n');
  appendFileSync(f.phaseTrace, JSON.stringify({ phase: 'parse', event: 'complete', wallMs: 1500, cpuMicros: 9, filesParsed: 3 }) + '\n');
  appendFileSync(f.phaseTrace, JSON.stringify({ phase: 'resolve-and-link', event: 'start', wallMs: 0, cpuMicros: 0 }) + '\n');
  await until(() => existsSync(join(f.observations, 'phase-0003.json')));
  const summary = await watcher.stop();
  const receipts = [1, 2, 3].map((n) => JSON.parse(readFileSync(join(f.observations, `phase-000${n}.json`), 'utf8')));
  assert.deepEqual(receipts.map(({ sequence, event, phase }) => [sequence, event, phase]),
    [[1, 'start', 'parse'], [2, 'complete', 'parse'], [3, 'start', 'resolve-and-link']]);
  assert.equal(receipts[0].wallSeconds, 0);
  assert.equal(receipts[1].wallSeconds, 1.5);
  assert.equal(receipts[1].counts.filesParsed, 3);
  assert.equal(receipts[1].job, IDENTITY.job);
  assert.equal(summary.receipts, 3);
});
