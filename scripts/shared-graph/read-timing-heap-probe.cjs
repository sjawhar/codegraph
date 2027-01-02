'use strict';
// c-r6 heap sampler (INFRA-6812 L9Heap2; scratch harness, never for landing). The read-timing part preloads it
// into the shared overlay `sync` only (read-timing-probe.mjs). It does not change the heap limit. It appends to
// <CG_HEAP_SAMPLER_DIR>/shared-heap-<pid>.jsonl:
// - one `sample` line at least every CG_HEAP_SAMPLER_SECONDS (default 10) seconds of the sync: V8's used and
//   total heap and limit, rss, external and array buffers, and where the sync is: the phases it has finished
//   (CODEGRAPH_TRACE_SHARED_PHASES lines), the last one's name, and the keyed-route exits it has recorded
//   (CODEGRAPH_EDIT_SHAPE_CENSUS lines). A synchronous replay starves timers, so the sampler also runs from
//   node:sqlite statement calls (a time check every 1,024 calls);
// - one `profile` line per sampled heap profile, and the profile itself in shared-heap-profile-<pid>-<n>.json:
//   the live sampled bytes by allocation site (function, dist file, line; a short allocation stack), the top 30
//   sites. A profile is taken at each new step (CG_HEAP_SAMPLER_STEP_MIB, default 256 MiB) of used heap at or
//   above CG_HEAP_SAMPLER_PROFILE_FROM MiB (default 2,048); after the used heap falls by four steps (1 GiB) or
//   more the steps start again, so a second phase that climbs after a release of the first is profiled too;
// - an `exit` line if the process exits (an abort writes none; the lines before it survive).
// It writes counts, codegraph's own function names and dist sites only: no paths of the indexed repository, no
// key text, nothing to stdout or stderr. Enabled only when CG_HEAP_SAMPLER_DIR is set, in the main thread of a
// `sync`.
const fs = require('node:fs');
const path = require('node:path');
const v8 = require('node:v8');
const { isMainThread } = require('node:worker_threads');

