import { readFileSync } from 'node:fs';

const PASSES = [
  'goMethodContains', 'goImplements', 'ifaceEdges', 'goFuncFieldEdges',
  'ginEdges', 'goGrpcEdges', 'goframeEdges',
];
const DIGEST = /^[0-9a-f]{64}$/;
const REASONS = new Set([
  'duplicate-stable-owner', 'stock-goframe-global-cap', 'iface-unobserved-contender-closure',
]);
const unknown = reasonCode => ({ lowerFraction: 0, upperFraction: 1, reasonCode });

function load(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (data?.schema !== 1 || typeof data.passes !== 'object' || !data.passes) throw Error('invalid-capture-schema');
  return data.passes;
}

function decode(pass) {
  const state = pass?.state;
  if (state === 'gated-out') return { state, inputs: new Map(), possible: new Set(), reasons: [] };
  if (state === 'missing' || pass === undefined) return null;
  if (state !== 'observed' || !Array.isArray(pass.keys) || !Array.isArray(pass.possible) ||
      !Array.isArray(pass.reasons) || pass.reasons.some(reason => !REASONS.has(reason))) {
    throw Error('invalid-pass-capture');
  }
  const inputs = new Map();
  for (const row of pass.keys) {
    if (!Array.isArray(row) || row.length !== 2 ||
        row.some(value => typeof value !== 'string' || !DIGEST.test(value)) || inputs.has(row[0])) {
      throw Error('invalid-channel-digest');
    }
    inputs.set(...row);
  }
  const possible = new Set(pass.possible);
  if ([...possible].some(key => !inputs.has(key))) throw Error('invalid-possible-channel');
  return { state, inputs, possible, reasons: pass.reasons };
}

function compare(base, target) {
  if (!base || !target) {
    return [unknown('missing-pass-capture'), { baseTotal: base?.inputs.size ?? null, targetTotal: target?.inputs.size ?? null }];
  }
  const domain = new Set([...base.inputs.keys(), ...target.inputs.keys()]);
  const touched = new Set();
  let added = 0;
  let removed = 0;
  for (const key of domain) {
    const before = base.inputs.get(key);
    const after = target.inputs.get(key);
    if (before === undefined) added++;
    if (after === undefined) removed++;
    if (before !== after) touched.add(key);
  }
  const changed = touched.size - added - removed;
  const audit = {
    baseState: base.state, targetState: target.state,
    baseTotal: base.inputs.size, targetTotal: target.inputs.size, unionTotal: domain.size,
    added, removed, changed,
  };
  const reasons = new Set([...base.reasons, ...target.reasons]);
  if (reasons.has('duplicate-stable-owner')) return [unknown('duplicate-stable-owner'), audit];
  if (base.state === 'gated-out' && target.state === 'gated-out') {
    return [{ lowerFraction: 0, upperFraction: 0, reasonCode: 'both-language-gates-closed' }, audit];
  }
  if (domain.size === 0) return [unknown('empty-domain-scan-cost'), audit];
  if (reasons.has('stock-goframe-global-cap')) return [unknown('stock-goframe-global-cap'), audit];
  if (base.state === 'gated-out' || target.state === 'gated-out') {
    return [unknown('language-gate-changed'), audit];
  }

  // Capture records true prior/next membership. A transition can remove work
  // with no corresponding key in the timed target. Bound by both populations,
  // accounting for withdrawals even on the side without the removed key.
  const populations = [base.inputs.size, target.inputs.size].filter(size => size > 0);
  const observed = [touched.size / domain.size];
  if (base.inputs.size) observed.push((changed + removed) / base.inputs.size);
  if (target.inputs.size) observed.push((changed + added) / target.inputs.size);
  const lowerFraction = Math.min(...observed);
  const smallest = Math.min(...populations);
  if (reasons.has('iface-unobserved-contender-closure')) {
    const possible = new Set([...touched, ...base.possible, ...target.possible]);
    const upperFraction = Math.min(1, possible.size / smallest);
    return [{ lowerFraction, upperFraction, reasonCode: 'iface-unobserved-contender-closure' }, audit];
  }
  if (added || removed) {
    const upperFraction = Math.min(1, touched.size / smallest);
    return [{ lowerFraction, upperFraction, reasonCode: 'mismatched-channel-denominators' }, audit];
  }
  return [{ affected: touched.size, total: domain.size }, audit];
}

function projectTimes(passes, timings) {
  const missingPasses = [];
  let lowerMs = 0;
  let upperMs = 0;
  for (const pass of PASSES) {
    const ms = timings[pass];
    if (!Object.hasOwn(timings, pass) || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      missingPasses.push(pass);
      continue;
    }
    const row = passes[pass];
    const lower = row.lowerFraction ?? row.affected / row.total;
    const upper = row.upperFraction ?? row.affected / row.total;
    lowerMs += lower * ms;
    upperMs += upper * ms;
  }
  return { lowerMs, upperMs: missingPasses.length ? null : upperMs, missingPasses };
}

try {
  const args = process.argv.slice(2);
  if (args.length !== 2 && (args.length !== 4 || args[2] !== '--timings')) {
    throw Error('usage: node scripts/e1-synthesis-project.mjs BASE_CAPTURE TARGET_CAPTURE [--timings PASS_MEDIANS_JSON]');
  }
  const base = load(args[0]);
  const target = load(args[1]);
  const passes = {};
  const census = {};
  for (const pass of PASSES) [passes[pass], census[pass]] = compare(decode(base[pass]), decode(target[pass]));
  const timings = args[3] ? JSON.parse(readFileSync(args[3], 'utf8')) : {};
  if (timings === null || typeof timings !== 'object' || Array.isArray(timings)) throw Error('invalid-timing-map');
  const projection = projectTimes(passes, timings);
  console.log(JSON.stringify({ schema: 1, passes, census, projection }));
} catch (error) {
  // File paths, parse excerpts and channel digests are Job-local.
  const diagnostic = /^usage:|^invalid-/.test(error.message) ? error.message : 'unreadable-synthesis-input';
  console.error(diagnostic);
  process.exitCode = 1;
}
