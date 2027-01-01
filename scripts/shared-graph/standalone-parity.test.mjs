// Admission guards of standalone-parity.mjs, on real CLIs and small generated
// projects. Each guard has a clean case, which the tool must compare (exit 0),
// and a planted one-row difference in the --after arm's index, which the tool
// must fail with STANDALONE_DIFF and name. One more case pins a rule that did
// not change: native mode needs every bundle of the built-in fixture native.
// Native mode with --project must prove for each arm that the native parser
// loaded: cases where it cannot load on either arm (a damaged kernel file in a
// copy of each CLI, or CODEGRAPH_KERNEL=0 for every command) must exit 2
// UNKNOWN and name the arm, and their twins, where it loads, must pass.
//
//   STANDALONE_PARITY_BEFORE=<a>/bin/codegraph STANDALONE_PARITY_AFTER=<b>/bin/codegraph \
//     [STANDALONE_PARITY_UPDATED_AT=raw|project|fork] node --test scripts/shared-graph/standalone-parity.test.mjs
//
// Without both CLIs every case is skipped and the run fails: a skip is not a pass.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dyingCli } from './dying-cli.mjs';

const tool = fileURLToPath(new URL('./standalone-parity.mjs', import.meta.url));
const BEFORE = process.env.STANDALONE_PARITY_BEFORE;
const AFTER = process.env.STANDALONE_PARITY_AFTER;
const UPDATED_AT = process.env.STANDALONE_PARITY_UPDATED_AT || 'fork';
const missing = [['STANDALONE_PARITY_BEFORE', BEFORE], ['STANDALONE_PARITY_AFTER', AFTER]]
  .filter(([, value]) => !value).map(([name]) => name);
const skip = missing.length ? `UNKNOWN: ${missing.join(' and ')} not set` : false;
// A run that compares nothing must not exit 0: node --test counts skips as
// passes, so a missing CLI fails this test.
test('both CLIs are named, so the cases below compare something', () => {
  assert.deepEqual(missing, [], 'set STANDALONE_PARITY_BEFORE and STANDALONE_PARITY_AFTER to two built CLIs (<archive>/bin/codegraph)');
});

const cells = [];
const cell = () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'standalone-parity-test-'));
  cells.push(dir);
  return dir;
};
after(() => {
  if (process.env.CHECK_TOOLS_KEEP !== '1') for (const dir of cells) rmSync(dir, { recursive: true, force: true });
});

const PROJECTS = {
  // A function that calls nothing: the dump lists `== refs (0)`.
  zeroRefs: { 'src/lonely.ts': 'export function lonely(value: number) {\n  return value + 1;\n}\n' },
  // Go, which the native kernel does not parse; missingCall stays a ref.
  go: { 'main.go': 'package main\n\nfunc handler(x int) int {\n\treturn x + 1\n}\n\nfunc main() {\n\thandler(2)\n\tmissingCall()\n}\n' },
  // TypeScript, which the native kernel parses; missingTarget stays a ref.
  tsCalls: { 'src/caller.ts': 'export function caller() {\n  return missingTarget();\n}\n' },
  // No function or method, and a ref from the class body.
  noFunction: { 'src/big.ts': 'export class Big {\n  value = missingFactory();\n}\nexport enum Color { Red, Green }\n' },
  // gate__other__aspnet-minimal in small: route nodes only, none with a simple name.
  routesOnly: {
    'Big.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n',
    'Program.cs': [
      'var builder = WebApplication.CreateBuilder(args);',
      'var app = builder.Build();',
      'static string Helper(int x) { return "" + x; }',
      '',
      'app.MapGet("/x1", () => Helper(1));',
      'app.MapGet("/x2", () => Helper(2));',
      'app.Run();',
      '',
    ].join('\n'),
  },
};

