import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const graphDump = '== nodes (1)\n';

function runGate(t, mode) {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-speed-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(path, contents) {
    path = join(root, path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  const gate = join(root, 'scripts/regression/gate.mjs');
  const graph = { hash: createHash('sha256').update(graphDump).digest('hex').slice(0, 16), nodes: 1 };
  const baseline = JSON.stringify({ projects: {
    'speed/a': { graph, budget: 5, answers: {} },
    'speed/b': { graph, budget: 5, answers: {} },
  } });
  write('scripts/regression/expected.json', baseline);
  for (const name of ['gate.mjs', 'growth.mjs']) {
    copyFileSync(new URL(`./${name}`, import.meta.url), join(root, 'scripts/regression', name));
  }
  write('scripts/benchmarks/large-files/kernel-languages.mjs', `
    import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    if (process.env.BENCH_WRITE) {
      for (const project of ['a', 'b']) {
        const path = join(process.env.BENCH_WRITE, 'speed', project);
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'project.txt'), project);
      }
    } else if (process.env.BENCH_LIST) {
      console.log('speed/a\\nspeed/b');
    } else {
      for (const name of process.env.BENCH_CASES.split(',')) console.log(name.replace('/', ' ') + ' 0.1 s 1 symbols');
      await setTimeout(50);
      appendFileSync(process.env.INVOCATIONS, 'growth:' + process.argv[3] + '\\n');
    }
  `);
  write('scripts/benchmarks/large-files/other-languages.mjs', '');
  write('scripts/dump-graph.mjs', `
    import { appendFileSync, readFileSync } from 'node:fs';
    import { join } from 'node:path';
    const project = readFileSync(join(process.argv[2], 'project.txt'), 'utf8');
    appendFileSync(process.env.INVOCATIONS, 'graph:' + project + '\\n');
    process.stdout.write(${JSON.stringify(graphDump)});
  `);
  write('dist/extraction/wasm-runtime-flags.js', 'exports.WASM_RUNTIME_FLAGS = []; exports.NODE_RUNTIME_FLAGS = [];');
  write('dist/mcp/tools.js', '');
  write('dist/index.js', `
    const { appendFileSync, mkdirSync, readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const { setTimeout } = require('node:timers/promises');
    exports.CodeGraph = {
      async init(dir) {
        const project = readFileSync(join(dir, 'project.txt'), 'utf8');
        const log = process.env.INVOCATIONS;
        appendFileSync(log, 'index:' + project + '\\n');
        const endOfFirstPass = process.env.MODE === 'growth' ? 'growth:1.2\\n' : 'graph:b\\n';
        const firstPassActive = !readFileSync(log, 'utf8').includes(endOfFirstPass);
        if (project === 'a') {
          if (firstPassActive || process.env.MODE.startsWith('persistent')) {
            await setTimeout(process.env.MODE === 'relative' ? 1500 : 5200);
          } else if (process.env.MODE.startsWith('broken')) {
            throw new Error('broken speed recheck');
          }
        }
        if (process.env.MODE.endsWith('-update')) {
          const { DatabaseSync } = require('node:sqlite');
          mkdirSync(join(dir, '.codegraph'));
          const db = new DatabaseSync(join(dir, '.codegraph/codegraph.db'));
          db.exec('CREATE TABLE nodes (name, file_path, kind, start_line, end_line)');
          db.close();
        }
        return { close() {} };
      },
      openSync() { return { close() {} }; },
    };
  `);
  write('baseline/index.js', 'exports.CodeGraph = { async init() { return { close() {} }; } };');
  write('offline.mjs', `globalThis.fetch = async () => { throw new Error('offline speed fixture'); };`);
  const invocations = join(root, 'invocations.log');
  const args = ['--import', join(root, 'offline.mjs'), gate, join(root, 'dist')];
  if (mode === 'growth') {
    const git = spawnSync('git', ['init', '--quiet', root], { encoding: 'utf8' });
    assert.ifError(git.error);
    assert.equal(git.status, 0, git.stderr);
  } else {
    args.push('--only', 'speed/');
  }
  if (mode === 'relative') args.push('--against', join(root, 'baseline'));
  if (mode.endsWith('-update')) args.push('--update');
  const result = spawnSync(process.execPath, args, {
    cwd: root, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, MODE: mode, INVOCATIONS: invocations, CODEGRAPH_REGRESSION_CACHE: join(root, 'cache') },
  });
  assert.ifError(result.error);
  assert.match(result.stdout, mode === 'growth' ? /^4 projects;/m : /^2 projects holding "speed\/"/m, result.stderr);
  return {
    ...result,
    invocations: readFileSync(invocations, 'utf8').trim().split('\n'),
    baselineChanged: readFileSync(join(root, 'scripts/regression/expected.json'), 'utf8') !== baseline,
  };
}

test('rechecks only the slow project after first-pass work and reports its recovery', (t) => {
  const result = runGate(t, 'recovered');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^SPEED speed\/a recovered: first [\d.]+ s; recheck [\d.]+ s.*budget 5 s/m);
  assert.deepEqual(result.invocations, ['index:a', 'graph:a', 'index:b', 'graph:b', 'index:a']);
});

