'use strict';
// Diagnostic preload for the default-heap probe of a shared `codegraph sync` (INFRA-6812, R9 PR b2, L5Heap).
// It does not change the heap limit. For each node:sqlite `.all()` call site it records the SQL text (codegraph's
// own statements, at most 400 characters), the JS call site, the call count, the row total and the largest result;
// it rewrites a small `current-*.json` before every `.all()`, so an abort inside `.all()` leaves that call on disk,
// and it logs every 128 MiB step of V8's used heap with the `.all()` site that was running last, with a sampled
// heap profile (live bytes by allocation site) at each 256 MiB step above 1 GiB. Nothing goes to
// stdout or stderr. Enabled only when CG_HEAP_PROBE_DIR is set and the process is a `sync`.
const fs = require('node:fs');
const path = require('node:path');
const v8 = require('node:v8');
const { threadId } = require('node:worker_threads');

const dir = process.env.CG_HEAP_PROBE_DIR;
if (dir && process.argv.includes('sync')) {
  fs.mkdirSync(dir, { recursive: true });
  const tag = `${process.pid}-${threadId}`;
  const sitesFd = fs.openSync(path.join(dir, `sites-${tag}.jsonl`), 'a');
  const eventsFd = fs.openSync(path.join(dir, `events-${tag}.jsonl`), 'a');
  const currentFd = fs.openSync(path.join(dir, `current-${tag}.json`), 'w');
  const started = process.hrtime.bigint();
  const ms = () => Math.round(Number(process.hrtime.bigint() - started) / 1e3) / 1e3;
  const line = (fd, value) => fs.writeSync(fd, `${JSON.stringify(value)}\n`);
  const STEP = 128 * 1024 * 1024;
  const { StatementSync } = require('node:sqlite');
  const proto = StatementSync.prototype;
  const originalAll = proto.all;
  const sites = new Map();
  const stats = [];
  let allCalls = 0;
  let otherCalls = 0;
  let heapStep = 0;
  let peakHeap = 0;
  let lastSite = -1;
  const frameText = frame => `${frame.getFunctionName() ?? '<anonymous>'} ${frame.getFileName()}:${frame.getLineNumber()}:${frame.getColumnNumber()}`;
  const frames = skip => {
    const savedPrepare = Error.prepareStackTrace;
    const savedLimit = Error.stackTraceLimit;
    Error.prepareStackTrace = (_, structured) => structured;
    Error.stackTraceLimit = 10;
    const holder = {};
    Error.captureStackTrace(holder, skip);
    const result = holder.stack;
    Error.prepareStackTrace = savedPrepare;
    Error.stackTraceLimit = savedLimit;
    return Array.isArray(result) ? result : [];
  };
  // V8's sampling heap profiler (256 KiB interval): at each new 256 MiB step of used heap above 1 GiB, the live
  // sampled bytes by allocation site (function, script, line) with a short allocation stack, top 60 sites.
  let profiling = false;
  let session;
  try {
    const inspector = require('node:inspector');
    session = new inspector.Session();
    session.connect();
    session.post('HeapProfiler.startSampling', { samplingInterval: 262144 }, error => { profiling = !error; });
  } catch { profiling = false; }
  let profileStep = 0;
  const frameName = frame => `${frame.functionName || '<anonymous>'} ${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
  const profile = (used, site) => {
    if (!profiling) return;
    const step = Math.floor(used / (2 * STEP));
    if (used < 1024 * 1024 * 1024 || step <= profileStep) return;
    profileStep = step;
    session.post('HeapProfiler.getSamplingProfile', (error, result) => {
      if (error || !result?.profile) return;
      const bySite = new Map();
      const walk = (node, stack) => {
        const next = [frameName(node.callFrame), ...stack].slice(0, 12);
        if (node.selfSize > 0) {
          const key = next.slice(0, 3).join(' <- ');
          const entry = bySite.get(key) ?? { bytes: 0, stack: next };
          entry.bytes += node.selfSize;
          bySite.set(key, entry);
        }
        for (const child of node.children ?? []) walk(child, next);
      };
      walk(result.profile.head, []);
      let total = 0;
      for (const entry of bySite.values()) total += entry.bytes;
      const top = [...bySite.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 60);
      fs.writeFileSync(path.join(dir, `heap-profile-${tag}-${String(step).padStart(3, '0')}.json`),
        JSON.stringify({ t: ms(), used, site, allCalls, sampledLiveBytes: total, top }));
    });
  };
  const heap = site => {
    const used = v8.getHeapStatistics().used_heap_size;
    if (used > peakHeap) peakHeap = used;
    const step = Math.floor(used / STEP);
    if (step > heapStep) {
      heapStep = step;
      line(eventsFd, { kind: 'heap', t: ms(), used, site, allCalls, otherCalls });
      profile(used, site);
    }
  };
  const current = Buffer.alloc(96, 0x20);
  proto.all = function all(...args) {
    const stack = frames(all);
    const text = stack.slice(0, 10).map(frameText);
    let sql = '';
    try { sql = String(this.sourceSQL ?? '').replace(/\s+/g, ' ').slice(0, 400); } catch { sql = '<no sourceSQL>'; }
    const key = `${sql}\u0000${text.slice(0, 3).join('\u0000')}`;
    let site = sites.get(key);
    if (site === undefined) {
      site = sites.size;
      sites.set(key, site);
      stats[site] = { calls: 0, rows: 0, maxRows: 0, logged: 512 };
      line(sitesFd, { site, t: ms(), sql, stack: text });
    }
    allCalls += 1;
    lastSite = site;
    current.fill(0x20);
    current.write(JSON.stringify({ site, call: allCalls, t: ms() }));
    fs.writeSync(currentFd, current, 0, current.length, 0);
    heap(site);
    const result = originalAll.apply(this, args);
    const entry = stats[site];
    entry.calls += 1;
    const rows = Array.isArray(result) ? result.length : 0;
    entry.rows += rows;
    if (rows > entry.maxRows) entry.maxRows = rows;
    if (rows >= entry.logged * 2) {
      entry.logged = rows;
      line(eventsFd, { kind: 'rows', t: ms(), site, rows, used: v8.getHeapStatistics().used_heap_size });
    }
    heap(site);
    return result;
  };
  for (const name of ['get', 'run', 'iterate']) {
    const original = proto[name];
    proto[name] = function (...args) {
      otherCalls += 1;
      if ((otherCalls & 1023) === 0) heap(lastSite);
      return original.apply(this, args);
    };
  }
  process.on('exit', code => {
    const usage = process.resourceUsage();
    line(eventsFd, { kind: 'exit', t: ms(), code, allCalls, otherCalls, peakSampledHeap: peakHeap,
      heapLimit: v8.getHeapStatistics().heap_size_limit, maxRssKiB: usage.maxRSS,
      sites: stats.map((entry, site) => ({ site, calls: entry.calls, rows: entry.rows, maxRows: entry.maxRows })) });
  });
}

// L5Heap2: the selection-key probe rides on the same preload.
require('./selection-probe.cjs');

// L7HeapSel: the keyed-exit probe (census, stream-preparation inputs, pod-log copies) rides on it too.
require('./keyed-exit-probe.cjs');
