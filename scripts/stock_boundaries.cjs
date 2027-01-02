'use strict';

const Module = require('node:module');
const { performance } = require('node:perf_hooks');
const dist = process.env.E1_STOCK_DIST;
if (!dist) throw new Error('missing stock dist');

const pending = new Map([
  ['ExtractionOrchestrator', { sync: 'reconcile', indexFile: 'index-file' }],
  ['ReferenceResolver', {
    refreshSynthesis: 'synthesis-total',
    resolveAndPersistBatched: 'resolve-batch',
    resolveParameterFlows: 'parameter-flow-total',
    runPostExtract: 'post-extract',
    resolveChainedCallsViaConformance: 'chained-conformance',
    resolveDeferredThisMemberRefs: 'deferred-this-member',
  }],
  ['SynthesisStage', { publish: 'synthesis-publish' }],
  ['DatabaseConnection', { runMaintenance: 'maintenance' }],
]);

function wrap(prototype, method, name) {
  const original = prototype[method];
  if (typeof original !== 'function') throw new Error('missing stock timing method');
  prototype[method] = function (...args) {
    const start = performance.now();
    const emit = () => console.error(`[e1-timing] ${name}: ${(performance.now() - start).toFixed(3)}ms`);
    const result = original.apply(this, args);
    if (result instanceof Promise) return result.then(value => { emit(); return value; });
    emit();
    return result;
  };
}

const load = Module._load;
Module._load = function (request, parent, isMain) {
  const result = load.call(this, request, parent, isMain);
  if (result && parent?.filename?.startsWith(`${dist}/`) && request.startsWith('.')) {
    for (const [type, methods] of pending) {
      if (!Object.hasOwn(result, type) || !result[type]?.prototype) continue;
      for (const [method, name] of Object.entries(methods)) wrap(result[type].prototype, method, name);
      pending.delete(type);
    }
    if (!pending.size) Module._load = load;
  }
  return result;
};
