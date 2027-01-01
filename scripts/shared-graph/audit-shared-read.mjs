import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defineCheck } from './check-failure.mjs';

const sharedReadDatabase = defineCheck('harness.cli-read-database', 'WRONG_DATABASE');

export function auditSharedRead(trace, pair, command) {
  let log;
  try { log = readFileSync(trace, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    assert.fail(`UNKNOWN: no SQLite graph read trace for ${command}`);
  }
  assert(log.length && log.endsWith('\n'), `UNKNOWN: incomplete SQLite graph read trace for ${command}`);
  for (const line of log.trimEnd().split('\n')) {
    const { table, schema, main, base, location } = JSON.parse(line);
    const attached = main === pair.overlay && base === pair.base;
    const valid = attached && (schema === 'temp' || location === pair.overlay || location === pair.base);
    sharedReadDatabase.assert(valid, { table, path: location ?? main ?? ':memory:' },
      `${command} read ${schema}.${table} through ${main ?? ':memory:'} with base ${base ?? '(none)'}`);
  }
}
