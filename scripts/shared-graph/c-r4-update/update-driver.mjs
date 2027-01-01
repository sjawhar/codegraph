// c-r4-update update driver (plan t3s): runs `codegraph base update` in its own process group under the
// receipt watcher, with the three trace variables and the 2,700 s update deadline.
// Env: CR4_CLI, CR4_REPO, CR4_PARENT_GEN, CR4_TRACE_DIR, CR4_RESULTS, CR4_NAMED_FILE, CR4_UPDATE_DEADLINE,
// CR4_RUN, CR4_JOB, CR4_POD_UID, CR4_COMMIT (the target), CR4_HEAD (the CLI commit, the arm's commit),
// CR4_COLLECTOR_CERT_FILE (agent-infra only: violation record and results are sealed to it),
// CR4_GENERATION (optional: the new generation's UUID, passed as --generation so a stop can name it),
// CR4_STORE (the CLI's store directory, to tell whether that generation was published), CR4_PRELOAD (optional:
// phase-preload.cjs, loaded into the update for the quick_check phase and the CPU profile), CR4_CPU_PROFILE_US,
// CR4_STORE_DIR (tests only: a local directory in place of the bucket).
// Stdout carries counts and states only; the named path and trace contents never reach it.
// SIGTERM (the kubelet at the Job's deadline, through job.sh): the update is stopped and a partial receipt,
// incomplete.json, marked INCOMPLETE with the generation and the phases reached, is created at once; a stop
// at the update deadline writes the same receipt after the update has exited.
import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DirectoryStore, GcsStore, Watcher } from './watcher.mjs';

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export async function runUpdate({ store, cli, args, traces, results, named, identity, deadlineSeconds, killGraceMs = 20_000, pollMs = 200,
  generation = null, published = () => false, preload, cpuProfileUs, termination }) {
  const traceEnv = {
    CODEGRAPH_TRACE_PARSE: join(traces, 'parse.log'),
    CODEGRAPH_TRACE_RESOLVE: join(traces, 'resolved-files'),
    CODEGRAPH_TRACE_SHARED_PHASES: join(traces, 'phases.jsonl'),
  };
  if (preload) {
    traceEnv.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--require ${JSON.stringify(preload)}`].filter(Boolean).join(' ');
    if (cpuProfileUs) Object.assign(traceEnv, { CR4_CPU_PROFILE_US: String(cpuProfileUs), CR4_CPU_PROFILE: join(traces, 'cpu-main.cpuprofile') });
  }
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
    // A SIGTERM leaves the pod 30 s in all: the update gets 3 s before SIGKILL.
    setTimeout(() => kill('SIGKILL'), reason === 'watcher-fatal' ? 0 : reason === 'SIGTERM' ? 3000 : killGraceMs).unref();
  };
  const watcher = new Watcher({
    phaseTrace: traceEnv.CODEGRAPH_TRACE_SHARED_PHASES, resolveTrace: traceEnv.CODEGRAPH_TRACE_RESOLVE,
    named, identity, store, updateStartedAt: startedAt, pollMs, onFatal: () => stop('watcher-fatal'),
  });
  let incomplete;
  const writeIncomplete = (cause) => {
    if (incomplete) return incomplete;
    try { watcher.poll(); } catch { /* the receipts read so far */ }
    const at = new Date();
    const record = {
      kind: 'c-r4-update incomplete', status: 'INCOMPLETE', ...cause, ...identity, generation, published: Boolean(published()),
      ...watcher.reached(), receipts: watcher.sequence, timestamp: at.toISOString(), secondsSinceUpdateStart: (at.getTime() - startedAt) / 1000,
    };
    incomplete = store.create('incomplete.json', Buffer.from(JSON.stringify(record) + '\n')).then((stored) => ({ ...record, stored }),
      (error) => ({ ...record, uploadError: String(error?.message ?? error) }));
    return incomplete;
  };
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  watcher.start();
  const deadline = setTimeout(() => stop('deadline'), deadlineSeconds * 1000);
  const onTerminate = () => { stop('SIGTERM'); writeIncomplete({ signal: 'SIGTERM', stopReason: 'SIGTERM' }); };
  if (termination?.aborted) onTerminate();
  termination?.addEventListener('abort', onTerminate, { once: true });
  const exit = await exited;
  clearTimeout(deadline);
  termination?.removeEventListener('abort', onTerminate);
  const endedAt = Date.now();
  if (stopReason && stopReason !== 'SIGTERM') writeIncomplete({ signal: null, stopReason });
  const incompleteRecord = incomplete ? await incomplete : undefined;
  const summary = await watcher.stop();
  const trace = readTrace(traceEnv.CODEGRAPH_TRACE_RESOLVE);
  const result = {
    ...identity, startedAt: started.startedAt, endedAt: new Date(endedAt).toISOString(),
    wallSeconds: (endedAt - startedAt) / 1000, exit, stopReason: stopReason ?? null, watcher: summary, trace: trace.counts,
    generation, published: Boolean(published()), incomplete: incompleteRecord ?? null,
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
  const termination = new AbortController();
  process.on('SIGTERM', () => termination.abort());
  const identity = { job: env('CR4_JOB'), podUid: env('CR4_POD_UID'), commit: env('CR4_HEAD'), target: env('CR4_COMMIT') };
  const store = process.env.CR4_STORE_DIR
    ? new DirectoryStore(process.env.CR4_STORE_DIR)
    : new GcsStore({ bucket: 'theorem-build-io', prefix: `out/infra/${env('CR4_RUN')}/${identity.job}/${identity.podUid}`,
      collectorCert: process.env.CR4_COLLECTOR_CERT_FILE || undefined });
  const named = readFileSync(env('CR4_NAMED_FILE'), 'utf8');
  const generation = process.env.CR4_GENERATION || null;
  const args = ['base', 'update', '--repo', env('CR4_REPO'), '--parent', env('CR4_PARENT_GEN'), ...(generation ? ['--generation', generation] : [])];
  const manifest = generation && process.env.CR4_STORE ? join(process.env.CR4_STORE, env('CR4_REPO'), 'bases', generation, 'manifest.json') : null;
  const { counts } = await runUpdate({
    store, cli: env('CR4_CLI'), args, generation, published: () => Boolean(manifest && existsSync(manifest)),
    preload: process.env.CR4_PRELOAD || undefined, cpuProfileUs: Number(process.env.CR4_CPU_PROFILE_US || 0) || undefined, termination: termination.signal,
    traces: env('CR4_TRACE_DIR'), results: env('CR4_RESULTS'), named, identity, deadlineSeconds: Number(env('CR4_UPDATE_DEADLINE')),
  });
  console.log(JSON.stringify({ exit: counts.exit, stopReason: counts.stopReason, wallSeconds: counts.wallSeconds,
    watcher: { state: counts.watcher.state, receipts: counts.watcher.receipts, violation: Boolean(counts.watcher.violation) }, trace: counts.trace,
    incomplete: Boolean(counts.incomplete) }));
  if (counts.stopReason === 'SIGTERM') process.exit(143);
  if (counts.watcher.state === 'UNKNOWN') process.exit(4);
  if (counts.stopReason === 'deadline') process.exit(3);
  process.exit(counts.exit.code ?? 1);
}
