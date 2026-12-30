const assert = require('node:assert/strict');
const { join } = require('node:path');
const { isMainThread } = require('node:worker_threads');

function summarizeReplayRoute(options, result, contacts = []) {
  const work = result.replayWork;
  assert.equal(work.measured, true, 'UNKNOWN: replay work counters are disabled');
  assert(options.discovery, 'UNKNOWN: replay did not determine changed paths');
  const { paths } = options.discovery;
  assert(paths.length && new Set(paths).size === paths.length, 'UNKNOWN: the changed path population is empty or ambiguous');
  const affected = work.affectedExecution;
  const transitive = work.transitiveExecution;
  const route = result.publication?.kind === 'patched' ? 'patched-overlay'
    : affected?.result === 'used' ? 'affected-execution'
      : transitive?.result === 'used' ? 'transitive-execution'
        : work.grouped ? 'group-witness-replay' : 'exact-replay';
  const reasons = {};
  if (route !== 'patched-overlay') {
    reasons.patch = work.sparsePublicationFallback ?? (!options.previousOverlayPath ? 'no-previous-overlay'
      : !options.onlyAddedInputs ? 'not-add-only' : 'ineligible');
  }
  if (affected?.result === 'fallback') reasons.affected = affected.reason;
  if (transitive?.result === 'fallback') reasons.transitive = transitive.reason;
  else if (route === 'group-witness-replay') reasons.transitive = 'no-phase-plan';
  const keys = paths.map(file => ({ file, route, reasons }));
  const fallbacks = Object.fromEntries(Object.entries(reasons).map(([stage, reason]) => [`${stage}:${reason}`, keys.length]));
  return {
    route, keys, fallbacks,
    lookupKeys: contacts.map(([kind, key]) => ({ kind, key, route })),
    groups: { admitted: work.groupsAdmitted, references: work.groupReferencesAdmitted, rejections: work.groupRejections },
    referenceReuse: result.referenceReuse,
    rawReferencePopulation: work.rawReferencePopulation,
    rawReferencesVisited: work.rawReferencesVisited,
    nativePatchSourceVisits: result.publication?.work.source.filePathVisits ?? null,
  };
}

function install(dist) {
  const replay = require(join(dist, 'shared/replay.js'));
  const { QueryBuilder } = require(join(dist, 'db/queries.js'));
  const dependencies = require(join(dist, 'shared/overlay-reference-dependencies.js'));
  const contacts = dependencies.overlayReferenceContacts;
  const run = replay.replayOverlay;
  const list = QueryBuilder.prototype.getAllFilePaths;
  assert.equal(typeof run, 'function', 'UNKNOWN: ordinary replay export missing');
  assert.equal(typeof list, 'function', 'UNKNOWN: QueryBuilder file-path reader missing');
  assert.equal(typeof contacts, 'function', 'UNKNOWN: affected replay lookup-key reader missing');
  const lists = new Map();
  const routes = [];
  let currentKeys;
  dependencies.overlayReferenceContacts = function (...args) {
    const keys = contacts.apply(this, args);
    if (currentKeys) for (const key of keys) currentKeys.set(JSON.stringify(key), key);
    return keys;
  };
  QueryBuilder.prototype.getAllFilePaths = function (...args) {
    const files = list.apply(this, args);
    const frames = new Error().stack.split('\n').slice(2, 5);
    const caller = frames.map(frame => frame.trim().replaceAll(dist, 'dist')).join(' <- ');
    const phase = currentKeys ? 'replay' : 'other';
    const key = `${phase} ${caller}`;
    const record = lists.get(key) ?? { phase, caller, resolver: frames.some(frame => frame.includes('/resolution/')), calls: 0, visits: 0 };
    record.calls++;
    record.visits += files.length;
    lists.set(key, record);
    return files;
  };
  replay.replayOverlay = async function (options) {
    assert.equal(currentKeys, undefined, 'UNKNOWN: overlapping replay invocations in one CLI run');
    currentKeys = new Map();
    try {
      const result = await run.call(this, options);
      routes.push([options, result, [...currentKeys.values()]]);
      return result;
    } finally {
      currentKeys = undefined;
    }
  };
  process.once('exit', () => {
    const fileLists = [...lists.values()];
    const resolverLists = fileLists.filter(row => row.resolver);
    const resolverPathVisits = resolverLists.reduce((total, row) => total + row.visits, 0);
    console.error('[replay-routing]', JSON.stringify({
      routes: routes.map(([options, result, lookupKeys]) => summarizeReplayRoute(options, result, lookupKeys)),
      resolverPathVisits,
      fileLists,
    }));
  });
}

function readTrace(stderr, paths, hasPhaseReceipt) {
  const records = [...stderr.matchAll(/^\[replay-routing\] (.+)$/gm)];
  assert.equal(records.length, 1, 'UNKNOWN: missing or duplicate replay routing record');
  const trace = JSON.parse(records[0][1]);
  assert.equal(trace.routes.length, 1, 'UNKNOWN: missing or duplicate replay invocation');
  const [route] = trace.routes;
  assert.deepEqual(route.keys.map(({ file }) => file).sort(), [...paths].sort(), 'UNKNOWN: replay took a different set of keys');
  const queryResolverPathVisits = trace.resolverPathVisits;
  const patchedResolverPathVisits = route.nativePatchSourceVisits ?? 0;
  assert([queryResolverPathVisits, patchedResolverPathVisits].every(count => Number.isSafeInteger(count) && count >= 0),
    'UNKNOWN: invalid resolver path-list count');
  const resolverPathVisits = queryResolverPathVisits + patchedResolverPathVisits;
  assert(resolverPathVisits > 0, 'UNKNOWN: resolver path-list reader did not run');
  if (!hasPhaseReceipt && route.fallbacks['transitive:no-phase-plan']) {
    route.fallbacks['transitive:no-base-phase-receipt'] = route.fallbacks['transitive:no-phase-plan'];
    delete route.fallbacks['transitive:no-phase-plan'];
    for (const key of route.keys) key.reasons.transitive = 'no-base-phase-receipt';
  }
  const witness = [...stderr.matchAll(/^\[reference-witness\] (.+)$/gm)].map(match => JSON.parse(match[1]))
    .filter(value => value.mode === 'reuse');
  assert.equal(witness.length, 1, 'UNKNOWN: missing or duplicate reference witness reason histogram');
  return { ...trace, resolverPathVisits, queryResolverPathVisits, patchedResolverPathVisits, witness: witness[0] };
}

module.exports = { install, readTrace, summarizeReplayRoute };
if (isMainThread && process.env.CODEGRAPH_ROUTING_DIST) {
  if (process.env.CODEGRAPH_ROUTING_SETTLEMENT) require(process.env.CODEGRAPH_ROUTING_SETTLEMENT);
  install(process.env.CODEGRAPH_ROUTING_DIST);
}
