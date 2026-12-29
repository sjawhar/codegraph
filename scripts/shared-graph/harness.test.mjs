import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { run } from './command.mjs';
import { fileDifferences, fullScenario } from './fixtures.mjs';
import { parsePaths } from './parse-trace.mjs';
import * as performanceChecks from './performance.mjs';
import { checkExtraWrite, processIOMeasurement, requireWriteLimit } from './process-io.mjs';
import { checkOrigins } from './rows.mjs';

test('its origin oracle detects an absent base parent without correlated scans', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE baseNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE overlayNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE main.files(path TEXT PRIMARY KEY);
      CREATE TABLE main.edges(source TEXT,target TEXT);
      CREATE TABLE main.unresolved_refs(from_node_id TEXT,file_path TEXT);
      CREATE TEMP VIEW files AS SELECT * FROM main.files;
      CREATE TEMP VIEW edges AS SELECT * FROM main.edges;
      CREATE TEMP VIEW unresolved_refs AS SELECT * FROM main.unresolved_refs;
      CREATE TEMP VIEW nodes AS SELECT * FROM baseNodes UNION ALL SELECT * FROM overlayNodes;
      INSERT INTO main.files VALUES ('base.ts'), ('overlay.ts');
      INSERT INTO baseNodes VALUES ('a','base.ts');
      INSERT INTO overlayNodes VALUES ('b','overlay.ts');
      INSERT INTO main.edges VALUES ('b','a');
      INSERT INTO main.unresolved_refs VALUES ('b','overlay.ts');
    `);
    const plans = [];
    checkOrigins({ prepare(sql) {
      plans.push(...db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
      return db.prepare(sql);
    } }, 'temp', 'origin control');
    db.exec("UPDATE main.edges SET target = 'absent'");
    assert.throws(() => checkOrigins(db, 'temp', 'origin control'), /edges.target has an invisible nodes origin/);
    assert(plans.length > 0);
    assert.deepEqual(plans.filter(line => line.includes('CORRELATED')), []);
  } finally { db.close(); }
});

test('sealed base group census distinguishes missing, empty, and reusable proof', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /UNKNOWN: sealed raw reference population/);
    db.exec(`CREATE TABLE raw_reference_file_counts (population INTEGER);
      INSERT INTO raw_reference_file_counts VALUES (3), (7);`);
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: null, groupReferences: null });
    db.exec('CREATE TABLE reference_group (population INTEGER)');
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: 0, groupReferences: 0 });
    db.exec('INSERT INTO reference_group VALUES (2), (3)');
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: 2, groupReferences: 5 });
    db.exec('INSERT INTO reference_group VALUES (6)');
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /sealed group population exceeds raw/);
  } finally { db.close(); }
});
const commandModule = new URL('./command.mjs', import.meta.url).href;

test('diagnostic base progress reaches the job log and ordinary reads retain stderr', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { run } from ${JSON.stringify(commandModule)};
    const args = ['-e', 'process.stderr.write("live progress\\\\n"); process.stdout.write("finished")'];
    const captured = run(process.execPath, args, {});
    const live = run(process.execPath, args, {}, { liveStderr: true });
    console.log(JSON.stringify([captured.stderr.toString(), live.stderr.toString(), live.stdout.toString()]));
  `], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, 'live progress\n');
  assert.deepEqual(JSON.parse(run.stdout), ['live progress\n', '', 'finished']);
});
const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));

test('full acceptance refuses to report success without a private scenario', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /UNKNOWN: full acceptance requires --scenario/);
});

test('update chain requires fixed samples before opening a bundle or checkout', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--part', 'update-chain', '--cli', '/not-opened'],
    { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /UNKNOWN: update-chain requires --scenario/);
});

