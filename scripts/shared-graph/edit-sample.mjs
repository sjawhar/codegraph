import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { sampleManifestEntry, sourcePath, writeRevisionPaths } from './fixtures.mjs';

export const editSizes = [1, 10, 30];
export const editsPerSize = 10;
export const trialsPerEdit = 5;
const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

export function readSampleBytes(file, digest, label = 'sample') {
  assert.match(digest ?? '', digestPattern, `UNKNOWN: missing pinned c-r9 ${label} digest`);
  const bytes = readFileSync(file);
  assert.equal(sha256(bytes), digest, `UNKNOWN: c-r9 ${label} digest differs`);
  return JSON.parse(bytes);
}

function editOrder(a, b) {
  return Date.parse(b.mergedAt) - Date.parse(a.mergedAt) || b.number - a.number;
}

function checkPullRequest(pr) {
  assert(Number.isSafeInteger(pr.number) && pr.number > 0, 'invalid c-r9 pull request number');
  assert.match(pr.merge ?? '', sha, `UNKNOWN: PR ${pr.number} lacks a merge commit`);
  assert(Number.isSafeInteger(pr.changedFiles) && pr.changedFiles >= 0, `invalid PR ${pr.number} changedFiles`);
}

function changedPaths(git, base, parent, scope) {
  const raw = git('--literal-pathspecs', 'diff', '--no-renames', '--no-abbrev', '--raw', '-z', base, parent, '--', ...scope);
  const parts = raw.split('\0');
  assert.equal(parts.pop(), '', 'invalid Git raw diff terminator');
  assert.equal(parts.length % 2, 0, 'invalid Git raw diff records');
  const paths = [];
  for (let i = 0; i < parts.length; i += 2) {
    const [, , before, after] = parts[i].split(' ');
    assert.match(before ?? '', sha);
    assert.match(after ?? '', sha);
    if (before !== after && scope.includes(parts[i + 1])) paths.push(parts[i + 1]);
  }
  return paths.sort();
}

export function mergeEdit(git, base, pr, ancestors) {
  checkPullRequest(pr);
  assert.match(base ?? '', sha, 'UNKNOWN: missing pinned c-r9 base');
  if (ancestors ? !ancestors.has(pr.merge) : git('rev-list', '-1', `${base}..${pr.merge}`)) return null;
  const parent = git('rev-parse', `${pr.merge}^1`);
  assert.match(parent, sha);
  const { number, mergedAt, merge, changedFiles } = pr;
  const reported = git('diff', '--no-renames', '--name-only', '-z', parent, merge).split('\0');
  assert.equal(reported.pop(), '', `invalid Git changed path list for PR ${number}`);
  const pullRequestPaths = reported.map(sourcePath).sort();
  assert.equal(new Set(pullRequestPaths).size, pullRequestPaths.length, `duplicate Git path for PR ${number}`);
  if (!pullRequestPaths.length) return null;
  const paths = changedPaths(git, base, parent, pullRequestPaths);
  return { number, mergedAt, merge, parent, changedFiles, pullRequestPaths, paths };
}

export function applyMergeEdit({ checkout, git, blob }, edit, start) {
  assert.equal(git('rev-parse', 'HEAD'), start, 'c-r9 edit starts on the wrong checkout commit');
  const paths = changedPaths(git, start, edit.parent, edit.pullRequestPaths);
  writeRevisionPaths(edit.parent, paths, checkout, git, blob);
  const staged = git('diff', '--cached', '--no-renames', '--name-only', '-z', start).split('\0').filter(Boolean).sort();
  assert.deepEqual(staged, paths, `c-r9 PR ${edit.number}: materialized the wrong paths`);
  if (paths.length) assert.equal(git('--literal-pathspecs', 'diff', '--cached', '--no-renames', '--name-only', '-z',
    edit.parent, '--', ...paths), '', `c-r9 PR ${edit.number}: materialized the wrong Git objects`);
  assert.equal(git('diff', '--no-renames', '--name-only', '-z'), '', `c-r9 PR ${edit.number}: worktree differs from the staged edit`);
  return paths;
}

