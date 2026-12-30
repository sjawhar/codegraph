'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const sqlite = require('node:sqlite');

const { DatabaseSync } = sqlite;
const identitySql = 'SELECT codegraph_legacy_file_has_moved() AS moved';
const flags = ['--disable-warning=ExperimentalWarning'];

function inode(filename) {
  const { dev, ino } = fs.statSync(filename, { bigint: true });
  return `${dev}:${ino}`;
}

function exchange(a, b) {
  execFileSync('python3', ['-c', `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))`, a, b]);
}

function seed(filename, kind, value) {
  // This is an independent SQLite process. SIGKILL leaves a committed WAL or
  // a hot rollback journal whose uncommitted pages spilled to the main file.
  const program = `
    const { DatabaseSync } = require('node:sqlite');
    const [filename, kind, value] = process.argv.slice(1);
    const db = new DatabaseSync(filename);
    if (kind === 'wal') db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    db.prepare('UPDATE witness SET value=?').run(value);
    if (kind === 'journal') {
      db.exec("PRAGMA synchronous=FULL; PRAGMA cache_size=4; BEGIN IMMEDIATE; " +
        "UPDATE witness SET value='uncommitted'; UPDATE pressure SET data=randomblob(3500)");
    }
    process.kill(process.pid, 'SIGKILL');
  `;
  const writer = spawnSync(process.execPath, [...flags, '-e', program, filename, kind, value], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(writer.error);
  assert.equal(writer.signal, 'SIGKILL', writer.stderr);
  const bytes = fs.readFileSync(`${filename}-${kind}`);
  assert(bytes.length > 512);
  const magic = bytes.subarray(0, 8).toString('hex');
  if (kind === 'wal') {
    assert.match(magic, /^377f068[23]/);
    fs.unlinkSync(`${filename}-shm`);
  } else {
    assert.equal(magic, 'd9d505f920a163d7');
    assert.equal(mainValue(filename), 'uncommitted');
  }
  return { bytes: bytes.length, magic };
}

function mainValue(filename) {
  const url = pathToFileURL(filename);
  url.search = '?vfs=unix&mode=ro&immutable=1';
  const db = new DatabaseSync(url.href, { readOnly: true });
  try {
    return db.prepare('SELECT value FROM witness').get().value;
  } finally {
    db.close();
  }
}

function snapshot(filename) {
  return ['', '-wal', '-shm', '-journal'].map(suffix => {
    const target = filename + suffix;
    return fs.existsSync(target) ? fs.readFileSync(target) : null;
  });
}

function lockStates(filename) {
  return [path.dirname(filename), `${filename}.flock`, filename].map(target => {
    const result = spawnSync('flock', ['-x', '-n', target, 'true'], { encoding: 'utf8', timeout: 5_000 });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    return result.status;
  });
}

function run(dist, kind, swapped, expected) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-legacy exchange-'));
  const live = path.join(fixture, '.codegraph');
  const peer = path.join(fixture, 'replacement');
  const main = path.join(live, 'codegraph.db');
  const other = path.join(peer, 'codegraph.db');
  const held = swapped ? other : main;
  const replacement = swapped ? main : other;
  try {
    fs.mkdirSync(live);
    const initial = new DatabaseSync(main);
    try {
      initial.exec(`CREATE TABLE witness(value TEXT); INSERT INTO witness VALUES ('original');
        CREATE TABLE pressure(data BLOB); WITH RECURSIVE rows(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM rows WHERE i < 60)
          INSERT INTO pressure SELECT randomblob(3500) FROM rows;`);
      if (kind === 'wal') initial.exec('PRAGMA journal_mode=WAL');
    } finally {
      initial.close();
    }
    fs.writeFileSync(`${main}.flock`, '');
    fs.cpSync(live, peer, { recursive: true });
    const ownJournal = !swapped ? seed(main, kind, 'held commit') : undefined;
    const foreignJournal = seed(other, kind, 'foreign commit');
    const foreignFiles = snapshot(other);
    const before = inode(main);
    const otherInode = inode(other);
    assert.notEqual(before, otherInode);
    assert.deepEqual(lockStates(main), [0, 0, 0]);

    let observedOpen;
    let firstSql;
    let closed = false;
    let whileOpen;
    // Schedule the directory exchange at the first SQL boundary, after the
    // adapter's native open and lease checks. Both SQLite calls stay real.
    sqlite.DatabaseSync = class extends DatabaseSync {
      constructor(filename, ...options) {
        super(filename, ...options);
        if (String(filename).includes('codegraph_retirement=1')) observedOpen = this;
      }
      prepare(sql, ...options) {
        if (this === observedOpen && firstSql === undefined) {
          firstSql = sql;
          assert.equal(sql, identitySql);
          whileOpen = lockStates(main);
          assert.deepEqual(whileOpen, [1, 1, 1]);
          if (swapped) exchange(live, peer);
          assert.equal(inode(held), before);
          assert.equal(inode(replacement), otherInode);
        }
        return super.prepare(sql, ...options);
      }
      close() {
        super.close();
        if (this === observedOpen) closed = true;
      }
    };

    const { createDatabase } = require(path.join(dist, 'db/sqlite-adapter.js'));
    const { db } = createDatabase(main, { readOnly: kind === 'wal' });
    let value;
    let moved;
    let error;
    let foreignShm;
    let heldShm;
    try {
      assert.equal(firstSql, identitySql);
      moved = db.hasMovedFromPath();
      value = db.prepare('SELECT value FROM witness').get().value;
      if (kind === 'journal') db.exec("UPDATE witness SET value='own write'");
    } catch (cause) {
      error = { code: cause.code, errcode: cause.errcode, message: cause.message };
    } finally {
      foreignShm = fs.existsSync(`${replacement}-shm`);
      heldShm = fs.existsSync(`${held}-shm`);
      db.close();
    }
    assert(closed, 'the same SQLite handle must close while its process is live');
    const afterClose = lockStates(held);
    assert.deepEqual(afterClose, [0, 0, 0]);
    const durableValue = mainValue(held);
    const foreignUnchanged = snapshot(replacement).every((bytes, i) =>
      bytes === null ? foreignFiles[i] === null : foreignFiles[i]?.equals(bytes));
    const receipt = { kind, swapped, expected, foreignJournal, ownJournal, inode: before, otherInode, firstSql, moved,
      value, error, foreignShm, heldShm, durableValue, foreignUnchanged, whileOpen, afterClose, sqliteClosed: closed };
    console.log(JSON.stringify(receipt));

    if (expected === 'red' && swapped) {
      if (kind === 'wal') {
        assert.equal(value, 'foreign commit');
        assert.equal(foreignShm, true);
      } else {
        assert.equal(durableValue, 'foreign commit');
        assert.equal(foreignUnchanged, false);
      }
      return;
    }
    assert.equal(moved, false);
    assert.equal(error, undefined);
    assert.equal(value, swapped ? 'original' : 'held commit');
    assert.equal(foreignShm, false);
    assert.equal(foreignUnchanged, true);
    if (kind === 'wal' && !swapped) assert.equal(heldShm, true);
    if (kind === 'journal') {
      assert.equal(durableValue, 'own write');
      assert.equal(fs.existsSync(`${held}-journal`), false);
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

const [dist, kind, scenario, expected] = process.argv.slice(2);
assert(path.isAbsolute(dist));
assert(['wal', 'journal'].includes(kind));
assert(['exchange', 'unchanged'].includes(scenario));
assert(['red', 'green'].includes(expected));
run(dist, kind, scenario === 'exchange', expected);
