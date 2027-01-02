const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const rawTables = [
  { table: 'nodes', path: 'raw.file_path', exclude: ['updated_at'] },
  { table: 'edges', path: 'owner.file_path', exclude: ['id'], ownerColumn: 'source' },
  { table: 'unresolved_refs', path: 'raw.file_path', exclude: ['id'] },
  { table: 'object_members', path: 'owner.file_path', exclude: ['id'], ownerColumn: 'owner' },
];

function captureRawFiles(db) {
  const files = db.prepare('SELECT path, content_hash AS contentHash, size, language FROM main.files ORDER BY path').all();
  assert(files.length > 0, 'UNKNOWN: fresh extraction recorded no file rows');
  const digests = new Map(files.map(({ path, language }) => [path, createHash('sha256').update(JSON.stringify(language) + '\n')]));
  for (const { table, path, exclude, ownerColumn } of rawTables) {
    const names = db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => name);
    assert(names.length > 0, `UNKNOWN: fresh extraction has no ${table} schema`);
    const fields = names.filter(name => !exclude.includes(name)).map(name => `raw."${name.replaceAll('"', '""')}"`);
    const owner = ownerColumn ? `LEFT JOIN main.nodes owner ON owner.id = raw.${ownerColumn}` : '';
    const rows = db.prepare(`SELECT ${path} AS owner_path, ${fields.join(', ')} FROM main.${table} raw ${owner}
      ORDER BY ${path}, ${fields.join(', ')}`).iterate();
    for (const { owner_path, ...row } of rows) {
      const digest = digests.get(owner_path);
      assert(digest, `UNKNOWN: raw ${table} row has no indexed file origin`);
      digest.update(JSON.stringify([table, row]) + '\n');
    }
  }
  return files.map(({ path, contentHash, size }) => ({ path, contentHash, size, rawFacts: digests.get(path).digest('hex') }));
}

const { dist, output } = JSON.parse(process.env.CODEGRAPH_HARNESS_RAW_FILE_FACTS);
const phases = require(join(dist, 'shared', 'phases.js'));
const observe = phases.observeSharedPhases;
phases.observeSharedPhases = function (db, ...args) {
  const observer = observe.call(this, db, ...args);
  return {
    sample() { observer?.sample(); },
    enter(phase) { observer?.enter(phase); },
    checkpoint(phase) {
      if (phase === 'raw') writeFileSync(output, JSON.stringify(captureRawFiles(db)), { flag: 'wx', mode: 0o600 });
      observer?.checkpoint(phase);
    },
    finish() { observer?.finish(); },
  };
};