test('full combined acceptance without delegated I/O points to the two runnable modes', () => {
  const result = spawnSync(process.execPath, [harness, '--cli', '/not-opened', '--fixture', 'full',
    '--repo', '/not-opened', '--from', '1'.repeat(40), '--to', '2'.repeat(40),
    '--scenario', '/not-opened', '--stock-cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /combined full acceptance requires --cgroup-parent.*--part graph.*--part init --control/);
});

for (const prefix of ['', 'expected.ts\n']) {
  test(`c-r3 rejects ${prefix ? 'a whole-record prefix' : 'an unqualified empty parser trace'}`, t => {
    const scratch = mkdtempSync(join(tmpdir(), 'codegraph-parse-trace-'));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    writeFileSync(join(scratch, 'expected.ts'), 'export const expected = true;\n');
    const trace = join(scratch, 'init.parse');
    writeFileSync(trace, prefix);
    assert.throws(() => parsePaths(trace, scratch), /UNKNOWN: incomplete parser trace/);
  });
}

test('c-r3 verifies ordered UTF-8 parser records and an attested empty trace', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'codegraph-parse-footer-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const trace = join(scratch, 'init.parse');
  const expected = 'café.ts';
  const unexpected = 'other.ts';
  const substituted = 'othar.ts';
  writeFileSync(join(scratch, expected), '');
  writeFileSync(join(scratch, unexpected), '');
  writeFileSync(join(scratch, substituted), '');
  const footerFor = (records) => `\0codegraph-parse-complete ${Buffer.byteLength(records)} ${createHash('sha256').update(records).digest('hex')}\n`;
  writeFileSync(trace, footerFor(''));
  assert.deepEqual(parsePaths(trace, scratch), []);

  const records = `${expected}\n${unexpected}\n`;
  const footer = footerFor(records);
  writeFileSync(trace, records + footer);
  assert.deepEqual(parsePaths(trace, scratch), [join(scratch, expected), join(scratch, unexpected)]);
  writeFileSync(trace, `${expected}\n${substituted}\n` + footer);
  assert.throws(() => parsePaths(trace, scratch), /UNKNOWN: parser trace SHA-256 mismatch/);
  writeFileSync(trace, `${unexpected}\n${expected}\n` + footer);
  assert.throws(() => parsePaths(trace, scratch), /UNKNOWN: parser trace SHA-256 mismatch/);
  writeFileSync(trace, `${expected}\n` + footer);
  assert.throws(() => parsePaths(trace, scratch), /UNKNOWN: incomplete parser trace .*expected .* record bytes, found/);
  writeFileSync(trace, records + footer.slice(0, -1));
  assert.throws(() => parsePaths(trace, scratch), /UNKNOWN: incomplete parser trace/);
  writeFileSync(trace, records + footer + `${unexpected}\n`);
  assert.throws(() => parsePaths(trace, scratch), /UNKNOWN: incomplete parser trace/);

  writeFileSync(join(scratch, '\ufffd.ts'), '');
  const malformed = Buffer.from([0xf0, 0x90, 0x80, 0x2e, 0x74, 0x73, 0x0a]);
  writeFileSync(trace, Buffer.concat([malformed, Buffer.from(footerFor(malformed))]));
  assert.throws(() => parsePaths(trace, scratch), /UNKNOWN: invalid parser trace text/);
});

function processIOFixture(t) {
  const scratch = mkdtempSync(join(tmpdir(), 'codegraph-process-io-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const tmp = join(scratch, 'tmp');
  mkdirSync(tmp);
  const target = { cwd: scratch, env: { PATH: process.env.PATH, TMPDIR: tmp } };
  return { scratch, tmp, target, meter: processIOMeasurement(scratch, run) };
}

function wrapStrace(scratch, target, source) {
  const tracer = execFileSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' }).trim();
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'strace'), `#!/usr/bin/env python3
from pathlib import Path
import subprocess, sys
args = sys.argv[1:]
result = subprocess.run([${JSON.stringify(tracer)}, *args])
if result.returncode == 0:
    log = Path(args[args.index('-o') + 1])
${source}
sys.exit(result.returncode)
`, { mode: 0o700 });
  return { ...target, env: { ...target.env, PATH: `${bin}:${target.env.PATH}` } };
}

test('c-r3 qualifies direct and double-fork writers and refuses the orphan without a subreaper',
  { skip: process.platform !== 'linux' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    meter.qualify(target);
    const receipt = name => JSON.parse(readFileSync(join(scratch, `${name}.process-io.json`), 'utf8'));
    const direct = receipt('known-direct');
    assert.equal(direct.reaped, 0);
    assert(direct.seconds > 0 && direct.wchar >= 100663296);
    const detached = receipt('known-write');
    assert.equal(detached.reaped, 1);
    assert(detached.wchar >= 100663296);
    assert.equal(detached.writer.parent, detached.meter_pid);
    assert(detached.original_group_gone);
    assert.notEqual(detached.writer.session, detached.child_pid);

    const orphan = receipt('known-orphan');
    assert.equal(orphan.measurement, 'UNKNOWN');
    assert(orphan.original_group_gone);
    assert.equal(orphan.reaped, 0);
    assert.notEqual(orphan.writer.parent, orphan.meter_pid);
    assert(orphan.writer.wchar >= 100663296);
    assert(orphan.wchar < 100663296);
  });

test('c-r3 reports UNKNOWN when a detached descendant fails', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const writer = `
import os, time
if os.fork() == 0:
    os.setsid()
    os._exit(3)
survivor = os.fork()
if survivor == 0:
    os.setsid()
    os.close(1)
    os.close(2)
    time.sleep(120)
    os._exit(0)
with open('survivor.pid', 'w') as receipt:
    receipt.write(str(survivor))
`;
  assert.throws(() => meter.measure('failed-descendant', 'python3', ['-I', '-c', writer], target),
    /UNKNOWN: c-r3 process I\/O meter failed: UNKNOWN: .*an adopted init descendant failed/);
  assert.equal(statSync(join(scratch, 'failed-descendant.process-io.json'), { throwIfNoEntry: false }), undefined);
  const survivor = Number(readFileSync(join(scratch, 'survivor.pid'), 'utf8'));
  assert(Number.isSafeInteger(survivor) && survivor > 1);
  assert.throws(() => process.kill(survivor, 0), { code: 'ESRCH' });
});

for (const disposition of ['SIG_IGN', 'SA_NOCLDWAIT']) {
  test(`c-r3 refuses ${disposition} after a surviving parent auto-reaps its 65 MiB writer`,
    { skip: process.platform !== 'linux' }, t => {
      const { scratch, target, meter } = processIOFixture(t);
      const writer = `
import ctypes, os, signal, sys, time
from pathlib import Path
disposition, label = sys.argv[1:]
if disposition == 'SIG_IGN':
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
elif disposition == 'SA_NOCLDWAIT':
    class Sigaction(ctypes.Structure):
        _fields_ = [('handler', ctypes.c_void_p), ('mask', ctypes.c_ulong * (128 // ctypes.sizeof(ctypes.c_ulong))),
                    ('flags', ctypes.c_int), ('restorer', ctypes.c_void_p)]
    action = Sigaction(flags=2)  # Linux SA_NOCLDWAIT with the default handler.
    assert ctypes.CDLL(None).sigaction(signal.SIGCHLD, ctypes.byref(action), None) == 0
signal.alarm(10)
pid = os.fork()
if pid == 0:
    block = b'w' * (1024 * 1024)
    with open(f'{label}.bin', 'xb', buffering=0) as out:
        for _ in range(65):
            assert out.write(block) == len(block)
    os._exit(0)
if disposition == 'wait':
    assert os.waitpid(pid, 0) == (pid, 0)
else:
    child = Path(f'/proc/{pid}')
    while child.exists():
        time.sleep(0.01)
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass
    else:
        raise AssertionError('the writer was still waitable')
Path(f'{label}.reaped').write_text(f'{os.getpid():010d} {pid:010d}\\n')
`;
      const args = ['-I', '-c', writer];
      const waited = meter.measure('parent-waits', 'python3', [...args, 'wait', 'waited'], target);
      let failure;
      try {
        meter.measure('auto-reaped', 'python3', [...args, disposition, 'skipped'], target);
      } catch (error) {
        failure = error;
      }
      const receipt = JSON.parse(readFileSync(join(scratch, 'auto-reaped.process-io.json'), 'utf8'));
      const [parent, child] = readFileSync(join(scratch, 'skipped.reaped'), 'utf8').trim().split(' ').map(Number);
      assert.equal(parent, receipt.child_pid);
      assert.notEqual(parent, child);
      assert.equal(receipt.status, 0);
      assert.equal(receipt.reaped, 0);
      assert.equal(statSync(join(scratch, 'skipped.bin')).size, 68_157_440);
      assert.match(readFileSync(join(scratch, 'auto-reaped.strace'), 'utf8'),
        new RegExp(`^\\s*${child}\\s+\\+\\+\\+ exited with 0 \\+\\+\\+$`, 'm'));
      assert.equal(waited.wchar - BigInt(receipt.wchar), 68_157_440n);
      assert.match(failure?.message ?? 'measurement succeeded', /UNKNOWN: .*auto-reaping SIGCHLD/);
      assert.equal(receipt.measurement, 'UNKNOWN');
    });
}

test('c-r3 meter restores default SIGCHLD inherited from its launcher', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target } = processIOFixture(t);
  const helper = fileURLToPath(new URL('./process-io.py', import.meta.url));
  const receipt = join(scratch, 'inherited-ignore.json');
  const launcher = `
import os, signal, sys
signal.signal(signal.SIGCHLD, signal.SIG_IGN)
os.execv(sys.executable, [sys.executable, '-I', *sys.argv[1:]])
`;
  run('python3', ['-I', '-c', launcher, helper, 'meter', receipt, 'python3', '-I', '-c',
    'import os; os.write(1, b"still measured\\n"); os._exit(7)'], target);
  const report = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(report.status, 7);
  assert.equal(report.wchar, 15);
});

