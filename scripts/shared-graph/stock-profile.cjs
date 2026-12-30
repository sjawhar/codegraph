const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isMainThread, Worker } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');

const trace = process.env.CODEGRAPH_TRACE_SHARED_PHASES;
if (!trace) throw new Error('missing stock phase trace path');
const emit = (event) => fs.appendFileSync(trace, `${JSON.stringify(event)}\n`);

if (isMainThread) {
  const state = path.join(process.cwd(), process.env.CODEGRAPH_DIR);
  if (!fs.statSync(path.join(state, 'codegraph.db')).isFile()) throw new Error('stock profile has no baseline database');
  const samples = new BigInt64Array(new SharedArrayBuffer(24));
  const sampling = new Worker(`
    const { workerData } = require('node:worker_threads');
    const { readdirSync, statSync } = require('node:fs');
    const { join } = require('node:path');
    const { state, samples } = workerData;
    for (;;) {
      let wal = 0n;
      let staging = 0n;
      for (const file of readdirSync(state)) {
        const size = statSync(join(state, file), { bigint: true, throwIfNoEntry: false })?.size ?? 0n;
        if (file.endsWith('-wal')) wal += size;
        else if (file !== 'codegraph.db' && /\\.db(?:-|$)|journal/.test(file)) staging += size;
      }
      if (wal > Atomics.load(samples, 0)) Atomics.store(samples, 0, wal);
      if (staging > Atomics.load(samples, 1)) Atomics.store(samples, 1, staging);
      const tick = Atomics.add(samples, 2, 1n) + 1n;
      Atomics.notify(samples, 2);
      Atomics.wait(samples, 2, tick, 5);
    }
  `, { eval: true, execArgv: [], env: { ...process.env, NODE_OPTIONS: '' }, workerData: { state, samples } });
  sampling.unref();
  Atomics.wait(samples, 2, 0n, 5_000);
  if (!Atomics.load(samples, 2)) throw new Error('UNKNOWN: stock storage sampler did not start');
  const startWall = performance.now();
  const startCpu = process.cpuUsage();
  let previous = startCpu;
  const log = console.error;
  console.error = (...args) => {
    const event = /^\[(?:phase|synth)-timing\] ([\w-]+): (\d+)ms/.exec(String(args[0]));
    if (event) {
      const cpu = process.cpuUsage(previous);
      previous = process.cpuUsage();
      emit({ phase: event[1], wallMs: Number(event[2]), cpuMicros: cpu.user + cpu.system, cpuBasis: 'since previous stock timing checkpoint' });
    }
    return log(...args);
  };
  process.once('exit', () => {
    const cpu = process.cpuUsage(startCpu);
    emit({ phase: 'stock-total', wallMs: performance.now() - startWall, cpuMicros: cpu.user + cpu.system,
      peakStagingBytes: Number(Atomics.load(samples, 1)), peakWalBytes: Number(Atomics.load(samples, 0)),
      storageSamples: Number(Atomics.load(samples, 2)), storageBasis: '5ms sampling of stock index directory' });
  });
}

const createHash = crypto.createHash;
let wallMs = 0;
let cpuMicros = 0;
let operations = 0;
crypto.createHash = (...args) => {
  const hash = createHash(...args);
  for (const key of ['update', 'digest']) {
    const operation = hash[key];
    hash[key] = function (...values) {
      const wall = performance.now();
      const before = process.threadCpuUsage();
      try { return operation.apply(this, values); } finally {
        const cpu = process.threadCpuUsage(before);
        cpuMicros += cpu.user + cpu.system;
        wallMs += performance.now() - wall;
        operations++;
      }
    };
  }
  return hash;
};
process.once('exit', () => {
  if (operations) emit({ phase: 'hashing', wallMs, cpuMicros, operations, cpuBasis: 'calling thread; crypto Hash.update and Hash.digest' });
});
