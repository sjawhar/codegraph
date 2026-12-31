import assert from 'node:assert/strict';

// c-r6 scoring: for each read case, the median of five shared timings divided
// by the median of five fresh timings; per action, the nearest-rank p95 of
// those case ratios.
const positive = seconds => Number.isFinite(seconds) && seconds > 0;
const ordered = values => values.toSorted((left, right) => left - right);
const median = values => ordered(values)[2]; // Each case is validated as exactly five pairs.

// The action names of the full-acceptance timing loop, kept for its pooled diagnostic.
export const pooledAction = args => args[0] === 'query' && args.includes('--json') ? 'query --json' : args[0];

export const timingAction = args => args[0] === 'node' && args[1] === '--file' ? 'node --file'
  : args[0] === 'impact' && args.includes('--json') ? 'impact --json' : pooledAction(args);

export function ratioOfMedians(pairs) {
  assert(pairs.length === 5 && pairs.every(pair => pair.length === 2 && pair.every(positive)),
    'UNKNOWN: c-r6 needs five positive pairs per case');
  const ratio = median(pairs.map(([, shared]) => shared)) / median(pairs.map(([fresh]) => fresh));
  assert(positive(ratio), 'UNKNOWN: c-r6 has an invalid median ratio');
  return ratio;
}

export function nearestRankP95(values) {
  assert(values.length && values.every(positive), 'UNKNOWN: c-r6 has no positive ratios to rank');
  return ordered(values)[Math.ceil(0.95 * values.length) - 1];
}

export function scoreReadTiming(cases) {
  assert(cases.length, 'UNKNOWN: c-r6 has no cases');
  const actions = new Map();
  for (const [index, { args, pairs }] of cases.entries()) {
    const action = timingAction(args);
    if (!actions.has(action)) actions.set(action, []);
    actions.get(action).push({ index, args, ratio: ratioOfMedians(pairs) });
  }
  return [...actions].map(([action, scored]) => ({ action, cases: scored,
    p95: nearestRankP95(scored.map(({ ratio }) => ratio)) }));
}
