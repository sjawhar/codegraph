// Preload for the traced companion sync of `run.mjs --part cases` (cases.mjs).
// Ruling 136 (a): a case needs positive incremental work and no edit-shape
// fallback, and trace runs only in companion runs. With
// CODEGRAPH_TRACE_REPLAY_WORK=1 the engine counts its replay work into the
// replay result and writes it to no file, so this module wraps the exports that
// return it and appends one JSON line per call to CODEGRAPH_CASE_WORK:
// - shared/replay.js replayOverlay: the whole `result.replayWork` record
//   (routes, fallback reasons, reference populations and visits);
// - shared/replay-bundle-synthesis.js settleBundleSynthesis: every key of its
//   result (`synthesisRecord`), so cases.mjs can refuse a key it cannot classify;
// - resolution/callback-synthesizer.js synthesizeCallbackEdges: the whole-graph
//   synthesis evaluator, which a scoped sync must not call.
// The first line, `preload`, shows the module ran; a missing export is a line of
// its own, so cases.mjs reports the counters UNKNOWN instead of absent.
// The engine's parse workers load NODE_OPTIONS preloads too; only the main
// thread runs the replay, so workers record nothing.
'use strict';
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const { isMainThread } = require('node:worker_threads');

const receipts = process.env.CODEGRAPH_CASE_WORK;
const dist = process.env.CODEGRAPH_CASE_WORK_DIST;

// settleBundleSynthesis's result as one receipt: the list of keys it returned
// and each value, with the partition and proposal arrays kept as their lengths.
function synthesisRecord(result) {
  if (result === null || typeof result !== 'object') return { keys: null, result: result ?? null };
  const fields = {};
  for (const [key, value] of Object.entries(result)) {
    fields[key] = ['derivedPartitions', 'proposalReplacements'].includes(key) && Array.isArray(value) ? { length: value.length } : value;
  }
  return { keys: Object.keys(result), result: fields };
}
module.exports = { synthesisRecord };

if (receipts && isMainThread) {
  const record = (type, fields = {}) => appendFileSync(receipts, `${JSON.stringify({ type, pid: process.pid, ...fields })}\n`);
  record('preload', { dist: dist ?? null });
  const load = (modulePath, key) => {
    const mod = dist ? require(join(dist, modulePath)) : null;
    if (typeof mod?.[key] !== 'function') {
      record('missing-export', { module: modulePath, key });
      return null;
    }
    return mod;
  };
  const wrap = (modulePath, key, fields) => {
    const mod = load(modulePath, key);
    if (!mod) return;
    const original = mod[key];
    mod[key] = async function (...args) {
      let result;
      try {
        result = await original.apply(this, args);
      } catch (error) {
        record(`${key}-error`, { message: String(error?.message ?? error) });
        throw error;
      }
      record(key, fields(result));
      return result;
    };
  };
  wrap('shared/replay.js', 'replayOverlay', result => ({
    work: result?.replayWork ?? null, publication: result?.publication?.kind ?? null,
  }));
  wrap('shared/replay-bundle-synthesis.js', 'settleBundleSynthesis', synthesisRecord);
  const callbacks = load('resolution/callback-synthesizer.js', 'synthesizeCallbackEdges');
  if (callbacks) {
    const full = callbacks.synthesizeCallbackEdges;
    callbacks.synthesizeCallbackEdges = async function (...args) {
      record('synthesizeCallbackEdges', { wholeGraphEvaluator: true });
      return full.apply(this, args);
    };
  }
}