function project(name, files) {
  const root = join(cell(), name);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

// A CLI that runs the real one (--after unless `cli` names another) and, after
// `init`, changes exactly one row of the new index with `sql` (or exits 70).
// `env` applies to `init` only, or to every command with `every`. With `only`
// (a case name, '<n>-<project basename>'), the sql and an init's env apply only
// in that case's checkout, so the tool's native parser probe of the built-in
// fixture runs the real CLI. `failRead` names a command that exits 1 with no
// stdout instead of running. `record` names a file that gets each command's
// arguments and TMPDIR. Every other command's stdout, stderr and status pass
// through unchanged.
function planted({ cli = AFTER, sql, env = {}, every = false, only, failRead, record }) {
  const file = join(cell(), 'planted-cli.js');
  writeFileSync(file, `'use strict';
const { spawnSync } = require('node:child_process');
const { basename, dirname, join } = require('node:path');
const plan = ${JSON.stringify({ cli, sql, env, every, only, failRead, record })};
const args = process.argv.slice(2);
if (plan.record) require('node:fs').appendFileSync(plan.record, JSON.stringify({ args, tmpdir: process.env.TMPDIR ?? null }) + '\\n');
if (args[0] === plan.failRead) {
  process.stderr.write('planted read failure\\n');
  process.exit(1);
}
const command = plan.cli.endsWith('.js') ? [process.execPath, [plan.cli, ...args]] : [plan.cli, args];
const planting = args[0] === 'init' && (!plan.only || basename(dirname(process.cwd())) === plan.only);
const run = spawnSync(...command, { env: { ...process.env, ...(planting || plan.every ? plan.env : {}) }, maxBuffer: 1 << 30 });
if (run.error) throw run.error;
if (planting && run.status === 0 && plan.sql) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(join(process.cwd(), '.codegraph', 'codegraph.db'));
  const { changes } = db.prepare(plan.sql).run();
  db.close();
  if (changes !== 1) {
    process.stderr.write('planted SQL changed ' + changes + ' rows\\n');
    process.exit(70);
  }
}
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);
process.exitCode = run.status ?? 1;
`);
  return file;
}

// A copy of an archive CLI (<root>/bin/codegraph) whose native kernel file
// does not load: the launcher (copied), the bundled node (linked), lib/dist
// (copied, so the loader looks for lib/kernel in the copy) and lib/node_modules
// (linked), with lib/kernel/codegraph-kernel.node replaced by bytes that are no
// shared object. `intact` copies the real kernel file instead: the twin. The
// copy's own loader must report the kernel as loaded or not, or the test fails.
const bundles = new Map();
function bundle(cli, { intact = false } = {}) {
  const key = JSON.stringify([cli, intact]);
  if (bundles.has(key)) return bundles.get(key);
  const root = dirname(dirname(realpathSync(cli)));
  const copy = join(cell(), intact ? 'kernel-intact' : 'kernel-damaged');
  mkdirSync(join(copy, 'bin'), { recursive: true });
  mkdirSync(join(copy, 'lib', 'kernel'), { recursive: true });
  copyFileSync(join(root, 'bin', 'codegraph'), join(copy, 'bin', 'codegraph'));
  chmodSync(join(copy, 'bin', 'codegraph'), 0o755);
  symlinkSync(join(root, 'node'), join(copy, 'node'));
  copyFileSync(join(root, 'lib', 'package.json'), join(copy, 'lib', 'package.json'));
  symlinkSync(join(root, 'lib', 'node_modules'), join(copy, 'lib', 'node_modules'));
  cpSync(join(root, 'lib', 'dist'), join(copy, 'lib', 'dist'), { recursive: true });
  const kernel = join(copy, 'lib', 'kernel', 'codegraph-kernel.node');
  if (intact) copyFileSync(join(root, 'lib', 'kernel', 'codegraph-kernel.node'), kernel);
  else writeFileSync(kernel, 'this kernel file is damaged: no shared object\n'.repeat(4));
  const loader = join(copy, 'lib', 'dist', 'extraction', 'kernel', 'loader.js');
  const env = { ...process.env, CODEGRAPH_KERNEL: '1', CODEGRAPH_KERNEL_DEBUG: '1' };
  delete env.CODEGRAPH_KERNEL_PATH;
  const load = spawnSync(join(copy, 'node'), ['-e', `process.stdout.write(String(require(${JSON.stringify(loader)}).getKernel() !== null))`],
    { env, encoding: 'utf8' });
  assert.equal(load.stdout, String(intact), `kernel ${intact ? 'loads' : 'does not load'} in ${copy}: ${load.stderr}`);
  assert.match(load.stderr, intact ? /\[codegraph-kernel\] loaded / : /\[codegraph-kernel\] .*failed to load/);
  const launcher = join(copy, 'bin', 'codegraph');
  bundles.set(key, launcher);
  return launcher;
}

// Reads a dump-graph.mjs file: each section's header count and its rows.
function sections(file) {
  const tables = {};
  let current = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const header = /^== (\w+) \((\d+)\)$/.exec(line);
    if (header) {
      current = { declared: Number(header[2]), rows: [] };
      tables[header[1]] = current;
    } else if (line) {
      current.rows.push(JSON.parse(line));
    }
  }
  return tables;
}

