// Runs one fixture test under the real edit-shape setup, for the pending-list
// control in shared-keyed-route-exits.test.ts (R9 D1). Not part of `npm test`:
// the fixture does not match the suite's `*.test.ts` include.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export default defineConfig({
  root,
  test: {
    include: ['__tests__/fixtures/edit-shape-pending/*.fixture.ts'],
    setupFiles: ['./__tests__/setup-edit-shape.ts'],
  },
});
