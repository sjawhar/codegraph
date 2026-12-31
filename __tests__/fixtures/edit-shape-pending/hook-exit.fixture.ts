// A beforeAll that takes an edit-shape exit inside a shared sync scope, where
// no test is running (see vitest.config.mts here and the (hooks) control in
// shared-keyed-route-exits.test.ts).
import { beforeAll, describe, expect, test } from 'vitest';
import { noteEditShapeExit } from '../../../src/shared/edit-shape-exit';
import { startSyncRecord } from '../../../src/shared/sync-record';

describe('an exit in a hook', () => {
  beforeAll(() => {
    const end = startSyncRecord();
    try {
      noteEditShapeExit('unselected-incident-edge');
    } finally {
      end();
    }
  });

  test('runs after the hook', () => {
    expect(1).toBe(1);
  });
});
