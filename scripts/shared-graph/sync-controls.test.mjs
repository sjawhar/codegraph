// Self-tests of sync-controls.mjs on a real CLI. Each test breaks what a
// control watches and requires the control to report it; a clean twin must pass.
//
//   CODEGRAPH_TEST_CLI=<archive>/bin/codegraph node --test scripts/shared-graph/sync-controls.test.mjs
//
// Without CODEGRAPH_TEST_CLI every test fails: a missing CLI is not a pass.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { expectCheckFailure, isCheckFailure } from './check-failure.mjs';
import { Fixture, PUBLIC_FIXTURE, Unknown, sweepFile } from './repair-fixture.mjs';
import { assertPublishedRows, locatePair, runOrdinalSweep } from './sync-controls.mjs';
import { dyingCli } from './dying-cli.mjs';

const require = createRequire(import.meta.url);
const initArgs = ['init', '--yes', '--local-only'];
const addedSymbol = 'sweepAdded';

function releaseCli() {
  assert(process.env.CODEGRAPH_TEST_CLI, 'provide a CodeGraph release executable in CODEGRAPH_TEST_CLI');
  return realpathSync(process.env.CODEGRAPH_TEST_CLI);
}

function scratchDir(t, label) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), `sync-controls-${label}-`)));
  if (process.env.CHECK_TOOLS_KEEP !== '1') t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A shared checkout that synced one added file, and a fresh index of the same
// tree: the pair assertPublishedRows compares after a retry or in a census.
function publishedPair(t) {
  const cli = releaseCli();
  const fixture = new Fixture(scratchDir(t, 'rows'), 'fixture', PUBLIC_FIXTURE, { cli, extraEnv: { GIT_ALLOW_PROTOCOL: 'file' } });
  fixture.caseName = 'published-rows';
  fixture.setUp();
  for (const root of [fixture.checkout, fixture.fresh]) writeFileSync(join(root, 'src/added.ts'), sweepFile([addedSymbol]));
  assert.equal(fixture.codegraph(fixture.checkout, ['sync'], { label: 'shared-sync' }).status, 0, 'shared sync');
  assert.equal(fixture.codegraph(fixture.fresh, initArgs, { label: 'fresh-init' }).status, 0, 'fresh init');
  const { DatabaseConnection } = require(join(dirname(dirname(cli)), 'lib', 'dist', 'db', 'index.js'));
  const pair = locatePair(fixture);
  const check = (label, target = fixture) => assertPublishedRows(target, {}, pair, DatabaseConnection, label);
  // Runs `plant` on the published overlay, checks, and runs `revert`.
  const planted = (label, plant, revert) => {
    const overlay = new DatabaseSync(pair.overlay);
    try {
      overlay.exec(plant);
      try { return expectCheckFailure(() => check(label), 'ROW_MISMATCH', { check: 'rows.search-index' }); }
      finally { overlay.exec(revert); }
    } finally { overlay.close(); }
  };
  return { fixture, pair, check, planted };
}

test('shared-versus-fresh row parity rejects a stale vocabulary row', (t) => {
  const { check, planted } = publishedPair(t);
  check('clean');
  // A vocabulary row the fresh index does not hold, for a name the reader shows.
  const vocabulary = planted('stale vocabulary row', `INSERT INTO name_segment_vocab VALUES ('stale', '${addedSymbol}')`,
    "DELETE FROM name_segment_vocab WHERE segment = 'stale'");
  assert.equal(vocabulary.detail.table, 'name_segment_vocab');
  check('reverted');
});

test('shared-versus-fresh row parity rejects a stale search posting', (t) => {
  const { check, planted } = publishedPair(t);
  check('clean');
  // A renamed node whose postings kept the old name (the B7 class): the node
  // row is unchanged, its search posting names what it was called before.
  const rename = (from, to) => `
    INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
      SELECT 'delete', rowid, id, ${from}, qualified_name, docstring, signature FROM nodes WHERE name = '${addedSymbol}';
    INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
      SELECT rowid, id, ${to}, qualified_name, docstring, signature FROM nodes WHERE name = '${addedSymbol}';`;
  const posting = planted('stale search posting', rename('name', "'sweepBefore'"), rename("'sweepBefore'", 'name'));
  assert.equal(posting.detail.table, 'nodes_fts');
  check('reverted');
});

// compareRows reports its own blindness as a plain UNKNOWN assertion. It is
// not a difference between the graphs, so it must not become ROW_MISMATCH.
test('row parity reports a fresh index it cannot read as UNKNOWN, not ROW_MISMATCH', (t) => {
  const { fixture, check } = publishedPair(t);
  const blind = join(fixture.root, 'blind-fresh');
  mkdirSync(join(blind, '.codegraph'), { recursive: true });
  new DatabaseSync(join(blind, '.codegraph', 'codegraph.db')).close();
  assert.throws(() => check('tableless fresh index', { ...fixture, fresh: blind }),
    (error) => error instanceof Unknown && !isCheckFailure(error) && /^UNKNOWN: /.test(error.message));
});

// A harness error after the comparison is neither a graph difference nor
// UNKNOWN: it must reach the caller as itself.
test('row parity passes a harness error through unchanged', (t) => {
  const { fixture, check } = publishedPair(t);
  assert.throws(() => check('missing evidence directory', { ...fixture, root: join(fixture.root, 'absent') }),
    (error) => !isCheckFailure(error) && !(error instanceof Unknown) && error.code === 'ENOENT');
});

