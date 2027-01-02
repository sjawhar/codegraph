'use strict';
// Census preload (INFRA-6812 L9Probe2; scratch harness, never for landing): counts of each keyed selection a
// shared `sync` makes. It wraps dependency-selection's selectChangedReaders (loaded through Module._load) and
// appends one line per call to <CG_CENSUS_PROBE_DIR>/selection-<pid>-<thread>.jsonl: the route, the selected
// producers, the touched keys (total and per posting kind), codegraph's own work counters (keys, posting rows,
// candidate rows), the changed nodes and the change's path counts. It reads only the result the call returns:
// no extra posting reads, no key text, no paths, nothing to stdout or stderr. Enabled only when
// CG_CENSUS_PROBE_DIR is set and the process is a `sync`.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { threadId } = require('node:worker_threads');

const dir = process.env.CG_CENSUS_PROBE_DIR;
if (dir && process.argv.includes('sync')) {
  const out = path.join(dir, `selection-${process.pid}-${threadId}.jsonl`);
  const write = value => { try { fs.appendFileSync(out, `${JSON.stringify(value)}\n`); } catch { /* evidence only */ } };
  const size = value => value == null ? null : typeof value.length === 'number' ? value.length
    : typeof value.size === 'number' ? value.size : null;
  let calls = 0;
  const wrap = original => {
    const wrapped = function selectChangedReadersCensus(views, postings, change) {
      const call = ++calls;
      const started = process.hrtime.bigint();
      const result = original.apply(this, arguments);
      try {
        const touchedKinds = {};
        for (const address of (result && result.touchedKeys) || []) {
          const kind = String(address[0]);
          touchedKinds[kind] = (touchedKinds[kind] || 0) + 1;
        }
        write({ kind: 'selection', call, ms: Number(process.hrtime.bigint() - started) / 1e6,
          route: result ? result.route : null,
          refusal: result && result.route === 'refused' ? String(result.refusal).slice(0, 200) : null,
          producers: size(result && result.producers), touchedKeys: size(result && result.touchedKeys), touchedKinds,
          work: (result && result.work) || null, changedNodes: size(result && result.changedNodes),
          changedPaths: size(change && change.changedPaths), inputPaths: size(change && change.inputPaths),
          withdrawn: size(change && change.withdrawn) });
      } catch (error) {
        write({ kind: 'probe-error', call, message: String(error && error.message).slice(0, 200) });
      }
      return result;
    };
    wrapped.censusProbe = true;
    return wrapped;
  };
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    const exported = originalLoad.apply(this, arguments);
    if (exported && typeof exported.selectChangedReaders === 'function' && !exported.selectChangedReaders.censusProbe) {
      try {
        exported.selectChangedReaders = wrap(exported.selectChangedReaders);
        write({ kind: 'wrapped', thread: threadId });
      } catch (error) {
        write({ kind: 'probe-error', step: 'wrap', message: String(error && error.message).slice(0, 200) });
      }
    }
    return exported;
  };
}
