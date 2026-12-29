const fs = require('node:fs');
const path = require('node:path');
const sqlite = require('node:sqlite');
const { DatabaseSync } = sqlite;
const { fileURLToPath } = require('node:url');

const { kind, ready, release, base, overlay, lease, repoDir, entry } = JSON.parse(process.env.CODEGRAPH_HARNESS_FAULT);
const sleepWord = new Int32Array(new SharedArrayBuffer(4));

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

if (kind === 'extra-write') {
  const { isMainThread } = require('node:worker_threads');
  if (isMainThread && entry === process.argv[1] && process.argv[2] === 'init') {
    const block = Buffer.alloc(1024 * 1024);
    const fd = fs.openSync(path.join(process.env.TMPDIR, 'extra-write.bin'), 'wx', 0o600);
    try {
      for (let i = 0; i < 65; i++) {
        let offset = 0;
        while (offset < block.length) {
          const written = fs.writeSync(fd, block, offset, block.length - offset);
          if (written <= 0) throw new Error('extra-write control made no progress');
          offset += written;
        }
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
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
      const file = db.location();
      if (!file || /(?:^|\/)codegraph\.db$/.test(file) === false) return get.apply(this, args);
      const reader = new DatabaseSync(file.startsWith('file:') ? fileURLToPath(file) : file);
      try {
        reader.exec('BEGIN IMMEDIATE');
        const result = get.apply(this, args);
        if (result.busy === 1) markReady(result);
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