// The files a checkout tracks (`git ls-files`): what an init there indexed.
function tracked(checkout) {
  const list = spawnSync('git', ['ls-files', '-z'], { cwd: checkout, encoding: 'utf8' });
  assert.equal(list.status, 0, `git ls-files in ${checkout}: ${list.stderr}`);
  const files = list.stdout.split('\0').filter(Boolean);
  assert(files.length > 0, `no tracked file in ${checkout}`);
  return files;
}

// The parser evidence an init printed to its stderr file: the bundles it stored
// and how many of them the native kernel parsed.
function printedEvidence(file) {
  const evidence = /^\[store-timing\] bundles=(\d+) \(kernel=(\d+)\)/m.exec(readFileSync(file, 'utf8'));
  assert(evidence, `no [store-timing] parser evidence in ${file}`);
  return { bundles: Number(evidence[1]), kernel: Number(evidence[2]) };
}

// Runs the tool on one project, or on its built-in fixture when `root` is null.
function parity(t, root, { wasm = false, before: beforeCli = BEFORE, after: afterCli = AFTER } = {}) {
  const scratch = join(cell(), 'scratch');
  const args = [tool, '--before', beforeCli, '--after', afterCli, '--updated-at', UPDATED_AT,
    ...(root ? ['--project', root] : []), '--scratch', scratch, ...(wasm ? ['--wasm'] : [])];
  const run = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    assert.fail(`exit ${run.status}, no JSON report: ${run.stderr.slice(0, 2000)}`);
  }
  const rows = report.subjects[0]?.rows ?? [];
  const first = rows.find((row) => row.status === 'unexplained');
  t.diagnostic(`${root ? basename(root) : 'fixture'}${wasm ? ' --wasm' : ''}: exit ${run.status}, result ${JSON.stringify(report.result)}` +
    (first ? `, first unexplained ${JSON.stringify(first).slice(0, 600)}` : ''));
  const out = join(scratch, root ? `0-${basename(resolve(root))}` : 'fixture');
  const dump = (arm) => {
    const file = join(out, `${arm}.graph`);
    assert(existsSync(file), `no ${arm} dump: exit ${run.status}, result ${JSON.stringify(report.result)}`);
    return sections(file);
  };
  return { status: run.status, report, rows, first, dump, scratch, out };
}

const graphRow = (run, table) => run.rows.find((row) => row.kind === 'graph' && row.label === table);

function compared(run) {
  assert.equal(run.status, 0, `exit ${run.status}: ${JSON.stringify(run.report.result)}`);
  assert.equal(run.report.result, 'pass');
  for (const table of ['nodes', 'edges', 'refs', 'files']) {
    const row = graphRow(run, table);
    assert.equal(row?.status, 'strict', `graph ${table}: ${JSON.stringify(row)}`);
    for (const arm of ['before', 'after']) assert.equal(row.rows, run.dump(arm)[table].rows.length, `${arm} ${table}`);
  }
  assert.equal(run.rows.filter((row) => row.status === 'unexplained').length, 0);
}

