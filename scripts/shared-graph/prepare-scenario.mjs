import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fullScenario } from './fixtures.mjs';

const [repo, from, baseDb, freshDb, prFile, output, to] = process.argv.slice(2);
assert(output && to,
  'usage: prepare-scenario.mjs LOCAL_CLONE FROM BASE_DB B_FRESH_DB MERGED_PRS_JSON PRIVATE_OUTPUT B_COMMIT');
const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', repo, ...args],
  { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trimEnd();
assert.equal(git('rev-parse', '--verify', `${to}^{commit}`), to, 'UNKNOWN: B_COMMIT must be a full commit SHA');

// The samples are chosen from BASE_DB and B_FRESH_DB, so each must be what its
// name says: the base built at FROM (its manifest names the commit and each
// file's blob and content hash) and a fresh index of the B_COMMIT tree. A file
// that FROM and B_COMMIT hold as the same blob has the base's content hash in
// B_FRESH_DB, and a file that B_COMMIT changed has another one.
function bindDatabases(db) {
  const manifestFile = join(dirname(baseDb), 'manifest.json');
  assert(existsSync(manifestFile), `UNKNOWN: BASE_DB is not a published base: there is no ${manifestFile}`);
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  assert.equal(manifest.commit, from, `UNKNOWN: BASE_DB was built at ${manifest.commit}, not at FROM ${from}`);
  const rows = files => new Map(files.map(({ path, contentHash }) => [path, contentHash]));
  const listed = rows(manifest.files);
  const recorded = rows(db.prepare('SELECT path, content_hash AS contentHash FROM base.files').all());
  const differs = [...new Set([...listed.keys(), ...recorded.keys()])].sort().find(path => listed.get(path) !== recorded.get(path));
  assert(differs === undefined, `UNKNOWN: BASE_DB is not the database of its manifest: ${differs} differs`);
  const tree = new Map(git('ls-tree', '-r', '-z', '--full-tree', to).split('\0').filter(Boolean).map(entry => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2]];
  }));
  const atFrom = new Map(manifest.files.filter(({ blob }) => blob).map(file => [file.path, file]));
  const shared = { unchanged: 0, changed: 0 };
  for (const { path, content_hash: hash } of db.prepare('SELECT path, content_hash FROM main.files').iterate()) {
    const blob = tree.get(path);
    assert(blob, `UNKNOWN: B_FRESH_DB indexes ${path}, which is not a file of B_COMMIT ${to}`);
    const base = atFrom.get(path);
    if (!base) continue;
    if (base.blob === blob) {
      shared.unchanged++;
      assert.equal(hash, base.contentHash, `UNKNOWN: B_FRESH_DB differs at ${path}, which FROM and B_COMMIT hold alike`);
    } else {
      shared.changed++;
      assert.notEqual(hash, base.contentHash, `UNKNOWN: B_FRESH_DB holds the FROM content of ${path}, which B_COMMIT changed`);
    }
  }
  assert(shared.unchanged > 0 && shared.changed > 0,
    `UNKNOWN: B_FRESH_DB cannot be told from another tree: files indexed at FROM too ${JSON.stringify(shared)}`);
}
const pullRequests = JSON.parse(readFileSync(prFile, 'utf8')).map(({ number, mergedAt, mergeCommit }) => {
  assert(mergedAt && mergeCommit?.oid, `UNKNOWN: pull request ${number} is not a recorded merge`);
  const merge = mergeCommit.oid;
  return { number, merge, parent: git('rev-parse', `${merge}^1`) };
});
const db = new DatabaseSync(freshDb, { readOnly: true });
try {
  db.prepare('ATTACH DATABASE ? AS base').run(baseDb);
  bindDatabases(db);
  const highFanIn = db.prepare(`SELECT d.file_path AS path, COUNT(DISTINCT s.file_path) AS n
    FROM base.edges e JOIN base.nodes d ON e.target=d.id JOIN base.nodes s ON e.source=s.id
    WHERE e.kind='imports' AND d.file_path<>s.file_path
      AND (d.file_path GLOB '*.ts' OR d.file_path GLOB '*.go' OR d.file_path GLOB '*.rs')
    GROUP BY d.file_path ORDER BY n DESC, path LIMIT 1`).get();
  assert(highFanIn?.n >= 10, 'UNKNOWN: no source file has ten indexed importers');
  const shared = `n.kind IN ('function','method') AND n.name GLOB '[A-Za-z]*' AND n.name NOT GLOB '*[^A-Za-z0-9_]*'
    AND length(n.name) >= 10 AND f.generated=0
    AND NOT EXISTS (SELECT 1 FROM nodes same WHERE same.name=n.name AND same.id<>n.id)`;
  const selected = (where) => db.prepare(`SELECT n.name AS symbol, n.file_path AS file
    FROM nodes n JOIN files f ON f.path=n.file_path LEFT JOIN base.files old ON old.path=n.file_path
    WHERE ${shared} AND (${where}) ORDER BY n.file_path,n.start_line,n.id LIMIT 1`).get();
  const changed = selected(`(old.path IS NULL OR old.content_hash<>f.content_hash)
    AND EXISTS (SELECT 1 FROM edges e WHERE e.target=n.id AND e.source<>n.id AND e.kind='calls')`);
  const caller = selected(`EXISTS (SELECT 1 FROM edges e JOIN nodes t ON t.id=e.target JOIN files tf ON tf.path=t.file_path
    LEFT JOIN base.files u ON u.path=t.file_path WHERE e.source=n.id AND e.kind='calls' AND t.file_path<>n.file_path
    AND (u.path IS NULL OR u.content_hash<>tf.content_hash))`);
  const unchanged = selected('old.content_hash=f.content_hash AND EXISTS (SELECT 1 FROM base.nodes bn WHERE bn.id=n.id)');
  const third = db.prepare(`WITH candidate AS (
      SELECT source,target,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.registeredAt') END AS at
      FROM edges WHERE provenance='heuristic')
    SELECT n.name AS symbol,n.file_path AS file,r.path AS registration
    FROM candidate e JOIN nodes n ON n.id=e.source JOIN nodes t ON t.id=e.target JOIN files f ON f.path=n.file_path
    JOIN files r ON r.path=substr(e.at,1,instr(e.at,':')-1)
    WHERE ${shared} AND r.path<>n.file_path AND r.path<>t.file_path
    ORDER BY n.file_path,n.start_line,n.id,r.path LIMIT 1`).get();
  const samples = [['changed', changed], ['caller', caller], ['third-file', third], ['unchanged', unchanged]].map(([role, sample]) => {
    assert(sample, `UNKNOWN: no ${role} sample in the supplied B database`);
    return { role, ...sample };
  });
  const scenario = { pullRequests, highFanIn: highFanIn.path, samples };
  fullScenario(scenario, git, from);
  writeFileSync(output, `${JSON.stringify(scenario, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
} finally { db.close(); }
