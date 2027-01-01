const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { isMainThread } = require('node:worker_threads');

const {
  BASE_TEST_BASES: bases, BASE_TEST_FAULT: fault, BASE_TEST_FAULT_REPORT: faultReport,
  BASE_TEST_PARENT: parent, BASE_TEST_LEASE_REPORT: leaseReport,
  BASE_TEST_REGISTRATION: registration,
  BASE_TEST_IO_REPORT: ioReport, BASE_TEST_IO_UNAVAILABLE: unavailable,
  BASE_TEST_SOURCE_EDIT: sourceEdit,
  BASE_TEST_STAGE_MARK: stageMark,
  BASE_TEST_LEASE_MARK: leaseMarkJson, BASE_TEST_RECHECK_MARK: recheckMarkJson, BASE_TEST_REOPEN_MARK: reopenMarkJson,
  BASE_TEST_ATTACH_REPORT: attachReport, BASE_TEST_ATTACH_MATCH: attachMatch,
  BASE_TEST_WITHDRAWAL: withdrawalJson, BASE_TEST_SLOW_QUICK_CHECK: slowQuickCheckMs,
  BASE_TEST_COLLECT_AFTER_PROBE: collectAfterProbeJson, BASE_TEST_MARK_AT: markAtJson,
  BASE_TEST_FETCH_LOCK_PROBE: fetchLockProbeJson, BASE_TEST_FAIL_AT: failAtJson,
  BASE_TEST_REPLACEMENT_PROBE: replacementProbeJson, BASE_TEST_OPENING_PROBE: openingProbeJson,
  CODEGRAPH_TRACE_SHARED_PHASES: phases,
} = process.env;

if (isMainThread && sourceEdit) {
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = function (prefix, ...args) {
    if (path.dirname(prefix) === bases && path.basename(prefix) === '.building-') {
      fs.appendFileSync(sourceEdit, 'export const concurrentFixtureEdit = 1;\n');
    }
    return mkdtemp.call(this, prefix, ...args);
  };
}

if (isMainThread && stageMark) {
  // A generation-local withdrawal mark that appears after the update opened its parent.
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = function (prefix, ...args) {
    if (path.dirname(prefix) === bases && path.basename(prefix) === '.building-') {
      fs.writeFileSync(stageMark, '', { flag: 'wx' });
    }
    return mkdtemp.call(this, prefix, ...args);
  };
}

