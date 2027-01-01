#!/usr/bin/env node
// Runs every harness self-test file in this directory with the CLIs they need,
// and passes only when every test ran and passed. The files are found by name
// (*.test.mjs and *.test.cjs), never listed by hand, so a new one runs without
// being named anywhere. node --test alone counts a skipped test as a pass and
// exits 0 when nothing ran. Here a failed test, or a file that does not load,
// fails the run (exit 1); a skipped or todo test, a file that ran no test, or
// no test file at all makes it UNKNOWN (exit 2). Neither is a pass.
//
//   node scripts/shared-graph/self-test.mjs --cli "$bundle/bin/codegraph" \
//     --stock-cli "$stock/bin/codegraph" [--tracer-archive <c-r3 strace archive>] \
//     [--repair-scratch <dir> [--source <code tree>] [--repair-baseline <class>=<CLI>]...] [--concurrency N]
//
// It sets the variables the files read: CODEGRAPH_TEST_CLI and
// STANDALONE_PARITY_AFTER to --cli; CODEGRAPH_TEST_STOCK_CLI and
// STANDALONE_PARITY_BEFORE to --stock-cli (unmodified 1.6.7); C_R3_TRACER_ARCHIVE
// to --tracer-archive when given. write-meter.test.mjs needs strace on PATH (or
// C_R3_STRACE). Each diagnostic a test prints is repeated in the summary.
//
// With --repair-scratch, it then runs check-repair.mjs on --cli for every class
// that check-repair.mjs exports in DEFAULT_CASES, with --source (default: this
// repository) as the code tree. The baseline is --stock-cli unless
// --repair-baseline names another CLI for that class: class B's older-reader
// control needs an older CLI that has the shared `base build`, which stock
// 1.6.7 does not have. A class that exits 1 fails the run, and one that exits
// 2, or prints no case, makes it UNKNOWN.
//
// Exit 0 pass, 1 fail, 2 UNKNOWN; the last line is a JSON summary.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = fileURLToPath(new URL('.', import.meta.url));
export const SELF_TEST_FILE = /\.test\.(?:mjs|cjs)$/;

/** Every self-test file of `dir`, by name. */
export function selfTestFiles(dir) {
  return readdirSync(dir).filter((name) => SELF_TEST_FILE.test(name) && statSync(join(dir, name)).isFile()).sort()
    .map((name) => join(dir, name));
}

const emptyCounts = () => ({ tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 });

/**
 * Tallies node:test events per file, adds the check-repair class runs, and
 * decides the run.
 * @param {string[]} files
 * @param {{ type: string, data: object }[]} events
 * @param {{ class: string, status: number|null, cases: { case: string, result: string }[], reason?: string }[]} [repair]
 */
export function verdict(files, events, repair = []) {
  const perFile = Object.fromEntries(files.map((file) => [basename(file), emptyCounts()]));
  const failures = [], unknowns = [], diagnostics = [];
  const slot = (file) => (file ? (perFile[basename(file)] ??= emptyCounts()) : undefined);
  for (const { type, data } of events) {
    const where = `${data.file ? basename(data.file) : '(no file)'}: ${data.name}`;
    if (type === 'test:diagnostic') {
      // node's reporter prints each diagnostic whole; the summary keeps its start.
      if (data.file) diagnostics.push(`${basename(data.file)}: ${data.message.length > 300 ? `${data.message.slice(0, 300)}…` : data.message}`);
      continue;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const entry = slot(data.file);
    // A file that defines no test, or fails to load, is reported as one test
    // named by its path. It is the file, not a test: its failure counts, its
    // pass does not.
    const isTest = data.details?.type !== 'suite' && !(data.file && data.name === data.file);
    if (type === 'test:fail') {
      failures.push(`${where}: ${data.details?.error?.cause?.message ?? data.details?.error?.message ?? 'failed'}`.split('\n')[0]);
      if (entry) {
        entry.fail++;
        if (isTest) entry.tests++;
      }
      continue;
    }
    if (!isTest) continue;
    if (entry) entry.tests++;
    if (data.skip !== undefined) {
      unknowns.push(`not run: ${where}: skipped${typeof data.skip === 'string' ? ` (${data.skip})` : ''}`);
      if (entry) entry.skipped++;
    } else if (data.todo !== undefined) {
      unknowns.push(`not run: ${where}: todo${typeof data.todo === 'string' ? ` (${data.todo})` : ''}`);
      if (entry) entry.todo++;
    } else if (entry) entry.pass++;
  }
  const totals = Object.values(perFile).reduce((sum, entry) => {
    for (const key of Object.keys(sum)) sum[key] += entry[key];
    return sum;
  }, emptyCounts());
  if (files.length === 0) unknowns.unshift('no self-test file was found');
  if (totals.tests === 0) unknowns.unshift('no test ran');
  for (const [name, entry] of Object.entries(perFile)) if (entry.tests === 0 && entry.fail === 0) unknowns.push(`${name} ran no test`);
  for (const run of repair) {
    const cases = run.cases.map((item) => `${item.case}=${item.result}${item.why ? ` [${item.why}]` : ''}`).join(', ') || 'no case';
    const line = `check-repair --class ${run.class}: exit ${run.status} (${cases})${run.reason ? `: ${run.reason}` : ''}`;
    if (run.status === 1) failures.push(line);
    else if (run.status !== 0 || run.cases.length === 0 || run.cases.some((item) => item.result !== 'pass')) unknowns.push(line);
  }
  const reasons = [...failures.map((line) => `failed: ${line}`), ...unknowns];
  const result = failures.length ? 'fail' : unknowns.length ? 'unknown' : 'pass';
  return { result, files: files.length, ...totals, reasons, diagnostics, perFile, ...(repair.length ? { repair } : {}) };
}

// check-repair.mjs prints one JSON object per case; the multi-line ones carry
// "case" and "result", and a class-level UNKNOWN is one line with a reason.
export function repairCases(stdout) {
  const cases = [...stdout.matchAll(/^ {2}"case": "([^"]+)",\n {2}"result": "([^"]+)"(?:,\n {2}"(?:code|reason)": "((?:[^"\\]|\\.)*)")?/gm)]
    .map(([, name, result, why]) => ({ case: name, result, ...(why ? { why: JSON.parse(`"${why}"`).split('\n')[0] } : {}) }));
  const reason = stdout.match(/^\{"class":"[^"]+","result":"unknown","reason":"((?:[^"\\]|\\.)*)"\}$/m)?.[1];
  return { cases, ...(reason ? { reason: JSON.parse(`"${reason}"`) } : {}) };
}

/** Runs check-repair.mjs of `dir` for every class it exports. */
export async function repairRuns(dir, { cli, stock, source, scratch, baselines = {} }) {
  const driver = join(dir, 'check-repair.mjs');
  const { DEFAULT_CASES } = await import(pathToFileURL(driver).href);
  const classes = Object.keys(DEFAULT_CASES ?? {});
  if (classes.length === 0) return [{ class: '(none)', status: null, cases: [], reason: `${driver} exports no DEFAULT_CASES class` }];
  const stray = Object.keys(baselines).filter((cls) => !classes.includes(cls));
  if (stray.length) throw new Error(`self-test: --repair-baseline names no check-repair class: ${stray.join(', ')}`);
  return classes.map((cls) => {
    const baseline = baselines[cls] ?? stock;
    console.log(`self-test: check-repair --class ${cls} --baseline ${baseline}`);
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', driver, '--class', cls, '--cli', cli,
      '--baseline', baseline, '--source', source, '--scratch', join(scratch, cls)],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 30 });
    process.stdout.write(child.stdout ?? '');
    const parsed = repairCases(child.stdout ?? '');
    return { class: cls, baseline, status: child.status, ...parsed,
      ...(child.error ? { reason: child.error.message } : child.signal ? { reason: `killed by ${child.signal}` } : {}) };
  });
}

