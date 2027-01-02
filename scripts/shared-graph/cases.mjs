// `run.mjs --part cases --repo LOCAL_CLONE --cases FILE [--stock-cli PATH]`:
// ruling 136 (a) and (e) on real merges (runbook rows C14 and C18).
//
// The case list is an input file, never part of this source (ruling 212):
// { "version": 1, "repo": "<normalized origin>", "cases": [{ "label", "base", "merge" }] }.
// Each case checks out `base` and stages the bytes `merge` has for every path
// that differs between them, so a shared `sync` indexes exactly that merge.
// `base` must be an ancestor of `merge` (for a pull request: its first parent).
//
// Per case, against a base built from `base` in the case's own store:
// - timing: trialsPerEdit (5) interleaved pairs of shared and stock `sync`, each
//   from the same seeded state, with no trace, snapshot or preload in the
//   environment. Ruling 136 (a) needs each shared time under 1.5 times its paired
//   stock time (UNKNOWN without a stock CLI); the medians and their ratio are
//   reported beside it, and the ruling 136 (e) estimate is the shared median
//   against 20 s. Each run then shows the clause can FAIL (the slice 3
//   harness's red control): a shared sync delayed to 1.5 times a fresh stock
//   sync plus 1 s, judged by the same judgeTiming in place of trial 1, must be
//   FAIL, or the clause is UNKNOWN;
// - work: one traced companion `sync` with CODEGRAPH_TRACE_REPLAY_WORK=1 and the
//   case-work.cjs preload. Positive incremental work on the keyed route passes;
//   a fallback (its reason named) or a whole-population pass fails; no replay
//   attempt recorded, work the engine did not measure, or no raw reference
//   population (absent, not a count, or 0) is UNKNOWN, never PASS;
// - parity: one companion `sync` and one fresh `init` with phase snapshots, then
//   rows at raw, post-extract, resolve-and-link and final, the reopened
//   publication (the overlay attached to its base), and CLI bytes. A mismatch is
//   FAIL and names its boundary;
// - the ruling 191a record of each timed shared sync, bound and scored by b1's
//   timed-run-gate.mjs where the harness carries it: FAIL on a route or counter
//   failure, and, as 191a item 2 says, FAIL when a record is missing, partial
//   or unreadable, or the harness has no scorer to read it; PASS only when the
//   item 3 controls (a whole-graph evaluation injected, a record removed, a
//   record corrupted) each fail the run.
// Every candidate and stock `sync` and `init` runs under sync-memory.mjs: a shared
// one that ends by a signal or with V8 heap text is FAIL SYNC_ABORTED (C26), and
// the case stops there. No run sets --max-old-space-size.
//
// Outputs at the top of the harness scratch, where the Job's observation archive
// takes them: `cases.json` (the overall verdict and one line per case) and
// `case-<n>.json` (case n's full record). The checkout, stores, seeds, phase
// snapshots, traces and command streams stay in the private `case-<n>/` folder.
// Stdout, stderr and those two outputs name a case by its index only: its label,
// base and merge stay in `case-<n>/identity.json`, and every reason and stack is
// redacted of them first (rulings 102 and 145; L1).
// The process exits 0 for PASS, 1 for FAIL and 2 for UNKNOWN.
import assert from 'node:assert/strict';
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isCheckFailure } from './check-failure.mjs';
import { applyMergeEdit, indexedEdit, trialsPerEdit } from './edit-sample.mjs';
import { fileDifferences, sourcePath } from './fixtures.mjs';
import { checkOrigins, compareRows, compareStreams } from './rows.mjs';
import { syncMemory } from './sync-memory.mjs';
import { runWithDelay } from './timed-control.mjs';

const require = createRequire(import.meta.url);
export const CASE_WORK_PRELOAD = fileURLToPath(new URL('./case-work.cjs', import.meta.url));
export const BOUNDARIES = ['raw', 'post-extract', 'resolve-and-link', 'final', 'reopened', 'cli'];
// The clauses a case's state folds beside its boundaries, each a field of the case record (runCase).
export const CLAUSES = ['work', 'ratio', 'syncRecord'];
const PHASES = BOUNDARIES.slice(0, 4);
// Ruling 136 (a): "each shared time under 1.5x its paired stock", judged per pair.
export const RATIO_LIMIT = 1.5;
// Ruling 136 (e): "A valid paired median above 20 s misses it."
export const ESTIMATE_SECONDS = 20;
const commitId = /^[0-9a-f]{40}$/;
const caseLabel = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const init = ['init', '--yes', '--local-only'];
const firstLine = value => String(value ?? '').split('\n')[0];
const isCount = value => Number.isSafeInteger(value) && value >= 0;
// The counters that tell keyed work from a whole-population pass (H1).
const POPULATION = ['rawReferencePopulation', 'rawReferencesVisited', 'sealReferencesVisited'];

export function combine(states) {
  if (states.includes('FAIL')) return 'FAIL';
  return states.length > 0 && states.every(state => state === 'PASS') ? 'PASS' : 'UNKNOWN';
}

export function readCaseList(file, repo) {
  let list;
  try {
    list = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // The parser's message quotes the file's text.
    assert.fail('UNKNOWN: the case list is not readable JSON');
  }
  assert.equal(list?.version, 1, 'UNKNOWN: the case list is not version 1');
  assert.equal(list.repo, repo, `UNKNOWN: the case list names ${list.repo}, not the clone's repository ${repo}`);
  assert(Array.isArray(list.cases), 'UNKNOWN: the case list has no cases array');
  for (const [i, entry] of list.cases.entries()) {
    assert(caseLabel.test(entry?.label ?? ''), `UNKNOWN: case ${i + 1}'s label is not 1 to 64 letters, digits, dots, underscores or hyphens`);
    assert(commitId.test(entry.base ?? '') && commitId.test(entry.merge ?? '') && entry.base !== entry.merge,
      `UNKNOWN: case ${i + 1} needs distinct full base and merge commit IDs`);
  }
  assert.equal(new Set(list.cases.map(entry => entry.label)).size, list.cases.length, 'UNKNOWN: duplicate case label');
  return list.cases;
}

// Replaces each case's label, and each run of hex that starts with 7 or more
// characters of its base or merge, in text bound for stdout, stderr or an
// observation file (L1).
export function redactor(entries) {
  const patterns = entries.flatMap(({ label, base, merge }, i) => [
    ...[base, merge].filter(commit => typeof commit === 'string' && commit.length >= 7)
      .map(commit => [new RegExp(`${commit.slice(0, 7).replace(/[^0-9A-Za-z]/g, '')}[0-9a-f]*`, 'gi'), `<case ${i + 1} commit>`]),
    ...(label ? [[new RegExp(String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), `<case ${i + 1} label>`]] : []),
  ]);
  return value => patterns.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), String(value ?? ''));
}

