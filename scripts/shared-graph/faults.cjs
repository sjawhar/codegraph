// Test-only preload for writer faults: NODE_OPTIONS="--require scripts/shared-graph/faults.cjs".
//
// CODEGRAPH_HARNESS_FAULT={kind, ready, release} selects a lifecycle control
// and writes a receipt when the instrumented operation is reached. The product
// also uses this variable to report verification windows to `receipts` (when
// named) and to the hook below.
//
// CODEGRAPH_FAULT_PLAN acts on the calls a verification window reaches:
//   {mode:'inventory', dir}                         one JSON line per call to <dir>/faults.<pid>.jsonl
//   {mode:'throw', window, at:N, error, route?, dir?}
//   {mode:'pause', window, at:N|'start'|'end'|'backup', ready, release, route?, timeoutMs?, rate?, dir?}
// Every mode takes exclude:[paths]; the receipts file and CODEGRAPH_INPUT_TRACE
// are always excluded.
// Calls are every `fs` method (sync, callback and promises) and every Git child
// process. Ordinals count main-thread calls per window, and per window and
// route when `route` is given. Worker threads are inventoried with their
// window label for the read audit but are never counted or injected: the
// writer's verification runs on the main thread. Calls the CJS loader makes
// to read a module file inside a window are real calls and are counted.
// Observed synchronous fd calls share an open's path and fileId. A bounded
// read emits a content record only at EOF, covering readSync calls on that
// open from readIndex 1 through throughReadIndex.
// Any mode also takes transition:'unproved-patch' (with patchModule? to name
// replay-patch-storage.js): at the first WAL late-revalidation start it throws
// the product's own UnprovedOverlayPatch, so the writer falls back to the
// private-swap route. A `{kind:'transition'}` record marks it.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const sqlite = require('node:sqlite');
const { DatabaseSync } = sqlite;
const { isProxy } = require('node:util/types');
const { fileURLToPath } = require('node:url');
const workerThreads = require('node:worker_threads');

const harness = process.env.CODEGRAPH_HARNESS_FAULT ? JSON.parse(process.env.CODEGRAPH_HARNESS_FAULT) : {};
const plan = process.env.CODEGRAPH_FAULT_PLAN ? JSON.parse(process.env.CODEGRAPH_FAULT_PLAN) : undefined;
if (!harness.kind && !plan) throw new Error('faults.cjs needs a CODEGRAPH_HARNESS_FAULT kind or CODEGRAPH_FAULT_PLAN');

const original = {
  appendFileSync: fs.appendFileSync,
  existsSync: fs.existsSync,
  writeFileSync: fs.writeFileSync,
};
const sleepWord = new Int32Array(new SharedArrayBuffer(4));

const { kind, ready, release, base, overlay, lease, repoDir, dist } = harness;

