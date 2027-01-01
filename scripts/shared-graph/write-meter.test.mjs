// c-r3 write meter: the Linux child subreaper, /proc/self/io counters and the
// strace mapping trace (check text c-r3). Each UNKNOWN case and the write bound
// has a control that is broken on purpose here, beside the input that passes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeBudget } from './acceptance.mjs';
import { expectCheckFailure } from './check-failure.mjs';
import { run } from './command.mjs';
import { EXTRA_WRITE_BYTES, processIoMeter } from './write-meter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const helper = join(here, 'process-io.py');
const MiB = 1024 * 1024;
const python = spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim();

function tracer() {
  const named = process.env.C_R3_STRACE || spawnSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' }).stdout.trim();
  assert(named, 'the c-r3 meter tests need strace: put it on PATH or set C_R3_STRACE');
  return named;
}

const tempDir = (t, prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A measured program's deadline in seconds.
const DEADLINE = 600;

// One qualified meter for the file: qualification writes 3 x 96 MiB and traces its own controls.
let shared;
let meter;
before(() => {
  shared = realpathSync(mkdtempSync(join(tmpdir(), 'c-r3-meter-')));
  meter = processIoMeter({ strace: tracer(), scratch: shared, run, env: { PATH: process.env.PATH }, log() {} });
});
after(() => rmSync(shared, { recursive: true, force: true }));

// Loads process-io.py as a module, so a test can shorten its deadlines.
function meterModule(code) {
  const prelude = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('process_io', ${JSON.stringify(helper)})
meter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(meter)
`;
  const result = spawnSync(python, ['-I', '-B', '-c', prelude + code], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// A measured program: it maps each named 32 KiB file in the state directory
// shared and writable, appends parse records, then writes EXTRA bytes to /dev/null.
const writer = `import mmap, os, sys
state, parse, extra, names, *records = sys.argv[1:]
for name in filter(None, names.split(',')):
    size = 65536 if name.endswith('-large') else 32768
    path = os.path.join(state, name.removesuffix('-large'))
    with open(path, 'wb') as stream:
        stream.truncate(size)
    with open(path, 'r+b') as stream, mmap.mmap(stream.fileno(), size) as mapping:
        mapping[0] = 1
with open(parse, 'ab', buffering=0) as stream:
    for record in records:
        stream.write(record.encode() + b'\\n')
block = bytes(1024 * 1024)
with open('/dev/null', 'wb', buffering=0) as sink:
    for _ in range(int(extra) // len(block)):
        sink.write(block)
`;

let arms = 0;
function program(t, { maps = '', extra = 0, records = ['one.go', 'two.go'] } = {}) {
  const cwd = tempDir(t, 'c-r3-program-');
  const label = `program-${++arms}`;
  mkdirSync(join(cwd, '.codegraph-test'));
  const parse = join(cwd, `${label}.parse`);
  writeFileSync(parse, '', { flag: 'wx' });
  const target = { cwd, env: { PATH: process.env.PATH, CODEGRAPH_DIR: '.codegraph-test', CODEGRAPH_TRACE_PARSE: parse } };
  const args = ['-I', '-c', writer, join(cwd, '.codegraph-test'), parse, String(extra), maps, ...records];
  return { label, target, args };
}

test('the subreaper sees 96 MiB from a direct writer and from a double-forked writer that changed session', () => {
  meter.qualify();
  const evidence = join(shared, 'c-r3-meter', 'instrument');
  const json = name => JSON.parse(readFileSync(join(evidence, name), 'utf8'));
  const direct = json('known-direct.process-io.json');
  const detached = json('known-write.process-io.json');
  for (const report of [direct, detached]) {
    assert(report.wchar >= 96 * MiB, JSON.stringify(report));
    assert(Number.isSafeInteger(report.write_bytes) && report.write_bytes >= 0, JSON.stringify(report));
  }
  assert.equal(direct.reaped, 0);
  assert.equal(detached.reaped, 1, 'the adopted writer must be reaped by the subreaper');
  assert.notEqual(detached.writer.session, detached.child_pid, 'the double-forked writer did not change session');
  assert.equal(detached.writer.parent, detached.meter_pid, 'the subreaper did not adopt the double-forked writer');
  // Disabling subreaping loses the same write: the control receipt is UNKNOWN.
  const orphan = json('known-orphan.process-io.json');
  assert.equal(orphan.measurement, 'UNKNOWN');
  assert(orphan.wchar < 96 * MiB, JSON.stringify(orphan));
});

test('the orphan control gives UNKNOWN when subreaping is off for the double-forked writer', t => {
  const dir = tempDir(t, 'c-r3-orphan-');
  const result = spawnSync(python, ['-I', helper, 'orphan-control', dir], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /UNKNOWN: c-r3 orphan wrote 96 MiB outside the meter after the original group exited/);
  const report = JSON.parse(readFileSync(join(dir, 'known-orphan.process-io.json'), 'utf8'));
  assert.equal(report.measurement, 'UNKNOWN');
  assert.equal(report.original_group_gone, true);
});

test('a descendant alive at the reap deadline, or init past its deadline, gives UNKNOWN', () => {
  const out = meterModule(`meter.DESCENDANT_TIMEOUT = 1
try:
    meter.measure(['sh', '-c', 'setsid sleep 30 </dev/null >/dev/null 2>&1 & exit 0'])
    print('measured')
except meter.UnknownMeasurement as error:
    print('UNKNOWN', error)
report = meter.measure(['sh', '-c', 'setsid sleep 0.2 </dev/null >/dev/null 2>&1 & exit 0'])
print('reaped', report['reaped'])
try:
    meter.measure(['sleep', '30'], timeout=0.5)
    print('measured')
except meter.UnknownMeasurement as error:
    print('UNKNOWN', error)
`);
  assert.deepEqual(out.trim().split('\n'), [
    'UNKNOWN an init descendant remained alive 1 seconds after init exited',
    'reaped 1',
    'UNKNOWN init exceeded the measurement deadline',
  ]);
});

// A measured command that stops a helper child and exits without waiting for it,
// as the CLI stops its liveness watchdog. The helper writes 4 MiB first.
const stopsHelper = `import os, signal, sys, time
mode = sys.argv[1]
ready, done = os.pipe()
# The grandchild's PID has its own pipe: the helper's ready byte must not interleave with it.
pids, pidw = os.pipe()
def helper():
    with open('/dev/null', 'wb', buffering=0) as sink:
        for _ in range(4):
            sink.write(bytes(1024 * 1024))
    os.write(done, b'x')
    time.sleep(30)
    os._exit(0)
if mode == 'exit-1':
    if os.fork() == 0:
        time.sleep(0.3)
        os._exit(1)
    os._exit(0)
if mode == 'adopted-sigterm':
    # The helper's own parent exits first, so the meter adopts it while this command runs.
    middle = os.fork()
    if middle == 0:
        grandchild = os.fork()
        if grandchild == 0:
            helper()
        os.write(pidw, str(grandchild).encode().rjust(16))
        os._exit(0)
    os.waitpid(middle, 0)
    pid = int(os.read(pids, 16))
    os.read(ready, 1)
    os.kill(pid, signal.SIGTERM)
    time.sleep(1)
    os._exit(0)
pid = os.fork()
if pid == 0:
    helper()
os.read(ready, 1)
name, status = mode.split(':')
os.kill(pid, getattr(signal, name))
os._exit(int(status))
`;

// Model time for the c-r3 deadlines: a strace stand-in runs the traced meter with
// its monotonic clock SCALE times faster when the measured target asks for it,
// so a fake init that sleeps 2.5 s takes about 2,500 model seconds.
const SCALE = 1000;
function scaledMeter(t) {
  const dir = tempDir(t, 'c-r3-scaled-');
  const driver = join(dir, 'scaled-meter.py');
  writeFileSync(driver, `import importlib.util, subprocess, sys, time
sys.dont_write_bytecode = True
helper, scale, *args = sys.argv[1:]
real = time.monotonic
origin = real()
def scaled():
    return origin + (real() - origin) * float(scale)
time.monotonic = scaled
subprocess._time = scaled
spec = importlib.util.spec_from_file_location('process_io', helper)
meter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(meter)
# Only the init deadline is in model time: reaping keeps its real-time allowances.
meter.DESCENDANT_TIMEOUT *= float(scale)
meter.CLEANUP_TIMEOUT *= float(scale)
try:
    sys.exit(meter.main(*args))
except (meter.UnknownMeasurement, KeyError, OSError, ValueError, subprocess.SubprocessError) as exc:
    print(f'UNKNOWN: c-r3 process I/O measurement: {exc}', file=sys.stderr)
    sys.exit(2)
`);
  const strace = join(dir, 'strace');
  writeFileSync(strace, `#!${python} -I
import os, sys
args = sys.argv[1:]
if os.environ.get('C_R3_TEST_TIME_SCALE'):
    at = next(i for i in range(len(args) - 1) if args[i] == ${JSON.stringify(helper)} and args[i + 1] == 'traced-meter')
    args[at:at + 1] = [${JSON.stringify(driver)}, ${JSON.stringify(helper)}, os.environ['C_R3_TEST_TIME_SCALE']]
os.execv(${JSON.stringify(tracer())}, [${JSON.stringify(tracer())}, *args])
`, { mode: 0o700 });
  const scaled = processIoMeter({ strace, scratch: dir, run, env: { PATH: process.env.PATH }, log() {} });
  return (deadline) => {
    const { label, target, args } = program(t);
    args[2] = `import time\ntime.sleep(2.5)\n${args[2]}`;
    return scaled.measure(label, python, args, { ...target, env: { ...target.env, C_R3_TEST_TIME_SCALE: String(SCALE) } },
      { deadline });
  };
}

test('a measured init gets the deadline it is given: 2,500 model seconds is measured within 5,400 and UNKNOWN past 2,000', t => {
  const slowInit = scaledMeter(t);
  const measured = slowInit(5400);
  assert(measured.seconds > 2000 && measured.seconds < 5400, `model seconds ${measured.seconds}`);
  assert.throws(() => slowInit(2000), /UNKNOWN: c-r3 program-\d+ measurement did not finish: .*init exceeded the measurement deadline/);
});

test('after the command exits 0, an adopted descendant ended by SIGTERM is measured; any other end is UNKNOWN', () => {
  const out = meterModule(`stops = ${JSON.stringify(stopsHelper)}
for mode in ('SIGTERM:0', 'SIGTERM:1', 'SIGKILL:0', 'SIGSEGV:0', 'exit-1', 'adopted-sigterm'):
    try:
        report = meter.measure([sys.executable, '-I', '-c', stops, mode], timeout=60)
        print(mode, 'measured', report['status'], report['reaped'], report.get('terminated'), report['wchar'] >= 4 * 1024 * 1024)
    except meter.UnknownMeasurement as error:
        print(mode, 'UNKNOWN', error)
`);
  assert.deepEqual(out.trim().split('\n'), [
    'SIGTERM:0 measured 0 1 1 True',
    'SIGTERM:1 UNKNOWN an adopted init descendant failed',
    'SIGKILL:0 UNKNOWN an adopted init descendant failed',
    'SIGSEGV:0 UNKNOWN an adopted init descendant failed',
    'exit-1 UNKNOWN an adopted init descendant failed',
    'adopted-sigterm UNKNOWN an adopted init descendant failed',
  ]);
});

test('missing process I/O counters give UNKNOWN', t => {
  const io = join(tempDir(t, 'c-r3-counters-'), 'io');
  writeFileSync(io, 'rchar: 10\nsyscr: 1\n');
  const out = meterModule(`print(json.dumps(sorted(meter.snapshot())))
meter.PROC_IO = ${JSON.stringify(io)}
try:
    meter.snapshot()
    print('measured')
except meter.UnknownMeasurement as error:
    print('UNKNOWN', error)
`);
  assert.deepEqual(out.trim().split('\n'), ['["wchar", "write_bytes"]', 'UNKNOWN missing process I/O counter wchar']);
});

test('the write bound is wchar plus 32 KiB for each verified SQLite shared-memory mapping', t => {
  const overlay = `overlay-${'a'.repeat(64)}.db-shm`;
  const { label, target, args } = program(t, { maps: `codegraph.db-shm,${overlay}`, extra: MiB });
  const measured = meter.measure(label, python, args, target, { deadline: DEADLINE });
  assert.equal(measured.status, 0);
  assert.equal(measured.mappingAllowance, 2 * 32768);
  assert(measured.wchar >= MiB, JSON.stringify(measured.data));
  assert(Number.isSafeInteger(measured.writeBytes) && measured.writeBytes >= 0);
  assert.equal(measured.writes, BigInt(measured.wchar) + 65536n);
  assert.equal(measured.verified.parseWrites, 2);
  const none = program(t, { extra: MiB });
  const plain = meter.measure(none.label, python, none.args, none.target, { deadline: DEADLINE });
  assert.equal(plain.mappingAllowance, 0);
  assert.equal(plain.writes, BigInt(plain.wchar));
});

test('an unclassified writable shared file mapping gives UNKNOWN', t => {
  for (const maps of ['codegraph.db', 'codegraph.db-shm-large']) {
    const { label, target, args } = program(t, { maps });
    assert.throws(() => meter.measure(label, python, args, target, { deadline: DEADLINE }),
      /UNKNOWN: c-r3 .*unclassified writable shared file mapping/, maps);
  }
});

test('a syscall trace that lost a record or ended early is incomplete', t => {
  const { label, target, args } = program(t, { maps: 'codegraph.db-shm' });
  const measured = meter.measure(label, python, args, target, { deadline: DEADLINE });
  const lines = readFileSync(measured.syscalls, 'utf8').split(/(?<=\n)/);
  const shm = lines.findIndex(line => /mmap\(NULL, 32768, PROT_READ\|PROT_WRITE, MAP_SHARED, \d+<[^>]*codegraph\.db-shm>/.test(line));
  assert(shm >= 0, 'the trace has no shared-memory mapping record');
  const omitted = join(dirname(measured.syscalls), `${label}.omitted.strace`);
  writeFileSync(omitted, lines.filter((_, i) => i !== shm).join(''));
  const early = join(dirname(measured.syscalls), `${label}.early.strace`);
  writeFileSync(early, lines.slice(0, Math.floor(lines.length / 2)).join(''));
  const verify = syscalls => meter.verify({ ...measured, syscalls, candidate: measured.parse });
  assert.equal(verify(measured.syscalls).status, 0, 'the intact trace must verify');
  const missing = verify(omitted);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /UNKNOWN: c-r3 .*strace syscall census does not match/);
  const cut = verify(early);
  assert.equal(cut.status, 2);
  assert.match(cut.stderr, /UNKNOWN: c-r3 .*(?:census is missing|unfinished|incomplete)/);
});

test('a parse trace that ended early or disagrees with its syscall writes is incomplete', t => {
  const { label, target, args } = program(t, { records: ['one.go', 'two.go', 'three.go'] });
  const measured = meter.measure(label, python, args, target, { deadline: DEADLINE });
  const dir = dirname(measured.syscalls);
  const partial = join(dir, `${label}.partial.parse`);
  writeFileSync(partial, 'one.go\ntwo.go\n');
  const extra = join(dir, `${label}.extra.parse`);
  writeFileSync(extra, 'one.go\ntwo.go\nthree.go\nfour.go\n');
  // Same bytes as the traced writes, one record fewer: only the record count sees it.
  const merged = join(dir, `${label}.merged.parse`);
  writeFileSync(merged, 'one.go two.go\nthree.go\n');
  // Same record count, fewer bytes: only the byte total sees it.
  const shortened = join(dir, `${label}.shortened.parse`);
  writeFileSync(shortened, 'one.go\ntwo.go\nthree\n');
  const verify = candidate => meter.verify({ ...measured, candidate });
  assert.equal(verify(measured.parse).status, 0);
  for (const candidate of [partial, extra, merged, shortened]) {
    const result = verify(candidate);
    assert.equal(result.status, 2, candidate);
    assert.match(result.stderr, /UNKNOWN: c-r3 incomplete parser trace/);
  }
  // The harness control on a real trace: drop the last record and see UNKNOWN.
  const controls = meter.incompleteTraceControls(measured);
  assert.match(controls.parse, /incomplete parser trace/);
  assert.match(controls.syscalls, /UNKNOWN/);
});

test('a receipt that lost a counter gives UNKNOWN', t => {
  const { label, target, args } = program(t);
  const measured = meter.measure(label, python, args, target, { deadline: DEADLINE });
  const report = JSON.parse(readFileSync(measured.receipt, 'utf8'));
  for (const counter of ['wchar', 'write_bytes']) {
    const { [counter]: _, ...rest } = report;
    const receipt = join(dirname(measured.receipt), `${label}.no-${counter}.json`);
    writeFileSync(receipt, JSON.stringify(rest));
    const result = meter.verify({ ...measured, receipt, candidate: measured.parse });
    assert.equal(result.status, 2);
    assert.match(result.stderr, new RegExp(`UNKNOWN: c-r3 missing or inconsistent ${counter}`));
  }
});

// A stand-in release: bin/codegraph runs lib/dist/bin/codegraph.js under this node.
function release(t) {
  const root = tempDir(t, 'c-r3-release-');
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'lib', 'dist', 'bin'), { recursive: true });
  const entry = join(root, 'lib', 'dist', 'bin', 'codegraph.js');
  writeFileSync(entry, "if (process.argv[2] !== 'init') process.exit(3);\n");
  const cli = join(root, 'bin', 'codegraph');
  writeFileSync(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$(dirname "$0")/../lib/dist/bin/codegraph.js" "$@"\n`);
  chmodSync(cli, 0o755);
  return { cli, entry };
}

test('a forced extra 65 MiB write in init fails the 64 MiB write bound; the same init without it passes', t => {
  const { cli, entry } = release(t);
  const cwd = tempDir(t, 'c-r3-forced-');
  const arm = label => {
    mkdirSync(join(cwd, `.codegraph-${label}`));
    const parse = join(cwd, `${label}.parse`);
    writeFileSync(parse, '', { flag: 'wx' });
    return { cwd, env: { PATH: process.env.PATH, CODEGRAPH_DIR: `.codegraph-${label}`, CODEGRAPH_TRACE_PARSE: parse } };
  };
  const args = ['init', '--yes', '--local-only'];
  const plain = meter.measure('release-plain', cli, args, arm('release-plain'), { deadline: DEADLINE });
  writeBudget(plain.writes);
  const forced = meter.extraWrite(arm('release-forced'), entry);
  const measured = meter.measure('release-forced', cli, args, forced.target, { deadline: DEADLINE });
  const witnessed = forced.check({ ...measured, paths: [] });
  assert.equal(witnessed.payloadBytes, EXTRA_WRITE_BYTES);
  assert(measured.wchar >= EXTRA_WRITE_BYTES, JSON.stringify(measured.data));
  assert(!existsSync(forced.payload), 'the forced payload must be removed');
  expectCheckFailure(() => writeBudget(measured.writes), 'WRITE_BUDGET', { check: 'acceptance.write-budget' });
  // The control is blind when the forced write never happened: that is UNKNOWN.
  const blind = meter.extraWrite(arm('release-blind'), join(dirname(entry), 'other.js'));
  const missed = meter.measure('release-blind', cli, args, blind.target, { deadline: DEADLINE });
  assert.throws(() => blind.check({ ...missed, paths: [] }), /UNKNOWN: c-r3 write-limit control did not write 65 MiB/);
  // A meter that misses a real 65 MiB write is blind too.
  const unseen = meter.extraWrite(arm('release-unseen'), entry);
  writeFileSync(unseen.payload, Buffer.alloc(EXTRA_WRITE_BYTES));
  assert.throws(() => unseen.check({ ...plain, paths: [] }), /UNKNOWN: c-r3 write-limit control: the meter missed a real 65 MiB write/);
});

test('the write budget allows 64 MiB and fails one byte more', () => {
  writeBudget(64n * BigInt(MiB));
  expectCheckFailure(() => writeBudget(64n * BigInt(MiB) + 1n), 'WRITE_BUDGET', { check: 'acceptance.write-budget' });
  assert.throws(() => writeBudget(undefined), /UNKNOWN: c-r3 has no write bound/);
  assert.throws(() => writeBudget(-1n), /UNKNOWN: c-r3 has no write bound/);
});

test('instrument qualification refuses a tracer that cannot trace', t => {
  const scratch = tempDir(t, 'c-r3-blind-tracer-');
  const blind = processIoMeter({ strace: '/bin/true', scratch, run, env: { PATH: process.env.PATH }, log() {} });
  assert.throws(() => blind.qualify(), /UNKNOWN: c-r3 instrument qualification failed/);
});

// A stand-in packaged parser that records each parse as the CLI does.
function parserDist(t, records) {
  const dist = tempDir(t, 'c-r3-dist-');
  mkdirSync(join(dist, 'extraction'));
  writeFileSync(join(dist, 'extraction', 'grammars.js'), `exports.detectLanguage = file => file.endsWith('.ts') ? 'typescript' : 'unknown';
exports.loadGrammarsForLanguages = async () => {};
`);
  writeFileSync(join(dist, 'extraction', 'tree-sitter.js'), `const { appendFileSync } = require('node:fs');
exports.extractFromSource = file => {
  if (${records} && process.env.CODEGRAPH_TRACE_PARSE) appendFileSync(process.env.CODEGRAPH_TRACE_PARSE, file.replace(/[%\\r\\n]/g, encodeURIComponent) + '\\n');
  return {};
};
`);
  return dist;
}

function checkout(t) {
  const dir = tempDir(t, 'c-r3-checkout-');
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(dir, 'unchanged.ts'), 'export const unchanged = 1;\n');
  git('add', 'unchanged.ts');
  git('commit', '-q', '-m', 'fixture');
  return dir;
}

