// c-r3 write meter (check text c-r3). The CLI runs under process-io.py: a Linux
// child subreaper reads /proc/self/io before the CLI and after it has reaped all
// children and adopted descendants until ECHILD, inside a strace mapping trace.
// The write bound is wchar plus 32 KiB for each verified SQLite shared-memory
// mapping. An unknown mapping, missing counters, an incomplete trace or a reap
// past the deadline is UNKNOWN. Builds pods do not delegate the cgroup v2 io
// controller, so the harness has no cgroup measurement.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSharedRunFinished, signalName } from './sync-memory.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const helper = join(here, 'process-io.py');
const MiB = 1024 * 1024;
export const EXTRA_WRITE_BYTES = 65 * MiB;

const text = value => Buffer.isBuffer(value) ? value.toString() : String(value ?? '');
const lastUnknown = stderr => {
  const lines = text(stderr).split('\n').filter(Boolean);
  return lines.filter(line => line.startsWith('UNKNOWN: ')).at(-1) ?? lines.at(-1) ?? '(no diagnostic)';
};

// A shared init that did not finish is FAIL SYNC_ABORTED (C26), even where the
// trace check can only give UNKNOWN: the meter's receipt holds the wait status,
// negative for a signal, and the CLI's stderr follows the meter's own.
function checkFinished(label, args, target, receipt, stderr) {
  let status;
  try {
    ({ status } = JSON.parse(readFileSync(receipt, 'utf8')));
  } catch {
    return;
  }
  if (!Number.isInteger(status) || status === 0) return;
  assertSharedRunFinished({ command: args[0], target, at: `c-r3 ${label}`, exit: status < 0 ? null : status,
    signal: status < 0 ? signalName(-status) : null, stderr });
}