test('c-r3 rejects a measured 65 MiB extra-write fault and accepts the clean init', { skip: process.platform !== 'linux' }, t => {
  const { scratch, tmp, target, meter } = processIOFixture(t);
  const entry = join(scratch, 'codegraph.cjs');
  writeFileSync(entry, 'if (process.argv[2] !== "init") process.exit(3);\n');
  const init = (options, label) => meter.measure(label, process.execPath, [entry, 'init'], options);
  assert.throws(() => checkExtraWrite(target, `${entry}.unused`,
    (options) => meter.measure('missing-extra-write', process.execPath, [entry, 'init'], options)),
  /UNKNOWN: c-r3 extra-write control did not write 65 MiB/);
  checkExtraWrite(target, entry, init);
  const receipt = JSON.parse(readFileSync(join(scratch, 'sealed-write-control.process-io.json'), 'utf8'));
  assert.equal(statSync(join(tmp, 'extra-write.bin')).size, 68157440);
  assert(receipt.wchar >= 68157440);
  assert.throws(() => requireWriteLimit(BigInt(receipt.wchar)), { name: 'WriteLimitExceeded' });
  requireWriteLimit(init(target, 'clean-init').writes);
});

for (const upgrade of [false, true]) {
  test(`c-r3 refuses an extra writable file mapping ${upgrade ? 'after mprotect' : 'at mmap'}`,
    { skip: process.platform !== 'linux' }, t => {
      const { scratch, target, meter } = processIOFixture(t);
      const mapped = join(scratch, 'unexpected.db');
      writeFileSync(mapped, Buffer.alloc(4096));
      const writer = `
import ctypes, mmap, os, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.mmap.restype = ctypes.c_void_p
libc.mmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long)
libc.mprotect.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int)
with open(sys.argv[1], 'r+b') as f:
    upgrade = sys.argv[2] == 'true'
    prot = mmap.PROT_READ | mmap.PROT_WRITE
    addr = libc.mmap(None, 4096, mmap.PROT_READ if upgrade else prot, mmap.MAP_SHARED, f.fileno(), 0)
    assert addr != ctypes.c_void_p(-1).value
    if upgrade:
        assert libc.mprotect(addr, 4096, prot) == 0
    ctypes.c_ubyte.from_address(addr).value = 42
    os.fsync(f.fileno())
`;
      assert.throws(() => meter.measure('unexpected-map', 'python3', ['-I', '-c', writer, mapped, String(upgrade)], target),
        /UNKNOWN: .*unclassified writable shared file mapping/);
      assert.equal(readFileSync(mapped)[0], 42);
    });
}

for (const moved of [false, true]) {
  test(`c-r3 ${moved ? 'refuses a moved writable mapping' : 'accepts a failed mremap of a read-only mapping'}`,
    { skip: process.platform !== 'linux' }, t => {
      const { scratch, target, meter } = processIOFixture(t);
      const state = join(scratch, '.codegraph');
      mkdirSync(state);
      const shm = join(state, 'codegraph.db-shm');
      writeFileSync(shm, Buffer.alloc(32768));
      const writer = `
import ctypes, errno, mmap, os, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.mmap.restype = libc.mremap.restype = ctypes.c_void_p
libc.mmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long)
libc.mremap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, ctypes.c_int)
failed = ctypes.c_void_p(-1).value
moved = sys.argv[2] == 'true'
with open(sys.argv[1], 'r+b') as f:
    prot = mmap.PROT_READ | (mmap.PROT_WRITE if moved else 0)
    addr = libc.mmap(None, 32768, prot, mmap.MAP_SHARED, f.fileno(), 0)
    assert addr != failed
    if moved:
        dest = libc.mmap(None, 32768, 0, mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS, -1, 0)
        assert dest != failed and dest != addr
        # MREMAP_MAYMOVE | MREMAP_FIXED replaces only our own reserved range.
        assert libc.mremap(addr, 32768, 32768, 3, ctypes.c_void_p(dest)) == dest
        ctypes.c_ubyte.from_address(dest).value = 42
    else:
        assert libc.mremap(addr, 32768, 0, 0) == failed
        assert ctypes.get_errno() == errno.EINVAL
`;
      const measure = () => meter.measure('remap', 'python3', ['-I', '-c', writer, shm, String(moved)], target);
      if (moved) {
        assert.throws(measure, /UNKNOWN: .*mremap overlapping a shared file mapping/);
        assert.equal(readFileSync(shm)[0], 42);
      } else {
        const result = measure();
        assert.match(readFileSync(join(scratch, 'remap.strace'), 'utf8'), /mremap\(.*\)\s+= -1 EINVAL/);
        assert.equal(result.writes, result.wchar);
      }
    });
}

test('c-r3 refuses a writable mmap2 replacement before a fixed remap',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    const mapped = join(scratch, 'unexpected.db');
    writeFileSync(mapped, Buffer.alloc(4096));
    const writer = `
import ctypes, mmap, sys
libc = ctypes.CDLL(None)
libc.mmap.restype = libc.mremap.restype = ctypes.c_void_p
libc.mmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long)
libc.mremap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, ctypes.c_int, ctypes.c_void_p)

# x86-64 function (address, fd) calling i386 mmap2 through int 0x80.
# Keep the mapping below 2 GiB so the compatibility address fits in ebx.
code = mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC)
code.write(bytes.fromhex(
    '53 55 89fb 89f7 '  # save rbx/rbp; ebx = address; edi = fd
    'b900100000 ba03000000 be11000000 31ed '  # length, PROT_READ|PROT_WRITE, MAP_SHARED|MAP_FIXED, offset
    'b8c0000000 cd80 5d 5b c3'  # mmap2, restore registers, return
))
compat_mmap = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int, ctypes.c_int)(ctypes.addressof(ctypes.c_char.from_buffer(code)))
failed = ctypes.c_void_p(-1).value
with open(sys.argv[1], 'r+b') as f:
    addr = libc.mmap(None, 4096, mmap.PROT_READ, mmap.MAP_SHARED | 0x40, f.fileno(), 0)  # MAP_32BIT
    assert addr != failed and 0 < addr < 2**31
    if sys.argv[2] == 'compat':
        assert compat_mmap(addr, f.fileno()) == addr
    dest = libc.mmap(None, 4096, 0, mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS, -1, 0)
    assert dest != failed and dest != addr
    assert libc.mremap(addr, 4096, 4096, 3, dest) == dest  # MREMAP_MAYMOVE | MREMAP_FIXED
`;
    const measure = mode => meter.measure(mode, 'python3', ['-I', '-c', writer, mapped, mode], target);
    const native = measure('native');
    assert.equal(native.writes, native.wchar);
    let failure;
    try {
      measure('compat');
    } catch (error) {
      failure = error;
    }
    const receipt = JSON.parse(readFileSync(join(scratch, 'compat.process-io.json'), 'utf8'));
    assert.equal(receipt.status, 0, 'compatibility mmap2 and fixed remap must both succeed in the tracee');
    const trace = readFileSync(join(scratch, 'compat.strace'), 'utf8');
    assert.match(trace, /mremap\(.*MREMAP_FIXED.*\)\s+= 0x/);
    assert.match(failure?.message ?? `measurement succeeded with ${receipt.mapping_allowance} mapping bytes`,
      /UNKNOWN: .*strace saw a syscall personality change; compatibility calls are not accounted for/);
    assert.match(trace, /\[ Process PID=\d+ runs in 32 bit mode\. \]/);
    assert.equal(receipt.measurement, 'UNKNOWN');
  });