if (isMainThread && leaseMarkJson) {
  // A withdrawal writer that marks the parent under the repository fetch lock just as the
  // update asks for the parent lease, before that request proceeds.
  const { lease, fetchLock, mark } = JSON.parse(leaseMarkJson);
  const childProcess = require('node:child_process');
  const spawn = childProcess.spawnSync;
  let marked = false;
  childProcess.spawnSync = function (command, args, options) {
    if (!marked && command === 'flock' && args[0] === '-s' && options?.stdio?.[3] !== undefined &&
      fs.readlinkSync(`/proc/self/fd/${options.stdio[3]}`) === lease) {
      marked = true;
      const fd = fs.openSync(fetchLock, 'r+');
      try {
        assert.equal(spawn('flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] }).status, 0,
          'the repository fetch lock was held when the update asked for the parent lease');
        fs.writeFileSync(mark, '', { flag: 'wx' });
      } finally { fs.closeSync(fd); }
    }
    return spawn.call(this, command, args, options);
  };
}

if (isMainThread && recheckMarkJson) {
  // A withdrawal writer that takes the repository fetch lock as soon as the update, holding the
  // parent lease, releases it after its check, and marks the parent before the update reads on.
  const { lease, fetchLock, mark } = JSON.parse(recheckMarkJson);
  const childProcess = require('node:child_process');
  const spawn = childProcess.spawnSync;
  const close = fs.closeSync;
  const target = fd => { try { return fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { return null; } };
  let leased = false;
  let marked = false;
  childProcess.spawnSync = function (command, args, options) {
    const result = spawn.call(this, command, args, options);
    if (command === 'flock' && args[0] === '-s' && result.status === 0 && options?.stdio?.[3] !== undefined &&
      target(options.stdio[3]) === lease) leased = true;
    return result;
  };
  fs.closeSync = function (fd, ...args) {
    const releasing = leased && !marked && target(fd) === fetchLock;
    const result = close.call(this, fd, ...args);
    if (releasing) {
      marked = true;
      const lock = fs.openSync(fetchLock, 'r+');
      try {
        assert.equal(spawn('flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'pipe', lock] }).status, 0,
          'the update released the repository fetch lock');
        fs.mkdirSync(path.dirname(mark), { recursive: true });
        fs.writeFileSync(mark, '', { flag: 'wx' });
      } finally { close.call(fs, lock); }
    }
    return result;
  };
}

if (isMainThread && reopenMarkJson) {
  // A withdrawal writer that marks a generation under the repository fetch lock after the command
  // read its manifest, just as the command asks for the generation lease again.
  const { manifest, lease, fetchLock, mark } = JSON.parse(reopenMarkJson);
  const childProcess = require('node:child_process');
  const spawn = childProcess.spawnSync;
  const read = fs.readFileSync;
  let manifestRead = false;
  let marked = false;
  fs.readFileSync = function (filename, ...args) {
    if (filename === manifest) manifestRead = true;
    return read.call(this, filename, ...args);
  };
  childProcess.spawnSync = function (command, args, options) {
    if (manifestRead && !marked && command === 'flock' && args[0] === '-s' && options?.stdio?.[3] !== undefined &&
      fs.readlinkSync(`/proc/self/fd/${options.stdio[3]}`) === lease) {
      marked = true;
      const fd = fs.openSync(fetchLock, 'r+');
      try {
        assert.equal(spawn('flock', ['-xn', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] }).status, 0,
          'the repository fetch lock was free when the command asked for the generation lease again');
        fs.mkdirSync(path.dirname(mark), { recursive: true });
        fs.writeFileSync(mark, '', { flag: 'wx' });
      } finally { fs.closeSync(fd); }
    }
    return spawn.call(this, command, args, options);
  };
}

if (isMainThread && collectAfterProbeJson) {
  // The real `base gc` runs to completion just after the command's first lookup of either
  // withdrawal mark returns, before the command acts on that answer. gc converts a generation's
  // own mark into the repository tombstone, then removes the generation with that mark in it.
  const { probes, baseDir, tombstone, repo, receipt } = JSON.parse(collectAfterProbeJson);
  const lstat = fs.lstatSync;
  let fired = false;
  fs.lstatSync = function (filename, ...args) {
    if (fired || !probes.includes(filename)) return lstat.call(this, filename, ...args);
    fired = true;
    let result;
    let failure;
    try { result = lstat.call(this, filename, ...args); } catch (error) { failure = error; }
    const collected = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'base', 'gc', '--repo', repo], {
      env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 25_000,
    });
    assert.equal(collected.status, 0, collected.stderr);
    fs.writeFileSync(receipt, JSON.stringify({
      probe: filename, found: failure === undefined, tombstone: fs.existsSync(tombstone), retained: fs.existsSync(baseDir),
    }), { flag: 'wx' });
    if (failure !== undefined) throw failure;
    return result;
  };
}

// The command's operations as events {type, path}: opening, inspecting, reading, renaming and unlinking a file,
// attaching a SQLite database (before and after success), committing a transaction, backing up into a database,
// and the verification windows the shared harness reports.
const eventListeners = [];
let emitting = false;
function emit(type, target) {
  if (emitting) return;
  emitting = true;
  try {
    for (const listener of eventListeners) listener({ type, path: target });
  } finally { emitting = false; }
}

function onEvent(listener) {
  if (!eventListeners.length) watchOperations();
  eventListeners.push(listener);
}