// What the engine's work records say, field by field. Every field the engine
// writes into a replay's ReplayWork (src/shared/replay-facts.ts at composition
// 14dd3352 and at the part branches b1 f397d53a, b2 70d00f18, c2 43fd3200, c3
// 9f13290f and c4 b81f26f2) and every key settleBundleSynthesis returns
// (src/shared/replay-bundle-synthesis.ts) is classified here from where the
// engine sets it. A field, key or value outside these tables is one the check
// cannot classify, so the work is UNKNOWN naming it (closed world, M1). A field
// the engine leaves out is not read: b2 deletes the group counters.
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const join2 = (path, key) => path ? `${path}.${key}` : key;
const unclassified = (out, path, value, what = '') => out.unclassified.push(`${path} ${JSON.stringify(value ?? null)}${what}`);
const count = (value, path, out) => { if (!isCount(value)) unclassified(out, path, value, ' is not a count'); };
const flag = (value, path, out) => { if (typeof value !== 'boolean') unclassified(out, path, value, ' is not a boolean'); };
const text = (value, path, out) => { if (typeof value !== 'string') unclassified(out, path, value, ' is not text'); };
const word = words => (value, path, out) => { if (!words.includes(value)) unclassified(out, path, value); };
// Accounting the check keeps but does not judge (lists, sets and names).
const accounting = () => {};
// Read by the measured-population check in judgeWork (H1).
const readBelow = () => {};
const fields = shape => (value, path, out) => {
  if (!isObject(value)) return unclassified(out, path, value, ' is not an object');
  for (const [key, inner] of Object.entries(value)) {
    if (inner === undefined) continue;
    if (Object.hasOwn(shape, key)) shape[key](inner, join2(path, key), out);
    else out.unclassified.push(join2(path, key));
  }
};
// `used` is incremental work; `fallback` left the keyed route (affected: replay-affected-references.ts;
// transitive: replay.ts and replay-transitive-references.ts).
const execution = (name, used) => (value, path, out) => {
  if (value?.result === 'fallback') {
    out.fallback.push(`${name} fallback (${value.reason ?? 'no reason'})`);
    return fields({ result: accounting, reason: text })(value, path, out);
  }
  if (value?.result === 'used') return fields({ result: accounting, ...used })(value, path, out);
  unclassified(out, join2(path, 'result'), value?.result);
};
const names = (value, path, out) => {
  if (!Array.isArray(value) || !value.every(name => typeof name === 'string')) unclassified(out, path, value, ' is not a list of names');
};
// SynthesisWork (c3, c4): a partition named '' or '#domain' is the pass's whole domain.
const synthesisWork = (value, path, out) => fields({
  activitySeeks: count,
  passes: (passes, passesPath) => {
    if (!isObject(passes)) return unclassified(out, passesPath, passes, ' is not an object');
    for (const [name, pass] of Object.entries(passes)) {
      fields({ active: flag, partitionsSelected: names, partitionsEvaluated: names, evaluatorCalls: count })(pass, join2(passesPath, name), out);
      const partitions = ['partitionsSelected', 'partitionsEvaluated'].flatMap(key => Array.isArray(pass?.[key]) ? pass[key] : []);
      for (const partition of new Set(partitions.filter(partition => partition === '' || partition === '#domain'))) {
        out.wholePopulation.push(`synthesis pass ${name} partition ${JSON.stringify(partition)}`);
      }
    }
  },
})(value, path, out);
const REPLAY_WORK = fields({
  // b2 builds production work with grouped = false: not a forced exact replay.
  grouped: flag,
  measured: readBelow,
  groupsAdmitted: count, groupReferencesAdmitted: count, rawEdgeGroupsAdmitted: count,
  // References not admitted to group reuse are resolved exactly (replay-reference-groups.ts).
  groupRejections: fields({ noProof: count, contactChanged: count, batchChanged: count, probeChanged: count }),
  // A non-null fallback makes planAffectedExecution give up the affected route (replay-affected-references.ts).
  affectedReferences: fields({ postingsVisited: count, producers: count, fallback: (value, path, out) => {
    if (typeof value === 'string') out.fallback.push(`affectedReferences fallback (${value})`);
    else if (value !== null) unclassified(out, path, value);
  } }),
  // The overlay seek sets its word on success too (overlay-reference-dependencies.ts); its route is affectedExecution.
  overlayAffectedReferences: fields({ postingsVisited: count, producers: count, pathsCompared: count, pathsVisited: count,
    fallback: word(['missing-overlay-proof', 'incomplete-overlay-proof', 'missing-changed-paths']) }),
  affectedExecution: execution('affectedExecution', { producers: count, retainedProducersCopied: count,
    retainedPostingsCopied: count, retainedEdgePayloadsCopied: count }),
  sparsePublicationFallback: (value, path, out) => out.fallback.push(`sparsePublicationFallback (${value})`),
  transitiveExecution: execution('transitiveExecution', { directProducers: accounting, edgeProducers: accounting,
    edgeKeysVisited: count, edgePostingsVisited: count, directPostingsVisited: count, producerRowsVisited: count, edgeQueries: count,
    edgeRowsVisited: count }),
  dependencyExecution: (value, path, out) => {
    fields({ route: word(['keyed', 'fallback']), producerVisits: count, postingReads: count, exactAttempts: count, donorBytes: count,
      reason: text })(value, path, out);
    if (value?.route === 'fallback' || value?.reason !== undefined) out.fallback.push(`dependencyExecution fallback (${value.reason ?? 'no reason'})`);
    else if (value?.route === 'keyed') {
      out.keyedWork += [value.producerVisits, value.postingReads, value.exactAttempts].reduce((sum, n) => sum + (isCount(n) ? n : 0), 0);
    }
  },
  dependencySelection: fields({ keys: count, basePostings: count, overlayPostings: count, producers: accounting, changedNodes: accounting,
    changedOccurrences: count, changedLookups: accounting, existingFiles: flag, alignedSlots: accounting, candidateRows: count }),
  // "All eligible paths are affected when the C/C++ language gate flips" (scoped-c-fnptr-synthesis.ts).
  cFnPtr: fields({ evaluatedFiles: count, evaluationRounds: count, postingRows: count, externalProbeRevalidations: count,
    proposalsReplaced: count, languageGateMembers: (value, path, out) => {
      count(value, path, out);
      if (isCount(value) && value > 0) out.wholePopulation.push(`cFnPtr languageGateMembers ${value}`);
    } }),
  synthesis: synthesisWork,
  rawReferencePopulation: readBelow, rawReferencesVisited: readBelow, sealReferencesVisited: readBelow,
  tempReferencesWritten: count, mainReferencesWritten: count, edgeInsertAttempts: count, baseEdgesActivated: count,
  mainEdgesWritten: count, sealEdgesVisited: count,
  // `unavailable` and `mismatch` run the Go func-field pass's exact evaluator (go-func-field-replay.ts).
  goFuncField: (value, path, out) => {
    fields({ result: word(['not-attempted', 'reused', 'unavailable', 'mismatch']), changedInput: text, checks: count, edgeSeeks: count,
      nodeSeeks: count, proposals: count })(value, path, out);
    if (value?.result === 'unavailable' || value?.result === 'mismatch') out.fallback.push(`goFuncField ${value.result}`);
  },
});
const passList = label => (value, path, out) => {
  if (!Array.isArray(value) || !value.every(name => typeof name === 'string')) return unclassified(out, path, value, ' is not a list of names');
  if (value.length) out.wholePopulation.push(`bundle synthesis ${label} ${JSON.stringify(value)}`);
};
const SYNTHESIS_RESULT = {
  derivedPartitions: (value, path, out) => count(value?.length, `${path}.length`, out),
  proposalReplacements: (value, path, out) => count(value?.length, `${path}.length`, out),
  writes: count,
  // Passes the scoped settlement left unsettled, and passes that read globally.
  unscopedPasses: passList('left unscoped passes'),
  globalPasses: passList('ran global passes'),
  work: fields({ priorProposals: accounting, derivedPostings: accounting, goOwnership: accounting, emitter: accounting,
    goFuncFieldReuse: word(['not-checked', 'overlay-replaced', 'affected', 'unavailable', 'unaffected']), constAlias: accounting,
    synthesis: synthesisWork }),
};
const RECEIPTS = ['preload', 'missing-export', 'replayOverlay', 'settleBundleSynthesis', 'synthesizeCallbackEdges'];

