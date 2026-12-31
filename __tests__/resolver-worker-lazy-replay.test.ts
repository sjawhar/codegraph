/**
 * M1 (R9 repair plan, PR b1): a resolver worker does not load the replay
 * driver. The worker once reached `src/shared/go-overlay-patch-proof.ts`
 * through the resolver, and that module imported `admitSourceReads` from
 * `./replay`, which loaded `replay.ts` and everything it imports into every
 * worker. vitest's module graph is not the built one, so this loads the built
 * worker in a child process and lists the files of dist/ it loaded.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const DIST = path.resolve(__dirname, '../dist');
const distRequire = createRequire(path.join(DIST, 'index.js'));

/** A dist/ file as a path relative to dist/, with forward slashes. */
const relative = (file: string) => path.relative(DIST, file).split(path.sep).join('/');

/**
 * The files of dist/ that loading `entry` loads, read from the built files: tsc
 * emits each import of a CommonJS module as an unindented `require("./…")`,
 * which runs when the module loads; a `require` inside a function (a lazy
 * import) is indented and runs only when called.
 */
function loadTimeImports(entry: string): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(relative(file))) return;
    seen.add(relative(file));
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (/^\s/.test(line)) continue;
      for (const [, specifier] of line.matchAll(/require\("(\.{1,2}\/[^"]+)"\)/g)) {
        const target = distRequire.resolve(path.resolve(path.dirname(file), specifier!));
        if (target.startsWith(DIST + path.sep) && target.endsWith('.js')) visit(target);
      }
    }
  };
  visit(entry);
  return seen;
}

test('loading the built resolver worker does not load the replay driver', () => {
  const worker = path.join(DIST, 'resolution', 'resolver-worker.js');
  // The worker throws on the main thread once its imports have loaded; only the loaded files matter here.
  const script = `try { require(${JSON.stringify(worker)}); } catch {} process.stdout.write(JSON.stringify(Object.keys(require.cache)));`;
  const loaded = (JSON.parse(execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script], {
    encoding: 'utf8', env: { ...process.env, CODEGRAPH_WASM_RELAUNCHED: '1' }, stdio: ['ignore', 'pipe', 'ignore'],
  })) as string[]).filter(file => file.startsWith(DIST)).map(relative);
  // Control: the listing holds every module the built worker imports at load, so it would hold the
  // driver if any of them imported it. (Node drops the worker module itself from require.cache
  // because it threw; the modules it imported stay.) The graph must reach src/shared, where the
  // driver lives, or the control proves nothing about it.
  const graph = [...loadTimeImports(worker)].filter(file => file !== relative(worker));
  expect(graph.filter(file => file.startsWith('shared/')), `load-time imports of the worker: ${graph.join(', ')}`)
    .not.toEqual([]);
  expect(graph.filter(file => !loaded.includes(file)), 'load-time imports missing from the listing').toEqual([]);
  expect(graph).not.toContain('shared/replay.js');
  expect(loaded).not.toContain('shared/replay.js');
});
