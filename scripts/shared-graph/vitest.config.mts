import { isAbsolute } from 'node:path';
import { defineConfig } from 'vitest/config';

const dist = process.env.CODEGRAPH_SHARED_SEARCH_DIST;
if (!dist || !isAbsolute(dist)) {
  throw new Error('Set CODEGRAPH_SHARED_SEARCH_DIST to the extracted bundle’s absolute lib/dist path');
}

// This fixture reads the released adapter, not the repository's compiled CLI.
// Do not invoke the main Vitest config's source build from this bundle check.
export default defineConfig({
  test: { include: ['__tests__/shared-search.test.ts'] },
});
