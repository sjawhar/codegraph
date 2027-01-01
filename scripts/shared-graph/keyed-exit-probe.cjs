'use strict';
// Diagnostic preload (INFRA-6812, R9 PR b2, L7HeapSel; not for landing): why a shared `sync` leaves the keyed route.
// - Sets CODEGRAPH_EDIT_SHAPE_CENSUS to <probe dir>/census, so every exit from the keyed route writes codegraph's own
//   census line (class, reason, throw site and sink in codegraph's dist files).
// - Records the arguments the resolver hands the stream-preparation callback of resolveFullIndex (canStream, the
//   count of appended post-extract references, postExtractUnchanged) and the detected framework names, the inputs
//   of the `changed-post-extract-scope` check.
// - Copies each exit's census line, and a count-only summary of each record, to the pod log (PID 1's stdout) with
//   the prefix `l7probe`, so they are readable before the Job ends. Only counts, codegraph's reason codes, site
//   paths in codegraph's dist and framework names are written: no Legion path or source text.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { threadId } = require('node:worker_threads');

const dir = process.env.CG_HEAP_PROBE_DIR;
function podLog(value) {
  if (!fs.existsSync('/scratch/results') && !process.env.CG_L7_POD_LOG) return;
  try {
    if (process.env.CG_L7_POD_LOG) { fs.appendFileSync(process.env.CG_L7_POD_LOG, `l7probe ${JSON.stringify(value)}\n`); return; }
    const fd = fs.openSync('/proc/1/fd/1', 'a');
    try { fs.writeSync(fd, `l7probe ${JSON.stringify(value)}\n`); } finally { fs.closeSync(fd); }
  } catch { /* no pod log */ }
}
if (dir && process.argv.includes('sync')) {
  fs.mkdirSync(dir, { recursive: true });
  const census = path.join(dir, 'census');
  process.env.CODEGRAPH_EDIT_SHAPE_CENSUS = census;
  const out = path.join(dir, `keyed-exit-${process.pid}-${threadId}.jsonl`);
  const write = value => {
    fs.appendFileSync(out, `${JSON.stringify(value)}\n`);
    podLog({ pid: process.pid, ...value });
  };
  write({ kind: 'start', t: Date.now() });
  const originalLoad = Module._load;
  let resolverWrapped = false;
  let exitWrapped = false;
  Module._load = function load(request, parent, isMain) {
    const exported = originalLoad.apply(this, arguments);
    try {
      if (!resolverWrapped && exported && typeof exported.ReferenceResolver === 'function' &&
          typeof exported.ReferenceResolver.prototype.resolveFullIndex === 'function') {
        resolverWrapped = true;
        const proto = exported.ReferenceResolver.prototype;
        const original = proto.resolveFullIndex;
        proto.resolveFullIndex = function resolveFullIndex(...args) {
          const prepare = args[4];
          if (typeof prepare === 'function') {
            const resolver = this;
            args[4] = function prepareProbe(canStream, appended, postExtractUnchanged) {
              let frameworks = null;
              try { frameworks = resolver.getDetectedFrameworks().slice().sort(); } catch { frameworks = null; }
              write({ kind: 'prepare', t: Date.now(), canStream, appended: appended ? appended.length : null,
                postExtractUnchanged, scoped: typeof args[5] === 'function', frameworks });
              return prepare.apply(this, arguments);
            };
          }
          return original.apply(this, args);
        };
      }
      if (!exitWrapped && exported && typeof exported.noteSyncExit === 'function' && typeof exported.noteSyncRoute === 'function') {
        exitWrapped = true;
        const originalExit = exported.noteSyncExit;
        exported.noteSyncExit = function noteSyncExit(exit) {
          let line = null;
          try {
            const file = path.join(census, `exits-${process.pid}.jsonl`);
            const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n') : [];
            line = text.length ? JSON.parse(text[text.length - 1]) : null;
          } catch { line = null; }
          write({ kind: 'exit', t: Date.now(), exit: { kind: exit && exit.kind, reason: exit && exit.reason },
            census: line && { class: line.class, reason: line.reason, site: line.site, sink: line.sink } });
          return originalExit.apply(this, arguments);
        };
        const originalRoute = exported.noteSyncRoute;
        exported.noteSyncRoute = function noteSyncRoute(route) {
          write({ kind: 'route', t: Date.now(), route });
          return originalRoute.apply(this, arguments);
        };
      }
    } catch (error) {
      write({ kind: 'probe-error', step: 'wrap', message: String(error && error.message) });
    }
    return exported;
  };
  process.on('exit', code => { try { write({ kind: 'process-exit', t: Date.now(), code }); } catch { /* */ } });
}
module.exports = { podLog };