function parseControl(t, dist, cwd) {
  const parse = join(tempDir(t, 'c-r3-parse-'), 'control.parse');
  writeFileSync(parse, '');
  const receipt = join(dirname(parse), 'control.json');
  const result = spawnSync(process.execPath, [join(here, 'parse-control.mjs'), dist, receipt],
    { cwd, env: { PATH: process.env.PATH, CODEGRAPH_TRACE_PARSE: parse }, encoding: 'utf8' });
  return { result, receipt };
}

test('parsing one unchanged file makes the exact parse comparison fail', t => {
  const cwd = checkout(t);
  const { result, receipt } = parseControl(t, parserDist(t, true), cwd);
  assert.equal(result.status, 0, result.stderr);
  const control = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.deepEqual([control.path, control.code, control.check], ['unchanged.ts', 'PARSED_FILES', 'acceptance.parse-trace']);
  // A parser that records nothing cannot show the comparison failing.
  assert.notEqual(parseControl(t, parserDist(t, false), cwd).result.status, 0);
  // A changed file is not an unchanged-file control.
  writeFileSync(join(cwd, 'unchanged.ts'), 'export const unchanged = 2;\n');
  assert.notEqual(parseControl(t, parserDist(t, true), cwd).result.status, 0);
  assert.equal(statSync(join(cwd, 'unchanged.ts')).isFile(), true);
});
