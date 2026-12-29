const fs = require('node:fs');
const path = require('node:path');
const sqlite = require('node:sqlite');
const { DatabaseSync } = sqlite;
const { fileURLToPath } = require('node:url');

const { kind, ready, release, base, overlay, lease, repoDir, dist } = JSON.parse(process.env.CODEGRAPH_HARNESS_FAULT);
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

if (kind === 'lease-before-open') {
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
  snapshot.compareSnapshot = function (root, parent, source) {
    const result = compareSnapshot.call(this, root, parent, source);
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