const dir = process.env.CG_HEAP_SAMPLER_DIR;
if (dir && isMainThread && process.argv.includes('sync')) {
  const MiB = 1024 * 1024;
  const STEP = (Number(process.env.CG_HEAP_SAMPLER_STEP_MIB) || 256) * MiB;
  const intervalNs = BigInt(Math.round(Math.max(0.05, Number(process.env.CG_HEAP_SAMPLER_SECONDS) || 10) * 1e9));
  const profileFrom = (Number(process.env.CG_HEAP_SAMPLER_PROFILE_FROM) || 2048) * MiB;
  const out = path.join(dir, `shared-heap-${process.pid}.jsonl`);
  const phases = process.env.CODEGRAPH_TRACE_SHARED_PHASES;
  const census = process.env.CODEGRAPH_EDIT_SHAPE_CENSUS;
  const exitsFile = census ? path.join(census, `exits-${process.pid}.jsonl`) : null;
  const started = process.hrtime.bigint();
  const seconds = () => Math.round(Number(process.hrtime.bigint() - started) / 1e6) / 1e3;
  const write = value => { try { fs.appendFileSync(out, `${JSON.stringify(value)}\n`); } catch { /* evidence only */ } };
  const text = file => { try { return file ? fs.readFileSync(file, 'utf8') : ''; } catch { return ''; } };
  const where = () => {
    const done = text(phases).split('\n').filter(Boolean);
    let lastPhase = null;
    try { lastPhase = done.length ? JSON.parse(done[done.length - 1]).phase ?? null : null; } catch { lastPhase = 'unreadable'; }
    const exits = text(exitsFile).split('\n').filter(Boolean).length;
    return { phasesDone: done.length, lastPhase, exits };
  };
  let profiling = false;
  let session;
  try {
    const inspector = require('node:inspector');
    session = new inspector.Session();
    session.connect();
    session.post('HeapProfiler.startSampling', { samplingInterval: 262144 }, error => { profiling = !error; });
  } catch { profiling = false; }
  const shortUrl = url => {
    const at = String(url || '').lastIndexOf('/dist/');
    return at >= 0 ? String(url).slice(at + 1) : String(url || '').replace(/^.*\/node_modules\//, 'node_modules/');
  };
  const frameName = frame => `${frame.functionName || '<anonymous>'} ${shortUrl(frame.url)}:${frame.lineNumber + 1}`;
  let profiles = 0;
  let profiledStep = 0;
  let highStep = 0;
  const profile = (used, t) => {
    if (!profiling) return;
    session.post('HeapProfiler.getSamplingProfile', (error, result) => {
      if (error || !result || !result.profile) { write({ kind: 'profile-error', t, message: String(error && error.message).slice(0, 200) }); return; }
      const bySite = new Map();
      let total = 0;
      const walk = (node, stack) => {
        const next = [frameName(node.callFrame), ...stack].slice(0, 8);
        if (node.selfSize > 0) {
          total += node.selfSize;
          const key = next.slice(0, 3).join(' <- ');
          const entry = bySite.get(key) || { bytes: 0, stack: next };
          entry.bytes += node.selfSize;
          bySite.set(key, entry);
        }
        for (const child of node.children || []) walk(child, next);
      };
      walk(result.profile.head, []);
      const top = [...bySite.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 30)
        .map(({ bytes, stack }) => ({ MiB: Math.round(bytes / MiB * 10) / 10, stack }));
      profiles += 1;
      const file = `shared-heap-profile-${process.pid}-${String(profiles).padStart(3, '0')}.json`;
      try { fs.writeFileSync(path.join(dir, file), JSON.stringify({ t, used, sampledLiveBytes: total, ...where(), top })); } catch { /* evidence only */ }
      write({ kind: 'profile', t, usedMiB: Math.round(used / MiB), file, sampledLiveMiB: Math.round(total / MiB), top3: top.slice(0, 3) });
    });
  };
  // A fall of four steps or more below the highest step restarts the profile steps. Returns the step of `used`.
  const restart = used => {
    const step = Math.floor(used / STEP);
    if (step + 4 <= highStep) { highStep = step; profiledStep = step; }
    highStep = Math.max(highStep, step);
    return step;
  };
  let last = started;
  let calls = 0;
  let busy = false;
  const sample = reason => {
    if (busy) return;
    busy = true;
    try {
      last = process.hrtime.bigint();
      const heap = v8.getHeapStatistics();
      const memory = process.memoryUsage();
      const t = seconds();
      const used = heap.used_heap_size;
      write({ kind: 'sample', t, reason, heapUsed: used, heapTotal: heap.total_heap_size, heapLimit: heap.heap_size_limit,
        rss: memory.rss, external: memory.external, arrayBuffers: memory.arrayBuffers, sqliteCalls: calls, ...where() });
      const step = restart(used);
      // No profile from the exit handler: the profiler's samples are gone by then.
      if (reason !== 'exit' && used >= profileFrom && step > profiledStep) {
        profiledStep = step;
        profile(used, t);
      }
    } finally { busy = false; }
  };
  const check = () => { if (process.hrtime.bigint() - last >= intervalNs) sample('interval'); };
  const watchDrop = () => { restart(v8.getHeapStatistics().used_heap_size); };
  try {
    const { StatementSync } = require('node:sqlite');
    const proto = StatementSync.prototype;
    for (const name of ['all', 'get', 'run', 'iterate']) {
      const original = proto[name];
      if (typeof original !== 'function') continue;
      proto[name] = function (...args) {
        calls += 1;
        if ((calls & 1023) === 0) { watchDrop(); check(); }
        return original.apply(this, args);
      };
    }
  } catch { /* no node:sqlite: timer samples only */ }
  setInterval(() => { watchDrop(); check(); }, 1000).unref();
  write({ kind: 'config', stepBytes: STEP, intervalMs: Number(intervalNs / 1000000n), profileFromBytes: profileFrom });
  sample('start');
  process.on('exit', code => {
    sample('exit');
    write({ kind: 'exit', t: seconds(), code, profiles, maxRssKiB: process.resourceUsage().maxRSS });
  });
}
