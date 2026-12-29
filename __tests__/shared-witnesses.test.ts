import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { isInputWitness, ReplayInputChecks } from '../src/shared/witnesses';

const witness = (kind: string, detail: string) => ({ kind, detail, input: 'src/app.ts', answer: 'result' });

describe('recorded resolver input selectors', () => {
  test.each([
    ['text', 'utf-8'],
    ['text', 'utf16le'],
    ['aliases', 'root'],
    ['aliases', 'nearst'],
    ['exists', 'ignored'],
  ])('rejects unknown selector %s / %s before replay', (kind, detail) => {
    expect(isInputWitness(witness(kind, detail))).toBe(false);
  });

  test.each([
    ['text', 'utf8'], ['text', 'latin1'], ['text', 'disk'],
    ['aliases', ''], ['aliases', 'nearest'], ['exists', ''],
    ['package', '@fixture/lib/util'], ['contains', 'module.exports'],
  ])('keeps valid witness %s / %s readable', (kind, detail) => {
    expect(isInputWitness(witness(kind, detail))).toBe(true);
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
    expect(checks.readText(file, 'utf8')).toBeNull();
    if (changed) expect(() => checks.observed()).toThrow(`Resolver input changed during replay: ${file}`);
    else expect(checks.observed()).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
