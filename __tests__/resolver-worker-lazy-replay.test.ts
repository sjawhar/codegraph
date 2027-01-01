/**
 * M1 (R9 repair plan, PR b1): a resolver worker does not load the replay
 * driver. The worker reaches `src/shared/go-overlay-patch-proof.ts` through
 * the resolver; that module once imported `admitSourceReads` from `./replay`,
 * which loaded `replay.ts` and everything it imports into every worker.
 * vitest's module graph is not the built one, so this loads the built worker
 * in a child process and lists the files of dist/ it loaded.
 */
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const DIST = path.resolve(__dirname, '../dist');

test('loading the built resolver worker does not load the replay driver', () => {
  const worker = path.join(DIST, 'resolution', 'resolver-worker.js');
  // The worker throws on the main thread once its imports have loaded; only the loaded files matter here.
  const script = `try { require(${JSON.stringify(worker)}); } catch {} process.stdout.write(JSON.stringify(Object.keys(require.cache)));`;
  const loaded = (JSON.parse(execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script], {
    encoding: 'utf8', env: { ...process.env, CODEGRAPH_WASM_RELAUNCHED: '1' }, stdio: ['ignore', 'pipe', 'ignore'],
  })) as string[]).filter(file => file.startsWith(DIST)).map(file => path.relative(DIST, file).split(path.sep).join('/'));
  // The chain to the old link was loaded, so the check below can see the driver if it loads. (Node drops
  // the worker module itself from require.cache because it threw; the modules it imported stay.)
  expect(loaded).toEqual(expect.arrayContaining(['resolution/index.js', 'shared/go-overlay-patch-proof.js']));
  expect(loaded).not.toContain('shared/replay.js');
});
