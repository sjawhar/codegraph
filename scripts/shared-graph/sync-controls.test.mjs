// Self-tests of sync-controls.mjs on a real CLI. Each test breaks what a
// control watches and requires the control to report it; a clean twin must pass.
//
//   CODEGRAPH_TEST_CLI=<archive>/bin/codegraph node --test scripts/shared-graph/sync-controls.test.mjs
//
// Without CODEGRAPH_TEST_CLI every test fails: a missing CLI is not a pass.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { expectCheckFailure } from './check-failure.mjs';
import { Fixture, PUBLIC_FIXTURE, sweepFile } from './repair-fixture.mjs';
import { assertPublishedRows, locatePair } from './sync-controls.mjs';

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
  const detail = { subject: fixture.caseName, path: pair.overlay };
  const check = (label, target = fixture) => assertPublishedRows(target, {}, pair, detail, DatabaseConnection, label);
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