test('c-r3 refuses a trace with no syscall personality evidence',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    const withoutPersonality = wrapStrace(scratch, target, `
    log.write_text(''.join(line for line in log.read_text().splitlines(keepends=True) if ' runs in ' not in line))
`);
    const args = ['-I', '-c', 'pass'];
    assert.equal(meter.measure('personality-control', 'python3', args, target).status, 0);
    assert.throws(() => meter.measure('missing-personality', 'python3', args, withoutPersonality),
      /UNKNOWN: .*strace did not prove syscall personality coverage/);
    const receipt = JSON.parse(readFileSync(join(scratch, 'missing-personality.process-io.json'), 'utf8'));
    assert.equal(receipt.status, 0);
    assert.equal(receipt.measurement, 'UNKNOWN');
  });

test('c-r3 refuses a personality qualification recorded after the fork began',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    const latePersonality = wrapStrace(scratch, target, `
    lines = log.read_text().splitlines(keepends=True)
    notices = [line for line in lines if ' runs in ' in line]
    assert len(notices) == 2
    lines = [line for line in lines if line not in notices]
    parent = notices[0].split()[0]
    calls = ('vfork(', 'clone(', 'clone3(', 'fork(')
    start = next(i for i, line in enumerate(lines) if line.split(maxsplit=1)[0] == parent
                 and line.split(maxsplit=1)[1].startswith(calls)
                 and ('<unfinished ...>' in line or line.split()[-1].isdecimal()))
    call = lines[start].split(maxsplit=1)[1].split('(')[0]
    if '<unfinished ...>' in lines[start]:
        end = next(i for i in range(start + 1, len(lines)) if lines[i].split(maxsplit=1)[0] == parent
                   and f'<... {call} resumed>' in lines[i])
        lines[end:end] = notices
    else:
        # Preserve the same entry and successful result if strace printed them together.
        entry, _, result = lines[start].rpartition(')')
        lines[start:start+1] = [entry + ' <unfinished ...>\\n', *notices,
                               f'{parent} <... {call} resumed>) {result.lstrip()}']
    log.write_text(''.join(lines))
`);
    assert.throws(() => meter.measure('late-personality', 'python3', ['-I', '-c', 'pass'], latePersonality),
      /UNKNOWN: .*strace did not prove syscall personality coverage before the first fork/);
    const receipt = JSON.parse(readFileSync(join(scratch, 'late-personality.process-io.json'), 'utf8'));
    assert.equal(receipt.status, 0);
    assert.equal(receipt.measurement, 'UNKNOWN');
  });

test('c-r3 measures SQLite growth with the production mmap window', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const state = join(scratch, '.codegraph');
  mkdirSync(state);
  const writer = `
    const assert = require('node:assert/strict');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA mmap_size = 268435456; CREATE TABLE samples (content)');
    assert.equal(db.prepare('PRAGMA mmap_size').get().mmap_size, 268435456);
    const insert = db.prepare('INSERT INTO samples VALUES (?)');
    for (const rows of [1000, 2000]) {
      db.exec('BEGIN');
      for (let i = 0; i < 1000; i++) insert.run('x'.repeat(200));
      db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
      assert.equal(db.prepare('SELECT count(*) AS rows FROM samples').get().rows, rows);
    }
    db.close();
  `;
  const result = meter.measure('sqlite-growth', process.execPath, ['-e', writer, join(state, 'codegraph.db')], target);
  const pending = new Map();
  const calls = [];
  for (const [, pid, event] of readFileSync(join(scratch, 'sqlite-growth.strace'), 'utf8').matchAll(/^(\d+)\s+(.+)$/gm)) {
    const unfinished = /^(mmap|mremap)\(.*(?= <unfinished \.\.\.>$)/.exec(event);
    const resumed = /^<\.\.\. (mmap|mremap) resumed>(.*)$/.exec(event);
    if (unfinished) pending.set(pid, unfinished[0]);
    else if (resumed) {
      calls.push(pending.get(pid) + resumed[2]);
      pending.delete(pid);
    } else calls.push(event);
  }
  const trace = calls.join('\n');
  const maps = trace.matchAll(/mmap\(NULL, (\d+), PROT_READ, MAP_SHARED, \d+<[^>\n]+\/codegraph\.db>, 0\)\s+= (0x[\da-f]+)/g);
  const remapped = [...maps].some(([, length, address]) => {
    const move = new RegExp(`mremap\\(${address}, ${length}, (\\d+), MREMAP_MAYMOVE\\)\\s+= 0x[\\da-f]+`).exec(trace);
    return move && Number(move[1]) > Number(length);
  });
  assert(remapped, 'SQLite must successfully grow its read-only database mapping');
  assert.equal(result.writes, result.wchar + 32768n);
});

