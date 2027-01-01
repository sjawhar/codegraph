// Self-checks of the class-check instruments. Each case breaks the instrument's
// subject on purpose and requires the instrument to report it, so a clean result
// elsewhere means the instrument could have failed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditReads } from './audit-reads.mjs';
import {
  CHECK_CODES, CheckFailure, defineCheck, expectCheckFailure, expectCheckFailureAsync, isCheckFailure,
} from './check-failure.mjs';
import { windowPopulation } from './check-repair.mjs';
import { compareForkPatchedQueryJson, removeNodeUpdatedAt } from './project-query-json.mjs';
import { Unknown as StandaloneUnknown, compareReadStreams, graphRows } from './standalone-parity.mjs';
import { sweepOperation } from './sync-controls.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const faults = join(here, 'faults.cjs');
const scrambler = join(here, 'scramble-check-message.cjs');
const cells = [];
const cell = () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'check-tools-'));
  cells.push(dir);
  return dir;
};
// Set CHECK_TOOLS_KEEP=1 to keep the cells for reading after a failure.
after(() => {
  if (process.env.CHECK_TOOLS_KEEP !== '1') for (const dir of cells) rmSync(dir, { recursive: true, force: true });
});
const lines = (file) => existsSync(file)
  ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];

// The harness sources a planned code must be raised in: every module here but
// the tests and check-failure.mjs, and the harness entry point.
const harnessSources = () => [...readdirSync(here).filter((name) => /\.(?:mjs|cjs)$/.test(name) && !/\.test\./.test(name) &&
  name !== 'check-failure.mjs').map((name) => join(here, name)), join(here, '..', 'test-shared-graph.mjs')]
  .map((file) => readFileSync(file, 'utf8')).join('\n');
