import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkGrowth } from './growth.mjs';

const harness = `
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const kernel = basename(process.argv[1]) === 'kernel-languages.mjs';
const caseName = process.env.CASE_NAME;
const handlesCase = kernel === (caseName === 'rust/mixed');
if (process.env.BENCH_LIST) {
  console.log(handlesCase ? [caseName, 'control/fast'].join('\\n') : '');
} else {
  const size = process.argv[3];
  const cases = process.env.BENCH_CASES.split(',');
  appendFileSync(process.env.INVOCATIONS, JSON.stringify([size, cases]) + '\\n');
  for (const name of cases) {
    const first = cases.length > 1;
    const large = size === '1.2';
    if (name === caseName && first && large && process.env.MODE === 'partial-first') continue;
    if (name === caseName && !first && !large && process.env.MODE === 'missing') continue;
    const slowed = name === caseName && large && (first || process.env.MODE === 'persistent');
    const start = performance.now();
    await setTimeout(slowed ? 3300 : 25);
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    const label = kernel ? name.replace('/', ' ') : name;
    const row = label + ' ' + seconds + (kernel ? ' s 42 symbols' : ' s ' + size + ' MB 42 symbols 0 routes 81 edges');
    if (name === caseName && !first && large && ['failed', 'unmeasured'].includes(process.env.MODE)) {
      process.stdout.write(row);
      await setTimeout(30);
      console.log(process.env.MODE === 'failed' ? '  FAILED: fixture indexing failed' : '  <-- NOT MEASURED: over the size limit');
    } else console.log(row);
  }
}
`;

async function runGrowth(t, caseName, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'codegraph-growth-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['kernel-languages.mjs', 'other-languages.mjs']) {
    writeFileSync(join(dir, name), harness);
  }
  const invocations = join(dir, 'invocations.jsonl');
  const failures = [];
  const reports = [];
  const measured = await checkGrowth({
    benchmarkDir: dir, dist: dir, indexRuntimeFlags: [], kernelShapes: 'mixed',
    env: { CASE_NAME: caseName, MODE: mode, INVOCATIONS: invocations },
    fail: (check, name, message) => failures.push({ check, name, message }),
    report: (message) => reports.push(message),
  });
  assert.deepEqual(measured, { [caseName]: true, 'control/fast': true });
  const expected = [['0.3', [caseName, 'control/fast']], ['1.2', [caseName, 'control/fast']]];
  if (mode !== 'partial-first') expected.push(['0.3', [caseName]], ['1.2', [caseName]]);
  assert.deepEqual(readFileSync(invocations, 'utf8').trim().split('\n').map(JSON.parse), expected);
  return { failures, reports };
}

test('reports recovered growth with both measurements and reruns only the flagged case', async (t) => {
  const { failures, reports } = await runGrowth(t, 'rust/mixed', 'recovered');
  assert.deepEqual(failures, []);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /rust\/mixed.*recovered.*first [\d.]+ s at 0\.3 MB and [\d.]+ s at 1\.2 MB.*recheck [\d.]+ s at 0\.3 MB and [\d.]+ s at 1\.2 MB/);
});

test('a deliberately slowed case still fails when the isolated run also exceeds the threshold', async (t) => {
  const { failures } = await runGrowth(t, 'razor/directives', 'persistent');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].check, 'GROWTH');
  assert.equal(failures[0].name, 'razor/directives');
  assert.match(failures[0].message, /first [\d.]+ s at 0\.3 MB and [\d.]+ s at 1\.2 MB.*recheck [\d.]+ s at 0\.3 MB and [\d.]+ s at 1\.2 MB/);
});

test('missing recheck output remains a growth failure', async (t) => {
  const { failures, reports } = await runGrowth(t, 'rust/mixed', 'missing');
  assert.deepEqual(reports, []);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, 'rust/mixed');
  assert.match(failures[0].message, /recheck.*no time.*0\.3 MB/);
});

test('a failed indexing result cannot recover a case even when the benchmark exits zero', async (t) => {
  const { failures, reports } = await runGrowth(t, 'razor/directives', 'failed');
  assert.deepEqual(reports, []);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /recheck.*FAILED: fixture indexing failed.*1\.2 MB/);
});

test('a skipped kernel measurement cannot recover a case', async (t) => {
  const { failures, reports } = await runGrowth(t, 'rust/mixed', 'unmeasured');
  assert.deepEqual(reports, []);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /recheck.*NOT MEASURED: over the size limit.*1\.2 MB/);
});

test('a case timed at only one of the initial sizes fails the gate', async (t) => {
  const { failures, reports } = await runGrowth(t, 'rust/mixed', 'partial-first');
  assert.deepEqual(reports, []);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].check, 'GROWTH');
  assert.equal(failures[0].name, 'rust/mixed');
  assert.match(failures[0].message, /no time at 1\.2 MB/);
});