// The planted row is the first unexplained row, under the tool's difference code.
function plantedFails(run, label) {
  assert.equal(run.status, 1, `exit ${run.status}: ${JSON.stringify(run.report.result)}`);
  assert.equal(run.report.result.code, 'STANDALONE_DIFF');
  assert.equal(run.first?.label, label, JSON.stringify(run.first));
  return run.first;
}

const plantedLines = (row, side) => row[side].map(({ line }) => JSON.parse(line));

// The native parser probe of `arm` indexes the files its checkout tracks (the
// built-in fixture, which the kernel parses), so an arm whose native parser
// loads parses each of them natively, and an arm whose parser does not load
// parses none of them natively.
const probeFiles = (run, arm) => tracked(join(run.scratch, 'native-probe', arm, 'checkout')).length;
function allNative(run, arm) {
  const files = probeFiles(run, arm);
  return { bundles: files, kernel: files };
}

// The native parser probe failed on `arm`: UNKNOWN, named, nothing compared.
function probeFails(run, arm) {
  assert.equal(run.status, 2, `exit ${run.status}: ${JSON.stringify(run.report.result)}`);
  const files = probeFiles(run, arm);
  const { reason, bundles, kernel } = run.report.result ?? {};
  assert.deepEqual({ reason, arm: run.report.result?.arm, bundles, kernel }, { reason: 'native-probe', arm, bundles: files, kernel: 0 },
    JSON.stringify(run.report.result));
  assert.deepEqual(run.report.nativeProbe?.[arm], { bundles: files, kernel: 0 }, JSON.stringify(run.report.nativeProbe));
  assert.deepEqual(run.report.subjects, []);
}

test('a refs table the dump lists with 0 rows is compared', { skip }, (t) => {
  const run = parity(t, project('zero-refs', PROJECTS.zeroRefs));
  for (const arm of ['before', 'after']) assert.deepEqual(run.dump(arm).refs, { declared: 0, rows: [] }, arm);
  compared(run);
  assert.equal(graphRow(run, 'refs').rows, 0);
});

test('a planted ref fails a project whose refs table is empty', { skip }, (t) => {
  const sql = "INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) " +
    "SELECT id, 'plantedRef', 'calls', start_line, 0, file_path, language FROM nodes WHERE kind = 'function' AND name = 'lonely'";
  const run = parity(t, project('zero-refs', PROJECTS.zeroRefs), { after: planted({ sql, only: '0-zero-refs' }) });
  const row = plantedFails(run, 'refs');
  assert.deepEqual(row.rows, { before: 0, after: 1 });
  assert.deepEqual(row.counts, { missing: 0, extra: 1 });
  assert.equal(plantedLines(row, 'extra')[0].reference_name, 'plantedRef');
});

test('native mode compares a project in a language the kernel does not parse', { skip }, (t) => {
  const run = parity(t, project('go-routes', PROJECTS.go));
  compared(run);
  // The premise: no bundle of this project is native on either arm.
  assert.deepEqual(run.report.subjects[0].arms, { before: { bundles: 1, kernel: 0 }, after: { bundles: 1, kernel: 0 } });
  assert(graphRow(run, 'refs').rows > 0, 'missingCall leaves a ref');
});

test('a planted node fails a project the kernel does not parse', { skip }, (t) => {
  const sql = "UPDATE nodes SET name = 'handlerX' WHERE kind = 'function' AND name = 'handler'";
  const run = parity(t, project('go-routes', PROJECTS.go), { after: planted({ sql, only: '0-go-routes' }) });
  const row = plantedFails(run, 'nodes');
  assert.deepEqual(row.counts, { missing: 1, extra: 1 });
  assert.equal(plantedLines(row, 'missing')[0].name, 'handler');
  assert.equal(plantedLines(row, 'extra')[0].name, 'handlerX');
});