// Judges the companion's replay work (records written by case-work.cjs).
export function judgeWork(records, exit) {
  const attempts = records.filter(row => row.type === 'replayOverlay');
  const synthesis = records.filter(row => row.type === 'settleBundleSynthesis' || row.type === 'synthesizeCallbackEdges');
  const fallback = [];
  const wholePopulation = [];
  const unmeasured = [];
  const unknownFields = [];
  let keyedWork = 0;
  const classify = (at, judge, value) => {
    const out = { fallback: [], wholePopulation: [], unclassified: [], keyedWork: 0 };
    judge(value, '', out);
    fallback.push(...out.fallback.map(reason => `${at}: ${reason}`));
    wholePopulation.push(...out.wholePopulation.map(reason => `${at}: ${reason}`));
    unknownFields.push(...[...new Set(out.unclassified)].map(field => `${at}: ${field}`));
    keyedWork += out.keyedWork;
  };
  for (const [i, { work }] of attempts.entries()) {
    if (!work) continue;
    const at = `attempt ${i + 1}`;
    if (work.measured !== true) unmeasured.push(`${at}: replay work not measured (measured ${JSON.stringify(work.measured ?? null)})`);
    const notCounts = POPULATION.filter(key => !isCount(work[key]));
    if (notCounts.length) unmeasured.push(`${at}: ${notCounts.map(key => `${key} ${JSON.stringify(work[key] ?? null)}`).join(', ')} is not a count`);
    else if (work.rawReferencePopulation === 0) unmeasured.push(`${at}: raw reference population 0`);
    classify(at, REPLAY_WORK, work);
    const visited = Math.max(work.rawReferencesVisited ?? 0, work.sealReferencesVisited ?? 0);
    if (work.rawReferencePopulation > 0 && visited >= work.rawReferencePopulation) {
      wholePopulation.push(`${at}: visited ${visited} of ${work.rawReferencePopulation} raw references`);
    }
  }
  for (const [j, row] of synthesis.entries()) {
    const at = `synthesis ${j + 1}`;
    if (row.type === 'synthesizeCallbackEdges') wholePopulation.push(`${at}: the whole-graph callback synthesis ran`);
    else if (!Array.isArray(row.keys)) unknownFields.push(`${at}: the record lists no result keys`);
    else {
      classify(at, (value, path, out) => {
        for (const key of row.keys) if (!Object.hasOwn(SYNTHESIS_RESULT, key)) out.unclassified.push(key);
        fields(SYNTHESIS_RESULT)(value, path, out);
      }, row.result);
    }
  }
  for (const row of records) {
    if (!RECEIPTS.includes(row.type) && !String(row.type).endsWith('-error')) unknownFields.push(`receipt type ${JSON.stringify(row.type ?? null)}`);
  }
  // The whole work records stay in the case record (M1).
  const verdict = (state, reason) => ({ state, reason, attempts: attempts.length, keyedWork, fallback, wholePopulation, unmeasured,
    unclassified: unknownFields, replayWork: attempts.map(({ work }) => work ?? null),
    synthesis: synthesis.map(({ pid, ...row }) => row) });
  if (exit !== 0) return verdict('UNKNOWN', `the traced companion sync exited ${exit}`);
  if (!records.some(row => row.type === 'preload')) return verdict('UNKNOWN', 'the replay preload did not run');
  const missing = records.filter(row => row.type === 'missing-export').map(row => `${row.module} ${row.key}`);
  if (missing.length) return verdict('UNKNOWN', `the bundle lacks ${missing.join(', ')}`);
  const errors = records.filter(row => String(row.type).endsWith('-error')).map(row => `${row.type}: ${row.message}`);
  if (errors.length) return verdict('UNKNOWN', errors.join('; '));
  if (!attempts.length) return verdict('UNKNOWN', 'no replay attempt recorded');
  if (attempts.some(({ work }) => !work)) return verdict('UNKNOWN', 'a replay attempt recorded no counters');
  if (fallback.length || wholePopulation.length) return verdict('FAIL', [...fallback, ...wholePopulation].join('; '));
  if (unmeasured.length) return verdict('UNKNOWN', unmeasured.join('; '));
  if (unknownFields.length) return verdict('UNKNOWN', `the check cannot classify ${unknownFields.join('; ')}`);
  if (keyedWork > 0) return verdict('PASS', `keyed incremental work ${keyedWork}`);
  return verdict('FAIL', 'no positive incremental work on the keyed route');
}

// A timed sync as runCase records it (`{ seconds, exit, signal }`), measured: it exited 0, no signal ended it, and
// it took a finite positive time. The timer (peak-rss.py) records an exit status or the signal that ended the
// sync, never both: a record that states a signal, beside exit 0 or not, or that states neither, measured nothing.
const measuredSync = sync => sync !== null && typeof sync === 'object' && sync.exit === 0
  && (sync.signal === null || sync.signal === undefined)
  && typeof sync.seconds === 'number' && Number.isFinite(sync.seconds) && sync.seconds > 0;

// Judges the timed pairs (samples of the timing stage). The (e) estimate compares
// the shared median with 20 s; the (a) clause needs each pair's shared time under
// 1.5 times that pair's stock time, and reports the ratio of the medians beside it.
// A pair is a measurement only as runCase writes a finished one: trial n at place
// n, `checked` true (it finished and indexed the merge), and each arm's sync exited
// 0, no signal ended it, in a finite positive time (measuredSync). A pair missing,
// repeated or out of place, or any other pair, leaves all three UNKNOWN; without
// a stock arm the clause is UNKNOWN.
// route-canary.cjs judges a record's pairs again with this same rule.
export function judgeTiming(samples, stock) {
  const unknown = reason => ({
    timing: { state: 'UNKNOWN', samples, reason },
    ratio: { state: 'UNKNOWN', limit: RATIO_LIMIT, reason },
    estimate: { state: 'UNKNOWN', limitSeconds: ESTIMATE_SECONDS, reason },
  });
  const arms = stock ? ['shared', 'stock'] : ['shared'];
  if (!Array.isArray(samples) || samples.length !== trialsPerEdit
    || !samples.every((pair, i) => pair?.trial === i + 1 && pair.checked === true
      && arms.every(name => measuredSync(pair.arms?.[name])))) {
    return unknown(`not every one of ${trialsPerEdit} timed pairs finished and indexed the merge, `
      + `trials 1 to ${trialsPerEdit} in order, each sync exited 0, no signal ending it, in a positive time`);
  }
  const median = name => samples.map(({ arms }) => arms[name].seconds).sort((a, b) => a - b)[Math.floor(trialsPerEdit / 2)];
  const sharedMedianSeconds = median('shared');
  const timing = { state: 'MEASURED', samples, sharedMedianSeconds };
  const estimate = { state: sharedMedianSeconds <= ESTIMATE_SECONDS ? 'MET' : 'MISSED', sharedMedianSeconds, limitSeconds: ESTIMATE_SECONDS };
  if (!stock) return { timing, estimate, ratio: { state: 'UNKNOWN', limit: RATIO_LIMIT, reason: 'no stock CLI was given (--stock-cli)' } };
  timing.stockMedianSeconds = median('stock');
  const pairs = samples.map(({ trial, arms }) => ({ trial, value: arms.shared.seconds / arms.stock.seconds }));
  const over = pairs.filter(({ value }) => !(value < RATIO_LIMIT));
  const value = sharedMedianSeconds / timing.stockMedianSeconds;
  const medians = `shared median ${sharedMedianSeconds.toFixed(3)} s is ${value.toFixed(3)} times stock ${timing.stockMedianSeconds.toFixed(3)} s`;
  return { timing, estimate, ratio: { state: over.length ? 'FAIL' : 'PASS', value, pairs, limit: RATIO_LIMIT,
    reason: over.length
      ? `${over.map(({ trial, value }) => `trial ${trial} shared is ${value.toFixed(3)} times its paired stock`).join(', ')}; ${medians}`
      : `every shared time is under ${RATIO_LIMIT} times its paired stock; ${medians}` } };
}