function realFile(flag, value) {
  if (!value) throw new Error(`self-test: ${flag} is required`);
  return realpathSync(value);
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    cli: { type: 'string' }, 'stock-cli': { type: 'string' }, 'tracer-archive': { type: 'string' },
    'repair-scratch': { type: 'string' }, 'repair-baseline': { type: 'string', multiple: true }, source: { type: 'string' },
    concurrency: { type: 'string' }, dir: { type: 'string' },
  } });
  const cli = realFile('--cli', values.cli);
  const stock = realFile('--stock-cli', values['stock-cli']);
  if (cli === stock) throw new Error('self-test: --cli and --stock-cli are the same file');
  const dir = resolve(values.dir ?? here);
  const concurrency = values.concurrency ? Number(values.concurrency) : Math.max(1, availableParallelism() - 1);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('self-test: --concurrency must be a positive integer');
  let repairScratch;
  const baselines = {};
  for (const pair of values['repair-baseline'] ?? []) {
    const [, cls, path] = pair.match(/^([A-Z])=(.+)$/) ?? [];
    if (!cls) throw new Error(`self-test: --repair-baseline takes <class>=<CLI>, not ${pair}`);
    baselines[cls] = realFile('--repair-baseline', path);
  }
  if (Object.keys(baselines).length && !values['repair-scratch']) throw new Error('self-test: --repair-baseline needs --repair-scratch');
  if (values['repair-scratch']) {
    if (!existsSync(join(dir, 'check-repair.mjs'))) throw new Error(`self-test: no check-repair.mjs in ${dir}`);
    repairScratch = resolve(values['repair-scratch']);
    mkdirSync(repairScratch, { recursive: true });
  }
  // Under another node --test run, this variable would make the files report
  // to that run instead of this one, and this run would count no test.
  delete process.env.NODE_TEST_CONTEXT;
  Object.assign(process.env, {
    CODEGRAPH_TEST_CLI: cli, STANDALONE_PARITY_AFTER: cli, CODEGRAPH_TEST_STOCK_CLI: stock, STANDALONE_PARITY_BEFORE: stock,
    ...(values['tracer-archive'] ? { C_R3_TRACER_ARCHIVE: realpathSync(values['tracer-archive']) } : {}),
  });
  const files = selfTestFiles(dir);
  console.log(`self-test: ${files.length} file(s): ${files.map((file) => basename(file)).join(' ')}`);
  const events = [];
  const stream = run({ files, concurrency });
  for (const type of ['test:pass', 'test:fail', 'test:diagnostic']) stream.on(type, (data) => events.push({ type, data }));
  await new Promise((done, failed) => {
    stream.compose(new spec()).on('end', done).on('error', failed).pipe(process.stdout, { end: false });
  });
  const repair = repairScratch
    ? await repairRuns(dir, { cli, stock, source: resolve(values.source ?? join(here, '..', '..')), scratch: repairScratch, baselines })
    : [];
  const summary = verdict(files, events, repair);
  for (const line of summary.diagnostics) console.log(`self-test diagnostic: ${line}`);
  for (const line of summary.reasons) console.log(`self-test: ${line}`);
  console.log(JSON.stringify(summary));
  return { pass: 0, fail: 1, unknown: 2 }[summary.result];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