test('native mode fails when the arms parse a different number of bundles natively', { skip }, (t) => {
  // The --after arm indexes the project with the kernel off; every other byte of
  // the run is real, the native parser probe included.
  const off = planted({ env: { CODEGRAPH_KERNEL: '0' }, only: '0-ts-calls' });
  const run = parity(t, project('ts-calls', PROJECTS.tsCalls), { after: off });
  const row = plantedFails(run, 'parser evidence');
  assert.deepEqual({ before: row.before, after: row.after }, { before: { bundles: 1, kernel: 1 }, after: { bundles: 1, kernel: 0 } });
});

// Unchanged behavior, pinned: the TypeScript fixture attests that the kernel
// ran. Both arms index it with the kernel off, so their counts agree, and the
// before arm's init must stop the run for using no native bundle.
test('native mode still requires every bundle of the built-in fixture to be native', { skip }, (t) => {
  const off = (cli) => planted({ cli, env: { CODEGRAPH_KERNEL: '0' } });
  const run = parity(t, null, { before: off(BEFORE), after: off(AFTER) });
  assert.equal(run.status, 2, `exit ${run.status}: ${JSON.stringify(run.report.result)}`);
  // The premise, from what the before arm's init printed: a bundle for each
  // file of the fixture's checkout, and none of them native.
  const printed = printedEvidence(join(run.out, 'before.init.stderr'));
  assert.deepEqual(printed, { bundles: tracked(join(run.out, 'checkout')).length, kernel: 0 }, 'before init premise');
  const { reason, arm, bundles, kernel } = run.report.result;
  assert.deepEqual({ reason, arm, bundles, kernel }, { reason: 'init-not-native', arm: 'before', ...printed });
  assert.deepEqual(run.report.subjects, []);
  assert.equal(run.report.nativeProbe, undefined, 'a run without --project needs no probe');
});

test('a project with no function or method is read through its other named nodes', { skip }, (t) => {
  const run = parity(t, project('no-function', PROJECTS.noFunction));
  for (const arm of ['before', 'after']) {
    assert(!run.dump(arm).nodes.rows.some(({ kind }) => kind === 'function' || kind === 'method'), `${arm} premise`);
  }
  compared(run);
  const queried = run.rows.filter((row) => row.kind === 'read' && /^query \S+ --json$/.test(row.label)).map((row) => row.label.split(' ')[1]);
  assert(queried.length > 0, 'no symbol was queried');
  for (const name of queried) assert(['Big', 'value', 'Color', 'Red', 'Green'].includes(name), name);
  assert(run.rows.some((row) => row.kind === 'read' && row.label.startsWith('node ')), 'no node read');
});

test('a planted node fails a project with no function or method', { skip }, (t) => {
  const sql = "UPDATE nodes SET name = 'BigX' WHERE kind = 'class' AND name = 'Big'";
  const run = parity(t, project('no-function', PROJECTS.noFunction), { after: planted({ sql, only: '0-no-function' }) });
  const row = plantedFails(run, 'nodes');
  assert.deepEqual(plantedLines(row, 'extra').map(({ name }) => name), ['BigX']);
});

// An identifier, written by this test: a letter, `_` or `$`, then letters,
// digits, `_` and `$`, in any script.
const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