// A source raises a code where it builds the failure by name: a CheckFailure,
// a failWith or `.fail` call, or a defineCheck declaration.
const raiseSite = /(?:new CheckFailure|failWith|\.fail)\(\s*'([A-Z][A-Z_]+)'|defineCheck\(\s*'[^']+',\s*'([A-Z][A-Z_]+)'/g;
const raisedCodes = (text) => [...text.matchAll(raiseSite)].map(([, first, second]) => first ?? second);
// The planned codes that no source raises.
const unraisedCodes = (text) => {
  const raised = new Set(raisedCodes(text));
  return CHECK_CODES.filter((code) => !raised.has(code));
};

test('CheckFailure accepts only the planned codes and detail keys', () => {
  // Each planned code is raised by a harness source, and each code a source
  // raises by name is planned: read from the sources, not copied from the list.
  const sources = harnessSources();
  assert.deepEqual(unraisedCodes(sources), [], 'planned codes that no harness source raises');
  const raised = raisedCodes(sources);
  assert(raised.length > 10, `read only ${raised.length} raised codes`);
  assert.deepEqual([...new Set(raised)].filter((code) => !CHECK_CODES.includes(code)), [], 'raised codes that are not planned');
  const failure = new CheckFailure('ROW_MISMATCH', { table: 'nodes' }, 'rows differ');
  assert(failure instanceof Error && failure instanceof CheckFailure);
  assert.equal(failure.code, 'ROW_MISMATCH');
  assert.deepEqual(failure.detail, { table: 'nodes' });
  assert(Object.isFrozen(failure.detail));
  assert.throws(() => new CheckFailure('ROWS_DIFFER'), TypeError);
  assert.throws(() => new CheckFailure('ROW_MISMATCH', { file: 'x' }), TypeError);
  assert.throws(() => new CheckFailure('ROW_MISMATCH', { table: 3 }), TypeError);
  assert(isCheckFailure(failure, 'ROW_MISMATCH'));
  assert(!isCheckFailure(failure, 'BYTE_MISMATCH'));
  assert(!isCheckFailure(Object.assign(new Error('x'), { code: 'ROW_MISMATCH' })));
});

// A code that a source only consumes (`isCheckFailure(error, 'X')`, a table
// of expected codes such as check-repair.mjs's) is not raised. Each code the
// real sources raise and also name elsewhere has its raise sites removed, and
// the usage check must then name it.
test('a planned code that the harness sources only consume is not raised', () => {
  const sources = harnessSources();
  const raised = raisedCodes(sources);
  const consumedToo = [...new Set(raised)].filter((code) =>
    sources.split(`'${code}'`).length - 1 > raised.filter((other) => other === code).length);
  assert(consumedToo.length > 0, 'no planned code is both raised and consumed in the sources, so nothing was planted');
  const missed = consumedToo.filter((code) => {
    const consumedOnly = sources.replace(raiseSite, (site, first, second) =>
      ((first ?? second) === code ? site.replace(`'${code}'`, 'code') : site));
    assert.deepEqual(raisedCodes(consumedOnly).filter((other) => other === code), [], `${code} still has a raise site`);
    assert(consumedOnly.includes(`'${code}'`), `${code} is not consumed once its raise sites are gone`);
    const unraised = unraisedCodes(consumedOnly);
    return unraised.length !== 1 || unraised[0] !== code;
  });
  assert.deepEqual(missed, [], `codes counted as raised where the sources only consume them (planted: ${consumedToo.join(' ')})`);
});

test('defineCheck names one check with one code', () => {
  const check = defineCheck('tools.self-test', 'PARSED_FILES');
  assert.equal(defineCheck('tools.self-test', 'PARSED_FILES').code, 'PARSED_FILES');
  assert.throws(() => defineCheck('tools.self-test', 'BYTE_MISMATCH'), TypeError);
  assert.throws(() => defineCheck('NoDots', 'PARSED_FILES'), TypeError);
  assert.throws(() => defineCheck('tools.Self', 'PARSED_FILES'), TypeError);
  const failure = check.fail({ path: 'src/a.ts' });
  assert.equal(failure.check, 'tools.self-test');
  assert.equal(failure.code, 'PARSED_FILES');
  assert.doesNotThrow(() => check.assert(true));
  assert.throws(() => check.assert(false, { path: 'src/b.ts' }), (error) => isCheckFailure(error, 'PARSED_FILES'));
});

test('expectCheckFailure matches the code and rejects decoys, wrong codes and silence', async () => {
  const check = defineCheck('tools.expect', 'STALE_READ');
  assert.equal(expectCheckFailure(() => { throw check.fail(); }, 'STALE_READ', { check: 'tools.expect' }).code, 'STALE_READ');
  assert.throws(() => expectCheckFailure(() => {}, 'STALE_READ'), { name: 'AssertionError' });
  assert.throws(() => expectCheckFailure(() => { throw new Error('STALE_READ'); }, 'STALE_READ'), { name: 'AssertionError' });
  assert.throws(() => expectCheckFailure(() => { throw check.fail(); }, 'BYTE_MISMATCH'), { name: 'AssertionError' });
  assert.throws(() => expectCheckFailure(() => { throw check.fail(); }, 'STALE_READ', { check: 'tools.other' }),
    { name: 'AssertionError' });
  assert.equal((await expectCheckFailureAsync(async () => { throw check.fail(); }, 'STALE_READ')).code, 'STALE_READ');
  await assert.rejects(expectCheckFailureAsync(async () => {}, 'STALE_READ'), { name: 'AssertionError' });
});

const pretty = (results) => Buffer.from(`${JSON.stringify(results, null, 2)}\n`);
const result = (updatedAt, score = 1.5, extra = {}) => ({
  node: { id: 'function:a', name: 'fixtureAnchor', ...(updatedAt === undefined ? {} : { updatedAt }), filePath: 'src/core.ts', ...extra },
  score,
});

test('removeNodeUpdatedAt removes only the per-result write time', () => {
  const a = pretty([result(1700000000001), result(1700000000002, 0.5)]);
  const b = pretty([result(1800000000009), result(1800000000003, 0.5)]);
  assert(!a.equals(b), 'control: two builds print different write times');
  assert.deepEqual(removeNodeUpdatedAt(a), removeNodeUpdatedAt(b));
  assert.deepEqual(removeNodeUpdatedAt(a), pretty([result(), result(undefined, 0.5)]));
  const compact = Buffer.from(JSON.stringify([result(5)]));
  assert.deepEqual(removeNodeUpdatedAt(compact), Buffer.from(JSON.stringify([result()])));
  const last = Buffer.from(JSON.stringify([{ node: { id: 'x', updatedAt: 3 }, score: 1 }], null, 2));
  assert.deepEqual(removeNodeUpdatedAt(last), Buffer.from(JSON.stringify([{ node: { id: 'x' }, score: 1 }], null, 2)));
  assert.deepEqual(removeNodeUpdatedAt(Buffer.from('[]\n')), Buffer.from('[]\n'));
  const byteMismatch = (error) => isCheckFailure(error, 'BYTE_MISMATCH');
  assert.throws(() => removeNodeUpdatedAt(pretty([result(undefined)])), byteMismatch);
  assert.throws(() => removeNodeUpdatedAt(pretty([result('1700')])), byteMismatch);
  assert.throws(() => removeNodeUpdatedAt(pretty([result(null)])), byteMismatch);
  assert.throws(() => removeNodeUpdatedAt(Buffer.from('not json')), byteMismatch);
  assert.throws(() => removeNodeUpdatedAt(Buffer.from('{"node":{"updatedAt":1}}')), byteMismatch);
});

test('the projected comparison still fails on every other byte, stderr and status', () => {
  const run = (stdout, stderr = '', status = 0) => ({ stdout, stderr: Buffer.from(stderr), status });
  const base = pretty([result(1), result(2, 0.5)]);
  const project = (label, other) => compareReadStreams(run(base), other, { label, updatedAt: 'project' });
  assert.doesNotThrow(() => project('timestamp only', run(pretty([result(7), result(9, 0.5)]))));
  const byteMismatch = (error) => isCheckFailure(error, 'BYTE_MISMATCH');
  assert.throws(() => project('score', run(pretty([result(1, 1.25), result(2, 0.5)]))), byteMismatch);
  assert.throws(() => project('order', run(pretty([result(2, 0.5), result(1)]))), byteMismatch);
  assert.throws(() => project('other updatedAt', run(pretty([{ ...result(1), updatedAt: 4 }, result(2, 0.5)]))), byteMismatch);
  assert.throws(() => project('nested updatedAt', run(pretty([result(1, 1.5, { meta: { updatedAt: 2 } }), result(2, 0.5)]))),
    byteMismatch);
  assert.throws(() => project('whitespace', run(Buffer.from(JSON.stringify([result(1), result(2, 0.5)])))), byteMismatch);
  assert.throws(() => project('stderr', run(base, 'warning\n')), byteMismatch);
  assert.throws(() => project('status', run(base, '', 1)), byteMismatch);
  assert.throws(() => compareReadStreams(run(base), run(pretty([result(7), result(9, 0.5)])), { label: 'raw', updatedAt: 'raw' }),
    byteMismatch);
});

// R5 a-F16: a dump section holds as many rows as its header declares, or the
// dump is not a graph both arms can be compared on.
test('standalone parity reads a dump section only with the rows its header declares', () => {
  const row = JSON.stringify({ id: 'a' });
  assert.deepEqual(graphRows(`== nodes (1)\n${row}\n== edges (0)\n`), { nodes: [row], edges: [] });
  for (const dump of [`== nodes (2)\n${row}\n== edges (0)\n`, `== nodes (1)\n${row}\n== edges (1)\n`,
    `== nodes (0)\n${row}\n== edges (0)\n`]) {
    assert.throws(() => graphRows(dump), StandaloneUnknown, dump);
  }
});

test('compareForkPatchedQueryJson requires the fork to omit only node.updatedAt', () => {
  const pristine = pretty([result(1700000000001), result(1700000000002, 0.5)]);
  const fork = pretty([result(), result(undefined, 0.5)]);
  assert.doesNotThrow(() => compareForkPatchedQueryJson(fork, pristine));
  assert.throws(() => compareForkPatchedQueryJson(pristine, pristine), (error) => isCheckFailure(error, 'FORK_PATCH_MISSING'));
  const changed = Buffer.from(fork);
  changed[fork.indexOf('fixtureAnchor')] = 'F'.charCodeAt(0);
  assert.throws(() => compareForkPatchedQueryJson(changed, pristine), (error) => isCheckFailure(error, 'BYTE_MISMATCH'));
});

function runScrambled(dir, body, only) {
  const script = join(dir, `case-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(script, body);
  const log = join(dir, `scramble-${Math.random().toString(16).slice(2)}.jsonl`);
  const result = spawnSync(process.execPath, ['--require', scrambler, script], {
    env: { ...process.env, CODEGRAPH_SCRAMBLE_CHECK_MESSAGE: JSON.stringify({ log, ...(only ? { only } : {}) }) },
    encoding: 'utf8',
  });
  return { ...result, log: lines(log) };
}

test('the scrambler breaks message-pinned controls and keeps code-matched controls', () => {
  const dir = cell();
  const checkFailure = JSON.stringify(new URL('./check-failure.mjs', import.meta.url).href);
  const pinned = runScrambled(dir, `
    import assert from 'node:assert/strict';
    assert.throws(() => { throw new Error('parse trace recorded 3 files'); }, { message: /parse trace recorded/ });
  `);
  assert.equal(pinned.status, 1, pinned.stderr);
  assert.match(pinned.stderr, /did not match the regular expression|AssertionError/);
  assert.equal(pinned.log.length, 1);
  assert.equal(pinned.log[0].via, 'assert.throws');
  assert.equal(pinned.log[0].original, 'parse trace recorded 3 files');
  assert.notEqual(pinned.log[0].scrambled, pinned.log[0].original);
  const named = runScrambled(dir, `
    import { throws } from 'node:assert';
    throws(() => { throw new Error('impact did not show both definitions'); }, /impact did not show both definitions/);
  `);
  assert.equal(named.status, 1, named.stderr);
  assert.equal(named.log.length, 1);
  const coded = runScrambled(dir, `
    import { CheckFailure, expectCheckFailure, defineCheck } from ${checkFailure};
    const check = defineCheck('tools.scramble', 'BYTE_MISMATCH');
    const error = expectCheckFailure(() => { throw check.fail({ subject: 'query' }, 'CLI byte mismatch'); }, 'BYTE_MISMATCH');
    if (error.message === 'CLI byte mismatch' || !(error instanceof CheckFailure)) process.exit(3);
    if (error.detail.subject !== 'query' || error.check !== 'tools.scramble') process.exit(4);
  `);
  assert.equal(coded.status, 0, coded.stderr);
  assert.deepEqual(coded.log.map(({ via, check, code }) => ({ via, check, code })),
    [{ via: 'check-failure', check: 'tools.scramble', code: 'BYTE_MISMATCH' }]);
  const selected = runScrambled(dir, `
    import assert from 'node:assert/strict';
    assert.throws(() => { throw new Error('first pinned control'); }, { message: /first pinned control/ });
    assert.throws(() => { throw new Error('second pinned control'); }, { message: /second pinned control/ });
  `, { matcher: 'second pinned' });
  assert.equal(selected.status, 1, selected.stderr);
  assert.deepEqual(selected.log.map(({ original }) => original), ['second pinned control']);
  const silent = runScrambled(dir, `
    import assert from 'node:assert/strict';
    assert.throws(() => {}, /never thrown/);
  `);
  assert.equal(silent.status, 1);
  assert.equal(silent.log.length, 0, 'the scrambler must not invent a thrown error');
});

// A synthetic writer that reports verification windows the way
// src/shared/phases.ts does and performs real fs and git calls in each window.
const syntheticProduct = `
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { appendFileSync } = require('node:fs');
  const root = process.argv[2];
  function report(window, route, edge, publish) {
    const harness = process.env.CODEGRAPH_HARNESS_FAULT;
    if (!harness) return;
    const receipt = { pid: process.pid, window, route, edge, ...(publish ? { publish } : {}) };
    const { receipts } = JSON.parse(harness);
    if (typeof receipts === 'string') appendFileSync(receipts, JSON.stringify(receipt) + '\\n');
    const hook = globalThis[Symbol.for('codegraph.harness.verification-window')];
    if (typeof hook === 'function') hook(receipt);
  }
  fs.readFileSync(path.join(root, 'outside.txt'));
  report('initial-verification', null, 'start');
  fs.statSync(path.join(root, 'a.txt'));
  fs.readFileSync(path.join(root, 'a.txt'), 'utf8');
  execFileSync('git', ['--version']);
  report('initial-verification', null, 'end');
  report('late-revalidation', 'wal', 'start', 'commit');
  fs.readdirSync(root);
  report('late-revalidation', 'wal', 'end', 'commit');
  report('publication', 'wal', 'start', 'commit');
  fs.writeFileSync(path.join(root, 'published.txt'), 'x');
  report('publication', 'wal', 'end', 'commit');
  fs.readFile(path.join(root, 'a.txt'), (error) => { if (error) { console.error(error.code); process.exitCode = 9; } });
`;

function product(dir, plan, harness = {}) {
  const root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'a.txt'), 'a');
  writeFileSync(join(root, 'outside.txt'), 'o');
  const script = join(dir, 'product.cjs');
  writeFileSync(script, syntheticProduct);
  const receipts = join(dir, 'windows.jsonl');
  // The product stands in for the release CLI, whose Node 24 prints no warning when faults.cjs
  // loads node:sqlite. Node 22 prints an ExperimentalWarning on stderr, which the tests below read;
  // the harness itself runs with the same flag (package.json test:shared-graph).
  const env = {
    ...process.env,
    NODE_OPTIONS: `--disable-warning=ExperimentalWarning --require ${JSON.stringify(faults)}`,
    CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts, ...harness }),
    CODEGRAPH_FAULT_PLAN: JSON.stringify(plan),
  };
  return { root, script, env, receipts };
}

test('inventory counts real calls per reported window and UNKNOWN covers an empty window', () => {
  const dir = cell();
  const { root, script, env, receipts } = product(dir, { mode: 'inventory', dir });
  const result = spawnSync(process.execPath, [script, root], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const files = readdirSync(dir).filter((name) => /^faults\.\d+\.jsonl$/.test(name));
  assert.equal(files.length, 1);
  const records = lines(join(dir, files[0]));
  assert.equal(new Set(records.map(({ pid }) => pid)).size, 1);
  const population = windowPopulation(records);
  assert.equal(population['initial-verification'].calls, 3);
  assert.deepEqual(population['initial-verification'].ops, ['statSync', 'readFileSync', 'child_process.execFileSync']);
  assert.equal(population['late-revalidation/wal'].calls, 1);
  assert.equal(population['publication/wal'].calls, 1);
  assert.equal(records.some((record) => record.path?.endsWith('windows.jsonl')), false, 'receipt writes are not product calls');
  assert(records.some((record) => record.kind === 'call' && record.window === null && record.op === 'readFile'),
    'callback calls after the windows are recorded');
  assert.deepEqual(lines(receipts).map(({ window, edge }) => `${window}:${edge}`), [
    'initial-verification:start', 'initial-verification:end', 'late-revalidation:start', 'late-revalidation:end',
    'publication:start', 'publication:end',
  ]);
  const empty = windowPopulation(records.filter((record) => !(record.kind === 'call' && record.window === 'late-revalidation')));
  assert.equal(empty['late-revalidation/wal'].unknown, 'window reported but no call reached it');
  assert.equal(windowPopulation([])['initial-verification'].unknown, 'window never reported');
});

test('a fault at the same ordinal and a different private-stage leaf is a mismatch', () => {
  function observedWrite(leaf, inject) {
    const dir = cell();
    const plan = inject ? { mode: 'throw', window: 'initial-verification', at: 1, error: 'EIO', dir }
      : { mode: 'inventory', dir };
    const { root, script, env } = product(dir, plan);
    const stage = mkdtempSync(join(root, '.overlay-'));
    const replay = mkdtempSync(join(stage, '.replay-'));
    const target = join(replay, leaf);
    writeFileSync(script, `
      const fs = require('node:fs');
      const report = globalThis[Symbol.for('codegraph.harness.verification-window')];
      report({ pid: process.pid, window: 'initial-verification', route: null, edge: 'start' });
      try { fs.writeFileSync(process.argv[2], 'marker'); }
      catch (error) { console.error(error.code); process.exitCode = 1; }
      report({ pid: process.pid, window: 'initial-verification', route: null, edge: 'end' });
    `);
    const run = spawnSync(process.execPath, [script, target], { env, encoding: 'utf8' });
    assert.equal(run.status, inject ? 1 : 0, run.stderr);
    assert.equal(run.stderr.trim(), inject ? 'EIO' : '');
    assert.equal(existsSync(target), !inject);
    const calls = lines(join(dir, `faults.${run.pid}.jsonl`))
      .filter(row => row.kind === 'call' && row.window === 'initial-verification');
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.ordinal, 1);
    assert.equal(call.path, target);
    assert.equal(call.threw, inject);
    assert.equal(call.injected === true, inject);
    return sweepOperation(call, { root: dir }, { overlay: join(root, 'overlay.db'), generation: 'test-generation' });
  }

  const census = observedWrite('.shared-overlay-staging', false);
  assert.deepEqual(observedWrite('.shared-overlay-staging', true), census);
  const wrong = observedWrite('.another-staging-leaf', true);
  assert.equal(wrong.op, census.op);
  assert.notDeepEqual(wrong, census);
});

test('a git diff fault matches only its fixture’s base commit operand', () => {
  const root = '/fixture';
  const overlay = join(root, 'overlay.db');
  const leftCommit = '1'.repeat(40);
  const rightCommit = '2'.repeat(40);
  const normalizeDiff = (sourceCommit, observed) => sweepOperation({
    op: 'child_process.execFileSync',
    argv: ['git', '--no-optional-locks', '-C', root, 'diff', '--name-status', observed, '--'],
  }, { root }, { overlay, generation: 'test-generation', sourceCommit });
  const census = normalizeDiff(leftCommit, leftCommit);
  assert.deepEqual(normalizeDiff(rightCommit, rightCommit), census);
  assert.notDeepEqual(normalizeDiff(rightCommit, leftCommit), census);
});

test('a FileHandle read in verification is counted and can receive the selected fault', () => {
  const dir = cell();
  const { root, script, env } = product(dir, {
    mode: 'throw', window: 'initial-verification', at: 3, error: 'EIO', dir,
  });
  writeFileSync(script, `
    const fs = require('node:fs');
    const file = require('node:path').join(process.argv[2], 'a.txt');
    const report = globalThis[Symbol.for('codegraph.harness.verification-window')];
    (async () => {
      report({ pid: process.pid, window: 'initial-verification', route: null, edge: 'start' });
      const handle = await fs.promises.open(file, 'r');
      try {
        await handle.stat();
        await handle.read(Buffer.alloc(1), 0, 1, 0);
      } finally {
        await handle.close();
      }
    })().catch(error => { console.error(error.code); process.exitCode = 1; });
  `);
  const result = spawnSync(process.execPath, [script, root], { env, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trim(), 'EIO');
  const calls = lines(join(dir, `faults.${result.pid}.jsonl`)).filter(({ kind }) => kind === 'call');
  assert.deepEqual(calls.filter(({ window }) => window === 'initial-verification')
    .map(({ op, ordinal, injected }) => [op, ordinal, injected === true]), [
    ['promises.open', 1, false], ['FileHandle.stat', 2, false],
    ['FileHandle.read', 3, true], ['FileHandle.close', 4, false],
  ]);
});

for (const error of ['EACCES', 'ELOOP', 'EIO', 'EMFILE', 'Error']) {
  test(`throw at ordinal 1 of each window injects ${error} from the child PID`, () => {
    for (const [window, route] of [['initial-verification'], ['late-revalidation', 'wal'], ['publication', 'wal']]) {
      const dir = cell();
      const { root, script, env } = product(dir, { mode: 'throw', window, ...(route ? { route } : {}), at: 1, error, dir });
      const result = spawnSync(process.execPath, [script, root], { env, encoding: 'utf8' });
      assert.notEqual(result.status, 0, `${window} ${error} was not injected`);
      if (error !== 'Error') assert.match(result.stderr, new RegExp(error));
      const [file] = readdirSync(dir).filter((name) => /^faults\.\d+\.jsonl$/.test(name));
      const injected = lines(join(dir, file)).filter((record) => record.injected);
      assert.equal(injected.length, 1);
      assert.equal(injected[0].threw, true);
      assert.equal(injected[0].window, window);
      assert.equal(injected[0].ordinal, 1);
      assert.equal(injected[0].pid, result.pid);
    }
  });
}

test('a git call fails the way execFileSync fails', () => {
  const dir = cell();
  const { root, script, env } = product(dir, { mode: 'throw', window: 'initial-verification', at: 3, error: 'EMFILE', dir });
  const result = spawnSync(process.execPath, [script, root], { env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /EMFILE/);
  const [file] = readdirSync(dir).filter((name) => /^faults\.\d+\.jsonl$/.test(name));
  const [injected] = lines(join(dir, file)).filter((record) => record.injected);
  assert.equal(injected.op, 'child_process.execFileSync');
  assert.deepEqual(injected.argv, ['git', '--version']);
});

// A failed assertion while a child is paused must not leave it blocked until
// its pause times out: release it and stop it.
function releaseOnExit(child, release) {
  if (!existsSync(release)) writeFileSync(release, '');
  if (child.exitCode === null && child.signalCode === null) child.kill();
}

async function paused(dir, plan) {
  const ready = join(dir, 'ready');
  const release = join(dir, 'release');
  const { root, script, env } = product(dir, { ...plan, ready, release });
  const child = spawn(process.execPath, [script, root], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    for (let i = 0; i < 500 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert(existsSync(ready), `pause never became ready: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(child.exitCode, null, 'the paused child did not wait for release');
    const state = JSON.parse(readFileSync(ready, 'utf8'));
    writeFileSync(release, '');
    const { code } = await exited;
    assert.equal(code, 0, stderr);
    return { state, pid: child.pid };
  } finally { releaseOnExit(child, release); }
}

test('pause blocks at a call ordinal and at a window edge until release exists', async () => {
  const atCall = await paused(cell(), { mode: 'pause', window: 'late-revalidation', at: 1 });
  assert.equal(atCall.state.pid, atCall.pid);
  assert.equal(atCall.state.op, 'readdirSync');
  const atEdge = await paused(cell(), { mode: 'pause', window: 'publication', at: 'start' });
  assert.deepEqual([atEdge.state.window, atEdge.state.route, atEdge.state.at], ['publication', 'wal', 'start']);
});

test('pause at a backup progress step leaves pages remaining', async () => {
  const dir = cell();
  const ready = join(dir, 'ready');
  const release = join(dir, 'release');
  const script = join(dir, 'backup.mjs');
  writeFileSync(script, `
    import { DatabaseSync, backup } from 'node:sqlite';
    const [source, destination] = process.argv.slice(2);
    const db = new DatabaseSync(source);
    db.exec('CREATE TABLE t(x BLOB)');
    const insert = db.prepare('INSERT INTO t VALUES (zeroblob(4096))');
    for (let i = 0; i < 40; i++) insert.run();
    const hook = globalThis[Symbol.for('codegraph.harness.verification-window')];
    hook({ pid: process.pid, window: 'publication', route: 'private-swap', edge: 'start', publish: 'backup' });
    await backup(db, destination);
    hook({ pid: process.pid, window: 'publication', route: 'private-swap', edge: 'end', publish: 'backup' });
  `);
  const child = spawn(process.execPath, [script, join(dir, 'a.db'), join(dir, 'b.db')], {
    env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(faults)}`,
      CODEGRAPH_FAULT_PLAN: JSON.stringify({ mode: 'pause', window: 'publication', at: 'backup', ready, release }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    for (let i = 0; i < 500 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert(existsSync(ready), stderr);
    const state = JSON.parse(readFileSync(ready, 'utf8'));
    assert(state.remainingPages > 0 && state.totalPages > state.remainingPages, JSON.stringify(state));
    assert.equal(state.publish, 'backup');
    writeFileSync(release, '');
    assert.equal(await exited, 0, stderr);
  } finally { releaseOnExit(child, release); }
});

test('the existing publication hooks keep their shape', async () => {
  const dir = cell();
  const ready = join(dir, 'ready');
  const release = join(dir, 'release');
  const script = join(dir, 'rename.cjs');
  writeFileSync(script, `
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.argv[2], 'staged.db'), '');
    fs.renameSync(path.join(process.argv[2], 'staged.db'), path.join(process.argv[2], 'overlay-x.db'));
  `);
  const child = spawn(process.execPath, [script, dir], {
    env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(faults)}`,
      CODEGRAPH_HARNESS_FAULT: JSON.stringify({ kind: 'overlay', ready, release }) },
  });
  try {
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    for (let i = 0; i < 500 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(readFileSync(ready, 'utf8'), String(child.pid));
    assert(!existsSync(join(dir, 'overlay-x.db')), 'rename ran before release');
    writeFileSync(release, '');
    assert.equal(await exited, 0);
    assert(existsSync(join(dir, 'overlay-x.db')));
  } finally { releaseOnExit(child, release); }
});

