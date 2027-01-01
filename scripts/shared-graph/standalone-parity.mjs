#!/usr/bin/env node
// Standalone parity: two CLIs build fresh standalone indexes of the same
// checkout (CODEGRAPH_SHARED_CONFIG unset, private HOME) and must agree on
// every graph row and every read's stdout, stderr and exit status. Extends
// t7a's scripts/benchmarks/large-files/compare-fresh-index.mjs (read at t7a
// 8d5bc9c2): parser attestation on both arms, distinct subjects, the
// removed-call negative controls, and the same 8 reads plus `query --json`.
//
//   node standalone-parity.mjs --before <CLI> --after <CLI> [--wasm]
//     [--updated-at raw|project|fork] [--project <dir>]... [--fork-rows <rows.json>] [--scratch <dir>]
// --updated-at: raw compares query --json bytes as printed (c-r2's rule);
// project removes node.updatedAt on both arms (both print it); fork requires
// --after to omit it and match --before without it (fork against 305cf0f4).
// --fork-rows: named fork-only rows (decisions 61 and 65), each
//   {name, case, command:[...], before:{stdoutSha256}, after:{stdoutSha256}}.
// A row explains one read only: that exact command on that case ('fixture' or
// '<n>-<project basename>'), with each arm's stdout bytes pinned and stderr and
// exit status equal. Nothing else is ever explained: no reorder or reparse
// exemption. Graph rows are always strict and keep their multiplicity.
// Prints the row accounting as JSON. Exit 0 all rows strict, explained or not
// applicable, 1 STANDALONE_DIFF or SYNC_ABORTED (an --after init that ended by a
// signal or with V8 heap text, C26), 2 UNKNOWN (no parser evidence, a failed native
// parser probe, subjects not distinct, a dump with no nodes or files rows or a
// section cut short, or a --before read that exits nonzero or prints nothing).
// Admission: a graph table the dump lists with 0 rows is compared like any
// other. In native mode a project may hold languages the kernel does not parse
// (fewer native bundles than bundles; the built-in fixture must be all native),
// and the arms' bundle and native counts are one compared row, 'parser
// evidence'. So a project's own counts cannot show that the native parser
// loaded, and native mode with --project first runs a native parser probe:
// each arm indexes the built-in fixture (3 TypeScript files) in its own
// checkout, through the runner and environment of its project inits, and every
// bundle must be native, else UNKNOWN naming the arm. The accounting records
// each arm's probe counts as 'nativeProbe'. --wasm runs no probe, and a run
// without --project needs none (its fixture case must be all native).
// A project with no function or method is read through its other
// simply named nodes. A project with none of those gets the file reads only and
// a 'symbol reads' row that is not applicable only when neither arm's dump
// holds such a node.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CheckFailure, defineCheck, expectCheckFailure, isCheckFailure } from './check-failure.mjs';
import { compareForkPatchedQueryJson, removeNodeUpdatedAt } from './project-query-json.mjs';
import { assertRunFinished } from './sync-memory.mjs';

const standaloneReadBytes = defineCheck('standalone.read-bytes', 'BYTE_MISMATCH');

const UPDATED_AT = new Set(['raw', 'project', 'fork']);

const isQueryJson = (args) => args[0] === 'query' && args.includes('--json');

/**
 * Compares one read of two arms: stdout (with the chosen node.updatedAt
 * rule for `query --json`), stderr bytes and exit status.
 * @param {{stdout: Buffer, stderr: Buffer, status: number|null}} a the baseline arm
 * @param {{stdout: Buffer, stderr: Buffer, status: number|null}} b the candidate arm
 * @param {{label: string, updatedAt?: 'raw'|'project'|'fork'}} options
 */
