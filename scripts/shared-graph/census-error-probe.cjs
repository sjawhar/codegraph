'use strict';
// Census error preload (INFRA-6812 L9F2; scratch harness, never for landing). It wraps the shared `syncShared`
// export (loaded through Module._load) and, when the sync throws or rejects, appends one line to
// <CG_CENSUS_ERROR_DIR>/error-<pid>.jsonl: the error's class, name, code and reason fields, its message and stack
// (codegraph dist sites), and the same for each `cause`. The CLI prints only the message, so this is the only
// record of where a sync that exits 1 with no route threw. Nothing goes to stdout or stderr.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const dir = process.env.CG_CENSUS_ERROR_DIR;
if (dir && process.argv.includes('sync')) {
  const out = path.join(dir, `error-${process.pid}.jsonl`);
  const write = value => { try { fs.appendFileSync(out, `${JSON.stringify(value)}\n`); } catch { /* evidence only */ } };
  const describe = (error, depth = 0) => {
    if (error === null || typeof error !== 'object') return { value: String(error).slice(0, 2000) };
    const fields = {};
    for (const key of ['code', 'reason', 'kind', 'state', 'detail', 'errno', 'site']) {
      if (error[key] !== undefined) fields[key] = String(error[key]).slice(0, 400);
    }
    return { class: error.constructor && error.constructor.name, name: error.name, fields,
      message: String(error.message).slice(0, 2000), stack: String(error.stack).slice(0, 12000),
      cause: depth < 4 && error.cause !== undefined ? describe(error.cause, depth + 1) : undefined };
  };
  const wrap = original => {
    const wrapped = async function syncSharedCensus() {
      try {
        return await original.apply(this, arguments);
      } catch (error) {
        write({ kind: 'sync-error', at: new Date().toISOString(), error: describe(error) });
        throw error;
      }
    };
    wrapped.censusErrorProbe = true;
    return wrapped;
  };
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    const exported = originalLoad.apply(this, arguments);
    if (exported && typeof exported.syncShared === 'function' && !exported.syncShared.censusErrorProbe) {
      try {
        exported.syncShared = wrap(exported.syncShared);
        write({ kind: 'wrapped' });
      } catch (error) {
        write({ kind: 'probe-error', message: String(error && error.message).slice(0, 200) });
      }
    }
    return exported;
  };
}
