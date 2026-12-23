const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { fileURLToPath } = require('node:url');

const { kind, ready, release } = JSON.parse(process.env.CODEGRAPH_HARNESS_FAULT);
const sleepWord = new Int32Array(new SharedArrayBuffer(4));
function pause() {
  fs.writeFileSync(ready, String(process.pid), { flag: 'wx' });
  for (let i = 0; i < 3000 && !fs.existsSync(release); i++) Atomics.wait(sleepWord, 0, 0, 10);
  if (!fs.existsSync(release)) throw new Error('publication gate was not released');
}

if (kind !== 'checkpoint') {
  const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if ((kind === 'overlay' && /^overlay-.+\.db$/.test(path.basename(to))) ||
        (kind === 'base-db' && path.basename(from).startsWith('.building-')) ||
        (kind === 'base-pointer' && path.basename(to) === 'newest')) pause();
    return rename.call(this, from, to);
  };
} else {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    if (!/^\s*PRAGMA\s+(?:main\.)?wal_checkpoint\s*\(\s*TRUNCATE\s*\)/i.test(sql)) return stmt;
    const get = stmt.get;
    const db = this;
    stmt.get = function (...args) {
      const file = db.location();
      if (!file || /(?:^|\/)codegraph\.db$/.test(file) === false) return get.apply(this, args);
      const reader = new DatabaseSync(file.startsWith('file:') ? fileURLToPath(file) : file);
      try {
        reader.exec('BEGIN IMMEDIATE');
        const result = get.apply(this, args);
        if (result.busy === 1) fs.writeFileSync(ready, JSON.stringify(result), { flag: 'wx' });
        return result;
      } finally { reader.close(); }
    };
    return stmt;
  };
}
