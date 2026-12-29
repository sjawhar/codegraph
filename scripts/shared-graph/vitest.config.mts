import { isAbsolute } from 'node:path';
import { defineConfig } from 'vitest/config';

const dist = process.env.CODEGRAPH_SHARED_SEARCH_DIST;
if (!dist || !isAbsolute(dist)) {
  throw new Error('Set CODEGRAPH_SHARED_SEARCH_DIST to the extracted bundle’s absolute lib/dist path');
}

// Exercise the released modules without the source build in the root config.
export default defineConfig({
  test: { include: ['__tests__/shared-search.test.ts'] },
});