test('the preload refuses to load with no plan, so a blind run cannot pass', () => {
  // The refusal is told from a preload that never loaded (MODULE_NOT_FOUND)
  // or any other failure at load by the preload's own refusal text.
  const refusal = /faults\.cjs needs a CODEGRAPH_HARNESS_FAULT kind or CODEGRAPH_FAULT_PLAN/;
  const load = (preload) => spawnSync(process.execPath, ['--require', preload, '-e', '0'], {
    env: { ...process.env, CODEGRAPH_HARNESS_FAULT: '', CODEGRAPH_FAULT_PLAN: '' }, encoding: 'utf8',
  });
  const result = load(faults);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, refusal);
  const missing = load(join(cell(), 'missing-faults.cjs'));
  assert.notEqual(missing.status, 0);
  assert.doesNotMatch(missing.stderr, refusal);
});

test('the forced fallback throws the product class once at the WAL late-revalidation start', () => {
  const dir = cell();
  const patchModule = join(dir, 'replay-patch-storage.cjs');
  writeFileSync(patchModule, 'class UnprovedOverlayPatch extends Error {}\nmodule.exports = { UnprovedOverlayPatch };\n');
  const receipts = join(dir, 'windows.jsonl');
  const script = join(dir, 'fallback.cjs');
  writeFileSync(script, `
    const { UnprovedOverlayPatch } = require(${JSON.stringify(patchModule)});
    const hook = globalThis[Symbol.for('codegraph.harness.verification-window')];
    const report = (window, route, edge, publish) => hook({ pid: process.pid, window, route, edge, publish });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        report('late-revalidation', 'wal', 'start', 'commit');
        report('late-revalidation', 'wal', 'end', 'commit');
        console.log('wal');
      } catch (error) {
        console.log(error instanceof UnprovedOverlayPatch ? 'fallback:' + error.message : 'other');
      }
    }
  `);
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env,
    NODE_OPTIONS: `--require ${JSON.stringify(faults)}`, CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts }),
    CODEGRAPH_FAULT_PLAN: JSON.stringify({ mode: 'inventory', dir, transition: 'unproved-patch', patchModule }) } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['fallback:harness-forced-fallback', 'wal']);
  const [file] = readdirSync(dir).filter((name) => /^faults\.\d+\.jsonl$/.test(name));
  assert.equal(lines(join(dir, file)).filter(({ kind }) => kind === 'transition').length, 1);
});

