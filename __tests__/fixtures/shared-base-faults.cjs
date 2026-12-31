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