export function compareReadStreams(a, b, { label, updatedAt = 'raw' }) {
  if (!UPDATED_AT.has(updatedAt)) throw new TypeError(`Unknown updatedAt rule: ${updatedAt}`);
  const subject = label;
  if (a.status !== b.status) throw standaloneReadBytes.fail({ subject }, `${label}: exit ${a.status} against ${b.status}`);
  if (!Buffer.from(a.stderr).equals(Buffer.from(b.stderr))) throw standaloneReadBytes.fail({ subject }, `${label}: stderr differs`);
  const [left, right] = [Buffer.from(a.stdout), Buffer.from(b.stdout)];
  if (updatedAt === 'fork') {
    try {
      compareForkPatchedQueryJson(right, left);
    } catch (error) {
      if (isCheckFailure(error, 'BYTE_MISMATCH')) throw standaloneReadBytes.fail({ subject }, `${label}: ${error.message}`);
      throw error;
    }
    return;
  }
  const projected = updatedAt === 'project' ? [removeNodeUpdatedAt(left), removeNodeUpdatedAt(right)] : [left, right];
  if (!projected[0].equals(projected[1])) throw standaloneReadBytes.fail({ subject }, `${label}: stdout differs`);
}

// ---------------------------------------------------------------------------

const FIXTURE_CALLER = [
  'import { fixtureAnchor } from "./core";',
  'export function fixtureCaller() { return fixtureAnchor(); }',
  'export function fixtureAmbiguous() { return fixtureCaller(); }',
  '',
].join('\n');
const FIXTURE = {
  'src/caller.ts': FIXTURE_CALLER,
  'src/core.ts': [
    'export function fixtureLeaf(value: number) { return value + 1; }',
    'export function fixtureAnchor() { return fixtureLeaf(2); }',
    'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
    'export function fixtureAmbiguous() { return fixtureAnchor(); }',
    '',
  ].join('\n'),
  'src/caller.test.ts': [
    'import { fixtureCaller } from "./caller";',
    'export function fixtureTest() { return fixtureCaller() === 3; }',
    '',
  ].join('\n'),
};
const FIXTURE_READS = [
  ['files', '--format', 'flat'],
  ['query', 'fixtureAnchor'],
  ['query', 'fixtureAnchor', '--json'],
  ['explore', 'fixtureCaller fixtureAnchor'],
  ['node', 'fixtureAnchor', '--file', 'src/core.ts'],
  ['callers', 'fixtureAnchor', '--file', 'src/core.ts'],
  ['callees', 'fixtureCaller', '--file', 'src/caller.ts'],
  ['impact', 'fixtureAmbiguous', '--json'],
  ['affected', 'src/caller.ts', '--json'],
];

const dumpGraph = fileURLToPath(new URL('../dump-graph.mjs', import.meta.url));
const TABLES = ['nodes', 'edges', 'refs', 'files'];