// The 1.5x clause's red control (M2 (a), the slice 3 harness's case.mjs 231-241):
// a shared sync delayed to 1.5 times a fresh stock sync plus 1 s, judged by
// judgeTiming in place of trial 1. Pair 1 takes the two control syncs' own times,
// exits and signals, so judgeTiming measures them by the rule it measures a timed
// pair by (measuredSync): over a sync that failed or measured nothing, the judged
// state is UNKNOWN with no pair. The delay is set only from a measured stock
// time, else it is null. It rejected the delayed sync only when the clause FAILs
// that pair (so both syncs were measured) and the shared one took at least the
// delay. `stockRun` and `sharedRun` are each `{ seconds, status, signal }`. The
// record keeps what it returns; route-canary.cjs judges the record again with it.
const timingControlDelay = stockSeconds => RATIO_LIMIT * stockSeconds + 1;
export function judgeTimingControl(samples, stockRun, sharedRun) {
  const sync = run => ({ seconds: run?.seconds, exit: run?.status, signal: run?.signal ?? null });
  const stock = sync(stockRun);
  const shared = sync(sharedRun);
  const delay = measuredSync(stock) ? timingControlDelay(stock.seconds) : null;
  const control = Array.isArray(samples) ? samples.map((pair, i) => i > 0 ? pair : { ...pair,
    arms: { shared: { ...pair?.arms?.shared, ...shared }, stock: { ...pair?.arms?.stock, ...stock } } })
    : samples;
  const judged = judgeTiming(control, true).ratio;
  return { delay, stockSeconds: stock.seconds, sharedSeconds: shared.seconds,
    exits: { stock: stock.exit, shared: shared.exit }, signals: { stock: stock.signal, shared: shared.signal },
    judged: { state: judged.state, pair: judged.pairs?.[0] ?? null },
    rejected: judged.state === 'FAIL' && shared.seconds >= delay && judged.pairs[0].value >= RATIO_LIMIT };
}

// Ruling 191a asks for a record of each timed shared sync. The engine names that
// record's file with CODEGRAPH_SYNC_RECORD; a bundle without the name writes none.
function engineNamesSyncRecord(dist) {
  const files = readdirSync(dist, { recursive: true }).filter(file => file.endsWith('.js'));
  return files.some(file => readFileSync(join(dist, file), 'utf8').includes('CODEGRAPH_SYNC_RECORD'));
}

