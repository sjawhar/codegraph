import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Ruling 184 item 5: the seal time of the two summary tables comes from the
// CLI's own base-build stage record. `codegraph base build` writes these
// records to stderr only with CODEGRAPH_TRACE_REFERENCE_WITNESS=1.
// Ruling 199 item 7: the content-class base row adds seal time, reported with
// it. A build with c2 records that stage too; a build without c2 records none
// of it, and its seal is judged on the read-statistics stage alone.
const progressPrefix = '[base-build-progress] ';
const memoryPrefix = '[base-build-memory] ';
export const sealStage = 'read-statistics-seal';
export const contentClassSealStage = 'content-classes-seal';
export const summaryTables = ['shared_file_edge_totals', 'shared_node_fts_tokens'];

const unknown = message => new Error(`UNKNOWN: ${message}`);

function progressRecords(lines, stage) {
  const records = [];
  for (const line of lines) {
    if (!line.startsWith(progressPrefix)) continue;
    let entry;
    try {
      entry = JSON.parse(line.slice(progressPrefix.length));
    } catch {
      if (line.includes(stage)) throw unknown(`malformed ${stage} progress record: ${line.slice(0, 200)}`);
      continue;
    }
    if (entry?.stage === stage) records.push({ line, entry });
  }
  return records;
}

// One start record and then one done record with a finite wall time and the
// database page bytes the stage added.
function stageMeasurement(lines, stage) {
  const records = progressRecords(lines, stage).map(({ entry }) => entry);
  const events = records.map(({ event }) => event).join(', ') || 'none';
  if (records.length !== 2 || records[0].event !== 'start' || records[1].event !== 'done') {
    throw unknown(`expected one ${stage} start record and then one done record; got ${events}`);
  }
  const { wallMs, databasePageBytesAdded } = records[1];
  if (typeof wallMs !== 'number' || !Number.isFinite(wallMs) || wallMs < 0) {
    throw unknown(`the ${stage} done record has no wall time`);
  }
  if (!Number.isSafeInteger(databasePageBytesAdded) || databasePageBytesAdded < 0) {
    throw unknown(`the ${stage} done record has no database page bytes`);
  }
  return { wallMs, databasePageBytesAdded };
}

export function readStatisticsSeal(stderr) {
  return stageMeasurement(String(stderr).split('\n'), sealStage);
}

// The read-statistics seal and, when the build recorded any content-class seal
// record, that stage's measurement as `contentClasses`.
export function sealStages(stderr) {
  const lines = String(stderr).split('\n');
  const measured = stageMeasurement(lines, sealStage);
  if (!progressRecords(lines, contentClassSealStage).length) return measured;
  return { ...measured, contentClasses: { stage: contentClassSealStage, ...stageMeasurement(lines, contentClassSealStage) } };
}

function isStageRecord(line, stage, event) {
  if (!line.startsWith(progressPrefix)) return false;
  try {
    const entry = JSON.parse(line.slice(progressPrefix.length));
    return entry?.stage === stage && (event === undefined || entry.event === event);
  } catch {
    return false;
  }
}

function memoryRecord(lines) {
  const line = lines.findLast(row => row.startsWith(memoryPrefix));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(memoryPrefix.length));
  } catch {
    return null;
  }
}

export function checkSealStage({ stderr, database, scratch, log = console.log, parse = sealStages, stage }) {
  stage?.('seal-stage-record');
  const lines = String(stderr).split('\n');
  const measured = parse(lines.join('\n'));
  // Each control removes or repeats the real record. A parser that accepts any
  // of them cannot tell a measured seal from a missing one.
  const controls = [
    ['records removed', () => lines.filter(line => !isStageRecord(line, sealStage))],
    ['done removed', () => lines.filter(line => !isStageRecord(line, sealStage, 'done'))],
    ['done duplicated', () => lines.flatMap(line => isStageRecord(line, sealStage, 'done') ? [line, line] : [line])],
  ];
  // With the content-class stage started, its done record is required too.
  // Removing all of its records is not a control: that is a build without c2.
  if (measured.contentClasses) {
    controls.push(
      [`${contentClassSealStage} done removed`,
        () => lines.filter(line => !isStageRecord(line, contentClassSealStage, 'done'))],
      [`${contentClassSealStage} done duplicated`,
        () => lines.flatMap(line => isStageRecord(line, contentClassSealStage, 'done') ? [line, line] : [line])],
    );
  }
  for (const [label, mutate] of controls) {
    let accepted = true;
    try {
      parse(mutate().join('\n'));
    } catch (error) {
      if (!/^UNKNOWN: /.test(error?.message ?? '')) throw error;
      accepted = false;
    }
    if (accepted) throw unknown(`seal control ${label} was accepted`);
  }
  const contentClasses = measured.contentClasses
    ? `${contentClassSealStage}: wallMs=${measured.contentClasses.wallMs} `
      + `databasePageBytesAdded=${measured.contentClasses.databasePageBytesAdded}`
    : `${contentClassSealStage}: no record (a build without c2)`;
  log(`seal stage ${sealStage}: wallMs=${measured.wallMs} databasePageBytesAdded=${measured.databasePageBytesAdded}; `
    + `${contentClasses}; controls rejected: ${controls.map(([label]) => label).join(', ')}`);

  stage?.('summary-tables');
  const tables = {};
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    for (const table of summaryTables) {
      const present = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table);
      if (!present) throw unknown(`the sealed base has no ${table} table`);
      const { rows } = db.prepare(`SELECT count(*) AS rows FROM main."${table}"`).get();
      if (!(rows > 0)) throw unknown(`the sealed base has no ${table} rows`);
      tables[table] = rows;
    }
  } finally {
    db.close();
  }
  const result = { stage: sealStage, ...measured, contentClasses: measured.contentClasses ?? null, tables,
    controls: controls.map(([label]) => label), memory: memoryRecord(lines) };
  writeFileSync(join(scratch, 'seal-stage.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  log(`seal summary tables: ${JSON.stringify(tables)}`);
  return result;
}