export function indexedEdit(compareSnapshot, checkout, manifest) {
  const { added, changed, deleted } = compareSnapshot(checkout, {
    commit: manifest.commit, files: manifest.files, inputs: manifest.extractionInputs, blobs: {},
  });
  return new Map([...added.map(path => [path, 'A']), ...changed.map(path => [path, 'M']), ...deleted.map(path => [path, 'D'])]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function checkDifferences(edit) {
  const { differences, differenceCount } = edit;
  assert(Array.isArray(differences) && differences.length > 0, `UNKNOWN: PR ${edit.number} has no indexed differences`);
  assert.equal(differences.length, differenceCount, `invalid difference count for PR ${edit.number}`);
  const paths = differences.map(([path, kind]) => {
    assert(['A', 'M', 'D'].includes(kind), `invalid difference type for PR ${edit.number}`);
    return sourcePath(path);
  });
  assert.deepEqual(paths, [...new Set(paths)].sort(), `invalid difference list for PR ${edit.number}`);
}

function counts(edits) {
  return Object.fromEntries(editSizes.map(size => [size, edits.filter(edit => edit.paths.length === size).length]));
}

function checkComplete(edits) {
  assert(Array.isArray(edits), 'UNKNOWN: c-r9 sample has no edit list');
  const selected = counts(edits);
  assert.equal(edits.length, editSizes.length * editsPerSize,
    `UNKNOWN: c-r9 needs ${editsPerSize} qualifying edits per class; selected ${JSON.stringify(selected)}`);
  assert(Object.values(selected).every(count => count === editsPerSize), `invalid c-r9 sample classes ${JSON.stringify(selected)}`);
}

export function loadEditSample(repo, base, git, explicitFile) {
  const manifestFile = new URL('./samples/manifest.json', import.meta.url);
  assert(existsSync(manifestFile), 'UNKNOWN: missing c-r9 samples/manifest.json with the pinned sample digests');
  const manifest = readJson(manifestFile);
  assert.equal(manifest.version, 1, 'UNKNOWN: unsupported c-r9 sample manifest');
  const newest = sampleManifestEntry(repo, manifest.repositories);
  const pinned = newest?.base === base ? newest : newest?.old;
  assert(pinned && pinned.base === base, 'UNKNOWN: c-r9 sample digest is not pinned to this repository and base');
  const file = explicitFile ?? (repo === 'github.com/cybermonklabs/legion'
    ? new URL(pinned === newest ? './samples/legion-edits-v1.json' : './samples/legion-old-edits-v1.json', import.meta.url) : null);
  assert(file, 'UNKNOWN: the private c-r9 sample must be staged for this generation');
  const sample = readSampleBytes(file, pinned.sha256);
  assert.equal(sample.version, 1);
  assert.equal(sample.repo, repo);
  assert.equal(sample.base, base);
  assert.match(newest.historySha256 ?? '', digestPattern, 'UNKNOWN: c-r9 verified history digest is not pinned');
  assert.equal(sample.historySha256, newest.historySha256, 'UNKNOWN: sample came from a different c-r9 history');
  checkComplete(sample.edits);
  assert.equal(new Set(sample.edits.map(edit => edit.number)).size, sample.edits.length, 'duplicate c-r9 pull request');
  assert.deepEqual(sample.edits, sample.edits.toSorted(editOrder), 'c-r9 sample order is not newest first');
  for (const edit of sample.edits) {
    assert(Number.isFinite(Date.parse(edit.mergedAt)), `invalid PR ${edit.number} merge time`);
    const rebuilt = mergeEdit(git, base, edit);
    assert.equal(rebuilt?.parent, edit.parent, `c-r9 PR ${edit.number} does not have the recorded first parent`);
    assert.deepEqual(rebuilt.pullRequestPaths, edit.pullRequestPaths, `c-r9 PR ${edit.number} has a different Git merge path set`);
    assert.deepEqual(rebuilt.paths, edit.paths, `c-r9 PR ${edit.number} changed a different file set on the pinned base`);
    checkDifferences(edit);
  }
  return sample.edits;
}

export function prepareEditSample(ctx, base, historyFile, historySha256, output) {
  const { checkout, from, git, repo, setRevision, compareSnapshot } = ctx;
  const history = readSampleBytes(historyFile, historySha256, 'history');
  assert.equal(history.repo, repo, 'c-r9 history is for a different repository');
  assert(history.complete && history.base === from, 'UNKNOWN: c-r9 history is incomplete or belongs to a different base');
  const start = base.manifest.commit;
  assert.match(start ?? '', sha, 'UNKNOWN: sealed c-r9 base is missing a pinned commit');
  assert(start === from || !git('rev-list', '-1', `${from}..${start}`),
    'UNKNOWN: sealed c-r9 base is not ancestral to the history pin');
  assert(Array.isArray(history.pullRequests) && history.pullRequests.length > 0, 'UNKNOWN: c-r9 pull request history is empty');
  assert.equal(new Set(history.pullRequests.map(pr => pr.number)).size, history.pullRequests.length, 'duplicate PR in c-r9 history');
  const ancestors = new Set(git('rev-list', start).split('\n'));
  assert(ancestors.has(start), 'UNKNOWN: pinned commit history could not be enumerated');
  setRevision(start);
  assert.equal(indexedEdit(compareSnapshot, checkout, base.manifest).size, 0, 'c-r9 preparation did not start at the sealed base');
  const edits = [];
  const examined = Object.fromEntries(editSizes.map(size => [size, { sized: 0, noIndexedDifference: 0, selected: 0 }]));
  for (const pr of history.pullRequests.toSorted(editOrder)) {
    assert(Number.isFinite(Date.parse(pr.mergedAt)), `invalid PR ${pr.number} merge time`);
    const edit = mergeEdit(git, start, pr, ancestors);
    if (!edit || !Object.hasOwn(examined, edit.paths.length)) continue;
    const entry = examined[edit.paths.length];
    if (entry.selected === editsPerSize) continue;
    entry.sized++;
    try {
      applyMergeEdit(ctx, edit, start);
      const differences = [...indexedEdit(compareSnapshot, checkout, base.manifest)];
      if (differences.length === 0) {
        entry.noIndexedDifference++;
        continue;
      }
      edits.push({ ...edit, differenceCount: differences.length, differences });
      entry.selected++;
    } finally {
      setRevision(start);
    }
    if (edits.length === editsPerSize * editSizes.length) break;
  }
  console.log(`c-r9 sample preparation ${JSON.stringify({ repo, base: start, historySha256, examined,
    selected: edits.map(({ number }) => number) })}`);
  // Refuse an incomplete sample before writing it: a file left at the output
  // path would block the next preparation to that path.
  checkComplete(edits);
  const bytes = `${JSON.stringify({ version: 1, repo, base: start, historySha256, edits }, null, 2)}\n`;
  writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
  console.log(`c-r9 sample written ${JSON.stringify({ output, sha256: sha256(bytes) })}`);
}