// The record scorer is b1's timed-run-gate.mjs (infra-6812/r9-part-b1-refusals);
// the harness loads it only where it carries the file.
async function loadSyncRecordGate() {
  try {
    return await import('./timed-run-gate.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes('timed-run-gate.mjs')) return null;
    throw error;
  }
}

const RULING_191A = 'ruling 191a item 2: a missing, partial or unreadable record makes the run UNKNOWN, and an UNKNOWN run fails the gate';
// `verdict` is b1's syncRecordLedger(...).verdict() over the case's timed shared
// syncs; `controls` the 191a item 3 controls, each `{ name, rejected }`.
export function judgeSyncRecords({ gate, engineNamesRecord, verdict, controls = [] }) {
  const engine = engineNamesRecord ? '' : '; the engine writes no record (its bundle has no CODEGRAPH_SYNC_RECORD)';
  if (!gate) {
    return { state: 'FAIL', reason: `${RULING_191A}; no timed sync's record was read: the harness has no ruling 191a scorer (timed-run-gate.mjs)${engine}` };
  }
  const scored = { failures: verdict.failures, unknowns: verdict.unknowns, syncs: verdict.syncs, controls };
  if (verdict.state === 'FAIL') return { state: 'FAIL', reason: `ruling 191a: ${verdict.failures.join(', ')}`, ...scored };
  if (verdict.state !== 'PASS') return { state: 'FAIL', reason: `${RULING_191A}: ${verdict.unknowns.join(', ')}${engine}`, ...scored };
  const blind = controls.filter(({ rejected }) => rejected !== true).map(({ name }) => name);
  if (!controls.length || blind.length) {
    return { state: 'UNKNOWN', reason: `ruling 191a item 3: the record scorer did not reject ${blind.join(', ') || 'a control (none ran)'}`, ...scored };
  }
  return { state: 'PASS', reason: `every timed shared sync's record passed; the scorer rejected ${controls.map(({ name }) => name).join(', ')}`, ...scored };
}

// Review 5: the CLI's JSON query reads up to five times its limit, plus five, in
// full-text rows and spreads their scores into one Math.max call (src/db/queries.ts
// searchNodes, searchNodesFTS; the CLI asks for one more than --limit), which the
// release runtime refuses past about 125,000 arguments. The cli boundary's query
// asks for at most this many matches, so the CLI reads at most 5,005 rows whatever
// the index holds.
export const CLI_QUERY_LIMIT = 1000;

// The number of commands the cli boundary compares on both arms (runCase, which
// asserts its list has this many), and so the count its PASS records. The route
// summary (route-canary.cjs) reads this declaration as text and counts a cli
// PASS only beside this many commands compared.
export const CLI_COMMANDS = 13;

// The CLI's full-text query for a name (src/db/queries.ts searchNodesFTS): each
// word of it a prefix phrase, joined by OR. '' when the name holds no word the CLI
// searches for (only AND, OR, NOT or NEAR): the CLI then runs no full-text query.
function fullTextQuery(name) {
  return name.replace(/::/g, ' ').replace(/['"*():^]/g, ' ').split(/\s+/)
    .filter(term => term.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(term)).map(term => `"${term}"*`).join(' OR ');
}

// The node the cli boundary reads, from the fresh index `database`: a function or
// method of the changed files `paths` whose name starts with a letter, in the
// order of `paths` and then by line. Of those, the first whose full-text matches
// of its kind number at most CLI_QUERY_LIMIT, so that its JSON query (jsonQuery)
// lists every match and with them the node; else the first, whose bounded answer
// cliUnanswered judges. A name the CLI runs no full-text query for has no count
// and is passed over. Returns { id, name, kind, file, line }, or undefined when
// the changed files hold no such node.
export function cliSymbol(database, paths) {
  const named = database.prepare(`SELECT id, name, kind, file_path AS file, start_line AS line FROM nodes
    WHERE kind IN ('function', 'method') AND name GLOB '[A-Za-z]*' AND file_path = ? ORDER BY start_line, id`);
  const matches = database.prepare(`SELECT count(*) AS count FROM (SELECT 1 FROM nodes_fts
    CROSS JOIN nodes ON nodes.rowid = nodes_fts.rowid WHERE nodes_fts MATCH ? AND nodes.kind = ? LIMIT ?)`);
  const all = paths.flatMap(path => named.all(path));
  const within = ({ name, kind }) => {
    const query = fullTextQuery(name);
    return query !== '' && matches.get(query, kind, CLI_QUERY_LIMIT + 1).count <= CLI_QUERY_LIMIT;
  };
  return all.find(within) ?? all[0];
}

// The JSON query the cli boundary runs on both arms for `symbol`: its name, of its
// kind, up to CLI_QUERY_LIMIT matches (the CLI's default is 10, and a crowded name
// has more namesakes than that). --json stays the third word.
export function jsonQuery(symbol) {
  return ['query', symbol.name, '--json', '--kind', symbol.kind, '--limit', String(CLI_QUERY_LIMIT)];
}

// Ruling 112: a CLI command's bytes are evidence only when the fresh arm answered
// it. Every success path of the CLI exits 0 and prints its answer, a notice
// included, on stdout; an error goes to stderr with exit 1 (src/bin/codegraph.ts
// success, info, warn, error). One command's nonzero exit is its answer:
// `cycles` "exits 1 when there are any" circular imports, and with --json its
// stdout is then { count, cycles } with count > 0. The case reads the node it
// queries from the fresh index, `symbol` ({ id, name, kind, file, line }, cliSymbol),
// and asks for up to CLI_QUERY_LIMIT nodes of its kind (jsonQuery), so
// `query <symbol> --json` answers only when its list of matches (each
// { node, ...match }) holds that node, its id, name, kind, file and first line:
// `[]`, or a node of that name with another id, file or line, is no answer there,
// and without `symbol` a JSON query has none. Other empty answers stand (no
// callers, no cycles). Returns null for an answer, else why the result is not one.
export function cliUnanswered(args, result, symbol = null) {
  const exit = `exit ${result.status ?? result.signal}`;
  if (args[0] === 'cycles' && args.includes('--json')) {
    let answer;
    try {
      answer = JSON.parse(result.stdout.toString());
    } catch {
      return `${exit} without its JSON`;
    }
    if (!isCount(answer?.count) || !Array.isArray(answer.cycles) || answer.cycles.length !== answer.count) {
      return `${exit} without a count of its cycles`;
    }
    return result.status === (answer.count > 0 ? 1 : 0) ? null : `${exit} with ${answer.count} cycles`;
  }
  if (result.status !== 0) return exit;
  if (result.stdout.length === 0) return `${exit} with no output`;
  if (args[0] === 'query' && args.includes('--json')) {
    let matches;
    try {
      matches = JSON.parse(result.stdout.toString());
    } catch {
      return `${exit} without its JSON`;
    }
    const selected = node => symbol !== null && node?.name === args[1] && node.id === symbol.id && node.kind === symbol.kind
      && node.filePath === symbol.file && node.startLine === symbol.line;
    if (!Array.isArray(matches) || !matches.some(match => selected(match?.node))) {
      return `${exit} without the node it looked up`;
    }
  }
  return null;
}

function executable(file) {
  const path = realpathSync(file);
  accessSync(path, constants.X_OK);
  return path;
}

export async function runCases({ run, isolatedEnv, configure, branch }, options) {
  assert(options.repo && options.cases, 'UNKNOWN: --part cases requires --repo LOCAL_CLONE and --cases FILE');
  assert(!options.from && !options.to && !options.scenario && !options.performance,
    '--part cases reads its commits from --cases; --from, --to, --scenario and --performance do not apply');
  const cli = executable(options.cli);
  const dist = options.dist ? realpathSync(options.dist) : join(dirname(dirname(cli)), 'lib', 'dist');
  const stockCli = options['stock-cli'] ? executable(options['stock-cli']) : null;
  if (stockCli) assert(stockCli !== cli, 'stock and candidate CLI must be distinct');
  const { DatabaseConnection } = require(join(dist, 'db', 'index.js'));
  const { normalizeOrigin } = require(join(dist, 'shared', 'config.js'));
  const { compareSnapshot } = require(join(dist, 'shared', 'snapshot.js'));
  assert.equal(typeof DatabaseConnection.openShared, 'function', 'bundle does not contain the shared database attachment');

  const scratch = mkdtempSync(join(realpathSync(options.scratch ?? tmpdir()), 'codegraph-shared-'));
  console.log(`Private scratch retained at ${scratch}`);
  process.env.SQLITE_TMPDIR = scratch;
  const write = (name, value) => writeFileSync(join(scratch, name), `${JSON.stringify(value, null, 2)}\n`);
  const summary = { version: 1, state: 'UNKNOWN', startedAt: new Date().toISOString(), cli, stockCli, cases: [],
    sealAges: { state: 'UNKNOWN', reason: 'seal ages not defined in the sources' } };
  let stage = null;
  const memory = syncMemory({ run, cli, stockCli, stage: () => stage });
  const ctx = { run, memory, isolatedEnv, configure, branch, cli, dist, stockCli, DatabaseConnection, compareSnapshot,
    scratch, write, setStage: name => { stage = name; }, redact: value => String(value ?? '') };
  try {
    ctx.supplied = realpathSync(options.repo);
    const env = isolatedEnv(scratch, 'git');
    ctx.origin = run('git', ['-c', 'core.hooksPath=/dev/null', 'config', '--local', '--get', 'remote.origin.url'],
      { cwd: ctx.supplied, env }).stdout.toString().trim();
    ctx.repo = summary.repo = normalizeOrigin(ctx.origin);
    assert(ctx.repo, 'UNKNOWN: the clone origin names no canonical forge repository');
    const cases = readCaseList(options.cases, ctx.repo);
    ctx.redact = redactor(cases);
    ctx.syncRecordGate = await loadSyncRecordGate();
    ctx.engineNamesRecord = engineNamesSyncRecord(dist);
    summary.syncRecord = ctx.syncRecordGate ? { state: 'SCORED_PER_CASE', scorer: 'timed-run-gate.mjs' }
      : judgeSyncRecords({ gate: null, engineNamesRecord: ctx.engineNamesRecord });
    if (!cases.length) summary.reason = 'UNKNOWN: the case list holds no cases';
    for (const [i, entry] of cases.entries()) {
      const record = runCase(ctx, entry, i + 1);
      summary.cases.push({ index: record.index, state: record.state, reasons: record.reasons,
        file: `case-${record.index}.json`, ratio: record.ratio, estimate: record.estimate });
      console.log(`Case ${record.index}: ${record.state}${record.reasons.length ? `; ${record.reasons.join('; ')}` : ''}`);
      write('cases.json', summary);
    }
    summary.state = combine(summary.cases.map(({ state }) => state));
  } catch (error) {
    summary.state = 'UNKNOWN';
    summary.reason = ctx.redact(firstLine(error.message));
    console.error(ctx.redact(error.stack));
  }
  summary.finishedAt = new Date().toISOString();
  write('cases.json', summary);
  console.log(`Cases verdict: ${summary.state}${summary.reason ? ` (${summary.reason})` : ''}`);
  process.exitCode = { PASS: 0, FAIL: 1 }[summary.state] ?? 2;
  return summary;
}

function runCase(ctx, entry, index) {
  const { run, memory, isolatedEnv, configure, branch, cli, dist, stockCli, DatabaseConnection, compareSnapshot,
    repo, supplied, origin, scratch, write, setStage, redact } = ctx;
  const record = {
    index, identity: `case-${index}/identity.json`, state: 'UNKNOWN', reasons: [], stage: null,
    boundaries: Object.fromEntries(BOUNDARIES.map(name => [name, { state: 'NOT_RUN' }])),
    work: { state: 'NOT_RUN' }, timing: { state: 'NOT_RUN' },
    ratio: { state: 'NOT_RUN', limit: RATIO_LIMIT }, estimate: { state: 'NOT_RUN', limitSeconds: ESTIMATE_SECONDS },
    syncRecord: { state: 'NOT_RUN' },
  };
  const save = () => write(`case-${index}.json`, record);
  const stage = name => {
    record.stage = name;
    setStage(`case ${index} ${name}`);
    console.log(`Case ${index} stage ${name}`);
    save();
  };
  const dir = join(scratch, `case-${index}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'identity.json'), `${JSON.stringify({ index, label: entry.label, base: entry.base, merge: entry.merge }, null, 2)}\n`);
  try {
    stage('fixture');
    const env = isolatedEnv(dir, 'builder');
    env.SQLITE_TMPDIR = dir;
    const gitRun = (cwd, ...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env });
    const gitAt = (cwd, ...args) => gitRun(cwd, ...args).stdout.toString().replace(/\r?\n$/, '');
    for (const commit of [entry.base, entry.merge]) {
      assert.equal(gitAt(supplied, 'rev-parse', '--verify', `${commit}^{commit}`), commit, `UNKNOWN: case ${index} names a commit the clone lacks`);
    }
    const ancestry = run('git', ['merge-base', '--is-ancestor', entry.base, entry.merge], { cwd: supplied, env }, { permitFailure: true });
    assert.equal(ancestry.status, 0, `UNKNOWN: case ${index}: base is not an ancestor of merge`);
    const source = join(dir, 'source');
    gitAt(dir, 'clone', '--shared', '--no-checkout', '--', supplied, source);
    gitAt(source, 'remote', 'set-url', 'origin', origin);
    gitAt(source, 'update-ref', `refs/heads/${branch}`, entry.base);
    gitAt(source, 'update-ref', `refs/remotes/origin/${branch}`, entry.base);
    gitAt(source, '-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', join(dir, 'checkout'), entry.base);
    const checkout = realpathSync(join(dir, 'checkout'));
    const git = (...args) => gitAt(checkout, ...args);
    const blob = oid => gitRun(checkout, 'cat-file', 'blob', oid).stdout;
    assert(!git('ls-files', '-t', '-z').split('\0').some(row => row.startsWith('S ')), 'UNKNOWN: the case checkout is sparse');
    const info = join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'info');
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, 'exclude'), '/.codegraph-*/\n');
    const porcelain = () => git('status', '--porcelain=v1', '-z', '--untracked-files=all');
    assert.equal(porcelain(), '', 'UNKNOWN: the case checkout has changes before indexing');
    const changed = git('diff', '--no-renames', '--name-only', '-z', entry.base, entry.merge).split('\0');
    assert.equal(changed.pop(), '', 'UNKNOWN: invalid Git changed path list');
    const edit = { number: `case ${index}`, parent: entry.merge, pullRequestPaths: changed.map(sourcePath).sort() };
    assert(edit.pullRequestPaths.length > 0, `UNKNOWN: case ${index}: the merge changes no path from its base`);

    const store = join(dir, 'store');
    const decoy = join(dir, 'config-store-decoy');
    configure(env, decoy, repo, source);
    const arm = (label, shared) => {
      const environment = isolatedEnv(dir, label);
      environment.SQLITE_TMPDIR = dir;
      if (shared) configure(environment, store, repo, source);
      return { cwd: checkout, env: environment };
    };
    const shared = arm('shared', true);
    const stock = arm('stock', false);
    const fresh = arm('fresh', false);
    const seeded = stockCli ? [shared, stock] : [shared];
    const indexDir = target => join(checkout, target.env.CODEGRAPH_DIR);
    const seed = target => join(dir, `seed${target.env.CODEGRAPH_DIR}`);
    const status = (target, program = cli) => JSON.parse(run(program, ['status', '--json'], target).stdout.toString());

    stage('base-build');
    const build = run(cli, ['base', 'build', '--repo', repo], { cwd: checkout, env: { ...env, CODEGRAPH_SHARED_DIR: store } },
      { permitFailure: true });
    writeFileSync(join(dir, 'base-build.stderr'), build.stderr);
    assert.equal(build.status, 0, `UNKNOWN: base build exited ${build.status ?? build.signal}: ${build.stderr.toString().trim().split('\n').at(-1)}`);
    assert(!existsSync(decoy), 'UNKNOWN: the base build used the configured store despite CODEGRAPH_SHARED_DIR');
    const repoDir = join(store, repo);
    const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
    const manifest = JSON.parse(readFileSync(join(repoDir, 'bases', generation, 'manifest.json'), 'utf8'));
    assert.equal(manifest.commit, entry.base, 'UNKNOWN: the base was built from another commit');
    assert(manifest.files.length > 0, 'UNKNOWN: the base enumerated no files');
    const baseDb = join(repoDir, 'bases', generation, 'codegraph.db');
    record.baseBuildSeconds = build.seconds;
    record.baseFiles = manifest.files.length;
    const expectShared = live => {
      assert.equal(live.mode, 'shared', 'UNKNOWN: the shared arm is not in shared mode');
      assert.equal(live.state, 'ready', 'UNKNOWN: the shared arm is not ready');
      assert.equal(live.generation, generation, 'UNKNOWN: the shared arm uses another base');
      return live;
    };
    const sharedOverlay = () => {
      const live = expectShared(status(shared));
      const overlays = readdirSync(live.indexPath).filter(file => /^overlay-.+\.db$/.test(file));
      assert.equal(overlays.length, 1, 'UNKNOWN: the shared publication did not leave exactly one overlay');
      return join(live.indexPath, overlays[0]);
    };

    stage('initialize');
    memory.run(cli, init, shared, { where: `case ${index} shared init` });
    assert.equal(expectShared(status(shared)).differences, 0, 'UNKNOWN: the clean shared checkout has differences');
    if (stockCli) {
      record.stockVersion = run(stockCli, ['--version'], stock).stdout.toString().trim();
      memory.run(stockCli, init, stock, { where: `case ${index} stock init` });
      const live = status(stock, stockCli);
      assert(live.initialized === true && live.fileCount > 0, 'UNKNOWN: the stock arm did not index the checkout');
    }
    for (const target of seeded) cpSync(indexDir(target), seed(target), { recursive: true });
    const reset = (...targets) => {
      for (const path of git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) {
        rmSync(join(checkout, sourcePath(path)));
      }
      git('restore', '--staged', '--worktree', '--source=HEAD', '--', '.');
      assert.equal(porcelain(), '', 'UNKNOWN: the checkout did not return to the case base');
      for (const target of targets) {
        rmSync(indexDir(target), { recursive: true, force: true });
        cpSync(seed(target), indexDir(target), { recursive: true });
      }
    };
    const apply = () => {
      applyMergeEdit({ checkout, git, blob }, edit, entry.base);
      return porcelain();
    };
    apply();
    const differences = JSON.stringify([...indexedEdit(compareSnapshot, checkout, manifest)]);
    record.paths = edit.pullRequestPaths.length;
    record.indexedDifferences = JSON.parse(differences).length;
    assert(record.indexedDifferences > 0, `UNKNOWN: case ${index}: the merge changes no indexed file of its base`);
    const indexed = (db, schema) => JSON.stringify([...fileDifferences(manifest.files, db, schema)]
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const checkIndexed = () => {
      const overlay = DatabaseConnection.openShared(sharedOverlay(), baseDb);
      try { assert.equal(indexed(overlay.getDb(), 'temp'), differences, 'the shared sync indexed other files than the merge changes'); }
      finally { overlay.close(); }
      if (!stockCli) return;
      const db = new DatabaseSync(join(indexDir(stock), 'codegraph.db'), { readOnly: true });
      try { assert.equal(indexed(db, 'main'), differences, 'the stock sync indexed other files than the merge changes'); }
      finally { db.close(); }
    };

    stage('timing');
    const samples = [];
    record.timing = { state: 'UNKNOWN', samples };
    const gate = ctx.syncRecordGate;
    // Each timed shared sync gets its own 191a record in case-<n>/sync-records/.
    const ledger = gate ? gate.syncRecordLedger(dir) : null;
    const timedSync = (program, target, where, env = {}) => {
      const options = { ...target, env: { ...target.env, ...env } };
      assert(!Object.keys(options.env).some(key => key.includes('TRACE') || key.includes('SNAPSHOT') || key === 'NODE_OPTIONS'),
        'timed runs export no trace, snapshot or preload');
      const result = memory.run(program, ['sync'], options, { permitFailure: true, where });
      // The record names the CLI process the wrapper started, not the wrapper.
      return { ...result, pid: result.childPid ?? result.pid };
    };
    for (let trial = 1; trial <= trialsPerEdit; trial++) {
      reset(...seeded);
      const input = apply();
      const order = !stockCli ? ['shared'] : trial % 2 ? ['shared', 'stock'] : ['stock', 'shared'];
      const pair = { trial, order, arms: {} };
      samples.push(pair);
      for (const name of order) {
        const [program, target] = name === 'shared' ? [cli, shared] : [stockCli, stock];
        const where = `case ${index} timed trial ${trial}`;
        const result = name === 'shared' && ledger
          ? ledger.sync(`trial-${trial}`, true, env => timedSync(program, target, where, env))
          : timedSync(program, target, where);
        pair.arms[name] = { seconds: result.seconds, exit: result.status, signal: result.signal, maxRssBytes: result.peakRss.maxRssBytes };
        save();
        assert.equal(porcelain(), input, `UNKNOWN: the ${name} sync changed the case edit`);
      }
      try {
        assert(Object.values(pair.arms).every(({ exit }) => exit === 0), 'a timed sync did not exit 0');
        checkIndexed();
        pair.checked = true;
      } catch (error) {
        pair.checked = false;
        pair.error = redact(firstLine(error.message));
      }
      save();
    }
    Object.assign(record, judgeTiming(samples, stockCli));
    save();
    if (stockCli && ['PASS', 'FAIL'].includes(record.ratio.state)) {
      // M2 (a): the slice 3 harness's timing red control (case.mjs 231-241).
      stage('timing-control');
      reset(...seeded);
      apply();
      const stockRun = timedSync(stockCli, stock, `case ${index} timing control stock`);
      const delay = timingControlDelay(stockRun.seconds);
      const delayed = env => {
        const options = { ...shared, env: { ...shared.env, ...env } };
        assert(!Object.keys(options.env).some(key => key.includes('TRACE') || key.includes('SNAPSHOT') || key === 'NODE_OPTIONS'),
          'timed runs export no trace, snapshot or preload');
        // The shell execs the CLI, so the wrapper's child is the CLI process.
        const result = runWithDelay((program, args, target) => memory.run(program, args, target,
          { permitFailure: true, where: `case ${index} timing control shared` }), cli, ['sync'], options, delay);
        return { ...result, pid: result.childPid ?? result.pid };
      };
      const sharedRun = ledger ? ledger.sync('timing-control', true, delayed) : delayed({});
      record.timingControl = judgeTimingControl(samples, stockRun, sharedRun);
      if (!record.timingControl.rejected) {
        record.ratio = { ...record.ratio, state: 'UNKNOWN', reason: `the 1.5x clause did not reject a shared sync delayed to ${delay.toFixed(3)} s `
          + `against stock ${stockRun.seconds.toFixed(3)} s; ${record.ratio.reason}` };
      }
      save();
    }
    if (ledger) {
      const verdict = ledger.verdict();
      let controls = [];
      if (verdict.state === 'PASS') {
        // Ruling 191a item 3: one timed shared sync with a whole-graph evaluation
        // injected, and the run scored with one record removed and one corrupted,
        // must each fail while the other records stay clean.
        stage('record-controls');
        reset(shared);
        apply();
        const injected = gate.syncRecordLedger(dir);
        injected.sync('record-control', true, env => timedSync(cli, shared, `case ${index} record control`,
          { ...env, CODEGRAPH_HARNESS_FAULT: JSON.stringify({ wholeGraphSynthesis: 1 }) }));
        const faulted = injected.verdict();
        const [first, ...others] = verdict.syncs;
        const clean = others.every(sync => gate.judgeSync(sync, gate.readRecordText(join(dir, sync.path))).state === 'PASS');
        controls = [
          { name: 'a whole-graph evaluation injected', rejected: faulted.state === 'FAIL'
            && faulted.failures.some(finding => finding.includes('wholeGraphSynthesisCalls')), failures: faulted.failures, unknowns: faulted.unknowns },
          { name: 'one record removed', rejected: clean && gate.judgeSync(first, null).state !== 'PASS' },
          { name: 'one record corrupted', rejected: clean && gate.judgeSync(first, '{"complete":tr').state !== 'PASS' },
        ];
      }
      record.syncRecord = judgeSyncRecords({ gate, engineNamesRecord: ctx.engineNamesRecord, verdict, controls });
    } else {
      record.syncRecord = judgeSyncRecords({ gate: null, engineNamesRecord: ctx.engineNamesRecord });
    }
    save();

    stage('companion-trace');
    reset(shared);
    let input = apply();
    const receipts = join(dir, 'replay-work.jsonl');
    const traced = memory.run(cli, ['sync'], { ...shared, env: {
      ...shared.env, CODEGRAPH_TRACE_REPLAY_WORK: '1', CODEGRAPH_TRACE_SHARED_PHASES: join(dir, 'phases.jsonl'),
      NODE_OPTIONS: `--require ${JSON.stringify(CASE_WORK_PRELOAD)}`, CODEGRAPH_CASE_WORK: receipts, CODEGRAPH_CASE_WORK_DIST: dist,
    } }, { permitFailure: true, where: `case ${index} traced companion sync` });
    writeFileSync(join(dir, 'traced-sync.stderr'), traced.stderr);
    assert.equal(porcelain(), input, 'UNKNOWN: the traced sync changed the case edit');
    const rows = existsSync(receipts) ? readFileSync(receipts, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    record.work = { seconds: traced.seconds, ...judgeWork(rows, traced.status) };
    save();

    stage('companion-parity');
    reset(shared);
    input = apply();
    const sharedPhases = join(dir, 'shared-phases');
    const freshPhases = join(dir, 'fresh-phases');
    mkdirSync(sharedPhases);
    mkdirSync(freshPhases);
    const snapshotSync = memory.run(cli, ['sync'], { ...shared, env: { ...shared.env, CODEGRAPH_SHARED_PHASE_SNAPSHOTS: sharedPhases } },
      { permitFailure: true, where: `case ${index} snapshot companion sync` });
    assert.equal(porcelain(), input, 'UNKNOWN: the snapshot sync changed the case edit');
    const freshInit = memory.run(cli, init, { ...fresh, env: { ...fresh.env, CODEGRAPH_SHARED_PHASE_SNAPSHOTS: freshPhases } },
      { permitFailure: true, where: `case ${index} fresh oracle` });
    record.companion = { snapshotSync: { exit: snapshotSync.status, seconds: snapshotSync.seconds },
      freshInit: { exit: freshInit.status, seconds: freshInit.seconds } };
    const ready = () => {
      assert.equal(snapshotSync.status, 0, `UNKNOWN: the snapshot companion sync exited ${snapshotSync.status}`);
      assert.equal(freshInit.status, 0, `UNKNOWN: the fresh oracle init exited ${freshInit.status}`);
    };
    const verdict = (name, check) => {
      try {
        record.boundaries[name] = { state: 'PASS', ...check() };
      } catch (error) {
        record.boundaries[name] = { state: isCheckFailure(error) ? 'FAIL' : 'UNKNOWN', code: error.code ?? null,
          check: error.check ?? null, reason: redact(firstLine(error.message)) };
      }
      save();
    };
    const compare = (expected, actual, schema, label) => {
      const rows = compareRows(expected, actual, schema, label, { published: true, requireSearchPopulation: 'verify-empty' });
      checkOrigins(expected, 'main', `${label} fresh`);
      checkOrigins(actual, schema, `${label} shared`);
      return rows;
    };
    // M2 (b): the comparison each boundary makes must reject one changed node of
    // the shared side before its pass counts: the same compare() with the same
    // schema and published options.
    const plant = "UPDATE nodes SET signature = 'cases comparator control' WHERE rowid = (SELECT min(rowid) FROM nodes)";
    const rejects = (expected, actual, schema, label) => {
      assert.throws(() => compare(expected, actual, schema, `${label} comparator control`),
        error => isCheckFailure(error, 'ROW_MISMATCH'), `UNKNOWN: the ${label} comparison accepted a changed node`);
      return { schema, published: true, rejected: true };
    };
    const phaseControl = (expected, actualPath, label) => {
      const mutant = new DatabaseSync(actualPath);
      try {
        mutant.exec('BEGIN');
        assert.equal(mutant.prepare(plant).run().changes, 1, `UNKNOWN: the ${label} comparator control found no node to change`);
        return rejects(expected, mutant, 'main', label);
      } finally {
        mutant.exec('ROLLBACK');
        mutant.close();
      }
    };
    // The published overlay is copied into the private case folder, one node
    // changed in the copy, and the copy attached to its base as the real check does.
    const reopenedControl = (expected, overlay) => {
      const copy = join(dir, 'reopened-control', basename(overlay));
      mkdirSync(dirname(copy));
      for (const suffix of ['', '-wal']) if (existsSync(`${overlay}${suffix}`)) cpSync(`${overlay}${suffix}`, `${copy}${suffix}`);
      const mutant = new DatabaseSync(copy);
      try { assert.equal(mutant.prepare(plant).run().changes, 1, 'UNKNOWN: the reopened comparator control found no overlay node to change'); }
      finally { mutant.close(); }
      const attached = DatabaseConnection.openShared(copy, baseDb);
      try { return rejects(expected, attached.getDb(), 'temp', 'reopened'); }
      finally { attached.close(); }
    };
    for (const [i, phase] of PHASES.entries()) {
      verdict(phase, () => {
        ready();
        const file = `${i}-${phase}.db`;
        const expectedPath = join(freshPhases, file);
        const actualPath = join(sharedPhases, file);
        assert(existsSync(expectedPath) && existsSync(actualPath), `UNKNOWN: phase snapshot ${file} is missing`);
        const expected = new DatabaseSync(expectedPath, { readOnly: true });
        try {
          const control = phaseControl(expected, actualPath, phase);
          const actual = new DatabaseSync(actualPath, { readOnly: true });
          try { return { rows: compare(expected, actual, 'main', phase), control }; }
          finally { actual.close(); }
        } finally { expected.close(); }
      });
    }
    const freshDb = join(indexDir(fresh), 'codegraph.db');
    verdict('reopened', () => {
      ready();
      const overlay = sharedOverlay();
      const expected = new DatabaseSync(freshDb, { readOnly: true });
      try {
        const control = reopenedControl(expected, overlay);
        const attached = DatabaseConnection.openShared(overlay, baseDb);
        try { return { rows: compare(expected, attached.getDb(), 'temp', 'reopened'), control }; }
        finally { attached.close(); }
      } finally { expected.close(); }
    });
    verdict('cli', () => {
      ready();
      const expected = new DatabaseSync(freshDb, { readOnly: true });
      let symbol;
      try {
        // The node's identity, so that the JSON query must return this node and not a namesake (cliUnanswered).
        symbol = cliSymbol(expected, edit.pullRequestPaths);
      } finally { expected.close(); }
      assert(symbol, 'UNKNOWN: no function or method in the changed files to read through the CLI');
      const { name, file } = symbol;
      // The JSON query asks for the node's kind, up to CLI_QUERY_LIMIT matches, which list every match of the node
      // cliSymbol picks when its name is within that bound: each match is a node of that kind. The same command runs
      // on both arms.
      const commands = [['files', '--format', 'flat'], ['cycles', '--json'], ['query', name], jsonQuery(symbol),
        ['explore', name], ['context', name], ['node', name, '--file', file], ['node', '--file', file, '--limit', '20'],
        ...['callers', 'callees', 'impact', 'implementations'].map(action => [action, name, '--file', file]), ['affected', file, '--json']];
      assert.equal(commands.length, CLI_COMMANDS, `UNKNOWN: the cli boundary lists ${commands.length} commands, not the ${CLI_COMMANDS} of CLI_COMMANDS`);
      const streams = join(dir, 'cli');
      mkdirSync(streams);
      let mismatches = 0;
      let firstMismatch = null;
      // A command whose fresh arm did not answer (cliUnanswered) is not compared:
      // two identical failures are no parity. A mismatch on an answered command is
      // FAIL; else any unanswered command leaves the boundary UNKNOWN.
      const unanswered = [];
      for (const [i, args] of commands.entries()) {
        const a = run(cli, args, fresh, { permitFailure: true });
        const b = run(cli, args, shared, { permitFailure: true });
        writeFileSync(join(streams, `${i}-fresh.argv`), JSON.stringify(args));
        for (const [side, result] of [['fresh', a], ['shared', b]]) {
          writeFileSync(join(streams, `${i}-${side}.stdout`), result.stdout);
          writeFileSync(join(streams, `${i}-${side}.stderr`), result.stderr);
          writeFileSync(join(streams, `${i}-${side}.status`), String(result.status ?? result.signal));
        }
        if (i === 0) {
          assert.equal(a.status, 0, 'UNKNOWN: the fresh files command failed');
          assert(a.stdout.includes(file), 'UNKNOWN: the fresh files command did not list the changed file');
          // The byte comparator must reject a changed stdout, stderr and exit.
          for (const field of ['stdout', 'stderr', 'status']) {
            const value = field === 'status' ? 1 : Buffer.concat([a[field], Buffer.from('\n')]);
            assert.throws(() => compareStreams(a, { ...a, [field]: value }, 'CLI byte control'),
              error => isCheckFailure(error, 'BYTE_MISMATCH'), 'UNKNOWN: the CLI byte comparator accepted a change');
          }
        }
        const missing = cliUnanswered(args, a, symbol);
        if (missing) {
          unanswered.push(`command ${i} (${args[0]}) ${missing}`);
          continue;
        }
        try {
          compareStreams(a, b, `cli: ${args[0]} (command ${i})`);
        } catch (error) {
          if (!isCheckFailure(error)) throw error;
          mismatches++;
          firstMismatch ??= error;
        }
      }
      if (firstMismatch) throw firstMismatch;
      assert.equal(unanswered.length, 0, `UNKNOWN: the fresh arm did not answer ${unanswered.join('; ')}`);
      return { commands: commands.length, mismatches };
    });
  } catch (error) {
    if (isCheckFailure(error, 'SYNC_ABORTED')) {
      record.aborted = { stage: record.stage, reason: redact(error.message) };
    } else {
      record.error = { stage: record.stage, reason: redact(firstLine(error.message)) };
      console.error(redact(error.stack));
    }
  }
  const reasons = [];
  if (record.aborted) reasons.push(`SYNC_ABORTED at ${record.aborted.stage}: ${firstLine(record.aborted.reason)}`);
  if (record.error) reasons.push(`UNKNOWN at ${record.error.stage}: ${record.error.reason}`);
  const parts = [...BOUNDARIES.map(name => [name, record.boundaries[name]]), ...CLAUSES.map(name => [name, record[name]])];
  for (const [name, part] of parts) {
    if (part.state === 'FAIL' || (part.state === 'UNKNOWN' && part.reason)) reasons.push(`${name}: ${part.state} ${part.reason ?? ''}`.trim());
  }
  const states = parts.map(([, part]) => part.state === 'NOT_RUN' ? 'UNKNOWN' : part.state);
  record.state = record.aborted ? 'FAIL' : combine(states);
  record.reasons = reasons;
  save();
  return record;
}
