import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { faultEnvironment } from './controls.mjs';

const meter = fileURLToPath(new URL('./process-io.py', import.meta.url));
const MiB = 1024 * 1024;
const knownBytes = 96 * MiB;
const extraBytes = 65 * MiB;
const writeLimit = 64 * MiB;

const knownWriter = `
import os, sys
if os.fork():
    os._exit(0)
os.setsid()
block = bytes(1024 * 1024)
with open('/dev/null', 'wb', buffering=0) as sink:
    for _ in range(int(sys.argv[1])):
        if sink.write(block) != len(block):
            os._exit(3)
os._exit(0)
`;

class WriteLimitExceeded extends Error {
  constructor(bytes) {
    super(`c-r3: unchanged init wchar=${bytes} exceeds ${writeLimit} bytes`);
    this.name = 'WriteLimitExceeded';
  }
}

export function requireWriteLimit(bytes) {
  if (bytes > BigInt(writeLimit)) throw new WriteLimitExceeded(bytes);
}

export function processIOMeasurement(scratch, run) {
  assert.equal(process.platform, 'linux', 'UNKNOWN: c-r3 process I/O measurement requires Linux');
  function measure(label, program, args, options) {
    const receipt = join(scratch, `${label}.process-io.json`);
    let result;
    try {
      result = run('python3', ['-I', meter, receipt, program, ...args], options, { permitFailure: true });
    } catch (error) {
      throw new Error(`UNKNOWN: c-r3 could not start the process I/O meter: ${error.message}`, { cause: error });
    }
    assert.equal(result.status, 0, `UNKNOWN: c-r3 process I/O meter failed: ${result.stderr}`);
    let report;
    try {
      report = JSON.parse(readFileSync(receipt, 'utf8'));
    } catch (error) {
      throw new Error(`UNKNOWN: c-r3 could not read the process I/O receipt: ${error.message}`, { cause: error });
    }
    const { status, seconds, wchar, write_bytes, reaped } = report ?? {};
    assert([wchar, write_bytes, reaped].every(value => Number.isSafeInteger(value) && value >= 0)
      && Number.isInteger(status) && Number.isFinite(seconds) && seconds >= 0,
    'UNKNOWN: c-r3 process I/O receipt is incomplete');
    assert.equal(status, 0, `${label} exited ${status}: ${result.stderr}`);
    console.log(JSON.stringify({ label, wchar, write_bytes, reaped }));
    return { ...result, seconds, device: '/proc/self/io', writes: BigInt(wchar) };
  }

  function qualify(options) {
    const observed = measure('known-write', 'python3', ['-I', '-c', knownWriter, String(knownBytes / MiB)], options);
    assert(observed.writes >= BigInt(knownBytes), `UNKNOWN: c-r3 observed ${observed.writes} wchar for a ${knownBytes}-byte writer`);
  }

  return { measure, qualify };
}

export function checkExtraWrite(target, entry, init) {
  const control = { ...target, env: { ...target.env, ...faultEnvironment('extra-write', undefined, undefined, { entry }) } };
  const result = init(control, 'sealed-write-control', true);
  const payload = statSync(join(target.env.TMPDIR, 'extra-write.bin'), { throwIfNoEntry: false });
  assert.equal(payload?.size, extraBytes, 'UNKNOWN: c-r3 extra-write control did not write 65 MiB');
  assert(result.writes >= BigInt(extraBytes), 'UNKNOWN: c-r3 did not account for the extra write');
  assert.throws(() => requireWriteLimit(result.writes), WriteLimitExceeded, 'c-r3 accepted the extra write');
  return result;
}