for (const [mode, text] of [
  ['remap', 'at the new address of a read-only shared mapping'],
  ['fork', 'in a fork after the parent unmaps the inherited range'],
  ['thread', 'from a thread sharing the mapping'],
]) {
  test(`c-r3 refuses a writable upgrade ${text}`, { skip: process.platform !== 'linux' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    const mapped = join(scratch, 'unexpected.db');
    writeFileSync(mapped, Buffer.alloc(4096));
    const writer = `
import ctypes, mmap, os, sys, threading
libc = ctypes.CDLL(None, use_errno=True)
libc.mmap.restype = libc.mremap.restype = ctypes.c_void_p
libc.mmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long)
libc.mremap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, ctypes.c_int, ctypes.c_void_p)
libc.mprotect.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int)
libc.munmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t)
failed = ctypes.c_void_p(-1).value

def dirty(addr):
    assert libc.mprotect(addr, 4096, mmap.PROT_READ | mmap.PROT_WRITE) == 0
    ctypes.c_ubyte.from_address(addr).value = 42

with open(sys.argv[1], 'r+b') as f:
    addr = libc.mmap(None, 4096, mmap.PROT_READ, mmap.MAP_SHARED, f.fileno(), 0)
    assert addr != failed
    mode = sys.argv[2]
    if mode == 'remap':
        dest = libc.mmap(None, 4096, 0, mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS, -1, 0)
        assert dest != failed and dest != addr
        assert libc.mremap(addr, 4096, 4096, 3, dest) == dest
        dirty(dest)
    elif mode == 'fork':
        read_gate, write_gate = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(write_gate)
            assert os.read(read_gate, 1) == b'g'
            dirty(addr)
            os._exit(0)
        os.close(read_gate)
        assert libc.munmap(addr, 4096) == 0
        assert os.write(write_gate, b'g') == 1
        assert os.waitpid(child, 0)[1] == 0
    else:
        worker = threading.Thread(target=dirty, args=(addr,))
        worker.start()
        worker.join()
`;
    assert.throws(() => meter.measure(`${mode}-upgrade`, 'python3', ['-I', '-c', writer, mapped, mode], target),
      /UNKNOWN: .*unclassified writable shared file mapping/);
    assert.equal(readFileSync(mapped)[0], 42);
  });
}

for (const [restore, behavior] of [
  [false, 'accepts write access that remained enabled on an adjacent page'],
  [true, 'refuses restoring write access to a downgraded page'],
]) {
  test(`c-r3 ${behavior}`, { skip: process.platform !== 'linux' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    const state = join(scratch, '.codegraph');
    mkdirSync(state);
    const shm = join(state, 'codegraph.db-shm');
    writeFileSync(shm, Buffer.alloc(32768));
    const writer = `
import ctypes, mmap, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.mprotect.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int)
with open(sys.argv[1], 'r+b') as f:
    with mmap.mmap(f.fileno(), 32768, flags=mmap.MAP_SHARED) as mapping:
        start = ctypes.addressof(ctypes.c_ubyte.from_buffer(mapping))
        assert libc.mprotect(start, mmap.PAGESIZE, mmap.PROT_READ) == 0
        offset = 0 if sys.argv[2] == 'true' else mmap.PAGESIZE
        assert libc.mprotect(start + offset, mmap.PAGESIZE, mmap.PROT_READ | mmap.PROT_WRITE) == 0
        mapping[offset] = 42
        print(offset)
`;
    const measure = () => meter.measure('partial-downgrade', 'python3', ['-I', '-c', writer, shm, String(restore)], target);
    if (restore) {
      assert.throws(measure, /UNKNOWN: .*unclassified writable shared file mapping/);
      assert.equal(readFileSync(shm)[0], 42);
    } else {
      const result = measure();
      assert.equal(result.writes, result.wchar + 32768n);
      const offset = Number(result.stdout.toString().trim());
      assert(offset > 0 && offset < 32768);
      assert.equal(readFileSync(shm)[offset], 42);
    }
  });
}

for (const [mode, behavior] of [
  ['whole', 'allows a read-only remap after downgrading its writable neighbor'],
  ['subrange', 'allows a read-only subrange to grow after its neighbor loses access'],
  ['replace', 'refuses a read-only remap over a live shared range outside its source'],
  ['upgrade', 'refuses write access to a shared range left behind by a read-only remap'],
]) {
  test(`c-r3 ${behavior}`, { skip: process.platform !== 'linux' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    const state = join(scratch, '.codegraph');
    mkdirSync(state);
    const shm = join(state, 'codegraph.db-shm');
    const database = join(state, 'codegraph.db');
    writeFileSync(shm, Buffer.alloc(32768));
    writeFileSync(database, Buffer.alloc(3 * 32768, 42));
    const writer = `
import ctypes, mmap, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.mmap.restype = libc.mremap.restype = ctypes.c_void_p
libc.mmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long)
libc.munmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t)
libc.mprotect.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int)
libc.mremap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, ctypes.c_int)
failed = ctypes.c_void_p(-1).value
page, shm_size = mmap.PAGESIZE, 32768
shared_fixed = mmap.MAP_SHARED | 0x10
mode = sys.argv[3]
with open(sys.argv[1], 'r+b') as shm, open(sys.argv[2], 'r+b') as db:
    start = libc.mmap(None, shm_size + 3 * page, 0, mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS, -1, 0)
    assert start != failed
    addr = start + shm_size
    assert libc.mmap(start, shm_size, mmap.PROT_READ | mmap.PROT_WRITE, shared_fixed, shm.fileno(), 0) == start
    assert libc.mmap(addr, 2 * page, mmap.PROT_READ, shared_fixed, db.fileno(), 0) == addr
    assert libc.mprotect(addr - page, 2 * page, mmap.PROT_READ if mode == 'whole' else 0) == 0
    assert libc.munmap(addr + 2 * page, page) == 0
    if mode == 'replace':
        # MREMAP_MAYMOVE | MREMAP_FIXED overwrites the first page with the second.
        assert libc.mremap(addr + page, page, page, 3, ctypes.c_void_p(addr)) == addr
    else:
        src, size = (addr, 2 * page) if mode == 'whole' else (addr + page, page)
        grown = libc.mremap(src, size, size + page, 1)
        assert grown != failed
        assert ctypes.c_ubyte.from_address(grown + size).value == 42
        if mode == 'upgrade':
            assert libc.mprotect(addr, page, mmap.PROT_READ | mmap.PROT_WRITE) == 0
            ctypes.c_ubyte.from_address(addr).value = 24
`;
    const measure = () => meter.measure('neighbor-downgrade', 'python3', ['-I', '-c', writer, shm, database, mode], target);
    if (mode === 'replace') {
      assert.throws(measure, /UNKNOWN: .*mremap replacing a live shared file mapping/);
    } else if (mode === 'upgrade') {
      assert.throws(measure, /UNKNOWN: .*unclassified writable shared file mapping/);
      assert.equal(readFileSync(database)[0], 24);
    } else {
      const result = measure();
      assert.equal(result.writes, result.wchar + 32768n);
    }
  });
}