test('the read audit maps a read only to a trace line of the same pid and thread', () => {
  const fixture = auditFixture();
  fixture.trace[0] = { ...fixture.trace[0], thread: 5 };
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'package.json');
  const otherProcess = auditFixture();
  otherProcess.trace[0].pid = 2;
  assert.throws(() => auditReads(otherProcess), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'package.json');
  const noThread = auditFixture();
  delete noThread.trace[0].thread;
  assert.throws(() => auditReads(noThread), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'package.json');
  const same = auditFixture();
  same.trace[0] = { ...same.trace[0], thread: undefined, threadId: 2 };
  assert.equal(auditReads(same).result, 'pass');
  const bytes = auditFixture();
  bytes.trace[0] = { ...bytes.trace[0], bytesDigest: 'other' };
  bytes.inventory[2] = { ...bytes.inventory[2], sha256: 'read' };
  assert.throws(() => auditReads(bytes), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'package.json');
});

test('worker threads are inventoried for the read audit', () => {
  const dir = cell();
  const script = join(dir, 'worker.cjs');
  writeFileSync(join(dir, 'seed.txt'), 'seed');
  writeFileSync(script, `
    const { Worker } = require('node:worker_threads');
    new Worker('require("node:fs").readFileSync(' + JSON.stringify(${JSON.stringify(join(dir, 'seed.txt'))}) + ')', { eval: true });
  `);
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(faults)}`,
      CODEGRAPH_FAULT_PLAN: JSON.stringify({ mode: 'inventory', dir }) }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const [file] = readdirSync(dir).filter((name) => /^faults\.\d+\.jsonl$/.test(name));
  const seeded = lines(join(dir, file)).filter((record) => record.path === join(dir, 'seed.txt'));
  assert.equal(seeded.length, 1);
  assert(seeded[0].thread > 0);
  assert.equal(seeded[0].sha256, '19b25856e1c150ca834cffc8b59b23adbd0ec0389e58eb22b3b64768098d002b');
});

test('preload records bytes from a descriptor only after a complete read', () => {
  const dir = cell();
  const file = join(dir, 'seed.txt');
  writeFileSync(file, 'seed');
  const program = `
    const fs = require('node:fs');
    const file = process.argv[1];
    const buffer = Buffer.alloc(2);
    let fd = fs.openSync(file, 'r');
    fs.readSync(fd, buffer, 0, 2, 0);
    fs.closeSync(fd);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buffer, 0, 2, 0);
    fs.readSync(fd, buffer, 0, 2, 2);
    fs.readSync(fd, buffer, 0, 2, 4);
    fs.closeSync(fd);
    fd = fs.openSync(file, 'r');
    fs.readFileSync(fd);
    fs.closeSync(fd);
  `;
  const result = spawnSync(process.execPath, ['-e', program, file], {
    env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(faults)}`,
      CODEGRAPH_FAULT_PLAN: JSON.stringify({ mode: 'inventory', dir }) }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const records = lines(join(dir, `faults.${result.pid}.jsonl`)).filter((record) => record.path === file);
  const opens = records.filter(({ op }) => op === 'openSync');
  assert.equal(opens.length, 3);
  assert.equal(new Set(opens.map(({ fileId }) => fileId)).size, 3);
  const receipts = records.filter(({ kind }) => kind === 'content');
  assert.equal(receipts.length, 1);
  const sha256 = '19b25856e1c150ca834cffc8b59b23adbd0ec0389e58eb22b3b64768098d002b';
  assert.equal(receipts[0].fileId, opens[1].fileId);
  assert.equal(receipts[0].throughReadIndex, 3);
  assert.equal(receipts[0].sha256, sha256);
  const prefix = records.filter(({ op, fileId }) => op === 'readSync' && fileId === opens[0].fileId);
  assert.equal(prefix.length, 1);
  assert.equal(prefix[0].bytesRead, 2);
  assert.equal(prefix[0].sha256, undefined);
  assert.equal(records.find(({ op, fileId }) => op === 'readFileSync' && fileId === opens[2].fileId)?.sha256, sha256);
});

