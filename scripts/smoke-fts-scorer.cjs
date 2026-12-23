const assert = require('node:assert/strict');
const { isMainThread, parentPort, Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { resolve } = require('node:path');

if (isMainThread) {
  const worker = new Worker(__filename, { argv: process.argv.slice(2) });
  let scored = false;
  worker.once('message', (message) => { scored = message === 'scored'; });
  worker.on('exit', (code) => {
    assert.equal(code, 0);
    assert.equal(scored, true, 'worker exited before checking the MATCH scores');
    console.log(`FTS5 scorer MATCH passed on ${process.platform}-${process.arch} (Node ${process.version})`);
  });
} else {
  const { loadFtsScorer } = require(resolve(process.argv[2], 'lib/dist/db/fts-scorer.js'));
  const db = new DatabaseSync(':memory:', { allowExtension: true });
  loadFtsScorer(db);
  assert.throws(() => db.loadExtension('not-a-package-extension'), /extension loading is not allowed/i);
  db.exec(`
    CREATE VIRTUAL TABLE full_corpus USING fts5(name, body);
    CREATE VIRTUAL TABLE shard USING fts5(name, body);
    INSERT INTO full_corpus VALUES ('alpha', 'beta beta'), ('alpha', 'elsewhere'),
      ('one', 'other'), ('two', 'other'), ('three', 'other');
    INSERT INTO shard VALUES ('alpha', 'beta beta');
  `);
  // Only one document matches AND; both alpha documents count toward its IDF.
  const expected = db.prepare(`SELECT bm25(full_corpus, 20, 1) AS score,
      bm25(full_corpus, 1, 20) AS reverse_weights
    FROM full_corpus WHERE full_corpus MATCH 'alpha AND beta'`).get();
  const actual = db.prepare(`SELECT codegraph_bm25(shard, 5, 11, 2, 1, 20, 1) AS score,
      codegraph_bm25(shard, 5, 11, 2, 1, 1, 20) AS reverse_weights
    FROM shard WHERE shard MATCH 'alpha AND beta'`).get();
  assert.notEqual(expected.score, expected.reverse_weights);
  assert.deepEqual(actual, expected);
  assert.notEqual(actual.score, db.prepare(`SELECT bm25(shard, 20, 1) AS score
    FROM shard WHERE shard MATCH 'alpha AND beta'`).get().score);
  db.close();
  parentPort.postMessage('scored');
}