function watchOperations() {
  const sqlite = require('node:sqlite');
  const watch = (object, name, type, subject) => {
    const original = object[name];
    object[name] = function (...args) {
      const target = subject(...args);
      if (target !== undefined) emit(type, target);
      return original.apply(this, args);
    };
  };
  watch(fs, 'openSync', 'open', filename => String(filename));
  watch(fs, 'lstatSync', 'lstat', filename => String(filename));
  watch(fs, 'readFileSync', 'read', filename => typeof filename === 'string' ? filename : undefined);
  watch(fs, 'renameSync', 'rename', (_from, to) => String(to));
  watch(fs, 'unlinkSync', 'unlink', filename => String(filename));
  watch(sqlite, 'backup', 'backup', (_source, destination) => String(destination));
  const run = sqlite.StatementSync.prototype.run;
  sqlite.StatementSync.prototype.run = function (...args) {
    const attached = /^\s*ATTACH\b/i.test(this.sourceSQL) ? args.find(arg => typeof arg === 'string') : undefined;
    if (attached !== undefined) emit('attach', attached);
    const result = run.apply(this, args);
    if (attached !== undefined) emit('attached', attached);
    return result;
  };
  const exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.DatabaseSync.prototype.exec = function (sql, ...args) {
    if (typeof sql === 'string' && /^\s*COMMIT\b/i.test(sql)) emit('commit', this.location());
    return exec.call(this, sql, ...args);
  };
  const windows = Symbol.for('codegraph.harness.verification-window');
  const previous = globalThis[windows];
  globalThis[windows] = receipt => {
    emit('window', [receipt.window, receipt.route, receipt.edge, receipt.publish].join(':'));
    if (typeof previous === 'function') previous(receipt);
  };
}

// An attachment matches by the base path inside its URI; other events match their path exactly.
function matches(spec, event) {
  if (!spec || spec.type !== event.type) return false;
  return event.type === 'attach' || event.type === 'attached' ? event.path.includes(spec.path) : event.path === spec.path;
}

// Whether another process can take the repository fetch lock without waiting, and whether the
// command holds the generation lease, observed from fresh descriptors. `mark` runs with the lock held.
function tryFetchLock({ lease, fetchLock }, mark) {
  const observed = {};
  if (lease) {
    const leaseFd = fs.openSync(lease, 'r');
    try {
      observed.leaseHeld = spawnSync('flock', ['-xn', '-E', '73', '3'], { stdio: ['ignore', 'ignore', 'pipe', leaseFd] }).status === 73;
    } finally { fs.closeSync(leaseFd); }
  }
  const lockFd = fs.openSync(fetchLock, 'r+');
  try {
    const locked = spawnSync('flock', ['-xn', '-E', '73', '3'], { stdio: ['ignore', 'ignore', 'pipe', lockFd] }).status;
    assert(locked === 0 || locked === 73, `flock exited ${locked}`);
    if (locked === 0) mark?.();
    return { ...observed, fetchLockFree: locked === 0 };
  } finally { fs.closeSync(lockFd); }
}

// The real `base gc`, run to completion from inside the command, and what it left.
function collect({ repo, baseDir, tombstone }) {
  const started = Date.now();
  const collected = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'base', 'gc', '--repo', repo], {
    env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 25_000,
  });
  return {
    collected: collected.status, collectMs: Date.now() - started, tombstone: fs.existsSync(tombstone), retained: fs.existsSync(baseDir),
  };
}

if (isMainThread && markAtJson) {
  // A withdrawal writer. Once `after` has happened (or at once), it marks the generation at the last instant it can
  // before the operation `at`: as the command next opens the repository fetch lock, or else at the operation itself
  // (only there if `operationOnly`). It takes that lock without waiting and marks only if it got it. It may then
  // remove the generation directory or run the real gc. The receipt, written at exit, says where it ran, what it
  // found, and how often each `count` operation happened after it ran.
  const writer = JSON.parse(markAtJson);
  let armed = !writer.after;
  let receipt;
  const counts = Object.fromEntries((writer.count ?? []).map(({ step }) => [step, 0]));
  onEvent(event => {
    if (receipt) {
      for (const { step, at } of writer.count ?? []) if (matches(at, event)) counts[step]++;
      return;
    }
    if (!armed) {
      armed = matches(writer.after, event);
      return;
    }
    const atLock = !writer.operationOnly && event.type === 'open' && event.path === writer.fetchLock;
    if (!atLock && !matches(writer.at, event)) return;
    const observed = tryFetchLock(writer, () => {
      for (const mark of writer.marks) {
        fs.mkdirSync(path.dirname(mark), { recursive: true });
        const fd = fs.openSync(mark, 'wx');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
    });
    receipt = { at: atLock ? 'fetch-lock' : 'operation', ...observed, marked: observed.fetchLockFree ? writer.marks.length : 0 };
    if (writer.remove) fs.rmSync(writer.remove, { recursive: true });
    if (writer.collect) Object.assign(receipt, collect(writer.collect));
  });
  process.once('exit', () => fs.writeFileSync(writer.receipt, JSON.stringify(receipt ? { ...receipt, counts } : null), { flag: 'wx' }));
}

if (isMainThread && fetchLockProbeJson) {
  // An independent process tries the repository fetch lock without waiting at each named operation of the command.
  const probe = JSON.parse(fetchLockProbeJson);
  const observed = [];
  onEvent(event => {
    for (const { step, at } of probe.steps) if (matches(at, event)) observed.push({ step, ...tryFetchLock(probe) });
  });
  process.once('exit', () => fs.writeFileSync(probe.receipt, JSON.stringify(observed), { flag: 'wx' }));
}

// Whether another process holds the overlay's opening lock, tried without waiting; undefined before a writer installs it.
function openingHeld(opening) {
  if (!fs.existsSync(opening)) return undefined;
  const fd = fs.openSync(opening, 'r');
  try {
    const locked = spawnSync('flock', ['-xn', '-E', '73', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] }).status;
    assert(locked === 0 || locked === 73, `flock exited ${locked}`);
    return locked === 73;
  } finally { fs.closeSync(fd); }
}