test('the read audit rejects a real same-path prefix of a changed tracked file', () => {
  const dir = cell();
  const file = join(dir, 'seed.txt');
  writeFileSync(file, 'seed');
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  const snapshot = { files: { 'seed.txt': sha256 } };
  const audit = (mode = 'unchanged') => {
    const program = `
      const fs = require('node:fs');
      const file = process.argv[1];
      const fd = fs.openSync(file, 'r');
      fs.fstatSync(fd);
      const buffer = Buffer.alloc(4);
      if (fs.readSync(fd, buffer, 0, buffer.length, null) !== 4 || buffer.toString() !== 'seed') {
        throw new Error('the control did not read the expected prefix');
      }
      if (process.argv[2] === 'changed-time') fs.utimesSync(file, 0, 0);
      fs.fstatSync(fd);
      fs.closeSync(fd);
    `;
    const result = spawnSync(process.execPath, ['--require', faults, '-e', program, file, mode], {
      env: { ...process.env, CODEGRAPH_FAULT_PLAN: JSON.stringify({ mode: 'inventory', dir }) }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return lines(join(dir, `faults.${result.pid}.jsonl`)).filter((record) => record.path === file);
  };
  const check = inventory => auditReads({ root: dir, snapshot, inventory, trace: [], manifest: [], subjectWithoutTrace: true });

  writeFileSync(file, 'seed-extra');
  const incomplete = audit();
  const prefix = incomplete.find(({ op }) => op === 'readSync');
  assert.equal(prefix?.chunkSha256, sha256);
  assert(!incomplete.some(({ kind }) => kind === 'content'));
  // The prefix read itself must be unrecorded, not only the open before it.
  const prefixRead = ({ op, path }) => op === 'readSync' && path === 'seed.txt';
  assert.throws(() => check(incomplete), (error) =>
    isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'seed.txt' && error.unrecorded?.some(prefixRead) === true,
  'the readSync prefix of the changed file is not among the unrecorded reads');

  writeFileSync(file, 'seed');
  const complete = audit();
  const receipt = complete.find(({ kind }) => kind === 'content');
  assert.equal(receipt?.completion, 'stable-stat');
  assert.equal(receipt?.sha256, sha256);
  assert.equal(check(complete).result, 'pass');

  const changed = audit('changed-time');
  const [before, after] = changed.filter(({ op }) => op === 'fstatSync').map(({ stat }) => stat);
  assert.equal(before.ino, after.ino);
  assert.equal(before.dev, after.dev);
  assert.equal(before.size, after.size);
  assert.notEqual(before.mtimeMs, after.mtimeMs);
  assert(!changed.some(({ kind }) => kind === 'content'));
  assert.throws(() => check(changed), (error) =>
    isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'seed.txt' && error.unrecorded?.some(prefixRead) === true,
  'the readSync prefix read across a time change is not among the unrecorded reads');
});

function auditFixture() {
  const root = '/checkout';
  const snapshot = { files: { 'src/a.ts': 'aa', 'Cargo.toml': 'cc' } };
  const call = (op, path, extra = {}) => ({ kind: 'call', pid: 1, thread: 0, op, path, threw: false, ...extra });
  const inventory = [
    call('readFileSync', '/checkout/src/a.ts', { sha256: 'aa' }),
    call('statSync', '/checkout/src/a.ts'),
    call('readFileSync', '/checkout/package.json', { thread: 2, sha256: 'pkg-bytes' }),
    call('readdirSync', '/checkout/members'),
    call('readFileSync', '/checkout/members/x/Cargo.toml', { sha256: 'cargo-bytes' }),
    call('readFileSync', '/outside/lib.js'),
    call('writeFileSync', '/checkout/.codegraph/x'),
  ];
  const trace = [
    { pid: 1, thread: 2, seq: 1, op: 'readText', path: 'package.json', profile: 'resolver', digest: 'p1', bytesDigest: 'pkg-bytes', parent: null, recorded: true },
    { pid: 1, thread: 0, seq: 2, op: 'derived', name: 'workspace-fingerprint', path: '.', profile: 'resolver', digest: 'd1', parent: null, recorded: true },
    { pid: 1, thread: 0, seq: 3, op: 'list', path: 'members', profile: 'resolver', digest: 'l1', parent: 2, recorded: false },
    { pid: 1, thread: 0, seq: 4, op: 'readText', path: 'members/x/Cargo.toml', profile: 'resolver', digest: 'c1', bytesDigest: 'cargo-bytes', parent: 2, recorded: false },
  ];
  const manifest = [
    { op: { op: 'readText', path: 'package.json', profile: 'resolver' }, digest: 'p1' },
    { op: { op: 'derived', name: 'workspace-fingerprint', path: '.', profile: 'resolver' }, digest: 'd1' },
  ];
  return { root, snapshot, inventory, trace, manifest };
}

test('the read audit maps reads to the snapshot, top-level witnesses and derived parents', () => {
  const fixture = auditFixture();
  const report = auditReads(fixture);
  assert.equal(report.result, 'pass', JSON.stringify(report.unrecorded));
  assert.deepEqual(report.categories, { tracked: 2, traced: 1, nested: 2, allowed: 0 });
});

test('the read audit fails a seeded unwitnessed read and a deleted derived witness', () => {
  const seeded = auditFixture();
  seeded.inventory.push({ kind: 'call', pid: 1, thread: 3, op: 'readFileSync', path: '/checkout/.env.seed', threw: false });
  assert.throws(() => auditReads(seeded), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === '.env.seed');
  const deleted = auditFixture();
  deleted.manifest = deleted.manifest.filter(({ op }) => op.op !== 'derived');
  assert.throws(() => auditReads(deleted), (error) => isCheckFailure(error, 'UNRECORDED_READ') &&
    ['members', 'members/x/Cargo.toml'].includes(error.detail.path));
  const changed = auditFixture();
  changed.inventory[0].sha256 = 'zz';
  assert.throws(() => auditReads(changed), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'src/a.ts');
  // A witnessed trace of the same edited bytes does not excuse a tracked file
  // whose bytes differ from the snapshot.
  const witnessedEdit = auditFixture();
  witnessedEdit.inventory[0].sha256 = 'zz';
  const edit = { op: 'readText', path: 'src/a.ts', profile: 'resolver' };
  witnessedEdit.trace.push({ ...edit, pid: 1, thread: 0, seq: 7, digest: 'edited', bytesDigest: 'zz', parent: null, recorded: true });
  witnessedEdit.manifest.push({ op: edit, digest: 'edited' });
  assert.throws(() => auditReads(witnessedEdit), (error) => isCheckFailure(error, 'UNRECORDED_READ') &&
    error.detail.path === 'src/a.ts', 'a witnessed read of bytes that differ from the snapshot passed');
});

test('the read audit keeps paths beginning with two dots inside the checkout', () => {
  const fixture = auditFixture();
  fixture.inventory.push({ ...fixture.inventory[0], path: '/checkout/..kit/hidden.ts' });
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === '..kit/hidden.ts');
});

test('the read audit requires raw bytes to match a tracked content read', () => {
  const fixture = auditFixture();
  delete fixture.inventory[0].sha256;
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'src/a.ts');
});

test('the read audit requires an independent observation for a child kind or realpath probe', () => {
  for (const op of ['statSync', 'realpathSync']) {
    const fixture = auditFixture();
    fixture.inventory.push({ ...fixture.inventory[3], op, path: '/checkout/members/x' });
    assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'members/x');
  }
  // The product covers a realpath only as the containment probe of a detection
  // operation; a nested one is covered through its witnessed derived parent.
  const fixture = auditFixture();
  fixture.inventory.push({ ...fixture.inventory[3], op: 'realpathSync', path: '/checkout/members/x', inputSeq: 5 });
  fixture.trace.push({ ...fixture.trace[3], seq: 5, op: 'kind', path: 'members/x', profile: 'detection', digest: 'loc',
    bytesDigest: undefined });
  assert.equal(auditReads(fixture).categories.nested, 3);
});

test('a same-digest witness for another derivation or package cannot cover a nested read', () => {
  const fixture = auditFixture();
  fixture.trace[1] = { ...fixture.trace[1], name: 'package-location', packageName: '@scope/one' };
  fixture.manifest[1].op = { ...fixture.manifest[1].op, name: 'package-location', packageName: '@scope/two' };
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'members');
  delete fixture.manifest[1].op.packageName;
  fixture.manifest[1].op.name = 'cargo-aliases';
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'members');
  fixture.manifest[1].op = { packageName: '@scope/one', op: 'derived', path: '.', profile: 'resolver', name: 'package-location' };
  assert.equal(auditReads(fixture).result, 'pass');
});

test('the read audit never takes a first-chunk prefix for the bytes of a bounded read, even in its exact scope', () => {
  const fixture = auditFixture();
  const operation = { op: 'readText', path: 'src/a.ts', profile: 'resolver', maxBytes: 4 };
  const trace = { ...operation, pid: 1, thread: 0, seq: 9, digest: 'bounded', bytesDigest: 'aa', recorded: true };
  fixture.trace.push(trace);
  fixture.manifest.push({ op: operation, digest: trace.digest });
  const open = { ...fixture.inventory[0], op: 'openSync', fileId: 1, fd: 12, sha256: undefined, inputSeq: 9 };
  const stat = { ...open, op: 'fstatSync', stat: { dev: 1, ino: 2, size: 4, mtimeMs: 3, ctimeMs: 3 } };
  const read = { ...open, op: 'readSync', readIndex: 1, position: 0, bytesRead: 4, chunkSha256: 'aa' };
  fixture.inventory.splice(0, 1, open, stat, read);
  // No end-of-file receipt: the preload never saw the bytes after the prefix (README).
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'src/a.ts',
    'a witnessed first-chunk prefix without an end-of-file receipt passed');
  // The same open read through end of file is tracked.
  const eof = { ...read, readIndex: 2, position: 4, bytesRead: 0, chunkSha256: undefined };
  fixture.inventory.push(eof, { ...eof, kind: 'content', throughReadIndex: 2, sha256: 'aa' });
  assert.deepEqual(auditReads(fixture).categories, { tracked: 5, traced: 1, nested: 2, allowed: 0 });
});

test('the read audit ties bounded bytes to the same open and through the recorded EOF', () => {
  const fixture = auditFixture();
  const open = { ...fixture.inventory[0], op: 'openSync', fileId: 1, fd: 12, sha256: undefined };
  const read = { ...open, op: 'readSync', readIndex: 1, bytesRead: 4 };
  const eof = { ...read, readIndex: 2, bytesRead: 0, position: 4 };
  const observed = { ...eof, kind: 'content', throughReadIndex: 2, sha256: 'aa' };
  fixture.inventory.splice(0, 1, open, read, eof, observed);
  assert.equal(auditReads(fixture).result, 'pass');
  for (const unrelated of [
    { ...observed, pid: 9 }, { ...observed, thread: 1 }, { ...observed, fileId: 2 },
    { ...observed, path: '/checkout/src/b.ts' },
  ]) {
    fixture.inventory[3] = unrelated;
    assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'src/a.ts');
  }
  fixture.inventory[3] = observed;
  fixture.inventory.push({ ...read, readIndex: 3 });
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'src/a.ts');
});

test('the read audit counts FileHandle reads and checks their own byte receipts', () => {
  const fixture = auditFixture();
  const open = { ...fixture.inventory[0], op: 'promises.open', fileId: 1, fd: 12, sha256: undefined };
  const read = { ...open, op: 'FileHandle.read', readIndex: 1, position: 0, bytesRead: 4 };
  const eof = { ...read, readIndex: 2, position: 4, bytesRead: 0 };
  const receipt = { ...eof, kind: 'content', throughReadIndex: 2, sha256: 'aa' };
  fixture.inventory.splice(0, 1, open, read, eof, receipt);
  assert.equal(auditReads(fixture).categories.tracked, 4);
  fixture.inventory.push({ ...read, path: '/checkout/.untracked', fileId: 9 });
  assert.throws(() => auditReads(fixture), (error) =>
    isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === '.untracked');
});

test('a containment probe is covered by its exact witnessed detection operation', () => {
  const fixture = auditFixture();
  const operation = { op: 'kind', path: 'config/routes.rb', profile: 'detection' };
  fixture.manifest.push({ op: operation, digest: 'missing-routes' });
  fixture.trace.push({ ...operation, pid: 1, thread: 0, seq: 9, parent: null, recorded: true, digest: 'missing-routes' });
  const probe = { kind: 'call', pid: 1, thread: 0, path: '/checkout/config/routes.rb', op: 'realpathSync', inputSeq: 9 };
  fixture.inventory.push(probe);
  assert.equal(auditReads(fixture).categories.traced, 2);
  for (const misplaced of [{ ...probe, inputSeq: undefined }, { ...probe, inputSeq: 8 }, { ...probe, thread: 1 }]) {
    fixture.inventory[fixture.inventory.length - 1] = misplaced;
    assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'config/routes.rb');
  }
});

