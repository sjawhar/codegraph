// Tests a file collects in each mode (see vitest.config.mts here), for the
// stale-entry checks in shared-keyed-route-exits.test.ts: two that pass, one
// skipped and one todo. None reaches a keyed-route exit.
import { describe, expect, test } from 'vitest';

describe('collected', () => {
  test('first passes', () => {
    expect(1).toBe(1);
  });
  test('second passes', () => {
    expect(2).toBe(2);
  });
  test.skip('skipped', () => {
    expect(1).toBe(2);
  });
  test.todo('todo');
});
