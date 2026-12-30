'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const [dist, expected = 'green', secondVfs = 'guarded'] = process.argv.slice(2);
assert(path.isAbsolute(dist));
assert(['red', 'green'].includes(expected));
assert(['guarded', 'unix'].includes(secondVfs));
const { loadGuardedVfs, legacyDatabaseUri } = require(path.join(dist, 'db/fts-scorer.js'));
loadGuardedVfs(DatabaseSync);
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shm-close-'));
const held = path.join(fixture, 'held');
const unrelated = path.join(fixture, 'unrelated');
const name = 'codegraph.db';
const shm = `${name}-shm`;
const sentinel = path.join(unrelated, shm);

function directoryFds(directory) {
  return fs.readdirSync('/proc/self/fd').flatMap(entry => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${entry}`) === directory ? [Number(entry)] : [];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [];
    }
  });
}
let first;
let second;
let firstDir;
let secondDir;
const reused = [];
try {
  fs.mkdirSync(held);
  fs.mkdirSync(unrelated);
  fs.writeFileSync(sentinel, 'another directory');
  firstDir = fs.openSync(held, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  if (secondVfs === 'guarded') secondDir = fs.openSync(held, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const open = fd => new DatabaseSync(legacyDatabaseUri(`/proc/self/fd/${fd}/${name}`, undefined));
  first = open(firstDir);
  first.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE fixture(a);');
  const ordinary = pathToFileURL(path.join(held, name));
  ordinary.searchParams.set('vfs', 'unix');
  second = secondDir === undefined ? new DatabaseSync(ordinary.href) : open(secondDir);
  assert.equal(second.prepare('SELECT count(*) AS count FROM fixture').get().count, 0);
  first.close();
  const released = firstDir;
  fs.closeSync(firstDir);
  firstDir = undefined;
  // Force descriptor-number reuse while the second SQLite handle still owns
  // the same WAL and Unix SQLite's per-inode shared-memory object.
  while (reused.length < 64 && !reused.includes(released)) {
    reused.push(fs.openSync(unrelated, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY));
  }
  assert(reused.includes(released));
  assert(fs.existsSync(path.join(held, shm)));
  const anchorsBeforeClose = directoryFds(held).filter(fd => fd !== secondDir).length;
  second.exec('INSERT INTO fixture VALUES (42)');
  second.close();
  const heldShm = fs.existsSync(path.join(held, shm));
  const foreignShm = fs.existsSync(sentinel);
  const anchorsAfterClose = directoryFds(held).filter(fd => fd !== secondDir).length;
  console.log(JSON.stringify({ case: 'shm close after descriptor reuse', expected, secondVfs, released,
    heldShm, foreignShm, anchorsBeforeClose, anchorsAfterClose }));
  assert.equal(foreignShm, expected === 'green');
  assert.equal(heldShm, expected === 'red');
  assert.equal(anchorsBeforeClose > 0, expected === 'green');
  assert.equal(anchorsAfterClose, 0);
  if (expected === 'green') assert.equal(fs.readFileSync(sentinel, 'utf8'), 'another directory');
} finally {
  if (first?.isOpen) first.close();
  if (second?.isOpen) second.close();
  if (firstDir !== undefined) fs.closeSync(firstDir);
  if (secondDir !== undefined) fs.closeSync(secondDir);
  for (const fd of reused) fs.closeSync(fd);
  fs.rmSync(fixture, { recursive: true, force: true });
}