test('a replay trace must still match the sealed answer', () => {
  const fixture = auditFixture();
  fixture.trace[0] = { ...fixture.trace[0], recorded: false, replayed: true };
  assert.equal(auditReads(fixture).categories.traced, 1);
  fixture.trace[0].digest = 'changed';
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'package.json');
});

test('a stamped metadata probe is outside the resolver witness population only for an absence or witnessed bytes', () => {
  const fixture = auditFixture();
  // The preload records `found: false` for a stat that finds no entry.
  const probe = { kind: 'call', pid: 1, thread: 0, path: '/checkout/tsconfig.json', op: 'statSync', inputSeq: 'standalone-config-stamp',
    found: false };
  fixture.inventory.push(probe);
  assert.equal(auditReads(fixture).categories.allowed, 1);
  for (const misplaced of [{ ...probe, inputSeq: undefined }, { ...probe, op: 'realpathSync' }, { ...probe, found: undefined },
    { ...probe, threw: true }, { ...probe, path: '/checkout/secrets/.env', found: undefined }]) {
    fixture.inventory[fixture.inventory.length - 1] = misplaced;
    const path = misplaced.path.slice('/checkout/'.length);
    assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === path,
      `a stamped probe passed: ${JSON.stringify(misplaced)}`);
  }
  // A stamp on a path whose bytes a witness covers (package.json's traced
  // read) is allowed, whether it comes before or after that read.
  fixture.inventory[fixture.inventory.length - 1] = { ...probe, path: '/checkout/package.json', found: undefined };
  assert.equal(auditReads(fixture).categories.allowed, 1);
  fixture.inventory.unshift(fixture.inventory.pop());
  assert.equal(auditReads(fixture).categories.allowed, 1);
});

test('a tracked path still requires its observed canonical target', () => {
  const fixture = auditFixture();
  fixture.snapshot.locations = { 'src/a.ts': 'src/a.ts' };
  const record = { kind: 'call', pid: 1, thread: 0, path: '/checkout/src/a.ts', op: 'realpathSync', resolvedPath: '/checkout/src/a.ts' };
  fixture.inventory.push(record);
  assert.equal(auditReads(fixture).categories.tracked, 3);
  record.resolvedPath = '/checkout/src/b.ts';
  assert.throws(() => auditReads(fixture), (error) => isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === 'src/a.ts');
});

test('the read audit reports UNKNOWN for an empty inventory or trace', () => {
  const noInventory = auditFixture();
  noInventory.inventory = [];
  assert.equal(auditReads(noInventory).result, 'unknown');
  const noTrace = auditFixture();
  noTrace.trace = [];
  assert.equal(auditReads(noTrace).result, 'unknown');
  noTrace.subjectWithoutTrace = true;
  assert.throws(() => auditReads(noTrace), (error) => isCheckFailure(error, 'UNRECORDED_READ'));
});

test('the read audit is UNKNOWN, not a pass, when every recorded read lies outside the root or is excluded', () => {
  const outside = auditFixture();
  outside.inventory = outside.inventory.filter(({ path }) => !path.startsWith('/checkout/') || path.startsWith('/checkout/.codegraph/'));
  outside.inventory.push({ kind: 'call', pid: 1, thread: 0, op: 'readFileSync', path: '/checkout/.codegraph/codegraph.db', threw: false },
    { kind: 'call', pid: 1, thread: 0, op: 'statSync', path: '/checkout-other/src/a.ts', threw: false });
  assert(outside.inventory.length >= 3);
  const report = auditReads(outside);
  assert.equal(report.result, 'unknown', JSON.stringify(report));
  assert.equal(report.population, 0);
  assert.equal(report.ignored.outside, 2);
  assert.equal(report.ignored.excluded, 1);
});

test('the read audit keeps reads under the canonical path of a root named through a symlink', () => {
  const dir = cell();
  const real = join(dir, 'real');
  const link = join(dir, 'link');
  mkdirSync(join(real, 'src'), { recursive: true });
  symlinkSync(real, link);
  const call = (op, path, extra = {}) => ({ kind: 'call', pid: 1, thread: 0, op, path, threw: false, ...extra });
  const input = (root, inventory) => ({ root, snapshot: { files: { 'src/a.ts': 'aa' } }, inventory, trace: [], manifest: [],
    subjectWithoutTrace: true });
  const tracked = call('readFileSync', join(link, 'src/a.ts'), { sha256: 'aa' });
  assert.equal(auditReads(input(link, [tracked])).result, 'pass');
  for (const root of [link, real]) {
    for (const seeded of [join(real, '.env.seed'), join(link, '.env.seed')]) {
      if (root === real && seeded.startsWith(link)) continue;
      assert.throws(() => auditReads(input(root, [tracked, call('readFileSync', seeded)])), (error) =>
        isCheckFailure(error, 'UNRECORDED_READ') && error.detail.path === '.env.seed', `root ${root}, read ${seeded}`);
    }
  }
});