test('two genuine budget overruns still exit 1 and report both samples', (t) => {
  const result = runGate(t, 'persistent');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^SPEED: 1\n  speed\/a: first [\d.]+ s; recheck [\d.]+ s.*budget 5 s/m);
  assert.doesNotMatch(result.stdout, /recovered/);
  assert.deepEqual(result.invocations, ['index:a', 'graph:a', 'index:b', 'graph:b', 'index:a']);
});

test('a relative overrun is rechecked after the first pass even when it met the 5 s budget', (t) => {
  const result = runGate(t, 'relative');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [, first] = /^SPEED speed\/a recovered: first ([\d.]+) s; recheck [\d.]+ s \(limit [\d.]+ s against [\d.]+ s for the other build\)/m.exec(result.stdout) ?? [];
  assert.ok(Number(first) < 5, result.stdout);
  assert.deepEqual(result.invocations, ['index:a', 'graph:a', 'index:b', 'graph:b', 'index:a']);
});

test('an indexing failure on recheck cannot recover the speed check', (t) => {
  const result = runGate(t, 'broken');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^SETUP: 1\n  speed\/a: first [\d.]+ s; recheck failed: .*broken speed recheck/m);
  assert.doesNotMatch(result.stdout, /recovered/);
  assert.deepEqual(result.invocations, ['index:a', 'graph:a', 'index:b', 'graph:b', 'index:a']);
});

test('a failed speed recheck aborts an update of the saved baseline', (t) => {
  const result = runGate(t, 'broken-update');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /broken speed recheck/);
  assert.equal(result.baselineChanged, false, 'a failed recheck replaced the saved baseline');
});

test('the first speed recheck waits for the growth subprocesses to exit', (t) => {
  const result = runGate(t, 'growth');
  // The offline fixture lacks the two real projects, so setup fails independently of speed.
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^SETUP: 2$/m);
  assert.match(result.stdout, /^SPEED speed\/a recovered: first [\d.]+ s; recheck [\d.]+ s.*budget 5 s/m);
  assert.doesNotMatch(result.stdout, /^(?:SPEED|GROWTH):/m);
  assert.deepEqual(result.invocations, ['index:a', 'graph:a', 'index:b', 'graph:b', 'growth:0.3', 'growth:1.2', 'index:a']);
});

test('prints both samples of a confirmed overrun when updating the baseline', (t) => {
  const result = runGate(t, 'persistent-update');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^  SPEED speed\/a: first [\d.]+ s; recheck [\d.]+ s.*budget 5 s/m);
  assert.doesNotMatch(result.stdout, /recovered/);
});
