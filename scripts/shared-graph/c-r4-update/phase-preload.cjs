// Preloaded into `codegraph base update` by the c-r4-update driver (NODE_OPTIONS=--require), main thread only.
// (1) The `PRAGMA quick_check` of the seal (verifyBaseInvariants, src/shared/base-invariants.ts) as its own
//     phase: each statement the engine prepares whose SQL runs quick_check is timed when it executes, and a start
//     and a completion line in the engine's own format go to the shared phase trace
//     (CODEGRAPH_TRACE_SHARED_PHASES), from which the receipt watcher uploads their receipts as they happen.
//     Only `prepare` and `exec` are wrapped, so no other statement pays for it.
// (2) With CR4_CPU_PROFILE_US and CR4_CPU_PROFILE, a CPU profile of the main thread at that sampling interval,
//     written when the process exits or is stopped by SIGTERM (the method of T3L5Compose3, "Item 2 answer").
'use strict';
const { appendFileSync, writeFileSync } = require('node:fs');
const { isMainThread } = require('node:worker_threads');

if (isMainThread) {
  const trace = process.env.CODEGRAPH_TRACE_SHARED_PHASES;
  const QUICK_CHECK = /\bquick_check\b/i;
  const line = (entry) => { try { appendFileSync(trace, JSON.stringify(entry) + '\n'); } catch { /* the trace is best effort here */ } };
  const timed = (run) => {
    line({ phase: 'quick_check', event: 'start', wallMs: 0, cpuMicros: 0 });
    const started = performance.now();
    const cpu = process.cpuUsage();
    try { return run(); } finally {
      const used = process.cpuUsage(cpu);
      line({ phase: 'quick_check', event: 'complete', wallMs: performance.now() - started, cpuMicros: used.user + used.system });
    }
  };
  if (trace) {
    const { DatabaseSync } = require('node:sqlite');
    const prepare = DatabaseSync.prototype.prepare;
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.prepare = function prepareObserved(sql, ...rest) {
      const statement = prepare.call(this, sql, ...rest);
      if (typeof sql !== 'string' || !QUICK_CHECK.test(sql)) return statement;
      return new Proxy(statement, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== 'function') return value;
          if (key === 'get' || key === 'all' || key === 'run') return (...args) => timed(() => value.apply(target, args));
          return value.bind(target);
        },
      });
    };
    DatabaseSync.prototype.exec = function execObserved(sql, ...rest) {
      return typeof sql === 'string' && QUICK_CHECK.test(sql) ? timed(() => exec.call(this, sql, ...rest)) : exec.call(this, sql, ...rest);
    };
  }

  const interval = Number(process.env.CR4_CPU_PROFILE_US || 0);
  const output = process.env.CR4_CPU_PROFILE;
  // Only this process writes the profile: a Node child process it starts would inherit NODE_OPTIONS.
  delete process.env.CR4_CPU_PROFILE;
  delete process.env.CR4_CPU_PROFILE_US;
  if (interval > 0 && output) {
    try {
      const inspector = require('node:inspector');
      const session = new inspector.Session();
      session.connect();
      const post = (method, params) => {
        let failure = null;
        let reply;
        session.post(method, params, (error, result) => { failure = error; reply = result; });
        if (failure) throw failure;
        return reply;
      };
      post('Profiler.enable');
      post('Profiler.setSamplingInterval', { interval });
      post('Profiler.start');
      const started = { t: Date.now(), monotonicUs: Number(process.hrtime.bigint() / 1000n), intervalUs: interval };
      let written = false;
      const write = (stopped) => {
        if (written) return;
        written = true;
        try {
          const { profile } = post('Profiler.stop');
          writeFileSync(output, JSON.stringify({ started, stopped: { t: Date.now(), ...stopped }, profile }));
        } catch { /* no profile: the score reports it UNKNOWN */ }
      };
      process.on('exit', (code) => write({ code }));
      // A stopped update (the driver's SIGTERM at the deadline) keeps its profile too. The CLI's own SIGTERM
      // behaviour is unchanged: with no other listener the signal is raised again, so the process still ends by it.
      const onTerm = () => {
        write({ signal: 'SIGTERM' });
        process.removeListener('SIGTERM', onTerm);
        if (process.listenerCount('SIGTERM') === 0) process.kill(process.pid, 'SIGTERM');
      };
      process.on('SIGTERM', onTerm);
    } catch { /* no profile: the score reports it UNKNOWN */ }
  }
}