// R5 audit-reads review findings (INFRA-6812). Each case plants the fault the
// finding names and requires the audit to report it.
const auditCli = join(here, 'audit-reads.mjs');
const sha256Of = (text) => createHash('sha256').update(text).digest('hex');
// A checkout with one tracked file, so a pass has tracked evidence in its population.
function auditRoot(dir) {
  const root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'tracked.txt'), 'tracked');
  return { root, snapshot: { files: { 'tracked.txt': sha256Of('tracked') } } };
}
// Runs a program under the preload in inventory mode and returns its records.
function preloadInventory(dir, program, args = []) {
  const inventory = join(dir, 'inventory');
  mkdirSync(inventory, { recursive: true });
  const result = spawnSync(process.execPath, ['--require', faults, '-e', program, ...args], {
    env: { ...process.env, CODEGRAPH_FAULT_PLAN: JSON.stringify({ mode: 'inventory', dir: inventory }) }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const records = readdirSync(inventory).filter((name) => /^faults\.\d+\.jsonl$/.test(name)).flatMap((name) => lines(join(inventory, name)));
  return { pid: result.pid, records, stdout: result.stdout };
}
function unrecordedOf(audit) {
  try {
    audit();
  } catch (error) {
    if (isCheckFailure(error, 'UNRECORDED_READ')) return error;
    throw error;
  }
  assert.fail('the audit passed');
}
const listed = (error) => (error.unrecorded ?? []).map(({ op, path }) => `${op} ${path}`);

test('the preload records an absent stat, a non-regular descriptor and the directory a Git call starts in', () => {
  const dir = cell();
  const { root } = auditRoot(dir);
  mkdirSync(join(root, 'folder'));
  const { records } = preloadInventory(dir, `
    const fs = require('node:fs');
    const [root] = process.argv.slice(1);
    fs.statSync(root + '/absent.json', { throwIfNoEntry: false });
    fs.statSync(root + '/tracked.txt');
    const fd = fs.openSync(root + '/folder', 'r');
    fs.fstatSync(fd);
    fs.closeSync(fd);
    require('node:child_process').execFileSync('git', ['--version'], { cwd: root });
  `, [root]);
  const at = (op, name) => records.find((record) => record.op === op && record.path === join(root, name));
  assert.equal(at('statSync', 'absent.json')?.found, false);
  assert(at('statSync', 'tracked.txt') && at('statSync', 'tracked.txt').found === undefined);
  assert.deepEqual(at('fstatSync', 'folder')?.stat, { regular: false });
  assert.equal(records.find((record) => record.op === 'child_process.execFileSync')?.cwd, root);
});

test('an fs operation the audit does not classify is an unrecorded read, not a write', () => {
  const fixture = auditFixture();
  fixture.inventory.push({ kind: 'call', pid: 1, thread: 0, op: 'readEverythingSync', path: '/checkout/.env.seed', threw: false });
  assert.equal(unrecordedOf(() => auditReads(fixture)).detail.path, '.env.seed');
});

test('copyFile, cp and openAsBlob of a path under the root are content reads', () => {
  const dir = cell();
  const { root, snapshot } = auditRoot(dir);
  const out = join(dir, 'out');
  mkdirSync(join(root, 'dir'));
  mkdirSync(out);
  for (const [name, text] of [['secret.txt', 'secret'], ['dir/inner.txt', 'inner'], ['blob.txt', 'blob']]) {
    writeFileSync(join(root, name), text);
  }
  const { records } = preloadInventory(dir, `
    const fs = require('node:fs');
    const [root, out] = process.argv.slice(1);
    fs.readFileSync(root + '/tracked.txt');
    fs.copyFileSync(root + '/secret.txt', out + '/copy.txt');
    fs.readFileSync(out + '/copy.txt');
    fs.cpSync(root + '/dir', out + '/dir', { recursive: true });
    fs.readFileSync(out + '/dir/inner.txt');
    fs.openAsBlob(root + '/blob.txt').then((blob) => blob.text());
  `, [root, out]);
  const error = unrecordedOf(() => auditReads({ root, snapshot, inventory: records, trace: [], manifest: [], subjectWithoutTrace: true }));
  assert.deepEqual(listed(error).sort(), ['copyFileSync secret.txt', 'cpSync dir', 'openAsBlob blob.txt']);
});

// A watcher reports names and changes under the path it watches, so a watch
// under the root observes the tree: it is in the read population, and no
// trace operation witnesses it. unwatchFile only ends a watch.
test('a watcher under the root is a read that needs an allow entry', () => {
  const dir = cell();
  const { root, snapshot } = auditRoot(dir);
  const { records } = preloadInventory(dir, `
    const fs = require('node:fs');
    const [root] = process.argv.slice(1);
    fs.readFileSync(root + '/tracked.txt');
    fs.watch(root).close();
    fs.watchFile(root + '/tracked.txt', () => {});
    fs.unwatchFile(root + '/tracked.txt');
    fs.promises.watch(root);
  `, [root]);
  const audit = (allow) => auditReads({ root, snapshot, inventory: records, trace: [], manifest: [], subjectWithoutTrace: true, allow });
  assert.deepEqual(listed(unrecordedOf(() => audit([]))).sort(), ['promises.watch .', 'watch .', 'watchFile tracked.txt']);
  const report = audit([{ path: '.', op: 'watch', reason: 'planted: watch the root' },
    { path: 'tracked.txt', op: 'watchFile', reason: 'planted: poll a tracked file' }]);
  assert.equal(report.result, 'pass', JSON.stringify(report));
  assert.equal(report.categories.allowed, 3);
  assert.equal(report.categories.tracked, 1);
});

test('each fs function the preload records is exactly one of a read or a write for the audit', async () => {
  const { READ_OPS, WRITE_OPS, baseOp } = await import('./audit-reads.mjs');
  assert(READ_OPS instanceof Map && WRITE_OPS instanceof Set && typeof baseOp === 'function',
    'audit-reads.mjs exports no READ_OPS, WRITE_OPS and baseOp');
  // The op names come from what the preload records, not from a list: a child
  // under the preload calls, with no arguments, every function of fs and
  // fs.promises, each function-valued member of those (realpath's native
  // twin), and each method of a FileHandle and of a Dir on its own open.
  const dir = cell();
  writeFileSync(join(dir, 'file.txt'), 'file');
  const { records, stdout } = preloadInventory(dir, `
    const fs = require('node:fs');
    const file = require('node:path').join(process.argv[1], 'file.txt');
    const called = [];
    const attempt = async (label, call) => {
      called.push(label);
      try { await call(); } catch {}
    };
    const methods = (object) => {
      const names = new Set();
      for (let proto = Object.getPrototypeOf(object); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (name !== 'constructor' && typeof object[name] === 'function') names.add(name);
        }
      }
      return [...names];
    };
    (async () => {
      for (const name of Object.keys(fs)) {
        if (typeof fs[name] !== 'function' || /^[A-Z_]/.test(name)) continue;
        await attempt(name, () => fs[name]());
        for (const member of Object.keys(fs[name])) {
          if (typeof fs[name][member] === 'function') await attempt(name + '.' + member, () => fs[name][member]());
        }
      }
      for (const name of Object.keys(fs.promises)) {
        if (typeof fs.promises[name] === 'function') await attempt('promises.' + name, () => fs.promises[name]());
      }
      for (const name of methods(await fs.promises.open(file))) {
        const handle = await fs.promises.open(file);
        await attempt('FileHandle.' + name, () => handle[name]());
        try { await handle.close(); } catch {}
      }
      for (const name of methods(fs.opendirSync(process.argv[1]))) {
        const opened = fs.opendirSync(process.argv[1]);
        await attempt('Dir.' + name, () => opened[name]());
        try { opened.closeSync(); } catch {}
      }
      process.stdout.write(JSON.stringify(called));
    })();
  `, [dir]);
  const called = JSON.parse(stdout);
  const ops = new Set(records.filter((record) => record.kind === 'call').map((record) => record.op));
  // The child reached the preload: it records each function of fs and
  // fs.promises, and the FileHandle hooks of an open.
  assert.deepEqual(called.filter((label) => (!label.includes('.') || label.startsWith('promises.')) && !ops.has(label)), [],
    'fs functions the child called that the preload did not record');
  assert(ops.size > 80, `the preload recorded only ${ops.size} op names`);
  assert([...ops].some((op) => op.startsWith('FileHandle.')), 'the preload recorded no FileHandle op');
  assert.deepEqual([...ops].filter((op) => !op.startsWith('child_process.') && READ_OPS.has(baseOp(op)) === WRITE_OPS.has(baseOp(op))), [],
    'recorded op names that are not exactly one of a read or a write');
});

test('an inventory whose only reads under the root are allowed or stamped absences is UNKNOWN, not a pass', () => {
  const allowedOnly = auditFixture();
  allowedOnly.inventory = [
    { kind: 'call', pid: 1, thread: 0, op: 'realpathSync', path: '/checkout', threw: false },
    { kind: 'call', pid: 1, thread: 0, op: 'readFileSync', path: '/outside/lib.js', threw: false },
  ];
  allowedOnly.allow = [{ path: '.', op: 'realpath', reason: 'Validate the canonical checkout root' }];
  const report = auditReads(allowedOnly);
  assert.equal(report.result, 'unknown', JSON.stringify(report));
  assert.equal(report.categories.allowed, 1);
  const stampOnly = auditFixture();
  stampOnly.inventory = [{ kind: 'call', pid: 1, thread: 0, op: 'statSync', path: '/checkout/tsconfig.json',
    inputSeq: 'standalone-config-stamp', found: false, threw: false }];
  assert.equal(auditReads(stampOnly).result, 'unknown');
});

test('a Git child process that starts under the root needs an allow entry for its exact arguments', () => {
  const dir = cell();
  const { root, snapshot } = auditRoot(dir);
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  writeFileSync(join(root, 'untracked.txt'), 'untracked');
  const { records } = preloadInventory(dir, `
    const { execFileSync } = require('node:child_process');
    const [root, outside] = process.argv.slice(1);
    require('node:fs').readFileSync(root + '/tracked.txt');
    execFileSync('git', ['-C', root, 'ls-files', '--others']);
    execFileSync('git', ['ls-files', '-z'], { cwd: root });
    execFileSync('git', ['-C', outside, '--version']);
  `, [root, dir]);
  const audit = (allow) => auditReads({ root, snapshot, inventory: records, trace: [], manifest: [], subjectWithoutTrace: true, allow });
  const error = unrecordedOf(() => audit([]));
  assert.equal(error.detail.subject, 'child_process.execFileSync');
  assert.deepEqual(listed(error), ['child_process.execFileSync .', 'child_process.execFileSync .']);
  const allow = [{ git: ['ls-files', '--others'], reason: 'planted: list untracked names' },
    { git: ['ls-files', '-z'], reason: 'planted: list tracked names' }];
  const report = audit(allow);
  assert.equal(report.result, 'pass', JSON.stringify(report));
  assert.equal(report.categories.allowed, 2);
  assert(report.ignored.outside >= 1, JSON.stringify(report.ignored));
  assert.deepEqual(listed(unrecordedOf(() => audit([allow[0], { git: ['ls-files'], reason: 'planted: other arguments' }]))),
    ['child_process.execFileSync .']);
});

// A Git call acts on the repository and work tree that its location flags
// (`--git-dir`, `--work-tree`) and variables name, wherever it starts: one
// that starts outside the root and names a location under it reads the root.
test('a Git call from outside the root that names a location under it with a flag or variable needs an allow entry', () => {
  const dir = cell();
  const { root, snapshot } = auditRoot(dir);
  const outside = join(dir, 'outside');
  for (const repository of [root, outside]) assert.equal(spawnSync('git', ['init', '-q', repository]).status, 0);
  const gitDir = join(root, '.git');
  const otherGitDir = join(outside, '.git');
  // Each call starts in `outside`; `under` is the location under the root it
  // acts on, or null for a call that stays outside.
  const planted = [
    { args: [`--git-dir=${gitDir}`, 'rev-parse', 'HEAD'], under: '.git' },
    { args: ['--git-dir', gitDir, 'rev-parse', 'HEAD'], under: '.git' },
    { args: [`--git-dir=${otherGitDir}`, `--work-tree=${root}`, 'status'], under: '.' },
    { args: [`--git-dir=${otherGitDir}`, '--work-tree', root, 'status'], under: '.' },
    { args: ['-C', dir, `--git-dir=${otherGitDir}`, '--work-tree=root', 'status'], under: '.' },
    { args: ['rev-parse', 'HEAD'], env: { GIT_DIR: gitDir }, under: '.git' },
    { args: ['rev-parse', 'HEAD'], env: { GIT_DIR: join('..', 'root', '.git') }, under: '.git' },
    { args: ['status'], env: { GIT_DIR: otherGitDir, GIT_WORK_TREE: root }, under: '.' },
    // With no env of its own, the call runs with the caller's variables.
    { args: ['status'], inherit: { GIT_WORK_TREE: root }, under: '.' },
    { args: ['rev-parse', 'HEAD'], env: { GIT_COMMON_DIR: gitDir }, under: '.git' },
    { args: ['ls-files'], env: { GIT_INDEX_FILE: join(gitDir, 'index') }, under: '.git/index' },
    { args: ['cat-file', '-t', 'HEAD'], env: { GIT_OBJECT_DIRECTORY: join(gitDir, 'objects') }, under: '.git/objects' },
    // A flag overrides the variable it sets.
    { args: [`--git-dir=${otherGitDir}`, 'rev-parse', 'HEAD'], env: { GIT_DIR: gitDir }, under: null },
    { args: ['rev-parse', 'HEAD'], env: { GIT_DIR: otherGitDir, GIT_WORK_TREE: outside }, under: null },
    { args: ['rev-parse', 'HEAD'], under: null },
  ];
  const { records } = preloadInventory(dir, `
    const { execFileSync } = require('node:child_process');
    const [root, outside, planted] = process.argv.slice(1);
    require('node:fs').readFileSync(root + '/tracked.txt');
    for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
    for (const { args, env, inherit } of JSON.parse(planted)) {
      Object.assign(process.env, inherit);
      const options = inherit ? {} : { env: { ...process.env, ...env } };
      try { execFileSync('git', args, { cwd: outside, stdio: 'ignore', ...options }); } catch {}
      for (const name of Object.keys(inherit ?? {})) delete process.env[name];
    }
  `, [root, outside, JSON.stringify(planted)]);
  const calls = records.filter((record) => record.op === 'child_process.execFileSync');
  assert.deepEqual(calls.map((record) => record.argv.slice(1)), planted.map(({ args }) => args));
  // The preload records the location variables each call runs with.
  assert.deepEqual(calls.map((record) => record.env ?? {}), planted.map(({ env, inherit }) => env ?? inherit ?? {}));
  const reads = records.filter((record) => record.op === 'readFileSync');
  const audit = (inventory) => auditReads({ root, snapshot, inventory, trace: [], manifest: [], subjectWithoutTrace: true });
  assert.deepEqual(listed(unrecordedOf(() => audit([...reads, ...calls]))).sort(),
    planted.filter(({ under }) => under !== null).map(({ under }) => `child_process.execFileSync ${under}`).sort());
  const stayOutside = calls.filter((record, i) => planted[i].under === null);
  const report = audit([...reads, ...stayOutside]);
  assert.equal(report.result, 'pass', JSON.stringify(report));
  assert.equal(report.ignored.outside, stayOutside.length);
});

test('a witnessed bounded read that stops at the size or at a non-regular file may open and stat without reading', () => {
  const dir = cell();
  const { root, snapshot } = auditRoot(dir);
  writeFileSync(join(root, 'big.txt'), '0123456789');
  mkdirSync(join(root, 'folder'));
  const reads = [[9, 'big.txt'], [10, 'folder']];
  const { pid, records } = preloadInventory(dir, `
    const fs = require('node:fs');
    const scope = globalThis[Symbol.for('codegraph.harness.input-operation')];
    const [root, reads] = [process.argv[1], JSON.parse(process.argv[2])];
    fs.readFileSync(root + '/tracked.txt');
    for (const [seq, name] of reads) scope(seq, () => {
      const fd = fs.openSync(root + '/' + name, 'r');
      try { fs.fstatSync(fd); } finally { fs.closeSync(fd); }
    });
  `, [root, JSON.stringify(reads)]);
  const input = (maxBytes, bytesDigest) => {
    const operations = reads.map(([seq, path]) => ({ seq, operation: { op: 'readText', path, profile: 'resolver', maxBytes } }));
    return { root, snapshot, inventory: records,
      trace: operations.map(({ seq, operation }) => ({ ...operation, pid, thread: 0, seq, digest: `none-${seq}`, bytesDigest,
        parent: null, recorded: true })),
      manifest: operations.map(({ seq, operation }) => ({ op: operation, digest: `none-${seq}` })) };
  };
  const report = auditReads(input(4));
  assert.equal(report.result, 'pass', JSON.stringify(report));
  assert.equal(report.categories.traced, 4);
  // A file within the bound is read in full, so an open with no bytes is
  // unrecorded; so is an answer that claims bytes the preload never saw.
  assert.deepEqual(listed(unrecordedOf(() => auditReads(input(16)))), ['openSync big.txt', 'fstatSync big.txt']);
  assert.equal(unrecordedOf(() => auditReads(input(4, 'claimed'))).detail.path, 'big.txt');
});

test('a tracked kind probe that threw is not tracked evidence', () => {
  for (const probe of [{ op: 'statSync', path: '/checkout/src/a.ts' }, { op: 'accessSync', path: '/checkout/src' }]) {
    const fixture = auditFixture();
    fixture.inventory.push({ kind: 'call', pid: 1, thread: 0, ...probe, threw: true, errorCode: 'EACCES' });
    assert.equal(unrecordedOf(() => auditReads(fixture)).detail.path, probe.path.slice('/checkout/'.length));
    // A witnessed kind answer covers the same failed probe.
    const operation = { op: 'kind', path: probe.path.slice('/checkout/'.length), profile: 'resolver' };
    fixture.trace.push({ ...operation, pid: 1, thread: 0, seq: 8, digest: 'k', parent: null, recorded: true });
    fixture.manifest.push({ op: operation, digest: 'k' });
    assert.equal(auditReads(fixture).result, 'pass');
  }
});

test('only operations the product traces (readText, kind, list, derived) witness a read', () => {
  const audit = (op, read) => {
    const fixture = auditFixture();
    const content = read === 'readFileSync';
    const operation = { op, path: 'untracked.txt', profile: 'resolver' };
    fixture.manifest.push({ op: operation, digest: 'w' });
    fixture.trace.push({ ...operation, pid: 1, thread: 0, seq: 20, digest: 'w', parent: null, recorded: true,
      bytesDigest: content ? 'u' : undefined });
    fixture.inventory.push({ kind: 'call', pid: 1, thread: 0, op: read, path: '/checkout/untracked.txt', threw: false,
      ...(content ? { sha256: 'u' } : {}) });
    return () => auditReads(fixture);
  };
  for (const [op, read] of [['readText', 'readFileSync'], ['kind', 'statSync'], ['list', 'readdirSync']]) {
    assert.equal(audit(op, read)().result, 'pass', `${op} did not witness ${read}`);
  }
  for (const [op, read] of [['readBytes', 'readFileSync'], ['read', 'readFileSync'], ['stat', 'statSync'], ['exists', 'existsSync'],
    ['readdir', 'readdirSync'], ['realpath', 'realpathSync']]) {
    assert.equal(unrecordedOf(audit(op, read)).detail.path, 'untracked.txt', `${op} witnessed ${read}`);
  }
});

test('an inventory record with no operation makes the audit UNKNOWN, not a crash', () => {
  for (const kind of ['call', 'content']) {
    const fixture = auditFixture();
    fixture.inventory.push({ kind, pid: 1, thread: 0, path: '/checkout/src/a.ts', fileId: 3, threw: false });
    const report = auditReads(fixture);
    assert.equal(report.result, 'unknown', JSON.stringify(report));
    assert.equal(report.malformed, 1);
  }
});

// The CLI, on files in a cell.
function auditCliFiles(dir, records) {
  const { root, snapshot } = auditRoot(dir);
  const files = { snapshot: join(dir, 'snapshot.json'), manifest: join(dir, 'manifest.json'), inventory: join(dir, 'inventory.jsonl') };
  writeFileSync(files.snapshot, JSON.stringify(snapshot));
  writeFileSync(files.manifest, '[]');
  const tracked = { kind: 'call', pid: 1, thread: 0, op: 'readFileSync', path: join(root, 'tracked.txt'), threw: false,
    sha256: snapshot.files['tracked.txt'] };
  writeFileSync(files.inventory, [tracked, ...records(root)].map((record) => JSON.stringify(record)).join('\n') + '\n');
  const run = (...args) => spawnSync(process.execPath, [auditCli, '--root', root, '--snapshot', files.snapshot,
    '--inventory', files.inventory, '--manifest', files.manifest, '--subject-without-trace', ...args], { encoding: 'utf8' });
  return { root, files, run };
}

test('the audit CLI reports an input it cannot read as UNKNOWN (exit 2), not as UNRECORDED_READ (exit 1)', () => {
  const dir = cell();
  const { files, run } = auditCliFiles(dir, () => []);
  const good = run();
  assert.equal(good.status, 0, good.stdout + good.stderr);
  const truncate = () => writeFileSync(files.inventory, `${readFileSync(files.inventory, 'utf8')}{"kind":"call","pid":1,"op":"readF`);
  // A missing inventory file, then a last line cut short as by a killed writer.
  for (const [label, result] of [['missing', () => run('--inventory', join(dir, 'missing.jsonl'))],
    ['truncated', () => { truncate(); return run(); }]]) {
    const ran = result();
    assert.equal(ran.status, 2, `${label}: ${ran.stdout}${ran.stderr}`);
    assert.equal(JSON.parse(ran.stdout).result, 'unknown', label);
  }
});

test('the audit CLI excludes the paths --exclude names, as input-controls.mjs does', () => {
  const { run } = auditCliFiles(cell(), (root) => [
    { kind: 'call', pid: 1, thread: 0, op: 'readFileSync', path: join(root, '.codegraph-build-1', 'codegraph.db'), threw: false },
  ]);
  const unexcluded = run();
  assert.equal(unexcluded.status, 1, unexcluded.stdout + unexcluded.stderr);
  const excluded = run('--exclude', '.codegraph-build-1');
  assert.equal(excluded.status, 0, excluded.stdout + excluded.stderr);
  assert.equal(JSON.parse(excluded.stdout).ignored.excluded, 1);
});

test('the audit CLI takes --write-snapshot=<checkout> and refuses a flag it does not know', () => {
  const dir = cell();
  const { root, files, run } = auditCliFiles(dir, () => []);
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  assert.equal(spawnSync('git', ['-C', root, 'add', 'tracked.txt']).status, 0);
  const out = join(dir, 'written.json');
  const written = spawnSync(process.execPath, [auditCli, `--write-snapshot=${root}`, out], { encoding: 'utf8' });
  assert.equal(written.status, 0, written.stdout + written.stderr);
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).files, JSON.parse(readFileSync(files.snapshot, 'utf8')).files);
  const allow = join(dir, 'allow.json');
  writeFileSync(allow, '[]');
  const misspelt = run('--alow', allow);
  assert.equal(misspelt.status, 2, misspelt.stdout + misspelt.stderr);
  assert.equal(JSON.parse(misspelt.stdout).result, 'unknown');
  assert((misspelt.stdout + misspelt.stderr).includes('--alow'), misspelt.stdout + misspelt.stderr);
});

test('a read through a descriptor with no recorded path makes the audit UNKNOWN, not a pass', () => {
  const fixture = auditFixture();
  fixture.inventory.push({ kind: 'call', pid: 1, thread: 0, op: 'fstatSync', fd: 7, threw: false });
  const report = auditReads(fixture);
  assert.equal(report.result, 'unknown', JSON.stringify(report));
  assert.equal(report.ignored.fd, 1);
  // A write through a descriptor observes nothing and stays out of the population.
  fixture.inventory[fixture.inventory.length - 1] = { kind: 'call', pid: 1, thread: 0, op: 'closeSync', fd: 7, threw: false };
  assert.equal(auditReads(fixture).result, 'pass');
});