// What a fresh reader finds at `filename`: SQLite's quick check and a digest of every row of the ordinary tables, read
// by a separate process that opens the path read-only.
function readOverlay(filename) {
  const script = `const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
try {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' " +
    "AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name").all();
  const rows = createHash('sha256').update(JSON.stringify(tables.map(({ name }) =>
    [name, db.prepare('SELECT * FROM "' + name + '"').all().map(row => JSON.stringify(row)).sort()]))).digest('hex');
  process.stdout.write(JSON.stringify({ quickCheck: db.prepare('PRAGMA quick_check').get().quick_check, rows }));
} finally { db.close(); }`;
  const read = spawnSync(process.execPath, ['-e', script, filename], { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8' });
  assert.equal(read.status, 0, read.stderr);
  return JSON.parse(read.stdout);
}

if (isMainThread && replacementProbeJson) {
  // While the command replaces the whole overlay, an independent withdrawal writer tries the repository fetch lock
  // without waiting. It tries inside a SQLite backup into the overlay (at its first progress step), at a checkpoint of
  // the overlay, at the rename that publishes the replacement and just after it. Each step also records whether another
  // process holds the overlay's opening lock, and the backup, the checkpoint and the published step what a fresh
  // reader in a separate process finds at the path.
  const probe = JSON.parse(replacementProbeJson);
  const observed = [];
  const observe = (step, read) => {
    const result = { step, ...tryFetchLock(probe) };
    const opening = openingHeld(probe.opening);
    if (opening !== undefined) result.openingHeld = opening;
    if (read) result.read = readOverlay(probe.overlay);
    observed.push(result);
  };
  const sqlite = require('node:sqlite');
  const backup = sqlite.backup;
  if (typeof backup === 'function') {
    sqlite.backup = function (source, destination, options) {
      if (String(destination) !== probe.overlay) return backup.call(this, source, destination, options);
      let probed = false;
      return backup.call(this, source, destination, { ...options, rate: 1, progress: progress => {
        if (!probed) {
          probed = true;
          observe('backup', true);
        }
        return options?.progress?.(progress);
      } });
    };
  }
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  sqlite.DatabaseSync.prototype.prepare = function (sql, ...args) {
    if (typeof sql === 'string' && /^\s*PRAGMA\s+(?:main\.)?wal_checkpoint\b/i.test(sql) && this.location() === probe.overlay) {
      observe('checkpoint', true);
    }
    return prepare.call(this, sql, ...args);
  };
  const rename = fs.renameSync;
  fs.renameSync = function (from, to, ...args) {
    if (String(to) !== probe.overlay) return rename.call(this, from, to, ...args);
    observe('publication', false);
    const result = rename.call(this, from, to, ...args);
    observe('published', true);
    return result;
  };
  process.once('exit', () => fs.writeFileSync(probe.receipt, JSON.stringify(observed), { flag: 'wx' }));
}

if (isMainThread && openingProbeJson) {
  // Whether another process holds the overlay's opening lock as this command opens a SQLite connection to the overlay,
  // as it begins the read transaction that pins that connection's snapshot, and as it attaches the base, where it may
  // wait for the repository fetch lock.
  const probe = JSON.parse(openingProbeJson);
  const observed = [];
  const observe = step => observed.push({ step, openingHeld: openingHeld(probe.opening) ?? null });
  const sqlite = require('node:sqlite');
  const DatabaseSync = sqlite.DatabaseSync;
  sqlite.DatabaseSync = class extends DatabaseSync {
    constructor(filename, ...args) {
      if (String(filename) === probe.overlay) observe('open');
      super(filename, ...args);
    }
  };
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (typeof sql === 'string' && /^\s*BEGIN\b/i.test(sql) && this.location() === probe.overlay) observe('begin');
    return exec.call(this, sql, ...args);
  };
  onEvent(event => { if (matches({ type: 'attach', path: probe.baseDir }, event)) observe('attach'); });
  process.once('exit', () => fs.writeFileSync(probe.receipt, JSON.stringify(observed), { flag: 'wx' }));
}

if (isMainThread && failAtJson) {
  // The operation `at` fails once with EIO. At exit an independent process tries the repository fetch lock.
  const failure = JSON.parse(failAtJson);
  let failed = false;
  onEvent(event => {
    if (failed || !matches(failure.at, event)) return;
    failed = true;
    throw Object.assign(new Error(`EIO: injected failure, ${event.type} '${event.path}'`), { code: 'EIO' });
  });
  process.once('exit', () => fs.writeFileSync(failure.receipt, JSON.stringify({ failed, ...tryFetchLock(failure) }), { flag: 'wx' }));
}

if (isMainThread && attachReport) {
  // Records each successful SQLite attachment of a database under attachMatch.
  const { StatementSync } = require('node:sqlite');
  const run = StatementSync.prototype.run;
  StatementSync.prototype.run = function (...args) {
    const result = run.apply(this, args);
    const target = args.find(arg => typeof arg === 'string' && arg.includes(attachMatch));
    if (target !== undefined && /^\s*ATTACH\b/i.test(this.sourceSQL)) fs.appendFileSync(attachReport, `${target}\n`);
    return result;
  };
}

if (isMainThread && withdrawalJson) {
  const withdrawal = JSON.parse(withdrawalJson);
  const lease = path.join(withdrawal.baseDir, 'lease');
  function withdraw() {
    fs.mkdirSync(path.dirname(withdrawal.tombstone));
    fs.writeFileSync(withdrawal.tombstone, '', { flag: 'wx' });
    const collected = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'base', 'gc', '--repo', withdrawal.repo], {
      env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8',
    });
    assert.equal(collected.status, 0, collected.stderr);
    fs.writeFileSync(withdrawal.receipt, JSON.stringify({ retained: fs.existsSync(withdrawal.baseDir) }), { flag: 'wx' });
  }
  if (withdrawal.boundary === 'path') {
    const lstat = fs.lstatSync;
    fs.lstatSync = function (filename, ...args) {
      if (filename === withdrawal.baseDir) withdraw();
      return lstat.call(this, filename, ...args);
    };
  } else if (withdrawal.boundary === 'lease') {
    const open = fs.openSync;
    fs.openSync = function (filename, ...args) {
      if (filename === lease) withdraw();
      return open.call(this, filename, ...args);
    };
  } else {
    const childProcess = require('node:child_process');
    childProcess.spawnSync = function (command, args, options) {
      const result = spawnSync(command, args, options);
      if (command === 'flock' && args[0] === '-s' &&
        fs.readlinkSync(`/proc/self/fd/${options.stdio[3]}`) === lease) {
        assert.equal(result.status, 0);
        withdraw();
      }
      return result;
    };
  }
}

