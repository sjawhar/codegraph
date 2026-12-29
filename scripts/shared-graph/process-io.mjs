import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { faultEnvironment } from './controls.mjs';

const meter = fileURLToPath(new URL('./process-io.py', import.meta.url));
const MiB = 1024 * 1024;
const extraBytes = 65 * MiB;
const writeLimit = 64 * MiB;

class WriteLimitExceeded extends Error {
  constructor(bytes) {
    super(`c-r3: unchanged init wchar plus writable mapping allowance (${bytes} bytes) exceeds ${writeLimit} bytes`);
    this.name = 'WriteLimitExceeded';
  }
}

export function requireWriteLimit(bytes) {
  if (bytes > BigInt(writeLimit)) throw new WriteLimitExceeded(bytes);
}

export function processIOMeasurement(scratch, run) {
  assert.equal(process.platform, 'linux', 'UNKNOWN: c-r3 process I/O measurement requires Linux');
  function invoke(args, options) {
    let result;
    try {
      result = run('python3', ['-I', meter, ...args], options, { permitFailure: true });
    } catch (error) {
      throw new Error(`UNKNOWN: c-r3 could not start the process I/O meter: ${error.message}`, { cause: error });
    }
    assert.equal(result.status, 0, `UNKNOWN: c-r3 process I/O meter failed: ${result.stderr}`);
    return result;
  }

  function readReceipt(label) {
    const receipt = join(scratch, `${label}.process-io.json`);
    try {
      return JSON.parse(readFileSync(receipt, 'utf8'));
    } catch (error) {
      throw new Error(`UNKNOWN: c-r3 could not read the process I/O receipt: ${error.message}`, { cause: error });
    }
  }

  function measure(label, program, args, options) {
    const receipt = join(scratch, `${label}.process-io.json`);
    const trace = join(scratch, `${label}.strace`);
    const result = invoke(['trace', receipt, trace, program, ...args], options);
    const { status, seconds, wchar, write_bytes, reaped, mapping_allowance, measurement } = readReceipt(label) ?? {};
    assert([wchar, write_bytes, reaped, mapping_allowance].every(value => Number.isSafeInteger(value) && value >= 0)
      && measurement === 'measured' && Number.isInteger(status) && Number.isFinite(seconds) && seconds >= 0,
    'UNKNOWN: c-r3 process I/O receipt is incomplete');
    assert.equal(status, 0, `${label} exited ${status}: ${result.stderr}`);
    const writes = BigInt(wchar) + BigInt(mapping_allowance);
    console.log(JSON.stringify({ label, wchar, write_bytes, reaped, mapping_allowance, conservativeBytes: writes.toString() }));
    if (label === 'sealed-unchanged' && seconds > 60) {
      throw new Error(`UNKNOWN: c-r3 traced unchanged init took ${seconds.toFixed(3)} seconds including strace overhead`);
    }
    return { ...result, seconds, device: '/proc/self/io', wchar: BigInt(wchar), writes };
  }

  function qualify(options) {
    invoke(['qualify', scratch], options);
    for (const label of ['known-direct', 'known-write', 'known-orphan']) {
      console.log(JSON.stringify({ label, ...readReceipt(label) }));
    }
  }

  return { measure, qualify };
}

export function checkExtraWrite(target, entry, init) {
  const control = { ...target, env: { ...target.env, ...faultEnvironment('extra-write', undefined, undefined, { entry }) } };
  const result = init(control, 'sealed-write-control', true);
  const payload = statSync(join(target.env.TMPDIR, 'extra-write.bin'), { throwIfNoEntry: false });
  assert.equal(payload?.size, extraBytes, 'UNKNOWN: c-r3 extra-write control did not write 65 MiB');
  assert(result.wchar >= BigInt(extraBytes), 'UNKNOWN: c-r3 did not account for the extra write');
  assert.throws(() => requireWriteLimit(result.writes), WriteLimitExceeded, 'c-r3 accepted the extra write');
  return result;
}
