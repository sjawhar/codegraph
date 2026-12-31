// c-r4-update update driver (plan t3s): runs `codegraph base update` in its own process group under the
// receipt watcher, with the three trace variables and the 2,700 s update deadline.
// Env: CR4_CLI, CR4_REPO, CR4_PARENT_GEN, CR4_TRACE_DIR, CR4_RESULTS, CR4_NAMED_FILE, CR4_UPDATE_DEADLINE,
// CR4_RUN, CR4_JOB, CR4_POD_UID, CR4_COMMIT (the target), CR4_HEAD (the CLI commit, the arm's commit),
// CR4_COLLECTOR_CERT_FILE (agent-infra only: violation record and results are sealed to it).
// Stdout carries counts and states only; the named path and trace contents never reach it.
import { spawn } from 'node:child_process';
import { openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GcsStore, Watcher } from './watcher.mjs';

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export async function runUpdate({ store, cli, args, traces, results, named, identity, deadlineSeconds, killGraceMs = 20_000, pollMs = 200 }) {
  const traceEnv = {
    CODEGRAPH_TRACE_PARSE: join(traces, 'parse.log'),
    CODEGRAPH_TRACE_RESOLVE: join(traces, 'resolved-files'),
    CODEGRAPH_TRACE_SHARED_PHASES: join(traces, 'phases.jsonl'),
  };
  const startedAt = Date.now();
  const started = { kind: 'c-r4-update start', ...identity, startedAt: new Date(startedAt).toISOString(),
    deadlineAt: new Date(startedAt + deadlineSeconds * 1000).toISOString(), deadlineSeconds };
  await store.create('started.json', Buffer.from(JSON.stringify(started) + '\n'));
  const out = openSync(join(results, 'update.out'), 'w');
  const err = openSync(join(results, 'update.err'), 'w');
  const child = spawn(cli, args, { detached: true, stdio: ['ignore', out, err], env: { ...process.env, ...traceEnv } });
  let stopReason;
  const kill = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
  const stop = (reason) => {
    if (stopReason) return;
    stopReason = reason;
    kill('SIGTERM');
    setTimeout(() => kill('SIGKILL'), reason === 'watcher-fatal' ? 0 : killGraceMs).unref();
  };
  const watcher = new Watcher({
    phaseTrace: traceEnv.CODEGRAPH_TRACE_SHARED_PHASES, resolveTrace: traceEnv.CODEGRAPH_TRACE_RESOLVE,
    named, identity, store, updateStartedAt: startedAt, pollMs, onFatal: () => stop('watcher-fatal'),
  });
  watcher.start();
  const deadline = setTimeout(() => stop('deadline'), deadlineSeconds * 1000);
  const exit = await new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  clearTimeout(deadline);
  const endedAt = Date.now();
  const summary = await watcher.stop();
  const trace = readTrace(traceEnv.CODEGRAPH_TRACE_RESOLVE);
  const result = {
    ...identity, startedAt: started.startedAt, endedAt: new Date(endedAt).toISOString(),
    wallSeconds: (endedAt - startedAt) / 1000, exit, stopReason: stopReason ?? null, watcher: summary, trace: trace.counts,
  };
  const counts = { ...result, watcher: { ...summary, violation: summary.violation ? { traceLine: summary.violation.traceLine,
    timestamp: summary.violation.timestamp, secondsSinceUpdateStart: summary.violation.secondsSinceUpdateStart,
    stored: summary.violation.stored } : undefined } };
  writeFileSync(join(results, 'result.json'), JSON.stringify(result, null, 1) + '\n');
  writeFileSync(join(results, 'counts.json'), JSON.stringify(counts, null, 1) + '\n');
  return { result, counts };
}

function readTrace(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return { counts: { file: 'missing' } }; }
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  const last = lines.at(-1) ?? '';
  const complete = /^#complete (\d+)$/.exec(last);
  const paths = new Set(complete ? lines.slice(0, -1) : lines.filter(Boolean));
  return { counts: { file: 'present', lines: lines.length, distinct: paths.size, complete: complete ? Number(complete[1]) : null } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const identity = { job: env('CR4_JOB'), podUid: env('CR4_POD_UID'), commit: env('CR4_HEAD'), target: env('CR4_COMMIT') };
  const store = new GcsStore({ bucket: 'theorem-build-io', prefix: `out/infra/${env('CR4_RUN')}/${identity.job}/${identity.podUid}`,
    collectorCert: process.env.CR4_COLLECTOR_CERT_FILE || undefined });
  const named = readFileSync(env('CR4_NAMED_FILE'), 'utf8');
  const { counts } = await runUpdate({
    store, cli: env('CR4_CLI'), args: ['base', 'update', '--repo', env('CR4_REPO'), '--parent', env('CR4_PARENT_GEN')],
    traces: env('CR4_TRACE_DIR'), results: env('CR4_RESULTS'), named, identity, deadlineSeconds: Number(env('CR4_UPDATE_DEADLINE')),
  });
  console.log(JSON.stringify({ exit: counts.exit, stopReason: counts.stopReason, wallSeconds: counts.wallSeconds,
    watcher: { state: counts.watcher.state, receipts: counts.watcher.receipts, violation: Boolean(counts.watcher.violation) }, trace: counts.trace }));
  if (counts.watcher.state === 'UNKNOWN') process.exit(4);
  if (counts.stopReason === 'deadline') process.exit(3);
  process.exit(counts.exit.code ?? 1);
}