test('c-r3 ignores a writable upgrade after a shared file range is unmapped and reused',
  { skip: process.platform !== 'linux' }, t => {
    const { scratch, target, meter } = processIOFixture(t);
    const mapped = join(scratch, 'read-only.db');
    writeFileSync(mapped, Buffer.alloc(4096));
    const writer = `
import ctypes, mmap, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.mmap.restype = ctypes.c_void_p
libc.mmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long)
libc.munmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t)
libc.mprotect.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int)
with open(sys.argv[1], 'r+b') as f:
    addr = libc.mmap(None, 4096, mmap.PROT_READ, mmap.MAP_SHARED, f.fileno(), 0)
    assert addr != ctypes.c_void_p(-1).value
    assert libc.munmap(addr, 4096) == 0
    # MAP_FIXED_NOREPLACE can succeed here only after the old range is unmapped.
    flags = mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS | 0x100000
    assert libc.mmap(addr, 4096, mmap.PROT_READ, flags, -1, 0) == addr
    assert libc.mprotect(addr, 4096, mmap.PROT_READ | mmap.PROT_WRITE) == 0
    ctypes.c_ubyte.from_address(addr).value = 42
`;
    const result = meter.measure('unmapped-reuse', 'python3', ['-I', '-c', writer, mapped], target);
    assert.equal(result.writes, result.wchar);
    assert.equal(readFileSync(mapped)[0], 0);
  });

test('c-r3 charges every SQLite WAL shared-memory mapping', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const state = join(scratch, '.codegraph', '.overlay-abc123');
  mkdirSync(state, { recursive: true });
  const writer = `
    const { DatabaseSync } = require('node:sqlite');
    const path = process.argv[1];
    for (let i = 0; i < 2; i++) {
      const db = new DatabaseSync(path);
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS samples (n); INSERT INTO samples VALUES (1)');
      db.close();
    }
  `;
  const result = meter.measure('sqlite-maps', process.execPath, ['-e', writer, join(state, 'overlay.db')], target);
  const receipt = JSON.parse(readFileSync(join(scratch, 'sqlite-maps.process-io.json'), 'utf8'));
  assert.equal(receipt.mapping_allowance, 65536);
  assert.equal(result.writes, BigInt(receipt.wchar) + 65536n);
  assert(Number.isSafeInteger(receipt.write_bytes));
  assert.equal(statSync(join(scratch, 'sqlite-maps.strace')).mode & 0o777, 0o600);
});

test('c-r3 refuses when only the mapping allowance puts the write total over 64 MiB', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const state = join(scratch, '.codegraph');
  mkdirSync(state);
  const shm = join(state, 'codegraph.db-shm');
  writeFileSync(shm, Buffer.alloc(32768));
  const writer = `
import mmap, sys
with open(sys.argv[1], 'r+b') as f:
    m = mmap.mmap(f.fileno(), 32768, flags=mmap.MAP_SHARED)
    m[0] = 42
    m.flush()
    m.close()
with open('/dev/null', 'wb', buffering=0) as sink:
    for _ in range(63):
        sink.write(bytes(1024 * 1024))
    sink.write(bytes(1024 * 1024 - 16384))
`;
  const result = meter.measure('shm-bound', 'python3', ['-I', '-c', writer, shm], target);
  requireWriteLimit(result.wchar);
  assert.throws(() => requireWriteLimit(result.writes), { name: 'WriteLimitExceeded' });
});

test('c-r3 allows writable anonymous shared mappings', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const writer = 'import mmap; m = mmap.mmap(-1, 4096, flags=mmap.MAP_SHARED); m[0] = 42; m.close()';
  const result = meter.measure('anonymous-map', 'python3', ['-I', '-c', writer], target);
  const receipt = JSON.parse(readFileSync(join(scratch, 'anonymous-map.process-io.json'), 'utf8'));
  assert.equal(receipt.mapping_allowance, 0);
  assert.equal(result.writes, BigInt(receipt.wchar));
});

test('c-r3 requires strace before running the measured command', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const python = execFileSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  symlinkSync(python, join(bin, 'python3'));
  const marker = join(scratch, 'measured');
  assert.throws(() => meter.measure('missing-tracer', python, ['-I', '-c', `open(${JSON.stringify(marker)}, 'x')`],
    { ...target, env: { ...target.env, PATH: bin } }), /UNKNOWN: .*strace/);
  assert.equal(statSync(marker, { throwIfNoEntry: false }), undefined);
});

test('c-r3 refuses a syscall trace missing the meter exit record', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const wrapped = wrapStrace(scratch, target, `
    lines = log.read_text().splitlines(keepends=True)
    meter_exit = max(i for i, line in enumerate(lines) if line.endswith('+++ exited with 0 +++\\n'))
    del lines[meter_exit]
    log.write_text(''.join(lines))
`);
  assert.throws(() => meter.measure('missing-exit', 'python3', ['-I', '-c', 'print("measured")'], wrapped),
    /UNKNOWN: .*strace did not cover the meter/);
  const receipt = JSON.parse(readFileSync(join(scratch, 'missing-exit.process-io.json'), 'utf8'));
  assert.equal(receipt.measurement, 'UNKNOWN');
  assert(receipt.wchar >= 9);
});

test('c-r3 reconciles a syscall without a return when the tracee exits', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const wrapped = wrapStrace(scratch, target, `
    lines = log.read_text().splitlines(keepends=True)
    exits = [i for i, line in enumerate(lines) if line.endswith('+++ killed by SIGKILL +++\\n')]
    assert len(exits) == 1
    i = exits[0]
    pid = lines[i].split()[0]
    # strace prints a bare "?" if the task dies before a syscall return.
    # It never increments its completed-syscall count for this event.
    lines.insert(i, f'{pid} munmap(0x10000, 4096) = ?\\n')
    log.write_text(''.join(lines))
`);
  const command = ['-I', '-c', `
import os, signal
child = os.fork()
if child == 0:
    os.kill(os.getpid(), signal.SIGKILL)
assert os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]) == -signal.SIGKILL
`];
  const result = meter.measure('cancelled-syscall', 'python3', command, wrapped);
  assert.equal(result.writes, result.wchar);
});

test('c-r3 refuses a silently omitted SQLite shared-memory mapping', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const state = join(scratch, '.codegraph');
  mkdirSync(state);
  const shm = join(state, 'codegraph.db-shm');
  writeFileSync(shm, Buffer.alloc(32768));
  const command = ['-I', '-c', `
import mmap, sys
with open(sys.argv[1], 'r+b') as f:
    with mmap.mmap(f.fileno(), 32768, flags=mmap.MAP_SHARED) as mapping:
        mapping[0] += 1
`, shm];
  const intact = meter.measure('intact-mapping', 'python3', command, target);
  assert.equal(intact.writes - intact.wchar, 32768n);

  const wrapped = wrapStrace(scratch, target, `
    lines = log.read_text().splitlines(keepends=True)
    lost = [i for i, line in enumerate(lines) if 'mmap(NULL, 32768, PROT_READ|PROT_WRITE, MAP_SHARED,' in line
            and '/codegraph.db-shm>' in line and ' = 0x' in line]
    assert len(lost) == 1
    del lines[lost[0]]
    log.write_text(''.join(lines))
`);
  assert.throws(() => meter.measure('omitted-mapping', 'python3', command, wrapped),
    /UNKNOWN: .*strace syscall census does not match trace records/);
  assert.equal(statSync(join(scratch, 'omitted-mapping.strace.stderr')).size, 0);
  const receipt = JSON.parse(readFileSync(join(scratch, 'omitted-mapping.process-io.json'), 'utf8'));
  assert.equal(receipt.status, 0);
  assert.equal(receipt.measurement, 'UNKNOWN');
  assert.equal(readFileSync(shm)[0], 2);
});

