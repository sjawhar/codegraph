// Controls of self-test.mjs, the runner CI uses for these self-test files. Each
// case plants one fault in a scratch directory of test files, or in a
// stand-in check-repair.mjs, and requires the runner not to pass it; the clean
// directory must pass.
//
//   node --test scripts/shared-graph/self-test.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./self-test.mjs', import.meta.url));
const cells = [];
after(() => {
  if (process.env.CHECK_TOOLS_KEEP !== '1') for (const dir of cells) rmSync(dir, { recursive: true, force: true });
});

const PASSING = "import { test } from 'node:test';\ntest('passes', () => {});\n";
// A directory with one passing file and two stand-in CLI files.
function scratch(files = { 'clean.test.mjs': PASSING }) {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'self-test-test-'));
  cells.push(dir);
  const tests = join(dir, 'tests');
  spawnSync('mkdir', [tests]);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(tests, name), body);
  for (const cli of ['candidate', 'stock']) writeFileSync(join(dir, cli), '');
  return { dir, tests, cli: join(dir, 'candidate'), stock: join(dir, 'stock') };
}

function runIn({ tests, cli, stock }) {
  const result = spawnSync(process.execPath, [runner, '--dir', tests, '--cli', cli, '--stock-cli', stock, '--concurrency', '2'],
    { encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.error, undefined);
  const last = result.stdout.trim().split('\n').at(-1);
  let summary;
  try { summary = JSON.parse(last); } catch { summary = undefined; }
  return { status: result.status, summary, stdout: result.stdout, stderr: result.stderr };
}

test('the clean directory passes and hands each file the CLIs', () => {
  const cell = scratch();
  writeFileSync(join(cell.tests, 'env.test.cjs'), readEnvTest(cell));
  const run = runIn(cell);
  assert.equal(run.status, 0, run.stdout);
  assert.deepEqual([run.summary.result, run.summary.files, run.summary.tests, run.summary.pass], ['pass', 2, 2, 2]);
});

function readEnvTest(cell) {
  const candidate = realpathSync(cell.cli), stock = realpathSync(cell.stock);
  return `const assert = require('node:assert/strict');\nconst { test } = require('node:test');\n` +
    `test('sees the CLIs', () => {\n` +
    `  assert.equal(process.env.CODEGRAPH_TEST_CLI, ${JSON.stringify(candidate)});\n` +
    `  assert.equal(process.env.STANDALONE_PARITY_AFTER, ${JSON.stringify(candidate)});\n` +
    `  assert.equal(process.env.CODEGRAPH_TEST_STOCK_CLI, ${JSON.stringify(stock)});\n` +
    `  assert.equal(process.env.STANDALONE_PARITY_BEFORE, ${JSON.stringify(stock)});\n});\n`;
}

// Each plant, the exit and result it must give, and its reason.
const PLANTS = {
  'a failing assertion': [{ 'fails.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('planted', () => assert.equal(1, 2));\n" },
    1, 'failed: fails.test.mjs: planted'],
  'a new test file that fails, named nowhere': [{ 'zz-new-named-nowhere.test.cjs': "const { test } = require('node:test');\ntest('planted new file', () => { throw new Error('planted'); });\n" },
    1, 'failed: zz-new-named-nowhere.test.cjs: planted new file'],
  'a file that fails to load': [{ 'broken.test.mjs': "throw new Error('planted load failure');\n" }, 1, 'failed: broken.test.mjs: '],
  'a skipped test': [{ 'skips.test.mjs': "import { test } from 'node:test';\ntest('planted skip', { skip: 'planted' }, () => {});\n" },
    2, 'not run: skips.test.mjs: planted skip: skipped'],
  'a skip inside a test': [{ 'skips.test.mjs': "import { test } from 'node:test';\ntest('planted t.skip', (t) => { t.skip('planted'); });\n" },
    2, 'not run: skips.test.mjs: planted t.skip: skipped'],
  'a todo test': [{ 'todo.test.mjs': "import { test } from 'node:test';\ntest('planted todo', { todo: true }, () => {});\n" },
    2, 'not run: todo.test.mjs: planted todo: todo'],
  'a file that defines no test': [{ 'empty.test.mjs': '// planted: no test\n' }, 2, 'empty.test.mjs ran no test'],
};

for (const [fault, [files, status, reason]] of Object.entries(PLANTS)) {
  test(`the runner does not pass ${fault}`, () => {
    const run = runIn(scratch({ 'clean.test.mjs': PASSING, ...files }));
    assert.equal(run.status, status, run.stdout);
    assert.equal(run.summary.result, status === 1 ? 'fail' : 'unknown');
    assert(run.summary.reasons.some((line) => line.startsWith(reason)), JSON.stringify(run.summary.reasons));
    assert.deepEqual(run.summary.perFile['clean.test.mjs'], { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0 });
  });
}

test('the runner does not pass a directory with no self-test file', () => {
  const run = runIn(scratch({ 'not-a-test.mjs': PASSING }));
  assert.equal(run.status, 2, run.stdout);
  assert.deepEqual(run.summary.reasons, ['no test ran', 'no self-test file was found']);
});

test('the runner refuses a missing CLI', () => {
  const cell = scratch();
  const run = runIn({ ...cell, stock: join(cell.dir, 'missing') });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /ENOENT/);
});

// A stand-in check-repair.mjs: it exports the classes of plan.json, records its
// arguments, prints one case object per planned case, and exits as planned.
const FAKE_REPAIR = `import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const plan = JSON.parse(readFileSync(new URL('./plan.json', import.meta.url), 'utf8'));
export const DEFAULT_CASES = Object.fromEntries(Object.entries(plan).map(([cls, run]) => [cls, run.cases.map(([name]) => name)]));
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (flag) => args[args.indexOf(flag) + 1];
  const cls = value('--class');
  mkdirSync(value('--scratch'), { recursive: true });
  writeFileSync(new URL('./args-' + cls + '.json', import.meta.url), JSON.stringify(args));
  for (const [name, result, reason] of plan[cls].cases) console.log(JSON.stringify({ class: cls, case: name, result, reason }, null, 2));
  process.exitCode = plan[cls].status;
}
`;

function repairCell(plan, extra = () => []) {
  const cell = scratch({ 'clean.test.mjs': PASSING, 'check-repair.mjs': FAKE_REPAIR, 'plan.json': JSON.stringify(plan) });
  writeFileSync(join(cell.dir, 'older'), '');
  const result = spawnSync(process.execPath, [runner, '--dir', cell.tests, '--cli', cell.cli, '--stock-cli', cell.stock,
    '--repair-scratch', join(cell.dir, 'repair'), '--source', cell.dir, '--concurrency', '2', ...extra(cell)],
  { encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.error, undefined);
  let summary;
  try { summary = JSON.parse(result.stdout.trim().split('\n').at(-1)); } catch { summary = undefined; }
  return { ...cell, status: result.status, stdout: result.stdout, stderr: result.stderr, summary };
}

const passing = (...names) => ({ status: 0, cases: names.map((name) => [name, 'pass']) });

test('--repair-scratch runs check-repair on the CLIs for every class it exports', () => {
  const run = repairCell({ A: passing('a1'), B: passing('b1', 'b2'), Q: passing('q1') },
    (cell) => ['--repair-baseline', `B=${join(cell.dir, 'older')}`]);
  assert.equal(run.status, 0, run.stdout);
  assert.deepEqual(run.summary.repair.map((item) => [item.class, item.status, item.cases.map((entry) => entry.case)]),
    [['A', 0, ['a1']], ['B', 0, ['b1', 'b2']], ['Q', 0, ['q1']]]);
  const args = (cls) => {
    const list = JSON.parse(readFileSync(join(run.tests, `args-${cls}.json`), 'utf8'));
    const value = (flag) => list[list.indexOf(flag) + 1];
    return [value('--class'), value('--cli'), value('--baseline'), value('--source'), value('--scratch')];
  };
  assert.deepEqual(args('Q'), ['Q', realpathSync(run.cli), realpathSync(run.stock), run.dir, join(run.dir, 'repair', 'Q')]);
  // --repair-baseline changes the baseline of its class only.
  assert.deepEqual(args('B'), ['B', realpathSync(run.cli), realpathSync(join(run.dir, 'older')), run.dir, join(run.dir, 'repair', 'B')]);
});

test('--repair-baseline must name a class that check-repair exports', () => {
  const run = repairCell({ A: passing('a1') }, (cell) => ['--repair-baseline', `Z=${join(cell.dir, 'older')}`]);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /--repair-baseline names no check-repair class: Z/);
});

test('a check-repair class that fails fails the run', () => {
  const run = repairCell({ A: passing('a1'), B: { status: 1, cases: [['b1', 'pass'], ['b2', 'fail']] } });
  assert.equal(run.status, 1, run.stdout);
  assert.deepEqual(run.summary.reasons, ['failed: check-repair --class B: exit 1 (b1=pass, b2=fail)']);
});

test('a check-repair class that is UNKNOWN makes the run UNKNOWN', () => {
  const run = repairCell({ A: passing('a1'), C: { status: 2, cases: [['c1', 'pass'], ['optin', 'unknown', 'planted: not in this engine']] } });
  assert.equal(run.status, 2, run.stdout);
  assert.deepEqual(run.summary.reasons, ['check-repair --class C: exit 2 (c1=pass, optin=unknown [planted: not in this engine])']);
});

test('a check-repair class that exits 0 but ran no case is UNKNOWN', () => {
  const run = repairCell({ A: { status: 0, cases: [] }, B: passing('b1') });
  assert.equal(run.status, 2, run.stdout);
  assert.deepEqual(run.summary.reasons, ['check-repair --class A: exit 0 (no case)']);
});