for (const wasm of [false, true]) {
  test(`a project with no simply named node compares its graph${wasm ? ' (wasm)' : ''}`, { skip }, (t) => {
    const run = parity(t, project('routes-only', PROJECTS.routesOnly), { wasm });
    for (const arm of ['before', 'after']) {
      const kinds = [...new Set(run.dump(arm).nodes.rows.map(({ kind }) => kind))].sort();
      assert.deepEqual(kinds, ['file', 'route'], `${arm} premise: only the file and its routes`);
      const named = run.dump(arm).nodes.rows.filter(({ kind, name }) => kind !== 'file' && IDENTIFIER.test(name));
      assert.deepEqual(named.map(({ name }) => name), [], `${arm} premise: no node but a file has an identifier for a name`);
    }
    compared(run);
    // The native parser probe runs natively only.
    assert.deepEqual(run.report.nativeProbe, wasm ? undefined : { before: allNative(run, 'before'), after: allNative(run, 'after') });
    const symbols = run.rows.find((row) => row.label === 'symbol reads');
    assert.equal(symbols?.status, 'not-applicable', JSON.stringify(symbols));
    // No read names a symbol: the words of a read between its command and its
    // first flag are paths the dumps' files table lists, at least one read
    // names one, and each read's answer on both arms names one.
    const paths = [...new Set(['before', 'after'].flatMap((arm) => run.dump(arm).files.rows.map(({ path }) => path)))];
    const reads = run.rows.filter((row) => row.kind === 'read' && row !== symbols);
    const operands = reads.map(({ label }) => {
      const words = label.split(' ');
      const flag = words.findIndex((word) => word.startsWith('--'));
      return words.slice(1, flag < 0 ? undefined : flag);
    });
    reads.forEach(({ label }, index) => {
      for (const word of operands[index]) assert(paths.includes(word), `${label}: ${word} is no path of ${paths}`);
    });
    assert(operands.flat().length > 0, `no read names a file of the project: ${reads.map(({ label }) => label)}`);
    const names = (text) => text.split(/[\s",]+/).some((word) => paths.includes(word));
    reads.forEach(({ label }, index) => {
      for (const arm of ['before', 'after']) {
        assert(names(readFileSync(join(run.out, `${arm}-${index}.stdout`), 'utf8')), `${label}: the ${arm} answer names no path of ${paths}`);
      }
    });
  });
}

test('a planted route fails a project with no simply named node', { skip }, (t) => {
  const sql = "UPDATE nodes SET name = 'GET /x1X' WHERE kind = 'route' AND name = 'GET /x1'";
  const run = parity(t, project('routes-only', PROJECTS.routesOnly), { wasm: true, after: planted({ sql, only: '0-routes-only' }) });
  const row = plantedFails(run, 'nodes');
  assert.deepEqual(plantedLines(row, 'extra').map(({ name }) => name), ['GET /x1X']);
});

test('symbol reads are not applicable only when neither arm holds a simply named node', { skip }, (t) => {
  const sql = 'INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, ' +
    "end_column, updated_at) VALUES ('function:Program.cs:plantedName', 'function', 'plantedName', 'plantedName', " +
    "'Program.cs', 'csharp', 3, 3, 0, 1, 0)";
  const run = parity(t, project('routes-only', PROJECTS.routesOnly), { wasm: true, after: planted({ sql, only: '0-routes-only' }) });
  const row = plantedFails(run, 'nodes');
  assert.deepEqual(plantedLines(row, 'extra').map(({ name }) => name), ['plantedName']);
  const symbols = run.rows.find((entry) => entry.label === 'symbol reads');
  assert.equal(symbols?.status, 'unexplained', JSON.stringify(symbols));
});

// Native mode with --project: the project's own counts cannot show that the
// native parser loaded (kernel 0 of 1 is right for Go, and a TypeScript project
// indexed by wasm on both arms agrees with itself). Each arm must index the
// built-in fixture all native first.
const KERNEL_CASES = [
  ['ts-calls', PROJECTS.tsCalls, { bundles: 1, kernel: 1 }],
  ['go-routes', PROJECTS.go, { bundles: 1, kernel: 0 }],
];
for (const [name, files, arms] of KERNEL_CASES) {
  test(`native mode with --project fails when neither arm's kernel file loads (${name})`, { skip }, (t) => {
    const run = parity(t, project(name, files), { before: bundle(BEFORE), after: bundle(AFTER) });
    probeFails(run, 'before');
  });

  test(`twin: the copied CLIs with their kernel file intact compare ${name} natively`, { skip }, (t) => {
    const run = parity(t, project(name, files), { before: bundle(BEFORE, { intact: true }), after: bundle(AFTER, { intact: true }) });
    compared(run);
    assert.deepEqual(run.report.nativeProbe, { before: allNative(run, 'before'), after: allNative(run, 'after') });
    assert.deepEqual(run.report.subjects[0].arms, { before: arms, after: arms });
  });

  test(`native mode with --project fails with CODEGRAPH_KERNEL=0 for every command of both arms (${name})`, { skip }, (t) => {
    const off = (cli) => planted({ cli, env: { CODEGRAPH_KERNEL: '0' }, every: true });
    const run = parity(t, project(name, files), { before: off(BEFORE), after: off(AFTER) });
    probeFails(run, 'before');
  });

  test(`twin: the same wrappers with the kernel left on compare ${name} natively`, { skip }, (t) => {
    const on = (cli) => planted({ cli, every: true });
    const run = parity(t, project(name, files), { before: on(BEFORE), after: on(AFTER) });
    compared(run);
    assert.deepEqual(run.report.nativeProbe, { before: allNative(run, 'before'), after: allNative(run, 'after') });
    assert.deepEqual(run.report.subjects[0].arms, { before: arms, after: arms });
  });
}

test('the native parser probe names the arm whose kernel file does not load', { skip }, (t) => {
  const run = parity(t, project('ts-calls', PROJECTS.tsCalls), { before: bundle(BEFORE, { intact: true }), after: bundle(AFTER) });
  probeFails(run, 'after');
  assert.deepEqual(run.report.nativeProbe.before, allNative(run, 'before'));
});

// R5 a-F15: a read that fails alike on both arms compares equal but answers
// nothing. Both arms here fail every `impact` read the same way.
test('a read that fails alike on both arms is UNKNOWN, not strict', { skip }, (t) => {
  const broken = (cli) => planted({ cli, failRead: 'impact' });
  const run = parity(t, project('ts-calls', PROJECTS.tsCalls), { before: broken(BEFORE), after: broken(AFTER) });
  assert.equal(run.status, 2, `exit ${run.status}: ${JSON.stringify(run.report.result)}`);
  assert.match(run.report.result?.unknown ?? '', /impact caller --json/, JSON.stringify(run.report.result));
});

// R5 a-F16: the CLI children write their temporary files inside the run's
// scratch directory, not the shared /tmp.
test('every CLI child runs with a TMPDIR inside the scratch directory', { skip }, (t) => {
  const record = join(cell(), 'tmpdir.jsonl');
  const recording = (cli) => planted({ cli, record });
  const run = parity(t, project('zero-refs', PROJECTS.zeroRefs), { before: recording(BEFORE), after: recording(AFTER) });
  compared(run);
  const seen = readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert(seen.some(({ args }) => args[0] === 'init') && seen.some(({ args }) => args[0] !== 'init'), JSON.stringify(seen));
  for (const { args, tmpdir } of seen) {
    assert(typeof tmpdir === 'string' && tmpdir.startsWith(`${run.scratch}/`), `${args.join(' ')} ran with TMPDIR ${tmpdir}`);
  }
});

// Runbook row C26: the --after CLI is the subject, so its init dying (a signal,
// or V8's heap-exhaustion text) is FAIL SYNC_ABORTED, not UNKNOWN.
test('an --after init that dies with V8 heap exhaustion is FAIL SYNC_ABORTED, not UNKNOWN', { skip }, (t) => {
  const run = parity(t, null, { after: dyingCli(cell(), AFTER, { command: 'init', arm: 'any' }) });
  assert.equal(run.status, 1, `exit ${run.status}: ${JSON.stringify(run.report.result)}`);
  assert.equal(run.report.result?.code, 'SYNC_ABORTED', JSON.stringify(run.report.result));
  assert.equal(run.report.result.check, 'acceptance.shared-sync-finish');
  assert.deepEqual(run.report.result.detail, { subject: 'init in arm after at fixture' });
});