function recordLease() {
  const lease = path.join(parent, 'lease');
  const shared = spawnSync('flock', ['-sn', lease, 'true'], { stdio: 'ignore' }).status;
  const exclusive = spawnSync('flock', ['-xn', lease, 'true'], { stdio: 'ignore' }).status;
  fs.writeFileSync(leaseReport, JSON.stringify({ shared, exclusive }), { flag: 'wx' });
}

if (isMainThread && registration) {
  // Source builds omit the bundled scorer. Status reads metadata and counts.
  const load = DatabaseSync.prototype.loadExtension;
  DatabaseSync.prototype.loadExtension = function (filename, ...args) {
    if (path.basename(filename) !== 'codegraph-fts-scorer.so') return load.call(this, filename, ...args);
  };
  const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (to === registration) recordLease();
    return rename.call(this, from, to);
  };
}

if (isMainThread && (parent || ioReport)) {
  const read = fs.readFileSync;
  const observations = [];
  let checkedLease = false;
  fs.readFileSync = function (filename, ...args) {
    if (parent && !registration && !checkedLease && filename === path.join(parent, 'manifest.json')) {
      checkedLease = true;
      recordLease();
    }
    if (ioReport && (filename === '/proc/self/io' || filename === `/proc/${process.pid}/io`)) {
      if (unavailable) {
        observations.push(null);
        throw Object.assign(new Error('process I/O counters unavailable'), { code: 'ENOENT' });
      }
      const result = read.call(this, filename, ...args);
      const match = /^write_bytes:\s+(\d+)$/m.exec(String(result));
      assert(match, 'Linux procfs returned no write_bytes counter');
      observations.push(Number(match[1]));
      return result;
    }
    return read.call(this, filename, ...args);
  };
  if (ioReport) process.once('exit', () => fs.writeFileSync(ioReport, JSON.stringify(observations)));
}

