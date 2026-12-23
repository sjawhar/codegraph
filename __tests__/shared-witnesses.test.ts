import { describe, expect, test } from 'vitest';
import { isInputWitness } from '../src/shared/witnesses';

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
