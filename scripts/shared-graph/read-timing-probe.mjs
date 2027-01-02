// c-r6 probe (INFRA-6812 L9Heap2; scratch harness, never for landing). The read-timing part's shared overlay
// `sync` is the c-r6 run that ends in V8 heap exhaustion at Node's default heap. This module gives that one sync
// the engine's own records and two preloads, all written at the top of the harness scratch, which the Job's
// observation upload collects (`*.json`, `*.jsonl` at that level), and all appended as they go, so an abort
// leaves them on disk:
// - shared-sync-record.json: codegraph's sync record (route, reason, work counters), written when the sync ends;
// - exits-<pid>.jsonl: codegraph's edit-shape census, one line per keyed-route exit (class, reason, site, sink);
// - shared-phases.jsonl: codegraph's phase trace, one line per finished phase, with the replay work counters;
// - selection-<pid>-<thread>.jsonl: census-selection-probe.cjs, the counts of each keyed selection;
// - shared-heap-<pid>.jsonl and shared-heap-profile-<pid>-<n>.json: read-timing-heap-probe.cjs, the heap over
//   time and sampled heap profiles by allocation site.
// After the sync, pass or fail, one `read-timing probe {json}` line in the log summarises them. Only counts,
// codegraph reason codes, codegraph function names and dist sites are written: no repository path or content.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const READ_TIMING_PRELOADS = ['census-selection-probe.cjs', 'read-timing-heap-probe.cjs']
  .map(name => fileURLToPath(new URL(`./${name}`, import.meta.url)));
export const READ_TIMING_RECORD_ID = 'c-r6-overlay';

export function readTimingProbeTarget(target, scratch) {
  const preloads = READ_TIMING_PRELOADS.map(file => `--require ${JSON.stringify(file)}`);
  return { ...target, env: { ...target.env,
    CODEGRAPH_SYNC_RECORD: join(scratch, 'shared-sync-record.json'),
    CODEGRAPH_SYNC_RECORD_ID: READ_TIMING_RECORD_ID,
    CODEGRAPH_EDIT_SHAPE_CENSUS: scratch,
    CODEGRAPH_TRACE_SHARED_PHASES: join(scratch, 'shared-phases.jsonl'),
    CODEGRAPH_TRACE_REPLAY_WORK: '1',
    CG_CENSUS_PROBE_DIR: scratch,
    CG_HEAP_SAMPLER_DIR: scratch,
    NODE_OPTIONS: [target.env?.NODE_OPTIONS, ...preloads].filter(Boolean).join(' '),
  } };
}

const MiB = 1024 * 1024;
const lines = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
  try { return JSON.parse(line); } catch { return { unreadable: line.slice(0, 120) }; }
});
const matching = (scratch, pattern) => existsSync(scratch)
  ? readdirSync(scratch).filter(name => pattern.test(name)).sort().flatMap(name => lines(join(scratch, name))) : [];

// The summary never throws: a probe that wrote nothing reads as `null` or an empty list, never as a route.
export function summarizeReadTimingProbe(scratch) {
  try {
    const recordFile = join(scratch, 'shared-sync-record.json');
    let record = null;
    if (existsSync(recordFile)) {
      const text = readFileSync(recordFile, 'utf8').trim();
      try { record = text ? JSON.parse(text) : { empty: true }; } catch { record = { unreadable: text.slice(0, 120) }; }
    }
    const exits = matching(scratch, /^exits-\d+\.jsonl$/)
      .map(({ class: kind, reason, site, sink, inSharedSync }) => ({ class: kind, reason, site, sink, inSharedSync }));
    const selectionLines = matching(scratch, /^selection-\d+-\d+\.jsonl$/);
    const selection = selectionLines.filter(line => line.kind === 'selection').map(line => ({
      route: line.route, refusal: line.refusal, producers: line.producers, touchedKeys: line.touchedKeys,
      locationKinds: Object.fromEntries(['name', 'qualified', 'lower-name'].map(kind => [kind, line.touchedKinds?.[kind] ?? 0])),
      work: line.work, changedNodes: line.changedNodes, changedPaths: line.changedPaths, ms: line.ms }));
    const phasesFile = join(scratch, 'shared-phases.jsonl');
    const phases = existsSync(phasesFile) ? lines(phasesFile).map(({ phase, wallMs, ...counters }) => ({
      phase, seconds: Math.round(wallMs) / 1000,
      ...Object.fromEntries(Object.entries(counters).filter(([key, value]) =>
        /^(dependencyProducerVisits|dependencyExactAttempts|rawReferencesVisited|rawReferencePopulation)$/.test(key) && value)),
    })) : [];
    const heapLines = matching(scratch, /^shared-heap-\d+\.jsonl$/);
    const samples = heapLines.filter(line => line.kind === 'sample');
    const peak = samples.reduce((best, line) => (!best || line.heapUsed > best.heapUsed ? line : best), null);
    const profiles = heapLines.filter(line => line.kind === 'profile');
    // A release: the first fall of four sampler steps (1 GiB) or more below the running peak, that peak, and the
    // low after it.
    const release = 4 * (heapLines.find(line => line.kind === 'config')?.stepBytes ?? 256 * MiB);
    let runningPeak = null;
    let low = null;
    for (const line of samples) {
      if (!low) {
        if (!runningPeak || line.heapUsed > runningPeak.heapUsed) runningPeak = line;
        else if (runningPeak.heapUsed - line.heapUsed >= release) low = line;
      } else if (line.heapUsed < low.heapUsed) low = line;
    }
    const firstPeak = low ? runningPeak : null;
    const view = line => line && ({ t: line.t, usedMiB: Math.round(line.heapUsed / MiB), rssMiB: Math.round(line.rss / MiB),
      phasesDone: line.phasesDone, lastPhase: line.lastPhase, exits: line.exits });
    const heap = { samples: samples.length, peak: view(peak), last: view(samples.at(-1)),
      limitMiB: peak ? Math.round(peak.heapLimit / MiB) : null, firstPeak: view(firstPeak), lowAfterFirstPeak: view(low),
      profiles: profiles.length, lastProfile: profiles.at(-1) ?? null,
      exit: heapLines.find(line => line.kind === 'exit') ?? null };
    return { recordId: READ_TIMING_RECORD_ID, record: record && { route: record.route, reason: record.reason,
      counters: record.counters, visited: record.visited, population: record.population, ...(record.empty || record.unreadable
        ? { empty: record.empty, unreadable: record.unreadable } : {}) },
      exits, selectionWrapped: selectionLines.some(line => line.kind === 'wrapped'), selection, phases, heap };
  } catch (error) {
    return { error: String(error?.message ?? error).split('\n')[0].slice(0, 300) };
  }
}

// Runs `sync(target)` with the probe for the read-timing part and prints the summary line after it, pass or
// fail. Any other part runs `sync(target)` unchanged.
export function withReadTimingProbe(enabled, target, scratch, sync, log = console.log) {
  if (!enabled) return sync(target);
  try {
    return sync(readTimingProbeTarget(target, scratch));
  } finally {
    log(`read-timing probe ${JSON.stringify(summarizeReadTimingProbe(scratch))}`);
  }
}