test('c-r3 refuses a tracer output error when a writable mmap record is missing', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target, meter } = processIOFixture(t);
  const mapped = join(scratch, 'unexpected.db');
  writeFileSync(mapped, Buffer.alloc(4096));
  const wrapped = wrapStrace(scratch, target, `
    lines = log.read_text().splitlines(keepends=True)
    lost = [line for line in lines if 'mmap(' in line and 'PROT_WRITE' in line
            and 'MAP_SHARED' in line and 'unexpected.db>' in line]
    assert len(lost) == 1 and any(line.endswith('+++ exited with 0 +++\\n') for line in lines)
    log.write_text(''.join(line for line in lines if line != lost[0]))
    print(f'strace: {log}: No space left on device', file=sys.stderr)
`);
  const writer = `
import mmap, sys
with open(sys.argv[1], 'r+b') as f:
    with mmap.mmap(f.fileno(), 4096, flags=mmap.MAP_SHARED) as mapping:
        mapping[0] = 42
sys.stderr.write('real CLI warning\\n')
`;
  assert.throws(() => meter.measure('lost-mapping', 'python3', ['-I', '-c', writer, mapped], wrapped),
    /UNKNOWN: .*strace emitted diagnostics/);
  assert.equal(readFileSync(mapped)[0], 42);
  const receipt = JSON.parse(readFileSync(join(scratch, 'lost-mapping.process-io.json'), 'utf8'));
  assert.equal(receipt.status, 0);
  assert.equal(receipt.measurement, 'UNKNOWN');
  assert.match(readFileSync(join(scratch, 'lost-mapping.strace.stderr'), 'utf8'), /No space left on device/);
  assert.equal(readFileSync(join(scratch, 'lost-mapping.cli.stderr'), 'utf8'), 'real CLI warning\n');
  for (const log of ['lost-mapping.strace.stderr', 'lost-mapping.cli.stderr']) {
    assert.equal(statSync(join(scratch, log)).mode & 0o777, 0o600);
  }
});

test('c-r3 returns CLI stderr and stdout after a successful trace', { skip: process.platform !== 'linux' }, t => {
  const { target, meter } = processIOFixture(t);
  const stderr = 'strace: ordinary CLI text: No space left on device\n';
  const writer = `import sys; sys.stderr.write(${JSON.stringify(stderr)}); print("CLI stdout")`;
  const result = meter.measure('cli-output', 'python3', ['-I', '-c', writer], target);
  assert.equal(result.stderr.toString(), stderr);
  assert.equal(result.stdout.toString(), 'CLI stdout\n');
});

