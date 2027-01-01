'use strict';
// Diagnostic preload (INFRA-6812, R9 PR b2, L5Heap2; not for landing): which selection keys select the producers a
// keyed shared `sync` visits. It wraps dependency-selection's selectChangedReaders (loaded through Module._load) and
// writes one record per call to selection-<pid>-<thread>.jsonl: per posting kind, the touched keys, the posting rows,
// the distinct producers, the producers that kind selected first, and the producers only that kind selected; the
// readers of ('scope','project'); the selected producers outside them; then the same selection rerun with the
// ('scope','project') readers removed (c2's D4 deletes that catch-all). Only counts and codegraph's own kind names
// are written: no key text, no paths, nothing to stdout or stderr. Enabled only when CG_HEAP_PROBE_DIR is set and the
// process is a `sync`.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { threadId } = require('node:worker_threads');
const { analyzeNameKeys } = require('./name-key-probe.cjs');
const { podLog } = require('./keyed-exit-probe.cjs');
let lastDb;

const dir = process.env.CG_HEAP_PROBE_DIR;
if (dir && process.argv.includes('sync')) {
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `selection-${process.pid}-${threadId}.jsonl`);
  const write = value => fs.appendFileSync(out, `${JSON.stringify(value)}\n`);
  const isCatchAll = address => address[0] === 'scope' && address[1] === 'project';
  let calls = 0;

  function measure(original, views, postings, change, dropCatchAll) {
    const kindIndex = new Map();
    const kinds = [];
    const masks = new Map();   // producer -> bit set of kind indexes that returned it
    const firstKind = new Map();
    const catchAll = new Set();
    let keys = 0;
    const proxied = Object.create(postings);
    proxied.readers = function* readers(address) {
      const kind = String(address[0]);
      let index = kindIndex.get(kind);
      if (index === undefined) {
        index = kinds.length;
        kindIndex.set(kind, index);
        kinds.push({ kind, keys: 0, rows: 0, maxKeyRows: 0 });
      }
      const entry = kinds[index];
      entry.keys++;
      keys++;
      if (dropCatchAll && isCatchAll(address)) return;
      let rows = 0;
      for (const producer of postings.readers(address)) {
        rows++;
        if (isCatchAll(address)) catchAll.add(producer);
        if (!change.withdrawn.has(producer)) {
          masks.set(producer, (masks.get(producer) ?? 0n) | (1n << BigInt(index)));
          if (!firstKind.has(producer)) firstKind.set(producer, index);
        }
        yield producer;
      }
      entry.rows += rows;
      if (rows > entry.maxKeyRows) entry.maxKeyRows = rows;
    };
    const started = Date.now();
    const result = original(views, proxied, change);
    const ms = Date.now() - started;
    const selected = result && result.route === 'keyed' ? result.producers : [];
    const perKind = kinds.map(entry => ({ ...entry, distinct: 0, first: 0, exclusive: 0 }));
    for (const producer of selected) {
      const mask = masks.get(producer) ?? 0n;
      for (let i = 0; i < perKind.length; i++) {
        const bit = 1n << BigInt(i);
        if (mask & bit) {
          perKind[i].distinct++;
          if (mask === bit) perKind[i].exclusive++;
        }
      }
      const first = firstKind.get(producer);
      if (first !== undefined) perKind[first].first++;
    }
    let outsideCatchAll = 0;
    for (const producer of selected) if (!catchAll.has(producer)) outsideCatchAll++;
    return {
      result,
      record: {
        dropCatchAll, route: result ? result.route : null, ms, producers: selected.length, readerCalls: keys,
        touchedKeys: result && result.touchedKeys ? result.touchedKeys.length : null,
        work: result && result.work ? result.work : null,
        changedNodes: result && result.changedNodes ? result.changedNodes.size : null,
        catchAllReaders: dropCatchAll ? null : catchAll.size, outsideCatchAll: dropCatchAll ? null : outsideCatchAll,
        kinds: perKind.sort((a, b) => b.first - a.first || b.distinct - a.distinct),
      },
    };
  }

  function wrap(original) {
    const wrapped = function selectChangedReadersProbe(views, postings, change) {
      const call = ++calls;
      let materialized;
      try {
        materialized = { ...change, postExtractChanges: [...change.postExtractChanges] };
      } catch (error) {
        write({ call, kind: 'probe-error', step: 'change', message: String(error && error.message) });
        return original(views, postings, change);
      }
      const shape = {
        changedPaths: materialized.changedPaths.length, inputPaths: materialized.inputPaths.length,
        changedInputOperations: materialized.changedInputOperations.length,
        sourceOrderChanged: materialized.sourceOrderChanged,
        postExtractChanges: materialized.postExtractChanges.length, withdrawn: materialized.withdrawn.size,
      };
      let measured;
      try {
        measured = measure(original, views, postings, materialized, false);
      } catch (error) {
        write({ call, kind: 'probe-error', step: 'measure', message: String(error && error.message) });
        return original(views, postings, materialized);
      }
      write({ call, kind: 'selection', t: Date.now(), change: shape, ...measured.record });
      podLog({ pid: process.pid, kind: 'selection', call, change: shape, producers: measured.record.producers,
        touchedKeys: measured.record.touchedKeys, work: measured.record.work, ms: measured.record.ms,
        catchAllReaders: measured.record.catchAllReaders,
        kinds: measured.record.kinds.slice(0, 8).map(({ kind, keys, rows, maxKeyRows, distinct, first, exclusive }) =>
          ({ kind, keys, rows, maxKeyRows, distinct, first, exclusive })) });
      // Only a wide selection (c-r6) pays for the name-key pass; a timed 1-file or 30-file edit does not.
      if (measured.result && measured.result.route === 'keyed' && measured.record.producers >= Number(process.env.CG_L7_NAME_KEYS_MIN ?? 50000)) {
        try {
          const names = analyzeNameKeys(views, postings, materialized, measured.result, lastDb);
          write({ call, kind: 'name-keys', t: Date.now(), ...names });
          podLog({ pid: process.pid, kind: 'name-keys', call, ms: names.ms, selected: names.selected, perKind: names.perKind,
            onlyLocation: names.onlyLocation, onlyLocationReached: names.onlyLocationReached,
            reachedByLocation: names.reachedByLocation, nodes: names.nodes, edgeLookup: names.edgeLookup, edgeLookupError: names.edgeLookupError,
            histogram: names.histogram });
          podLog({ pid: process.pid, kind: 'name-keys-top', call, top: names.top.slice(0, 25) });
        } catch (error) {
          write({ call, kind: 'probe-error', step: 'name-keys', message: String(error && error.message) });
          podLog({ pid: process.pid, kind: 'probe-error', step: 'name-keys', message: String(error && error.message) });
        }
      }
      try {
        const without = measure(original, views, postings, materialized, true);
        write({ call, kind: 'selection-without-catch-all', t: Date.now(), ...without.record });
      } catch (error) {
        write({ call, kind: 'probe-error', step: 'without-catch-all', message: String(error && error.message) });
      }
      return measured.result;
    };
    wrapped.l5probe = true;
    return wrapped;
  }

  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    const exported = originalLoad.apply(this, arguments);
    if (exported && typeof exported.seekChangedReferenceDependencies === 'function' && !exported.seekChangedReferenceDependencies.l7probe) {
      try {
        const seek = exported.seekChangedReferenceDependencies;
        const wrappedSeek = function seekProbe(db, ...rest) { lastDb = db; return seek.call(this, db, ...rest); };
        wrappedSeek.l7probe = true;
        exported.seekChangedReferenceDependencies = wrappedSeek;
      } catch (error) {
        write({ kind: 'probe-error', step: 'wrap-seek', message: String(error && error.message) });
      }
    }
    if (exported && typeof exported.selectChangedReaders === 'function' && !exported.selectChangedReaders.l5probe) {
      try {
        exported.selectChangedReaders = wrap(exported.selectChangedReaders);
        write({ kind: 'wrapped', request: String(request).split('/').slice(-2).join('/') });
      } catch (error) {
        write({ kind: 'probe-error', step: 'wrap', message: String(error && error.message) });
      }
    }
    return exported;
  };
}
