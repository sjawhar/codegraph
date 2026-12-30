import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fullScenario } from './fixtures.mjs';

const [repo, from, baseDb, freshDb, prFile, output] = process.argv.slice(2);
assert(output, 'usage: prepare-scenario.mjs LOCAL_CLONE FROM BASE_DB B_FRESH_DB MERGED_PRS_JSON PRIVATE_OUTPUT');
const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', repo, ...args], { encoding: 'utf8' }).trimEnd();
const pullRequests = JSON.parse(readFileSync(prFile, 'utf8')).map(({ number, mergedAt, mergeCommit }) => {
  assert(mergedAt && mergeCommit?.oid, `UNKNOWN: pull request ${number} is not a recorded merge`);
  const merge = mergeCommit.oid;
  return { number, merge, parent: git('rev-parse', `${merge}^1`) };
});
const db = new DatabaseSync(freshDb, { readOnly: true });
try {
  db.prepare('ATTACH DATABASE ? AS base').run(baseDb);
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