test('c-r3 times out a stuck tracer and reaps its owned process tree', { skip: process.platform !== 'linux' }, t => {
  const { scratch, target } = processIOFixture(t);
  const helper = fileURLToPath(new URL('./process-io.py', import.meta.url));
  const wrapped = wrapStrace(scratch, target, `
    import os, time
    sleepers = [subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(16)'],
                                start_new_session=detached) for detached in (False, True)]
    Path('tracer-pids').write_text(' '.join(str(pid) for pid in [os.getpid(), *(p.pid for p in sleepers)]))
    time.sleep(16)
`);
  const launcher = `
from pathlib import Path
import runpy, sys
helper = runpy.run_path(sys.argv[1])
try:
    sys.exit(helper['trace_measurement'](Path('stuck.json'), Path('stuck.strace'),
             [sys.executable, '-I', '-c', 'print("completed")'], timeout=1))
except helper['UnknownMeasurement'] as exc:
    sys.exit(f'UNKNOWN: {exc}')
`;
  const result = spawnSync('python3', ['-I', '-c', launcher, helper], {
    ...wrapped, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /UNKNOWN: .*strace exceeded the measurement deadline/);
  const receipt = JSON.parse(readFileSync(join(scratch, 'stuck.json'), 'utf8'));
  assert.equal(receipt.status, 0);
  assert.equal(receipt.measurement, 'UNKNOWN');
  const pids = readFileSync(join(scratch, 'tracer-pids'), 'utf8').split(' ').map(Number);
  assert.equal(pids.length, 3);
  for (const pid of pids) {
    assert(Number.isSafeInteger(pid) && pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('the file census detects crossing the parse limit with an identical content hash', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT, size INTEGER);
      INSERT INTO files VALUES ('entry.ts', 'same', 12), ('unchanged.ts', 'also-same', 50);`);
    const prior = [
      { path: 'entry.ts', contentHash: 'same', size: 4_194_305 },
      { path: 'unchanged.ts', contentHash: 'also-same', size: 49 },
    ];
    assert.deepEqual(fileDifferences(prior, db), new Map([['entry.ts', 'M']]));
    db.exec('DELETE FROM files');
    assert.throws(() => fileDifferences(prior, db), { message: /^UNKNOWN: checkout enumerated no indexed files/ });
  } finally {
    db.close();
  }
});

test('cluster jobs stage the inputs used by each base-update check', () => {
  const renderer = fileURLToPath(new URL('./cluster-job.cjs', import.meta.url));
  const head = '1'.repeat(40);
  const annotation = { 'theorem.dev/head': head };
  const label = { 'theorem.dev/omp-session': '00000000-0000-0000-0000-000000000000' };
  const template = {
    kind: 'Job', metadata: { namespace: 'builds', annotations: annotation, labels: label },
    spec: { template: { metadata: { annotations: {}, labels: {} }, spec: {
      volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { resources: { requests: {} } } } } }],
      containers: [{ name: 'build', command: ['/bin/bash', '-c'] }],
    } } },
  };
  for (const mode of ['update-controls', 'update-chain', 'parity']) {
    const rendered = spawnSync(process.execPath, [renderer, 'agent-infra', mode, head, '2'.repeat(64), '10'],
      { input: JSON.stringify(template), encoding: 'utf8' });
    assert.ifError(rendered.error);
    assert.equal(rendered.status, 0, rendered.stderr);
    const job = JSON.parse(rendered.stdout);
    assert.equal(job.metadata.namespace, 'builds');
    const [script] = job.spec.template.spec.containers[0].args;
    assert.match(script, new RegExp(`--part ${mode}(?=\\s)`));
    const repo = script.match(/--repo '([^']+)'/)?.[1];
    const stock = script.match(/--stock-cli \.\/([^/]+)\//)?.[1];
    const historical = script.match(/--legacy-cli \.\/([^/]+)\//)?.[1];
    const [line] = script.split('\n').filter(line => line.startsWith('archives='));
    const staged = new Set([...line.matchAll(/'([^']+)'/g)].map(match => match[1]));
    assert.equal(Boolean(repo), mode !== 'update-controls');
    assert.equal(Boolean(stock), mode === 'parity');
    assert.equal(Boolean(historical), mode === 'parity');
    assert.equal(script.includes(' --scenario ./scenario.json'), Boolean(repo));
    assert.equal(script.includes(' --fixture full '), Boolean(repo));
    const release = script.match(/--cli \.\/([^/]+)\//)?.[1];
    assert(release && staged.has(`${release}.tar.gz`), 'job must stage the archive of the CLI it runs');
    for (const input of [repo, stock, historical].filter(Boolean)) {
      assert(staged.has(`${input}.tgz`), `job uses ${input} without staging its archive`);
    }
    assert.equal([...staged].filter(file => file.endsWith('.git.tgz')).length, repo ? 1 : 0);
    const syntax = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
    assert.ifError(syntax.error);
    assert.equal(syntax.status, 0, syntax.stderr);
  }
});

test('performance mode refuses to substitute the candidate binary for stock', () => {
  const run = spawnSync(process.execPath, [harness, '--performance', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /UNKNOWN: performance requires --stock-cli/);
});

test('a witnessed timing has to observe nonzero reuse on the measured sync', () => {
  const phase = { phase: 'reference-replay', reused: 8, invalidated: 1, resolved: 3 };
  assert.throws(() => performanceChecks.assertObservedReuse([], 'one-file'), /UNKNOWN: one-file reference replay counters/);
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, reused: 0 }], 'one-file'),
    /one-file: no reference outcomes were reused/);
  assert.deepEqual(performanceChecks.assertObservedReuse([phase], 'one-file'), { reused: 8, invalidated: 1, resolved: 3 });
});

test('group reference outcomes count once against the later first-pass population', () => {
  const phase = { phase: 'reference-replay', reused: 2, invalidated: 1, resolved: 3,
    rawReferencePopulation: 99, referenceBatchPopulation: 100, groupReferencesAdmitted: 95 };
  assert.deepEqual(performanceChecks.assertObservedReuse([phase], 'one-file'), {
    reused: 2, invalidated: 1, resolved: 3, rawReferencePopulation: 99, referenceBatchPopulation: 100,
    groupReferencesAdmitted: 95, reuseFraction: 0.97,
  });
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, referenceBatchPopulation: 99 }], 'one-file'),
    /UNKNOWN: one-file reference replay population does not balance/);
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, groupReferencesAdmitted: undefined }], 'one-file'),
    /UNKNOWN: one-file group reference counters/);
});

test('generation filtering is restricted to c-r9 acceptance and accepts only named generations', () => {
  for (const [args, expected] of [
    [['--sync-generation', 'newest'], /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--measure-first', '--sync-generation', 'old-pinned'],
      /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--sync-generation', 'unknown'],
      /--sync-generation must be newest or old-pinned/],
  ]) {
    const run = spawnSync(process.execPath, [harness, '--cli', '/not-opened', ...args], { encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, expected);
  }
});

test('stock storage sampling does not spin after the WAL shrinks', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'stock-wal-test-'));
  const state = join(scratch, '.codegraph');
  const wal = join(state, 'codegraph.db-wal');
  const trace = join(scratch, 'profile.jsonl');
  const profile = fileURLToPath(new URL('./stock-profile.cjs', import.meta.url));
  try {
    mkdirSync(state);
    writeFileSync(join(state, 'codegraph.db'), '');
    writeFileSync(wal, Buffer.alloc(4096));
    const run = spawnSync(process.execPath, ['--require', profile, '-e', `
      require('node:fs').truncateSync(process.argv[1], 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    `, wal], { cwd: scratch, env: { ...process.env, CODEGRAPH_DIR: '.codegraph', CODEGRAPH_TRACE_SHARED_PHASES: trace }, encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const total = readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      .find(row => row.phase === 'stock-total');
    assert.equal(total?.peakWalBytes, 4096, 'the sampler must see the WAL before truncation');
    assert(total.storageSamples > 1, 'the sampler must run again after truncation');
    assert(total.storageSamples <= Math.ceil(total.wallMs / 5) + 2, `sampled ${total.storageSamples} times in ${total.wallMs} ms`);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});

test('rejects a PR whose transplanted files already match the pinned base', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'codegraph-pr-preflight-'));
  const git = (...args) => execFileSync('git', ['-C', scratch,
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trimEnd();
  try {
    git('init', '-q');
    const commit = (path, contents) => {
      writeFileSync(join(scratch, path), contents);
      git('add', '--', path);
      git('commit', '-qm', path);
      return git('rev-parse', 'HEAD');
    };
    const from = commit('seed.ts', 'export const seed = 0;\n');
    const pullRequests = [];
    let parent = from;
    for (let number = 1; number <= 5; number++) {
      const merge = commit(`file${number}.ts`, `export const value = ${number};\n`);
      pullRequests.push({ number, parent, merge });
      parent = merge;
    }
    const scenario = { pullRequests, highFanIn: 'seed.ts',
      samples: ['changed', 'caller', 'third-file', 'unchanged'].map(role => ({ role, symbol: 'seed', file: 'seed.ts' })) };
    assert.equal(fullScenario(scenario, git, from), scenario);
    assert.throws(() => fullScenario(scenario, git, pullRequests[0].merge),
      /UNKNOWN: pull request 1 has no file content changes at the pinned base/);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('sealed full sync requires the exact release archive identity before opening it', () => {
  const args = [harness, '--fixture', 'full', '--performance', '--cli', '/not-opened',
    '--stock-cli', '/not-opened-stock', '--repo', '/not-opened-repo',
    '--from', '1'.repeat(40), '--to', '2'.repeat(40), '--sealed-store', '/not-opened-store'];
  const missing = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.ifError(missing.error);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /UNKNOWN: full sealed store requires --sealed-release-sha/);
});

test('refuses an old sealed generation without a verified newest generation to compare', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--performance',
    '--sync-generation', 'old-pinned', '--cli', '/not-opened', '--stock-cli', '/not-opened-stock',
    '--repo', '/not-opened-repo', '--from', '1'.repeat(40), '--to', '2'.repeat(40),
    '--sealed-old-store', '/not-opened-old', '--sealed-release-sha', '3'.repeat(64)], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /UNKNOWN: old sealed generation requires a verified newest generation/);
});