if (isMainThread && fault) {
  const append = fs.appendFileSync;
  fs.appendFileSync = function (filename, data, ...args) {
    if (filename === phases && JSON.parse(String(data)).phase === 'base-materialize') {
      const stages = fs.readdirSync(bases).filter(name => name.startsWith('.building-'));
      assert.equal(stages.length, 1);
      const candidate = path.join(bases, stages[0], 'codegraph.db');
      assert(fs.statSync(candidate).mode & 0o200, 'candidate was already sealed');
      const db = new DatabaseSync(candidate, { enableForeignKeyConstraints: false });
      try { corrupt(db); } finally { db.close(); }
      fs.writeFileSync(faultReport, fault, { flag: 'wx' });
    }
    return append.call(this, filename, data, ...args);
  };
}

// Holds the seal's quick_check for a known time, so a test can tell which phase measured it.
if (isMainThread && slowQuickCheckMs) {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    if (sql === 'PRAGMA main.quick_check') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(slowQuickCheckMs));
    return prepare.call(this, sql, ...args);
  };
}

function corrupt(db) {
  const quickCheck = () => db.prepare('PRAGMA quick_check').get().quick_check;
  assert.equal(quickCheck(), 'ok');
  switch (fault) {
    case 'quick_check':
      db.exec(`CREATE TABLE fixture_check (value INTEGER CHECK (value = 0));
        PRAGMA ignore_check_constraints = ON;
        INSERT INTO fixture_check VALUES (1);
        PRAGMA ignore_check_constraints = OFF`);
      assert.match(quickCheck(), /CHECK constraint failed in fixture_check/);
      return;
    case 'edge':
      assert.equal(db.prepare(`UPDATE edges SET target = 'missing-fixture-node'
        WHERE id = (SELECT min(id) FROM edges)`).run().changes, 1);
      assert(db.prepare("SELECT 1 FROM pragma_foreign_key_check('edges')").get());
      break;
    case 'fts': {
      const integrity = "INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)";
      db.exec(integrity);
      const columns = 'rowid, id, name, qualified_name, docstring, signature';
      const remove = db.prepare(`INSERT INTO nodes_fts(nodes_fts, ${columns})
        SELECT 'delete', ${columns} FROM nodes WHERE name = 'caller' AND kind = 'function'`);
      const replace = db.prepare(`INSERT INTO nodes_fts(${columns})
        SELECT rowid, id, 'ftsfixturesentinel', qualified_name, docstring, signature
        FROM nodes WHERE name = 'caller' AND kind = 'function'`);
      assert.equal(remove.run().changes, 1);
      assert.equal(replace.run().changes, 1);
      assert(db.prepare("SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH 'ftsfixturesentinel'").get());
      assert.throws(() => db.exec(integrity));
      break;
    }
    case 'files':
      assert.equal(db.prepare("UPDATE files SET content_hash = 'incorrect' WHERE path = 'caller.ts'").run().changes, 1);
      break;
    case 'files-schema':
      db.exec('ALTER TABLE main.files RENAME TO fixture_renamed_files');
      assert.throws(() => db.prepare('SELECT 1 FROM main.files'), /no such table: main\.files/);
      break;
    default:
      assert.fail(`unknown fault ${fault}`);
  }
  assert.equal(quickCheck(), 'ok');
}