export function processIoMeter({ strace, scratch, run, env, python = 'python3', log = console.log }) {
  const evidence = join(scratch, 'c-r3-meter');
  mkdirSync(evidence);
  const invoke = (args, options) => run(python, ['-I', helper, ...args], options, { permitFailure: true });
  let qualified = false;
  let verifications = 0;
  let extraWrites = 0;

  // The child, the double-forked writer, the orphan control and the traced
  // controls must pass before any measurement counts.
  function qualify() {
    if (qualified) return;
    const result = invoke(['qualify', join(evidence, 'instrument'), strace], { cwd: evidence, env });
    writeFileSync(join(evidence, 'instrument.stdout'), result.stdout);
    writeFileSync(join(evidence, 'instrument.stderr'), result.stderr);
    if (result.status !== 0) throw new Error(`UNKNOWN: c-r3 instrument qualification failed: ${lastUnknown(result.stderr)}`);
    for (const line of text(result.stdout).split('\n').filter(Boolean)) log(line);
    qualified = true;
  }

  function verify({ syscalls, receipt, state, parse, candidate }) {
    const output = join(evidence, `verify-${++verifications}.json`);
    const result = invoke(['verify', syscalls, receipt, state, parse, candidate, output], { cwd: evidence, env });
    return { status: result.status, stderr: text(result.stderr),
      evidence: result.status === 0 ? JSON.parse(readFileSync(output, 'utf8')) : null };
  }

  // `deadline` bounds the init in seconds; past it the measurement is UNKNOWN.
  function measure(label, cli, args, target, { deadline } = {}) {
    assert(Number.isSafeInteger(deadline) && deadline > 0, `UNKNOWN: c-r3 ${label} has no measurement deadline`);
    qualify();
    const parse = target.env.CODEGRAPH_TRACE_PARSE;
    assert(parse, `UNKNOWN: c-r3 ${label} has no CODEGRAPH_TRACE_PARSE file`);
    const receipt = join(evidence, `${label}.process-io.json`);
    const syscalls = join(evidence, `${label}.strace`);
    const result = invoke(['trace', strace, receipt, syscalls, String(deadline), cli, ...args], target);
    checkFinished(label, args, target, receipt, result.stderr);
    if (result.status !== 0) throw new Error(`UNKNOWN: c-r3 ${label} measurement did not finish: ${lastUnknown(result.stderr)}`);
    const data = JSON.parse(readFileSync(receipt, 'utf8'));
    if (data.status !== 0) throw new Error(`${label} init exited ${data.status}: ${text(result.stderr)}`);
    assert.equal(data.measurement, 'measured', `UNKNOWN: c-r3 ${label} has no ECHILD and mapping evidence`);
    const state = realpathSync(resolve(target.cwd, target.env.CODEGRAPH_DIR));
    const checked = verify({ syscalls, receipt, state, parse, candidate: parse });
    if (checked.status !== 0) throw new Error(`UNKNOWN: c-r3 ${label}: ${lastUnknown(checked.stderr)}`);
    const writes = BigInt(data.wchar) + BigInt(data.mapping_allowance);
    log(`c-r3 ${label}: ${JSON.stringify({ wchar: data.wchar, write_bytes: data.write_bytes,
      mappingAllowance: data.mapping_allowance, writeBound: Number(writes), seconds: data.seconds, reaped: data.reaped,
      terminated: data.terminated })}`);
    return { ...result, status: 0, label, seconds: data.seconds, wchar: data.wchar, writeBytes: data.write_bytes,
      mappingAllowance: data.mapping_allowance, writes, data, verified: checked.evidence, receipt, syscalls, parse, state };
  }

  // Negative control: a parse trace without its last record, and a syscall
  // trace cut at half, must each verify as UNKNOWN against the real init.
  function incompleteTraceControls(measured) {
    const body = readFileSync(measured.parse);
    const cut = body.lastIndexOf(10, body.length - 2) + 1;
    assert(cut > 0 && cut < body.length,
      `UNKNOWN: c-r3 incomplete-trace control needs two or more parse records in ${measured.label}`);
    const parseCut = join(evidence, `${measured.label}.ended-early.parse`);
    writeFileSync(parseCut, body.subarray(0, cut), { flag: 'wx' });
    const trace = readFileSync(measured.syscalls);
    const half = trace.indexOf(10, Math.floor(trace.length / 2)) + 1;
    assert(half > 0 && half < trace.length, `UNKNOWN: c-r3 incomplete-trace control has no syscall trace for ${measured.label}`);
    const syscallsCut = join(evidence, `${measured.label}.ended-early.strace`);
    writeFileSync(syscallsCut, trace.subarray(0, half), { flag: 'wx' });
    const parse = verify({ ...measured, candidate: parseCut });
    assert(parse.status === 2 && parse.stderr.includes('incomplete parser trace'),
      `UNKNOWN: c-r3 incomplete-trace control did not fire: a parse trace without its last record gave exit ${parse.status}`);
    const syscalls = verify({ ...measured, syscalls: syscallsCut, candidate: measured.parse });
    assert(syscalls.status === 2 && /^UNKNOWN: /m.test(syscalls.stderr),
      `UNKNOWN: c-r3 incomplete-trace control did not fire: a syscall trace cut at half gave exit ${syscalls.status}`);
    const outcome = { parse: lastUnknown(parse.stderr), syscalls: lastUnknown(syscalls.stderr) };
    log(`c-r3 incomplete-trace control on ${measured.label}: ${JSON.stringify(outcome)}`);
    return outcome;
  }

  // Negative control: force-write.cjs adds 65 MiB of writes inside init.
  function extraWrite(target, entry) {
    const payload = join(evidence, `extra-write-${++extraWrites}.bin`);
    const preload = `--require ${JSON.stringify(join(here, 'force-write.cjs'))}`;
    const env = { ...target.env, NODE_OPTIONS: [target.env.NODE_OPTIONS, preload].filter(Boolean).join(' '),
      CODEGRAPH_C_R3_EXTRA_WRITE: payload, CODEGRAPH_C_R3_ENTRY: entry };
    return {
      payload,
      target: { ...target, env },
      check(measured) {
        try {
          const bytes = existsSync(payload) ? statSync(payload).size : 0;
          assert.equal(bytes, EXTRA_WRITE_BYTES, `UNKNOWN: c-r3 write-limit control did not write 65 MiB in init (${bytes} bytes)`);
          assert(measured.wchar >= EXTRA_WRITE_BYTES,
            `UNKNOWN: c-r3 write-limit control: the meter missed a real 65 MiB write (wchar ${measured.wchar})`);
          assert.equal(measured.paths.length, 0, 'UNKNOWN: c-r3 write-limit control changed the parse workload');
          return { payloadBytes: bytes, wchar: measured.wchar, writeBound: Number(measured.writes) };
        } finally {
          rmSync(payload, { force: true });
        }
      },
    };
  }

  return { strace, qualify, measure, verify, incompleteTraceControls, extraWrite };
}
