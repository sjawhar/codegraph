import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { createInputReader } from '../src/resolution/input-reader';
import { isInputWitness, ReplayInputChecks } from '../src/shared/witnesses';

const base = { path: 'src/app.ts', profile: 'resolver' };
const witness = (op: unknown) => ({ op, digest: 'a'.repeat(64) });

describe('version 4 resolver input records', () => {
  test.each([
    { ...base, op: 'text' },
    { ...base, op: 'readText', maxBytes: -1 },
    { ...base, op: 'readText', maxBytes: '5' },
    { ...base, op: 'kind', profile: 'other' },
    { ...base, op: 'list', entries: 'symlinks' },
    { ...base, op: 'list', entries: 'file', skip: [0] },
    { ...base, op: 'derived', name: 'constructor' },
    { ...base, op: 'derived', name: 'package-location' },
    { ...base, op: 'derived', name: 'package-location', packageName: '../escape' },
  ])('rejects invalid operation %j before replay', op => {
    expect(isInputWitness(witness(op))).toBe(false);
  });

  test.each([
    { ...base, op: 'readText' },
    { ...base, op: 'readText', maxBytes: 0, profile: 'detection' },
    { ...base, op: 'kind' },
    { ...base, op: 'list', entries: 'directory', skip: ['target'], dot: false },
    { ...base, op: 'derived', name: 'workspace-fingerprint' },
    { ...base, op: 'derived', name: 'package-location', packageName: '@fixture/lib' },
  ])('accepts valid operation %j', op => {
    expect(isInputWitness(witness(op))).toBe(true);
  });

  test('rejects an old record and a malformed digest', () => {
    expect(isInputWitness({ kind: 'text', input: 'src/app.ts', detail: 'latin1', answer: 'absent' })).toBe(false);
    expect(isInputWitness({ op: { ...base, op: 'kind' }, digest: 'absent' })).toBe(false);
  });
});

test.each([false, true])('a bounded read skips a previously verified oversized file (grew: %s)', changed => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-oversize-witness-'));
  const file = 'oversized.go';
  const absolute = path.join(root, file);
  const contents = Buffer.alloc(MAX_SOURCE_FILE_SIZE_BYTES + 1, 32);
  try {
    fs.writeFileSync(absolute, contents);
    const checks = new ReplayInputChecks(root, (name, bytes) => name === file && bytes.equals(contents));
    checks.check(file, fs.readFileSync(absolute));
    expect(checks.hasVerifiedBytes(file)).toBe(true);
    if (changed) fs.truncateSync(absolute, contents.length + 1);
    const input = createInputReader(root, checks.record, { probe: checks.probe, verifyText: checks.verifyText });
    expect(input.readText(file, { maxBytes: MAX_SOURCE_FILE_SIZE_BYTES })).toBeNull();
    if (changed) expect(() => checks.observed()).toThrow(`Resolver input changed during replay: ${file}`);
    else expect(checks.observed()).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
