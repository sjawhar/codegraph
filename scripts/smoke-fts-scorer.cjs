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

  // One row cannot distinguish fused and separate denominator arithmetic.
  function checkCorpus(table, words, queries) {
    db.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(name, body)`);
    let seed = 1;
    const next = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % n;
    const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?)`);
    let tokens = 0;
    for (let i = 0; i < 300; i++) {
      const cols = [1 + next(3), 1 + next(12)].map((n) =>
        Array.from({ length: n }, () => words[next(words.length)]));
      tokens += cols[0].length + cols[1].length;
      insert.run(cols[0].join(' '), cols[1].join(' '));
    }
    const count = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`);
    for (const phrases of queries) {
      const query = phrases.join(' OR ');
      const hits = phrases.map((phrase) => count.get(phrase).n);
      assert.ok(hits.every((n) => n > 0), `${query} must match every phrase`);
      for (const [w0, w1] of [[20, 1], [1, 20], [5, 2]]) {
        const rows = db.prepare(`SELECT bm25(${table}, ${w0}, ${w1}) AS expected,
            codegraph_bm25(${table}, 300, ${tokens}, ${hits.join(', ')}, ${w0}, ${w1}) AS actual
          FROM ${table} WHERE ${table} MATCH ?`).all(query);
        assert.ok(rows.length > 0);
        for (const row of rows) assert.equal(row.actual, row.expected, `${query} with weights ${w0},${w1}`);
      }
    }
  }

  const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
  checkCorpus('corpus', words, [['alpha'], ['beta', 'gamma'], ['delta', 'epsilon', 'zeta']]);
  // Exercise the macOS ARM64 reduction just below, at, and beyond its first vector batch.
  const longWords = [...words, 'eta', 'theta', 'iota'];
  checkCorpus('long_corpus', longWords, [7, 8, 9, 17].map((n) =>
    Array.from({ length: n }, (_, i) => longWords[i % longWords.length])));
  db.close();
  parentPort.postMessage('scored');
}