// UNKNOWN is a result, not a failure. `fields` name the measurement that could
// not be made (`reason`) and its arm and counts, so a control matches them and
// never the message.
export class Unknown extends Error {
  constructor(message, fields = {}) {
    super(message);
    this.fields = fields;
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function subject(cliPath) {
  const cli = realpathSync(cliPath);
  const identity = statSync(cli, { bigint: true });
  if (!identity.isFile()) throw new Unknown(`not a CLI file: ${cliPath}`);
  const entry = cli.endsWith('.js') ? cli : join(dirname(cli), '..', 'lib', 'dist', 'bin', 'codegraph.js');
  const entryIdentity = statSync(entry, { bigint: true, throwIfNoEntry: false });
  return { cli, identity, entry: entryIdentity ? realpathSync(entry) : entry, entryIdentity };
}

function distinctSubjects(before, after) {
  if (sameFile(before.identity, after.identity)) throw new Unknown('before and after are the same launcher file');
  if (before.entry === after.entry) throw new Unknown('before and after share one bundle entry point');
  if (before.entryIdentity && after.entryIdentity && sameFile(before.entryIdentity, after.entryIdentity)) {
    throw new Unknown('before and after share one bundle entry point file');
  }
}

function runner({ scratch, wasm }) {
  const home = join(scratch, 'home');
  const tmp = join(scratch, 'tmp');
  for (const dir of [join(home, '.config'), tmp]) mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    CODEGRAPH_KERNEL: wasm ? '0' : '1',
    CODEGRAPH_NO_DAEMON: '1',
    CODEGRAPH_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    NO_COLOR: '1',
  };
  const run = (command, args, cwd, extra = {}) => {
    const result = spawnSync(command, args, { cwd, env: { ...env, ...extra }, maxBuffer: 1 << 30 });
    if (result.error) throw result.error;
    return result;
  };
  const cli = (subjectCli, args, cwd, extra) => (subjectCli.endsWith('.js')
    ? run(process.execPath, ['--liftoff-only', '--disable-warning=ExperimentalWarning', subjectCli, ...args], cwd, extra)
    : run(subjectCli, args, cwd, extra));
  return { run, cli, env };
}

// Reads a dump-graph.mjs dump: each section must hold the rows its header
// declares, or the dump was cut short and cannot stand for the graph.
export function graphRows(text) {
  const tables = {};
  let table = null, declared = 0;
  const close = () => {
    if (table !== null && tables[table].length !== declared) {
      throw new Unknown(`graph dump section ${table} declares ${declared} rows and holds ${tables[table].length}`);
    }
  };
  for (const line of text.split('\n')) {
    const header = /^== (\w+) \((\d+)\)$/.exec(line);
    if (header) {
      close();
      [table, declared] = [header[1], Number(header[2])];
      tables[table] = [];
      continue;
    }
    if (line && table) tables[table].push(line);
  }
  close();
  return tables;
}

// Runs one arm's init in a checkout and reads its parser evidence: the bundles
// it stored and how many of them the native kernel parsed.
function initEvidence({ cli, env }, arm, checkout, out, prefix = arm.name) {
  const args = ['init', '--yes', '--local-only'];
  const extra = { CODEGRAPH_SYNTH_TIMINGS: '1' };
  const init = cli(arm.cli, args, checkout, extra);
  writeFileSync(join(out, `${arm.name}.init.stdout`), init.stdout);
  writeFileSync(join(out, `${arm.name}.init.stderr`), init.stderr);
  // The --after CLI is the subject, so its init dying is FAIL SYNC_ABORTED
  // (C26); the --before arm's stays UNKNOWN.
  if (arm.name === 'after') {
    assertRunFinished(args, { cwd: checkout, env: { ...env, ...extra } }, init,
      { at: prefix === arm.name ? basename(out) : prefix, arm: arm.name, anyArm: true });
  }
  if (init.status !== 0) throw new Unknown(`${prefix} init exited ${init.status}`);
  const evidence = /^\[store-timing\] bundles=(\d+) \(kernel=(\d+)\)(?: |$)/m.exec(init.stderr.toString());
  if (!evidence) throw new Unknown(`${prefix} init printed no parser evidence`);
  return { bundles: Number(evidence[1]), kernel: Number(evidence[2]) };
}

function capture(tools, arm, checkout, out, { wasm, reads, expectFiles, allNative }) {
  const { cli, run } = tools;
  const { bundles, kernel } = initEvidence(tools, arm, checkout, out);
  if (bundles === 0 || (expectFiles !== undefined && bundles !== expectFiles)) {
    throw new Unknown(`${arm.name} init stored ${bundles} bundles${expectFiles === undefined ? '' : `, expected ${expectFiles}`}`);
  }
  // The kernel leaves languages it does not parse to wasm, so a project may hold
  // fewer native bundles than bundles; main compares the arms' counts.
  const native = wasm ? kernel === 0 : kernel <= bundles && (!allNative || kernel === bundles);
  if (!native) {
    throw new Unknown(`${arm.name} init used ${kernel} native bundles of ${bundles}`,
      { reason: wasm ? 'init-not-wasm' : 'init-not-native', arm: arm.name, bundles, kernel });
  }
  const dump = run(process.execPath, [dumpGraph, join(checkout, '.codegraph', 'codegraph.db')], checkout);
  if (dump.status !== 0) throw new Unknown(`${arm.name} graph dump exited ${dump.status}: ${dump.stderr}`);
  writeFileSync(join(out, `${arm.name}.graph`), dump.stdout);
  const graph = graphRows(dump.stdout.toString());
  for (const table of TABLES) if (!graph[table]) throw new Unknown(`${arm.name} graph dump has no ${table} section`);
  for (const table of ['nodes', 'files']) if (!graph[table].length) throw new Unknown(`${arm.name} graph has no ${table} rows`);
  const answers = (typeof reads === 'function' ? reads(graph) : reads).map((args, index) => {
    const result = cli(arm.cli, args, checkout);
    writeFileSync(join(out, `${arm.name}-${index}.stdout`), result.stdout);
    writeFileSync(join(out, `${arm.name}-${index}.stderr`), result.stderr);
    return { args, stdout: result.stdout, stderr: result.stderr, status: result.status };
  });
  renameSync(join(checkout, '.codegraph'), join(out, `${arm.name}.index`));
  return { bundles, kernel, graph, graphText: dump.stdout, answers };
}

const SIMPLE_NAME = /^[A-Za-z_$][\w$]*$/;

// The nodes a symbol read can name: functions and methods with a simple name,
// or, in a project with none, any other simply named node but a file.
function readableNodes(graph) {
  const named = graph.nodes.map((line) => JSON.parse(line)).filter((row) => SIMPLE_NAME.test(row.name));
  const callable = named.filter((row) => ['function', 'method'].includes(row.kind));
  return callable.length ? callable : named.filter((row) => row.kind !== 'file');
}

// Picks reads from the baseline's own graph for a project with no fixed reads.
function projectReads(graph) {
  const nodes = readableNodes(graph).sort((a, b) => (a.id < b.id ? -1 : 1));
  const named = [];
  for (const row of nodes) if (!named.some((other) => other.name === row.name)) named.push(row);
  const picked = named.slice(0, 3);
  const reads = [['files', '--format', 'flat']];
  if (picked.length === 0) {
    // Nothing for a symbol read to name: the file reads only (main's 'symbol reads' row).
    const [first] = graph.files.map((line) => JSON.parse(line).path).sort();
    reads.push(['affected', first, '--json']);
    return reads;
  }
  for (const row of picked) {
    reads.push(['query', row.name, '--json'], ['node', row.name, '--file', row.file_path],
      ['callers', row.name, '--file', row.file_path], ['callees', row.name, '--file', row.file_path],
      ['impact', row.name, '--json']);
  }
  reads.push(['explore', picked.map((row) => row.name).join(' ')], ['affected', picked[0].file_path, '--json']);
  return reads;
}

// The arms must split their bundles between the kernel and wasm the same way.
function parserRow(base, candidate) {
  const [before, after] = [base, candidate].map(({ bundles, kernel }) => ({ bundles, kernel }));
  const same = before.bundles === after.bundles && before.kernel === after.kernel;
  return { kind: 'parser', label: 'parser evidence', status: same ? 'strict' : 'unexplained', before, after };
}

// A project whose baseline graph gives a symbol read nothing to name: the
// symbol reads are not applicable only if the candidate's graph has nothing either.
function symbolReadsRow(base, candidate) {
  const readable = { before: readableNodes(base.graph).length, after: readableNodes(candidate.graph).length };
  if (readable.before !== 0) return null;
  const nodes = { before: base.graph.nodes.length, after: candidate.graph.nodes.length };
  return readable.after === 0
    ? { kind: 'read', label: 'symbol reads', status: 'not-applicable', nodes, readable,
      reason: 'neither dump holds a simply named node but a file' }
    : { kind: 'read', label: 'symbol reads', status: 'unexplained', nodes, readable,
      reason: `the after dump holds ${readable.after} simply named node(s) the before dump lacks` };
}

// Counts each distinct row on each arm, so a duplicated or dropped copy of a
// row is a difference too.
function rowCounts(lines) {
  const counts = new Map();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

function graphRow(table, left, right) {
  if (left.length === right.length && left.every((line, index) => line === right[index])) {
    return { kind: 'graph', label: table, status: 'strict', rows: left.length };
  }
  const [a, b] = [rowCounts(left), rowCounts(right)];
  const missing = [];
  const extra = [];
  for (const [line, count] of a) if (count > (b.get(line) ?? 0)) missing.push({ line, count: count - (b.get(line) ?? 0) });
  for (const [line, count] of b) if (count > (a.get(line) ?? 0)) extra.push({ line, count: count - (a.get(line) ?? 0) });
  const total = (list) => list.reduce((sum, { count }) => sum + count, 0);
  return { kind: 'graph', label: table, status: 'unexplained', rows: { before: left.length, after: right.length },
    counts: { missing: total(missing), extra: total(extra) }, missing: missing.slice(0, 20), extra: extra.slice(0, 20),
    ...(missing.length === 0 && extra.length === 0 ? { reason: 'same rows in another order' } : {}) };
}

const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

// A named fork row explains one read only: the exact command on the named
// case, with each arm's stdout equal to the bytes its row file pins. Stderr
// and exit status stay strict.
function forkRowFor(forkRows, caseName, answer, other) {
  return forkRows.find((row) => row.case === caseName && JSON.stringify(row.command) === JSON.stringify(answer.args) &&
    answer.status === other.status && Buffer.from(answer.stderr).equals(Buffer.from(other.stderr)) &&
    digestOf(answer.stdout) === row.before.stdoutSha256 && digestOf(other.stdout) === row.after.stdoutSha256);
}

// A read the baseline cannot answer compares equal to the same failure on the
// other arm and shows nothing: every read must exit 0 and print something.
function assertAnswered(capture) {
  const silent = capture.answers.find(({ status, stdout }) => status !== 0 || stdout.length === 0);
  if (silent) {
    throw new Unknown(`before read "${silent.args.join(' ')}" exited ${silent.status} with ${silent.stdout.length} ` +
      'stdout bytes, so it gives no answer to compare');
  }
}

function account(base, candidate, { updatedAt, forkRows, caseName }) {
  const rows = TABLES.map((table) => graphRow(table, base.graph[table], candidate.graph[table]));
  base.answers.forEach((answer, index) => {
    const other = candidate.answers[index];
    const label = answer.args.join(' ');
    const rule = isQueryJson(answer.args) ? updatedAt : 'raw';
    const exit = { before: answer.status, after: other.status };
    try {
      compareReadStreams(answer, other, { label, updatedAt: rule });
      rows.push({ kind: 'read', label, status: 'strict', updatedAt: rule, exit });
    } catch (error) {
      if (!isCheckFailure(error)) throw error;
      const named = forkRowFor(forkRows, caseName, answer, other);
      rows.push(named
        ? { kind: 'read', label, status: 'explained', row: named.name, updatedAt: rule, exit }
        : { kind: 'read', label, status: 'unexplained', code: error.code, reason: error.message, updatedAt: rule, exit,
          stdoutSha256: { before: digestOf(answer.stdout), after: digestOf(other.stdout) } });
    }
  });
  return rows;
}

// The native parser probe (native mode with --project): each arm indexes the
// built-in fixture in its own checkout, with the runner and environment its
// project inits use, and must parse every bundle natively. A project's own
// counts cannot prove it: Go is 0 native of 1 when the kernel loads, and a
// TypeScript project indexed by wasm on both arms agrees with itself.
function nativeProbe(tools, arms, scratch, report) {
  const expected = Object.keys(FIXTURE).length;
  report.nativeProbe = {};
  for (const arm of arms) {
    const out = join(scratch, 'native-probe', arm.name);
    const checkout = join(out, 'checkout');
    const prefix = `${arm.name} native parser probe:`;
    gitFixture(tools.run, checkout, FIXTURE);
    const counts = initEvidence(tools, arm, checkout, out, prefix);
    report.nativeProbe[arm.name] = counts;
    if (counts.bundles !== expected || counts.kernel !== expected) {
      throw new Unknown(`${prefix} the built-in fixture used ${counts.kernel} native bundles of ${counts.bundles}, ` +
        `expected ${expected} of ${expected}, so this arm's native parser did not load`,
      { reason: 'native-probe', arm: arm.name, bundles: counts.bundles, kernel: counts.kernel });
    }
  }
}

function gitFixture(run, checkout, files) {
  mkdirSync(checkout, { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), body);
  }
  for (const args of [['init', '-q'], ['add', '.']]) {
    const result = run('git', args, checkout);
    if (result.status !== 0) throw new Unknown(`git ${args.join(' ')}: ${result.stderr}`);
  }
}

function callEdgeOf(capture) {
  const nodes = capture.graph.nodes.map((line) => JSON.parse(line));
  const id = (name, path) => {
    const matches = nodes.filter((row) => row.kind === 'function' && row.name === name && row.file_path === path);
    if (matches.length !== 1) throw new Unknown(`graph holds ${matches.length} ${name} functions in ${path}`);
    return matches[0].id;
  };
  const [source, target] = [id('fixtureCaller', 'src/caller.ts'), id('fixtureAnchor', 'src/core.ts')];
  return capture.graph.edges.find((line) => {
    const row = JSON.parse(line);
    return row.kind === 'calls' && row.source === source && row.target === target;
  });
}

// The negative controls from compare-fresh-index.mjs: both arms must lose the
// call edge and the caller when the call is removed, and the comparison must
// report one removed edge row and one changed read byte.
function negativeControls(tools, arms, checkout, out, options, base, candidate) {
  const controls = [];
  for (const capture of [base, candidate]) {
    if (!callEdgeOf(capture)) throw new Unknown('the fixture call edge fixtureCaller -> fixtureAnchor is missing');
  }
  writeFileSync(join(checkout, 'src/caller.ts'), FIXTURE_CALLER.replace('return fixtureAnchor();', 'return 3;'));
  for (const arm of arms) {
    const missing = capture(tools, { ...arm, name: `${arm.name}-missing-call` }, checkout, out, options);
    const callers = missing.answers.find(({ args }) => args[0] === 'callers');
    if (callEdgeOf(missing) || callers.stdout.includes('fixtureCaller')) {
      throw new Unknown(`${arm.name} kept the removed call; the graph and callers checks cannot fail`);
    }
    controls.push(`${arm.name}: removed call left no edge and no caller`);
  }
  writeFileSync(join(checkout, 'src/caller.ts'), FIXTURE_CALLER);
  const edge = callEdgeOf(candidate);
  const trimmed = { ...candidate, graph: { ...candidate.graph, edges: candidate.graph.edges.filter((line) => line !== edge) } };
  const rows = account(base, trimmed, { ...options, caseName: 'fixture' });
  if (!rows.some((row) => row.kind === 'graph' && row.label === 'edges' && row.status === 'unexplained')) {
    throw new Unknown('the graph comparison accepted a removed call edge');
  }
  controls.push('graph comparison reported one removed call edge');
  const callers = base.answers.find(({ args }) => args[0] === 'callers');
  const changed = { ...callers, stdout: Buffer.from(callers.stdout.toString().replace('fixtureCaller', 'fixtureCallex')) };
  expectCheckFailure(() => compareReadStreams(callers, changed, { label: 'control', updatedAt: 'raw' }),
    'BYTE_MISMATCH', { check: 'standalone.read-bytes' });
  controls.push('read comparison reported one changed byte');
  return controls;
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      before: { type: 'string' }, after: { type: 'string' }, wasm: { type: 'boolean' },
      'updated-at': { type: 'string', default: 'raw' }, project: { type: 'string', multiple: true },
      'fork-rows': { type: 'string' }, scratch: { type: 'string' },
    },
  });
  const forkRows = values['fork-rows'] ? JSON.parse(readFileSync(values['fork-rows'], 'utf8')) : [];
  const validRow = (row) => typeof row?.name === 'string' && typeof row.case === 'string' && Array.isArray(row.command) &&
    /^[0-9a-f]{64}$/.test(row.before?.stdoutSha256 ?? '') && /^[0-9a-f]{64}$/.test(row.after?.stdoutSha256 ?? '');
  if (!values.before || !values.after || !UPDATED_AT.has(values['updated-at']) || !Array.isArray(forkRows) || !forkRows.every(validRow)) {
    console.error('usage: standalone-parity.mjs --before <CLI> --after <CLI> [--wasm] [--updated-at raw|project|fork] ' +
      '[--project <dir>]... [--fork-rows <rows.json>] [--scratch <dir>]');
    return 2;
  }
  const scratch = values.scratch ? resolve(values.scratch) : mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'standalone-parity-'));
  mkdirSync(scratch, { recursive: true });
  const report = { scratch, wasm: Boolean(values.wasm), updatedAt: values['updated-at'], forkRows: forkRows.map(({ name }) => name), subjects: [] };
  const print = (result) => {
    const rows = report.subjects.flatMap((entry) => entry.rows ?? []);
    report.totals = ['strict', 'explained', 'not-applicable', 'unexplained'].reduce((totals, status) =>
      ({ ...totals, [status]: rows.filter((row) => row.status === status).length }), {});
    report.result = result;
    writeFileSync(join(scratch, 'accounting.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
  };
  try {
    const before = subject(values.before);
    const after = subject(values.after);
    distinctSubjects(before, after);
    const arms = [{ name: 'before', cli: before.cli }, { name: 'after', cli: after.cli }];
    report.arms = { before: before.entry, after: after.entry };
    const tools = runner({ scratch, wasm: values.wasm });
    if (!values.wasm && values.project?.length) nativeProbe(tools, arms, scratch, report);
    const options = { wasm: values.wasm, updatedAt: values['updated-at'], forkRows };
    const cases = values.project?.length
      ? values.project.map((dir, index) => ({ name: `${index}-${basename(resolve(dir))}`, project: resolve(dir) }))
      : [{ name: 'fixture' }];
    for (const entry of cases) {
      const out = join(scratch, entry.name);
      const checkout = join(out, 'checkout');
      mkdirSync(out, { recursive: true });
      if (entry.project) {
        cpSync(entry.project, checkout, { recursive: true, verbatimSymlinks: true,
          filter: (path) => path === entry.project || resolve(path) !== join(entry.project, '.codegraph') });
      } else {
        gitFixture(tools.run, checkout, FIXTURE);
      }
      const captureOptions = { wasm: values.wasm, reads: FIXTURE_READS, expectFiles: entry.project ? undefined : 3, allNative: !entry.project };
      const base = capture(tools, arms[0], checkout, out, entry.project ? { ...captureOptions, reads: projectReads } : captureOptions);
      assertAnswered(base);
      const reads = base.answers.map(({ args }) => args);
      const candidate = capture(tools, arms[1], checkout, out, { ...captureOptions, reads });
      const result = { name: entry.name, project: entry.project ?? null,
        arms: { before: { bundles: base.bundles, kernel: base.kernel }, after: { bundles: candidate.bundles, kernel: candidate.kernel } },
        rows: [parserRow(base, candidate), ...account(base, candidate, { ...options, caseName: entry.name })] };
      const symbolReads = entry.project ? symbolReadsRow(base, candidate) : null;
      if (symbolReads) result.rows.push(symbolReads);
      if (!entry.project) result.controls = negativeControls(tools, arms, checkout, out, { ...options, ...captureOptions }, base, candidate);
      report.subjects.push(result);
    }
    const unexplained = report.subjects.flatMap(({ rows }) => rows).filter((row) => row.status === 'unexplained');
    if (unexplained.length) {
      const failure = new CheckFailure('STANDALONE_DIFF', { subject: unexplained[0].label },
        `${unexplained.length} unexplained standalone row(s); first ${unexplained[0].kind} ${unexplained[0].label}`);
      print({ code: failure.code, detail: failure.detail, message: failure.message });
      return 1;
    }
    print('pass');
    return 0;
  } catch (error) {
    if (isCheckFailure(error, 'SYNC_ABORTED')) {
      print({ code: error.code, check: error.check, detail: error.detail, message: error.message });
      return 1;
    }
    if (!(error instanceof Unknown)) throw error;
    print({ unknown: error.message, ...error.fields });
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