// A release CLI whose shared `sync` runs `sql` on the overlay it just
// published, after the product wrote it: a product defect the census parity
// must see. The launcher execs the real one, so the writer's PID, and with it
// its fault receipts, is unchanged. `lib` replaces the packaged modules the
// harness loads beside the launcher (default: the real ones).
function defectiveProduct(t, { sql, lib } = {}) {
  const real = releaseCli();
  const root = join(scratchDir(t, 'product'), 'product');
  mkdirSync(join(root, 'bin'), { recursive: true });
  const plant = join(root, 'plant.cjs');
  writeFileSync(plant, `'use strict';
const { isMainThread } = require('node:worker_threads');
if (isMainThread && process.argv[2] === 'sync' && process.env.CODEGRAPH_SHARED_CONFIG && ${JSON.stringify(Boolean(sql))}) {
  process.on('exit', (code) => {
    if (code !== 0) return;
    const { readdirSync } = require('node:fs');
    const { join } = require('node:path');
    const { DatabaseSync } = require('node:sqlite');
    const local = join(process.cwd(), '.codegraph');
    const db = new DatabaseSync(join(local, readdirSync(local).find((entry) => /^overlay-.+\\.db$/.test(entry))));
    try { db.exec(${JSON.stringify(sql ?? '')}); } finally { db.close(); }
  });
}
`);
  const launcher = join(root, 'bin', 'codegraph');
  writeFileSync(launcher, `#!/bin/sh\nNODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--require ${JSON.stringify(plant)}"\n` +
    `export NODE_OPTIONS\nexec ${JSON.stringify(real)} "$@"\n`);
  chmodSync(launcher, 0o755);
  if (lib) {
    for (const [file, body] of Object.entries(lib)) {
      mkdirSync(dirname(join(root, 'lib', 'dist', file)), { recursive: true });
      writeFileSync(join(root, 'lib', 'dist', file), body);
    }
  } else symlinkSync(join(dirname(dirname(real)), 'lib'), join(root, 'lib'), 'dir');
  return launcher;
}

const census = (t, cli) => runOrdinalSweep({ cli, source: null, scratch: scratchDir(t, 'sweep'), caseName: 'fault-sweep-initial-census' });

// Requires `sweep` to reject with an error `accept` takes; a result or another
// error fails with what the sweep returned or threw.
async function rejects(sweep, accept) {
  let result;
  try {
    result = await sweep;
  } catch (error) {
    assert(accept(error), `the sweep threw another error: ${error?.stack ?? error}`);
    return error;
  }
  assert.fail(`the sweep returned ${JSON.stringify(result)}`);
}

test('census twin: the wrapped release CLI establishes the initial route', async (t) => {
  const result = await census(t, defectiveProduct(t));
  assert.deepEqual(result, { executed: ['fault-sweep-initial-census'], unknown: [] });
});

// R5 a-F20: a row difference after the unfaulted shared sync is a defect of
// that sync, not a graph the control could not see.
test('census reports a row difference of the unfaulted sync as ROW_MISMATCH, not UNKNOWN', async (t) => {
  const cli = defectiveProduct(t, { sql: `UPDATE nodes SET signature = '(planted)' WHERE name = '${addedSymbol}'` });
  await rejects(census(t, cli), (error) => isCheckFailure(error, 'ROW_MISMATCH') && error.check === 'rows.payload');
});

test('census reports a stale vocabulary row the unfaulted sync published', async (t) => {
  const cli = defectiveProduct(t, { sql: `INSERT INTO name_segment_vocab VALUES ('stale', '${addedSymbol}')` });
  await rejects(census(t, cli),
    (error) => isCheckFailure(error, 'ROW_MISMATCH') && error.check === 'rows.search-index' && error.detail.table === 'name_segment_vocab');
});

// A harness error is neither a pass nor UNKNOWN: runSyncControls rethrows it,
// and so must the sweep.
test('census rethrows a harness error instead of recording UNKNOWN', async (t) => {
  const cli = defectiveProduct(t, { lib: { 'db/index.js': 'module.exports = {};\n' } });
  await rejects(census(t, cli), (error) => error instanceof TypeError);
});

// Runbook row C26: a shared sync that dies (a signal, or V8's heap-exhaustion
// text) is FAIL SYNC_ABORTED from acceptance.shared-sync-finish, not UNKNOWN.
test('census reports a shared sync that dies with V8 heap exhaustion as FAIL SYNC_ABORTED, not UNKNOWN', async (t) => {
  // The controls load the packaged modules beside the launcher, so the wrapper
  // sits in a bin/ next to the real lib/, as in defectiveProduct.
  const real = releaseCli();
  const root = join(scratchDir(t, 'dying'), 'product');
  mkdirSync(join(root, 'bin'), { recursive: true });
  symlinkSync(join(dirname(dirname(real)), 'lib'), join(root, 'lib'), 'dir');
  const cli = dyingCli(join(root, 'bin'), real, { command: 'sync' });
  const result = await census(t, cli).then((value) => ({ value }), (error) => ({ error }));
  const { error } = result;
  assert(isCheckFailure(error, 'SYNC_ABORTED'),
    `expected CheckFailure SYNC_ABORTED; got ${error ? `${error.name}: ${error.message}` : JSON.stringify(result.value)}`);
  assert.equal(error.check, 'acceptance.shared-sync-finish');
  assert.deepEqual(error.detail, { subject: 'sync in arm shared at sweep-sync' });
});
