// Preloaded into one `--version` run of the candidate CLI (NODE_OPTIONS=--require).
// It writes the heap limit V8 gives that Node process, with the launcher's flags,
// to the file CODEGRAPH_HEAP_LIMIT_PROBE names. A shared sync runs the same
// launcher, binary and flags in the same container, so it gets the same limit.
'use strict';
const { writeFileSync } = require('node:fs');
const { getHeapStatistics } = require('node:v8');
const { isMainThread } = require('node:worker_threads');

const output = process.env.CODEGRAPH_HEAP_LIMIT_PROBE;
if (output && isMainThread) {
  try {
    writeFileSync(output, JSON.stringify({
      heapLimitBytes: getHeapStatistics().heap_size_limit,
      node: process.version,
      execArgv: process.execArgv,
    }), { flag: 'wx' });
  } catch { /* only the first Node process writes the probe */ }
}
