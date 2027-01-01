// Ruling 199 item 7: the content-class base row adds seal time, and the seal
// part reports it with the seal time of ruling 184 item 5. The fixtures are
// the real stderr of `codegraph base build` with
// CODEGRAPH_TRACE_REFERENCE_WITNESS=1 on codegraph's own tree (c2 43fd3200's
// tree), captured in managed Job infra-6812-r9-public-capture1-p64w8 (UID
// a8b5943e-f410-41a4-bd08-5fb7bde3635c) and copied byte for byte:
// - seal-fixtures/c2-43fd3200-base-build.stderr: the release archive built at
//   c2 43fd3200 (a head with c2);
// - seal-fixtures/pre-c2-14dd3352-base-build.stderr: the release archive built
//   at 14dd3352 (a head without c2).
// Each file's SHA-256 is the Job object's, so an edit fails here first. The
// test reads the stage records itself, not through seal.mjs: the stage name
// and the values it expects come from the captured lines.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { checkSealStage } from './seal.mjs';

function captured(name, sha256) {
  const bytes = readFileSync(new URL(`./seal-fixtures/${name}`, import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, `${name} is not the captured Job output`);
  return bytes.toString('utf8');
}

const withC2 = captured('c2-43fd3200-base-build.stderr',
  'dc87895a838f8ae655f684bd401a976a76a3141febe125b6373f7d41b6578891');
const withoutC2 = captured('pre-c2-14dd3352-base-build.stderr',
  'd6e1caca74f84d65fa38492becd77a967b1fe04f486f51c7a0fb12691fd054f1');

const prefix = '[base-build-progress] ';
const entryOf = line => line.startsWith(prefix) ? JSON.parse(line.slice(prefix.length)) : null;
const stagesOf = stderr => new Set(stderr.split('\n').map(entryOf).filter(Boolean).map(({ stage }) => stage));

// The content-class stage is the one stage the c2 build records and the build
// without c2 does not (`content-classes-seal` at 43fd3200).
const c2Stages = [...stagesOf(withC2)].filter(stage => !stagesOf(withoutC2).has(stage));
assert.equal(c2Stages.length, 1, `stages only the c2 build records: ${c2Stages.join(', ')}`);
const [contentClassStage] = c2Stages;
// Ruling 184 item 5's stage, in both captures.
const readStatisticsStage = 'read-statistics-seal';

function doneRecord(stderr, stage) {
  const found = stderr.split('\n').map(entryOf).filter(entry => entry?.stage === stage && entry.event === 'done');
  assert.equal(found.length, 1, `one ${stage} done record in the capture`);
  return found[0];
}

function scratchDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'seal-c2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The two summary tables present and nonempty, so the record is what decides.
function sealedDatabase(t) {
  const path = join(scratchDir(t), 'codegraph.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE shared_file_edge_totals (file_path TEXT PRIMARY KEY, edge_count INTEGER) WITHOUT ROWID;
    INSERT INTO shared_file_edge_totals VALUES ('a.ts', 2);
    CREATE TABLE shared_node_fts_tokens (node_id TEXT PRIMARY KEY, tokens INTEGER) WITHOUT ROWID;
    INSERT INTO shared_node_fts_tokens VALUES ('a', 1), ('b', 4);`);
  db.close();
  return path;
}

const unknownFor = stage => error => new RegExp(`^UNKNOWN: .*${stage}`).test(error?.message ?? '');

test('a head with c2: the seal part reports the content-class seal time beside the read-statistics seal time', t => {
  const contentClasses = doneRecord(withC2, contentClassStage);
  const readStatistics = doneRecord(withC2, readStatisticsStage);
  const scratch = scratchDir(t);
  const logged = [];
  const result = checkSealStage({ stderr: withC2, database: sealedDatabase(t), scratch, log: line => logged.push(line) });
  assert.equal(result.wallMs, readStatistics.wallMs);
  assert.equal(result.databasePageBytesAdded, readStatistics.databasePageBytesAdded);
  assert.deepEqual(result.contentClasses, { stage: contentClasses.stage, wallMs: contentClasses.wallMs,
    databasePageBytesAdded: contentClasses.databasePageBytesAdded });
  assert.deepEqual(JSON.parse(readFileSync(join(scratch, 'seal-stage.json'), 'utf8')).contentClasses, result.contentClasses);
  assert(logged.some(line => line.includes(`${contentClassStage}: wallMs=${contentClasses.wallMs} `
    + `databasePageBytesAdded=${contentClasses.databasePageBytesAdded}`)), logged.join('\n'));
  // The part's own controls cover the content-class record too.
  assert(result.controls.some(label => label.includes(contentClassStage)), result.controls.join(', '));
});

test('a head with c2 whose output lacks one matched content-class done record is UNKNOWN, never a pass', t => {
  const lines = withC2.split('\n');
  const isRecord = (line, event) => entryOf(line)?.stage === contentClassStage && entryOf(line).event === event;
  const done = doneRecord(withC2, contentClassStage);
  const replaceDone = line => lines.map(row => isRecord(row, 'done') ? line : row);
  const { wallMs, ...withoutWallMs } = done;
  const { databasePageBytesAdded, ...withoutPageBytes } = done;
  assert.equal(typeof wallMs, 'number');
  assert.equal(typeof databasePageBytesAdded, 'number');
  const variants = [
    ['done record removed', lines.filter(line => !isRecord(line, 'done'))],
    ['done record repeated', lines.flatMap(line => isRecord(line, 'done') ? [line, line] : [line])],
    ['start record removed', lines.filter(line => !isRecord(line, 'start'))],
    ['done before start', lines.map(line => isRecord(line, 'start') ? lines.find(row => isRecord(row, 'done'))
      : isRecord(line, 'done') ? lines.find(row => isRecord(row, 'start')) : line)],
    ['no wall time', replaceDone(prefix + JSON.stringify(withoutWallMs))],
    ['no page bytes', replaceDone(prefix + JSON.stringify(withoutPageBytes))],
    ['malformed done record', replaceDone(`${prefix}{"stage":"${contentClassStage}","event":"done",`)],
  ];
  for (const [label, variant] of variants) {
    assert.notEqual(variant.join('\n'), withC2, `${label}: the variant must differ from the capture`);
    assert.throws(() => checkSealStage({ stderr: variant.join('\n'), database: sealedDatabase(t), scratch: scratchDir(t),
      log() {} }), unknownFor(contentClassStage), label);
  }
});

test('a head without c2 (no content-class stage record) is judged as before', t => {
  assert(!withoutC2.includes(contentClassStage), 'the capture without c2 has no content-class record');
  const readStatistics = doneRecord(withoutC2, readStatisticsStage);
  const result = checkSealStage({ stderr: withoutC2, database: sealedDatabase(t), scratch: scratchDir(t), log() {} });
  assert.equal(result.wallMs, readStatistics.wallMs);
  assert.equal(result.databasePageBytesAdded, readStatistics.databasePageBytesAdded);
  assert.equal(result.contentClasses ?? null, null);
  assert.deepEqual(result.tables, { shared_file_edge_totals: 1, shared_node_fts_tokens: 2 });
  // Ruling 184's record is still required.
  const lines = withoutC2.split('\n');
  const noDone = lines.filter(line => !(entryOf(line)?.stage === readStatisticsStage && entryOf(line).event === 'done'));
  assert.equal(noDone.length, lines.length - 1);
  assert.throws(() => checkSealStage({ stderr: noDone.join('\n'), database: sealedDatabase(t), scratch: scratchDir(t),
    log() {} }), unknownFor(readStatisticsStage));
});