function markReady(details) {
  const temporary = `${ready}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, ...details }), { flag: 'wx' });
  // The waiting process can read the receipt as soon as the final name exists.
  try { fs.linkSync(temporary, ready); } finally { fs.unlinkSync(temporary); }
}

function pause(details = {}) {
  markReady(details);
  for (let i = 0; i < 3000 && !fs.existsSync(release); i++) Atomics.wait(sleepWord, 0, 0, 10);
  if (!fs.existsSync(release)) throw new Error(`fault ${kind} was not released`);
}

if (kind === undefined) {
  // Plan-only run: no publication hook.
} else if (kind === 'lease-before-open') {
  sqlite.DatabaseSync = new Proxy(DatabaseSync, {
    construct(original, args, newTarget) {
      const db = Reflect.construct(original, args, newTarget);
      // The metadata open also reads the overlay. Only the trusted scorer
      // connection follows it with the read's immutable base attachment.
      if (args[0] !== overlay || !args[1]?.readOnly || !args[1].allowExtension) return db;
      const prepare = db.prepare;
      db.prepare = function (sql) {
        const stmt = prepare.call(this, sql);
        if (!/^\s*ATTACH\s+DATABASE\s+\?\s+AS\s+base\s*;?\s*$/i.test(sql)) return stmt;
        const run = stmt.run;
        stmt.run = function (uri, ...bindings) {
          const filename = fileURLToPath(uri);
          if (filename === base) pause({ base: filename, overlay });
          return run.call(this, uri, ...bindings);
        };
        return stmt;
      };
      return db;
    },
  });
} else if (kind === 'gc-ignore-lease') {
  const childProcess = require('node:child_process');
  const spawn = childProcess.spawnSync;
  childProcess.spawnSync = function (command, args, options) {
    if (command === 'flock' && args.length === 2 && args[0] === '-xn' && args[1] === '3' &&
        fs.readlinkSync(`/proc/self/fd/${options.stdio[3]}`) === lease) {
      markReady({ lease });
      return { status: 0, signal: null, stdout: null, stderr: Buffer.alloc(0) };
    }
    return spawn.call(this, command, args, options);
  };
} else if (kind === 'update-snapshot') {
  const snapshot = require(path.join(dist, 'shared', 'snapshot.js'));
  const compareSnapshot = snapshot.compareSnapshot;
  snapshot.compareSnapshot = function (root, parent, source, ...options) {
    const result = compareSnapshot.call(this, root, parent, source, ...options);
    const stage = stageForSource(root);
    const file = 'src/publication.ts';
    const bytes = result.indexedSizes.get(file);
    if (stage && source === 'commit' && result.added.includes(file) && bytes > 0) {
      pause({ phase: kind, stage, file, bytes });
    }
    return result;
  };
} else if (kind === 'update-extraction-reuse') {
  const reuse = require(path.join(dist, 'shared', 'base-reuse.js'));
  const reuseBaseExtraction = reuse.reuseBaseExtraction;
  reuse.reuseBaseExtraction = function (db, queries, parent, ...args) {
    const result = reuseBaseExtraction.call(this, db, queries, parent, ...args);
    const database = db.prepare('PRAGMA database_list').all().find(({ name }) => name === 'main')?.file;
    const stage = database && stageForSource(path.dirname(path.dirname(database)));
    if (stage) {
      const reuseFile = result.selection.reuseFile;
      result.selection.reuseFile = function (file, ...inputs) {
        const copy = reuseFile.call(this, file, ...inputs);
        if (file !== 'src/core.ts' || typeof copy !== 'function') return copy;
        // The orchestrator invokes the copy transaction when it flushes this file in order.
        return function (...args) {
          const saved = copy.apply(this, args);
          if (saved.nodes > 0) pause({ phase: kind, stage, file, nodes: saved.nodes, parent });
          return saved;
        };
      };
    }
    return result;
  };
} else if (kind === 'update-resolution') {
  const { ReferenceResolver } = require(path.join(dist, 'resolution', 'index.js'));
  const resolver = ReferenceResolver.prototype;
  const resolveBatchYielding = resolver.resolveBatchYielding;
  resolver.resolveBatchYielding = async function (...args) {
    const result = await resolveBatchYielding.apply(this, args);
    const stage = stageForSource(this.projectRoot);
    const file = 'src/core.ts';
    const reference = 'fixtureLeaf';
    const resolved = result.resolved.find(({ original }) =>
      original.filePath === file && original.referenceName === reference && original.referenceKind === 'calls');
    if (stage && resolved?.targetNodeId) pause({ phase: kind, stage, file, reference, target: resolved.targetNodeId });
    return result;
  };
} else if (kind === 'update-checkpoint') {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    if (/^\s*PRAGMA\s+(?:main\.)?wal_checkpoint\s*\(\s*TRUNCATE\s*\)/i.test(sql)) {
      const db = this;
      const get = stmt.get;
      stmt.get = function (...args) {
        const file = db.location();
        const name = file?.startsWith('file:') ? fileURLToPath(file) : file;
        if (name && isStagedFile(name, 'codegraph.db')) pause({ file: name });
        return get.apply(this, args);
      };
    }
    return stmt;
  };
} else if (kind === 'update-db-fsync') {
  const fsync = fs.fsyncSync;
  fs.fsyncSync = function (fd) {
    const file = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (isStagedFile(file, 'codegraph.db')) pause({ file });
    return fsync.call(this, fd);
  };
} else if (kind !== 'checkpoint') {
  const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    const fromStage = path.basename(from).startsWith('.building-');
    const moveGeneration = fromStage && path.dirname(from) === path.join(repoDir ?? '', 'bases');
    const movePointer = to === path.join(repoDir ?? '', 'newest');
    if ((kind === 'overlay' && /^overlay-.+\.db$/.test(path.basename(to))) ||
        (kind === 'base-db' && fromStage) ||
        (kind === 'base-pointer' && path.basename(to) === 'newest') ||
        (kind === 'update-stage-db' && isStagedFile(to, 'codegraph.db')) ||
        (kind === 'update-manifest' && isStagedFile(to, 'manifest.json')) ||
        (kind === 'update-lease' && isStagedFile(to, 'lease')) ||
        (kind === 'update-generation' && moveGeneration) ||
        (kind === 'update-pointer' && movePointer)) pause({ from, to });
    const result = rename.call(this, from, to);
    if ((kind === 'update-generation-installed' && moveGeneration) ||
        (kind === 'update-pointer-installed' && movePointer)) pause({ from, to });
    return result;
  };
} else {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    if (!/^\s*PRAGMA\s+(?:main\.)?wal_checkpoint\s*\(\s*TRUNCATE\s*\)/i.test(sql)) return stmt;
    const get = stmt.get;
    const db = this;
    stmt.get = function (...args) {
      const location = db.location();
      const file = location?.startsWith('file:') ? fileURLToPath(location) : location;
      if (!file || path.basename(file) !== 'codegraph.db' ||
          (repoDir && !isStagedFile(file, 'codegraph.db'))) return get.apply(this, args);
      const reader = new DatabaseSync(file);
      try {
        reader.exec('BEGIN IMMEDIATE');
        const result = get.apply(this, args);
        if (result.busy === 1) markReady({ ...result, file });
        return result;
      } finally { reader.close(); }
    };
    return stmt;
  };
}

function isStagedFile(filename, basename) {
  const dir = path.dirname(filename);
  return path.basename(filename) === basename && path.basename(dir).startsWith('.building-') &&
    path.dirname(dir) === path.join(repoDir, 'bases');
}

function stageForSource(source) {
  const stage = path.dirname(source);
  if (path.basename(source) === 'source' && /^\.building-[a-zA-Z0-9]{6}$/.test(path.basename(stage)) &&
      path.dirname(stage) === path.join(repoDir, 'bases')) return stage;
}

if (plan) installPlan(plan);

function installPlan(plan) {
  const WINDOWS = ['initial-verification', 'late-revalidation', 'publication'];
  const ROUTES = ['wal', 'private-swap'];
  const PUBLISH = ['commit', 'backup', 'rename'];
  const ERRORS = { EACCES: 'permission denied', ELOOP: 'too many symbolic links encountered', EIO: 'i/o error',
    EMFILE: 'too many open files', Error: null };
  const { mode } = plan;
  if (!['inventory', 'throw', 'pause'].includes(mode)) throw new Error(`Unknown fault plan mode: ${mode}`);
  if (mode !== 'inventory') {
    if (!WINDOWS.includes(plan.window)) throw new Error(`Unknown fault window: ${plan.window}`);
    if (plan.route !== undefined && !ROUTES.includes(plan.route)) throw new Error(`Unknown fault route: ${plan.route}`);
  }
  if (mode === 'inventory' && typeof plan.dir !== 'string') throw new Error('Inventory needs dir');
  if (mode === 'throw' && (!Number.isSafeInteger(plan.at) || plan.at < 1 || !(plan.error in ERRORS))) {
    throw new Error('A throw plan needs a positive ordinal `at` and a known `error`');
  }
  if (mode === 'pause' && ((!Number.isSafeInteger(plan.at) || plan.at < 1) && !['start', 'end', 'backup'].includes(plan.at) ||
      typeof plan.ready !== 'string' || typeof plan.release !== 'string')) {
    throw new Error('A pause plan needs `at` (ordinal, start, end or backup), `ready` and `release`');
  }

  const main = workerThreads.isMainThread;
  const thread = workerThreads.threadId;
  const log = typeof plan.dir === 'string' ? path.join(plan.dir, `faults.${process.pid}.jsonl`) : null;
  // Observation logs are not product inputs: the window receipts, the input
  // trace and any path the plan names are never recorded, counted or injected.
  const excluded = new Set([harness.receipts, process.env.CODEGRAPH_INPUT_TRACE, ...(plan.exclude ?? [])]
    .filter((file) => typeof file === 'string' && file).map((file) => path.resolve(file)));
  // The harness's own file calls run with `internal` set: Node's appendFileSync
  // and writeFileSync call other exported fs methods, which must not be
  // recorded, counted or injected.
  let internal = 0;
  const quietly = (fn) => {
    internal++;
    try { return fn(); } finally { internal--; }
  };
  const write = (record) => {
    if (log) quietly(() => original.appendFileSync(log, `${JSON.stringify({ pid: process.pid, thread, ...record, t: Date.now() })}\n`));
  };

  // Resolver probes call this around synchronous operations, including nested
  // probes. Capture scope at call entry so it cannot change before logging.
  let inputSeq;
  globalThis[Symbol.for('codegraph.harness.input-operation')] = (seq, run) => {
    const previous = inputSeq;
    inputSeq = Number.isSafeInteger(seq) || seq === 'standalone-config-stamp' ? seq : undefined;
    try { return run(); } finally { inputSeq = previous; }
  };

  // The current window lives in shared memory so worker records carry the
  // main thread's label: [window, route, publish] as 1-based indexes, 0 = none.
  const sharedKey = 'codegraph.faults.window';
  let shared = workerThreads.getEnvironmentData(sharedKey);
  if (main) {
    shared = new Int32Array(new SharedArrayBuffer(12));
    workerThreads.setEnvironmentData(sharedKey, shared.buffer);
  } else if (shared) {
    shared = new Int32Array(shared);
  }
  const current = () => {
    if (!shared) return { window: null, route: null, publish: null };
    const [window, route, publish] = [0, 1, 2].map((slot) => Atomics.load(shared, slot));
    return { window: WINDOWS[window - 1] ?? null, route: ROUTES[route - 1] ?? null, publish: PUBLISH[publish - 1] ?? null };
  };
  const setCurrent = (receipt) => {
    Atomics.store(shared, 0, receipt ? WINDOWS.indexOf(receipt.window) + 1 : 0);
    Atomics.store(shared, 1, receipt ? ROUTES.indexOf(receipt.route) + 1 : 0);
    Atomics.store(shared, 2, receipt ? PUBLISH.indexOf(receipt.publish) + 1 : 0);
  };

  const counts = new Map();
  const matchesPlan = (state) => mode !== 'inventory' && state.window === plan.window &&
    (plan.route === undefined || state.route === plan.route);
  const ordinalFor = (state) => {
    const keys = [`${state.window}`, `${state.window}/${state.route}`];
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return { ordinal: counts.get(keys[0]), routeOrdinal: counts.get(keys[1]) };
  };

  let pausedOnce = false;
  function block(details) {
    pausedOnce = true;
    quietly(() => original.writeFileSync(plan.ready, JSON.stringify({ pid: process.pid, thread, at: plan.at, ...details }), { flag: 'wx' }));
    const limit = Date.now() + (plan.timeoutMs ?? 120_000);
    while (!quietly(() => original.existsSync(plan.release))) {
      if (Date.now() > limit) {
        quietly(() => original.writeFileSync(`${plan.ready}.timeout`, String(process.pid)));
        throw new Error(`Fault pause at ${plan.window} ${plan.at} was not released`);
      }
      Atomics.wait(sleepWord, 0, 0, 10);
    }
  }

  if (plan.transition !== undefined && plan.transition !== 'unproved-patch') throw new Error(`Unknown transition: ${plan.transition}`);
  let transitioned = false;
  if (main) {
    globalThis[Symbol.for('codegraph.harness.verification-window')] = (receipt) => {
      if (!WINDOWS.includes(receipt.window) || !['start', 'end'].includes(receipt.edge) ||
          (receipt.route !== null && !ROUTES.includes(receipt.route)) ||
          (receipt.publish !== undefined && !PUBLISH.includes(receipt.publish))) {
        throw new Error(`Malformed verification window receipt: ${JSON.stringify(receipt)}`);
      }
      const state = { window: receipt.window, route: receipt.route, publish: receipt.publish ?? null };
      if (receipt.edge === 'start') setCurrent(state);
      write({ kind: 'window', ...state, edge: receipt.edge });
      if (mode === 'pause' && plan.at === receipt.edge && !pausedOnce && matchesPlan(state)) block(state);
      if (receipt.edge === 'end' && current().window === receipt.window) setCurrent(null);
      if (plan.transition === 'unproved-patch' && !transitioned && receipt.edge === 'start' &&
          receipt.window === 'late-revalidation' && receipt.route === 'wal') {
        // Force the product's own fallback from the in-place WAL route to the
        // private-swap route with the class it catches, loaded from the
        // running package so `instanceof` holds.
        transitioned = true;
        const { UnprovedOverlayPatch } = quietly(() => require(plan.patchModule ??
          path.join(path.dirname(process.argv[1]), '..', 'shared', 'replay-patch-storage.js')));
        write({ kind: 'transition', transition: 'unproved-patch', ...state });
        throw new UnprovedOverlayPatch('harness-forced-fallback');
      }
    };
  }

  function faultError(op, target) {
    const description = ERRORS[plan.error];
    if (description === null) return new Error(`injected fault in ${op}`);
    const error = new Error(`${plan.error}: ${description} (injected), ${op} '${target ?? ''}'`);
    return Object.assign(error, {
      errno: -(require('node:os').constants.errno[plan.error] ?? 5), code: plan.error, syscall: op, path: target,
    });
  }

  const asPath = (value) => {
    if (typeof value === 'string') return path.resolve(value);
    if (Buffer.isBuffer(value)) return path.resolve(value.toString());
    if (value instanceof URL) return fileURLToPath(value);
    return undefined;
  };
  const describe = (op, args) => {
    const first = args[0];
    if (typeof first === 'number') return { fd: first };
    const described = { path: asPath(first) };
    if (/^(?:promises\.)?(?:rename|copyFile|cp|link|symlink)(?:Sync)?$/.test(op)) described.dest = asPath(args[1]);
    return described;
  };
  const readFileOp = /^(?:promises\.)?readFile(?:Sync)?$/;
  function requestsUtf8(options) {
    let encoding = options;
    if (options && typeof options === 'object' && !isProxy(options)) {
      encoding = Object.getOwnPropertyDescriptor(options, 'encoding')?.value;
    }
    return typeof encoding === 'string' && /^utf-?8$/i.test(encoding);
  }

  // Each open gets a new ID even when the OS reuses the descriptor number.
  const descriptors = new Map();
  let nextFileId = 0;

  function openedFile(call, fd) {
    const file = { path: call.path, fileId: ++nextFileId, cursor: 0, readIndex: 0, bounded: { nextPosition: 0 } };
    Object.assign(call, { fd, fileId: file.fileId });
    return file;
  }

  function forgetReadPosition(file) {
    file.cursor = undefined;
    file.bounded = undefined;
  }

  function boundedDigest(file, call, count, [buffer, offset, length, requestedPosition]) {
    if (count !== undefined) call.bytesRead = count;
    const implicit = requestedPosition == null;
    const position = implicit ? file.cursor : requestedPosition;
    // A request for zero bytes cannot certify EOF.
    if (!Buffer.isBuffer(buffer) || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(length) || length <= 0 || !Number.isSafeInteger(position) || position < 0 ||
        !Number.isSafeInteger(count) || count < 0 || count > length || offset + count > buffer.length) {
      forgetReadPosition(file);
      return undefined;
    }
    call.position = position;
    call.requestedLength = length;
    if (implicit) file.cursor += count;
    const chunk = count > 0 ? buffer.subarray(offset, offset + count) : undefined;
    if (chunk) call.chunkSha256 = createHash('sha256').update(chunk).digest('hex');

    const bounded = file.bounded;
    if (!bounded || position !== bounded.nextPosition) {
      file.bounded = undefined;
      return undefined;
    }
    bounded.hash ??= createHash('sha256');
    if (!chunk) {
      file.bounded = undefined;
      return { op: call.op, throughReadIndex: call.readIndex, sha256: bounded.hash.digest('hex'), completion: 'eof' };
    }
    bounded.hash.update(chunk);
    bounded.nextPosition += count;
    return undefined;
  }

  function statDigest(file, call, stats, readOp, bracketed = true) {
    if (!stats?.isFile()) {
      forgetReadPosition(file);
      return undefined;
    }
    const { dev, ino, size, mtimeMs, ctimeMs } = stats;
    const bounded = file.bounded;
    if (![dev, ino, size].every(Number.isSafeInteger) || size < 0 ||
        !Number.isFinite(mtimeMs) || !Number.isFinite(ctimeMs)) {
      if (bounded) bounded.before = undefined;
      return undefined;
    }
    const observed = call.stat = { dev, ino, size, mtimeMs, ctimeMs };
    if (!bounded) return undefined;
    const before = bounded.before;
    if (!bracketed || !before || before.dev !== dev || before.ino !== ino || before.size !== size ||
        before.mtimeMs !== mtimeMs || before.ctimeMs !== ctimeMs) {
      // The first stat must precede the first read. A later stat cannot
      // establish what the file size was when a prefix was consumed.
      bounded.before = bracketed && file.readIndex === 0 ? observed : undefined;
      return undefined;
    }
    if (bounded.nextPosition !== size) return undefined;
    bounded.before = undefined;
    const sha256 = (bounded.hash?.copy() ?? createHash('sha256')).digest('hex');
    return { op: readOp, throughReadIndex: file.readIndex, sha256, completion: 'stable-stat' };
  }

  function writeContent(call, receipt) {
    if (!receipt) return;
    const { path, fd, fileId, window, route, publish, inputSeq } = call;
    write({ kind: 'content', path, fd, fileId, window, route, publish, inputSeq, ...receipt });
  }

  // Each call is decided before it runs: count, maybe pause, maybe fail, and
  // record when it finishes. A call Node makes inside a wrapped call (such as
  // readFileSync's own openSync) is part of that call and is not recorded.
  let depth = 0;
  function enter(op, target, options) {
    if (internal || depth > 0 || (target.path !== undefined && excluded.has(target.path))) return null;
    const state = current();
    const call = { kind: 'call', ...state, op, ...target, inputSeq };
    if (main) Object.assign(call, ordinalFor(state));
    else Object.assign(call, { ordinal: null, routeOrdinal: null });
    let inject = false;
    if (main && matchesPlan(state)) {
      const ordinal = plan.route === undefined ? call.ordinal : call.routeOrdinal;
      if (mode === 'pause' && plan.at === ordinal && !pausedOnce) block({ ...state, ordinal, op, ...target });
      if (mode === 'throw' && plan.at === ordinal) inject = true;
    }
    return { call, inject, utf8: readFileOp.test(op) && requestsUtf8(options) };
  }
  function finish(entry, threw, value) {
    if (!entry) return;
    const { call } = entry;
    if (!threw && /^(?:promises\.)?realpath(?:Sync)?(?:\.native)?$/.test(call.op)) {
      if (typeof value === 'string') call.resolvedPath = value;
      else if (Buffer.isBuffer(value) && isUtf8(value)) call.resolvedPath = value.toString('utf8');
    }
    // A decoded UTF-8 string can stand for the input bytes only if decoding
    // did not replace anything. Buffer results already hold the input bytes.
    const sha256 = !threw && readFileOp.test(entry.call.op) &&
      (Buffer.isBuffer(value) || (entry.utf8 && typeof value === 'string' && !value.includes('\uFFFD')))
      ? createHash('sha256').update(value).digest('hex') : undefined;
    write({ ...entry.call, threw, ...(entry.inject ? { injected: true } : {}), ...(sha256 ? { sha256 } : {}) });
  }

  function finishSync(entry, args, threw, value) {
    if (!entry) return;
    const { call } = entry;
    if (log && call.op === 'openSync' && !threw && call.path !== undefined) {
      descriptors.set(value, openedFile(call, value));
    }
    const file = descriptors.get(call.fd);
    if (file) Object.assign(call, { path: file.path, fileId: file.fileId });

    let content;
    if (call.op === 'readSync' && file) {
      call.readIndex = ++file.readIndex;
      content = boundedDigest(file, call, threw ? undefined : value, args.slice(1));
    } else if (call.op === 'closeSync') {
      if (!entry.inject) descriptors.delete(call.fd);
    } else if (call.fd !== undefined && call.op !== 'openSync') {
      // A descriptor readFileSync starts at the current file position.
      if (call.op === 'readFileSync' && file?.cursor !== 0) value = undefined;
      if (file && call.op === 'fstatSync') content = statDigest(file, call, threw ? undefined : value, 'readSync');
      else if (file) forgetReadPosition(file);
    }
    finish(entry, threw, value);
    writeContent(call, content);
  }

  function wrapSync(owner, name, op) {
    const fn = owner[name];
    const wrapped = function (...args) {
      const target = describe(op, args);
      const entry = enter(op, target, args[1]);
      if (entry?.inject) { finishSync(entry, args, true); throw faultError(op, target.path); }
      let value;
      depth++;
      try {
        value = fn.apply(this, args);
      } catch (error) {
        if (entry && op === 'openSync' && typeof error?.code === 'string') entry.call.errorCode = error.code;
        finishSync(entry, args, true);
        throw error;
      } finally { depth--; }
      finishSync(entry, args, false, value);
      return value;
    };
    return Object.assign(wrapped, fn);
  }

  function wrapCallback(owner, name, op) {
    const fn = owner[name];
    const wrapped = function (...args) {
      const entry = enter(op, describe(op, args), args[1]);
      const last = args.length - 1;
      const callback = typeof args[last] === 'function' ? args[last] : null;
      if (entry?.inject) {
        finish(entry, true);
        const error = faultError(op, entry.call.path);
        if (!callback) throw error;
        process.nextTick(callback, error);
        return undefined;
      }
      const file = entry && descriptors.get(entry.call.fd);
      if (file) {
        if (op === 'close') descriptors.delete(entry.call.fd);
        else if (op !== 'fstat') forgetReadPosition(file);
      }
      if (callback) {
        args[last] = function (error, ...rest) {
          finish(entry, Boolean(error) && name !== 'exists', rest[0]);
          return callback.call(this, error, ...rest);
        };
      }
      depth++;
      try {
        const value = fn.apply(this, args);
        if (!callback) finish(entry, false);
        return value;
      } catch (error) {
        finish(entry, true);
        throw error;
      } finally { depth--; }
    };
    return Object.assign(wrapped, fn);
  }

  // FileHandle methods in readBoundedSource bypass the exported fs wrappers,
  // so enter the same ordinal and byte-observation paths on these instances.
  function observeFileHandle(handle, openCall) {
    const fd = handle.fd;
    const file = openedFile(openCall, fd);
    file.cursor = undefined; // Only positional FileHandle reads are observed.
    let pendingReads = 0;
    let overlappingReads = false;
    for (const name of ['stat', 'read', 'close']) {
      const method = handle[name];
      handle[name] = function (...args) {
        if (this !== handle) return method.apply(this, args);
        const entry = enter(`FileHandle.${name}`, { path: file.path, fd, fileId: file.fileId });
        if (!entry) return method.apply(this, args);
        const { call } = entry;
        const readsAtEntry = file.readIndex;
        const statBetweenReads = name === 'stat' && pendingReads === 0;
        if (name === 'read') {
          call.readIndex = ++file.readIndex;
          if (++pendingReads > 1) overlappingReads = true;
        }
        function settled(threw, value) {
          let content;
          if (name === 'read') {
            pendingReads--;
            if (threw || overlappingReads || value?.buffer !== args[0]) {
              if (value !== undefined) call.bytesRead = value.bytesRead;
              forgetReadPosition(file);
            } else {
              content = boundedDigest(file, call, value.bytesRead, args);
            }
          } else if (name === 'stat') {
            const bracketed = statBetweenReads && pendingReads === 0 && readsAtEntry === file.readIndex;
            content = statDigest(file, call, threw ? undefined : value, 'FileHandle.read', bracketed);
          } else {
            forgetReadPosition(file);
          }
          finish(entry, threw);
          writeContent(call, content);
        }
        if (entry.inject) {
          settled(true);
          return Promise.reject(faultError(call.op, call.path));
        }
        let pending;
        try { pending = method.apply(this, args); } catch (error) { settled(true); throw error; }
        return pending.then((value) => { settled(false, value); return value; },
          (error) => { settled(true); throw error; });
      };
    }
  }

  function wrapPromise(owner, name, op) {
    const fn = owner[name];
    return Object.assign(function (...args) {
      const entry = enter(op, describe(op, args), args[1]);
      if (entry?.inject) { finish(entry, true); return Promise.reject(faultError(op, entry.call.path)); }
      depth++;
      let pending;
      try { pending = fn.apply(this, args); } catch (error) { finish(entry, true); throw error; } finally { depth--; }
      if (!pending || typeof pending.then !== 'function') { finish(entry, false, pending); return pending; }
      return pending.then((value) => {
        if (op === 'promises.open' && entry?.call.path !== undefined) observeFileHandle(value, entry.call);
        finish(entry, false, value);
        return value;
      }, (error) => { finish(entry, true); throw error; });
    }, fn);
  }

  for (const name of Object.keys(fs)) {
    if (typeof fs[name] !== 'function' || /^[A-Z_]/.test(name)) continue;
    if (name.endsWith('Sync') || /^(?:createReadStream|createWriteStream|watch|watchFile|unwatchFile)$/.test(name)) {
      fs[name] = wrapSync(fs, name, name);
    } else {
      fs[name] = wrapCallback(fs, name, name);
    }
  }
  for (const owner of [fs.realpathSync, fs.realpath]) {
    if (typeof owner.native === 'function') owner.native = wrapSync(owner, 'native', 'realpathSync.native');
  }
  for (const name of Object.keys(fs.promises)) {
    if (typeof fs.promises[name] === 'function') fs.promises[name] = wrapPromise(fs.promises, name, `promises.${name}`);
  }

  // Git child processes. A sync spawn failure throws (execFileSync, execSync)
  // or returns `{error}` (spawnSync), as Node does.
  const childProcess = require('node:child_process');
  const isGit = (file) => typeof file === 'string' && /^git(?:\.exe)?$/.test(path.basename(file));
  const gitArgv = (name, args) => {
    if (name === 'execSync' || name === 'exec') {
      const command = typeof args[0] === 'string' ? args[0].trim() : '';
      return /^git(?:\s|$)/.test(command) ? command.split(/\s+/) : null;
    }
    if (!isGit(args[0])) return null;
    return [args[0], ...(Array.isArray(args[1]) ? args[1] : [])];
  };
  for (const name of ['execFileSync', 'spawnSync', 'execSync', 'execFile', 'spawn', 'exec']) {
    const fn = childProcess[name];
    const op = `child_process.${name}`;
    childProcess[name] = Object.assign(function (...args) {
      const argv = gitArgv(name, args);
      if (!argv) return fn.apply(this, args);
      const entry = enter(op, { argv });
      if (entry?.inject) {
        finish(entry, true);
        const error = Object.assign(faultError(`spawnSync ${argv[0]}`, argv[0]), { spawnargs: argv.slice(1) });
        if (name === 'spawnSync') {
          return { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error };
        }
        throw error;
      }
      depth++;
      try {
        const value = fn.apply(this, args);
        finish(entry, name === 'spawnSync' ? Boolean(value?.error) || value?.status !== 0 : false);
        return value;
      } catch (error) {
        finish(entry, true);
        throw error;
      } finally { depth--; }
    }, fn);
  }

  // `at:'backup'` pauses inside SQLite's online backup between page steps,
  // after a progress report that still has pages remaining.
  if (mode === 'pause' && plan.at === 'backup') {
    const sqlite = require('node:sqlite');
    const backup = sqlite.backup;
    sqlite.backup = function (db, destination, options = {}) {
      const state = current();
      if (!matchesPlan(state) || pausedOnce) return backup.call(this, db, destination, options);
      return backup.call(this, db, destination, {
        ...options,
        rate: plan.rate ?? 1,
        progress: (progress) => {
          options.progress?.(progress);
          if (!pausedOnce && progress.remainingPages > 0) {
            block({ ...state, op: 'sqlite.backup', path: asPath(destination), ...progress });
          }
        },
      });
    };
  }
  require('node:module').syncBuiltinESMExports();
}
